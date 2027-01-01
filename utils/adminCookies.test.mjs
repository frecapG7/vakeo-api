import {
    ADMIN_SESSION_COOKIE,
    ADMIN_CSRF_COOKIE,
    parseCookies,
    constantTimeEquals,
    mintCsrfToken,
    adminCookies,
    clearedAdminCookies
} from "./adminCookies.mjs";

/**
 * Helpers purs du transport des cookies : ils décident de la portée de la
 * session (HttpOnly/Secure/SameSite/Domain/Max-Age), c'est donc du code à
 * tester au caractère près — un cookie trop permissif ne se voit pas en recette.
 */

const CONFIG = {
    adminCookieSecure: true,
    adminSessionTtlHours: 12,
    adminCookieDomain: "allinapp.fr"
};

// Dev en http://localhost : Secure désactivé explicitement, pas déduit de
// ENVIRONMENT (c'est ce que faisait l'ancien défaut, et il échouait ouvert).
const DEV_CONFIG = {
    adminCookieSecure: false,
    adminSessionTtlHours: 12,
    adminCookieDomain: null
};

const parseSetCookie = (raw) => {
    const [pair, ...attributes] = raw.split(";").map((part) => part.trim());
    const separator = pair.indexOf("=");
    return {
        name: pair.slice(0, separator),
        value: pair.slice(separator + 1),
        attributes
    };
};

describe("parseCookies", () => {
    test("reads every pair of a Cookie header", () => {
        expect(parseCookies("a=1; b=2;c=3")).toEqual({ a: "1", b: "2", c: "3" });
    });

    test("keeps '=' inside a value (base64url padding, opaque tokens)", () => {
        expect(parseCookies(`${ADMIN_SESSION_COOKIE}=abc=def`)).toEqual({ [ADMIN_SESSION_COOKIE]: "abc=def" });
    });

    test("decodes percent-encoded values", () => {
        expect(parseCookies("name=hello%20world")).toEqual({ name: "hello world" });
    });

    test("returns an empty object for a missing or unusable header", () => {
        expect(parseCookies(undefined)).toEqual({});
        expect(parseCookies(null)).toEqual({});
        expect(parseCookies("")).toEqual({});
        expect(parseCookies(42)).toEqual({});
    });

    test("skips a malformed segment instead of failing the request", () => {
        // un cookie étranger ne doit pas pouvoir bloquer l'authentification :
        // cookie.parse ignore un segment sans '='
        expect(parseCookies("novalue; ok=1")).toEqual({ ok: "1" });
        // un segment au nom vide produit une clé vide chez cookie.parse —
        // inoffensif : les middlewares ne lisent que des noms connus
        expect(parseCookies("=orphan; ok=1")).toEqual({ "": "orphan", ok: "1" });
    });

    test("a duplicated name: the FIRST occurrence wins (cookie.parse, spec #86)", () => {
        // « only assign once » dans cookie.parse — remplace l'ancien parsing
        // maison, où la dernière occurrence gagnait
        expect(parseCookies("a=first; a=second")).toEqual({ a: "first" });
    });
});

describe("constantTimeEquals", () => {
    test("compares equal and different strings", () => {
        expect(constantTimeEquals("token", "token")).toBe(true);
        expect(constantTimeEquals("token", "tokem")).toBe(false);
        expect(constantTimeEquals("token", "token ")).toBe(false);
    });

    test("refuses empty or non-string values without throwing", () => {
        expect(constantTimeEquals("", "")).toBe(false);
        expect(constantTimeEquals(undefined, "x")).toBe(false);
        expect(constantTimeEquals("x", null)).toBe(false);
        expect(constantTimeEquals(12345, 12345)).toBe(false);
    });
});

describe("mintCsrfToken", () => {
    test("mints a URL-safe, unique, 32-byte token", () => {
        const first = mintCsrfToken();
        const second = mintCsrfToken();

        expect(first).not.toBe(second);
        expect(first).toMatch(/^[A-Za-z0-9_-]+$/);
        expect(Buffer.from(first, "base64url")).toHaveLength(32);
    });
});

describe("adminCookies", () => {
    test("session cookie is HttpOnly, Secure, SameSite=Lax, scoped and bounded by the TTL", () => {
        const [session] = adminCookies("sid-value", "csrf-value", CONFIG).map(parseSetCookie);

        expect(session.name).toBe(ADMIN_SESSION_COOKIE);
        expect(session.value).toBe("sid-value");
        expect(session.attributes).toContain("HttpOnly");
        expect(session.attributes).toContain("Secure");
        expect(session.attributes).toContain("SameSite=Lax");
        expect(session.attributes).toContain("Path=/");
        expect(session.attributes).toContain("Domain=allinapp.fr");
        // Max-Age suit la config : cookie et ligne de session expirent ensemble
        expect(session.attributes).toContain(`Max-Age=${12 * 3600}`);
    });

    test("CSRF cookie is readable by the front (no HttpOnly), same scope otherwise", () => {
        const [, csrf] = adminCookies("sid-value", "csrf-value", CONFIG).map(parseSetCookie);

        expect(csrf.name).toBe(ADMIN_CSRF_COOKIE);
        expect(csrf.value).toBe("csrf-value");
        expect(csrf.attributes).not.toContain("HttpOnly");
        expect(csrf.attributes).toContain("SameSite=Lax");
        expect(csrf.attributes).toContain("Path=/");
        expect(csrf.attributes).toContain("Domain=allinapp.fr");
    });

    test("with ADMIN_COOKIE_SECURE=false: no Secure (http would drop it) and no Domain", () => {
        const [session, csrf] = adminCookies("sid-value", "csrf-value", DEV_CONFIG).map(parseSetCookie);

        for (const cookie of [session, csrf]) {
            expect(cookie.attributes).not.toContain("Secure");
            expect(cookie.attributes.some((attribute) => attribute.startsWith("Domain="))).toBe(false);
        }
        expect(session.attributes).toContain("HttpOnly");
    });

    test("Secure is on unless the config says false (fail-closed default)", () => {
        // config sans le drapeau (objet incomplet, ancien appelant) : Secure reste posé
        const [session] = adminCookies("sid", "csrf", { adminSessionTtlHours: 12 }).map(parseSetCookie);
        expect(session.attributes).toContain("Secure");
    });

    test("Max-Age follows adminSessionTtlHours", () => {
        const [session] = adminCookies("sid", "csrf", { ...CONFIG, adminSessionTtlHours: 1 }).map(parseSetCookie);
        expect(session.attributes).toContain(`Max-Age=${3600}`);
    });

    test("exact Set-Cookie strings follow the cookie package attribute order", () => {
        // ordre de la lib : Max-Age, Domain, Path, HttpOnly, Secure, SameSite —
        // différent de l'ancien sérialiseur maison, figé ici au caractère près
        expect(adminCookies("sid-value", "csrf-value", CONFIG)).toEqual([
            `${ADMIN_SESSION_COOKIE}=sid-value; Max-Age=${12 * 3600}; Domain=allinapp.fr; Path=/; HttpOnly; Secure; SameSite=Lax`,
            `${ADMIN_CSRF_COOKIE}=csrf-value; Max-Age=${12 * 3600}; Domain=allinapp.fr; Path=/; Secure; SameSite=Lax`
        ]);
        // dev : ni Domain ni Secure
        expect(adminCookies("sid", "csrf", DEV_CONFIG)).toEqual([
            `${ADMIN_SESSION_COOKIE}=sid; Max-Age=${12 * 3600}; Path=/; HttpOnly; SameSite=Lax`,
            `${ADMIN_CSRF_COOKIE}=csrf; Max-Age=${12 * 3600}; Path=/; SameSite=Lax`
        ]);
    });
});

describe("clearedAdminCookies", () => {
    test("expires both cookies immediately, keeping the same scope", () => {
        const [session, csrf] = clearedAdminCookies(CONFIG).map(parseSetCookie);

        for (const cookie of [session, csrf]) {
            expect(cookie.value).toBe("");
            expect(cookie.attributes).toContain("Max-Age=0");
            expect(cookie.attributes).toContain("Path=/");
            expect(cookie.attributes).toContain("Domain=allinapp.fr");
        }
        // les drapeaux doivent rester alignés, sinon le navigateur garde le cookie
        expect(session.attributes).toContain("HttpOnly");
        expect(csrf.attributes).not.toContain("HttpOnly");
    });

    test("exact Set-Cookie strings follow the cookie package attribute order", () => {
        expect(clearedAdminCookies(CONFIG)).toEqual([
            `${ADMIN_SESSION_COOKIE}=; Max-Age=0; Domain=allinapp.fr; Path=/; HttpOnly; Secure; SameSite=Lax`,
            `${ADMIN_CSRF_COOKIE}=; Max-Age=0; Domain=allinapp.fr; Path=/; Secure; SameSite=Lax`
        ]);
    });
});
