import mongoose from "mongoose";
import Message from "../models/messageModel.mjs";
import Event from "../models/eventModel.mjs";
import Trip from "../models/tripModel.mjs";
import TripUser from "../models/tripUserModel.mjs";
import TripStop from "../models/tripStopModel.mjs";
import { Poll } from "../models/pollModel.mjs";
import Link from "../models/linkModel.mjs";
import Good from "../models/goodModel.mjs";
import ContentReport, {
    CONTENT_REPORT_REASONS,
    CONTENT_REPORT_SUBJECTS
} from "../models/contentReportModel.mjs";
import { ForbiddenError, InvalidError, NotFoundError } from "../utils/errors.mjs";
import { normalizeReporterEmail } from "../utils/reporterEmail.mjs";

export { CONTENT_REPORT_REASONS, CONTENT_REPORT_SUBJECTS };

const COMMENT_MAX_LENGTH = 500;
const SUBJECT_TEXT_MAX_LENGTH = 500;

/**
 * Per-subject resolution rules. `text` snapshots what was reported, `owners`
 * feeds the self-report rejection (empty when the model carries no creator).
 * `tripScoped` = the document has a `trip` field, so it can be located from the
 * public channel without a trip context.
 */
const SUBJECTS = {
    message: {
        model: Message,
        // `moderation` est ajouté à la projection pour le back-office : le
        // détail d'un signalement expose l'état du message masqué. Le service de
        // signalement, lui, ne masque jamais rien — il garde l'accès au texte
        // d'origine, c'est de la donnée interne.
        projection: "text user moderation",
        tripScoped: true,
        text: (doc) => doc.text,
        owners: (doc) => [doc.user]
    },
    event: {
        model: Event,
        projection: "name details owners",
        tripScoped: true,
        text: (doc) => joinText(doc.name, doc.details),
        owners: (doc) => doc.owners ?? []
    },
    trip: {
        model: Trip,
        projection: "name description",
        tripScoped: false,
        text: (doc) => joinText(doc.name, doc.description),
        owners: () => []
    },
    tripUser: {
        model: TripUser,
        projection: "name",
        tripScoped: false,
        text: (doc) => doc.name,
        owners: (doc) => [doc._id]
    },
    tripStop: {
        model: TripStop,
        projection: "name createdBy",
        tripScoped: true,
        text: (doc) => doc.name,
        owners: (doc) => [doc.createdBy]
    },
    poll: {
        model: Poll,
        projection: "question createdBy",
        tripScoped: true,
        text: (doc) => doc.question,
        owners: (doc) => [doc.createdBy]
    },
    link: {
        model: Link,
        projection: "title url",
        tripScoped: true,
        text: (doc) => joinText(doc.title, doc.url),
        owners: () => []
    },
    good: {
        model: Good,
        projection: "name createdBy",
        tripScoped: true,
        text: (doc) => doc.name,
        owners: (doc) => [doc.createdBy]
    }
};

function joinText(...parts) {
    return parts.filter(Boolean).join(" · ");
}

// Extractors read raw schema fields, whose maxlength can drift above the report
// cap (Link has none at all) and legacy documents can predate it. Cap once, here,
// so no extractor has to remember it: a snapshot that overflows would fail
// validation and surface as a 500 instead of a stored report.
const capSubjectText = (text) => (text ?? "").slice(0, SUBJECT_TEXT_MAX_LENGTH);

const assertValidSubjectType = (subjectType) => {
    if (!CONTENT_REPORT_SUBJECTS.includes(subjectType))
        throw new InvalidError(`subjectType must be one of: ${CONTENT_REPORT_SUBJECTS.join(", ")}`);
};

const assertValidReason = (reason) => {
    if (!CONTENT_REPORT_REASONS.includes(reason))
        throw new InvalidError(`Reason must be one of: ${CONTENT_REPORT_REASONS.join(", ")}`);
};

/**
 * A JSON body can carry anything. bson's ObjectId.isValid() has historically
 * accepted non-strings (numbers and booleans up to bson 4), and any value that
 * slips through reaches Model.findOne() and throws a CastError — a 500 that
 * breaks the uniform-202 contract of the public channel. Requiring a string
 * keeps that contract independent of the bson version.
 */
const isObjectIdString = (value) => typeof value === "string" && mongoose.Types.ObjectId.isValid(value);

// Optional free-text: trimmed, nulled when empty, capped at COMMENT_MAX_LENGTH.
const normalizeComment = (comment) => {
    if (comment === undefined || comment === null)
        return null;
    if (typeof comment !== "string")
        throw new InvalidError("Comment must be a string");
    const trimmed = comment.trim();
    if (trimmed.length > COMMENT_MAX_LENGTH)
        throw new InvalidError(`Comment must be at most ${COMMENT_MAX_LENGTH} characters`);
    return trimmed.length > 0 ? trimmed : null;
};

/**
 * Charge le sujet pour le back-office (issue #87 : `resolveSubject` est
 * l'enveloppe publique de `loadSubject`, **jamais une copie de la table
 * `SUBJECTS`** — une copie divergerait au premier type ajouté).
 *
 * Elle renvoie le descriptif complet (`doc`, `trip`, `subjectText`, `owners`) et
 * pas un simple booléen : le détail d'un signalement en dérive `subject.exists`,
 * et L3 en dérive le `trip` de sa décision. `tripId` est optionnel — le
 * back-office n'a pas de contexte de voyage, sauf pour un siège, qu'il peut
 * scoper avec le `trip` dénormalisé du signalement (un `TripUser` ne référence
 * pas son voyage).
 * @param {string} subjectType - type du sujet (whitelist CONTENT_REPORT_SUBJECTS)
 * @param {string} subjectId - id du sujet
 * @param {string|null} [tripId] - contexte de voyage, quand il est connu
 * @returns {Promise<{ doc: object, trip: any, subjectText: string, owners: any[] }|null>} `null` si introuvable
 */
export const resolveSubject = (subjectType, subjectId, tripId = null) => loadSubject(subjectType, subjectId, tripId);

/**
 * Loads the reported document, enforcing the trip scope when a trip context is
 * known (seat channel). Returns null when the subject does not exist inside the
 * trip — the caller decides whether that is a 404 or a silent drop.
 * @returns {Promise<{ doc: object, trip: any, subjectText: string, owners: any[] } | null>}
 */
const loadSubject = async (subjectType, subjectId, tripId = null) => {
    const subject = SUBJECTS[subjectType];

    if (subjectType === "trip") {
        // The reported item is the trip itself: no `trip` field to match on.
        const trip = await subject.model.findOne({ _id: subjectId }, subject.projection);
        if (!trip)
            return null;
        if (tripId && String(trip._id) !== String(tripId))
            return null;
        return { doc: trip, trip: trip._id, subjectText: capSubjectText(subject.text(trip)), owners: subject.owners(trip) };
    }

    if (subjectType === "tripUser") {
        // A seat carries no trip ref (see docs/v3-notes.md): without a trip
        // context there is no way to scope it, so the public channel cannot
        // resolve this subject type.
        if (!tripId)
            return null;
        if (!(await Trip.exists({ _id: tripId, users: subjectId })))
            return null;
        const seat = await subject.model.findOne({ _id: subjectId }, subject.projection);
        if (!seat)
            return null;
        return { doc: seat, trip: tripId, subjectText: capSubjectText(subject.text(seat)), owners: subject.owners(seat) };
    }

    const filter = { _id: subjectId, ...(tripId ? { trip: tripId } : {}) };
    const doc = await subject.model.findOne(filter, subject.projection);
    if (!doc)
        return null;
    return { doc, trip: tripId ?? doc.trip, subjectText: capSubjectText(subject.text(doc)), owners: subject.owners(doc) };
};

const buildReport = ({ subjectType, subjectId, trip, reporter, reporterEmail, reason, comment, subjectText }) => ({
    subjectType,
    subjectId,
    trip,
    reporter,
    // Clé OMISE quand il n'y a pas d'adresse (jamais `null`) : l'index
    // `{ reporterEmail: 1 }` est sparse, et des `null` écrits sur chaque ligne
    // le rempliraient de valeurs nulles jusqu'à le rendre décoratif.
    ...(reporterEmail ? { reporterEmail } : {}),
    reason,
    comment,
    subjectText
});

/**
 * Masquage À LA SORTIE du snapshot de la réponse v3, quand le sujet est
 * actuellement retiré (issue #88, décision D-L3-5).
 *
 * Pourquoi masquer à la sortie et pas en base : le snapshot stocké est la preuve
 * interne de l'art. 17 (l'auteur peut éditer ou supprimer juste après, et le
 * texte d'un contenu retiré n'est jamais effacé). Seule la lecture publique le
 * masque, et `/admin` continue de le servir. Le signalement d'un sujet retiré
 * reste **accepté** (une notification DCA/DSA reste légitime, et refuser ferait
 * perdre la trace) : c'est la réponse qui ne doit plus porter le texte.
 *
 * Sans ça, `POST /v3/trips/:tripId/reports` sur un message déjà masqué rendait
 * jusqu'à 500 caractères du texte retiré — sur le chemin de création comme sur
 * celui de l'anti-doublon (`alreadyReported`), qui renvoie le snapshot d'origine.
 * @param {object} report - document ContentReport (ou objet plat)
 * @param {boolean} subjectRemoved - le sujet est-il un message actuellement retiré ?
 * @returns {object} le rapport tel qu'il doit sortir de la surface v3
 */
const toV3Report = (report, subjectRemoved) => {
    if (!subjectRemoved)
        return report;
    const plain = typeof report?.toObject === "function" ? report.toObject() : report;
    return { ...plain, subjectText: null };
};

/**
 * Seat channel: a trip member reports one item of the trip.
 * Idempotent per (subject, reporter): a second report returns the existing one
 * with `alreadyReported: true` instead of throwing, so the client can settle its
 * "already reported" state without an error path.
 * @param {string} tripId - trip of the reported item (route scope)
 * @param {string} reporterId - reporting seat
 * @param {object} payload - `{ subjectType, subjectId, reason, comment?, reporterEmail? }`
 * @returns {Promise<{ report: object, alreadyReported: boolean }>}
 */
export const reportContent = async (tripId, reporterId, { subjectType, subjectId, reason, comment, reporterEmail } = {}) => {
    assertValidSubjectType(subjectType);
    assertValidReason(reason);
    const normalizedComment = normalizeComment(comment);
    const normalizedReporterEmail = normalizeReporterEmail(reporterEmail);

    if (!isObjectIdString(subjectId))
        throw new NotFoundError(`${subjectType} ${subjectId} not found`);

    const subject = await loadSubject(subjectType, subjectId, tripId);
    if (!subject)
        throw new NotFoundError(`${subjectType} ${subjectId} not found`);
    if (subject.owners.some((owner) => String(owner) === String(reporterId)))
        throw new ForbiddenError("You cannot report your own content");

    const payload = buildReport({
        subjectType,
        subjectId: subject.doc._id,
        trip: subject.trip,
        reporter: reporterId,
        reporterEmail: normalizedReporterEmail,
        reason,
        comment: normalizedComment,
        // Le DOCUMENT stocke toujours le snapshot intégral (preuve interne) ;
        // c'est la réponse qui est masquée plus bas si le sujet est retiré.
        subjectText: subject.subjectText
    });

    // Sujet actuellement retiré : la réponse v3 ne porte plus son texte, sur les
    // DEUX chemins de retour (création et anti-doublon).
    const subjectRemoved = subjectType === "message" && subject.doc?.moderation?.state === "removed";

    try {
        return { report: toV3Report(await ContentReport.create(payload), subjectRemoved), alreadyReported: false };
    } catch (error) {
        if (error?.code !== 11000)
            throw error;
        // Unique (subject, reporter) index tripped: the report already exists.
        const existing = await ContentReport.findOne({ subjectType, subjectId: subject.doc._id, reporter: reporterId });
        if (existing)
            return { report: toV3Report(existing, subjectRemoved), alreadyReported: true };
        // The conflicting row was deleted between the insert and this read: retry
        // the insert rather than answering 200 with a null report. If the
        // duplicate trips a second time, that error surfaces instead of a fake
        // success — the client can retry, which the idempotency makes safe.
        return { report: toV3Report(await ContentReport.create(payload), subjectRemoved), alreadyReported: false };
    }
};

/**
 * Public channel — no seat required (DSA art. 16: any individual or entity must
 * be able to notify illegal content). No identity is stored, so no anti-doublon
 * is possible either: several anonymous reports of one item stay separate rows,
 * and they are triage signals that never justify a decision on their own.
 *
 * The outcome is deliberately uniform — `{ received: true }` for an unknown,
 * malformed or unscopable subject as well, so the endpoint is not an existence
 * oracle.
 *
 * `reporterEmail` is optional here too (art. 16 puts the two channels on the
 * same footing): it is the only way an anonymous reporter can be answered, and
 * capturing it now is what makes the deferred acknowledgement (L9) possible
 * without touching the schema again. It never breaks the uniform 202 — a
 * malformed address is a payload error (422), not a subject-existence signal.
 * @param {object} payload - `{ subjectType, subjectId, reason, comment?, reporterEmail? }`
 * @returns {Promise<{ received: true }>}
 */
export const reportContentAnonymously = async ({ subjectType, subjectId, reason, comment, reporterEmail } = {}) => {
    assertValidSubjectType(subjectType);
    assertValidReason(reason);
    const normalizedComment = normalizeComment(comment);
    const normalizedReporterEmail = normalizeReporterEmail(reporterEmail);

    if (!isObjectIdString(subjectId))
        return { received: true };

    const subject = await loadSubject(subjectType, subjectId);
    if (!subject)
        return { received: true };

    await ContentReport.create(buildReport({
        subjectType,
        subjectId: subject.doc._id,
        trip: subject.trip,
        reporter: null,
        reporterEmail: normalizedReporterEmail,
        reason,
        comment: normalizedComment,
        subjectText: subject.subjectText
    }));
    return { received: true };
};

/**
 * Ids, among `subjectIds`, that `reporterId` already reported in this trip for
 * that subject type. Backs the `reportedByMe` flag of the message lists. One
 * indexed query per listing; no-op for anonymous callers.
 * @returns {Promise<Set<string>>}
 */
export const getReportedSubjectIds = async (tripId, reporterId, subjectType, subjectIds = []) => {
    if (!reporterId || subjectIds.length === 0)
        return new Set();

    const ids = await ContentReport.distinct("subjectId", {
        trip: tripId,
        subjectType,
        reporter: reporterId,
        subjectId: { $in: subjectIds }
    });
    return new Set(ids.map(String));
};
