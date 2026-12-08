import mongoose from "mongoose";
import Trip from "../models/tripModel.mjs";
import { InvalidError } from "../utils/errors.mjs";
import { applyConsent, storedConsent } from "../utils/consents.mjs";
import TripUser from "../models/tripUserModel.mjs";
import crypto from "node:crypto";


export const getTripUserById = async (id) => {
    return await TripUser.findById(id);
}

/**
 * Look up a TripUser by their secret token (v3 auth).
 * @param {string} token
 * @returns {Promise<object|null>}
 */
export const getTripUserByToken = async (token) => {
    if (!token) return null;
    return await TripUser.findOne({ token }).select("+token");
}

/**
 * Look up TripUsers by their secret tokens in a single query (batch hydrate).
 * @param {string[]} tokens
 * @returns {Promise<object[]>} the matching TripUsers, with token selected
 */
export const getTripUsersByTokens = async (tokens) => {
    if (!tokens?.length) return [];
    return await TripUser.find({ token: { $in: tokens } }).select("+token");
}

/**
 * Ids of the currently claimed seats (token set) among the given seat ids.
 * Lets read endpoints expose seat occupancy (`claimed` boolean) without ever
 * selecting the tokens themselves.
 * @param {Array} tripUserIds - ids of the trip's seats
 * @returns {Promise<Set<string>>} the claimed seat ids
 */
export const getClaimedSeatIds = async (tripUserIds) => {
    if (!tripUserIds?.length) return new Set();
    const claimed = await TripUser.find({
        _id: { $in: tripUserIds },
        token: { $ne: null },
    }).select("_id");
    return new Set(claimed.map((u) => String(u._id)));
}

/**
 * Mint a fresh token for a TripUser, replacing the old one.
 * @param {string} tripUserId
 * @returns {Promise<string|null>} the new token, null when the seat is gone
 */
export const rotateTripUserToken = async (tripUserId) => {
    const newToken = crypto.randomBytes(32).toString("base64url");
    const updated = await TripUser.findByIdAndUpdate(
        tripUserId,
        { token: newToken },
        { returnDocument: "after" }
    ).select("+token");
    return updated?.token ?? null;
}

/**
 * Record or withdraw a consent on an existing seat. The client resends its consent
 * on every join and after every reinstall, so this is idempotent: replaying an
 * already accepted version keeps the original acceptance date (utils/consents.mjs).
 * Read-modify-write on a single seat — the only concurrency here is one client
 * joining from one device, and a lost duplicate is sent again on the next join.
 * @param {string} tripUserId
 * @param {object} consent - { [scope]: { version, acceptedAt?, revokedAt? } }
 * @returns {Promise<object|null>} the updated TripUser, or null when the seat is gone
 */
export const setConsent = async (tripUserId, consent) => {
    const user = await TripUser.findById(tripUserId);
    if (!user)
        return null;
    const applied = applyConsent(user.consent, consent);
    // An empty result means "nothing recorded": keep the field absent rather than
    // storing an empty object, so absence still means "never asked".
    user.consent = storedConsent(applied);
    await user.save();
    return user;
}

/**
 * The consent fields a claim writes. A seat is only claimed while it is free, and a
 * free seat carries no consent (`releaseSeat` erases it, `addSeatsToTrip` refuses one
 * given by someone else), so the holder's payload is the whole record.
 * @param {object|null} consent
 * @returns {object} fields to add to the claim update, {} when nothing is recorded
 */
const claimedConsentFields = (consent) => {
    if (!consent)
        return {};
    // A withdrawal-only payload records nothing: keep the field absent rather than
    // storing `{}`, so absence keeps meaning "never asked".
    const stored = storedConsent(applyConsent(undefined, consent));
    return stored ? { consent: stored } : {};
};

/**
 * Atomically claim a free seat by minting a token on it.
 * Uses a conditional update so two simultaneous claims can't both succeed.
 *
 * The consent rides in that same update: recorded afterwards, a failure would leave
 * the seat claimed with a token the caller never receives — or, on a switch, strip
 * the member of the seat they were sitting on.
 * @param {string} tripUserId
 * @param {object} [options] - `consent` to record on the claimed seat, plus mongoose
 *   options (e.g. session, for use in a transaction)
 * @returns {Promise<object|null>} the TripUser with token, or null if already claimed
 */
export const claimSeat = async (tripUserId, { consent, ...options } = {}) => {
    const newToken = crypto.randomBytes(32).toString("base64url");
    const claimed = await TripUser.findOneAndUpdate(
        { _id: tripUserId, token: null },
        { token: newToken, ...claimedConsentFields(consent) },
        { returnDocument: "after", ...options }
    ).select("+token");
    return claimed;
}

/**
 * Release a seat: the seat becomes free for someone else, and everything that
 * belonged to its previous holder goes with the token.
 *
 * `restrictions` are art. 9 data (halal, kosher, vegan…) and `consent` is their
 * legal basis: keeping them on a free seat would hand the next claimant
 * preferences they never expressed and a consent record they never gave. The seat
 * is a slot, not a person, so erasing is the whole point (art. 5(1)(e), art. 17).
 * `switchSeat` releases through this same function, so a seat switch cleans the
 * seat being left too.
 * @param {object} [options] - mongoose options (e.g. session, for use in a transaction)
 * @param {string} tripUserId
 * @returns {Promise<object|null>}
 */
export const releaseSeat = async (tripUserId, options = {}) => {
    return await TripUser.findByIdAndUpdate(
        tripUserId,
        { $unset: { token: "", restrictions: "", consent: "" } },
        { returnDocument: "after", ...options }
    );
}

/**
 * Atomically move a member to a new seat: mint a token on the target seat and
 * release the previous one in the same transaction. The claim stays conditional
 * (`token: null`), so an already-taken target seat rolls the whole move back
 * and the previous seat is left untouched.
 * @param {string} previousTripUserId - the seat to release once the new one is claimed
 * @param {string} tripUserId - the seat to claim
 * @param {object} [options] - `consent` recorded on the claimed seat in that same
 *   transaction; no other option is accepted, the transaction belongs to this function
 * @returns {Promise<object|null>} the newly claimed TripUser with token, or null if taken
 */
export const switchSeat = async (previousTripUserId, tripUserId, { consent, ...options } = {}) => {
    // The move owns its session: an incoming one would be silently ignored and the
    // writes would land outside the caller's transaction, so refuse it instead.
    if (Object.keys(options).length > 0)
        throw new TypeError("Cannot switch seats: switchSeat opens its own transaction and accepts no other option");
    const session = await mongoose.startSession();
    try {
        let claimed = null;
        await session.withTransaction(async () => {
            claimed = await claimSeat(tripUserId, { session, consent });
            if (claimed)
                await releaseSeat(previousTripUserId, { session });
        });
        return claimed;
    } finally {
        await session.endSession();
    }
}

export const createTripUsers = async (users = []) => {

    const newUsers = users.map(async (user) => createTripUser(user));
    const savedUsers = await Promise.all(newUsers);
    return savedUsers;
}

export const createTripUser = async (user, options = {}) => {
    const newUser = buildTripUser(user);
    return await newUser.save(options);
}


/**
 * Build an unsaved seat. `consent` is optional: it is recorded on the creation
 * write itself, so a seat never exists for one round-trip without the consent its
 * holder just accepted.
 * @param {object} user - { name, avatar, consent? }
 * @returns {object} the unsaved TripUser
 */
export const buildTripUser = ({ name, avatar, consent }) => {
    const user = new TripUser({
        name,
        avatar,
    });
    const applied = storedConsent(applyConsent(undefined, consent));
    if (applied)
        user.consent = applied;
    return user;
}

/**
 * Create new seats and attach them to a trip in a single transaction.
 * Every entry is validated before any write; the seats are appended in one
 * conditional update that only matches while there is room for all of them,
 * so concurrent calls cannot exceed the 20-seat limit and a refused or
 * failed append rolls back the created TripUsers (no orphaned seats).
 * @param {string} tripId
 * @param {Array} users - [{ name, avatar }]
 * @returns {Promise<object[]>} the created TripUsers, in payload order
 */
export const addSeatsToTrip = async (tripId, users) => {
    if (!Array.isArray(users) || users.length === 0)
        throw new InvalidError("Cannot add users: `users` must be a non-empty array");
    for (const user of users) {
        if (user?._id)
            throw new InvalidError("Cannot add users: entries with `_id` are not supported — updates go through PUT /trips/:tripId/users/:tripUserId");
        if (!user?.name)
            throw new InvalidError("Cannot add user: `name` is required");
        // A consent is given by the seat holder, never by whoever creates the seat:
        // accepting it here would let a member pre-stamp a forged record on a seat
        // someone else will claim, whose own replay of that version would then no-op.
        if (user?.consent)
            throw new InvalidError("Cannot add user: `consent` cannot be set on a seat entry — it is recorded when the holder accepts it");
    }

    const session = await mongoose.startSession();
    let savedUsers = null;
    try {
        await session.withTransaction(async () => {
            savedUsers = [];
            const newIds = [];
            for (const user of users) {
                const newUser = await createTripUser(user, { session });
                newIds.push(newUser._id);
                savedUsers.push(newUser);
            }
            const result = await Trip.updateOne(
                { _id: tripId, $expr: { $lte: [{ $size: "$users" }, 20 - newIds.length] } },
                { $push: { users: { $each: newIds } } },
                { session }
            );
            if (result.modifiedCount === 0)
                throw new InvalidError("Cannot add user: trip already has the maximum number of users");
        });
        return savedUsers;
    } finally {
        await session.endSession();
    }
}