import ModerationDecision, { MODERATION_ACTIONS } from "../models/moderationDecisionModel.mjs";
import Message from "../models/messageModel.mjs";
import {
    CONTENT_REPORT_REASONS,
    CONTENT_REPORT_SUBJECTS
} from "../models/contentReportModel.mjs";

/**
 * Registre des décisions (issue #88) — forme du schéma et des index, sur le
 * **modèle réel** (aucune connexion : un schéma mongoose se lit sans base).
 *
 * Le comportement (transitions, transaction, traductions d'erreurs) vit dans
 * `moderationService.flows.test.mjs`, avec les modèles mockés : le registre de
 * modules ESM est figé par fichier, donc les deux ne peuvent pas cohabiter.
 */
describe("moderationDecisionModel — schéma", () => {
    test("réutilise les vocabulaires partagés du signalement", () => {
        expect(MODERATION_ACTIONS).toEqual(["remove", "restore"]);
        expect(ModerationDecision.schema.path("subjectType").options.enum).toEqual(CONTENT_REPORT_SUBJECTS);
        expect(ModerationDecision.schema.path("action").options.enum).toEqual(MODERATION_ACTIONS);
        expect(ModerationDecision.schema.path("reasonCode").options.enum).toEqual(CONTENT_REPORT_REASONS);
    });

    test("exige un sujet, un voyage, un auteur et une vraie justification", () => {
        expect(ModerationDecision.schema.path("subjectType").options.required).toBe(true);
        expect(ModerationDecision.schema.path("subjectId").options.required).toBe(true);
        expect(ModerationDecision.schema.path("trip").options.ref).toBe("Trip");
        expect(ModerationDecision.schema.path("trip").options.required).toBe(true);
        expect(ModerationDecision.schema.path("decidedBy").options.ref).toBe("AdminUser");
        expect(ModerationDecision.schema.path("decidedBy").options.required).toBe(true);
        // La contrainte est aussi dans le service : le schéma est un filet, le
        // 422 est le contrat.
        expect(ModerationDecision.schema.path("reasonText").options.required).toBe(true);
        expect(ModerationDecision.schema.path("reasonText").options.minlength).toBe(10);
        expect(ModerationDecision.schema.path("reasonText").options.maxlength).toBe(1000);
    });

    test("porte les signalements clos et la révocation", () => {
        const reports = ModerationDecision.schema.path("reports");
        expect(reports.instance).toBe("Array");
        expect(reports.embeddedSchemaType.options.ref).toBe("ContentReport");
        // `default: null` explicite : le filtre partiel de l'index unique doit
        // matcher un `null` réel, pas dépendre de « champ absent ».
        expect(ModerationDecision.schema.path("reversedAt").options.default).toBeNull();
        expect(ModerationDecision.schema.path("reversedBy").options.default).toBeNull();
        expect(ModerationDecision.schema.path("reversedBy").options.ref).toBe("AdminUser");
    });

    test("déclare les trois index du registre, dont l'arbitre de I1", () => {
        const indexes = ModerationDecision.schema.indexes();
        const definitions = indexes.map(([definition]) => definition);

        expect(definitions).toContainEqual({ subjectType: 1, subjectId: 1, createdAt: -1 });
        expect(definitions).toContainEqual({ createdAt: -1 });

        const active = indexes.find(([definition]) => (
            definition.subjectType === 1 && definition.subjectId === 1 && Object.keys(definition).length === 2
        ));
        expect(active).toBeDefined();
        expect(active[1].unique).toBe(true);
        // Au plus UN retrait actif par sujet, y compris sous deux clics
        // concurrents : c'est l'index qui tranche, pas la lecture préalable.
        expect(active[1].partialFilterExpression).toEqual({ action: "remove", reversedAt: null });
    });
});

describe("messageModel — chemin moderation", () => {
    test("n'existe pas tant que rien n'est retiré (absent = visible)", () => {
        const message = new Message({ text: "bonjour", trip: "65c1cccccccccccccccccc01", user: "65c1dddddddddddddddddd01" });
        // Un chemin imbriqué littéral vaudrait `{}` sur tous les documents
        // neufs ; un sous-schéma unique reste `undefined`, donc le `$unset` du
        // restore rend réellement le chemin absent.
        expect(message.moderation).toBeUndefined();
    });

    test("porte l'état, l'auteur, la décision et le motif", () => {
        expect(Message.schema.path("moderation.state").options.enum).toEqual(["removed"]);
        expect(Message.schema.path("moderation.at").instance).toBe("Date");
        expect(Message.schema.path("moderation.by").options.ref).toBe("AdminUser");
        expect(Message.schema.path("moderation.decisionId").options.ref).toBe("ModerationDecision");
        expect(Message.schema.path("moderation.reasonCode").options.enum).toEqual(CONTENT_REPORT_REASONS);
    });

    test("aucun _id sur le chemin imbriqué", () => {
        // C'est un marqueur, pas une entité.
        expect(Message.schema.path("moderation._id")).toBeUndefined();
    });

    test("aucun index ajouté pour le marqueur", () => {
        const definitions = Message.schema.indexes().map(([definition]) => definition);
        // L'index de plage `{ createdAt: 1 }` appartient à L4.
        expect(definitions).not.toContainEqual({ createdAt: 1 });
        expect(JSON.stringify(definitions)).not.toContain("moderation");
    });
});
