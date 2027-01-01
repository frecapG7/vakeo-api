import mongoose from "mongoose";

/**
 * A moderation report filed against one piece of user-generated content of a
 * trip: a chat message, an event, the trip itself, a seat, a stop, a poll, a
 * link or a good. DSA art. 16 puts every "specific item of information" on the
 * same footing, so the collection is content-agnostic.
 *
 * Standalone collection rather than an array on the reported document, on
 * purpose:
 * - the unique (subjectType, subjectId, reporter) index makes "one report per
 *   member and per item" atomic,
 * - no `reports` path ever rides along a projection of the reported document,
 *   so the author cannot learn who reported them from the normal endpoints,
 * - reports survive the hard delete of the reported document (messages are
 *   deleted with findOneAndDelete),
 * - the moderation queue is a plain indexed query on (trip, createdAt).
 *
 * Two entry points feed it: the seat-token route (identified reporter) and the
 * public /reports route (anonymous, reporter null).
 */
export const CONTENT_REPORT_SUBJECTS = [
    "message",
    "event",
    "trip",
    "tripUser",
    "tripStop",
    "poll",
    "link",
    "good"
];

export const CONTENT_REPORT_REASONS = ["spam", "harassment", "illicit", "other"];

export const CONTENT_REPORT_STATUSES = ["pending", "reviewed", "dismissed"];

const contentReportSchema = new mongoose.Schema({
    subjectType: {
        type: String,
        enum: CONTENT_REPORT_SUBJECTS,
        required: true
    },
    // Polymorphic: points into the collection named by subjectType. Kept as a
    // bare ObjectId (no ref) — the subject model is resolved by the service,
    // which also runs the trip-scoping rules.
    subjectId: {
        type: mongoose.Schema.Types.ObjectId,
        required: true
    },
    // Denormalised so the moderation queue never joins on the subject.
    // `ref` here is a populate() hint only: MongoDB has no foreign keys and no
    // cascade semantics, and deleting a trip cascades to nothing in this
    // codebase (Trip.deleteTrip is a plain findByIdAndDelete). A report outlives
    // its trip and its subject on purpose — subjectText is the snapshot that
    // keeps the trail readable once the origin is gone.
    trip: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Trip",
        required: true
    },
    reporter: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "TripUser",
        // null = public channel report (any individual, no seat — DSA art. 16).
        required: false
    },
    // Contact address of the reporter (DSA art. 16, decision D9): captured, not
    // sent — there is no SMTP infrastructure in v1, the deferred acknowledgement
    // is lot L9. Optional on both channels (the mobile app only starts sending
    // it later), normalized by utils/reporterEmail.mjs.
    //
    // **La clé est ABSENTE quand il n'y a pas d'adresse, jamais `null`** :
    // l'index `{ reporterEmail: 1 }` est sparse, et des `null` écrits partout le
    // rempliraient de valeurs nulles au point de le rendre décoratif.
    reporterEmail: {
        type: String,
        maxlength: 254,
        lowercase: true,
        trim: true,
        required: false
    },
    reason: {
        type: String,
        enum: CONTENT_REPORT_REASONS,
        required: true
    },
    comment: {
        type: String,
        maxlength: 500,
        required: false
    },
    // Snapshot of the reported text at report time: the author can delete or
    // edit their content after being reported, the report must keep the wording.
    subjectText: {
        type: String,
        required: true,
        maxlength: 500
    },
    status: {
        type: String,
        enum: CONTENT_REPORT_STATUSES,
        default: "pending"
    },
    // Triage (spec admin §4.3 et §6.1): who handled the report, when, and with
    // which note. Cleared when the report goes back to `pending`, so the queue
    // never displays a phantom triage. Triage has no effect on the content —
    // only a ModerationDecision does (spec admin §7).
    reviewedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "AdminUser",
        required: false
    },
    reviewedAt: {
        type: Date,
        required: false
    },
    reviewNote: {
        type: String,
        maxlength: 500,
        required: false
    }
}, {
    timestamps: true
});

// Anti-doublon: at most one report per (subject, reporter). Partial on purpose:
// public channel reports carry `reporter: null`, and a plain unique index would
// collapse every anonymous report of an item into a single row.
contentReportSchema.index(
    { subjectType: 1, subjectId: 1, reporter: 1 },
    { unique: true, partialFilterExpression: { reporter: { $type: "objectId" } } }
);
// Moderation queue: a trip's reports, newest first.
contentReportSchema.index({ trip: 1, createdAt: -1 });
// Moderation queue of the back-office (spec admin §4.3, lot L2): the front
// filters by status (several statuses at once are a `$in`), newest first. A
// listing with no status filter has no covering index — assumed, the window is
// bounded to 30 days by default.
contentReportSchema.index({ status: 1, createdAt: -1 });
// Deferred acknowledgement (art. 16): sparse, because most reports carry no
// address (the seat channel does not send one) and must not bloat the index.
// The sparse option only pays off because the service NEVER writes
// `reporterEmail: null` — the key is omitted when there is no address.
contentReportSchema.index({ reporterEmail: 1 }, { sparse: true });
// Pas de `{ createdAt: -1 }` ici : il appartient à L4 (totaux et séries, issue
// #87 § Modèle de données). Conséquence assumée en L2 : une requête de file sans
// filtre `status` n'a pas d'index couvrant sur `createdAt` ; elle reste bornée
// par la fenêtre de 30 jours par défaut.

export default mongoose.model("ContentReport", contentReportSchema);
