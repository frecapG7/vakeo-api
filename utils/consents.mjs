/**
 * Pure helpers handling the RGPD consent of a seat.
 *
 * One record per scope (`consent: { cgu?, restrictions? }`), each holding the
 * version that was accepted, when, and whether it was withdrawn. An append-only
 * version history was tried first and dropped: the re-acceptation gate only needs
 * the current version, and keeping every superseded acceptance is retention
 * (art. 5(1)(e)) that answers a question nobody asks on a two-scope app.
 *
 * Absence is not withdrawal: no record means "never asked", a record with
 * `revokedAt` filled means withdrawn (art. 7(3)). Collapsing the two would make
 * the withdrawal impossible to demonstrate.
 *
 * `version` is an opaque string on purpose: coercing it to a number would make the
 * client read back `1` where it sent "1", and it would re-ask consent on every
 * launch, on every device.
 *
 * Read and write share the same shape: the client sends back what it read, so an
 * untouched consent is a no-op and the routes need no mapping.
 */

import { InvalidError } from "./errors.mjs";

export const CONSENT_SCOPES = ["cgu", "restrictions"];

const MAX_VERSION_LENGTH = 50;

const toDate = (value, field, scope) => {
    const date = value instanceof Date ? value : new Date(value ?? Date.now());
    if (Number.isNaN(date.getTime()))
        throw new InvalidError(`Invalid consent for "${scope}": \`${field}\` is not a valid date`);
    return date;
};

/**
 * Consent dates are declared by the client (the acceptance date lives in its
 * storage): a wrong device clock — or a hostile one — must not date a consent
 * event in the future.
 */
const notInFuture = (date) => (date.getTime() > Date.now() ? new Date() : date);

/**
 * Mongoose nested documents expose subdocuments; the helpers below work on plain
 * objects so nothing is mutated through the driver types.
 * @param {any} consent
 * @returns {object} a plain copy, {} when absent
 */
const toPlainConsent = (consent) => {
    if (!consent || typeof consent !== "object")
        return {};
    if (typeof consent.toObject === "function")
        return consent.toObject() ?? {};
    return { ...consent };
};

const normalizeEntry = (scope, entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
        throw new InvalidError(`Invalid consent for "${scope}": expected an object`);

    if (typeof entry.version !== "string" || entry.version.trim() === "")
        throw new InvalidError(`Invalid consent for "${scope}": \`version\` is required and must be a string`);
    if (entry.version.trim().length > MAX_VERSION_LENGTH)
        throw new InvalidError(`Invalid consent for "${scope}": \`version\` must be at most ${MAX_VERSION_LENGTH} characters`);

    return {
        version: entry.version.trim(),
        acceptedAt: notInFuture(toDate(entry.acceptedAt, "acceptedAt", scope)),
        revokedAt: entry.revokedAt == null ? null : notInFuture(toDate(entry.revokedAt, "revokedAt", scope)),
    };
};

/**
 * Validates and normalizes an incoming consent payload, without applying it.
 *
 * Split from `applyConsent` so callers that mutate before they can apply — a seat
 * claim, a seat creation — can reject a bad payload *first*, instead of throwing
 * after the write has landed.
 *
 * @param {object} incoming - { [scope]: { version, acceptedAt?, revokedAt? } }
 * @returns {object|null} the normalized payload, null when there is nothing to record
 */
export const normalizeConsent = (incoming) => {
    if (incoming == null)
        return null;
    if (typeof incoming !== "object" || Array.isArray(incoming))
        throw new InvalidError("Invalid consent: expected an object keyed by scope");

    const normalized = {};
    for (const scope of Object.keys(incoming)) {
        if (!CONSENT_SCOPES.includes(scope))
            throw new InvalidError(`Invalid consent: unknown scope "${scope}"`);
        // A missing scope means "not provided", never "withdrawn"
        if (incoming[scope] == null)
            continue;
        normalized[scope] = normalizeEntry(scope, incoming[scope]);
    }

    return Object.keys(normalized).length > 0 ? normalized : null;
};

/**
 * The value to persist for a computed consent.
 *
 * An empty result means "nothing to record" — a withdrawal of a scope the seat never
 * accepted, or a payload that applied to nothing. Storing `{}` there would break the
 * "absence means never asked" distinction, so the field is left absent instead. The
 * guard lives here rather than at each write point (claim, `setConsent`,
 * `buildTripUser`, PUT), where it had already been forgotten once.
 * @param {object} applied
 * @returns {object|undefined} what to store, undefined when there is nothing to store
 */
export const storedConsent = (applied) =>
    Object.keys(applied ?? {}).length > 0 ? applied : undefined;

/**
 * Applies an incoming consent payload to the consent of a seat, without mutating it.
 * The payload is fully validated before anything is applied (see normalizeConsent).
 *
 * - acceptance of a version already active: no-op. The client resends its consent on
 *   every join and after every reinstall, so replaying it must not move `acceptedAt`
 *   — the acceptance date is the whole point of the record;
 * - acceptance of a new version, or a fresh acceptance after a withdrawal: the record
 *   is replaced (new version, new date, `revokedAt` back to null);
 * - withdrawal (`revokedAt` set): stamps the active record. Withdrawing a scope never
 *   accepted is a no-op, not an error — it must not break the caller.
 *
 * @param {any} consent - current consent (nested document or plain object)
 * @param {object} incoming - { [scope]: { version, acceptedAt?, revokedAt? } }
 * @returns {object} the new consent
 */
export const applyConsent = (consent, incoming) => {
    const applied = toPlainConsent(consent);
    const normalized = normalizeConsent(incoming);
    if (!normalized)
        return applied;

    for (const scope of Object.keys(normalized)) {
        const entry = normalized[scope];
        const recorded = applied[scope];

        if (entry.revokedAt) {
            if (recorded && !recorded.revokedAt)
                applied[scope] = { ...recorded, revokedAt: entry.revokedAt };
            continue;
        }

        if (recorded && !recorded.revokedAt && recorded.version === entry.version)
            continue;

        applied[scope] = {
            version: entry.version,
            acceptedAt: entry.acceptedAt,
            revokedAt: null,
        };
    }

    return applied;
};
