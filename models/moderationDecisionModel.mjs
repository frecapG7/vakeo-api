import mongoose from "mongoose";
import {
    CONTENT_REPORT_REASONS,
    CONTENT_REPORT_SUBJECTS
} from "./contentReportModel.mjs";

/**
 * Registre des décisions de modération — la pièce « art. 17 DSA » (spec admin
 * §4.4) : qui a restreint quoi, quand, sur quel motif, avec quelle
 * justification, et quels signalements cette décision a clos.
 *
 * Append-only en pratique : une décision n'est jamais effacée ni éditée, sauf
 * `reversedAt`/`reversedBy` qu'une décision `restore` renseigne. Rien n'est purgé
 * en v1 (décision D7) : la trace est ce qui permet de répondre à une autorité.
 *
 * Le modèle est volontairement générique (les 8 `subjectType`) alors que seul le
 * message est réellement masqué en v1 (décision D3) : enregistrer une décision
 * sur un event ou un trip reste possible et tracé, le masquage viendra après.
 */
export const MODERATION_ACTIONS = ["remove", "restore"];

const moderationDecisionSchema = new mongoose.Schema({
    subjectType: {
        type: String,
        enum: CONTENT_REPORT_SUBJECTS,
        required: true
    },
    // Polymorphe comme ContentReport.subjectId : pointe dans la collection
    // nommée par subjectType, sans `ref` (aucune contrainte, aucune cascade).
    subjectId: {
        type: mongoose.Schema.Types.ObjectId,
        required: true
    },
    // Dénormalisé : la décision reste lisible (et filtrable par voyage) même
    // après la suppression du sujet ou du trip.
    trip: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Trip",
        required: true
    },
    action: {
        type: String,
        enum: MODERATION_ACTIONS,
        required: true
    },
    reasonCode: {
        type: String,
        enum: CONTENT_REPORT_REASONS,
        required: true
    },
    // Justification libre de l'opérateur (art. 17). Bornée en bas pour qu'une
    // décision ne puisse pas être enregistrée avec « ok » comme seule trace.
    reasonText: {
        type: String,
        required: true,
        minlength: 10,
        maxlength: 1000
    },
    decidedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "AdminUser",
        required: true
    },
    // Signalements clos par cette décision (ids, pas de populate : le détail
    // d'un signalement recharge les siens par sujet).
    reports: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: "ContentReport"
    }],
    // Renseignés par la décision `restore` qui annule cette décision `remove`.
    // `default: null` explicite : l'index unique partiel ci-dessous filtre sur
    // `reversedAt: null` et doit matcher un `null` réel, pas dépendre de la
    // sémantique « champ absent » de Mongo.
    reversedAt: {
        type: Date,
        default: null
    },
    reversedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "AdminUser",
        default: null
    }
}, {
    timestamps: true
});

// Historique d'un sujet (détail d'un signalement, filtre du journal).
moderationDecisionSchema.index({ subjectType: 1, subjectId: 1, createdAt: -1 });
// Journal complet du back-office, trié par date.
moderationDecisionSchema.index({ createdAt: -1 });
// Arbitre de l'invariant I1 (issue #88) : au plus UNE décision de retrait
// active par sujet, y compris sous deux clics concurrents. La vérification en
// lecture ne suffit pas (course entre deux opérateurs) ; cet index tranche, et
// un E11000 est traduit en 422 par moderationService — jamais en 500.
// Les décisions `restore` ne sont jamais dans l'index partiel (action ≠ remove),
// donc les restaurations s'empilent librement.
moderationDecisionSchema.index(
    { subjectType: 1, subjectId: 1 },
    { unique: true, partialFilterExpression: { action: "remove", reversedAt: null } }
);

export default mongoose.model("ModerationDecision", moderationDecisionSchema);
