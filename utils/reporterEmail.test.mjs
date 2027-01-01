import { normalizeReporterEmail, REPORTER_EMAIL_MAX_LENGTH } from "./reporterEmail.mjs";
import { InvalidError } from "./errors.mjs";

/**
 * Helper pur de l'adresse de contact du signalant (issue #87, art. 16).
 * Aucune dépendance, aucun mock : la règle est ici ou nulle part.
 */
describe("normalizeReporterEmail — absence d'adresse", () => {
    test("undefined, null, vide et espaces valent null, sans exception", () => {
        for (const value of [undefined, null, "", "   ", "\t\n"])
            expect(normalizeReporterEmail(value)).toBeNull();
    });
});

describe("normalizeReporterEmail — normalisation", () => {
    test("trim puis lowercase", () => {
        expect(normalizeReporterEmail("  Alice@Example.FR  ")).toBe("alice@example.fr");
        expect(normalizeReporterEmail("TIERS@EXAMPLE.FR")).toBe("tiers@example.fr");
    });

    test("idempotent : normaliser une valeur déjà normalisée renvoie la même chaîne", () => {
        const once = normalizeReporterEmail("  Alice@Example.FR ");
        expect(normalizeReporterEmail(once)).toBe(once);
    });

    test("254 caractères acceptés, 255 refusés", () => {
        const localPart = "a".repeat(REPORTER_EMAIL_MAX_LENGTH - "@example.fr".length);
        const maxLength = `${localPart}@example.fr`;
        expect(maxLength).toHaveLength(REPORTER_EMAIL_MAX_LENGTH);
        expect(normalizeReporterEmail(maxLength)).toBe(maxLength);

        const tooLong = `${localPart}a@example.fr`;
        expect(tooLong).toHaveLength(REPORTER_EMAIL_MAX_LENGTH + 1);
        expect(() => normalizeReporterEmail(tooLong)).toThrow(InvalidError);
    });
});

describe("normalizeReporterEmail — refus", () => {
    test("une forme invalide est refusée (422)", () => {
        for (const value of ["nope", "a@b", "a@@b.fr", "a b@c.fr", "@example.fr", "a@.fr", "a@b.", "a@b@c.fr"])
            expect(() => normalizeReporterEmail(value)).toThrow(InvalidError);
    });

    test("une valeur non textuelle est refusée (422)", () => {
        for (const value of [42, {}, [], true])
            expect(() => normalizeReporterEmail(value)).toThrow(InvalidError);
    });

    test("le message distingue « pas une adresse » d'une valeur trop longue", () => {
        expect(() => normalizeReporterEmail("nope")).toThrow("reporterEmail is not a valid address");
        expect(() => normalizeReporterEmail(`${"a".repeat(260)}@x.fr`))
            .toThrow(`reporterEmail must be at most ${REPORTER_EMAIL_MAX_LENGTH} characters`);
        expect(() => normalizeReporterEmail(42)).toThrow("reporterEmail must be a string");
    });
});
