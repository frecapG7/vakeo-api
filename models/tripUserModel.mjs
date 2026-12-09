import mongoose from "mongoose";

/**
 * One consent record: what was accepted, when, and whether it was withdrawn.
 * `version` is an opaque string — the client sends "1" and must read back "1".
 * `revokedAt` keeps the withdrawal on record (art. 7(3)); no record at all means
 * "never asked", and those two states must stay distinguishable.
 */
const consentRecordSchema = new mongoose.Schema({
    version: {
        type: String,
        required: true,
        maxLength: 50,
    },
    acceptedAt: {
        type: Date,
        required: true,
    },
    revokedAt: {
        type: Date,
        default: null,
    },
}, { _id: false });

/**
 * The two independent consents of a seat. One record per scope, not a history:
 * the re-acceptation gate only needs the current version, and accumulating every
 * superseded acceptance is retention art. 5(1)(e) asks us not to keep.
 * Strict mode drops any scope without a path here, so the shape is the whitelist.
 */
const consentSchema = new mongoose.Schema({
    cgu: {
        type: consentRecordSchema,
        required: false,
    },
    restrictions: {
        type: consentRecordSchema,
        required: false,
    },
}, { _id: false });

/**
 * TripUser schema
 * User naming must stay reserved for UserAccount one day
 *
 * The `token` field is the seat-claim marker:
 * - null  = seat is free (no one has claimed it)
 * - value = seat is claimed (the value is the identity secret for v3 auth)
 * Tokens are minted by `claimSeat`, not at creation.
 */
const tripUserSchema = new mongoose.Schema({
    name: {
        type: String,
        required: true,
        maxLength: 50
    },
    avatar: {
        type: String,
    },
    restrictions: {
        type: [String],
        required: false
    },
    /**
     * RGPD consent of the seat, one record per scope (see utils/consents.mjs).
     * Optional: a seat created by an older client has no field at all, and that
     * absence means "never asked" — it must not be read as a refusal.
     */
    consent: {
        type: consentSchema,
        required: false,
        default: undefined,
    },
    token: {
        type: String,
        select: false,
        index: {
            unique: true,
            partialFilterExpression: { token: { $type: "string" } },
        },
    }
});

export default mongoose.model("TripUser", tripUserSchema);