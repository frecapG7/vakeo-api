import mongoose from "mongoose";
import ContentReport, {
    CONTENT_REPORT_REASONS,
    CONTENT_REPORT_STATUSES,
    CONTENT_REPORT_SUBJECTS
} from "../models/contentReportModel.mjs";
import ModerationDecision from "../models/moderationDecisionModel.mjs";
import Trip from "../models/tripModel.mjs";
import TripUser from "../models/tripUserModel.mjs";
import { resolveSubject } from "./contentReportService.mjs";
import { loadAdminsById, toDecisionDTO, DECISION_PROJECTION } from "./moderationService.mjs";
import { buildNextCursor, readCursor, sanitizeLimit } from "../utils/pagination.mjs";
import { InvalidError, NotFoundError } from "../utils/errors.mjs";

/**
 * File de signalements du back-office (issue #87, spec admin §6.1).
 *
 * Lecture (`listReports`, `getReport`) et triage (`reviewReport`). **Le triage
 * n'a aucun effet sur le contenu** : passer un signalement à `reviewed` ou
 * `dismissed` ne masque rien, ne retire rien, ne restaure rien. Le masquage est
 * l'effet d'une décision de modération (`moderationService.decide`, issue #88),
 * et un contenu masqué sans décision serait un acte sans auteur — donc une
 * rupture de la traçabilité art. 17. Ce service n'écrit jamais `Message`.
 *
 * Pas de `populate` : les trois références (trip, reporter, relecteur) sont
 * chargées en une requête par collection et par page (3 maximum en plus de celle
 * des signalements), jamais une par ligne.
 *
 * Le service ne fait pas d'HTTP : il jette les erreurs typées de
 * `utils/errors.mjs` (422 payload, 404 signalement inconnu).
 */

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const DEFAULT_WINDOW_DAYS = 30;
const REVIEW_NOTE_MAX_LENGTH = 500;
// Un tableau non borné dans un détail est un risque de charge, pas une
// fonctionnalité : l'historique complet est à un appel de
// `GET /admin/moderation/decisions`.
const DETAIL_DECISIONS_LIMIT = 20;

// Clés autorisées du corps de triage (corps strict : une faute de frappe
// renverrait sinon 200 sur un no-op, le pire retour pour un outil de preuve).
const TRIAGE_FIELDS = new Set(["status", "note"]);

const REPORT_PROJECTION = "subjectType subjectId trip reporter reporterEmail reason comment subjectText status createdAt reviewedAt reviewedBy reviewNote";

const isObjectIdString = (value) => typeof value === "string" && mongoose.Types.ObjectId.isValid(value);

/**
 * Liste de valeurs d'un filtre (`?status=pending,dismissed`).
 *
 * Découpage sur `,`, `trim`, vides et doublons écartés ; un paramètre absent ou
 * vide ne filtre pas. Une valeur hors whitelist fait échouer **toute** la
 * requête (fail-closed) en la nommant.
 * @param {*} raw - valeur brute du query string
 * @param {string[]} allowed - whitelist du champ
 * @param {string} label - nom du champ dans le message
 * @returns {string[]|null} valeurs validées, ou null quand le filtre est absent
 * @throws {InvalidError} valeur hors whitelist (422)
 */
const parseList = (raw, allowed, label) => {
    if (raw === undefined || raw === null)
        return null;

    const values = String(raw).split(",").map((value) => value.trim()).filter((value) => value.length > 0);
    if (values.length === 0)
        return null;

    const unknown = [...new Set(values.filter((value) => !allowed.includes(value)))];
    if (unknown.length > 0)
        throw new InvalidError(`${label} must be a comma-separated list of: ${allowed.join(", ")} (unknown: ${unknown.join(", ")})`);

    return [...new Set(values)];
};

/**
 * `subjectId` du filtre : l'écran de détail affiche tous les signalements d'un
 * même sujet par ce chemin (même sérialiseur, même pagination).
 * @param {*} raw - valeur brute du query string
 * @returns {string|null} id validé, ou null si absent/vide
 * @throws {InvalidError} id malformé (422)
 */
const parseSubjectId = (raw) => {
    if (raw === undefined || raw === null || raw === "")
        return null;
    if (!isObjectIdString(raw))
        throw new InvalidError("subjectId must be a valid id");
    return raw;
};

/**
 * Borne temporelle du filtre. Défaut : les 30 derniers jours — ce n'est pas un
 * réglage produit mais la borne de la file courante (une collection jamais
 * purgée, D7, deviendrait un scan complet dès la première page). L'opérateur qui
 * cherche plus ancien passe `from` explicitement.
 * @param {*} rawFrom - `from` brut (ISO 8601)
 * @param {*} rawTo - `to` brut (ISO 8601)
 * @returns {{ from: Date, to: Date }} bornes validées
 * @throws {InvalidError} date illisible ou fenêtre inversée (422)
 */
const parseWindow = (rawFrom, rawTo) => {
    const to = rawTo === undefined || rawTo === null || rawTo === "" ? new Date() : new Date(rawTo);
    if (Number.isNaN(to.getTime()))
        throw new InvalidError("to must be an ISO 8601 date");

    const from = rawFrom === undefined || rawFrom === null || rawFrom === ""
        ? new Date(to.getTime() - DEFAULT_WINDOW_DAYS * 24 * 3600 * 1000)
        : new Date(rawFrom);
    if (Number.isNaN(from.getTime()))
        throw new InvalidError("from must be an ISO 8601 date");
    if (from.getTime() > to.getTime())
        throw new InvalidError("from must be before to");

    return { from, to };
};

/**
 * Prédicat de reprise de la pagination (tri `createdAt: -1, _id: -1`).
 * @param {string|undefined} cursor - curseur opaque
 * @returns {object|null} filtre `$or`, ou null sans curseur
 * @throws {InvalidError} curseur illisible ou sans les deux clés de tri (422)
 */
const buildCursorFilter = (cursor) => {
    if (!cursor)
        return null;

    const data = readCursor(cursor);
    if (!data?._id || !data?.createdAt)
        throw new InvalidError("Invalid cursor format");

    return {
        $or: [
            { createdAt: { $lt: data.createdAt } },
            { createdAt: data.createdAt, _id: { $lt: data._id } }
        ]
    };
};

/**
 * Charge les documents d'une collection par ids, en une requête.
 * @param {object} model - modèle mongoose
 * @param {string} projection - champs utiles
 * @param {any[]} ids - ids référencés (null tolérés)
 * @returns {Promise<Map<string, object>>} document par id, en chaîne
 */
const loadById = async (model, projection, ids = []) => {
    const unique = [...new Set(ids.filter(Boolean).map(String))];
    if (unique.length === 0)
        return new Map();

    const rows = await model.find({ _id: { $in: unique } }, projection);
    return new Map(rows.map((row) => [String(row._id), row]));
};

/**
 * État de modération d'un sujet, côté admin : `{ state, at, reasonCode }` ou
 * `null`. Ni `by`, ni `decisionId` — l'auteur de l'acte est dans `decisions`.
 * @param {object|null|undefined} moderation - chemin `moderation` d'un message
 * @returns {object|null} état public
 */
const summarizeModeration = (moderation) => {
    if (!moderation?.state)
        return null;
    return {
        state: moderation.state,
        at: moderation.at ?? null,
        reasonCode: moderation.reasonCode ?? null
    };
};

/**
 * Forme publique d'un signalement (issue #87 § Règles de sérialisation).
 *
 * `trip` est **toujours** un objet : si le document `Trip` a été supprimé,
 * `encodedId` et `name` valent `null` et `id` reste (un signalement survit à son
 * voyage — un `trip: null` créerait un cas `undefined` côté front). `reporter:
 * null` = canal public ; un siège supprimé entre-temps donne
 * `{ id, name: null }`, parce qu'un signalement de siège n'est pas un
 * signalement anonyme.
 * @param {object} report - document ContentReport
 * @param {object} related - `{ trips, reporters, reviewers }` (Maps par id)
 * @returns {object} signalement sérialisable
 */
const toReportDTO = (report, { trips, reporters, reviewers }) => {
    const trip = report.trip ? trips.get(String(report.trip)) : null;
    const reporter = report.reporter ? reporters.get(String(report.reporter)) : null;
    const reviewer = report.reviewedBy ? reviewers.get(String(report.reviewedBy)) : null;

    return {
        id: String(report._id),
        subjectType: report.subjectType,
        // ObjectId brut : le back-office n'est pas la surface mobile, et
        // `encodeId` n'est idempotent que pour les trips.
        subjectId: String(report.subjectId),
        trip: report.trip
            ? { id: String(report.trip), encodedId: trip?.encodedId ?? null, name: trip?.name ?? null }
            : null,
        reporter: report.reporter
            ? { id: String(report.reporter), name: reporter?.name ?? null }
            : null,
        // La clé est absente en base quand il n'y a pas d'adresse ; le contrat
        // HTTP sert `null` (le front n'a pas de cas `undefined`).
        reporterEmail: report.reporterEmail ?? null,
        reason: report.reason,
        comment: report.comment ?? null,
        subjectText: report.subjectText,
        status: report.status,
        createdAt: report.createdAt,
        reviewedAt: report.reviewedAt ?? null,
        reviewedBy: reviewer ? { id: String(reviewer._id), email: reviewer.email ?? null } : null,
        reviewNote: report.reviewNote ?? null
    };
};

/**
 * Sérialise une page de signalements (trip, reporter et relecteur résolus).
 * @param {object[]} reports - documents ContentReport
 * @param {object} [preloaded] - `{ admins }` déjà chargés (détail : une seule requête)
 * @returns {Promise<object[]>} signalements sérialisables
 */
const toReportDTOs = async (reports, { admins } = {}) => {
    const [trips, reporters, reviewers] = await Promise.all([
        loadById(Trip, "encodedId name", reports.map((report) => report.trip)),
        loadById(TripUser, "name", reports.map((report) => report.reporter)),
        admins ?? loadAdminsById(reports.map((report) => report.reviewedBy))
    ]);
    return reports.map((report) => toReportDTO(report, { trips, reporters, reviewers }));
};

/**
 * Compteurs du sujet : tous les signalements du couple (subjectType, subjectId),
 * pas seulement ceux de la page ni ceux du voyage, en **une** agrégation.
 *
 * `anonymousReportCount` est un ajout assumé à la spec §6.1 : elle exige que
 * l'UI affiche le nombre d'anonymes avant qu'un opérateur tranche (§7), et aucun
 * champ de §6.1 ne le porte. `$eq` sur `null` matche aussi le champ absent —
 * un signalement du canal public n'a pas de clé `reporter` du tout.
 * @param {string} subjectType - type du sujet
 * @param {any} subjectId - id du sujet
 * @returns {Promise<{ subjectReportCount: number, anonymousReportCount: number }>}
 */
const countSubjectReports = async (subjectType, subjectId) => {
    // `aggregate` ne caste pas : un `subjectId` chaîne ne matcherait aucun
    // ObjectId stocké.
    const [counts] = await ContentReport.aggregate([
        { $match: { subjectType, subjectId: new mongoose.Types.ObjectId(String(subjectId)) } },
        {
            $group: {
                _id: null,
                subjectReportCount: { $sum: 1 },
                anonymousReportCount: { $sum: { $cond: [{ $eq: ["$reporter", null] }, 1, 0] } }
            }
        }
    ]);

    return {
        subjectReportCount: counts?.subjectReportCount ?? 0,
        anonymousReportCount: counts?.anonymousReportCount ?? 0
    };
};

/**
 * Charge un signalement ou jette un 404. Un id malformé répond 404 et non 422 :
 * un identifiant qui ne peut désigner aucune ligne n'est pas une erreur de
 * payload, et `findById` sur une valeur non-ObjectId lèverait un `CastError`
 * (500 hors du format `{ message }`).
 * @param {string} reportId - id du signalement
 * @returns {Promise<object>} document ContentReport
 * @throws {NotFoundError} id malformé ou signalement inconnu (404)
 */
const findReport = async (reportId) => {
    if (!isObjectIdString(reportId))
        throw new NotFoundError(`Report ${reportId} not found`);

    const report = await ContentReport.findOne({ _id: reportId }, REPORT_PROJECTION);
    if (!report)
        throw new NotFoundError(`Report ${reportId} not found`);
    return report;
};

/**
 * Détail d'un signalement : l'objet de la file, plus les quatre champs de
 * contexte (issue #87 et #88) — combien de signalements portent sur le même
 * sujet, dont combien d'anonymes, l'historique des décisions du sujet, et l'état
 * de modération courant du contenu.
 * @param {object} report - document ContentReport
 * @returns {Promise<object>} signalement + contexte
 */
const toReportDetail = async (report) => {
    const [counts, decisions, subject] = await Promise.all([
        countSubjectReports(report.subjectType, report.subjectId),
        ModerationDecision.find(
            { subjectType: report.subjectType, subjectId: report.subjectId },
            DECISION_PROJECTION,
            { limit: DETAIL_DECISIONS_LIMIT, sort: { createdAt: -1, _id: -1 } }
        ),
        // Le `trip` dénormalisé du signalement sert de contexte de résolution :
        // c'est ce qui rend un siège résolvable depuis le back-office, un
        // `TripUser` ne référençant pas son voyage.
        resolveSubject(report.subjectType, report.subjectId, report.trip)
    ]);

    // `decidedBy`, `reversedBy` et le relecteur sont résolus en une requête.
    const admins = await loadAdminsById([
        ...decisions.flatMap((decision) => [decision.decidedBy, decision.reversedBy]),
        report.reviewedBy
    ]);
    const [dto] = await toReportDTOs([report], { admins });

    return {
        ...dto,
        subjectReportCount: counts.subjectReportCount,
        anonymousReportCount: counts.anonymousReportCount,
        decisions: decisions.map((decision) => toDecisionDTO(decision, admins)),
        // `exists: false` = le contenu a été supprimé depuis le signalement
        // (l'auteur peut supprimer son message). Le snapshot `subjectText` reste
        // la preuve, et le registre des décisions survit au contenu.
        subject: {
            exists: subject !== null,
            moderation: subject ? summarizeModeration(subject.doc?.moderation) : null
        }
    };
};

/**
 * File de signalements, la plus récente d'abord. Aucun filtre par défaut sur le
 * statut : sans `status`, la file sert **tous** les statuts (l'écran L6 passe
 * `status=pending` explicitement).
 * @param {object} [filters] - `{ status, subjectType, reason, subjectId, from, to, cursor, limit }`
 * @returns {Promise<{ reports: object[], nextCursor: string|null }>}
 * @throws {InvalidError} valeur hors whitelist, date illisible, fenêtre inversée, curseur malformé (422)
 */
export const listReports = async ({ status, subjectType, reason, subjectId, from, to, cursor, limit } = {}) => {
    const statuses = parseList(status, CONTENT_REPORT_STATUSES, "status");
    const subjectTypes = parseList(subjectType, CONTENT_REPORT_SUBJECTS, "subjectType");
    const reasons = parseList(reason, CONTENT_REPORT_REASONS, "reason");
    const window = parseWindow(from, to);
    const scopedSubjectId = parseSubjectId(subjectId);
    const pageSize = sanitizeLimit(limit, DEFAULT_LIMIT, MAX_LIMIT);

    const conditions = [{ createdAt: { $gte: window.from, $lte: window.to } }];
    if (statuses)
        conditions.push({ status: { $in: statuses } });
    if (subjectTypes)
        conditions.push({ subjectType: { $in: subjectTypes } });
    if (reasons)
        conditions.push({ reason: { $in: reasons } });
    if (scopedSubjectId)
        conditions.push({ subjectId: scopedSubjectId });

    const cursorFilter = buildCursorFilter(cursor);
    if (cursorFilter)
        conditions.push(cursorFilter);

    const reports = await ContentReport.find({ $and: conditions }, REPORT_PROJECTION, {
        limit: pageSize,
        sort: { createdAt: -1, _id: -1 }
    });

    return {
        reports: await toReportDTOs(reports),
        nextCursor: buildNextCursor(reports, pageSize, ["createdAt", "_id"])
    };
};

/**
 * Détail d'un signalement.
 * @param {string} reportId - id du signalement
 * @returns {Promise<object>} `{ report: { …file, subjectReportCount, anonymousReportCount, decisions, subject } }`
 * @throws {NotFoundError} id malformé ou signalement inconnu (404)
 */
export const getReport = async (reportId) => {
    const report = await findReport(reportId);
    return { report: await toReportDetail(report) };
};

/**
 * Note de triage : optionnelle, trimée, vide -> null, 500 caractères max.
 * @param {*} note - valeur brute du corps
 * @returns {string|null} note normalisée
 * @throws {InvalidError} non textuelle ou trop longue (422)
 */
const normalizeNote = (note) => {
    if (note === undefined || note === null)
        return null;
    if (typeof note !== "string")
        throw new InvalidError("note must be a string");
    const trimmed = note.trim();
    if (trimmed.length > REVIEW_NOTE_MAX_LENGTH)
        throw new InvalidError(`note must be at most ${REVIEW_NOTE_MAX_LENGTH} characters`);
    return trimmed.length > 0 ? trimmed : null;
};

/**
 * Triage d'un signalement (spec admin §6.1 et issue #87 § Transitions) : aucune
 * conséquence sur le contenu.
 *
 * Transitions :
 * - `pending → reviewed|dismissed` : estampille `reviewedBy`/`reviewedAt`/`reviewNote` ;
 * - `reviewed|dismissed → reviewed|dismissed` : **no-op** (200, objet inchangé,
 *   aucune écriture) — rejouer un statut écraserait l'attribution du premier
 *   opérateur, et `reviewedBy` existe précisément pour dire *qui* a qualifié ;
 * - `→ pending` : `$unset` des trois champs, pas une remise à zéro — un
 *   signalement en attente ne porte pas de « reviewed by » résiduel.
 * @param {string} reportId - id du signalement
 * @param {object} payload - corps strict `{ status, note? }`
 * @param {string} adminId - compte admin auteur du triage
 * @returns {Promise<{ report: object }>} l'objet du détail, contexte recalculé
 * @throws {InvalidError} corps invalide (422)
 * @throws {NotFoundError} id malformé ou signalement inconnu (404)
 */
export const reviewReport = async (reportId, payload = {}, adminId) => {
    if (payload === null || typeof payload !== "object" || Array.isArray(payload))
        throw new InvalidError("Body must be a JSON object");

    const unexpected = Object.keys(payload).filter((key) => !TRIAGE_FIELDS.has(key));
    if (unexpected.length > 0)
        throw new InvalidError(`Unexpected field: ${unexpected[0]}`);

    const { status, note } = payload;
    if (!CONTENT_REPORT_STATUSES.includes(status))
        throw new InvalidError(`status must be one of: ${CONTENT_REPORT_STATUSES.join(", ")}`);
    const normalizedNote = normalizeNote(note);

    const report = await findReport(reportId);

    if (report.status === status) {
        // No-op : aucun acte de triage, donc aucune écriture. Le contexte est
        // recalculé pour que la réponse ait toujours la forme du détail.
        return { report: await toReportDetail(report) };
    }

    const update = status === "pending"
        ? { $set: { status }, $unset: { reviewedBy: "", reviewedAt: "", reviewNote: "" } }
        : { $set: { status, reviewedBy: adminId, reviewedAt: new Date(), reviewNote: normalizedNote } };

    await ContentReport.updateOne({ _id: report._id }, update);

    return { report: await toReportDetail(await findReport(reportId)) };
};
