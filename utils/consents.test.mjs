import { InvalidError } from "./errors.mjs";
import { applyConsent, normalizeConsent, storedConsent } from "./consents.mjs";

// Relative dates: the helper clamps anything in the future, so fixed dates would
// make these tests depend on the machine clock.
const HOUR = 3600 * 1000;
const ACCEPTED_AT = new Date(Date.now() - 24 * HOUR);
const LATER_AT = new Date(Date.now() - HOUR);
const REVOKED_AT = new Date(Date.now() - 30 * 60 * 1000);
const REVOKED_LATER_AT = new Date(Date.now() - 10 * 60 * 1000);

const ACCEPTED = { version: "1", acceptedAt: ACCEPTED_AT.toISOString() };

describe("applyConsent — acceptance", () => {
    test("records a first acceptance with the version kept as an opaque string", () => {
        const consent = applyConsent(undefined, { cgu: ACCEPTED });

        expect(consent).toEqual({
            cgu: { version: "1", acceptedAt: ACCEPTED_AT, revokedAt: null },
        });
        // "1" must stay "1": a numeric cast would make the client re-ask consent on
        // every launch because 1 !== "1".
        expect(typeof consent.cgu.version).toBe("string");
    });

    test("defaults acceptedAt to now when the client omits it", () => {
        const before = Date.now();
        const consent = applyConsent(undefined, { cgu: { version: "1" } });

        expect(consent.cgu.acceptedAt.getTime()).toBeGreaterThanOrEqual(before);
    });

    test("clamps a future acceptedAt: the date is declared by the client", () => {
        const before = Date.now();
        const consent = applyConsent(undefined, {
            cgu: { version: "1", acceptedAt: "2035-01-01T00:00:00.000Z" },
        });

        expect(consent.cgu.acceptedAt.getTime()).toBeLessThanOrEqual(Date.now());
        expect(consent.cgu.acceptedAt.getTime()).toBeGreaterThanOrEqual(before);
    });

    test("keeps a past acceptedAt as sent (it is the real acceptance date)", () => {
        const consent = applyConsent(undefined, { cgu: ACCEPTED });

        expect(consent.cgu.acceptedAt).toEqual(ACCEPTED_AT);
    });

    test("replaying the same version is a no-op (client resends on every join)", () => {
        const once = applyConsent(undefined, { cgu: ACCEPTED });
        const twice = applyConsent(once, { cgu: ACCEPTED });

        expect(twice).toEqual(once);
        expect(twice.cgu.acceptedAt).toEqual(ACCEPTED_AT);
    });

    test("a new version replaces the record and clears any withdrawal", () => {
        const v1 = applyConsent(undefined, { cgu: ACCEPTED });
        const v2 = applyConsent(v1, { cgu: { version: "2", acceptedAt: LATER_AT.toISOString() } });

        expect(v2.cgu).toEqual({ version: "2", acceptedAt: LATER_AT, revokedAt: null });
    });

    test("scopes are independent: accepting one leaves the other untouched", () => {
        const withCgu = applyConsent(undefined, { cgu: ACCEPTED });
        const both = applyConsent(withCgu, { restrictions: ACCEPTED });

        expect(both.cgu).toEqual(withCgu.cgu);
        expect(both.restrictions.version).toBe("1");
    });

    test("does not mutate the consent it is given", () => {
        const consent = applyConsent(undefined, { cgu: ACCEPTED });

        applyConsent(consent, { cgu: { version: "2", acceptedAt: LATER_AT.toISOString() } });

        expect(consent).toEqual({ cgu: { version: "1", acceptedAt: ACCEPTED_AT, revokedAt: null } });
    });

    test("accepts a mongoose-like nested document", () => {
        const document = {
            toObject: () => ({ cgu: { version: "1", acceptedAt: ACCEPTED_AT, revokedAt: null } }),
        };

        const consent = applyConsent(document, { cgu: ACCEPTED });

        expect(consent.cgu.version).toBe("1");
        expect(consent.cgu.acceptedAt).toEqual(ACCEPTED_AT);
    });
});

describe("applyConsent — withdrawal", () => {
    test("stamps revokedAt and keeps the acceptance date and version", () => {
        const accepted = applyConsent(undefined, { restrictions: ACCEPTED });
        const revoked = applyConsent(accepted, {
            restrictions: { version: "1", revokedAt: REVOKED_AT.toISOString() },
        });

        expect(revoked.restrictions).toEqual({
            version: "1",
            acceptedAt: ACCEPTED_AT,
            revokedAt: REVOKED_AT,
        });
    });

    test("clamps a future revokedAt, like acceptedAt", () => {
        const accepted = applyConsent(undefined, { restrictions: ACCEPTED });
        const revoked = applyConsent(accepted, {
            restrictions: { version: "1", revokedAt: "2035-01-01T00:00:00.000Z" },
        });

        expect(revoked.restrictions.revokedAt.getTime()).toBeLessThanOrEqual(Date.now());
    });

    test("withdrawing a scope that was never accepted is a no-op, not an error", () => {
        const consent = applyConsent(undefined, {
            restrictions: { version: "1", revokedAt: REVOKED_AT.toISOString() },
        });

        expect(consent).toEqual({});
        expect(consent.restrictions).toBeUndefined();
    });

    test("withdrawing twice keeps the first revocation date", () => {
        const accepted = applyConsent(undefined, { cgu: ACCEPTED });
        const once = applyConsent(accepted, { cgu: { version: "1", revokedAt: REVOKED_AT.toISOString() } });
        const twice = applyConsent(once, { cgu: { version: "1", revokedAt: REVOKED_LATER_AT.toISOString() } });

        expect(twice.cgu.revokedAt).toEqual(REVOKED_AT);
    });

    test("re-accepting the same version after a withdrawal is a new acceptance", () => {
        const accepted = applyConsent(undefined, { restrictions: ACCEPTED });
        const revoked = applyConsent(accepted, {
            restrictions: { version: "1", revokedAt: REVOKED_AT.toISOString() },
        });
        const again = applyConsent(revoked, {
            restrictions: { version: "1", acceptedAt: LATER_AT.toISOString() },
        });

        expect(again.restrictions).toEqual({ version: "1", acceptedAt: LATER_AT, revokedAt: null });
    });
});

describe("applyConsent — absent vs withdrawn", () => {
    test("a missing scope or a null scope is not a withdrawal", () => {
        const accepted = applyConsent(undefined, { cgu: ACCEPTED });

        expect(applyConsent(accepted, {})).toEqual(accepted);
        expect(applyConsent(accepted, { restrictions: null })).toEqual(accepted);
        expect(applyConsent(accepted, undefined)).toEqual(accepted);
        expect(applyConsent(accepted, { cgu: ACCEPTED }).cgu.revokedAt).toBeNull();
    });
});

describe("normalizeConsent — validate before any write", () => {
    test("returns null when there is nothing to record", () => {
        expect(normalizeConsent(undefined)).toBeNull();
        expect(normalizeConsent(null)).toBeNull();
        expect(normalizeConsent({})).toBeNull();
        expect(normalizeConsent({ cgu: null })).toBeNull();
    });

    test("normalizes without applying: a withdrawal survives untouched", () => {
        const normalized = normalizeConsent({
            restrictions: { version: "  1  ", revokedAt: REVOKED_AT.toISOString() },
        });

        // trimmed, dated, but still a withdrawal — applying it to an empty record
        // would silently drop it, which is why validation is split from application
        expect(normalized.restrictions.version).toBe("1");
        expect(normalized.restrictions.revokedAt).toEqual(REVOKED_AT);
    });

    test("clamps the dates it hands back", () => {
        const normalized = normalizeConsent({ cgu: ACCEPTED });

        expect(normalized.cgu.acceptedAt).toEqual(ACCEPTED_AT);
        expect(normalized.cgu.revokedAt).toBeNull();
    });

    test("throws before any record is touched", () => {
        expect(() => normalizeConsent({ cgv: ACCEPTED })).toThrow(/unknown scope/);
        expect(() => normalizeConsent({ cgu: { version: 1 } })).toThrow(/version/);
        expect(() => normalizeConsent({ cgu: { version: "1", acceptedAt: "nope" } })).toThrow(/acceptedAt/);
        expect(() => normalizeConsent("yes")).toThrow(InvalidError);
    });
});

describe("applyConsent — validation (fail-closed)", () => {
    test("rejects an unknown scope instead of silently dropping it", () => {
        expect(() => applyConsent(undefined, { cgv: ACCEPTED })).toThrow(InvalidError);
    });

    test("rejects a numeric version (the front sends a string)", () => {
        expect(() => applyConsent(undefined, { cgu: { version: 1, acceptedAt: ACCEPTED_AT.toISOString() } }))
            .toThrow(/version/);
    });

    test("rejects an empty, non-string or oversized version", () => {
        expect(() => applyConsent(undefined, { cgu: { version: "   " } })).toThrow(/version/);
        expect(() => applyConsent(undefined, { cgu: { version: null } })).toThrow(/version/);
        expect(() => applyConsent(undefined, { cgu: { version: "v".repeat(51) } })).toThrow(/version/);
    });

    test("rejects an invalid date instead of storing NaN", () => {
        expect(() => applyConsent(undefined, { cgu: { version: "1", acceptedAt: "not-a-date" } }))
            .toThrow(/acceptedAt/);
        expect(() => applyConsent(undefined, { cgu: { version: "1", revokedAt: "nope" } }))
            .toThrow(/revokedAt/);
    });

    test("rejects a non-object payload", () => {
        expect(() => applyConsent(undefined, "yes")).toThrow(InvalidError);
        expect(() => applyConsent(undefined, [ACCEPTED])).toThrow(InvalidError);
        expect(() => applyConsent(undefined, { cgu: "1" })).toThrow(InvalidError);
    });
});

describe("storedConsent � an empty result is never stored", () => {
    test("returns the applied consent when it holds at least one record", () => {
        const applied = applyConsent(undefined, { cgu: ACCEPTED });

        expect(storedConsent(applied)).toBe(applied);
    });

    test("returns undefined for an empty result, so the field stays absent", () => {
        // withdrawal of a scope the seat never accepted: nothing to record
        const applied = applyConsent(undefined, { restrictions: { version: "1", revokedAt: REVOKED_AT.toISOString() } });

        expect(applied).toEqual({});
        expect(storedConsent(applied)).toBeUndefined();
        expect(storedConsent(undefined)).toBeUndefined();
    });
});
