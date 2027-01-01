import { hashPassword, verifyPassword, validateNewPassword } from "./adminPassword.mjs";
import { InvalidError } from "./errors.mjs";

/**
 * Le hachage de mot de passe est la seule partie de l'authentification admin
 * entièrement testable sans base ni service mocké : fonctions pures, aucun état.
 * Tout le reste du lot est couvert par routes/admin/auth.test.mjs.
 */

const PASSWORD = "correct horse battery staple";

// Une seule dérivation partagée : scrypt N=2^15 coûte ~100 ms, inutile de la
// payer dans chaque test.
let stored;
beforeAll(async () => {
    stored = await hashPassword(PASSWORD);
});

describe("hashPassword / verifyPassword (scrypt natif)", () => {
    test("a stored hash verifies against its own password", async () => {
        await expect(verifyPassword(PASSWORD, stored)).resolves.toBe(true);
    });

    test("a wrong password is rejected", async () => {
        await expect(verifyPassword(`${PASSWORD}.`, stored)).resolves.toBe(false);
        await expect(verifyPassword("", stored)).resolves.toBe(false);
    });

    test("the stored format carries the cost parameters and the salt", () => {
        const parts = stored.split("$");
        expect(parts).toHaveLength(6);

        const [prefix, n, r, p, saltB64, keyB64] = parts;
        expect(prefix).toBe("scrypt");
        expect(Number(n)).toBe(2 ** 15);
        expect(Number(r)).toBe(8);
        expect(Number(p)).toBe(1);
        // sel 16 octets / clé 64 octets : les tailles de la spec, pas des
        // valeurs par défaut de la lib.
        expect(Buffer.from(saltB64, "base64")).toHaveLength(16);
        expect(Buffer.from(keyB64, "base64")).toHaveLength(64);
    });

    test("two hashes of the same password differ (fresh salt) and both verify", async () => {
        const other = await hashPassword(PASSWORD);

        expect(other).not.toBe(stored);
        // un sel fixe rendrait les empreintes comparables entre comptes et
        // permettrait de repérer deux comptes au même mot de passe
        expect(other.split("$")[4]).not.toBe(stored.split("$")[4]);
        await expect(verifyPassword(PASSWORD, other)).resolves.toBe(true);
        await expect(verifyPassword(PASSWORD, stored)).resolves.toBe(true);
    });

    test("a corrupted stored hash is a refusal, never a throw", async () => {
        const corrupted = [
            "garbage",
            "",
            "scrypt",
            // mauvais nombre de segments
            "scrypt$32768$8$1$c2FsdA==",
            // préfixe inconnu
            `argon2id${stored.slice("scrypt".length)}`,
            // paramètres non numériques ou absurdes
            "scrypt$abc$8$1$c2FsdA==$a2V5",
            "scrypt$0$8$1$c2FsdA==$a2V5",
            // sel ou clé vides
            "scrypt$32768$8$1$$a2V5",
            "scrypt$32768$8$1$c2FsdA==$"
        ];

        for (const value of corrupted) {
            await expect(verifyPassword(PASSWORD, value)).resolves.toBe(false);
        }
    });

    test("non-string inputs are refused without throwing", async () => {
        await expect(verifyPassword(PASSWORD, null)).resolves.toBe(false);
        await expect(verifyPassword(PASSWORD, undefined)).resolves.toBe(false);
        await expect(verifyPassword(PASSWORD, 12345)).resolves.toBe(false);
        await expect(verifyPassword(PASSWORD, {})).resolves.toBe(false);
        // un mot de passe non textuel ne doit pas atteindre scrypt
        await expect(verifyPassword(undefined, stored)).resolves.toBe(false);
        await expect(verifyPassword(12345, stored)).resolves.toBe(false);
    });

    test("a truncated key is refused (no timingSafeEqual length throw)", async () => {
        const [prefix, n, r, p, saltB64, keyB64] = stored.split("$");
        const key = Buffer.from(keyB64, "base64");
        const truncated = Buffer.from(key.subarray(0, 32)).toString("base64");

        await expect(verifyPassword(PASSWORD, [prefix, n, r, p, saltB64, truncated].join("$"))).resolves.toBe(false);
    });

    test("a hash cost beyond scrypt's memory budget is refused, not thrown", async () => {
        // N=2^30 sur 64 octets de clé demanderait 128 Gio : scrypt lève, la
        // vérification doit répondre false (empreinte forgée ou corrompue).
        const [prefix, , r, p, saltB64] = stored.split("$");
        const forged = [prefix, 2 ** 30, r, p, saltB64, "A".repeat(88)].join("$");

        await expect(verifyPassword(PASSWORD, forged)).resolves.toBe(false);
    });

    test("hashPassword refuses a non-string password", async () => {
        await expect(hashPassword(undefined)).rejects.toBeInstanceOf(InvalidError);
        await expect(hashPassword(12345)).rejects.toBeInstanceOf(InvalidError);
    });
});

describe("validateNewPassword (policy)", () => {
    test("accepts a password at the minimum length", () => {
        expect(() => validateNewPassword("a".repeat(12))).not.toThrow();
        expect(() => validateNewPassword(PASSWORD)).not.toThrow();
    });

    test("rejects a password below 12 characters (422)", () => {
        expect(() => validateNewPassword("a".repeat(11))).toThrow(InvalidError);
        try {
            validateNewPassword("a".repeat(11));
        } catch (err) {
            expect(err.statusCode).toBe(422);
        }
    });

    test("rejects a missing or non-string password (422)", () => {
        for (const value of [undefined, null, "", 42, {}]) {
            expect(() => validateNewPassword(value)).toThrow(InvalidError);
        }
    });
});
