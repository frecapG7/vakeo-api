import mongoose from "mongoose";
import ContentReport, {
    CONTENT_REPORT_REASONS,
    CONTENT_REPORT_SUBJECTS
} from "../models/contentReportModel.mjs";
import ModerationDecision, { MODERATION_ACTIONS } from "../models/moderationDecisionModel.mjs";
import Message from "../models/messageModel.mjs";
import AdminUser from "../models/adminUserModel.mjs";
import { resolveSubject } from "./contentReportService.mjs";
import { buildNextCursor, readCursor, sanitizeLimit } from "../utils/pagination.mjs";
import { InvalidError, NotFoundError } from "../utils/errors.mjs";

/**
 * Décisions de modération du back-office (issue #88, spec admin §6.2 et §7).
 *
 * Une décision est la pièce art. 17 : elle trace **qui** a restreint **quoi**,
 * quand, sur quel motif et avec quelle justification, et ce qu'elle a clos comme
 * signalements. Le registre n'est jamais modifié ni supprimé : une décision
 * `restore` en annule une autre en renseignant `reversedAt`/`reversedBy`.
 *
 * Masquage v1 (D3) : `action: "remove"` n'est supporté que pour `subjectType:
 * "message"` — c'est le seul type dont la lecture publique sait masquer le
 * contenu. Les 7 autres types sont signalables et décidables en `restore`, et un
 * `remove` dessus répond 422 en le disant, plutôt que de faire semblant.
 *
 * Écritures : `remove` et `restore` s'exécutent dans `session.withTransaction`
 * (pattern de `tripUserService`/`tripStopService`, jamais le `startTransaction`
 * manuel). Le motif est la cohérence de la preuve : une décision enregistrée
 * dont l'effet a échoué est un faux procès-verbal (elle dit « retiré » alors que
 * le contenu est en ligne, et bloque I1 pour toute nouvelle tentative) ; un effet
 * appliqué sans décision est un masquage sans auteur, donc l'acte que l'art. 17
 * interdit.
 *
 * Le service ne fait pas d'HTTP : il jette les erreurs typées de
 * `utils/errors.mjs` (422 payload, 404 sujet introuvable).
 */

/** Projection commune des décisions servies par l'API (détail et journal). */
export const DECISION_PROJECTION = "subjectType subjectId trip action reasonCode reasonText decidedBy reports createdAt reversedAt reversedBy";

const REASON_TEXT_MIN_LENGTH = 10;
const REASON_TEXT_MAX_LENGTH = 1000;
const MAX_REPORT_IDS = 50;
const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;

// Clés autorisées du corps : une faute de frappe sur `reportIds` ferait sinon
// clore toute la file (une clé inconnue est refusée en la nommant).
const DECISION_FIELDS = new Set(["subjectType", "subjectId", "action", "reasonCode", "reasonText", "reportIds"]);

const isObjectIdString = (value) => typeof value === "string" && mongoose.Types.ObjectId.isValid(value);

const assertValidSubjectType = (subjectType) => {
    if (!CONTENT_REPORT_SUBJECTS.includes(subjectType))
        throw new InvalidError(`subjectType must be one of: ${CONTENT_REPORT_SUBJECTS.join(", ")}`);
};

const assertValidAction = (action) => {
    if (!MODERATION_ACTIONS.includes(action))
        throw new InvalidError(`action must be one of: ${MODERATION_ACTIONS.join(", ")}`);
};

const assertValidReason = (reasonCode) => {
    if (!CONTENT_REPORT_REASONS.includes(reasonCode))
        throw new InvalidError(`reasonCode must be one of: ${CONTENT_REPORT_REASONS.join(", ")}`);
};

/**
 * Justification libre de l'opérateur (art. 17), obligatoire pour `remove`
 * **comme** pour `restore` : une restitution est un acte de modération, elle se
 * motive comme l'autre, sinon le registre raconte la moitié de l'histoire.
 * @param {*} reasonText - valeur brute du corps
 * @returns {string} justification trimée
 * @throws {InvalidError} absente, non textuelle ou hors bornes (422)
 */
const normalizeReasonText = (reasonText) => {
    const trimmed = typeof reasonText === "string" ? reasonText.trim() : "";
    if (trimmed.length < REASON_TEXT_MIN_LENGTH || trimmed.length > REASON_TEXT_MAX_LENGTH)
        throw new InvalidError(`reasonText must be between ${REASON_TEXT_MIN_LENGTH} and ${REASON_TEXT_MAX_LENGTH} characters`);
    return trimmed;
};

/**
 * `reportIds` optionnel : tableau d'ObjectId, 50 maximum, doublons écartés.
 * @param {*} reportIds - valeur brute du corps
 * @returns {string[]|null} ids dédoublonnés, ou null (défaut = tous les `pending`)
 * @throws {InvalidError} pas un tableau, trop long, ou id non exploitable (422)
 */
const parseReportIds = (reportIds) => {
    if (reportIds === undefined || reportIds === null)
        return null;
    if (!Array.isArray(reportIds))
        throw new InvalidError("reportIds must be an array of report ids");

    const unique = [...new Set(reportIds)];
    if (unique.length > MAX_REPORT_IDS)
        throw new InvalidError(`reportIds must contain at most ${MAX_REPORT_IDS} ids`);
    if (!unique.every(isObjectIdString))
        throw new InvalidError("reportIds must be an array of report ids");

    return unique;
};

/**
 * Charge les comptes admin référencés (décideur, auteur d'une révocation) en une
 * requête, pas une par ligne.
 * @param {any[]} ids - ids de comptes (doublons et null tolérés)
 * @returns {Promise<Map<string, object>>} admin par id, en chaîne
 */
export const loadAdminsById = async (ids = []) => {
    const unique = [...new Set(ids.filter(Boolean).map(String))];
    if (unique.length === 0)
        return new Map();

    const admins = await AdminUser.find({ _id: { $in: unique } }, "email");
    return new Map(admins.map((admin) => [String(admin._id), admin]));
};

/**
 * Forme publique d'une décision. `decidedBy` et `reversedBy` sont peuplés en
 * `{ id, email }` : un ObjectId nu rendrait le registre illisible pour la seule
 * personne qui doit pouvoir le produire, et il n'existe aucun annuaire de
 * comptes (D8).
 * @param {object} decision - document ModerationDecision
 * @param {Map<string, object>} [admins] - admins indexés par id
 * @returns {object} décision sérialisable
 */
export const toDecisionDTO = (decision, admins = new Map()) => {
    const decidedBy = decision.decidedBy
        ? { id: String(decision.decidedBy), email: admins.get(String(decision.decidedBy))?.email ?? null }
        : null;
    const reversedBy = decision.reversedBy
        ? { id: String(decision.reversedBy), email: admins.get(String(decision.reversedBy))?.email ?? null }
        : null;

    return {
        id: String(decision._id),
        subjectType: decision.subjectType,
        subjectId: String(decision.subjectId),
        trip: decision.trip ? String(decision.trip) : null,
        action: decision.action,
        reasonCode: decision.reasonCode,
        reasonText: decision.reasonText,
        decidedBy,
        reports: (decision.reports ?? []).map(String),
        createdAt: decision.createdAt,
        reversedAt: decision.reversedAt ?? null,
        reversedBy
    };
};

/**
 * Libellé du refus « déjà retiré » (invariant I1), utilisé par la lecture de
 * vérification et par la traduction du `E11000` concurrent.
 * @param {string} subjectId - id du sujet
 * @param {any} [decisionId] - retrait actif quand il est connu
 * @returns {string} message du 422
 */
const alreadyRemovedMessage = (subjectId, decisionId) => (decisionId
    ? `message ${subjectId} is already removed (decision ${decisionId}): restore it first`
    : `message ${subjectId} is already removed: restore it first`);

/**
 * Signalements que la décision `remove` va clore, dans la transaction.
 *
 * - `reportIds` absent ⇒ tous les signalements `pending` du sujet (le cas
 *   normal : l'opérateur a lu la file, il n'a pas à recopier les identifiants) ;
 * - `reportIds` fourni ⇒ seuls ceux-là, **quel que soit leur statut antérieur**
 *   (les nommer, c'est affirmer qu'ils portent sur ce qui vient d'être retiré) ;
 * - tous doivent porter sur le sujet déclaré : fermer le signalement d'un autre
 *   contenu retirerait de la file une ligne que personne n'a traitée.
 * @param {object} params - `{ subjectType, subjectId, reportIds }`
 * @param {object} session - session de la transaction
 * @returns {Promise<any[]>} ids des signalements à passer en `reviewed`
 * @throws {InvalidError} un id fourni ne porte pas sur ce sujet (422)
 */
const resolveReportTargets = async ({ subjectType, subjectId, reportIds }, session) => {
    if (!reportIds) {
        const pending = await ContentReport.find({ subjectType, subjectId, status: "pending" }, "_id", { session });
        return pending.map((report) => report._id);
    }

    const matching = await ContentReport.find(
        { _id: { $in: reportIds }, subjectType, subjectId },
        "_id",
        { session }
    );
    if (matching.length !== reportIds.length)
        throw new InvalidError(`report ${reportIds.find((id) => !matching.some((report) => String(report._id) === String(id)))} is not about this ${subjectType}`);
    return matching.map((report) => report._id);
};

/**
 * Décision `remove` active (non annulée) d'un sujet, s'il y en a une.
 * @param {string} subjectType - type du sujet
 * @param {any} subjectId - id du sujet
 * @param {object} [session] - session de la transaction
 * @returns {Promise<object|null>} la décision active
 */
const findActiveRemoval = (subjectType, subjectId, session) => ModerationDecision.findOne(
    { subjectType, subjectId, action: "remove", reversedAt: null },
    DECISION_PROJECTION,
    session ? { session } : {}
);

/**
 * Crée la décision dans la transaction. `create` avec session exige la forme
 * tableau (contrainte mongoose) : le document créé est le premier élément.
 * @param {object} payload - champs de la décision
 * @param {object} session - session de la transaction
 * @returns {Promise<object>} document créé
 */
const insertDecision = async (payload, session) => {
    const [decision] = await ModerationDecision.create([payload], { session });
    return decision;
};

/**
 * Enregistre une décision de modération et applique son effet, dans une seule
 * transaction.
 *
 * Ordre imposé : **décision d'abord** (l'index unique partiel tranche une course
 * avant toute autre écriture), puis `Message`, puis les signalements.
 *
 * @param {object} payload - corps strict `{ subjectType, subjectId, action, reasonCode, reasonText, reportIds? }`
 * @param {string} adminId - compte admin auteur de la décision (session, jamais le corps)
 * @returns {Promise<object>} la décision créée, en forme publique
 * @throws {InvalidError} payload invalide, type non masquable, retrait déjà actif (422)
 * @throws {NotFoundError} sujet inexistant (404)
 */
export const decide = async (payload, adminId) => {
    if (payload === null || typeof payload !== "object" || Array.isArray(payload))
        throw new InvalidError("Body must be a JSON object");

    const unexpected = Object.keys(payload).filter((key) => !DECISION_FIELDS.has(key));
    if (unexpected.length > 0)
        throw new InvalidError(`Unexpected field: ${unexpected[0]}`);

    const { subjectType, subjectId, action, reasonCode, reasonText, reportIds } = payload;

    assertValidSubjectType(subjectType);
    assertValidAction(action);
    assertValidReason(reasonCode);
    const justification = normalizeReasonText(reasonText);
    const requestedReportIds = parseReportIds(reportIds);

    // Une révocation ne clôt rien : les signalements clos par le retrait le
    // restent (rouvrir remettrait du travail non demandé dans la file).
    if (action === "restore" && requestedReportIds && requestedReportIds.length > 0)
        throw new InvalidError("reportIds must be empty for a restore");

    // v1 : seul le message sait se masquer. Le refus passe AVANT la résolution du
    // sujet pour que la réponse parle du type au lieu d'un 404 trompeur.
    if (action === "remove" && subjectType !== "message")
        throw new InvalidError(`action remove is not supported for subjectType "${subjectType}" in v1: only "message" can be masked`);

    // Symétrique pour `restore` : aucun `remove` n'a jamais pu être pris sur les
    // sept autres types, donc il n'y a rien à restaurer — le dire en 422 plutôt
    // que de laisser `resolveSubject` répondre `null` et de servir un 404 qui
    // affirme « introuvable » pour un sujet qui existe. Le 404 reste réservé au
    // message réellement supprimé (le sujet n'existe alors plus).
    if (action === "restore" && subjectType !== "message")
        throw new InvalidError(`nothing to restore for ${subjectType} ${subjectId}: no removal can be taken on this type in v1`);

    if (!isObjectIdString(subjectId))
        throw new NotFoundError(`${subjectType} ${subjectId} not found`);

    // `resolveSubject` (contentReportService) porte la table polymorphe : elle
    // n'est jamais recopiée ici, et son `trip` est celui que la décision porte.
    const subject = await resolveSubject(subjectType, subjectId);
    if (!subject)
        throw new NotFoundError(`${subjectType} ${subjectId} not found`);

    const at = new Date();
    let decision;

    const session = await mongoose.startSession();
    try {
        await session.withTransaction(async () => {
            if (action === "restore") {
                const active = await findActiveRemoval(subjectType, subjectId, session);
                if (!active)
                    throw new InvalidError(`nothing to restore for ${subjectType} ${subjectId}`);

                decision = await insertDecision({
                    subjectType,
                    subjectId,
                    trip: subject.trip,
                    action,
                    reasonCode,
                    reasonText: justification,
                    decidedBy: adminId,
                    reports: []
                }, session);

                // `$unset` du chemin entier : la forme après restauration est
                // indiscernable d'un message jamais retiré (absence = visible).
                // Seul le message porte un marqueur : aucun autre type n'est
                // masquable en v1 (et un `restore` sans `remove` possible y est
                // déjà refusé plus haut).
                if (subjectType === "message")
                    await Message.updateOne({ _id: subjectId }, { $unset: { moderation: "" } }, { session });

                // Compare-and-set sur `reversedAt: null` : deux restore
                // concurrents ne peuvent pas annuler deux fois la même décision.
                // Un matchedCount nul aboutit au même 422 que la relecture.
                const reversal = await ModerationDecision.updateOne(
                    { _id: active._id, reversedAt: null },
                    { $set: { reversedAt: at, reversedBy: adminId } },
                    { session }
                );
                if (reversal?.matchedCount === 0)
                    throw new InvalidError(`nothing to restore for ${subjectType} ${subjectId}`);
                return;
            }

            const active = await findActiveRemoval(subjectType, subjectId, session);
            if (active)
                throw new InvalidError(alreadyRemovedMessage(subjectId, active._id));

            const targets = await resolveReportTargets({ subjectType, subjectId, reportIds: requestedReportIds }, session);

            try {
                decision = await insertDecision({
                    subjectType,
                    subjectId,
                    trip: subject.trip,
                    action,
                    reasonCode,
                    reasonText: justification,
                    decidedBy: adminId,
                    reports: targets
                }, session);
            } catch (error) {
                // L'index unique partiel a tranché une course entre deux
                // opérateurs : le perdant reçoit un message, jamais un 500.
                if (error?.code !== 11000)
                    throw error;
                const raced = await findActiveRemoval(subjectType, subjectId, session);
                throw new InvalidError(alreadyRemovedMessage(subjectId, raced?._id));
            }

            const masked = await Message.updateOne(
                { _id: subjectId },
                {
                    $set: {
                        moderation: {
                            state: "removed",
                            at,
                            by: adminId,
                            decisionId: decision._id,
                            reasonCode
                        }
                    }
                },
                { session }
            );
            // `resolveSubject` a lu le message AVANT la transaction : s'il a été
            // supprimé entre-temps (l'auteur peut supprimer son message), le
            // masque n'a rien matché. Laisser passer enregistrerait une décision
            // « retiré » sans effet — le faux procès-verbal que la transaction
            // existe pour empêcher. On annule tout (décision comprise).
            if (masked?.matchedCount === 0)
                throw new NotFoundError(`${subjectType} ${subjectId} not found`);

            if (targets.length > 0) {
                await ContentReport.updateMany(
                    { _id: { $in: targets } },
                    { $set: { status: "reviewed", reviewedBy: adminId, reviewedAt: at } },
                    { session }
                );
            }
        });
    } finally {
        await session.endSession();
    }

    const admins = await loadAdminsById([adminId]);
    return toDecisionDTO(decision, admins);
};

/**
 * Journal des décisions, du plus récent au plus ancien.
 *
 * Pas de fenêtre temporelle par défaut, contrairement à la file de signalements :
 * c'est un registre de preuve, le borner par défaut reviendrait à cacher des
 * entrées à celui qui doit les produire.
 * @param {object} [filters] - `{ subjectType, subjectId, cursor, limit }`
 * @returns {Promise<{ decisions: object[], nextCursor: string|null }>}
 * @throws {InvalidError} filtre inconnu ou curseur malformé (422)
 */
export const history = async ({ subjectType, subjectId, cursor, limit } = {}) => {
    const conditions = [];

    if (subjectType !== undefined && subjectType !== null && subjectType !== "") {
        assertValidSubjectType(subjectType);
        conditions.push({ subjectType });
    }
    if (subjectId !== undefined && subjectId !== null && subjectId !== "") {
        if (!isObjectIdString(subjectId))
            throw new InvalidError("subjectId must be a valid id");
        conditions.push({ subjectId });
    }

    if (cursor) {
        const data = readCursor(cursor);
        if (!data?._id || !data?.createdAt)
            throw new InvalidError("Invalid cursor format");
        conditions.push({
            $or: [
                { createdAt: { $lt: data.createdAt } },
                { createdAt: data.createdAt, _id: { $lt: data._id } }
            ]
        });
    }

    const pageSize = sanitizeLimit(limit, DEFAULT_LIMIT, MAX_LIMIT);
    const query = conditions.length > 1 ? { $and: conditions } : (conditions[0] ?? {});

    const decisions = await ModerationDecision.find(query, DECISION_PROJECTION, {
        limit: pageSize,
        sort: { createdAt: -1, _id: -1 }
    });

    // `decidedBy` et `reversedBy` en une seule requête (union des deux champs).
    const admins = await loadAdminsById(decisions.flatMap((decision) => [decision.decidedBy, decision.reversedBy]));

    return {
        decisions: decisions.map((decision) => toDecisionDTO(decision, admins)),
        nextCursor: buildNextCursor(decisions, pageSize, ["createdAt", "_id"])
    };
};
