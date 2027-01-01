import { jest } from "@jest/globals";
import { ADMIN_SESSION_COOKIE, ADMIN_CSRF_COOKIE } from "../../utils/adminCookies.mjs";

/**
 * Routes du back-office — harnais : vraie app express sur un port éphémère,
 * requêtes par `fetch`, modèles mongoose mockés via `jest.unstable_mockModule`.
 *
 * Les MODÈLES sont mockés, pas le service : c'est le service réel qui décide du
 * 401 uniforme, de la révocation et du TTL. Le mocker ne testerait que le
 * câblage et laisserait la partie sensible (oracle d'existence, statut du
 * compte) hors couverture. Aucun test ne touche une vraie base Mongo.
 */

const mockAdminUser = {
    findOne: jest.fn(),
    findById: jest.fn(),
    exists: jest.fn(),
    create: jest.fn(),
    updateOne: jest.fn(),
    findOneAndUpdate: jest.fn(),
    find: jest.fn()
};

const mockAdminSession = {
    create: jest.fn(),
    findOne: jest.fn(),
    deleteOne: jest.fn(),
    deleteMany: jest.fn(),
    updateOne: jest.fn()
};

jest.unstable_mockModule("../../models/adminUserModel.mjs", () => ({
    default: mockAdminUser,
    ADMIN_USER_STATUSES: ["active", "disabled"]
}));
jest.unstable_mockModule("../../models/adminSessionModel.mjs", () => ({ default: mockAdminSession }));

const PASSWORD = "correct horse battery staple";
const NEW_PASSWORD = "another correct horse staple";
const SID = "sid-token-value";
const CSRF = "csrf-token-value";

let app, server, baseUrl, hashToken, hashPassword, verifyPassword;

beforeAll(async () => {
    const express = (await import("express")).default;
    const { handleError } = await import("../../middlewares/errorMiddleware.mjs");
    const authRouter = (await import("./auth.mjs")).default;
    const { hashToken: tokenDigest } = await import("../../services/adminAuthService.mjs");
    const passwordUtils = await import("../../utils/adminPassword.mjs");

    hashToken = tokenDigest;
    hashPassword = passwordUtils.hashPassword;
    verifyPassword = passwordUtils.verifyPassword;

    // `express.json()` comme dans index.mjs : sans lui, req.body est undefined
    // et le test de payload invalide ne prouverait rien.
    app = express();
    app.use(express.json());
    app.use("/admin", authRouter);
    app.use(handleError);

    server = app.listen(0);
    baseUrl = `http://localhost:${server.address().port}`;
});

afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
    jest.clearAllMocks();
});

/**
 * Compte en base, tel que `AdminUser.findOne(...).select("+passwordHash")` le rend.
 * @param {object} [overrides] - champs à surcharger
 * @returns {Promise<object>} document factice
 */
const adminRow = async (overrides = {}) => ({
    _id: "admin1",
    email: "ops@vakeo.fr",
    displayName: "Ops",
    status: "active",
    passwordHash: await hashPassword(PASSWORD),
    ...overrides
});

/** Rend `AdminUser.findOne(...).select(...)` résolutoire sur `admin`. */
const givenAdminLookup = (admin) => {
    mockAdminUser.findOne.mockReturnValueOnce({ select: () => Promise.resolve(admin) });
};

/** Rend `AdminSession.findOne(...).populate("admin")` résolutoire sur `session`. */
const givenSessionLookup = (session) => {
    mockAdminSession.findOne.mockReturnValueOnce({ populate: async () => session });
};

const givenSessionFor = (admin, { lastSeenAt = new Date() } = {}) =>
    givenSessionLookup({ _id: "sess1", tokenHash: hashToken(SID), lastSeenAt, admin });

const loginRequest = (body) => fetch(`${baseUrl}/admin/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {})
});

/** Requête authentifiée : cookies de session + jeton CSRF, comme le fera le front. */
const authedRequest = (path, { method = "GET", body, csrf = true } = {}) => fetch(`${baseUrl}${path}`, {
    method,
    headers: {
        "Content-Type": "application/json",
        Cookie: `${ADMIN_SESSION_COOKIE}=${SID}; ${ADMIN_CSRF_COOKIE}=${CSRF}`,
        ...(csrf ? { "x-admin-csrf": CSRF } : {})
    },
    body: body ? JSON.stringify(body) : undefined
});

/** Décode les `Set-Cookie` d'une réponse en `{ nom, valeur, attributs }`. */
const setCookies = (res) => res.headers.getSetCookie().map((raw) => {
    const [pair, ...attributes] = raw.split(";").map((part) => part.trim());
    const separator = pair.indexOf("=");
    return { name: pair.slice(0, separator), value: pair.slice(separator + 1), attributes };
});

describe("POST /admin/auth/login", () => {
    test("opens a session, returns the admin and sets both cookies", async () => {
        givenAdminLookup(await adminRow());
        mockAdminSession.create.mockResolvedValueOnce({});
        mockAdminUser.updateOne.mockResolvedValueOnce({});

        const res = await loginRequest({ email: "OPS@Vakeo.fr ", password: PASSWORD });

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
            admin: { id: "admin1", email: "ops@vakeo.fr", displayName: "Ops" }
        });

        // l'email est normalisé avant la lecture : sans ça "OPS@…" ne trouverait
        // jamais le compte (index lowercase à l'écriture seulement)
        expect(mockAdminUser.findOne).toHaveBeenCalledWith({ email: "ops@vakeo.fr" });

        const [session, csrf] = setCookies(res);
        expect(session.name).toBe("vakeo_admin_sid");
        expect(session.attributes).toContain("HttpOnly");
        expect(session.attributes).toContain("SameSite=Lax");
        expect(session.attributes).toContain("Path=/");
        // Secure par défaut (ADMIN_COOKIE_SECURE non défini) : le cookie ne
        // part jamais en clair, même si ENVIRONMENT est oublié en prod.
        expect(session.attributes).toContain("Secure");
        expect(csrf.attributes).toContain("Secure");
        expect(session.value).not.toBe("");
        // le jeton CSRF est indépendant du token de session : réutiliser le même
        // annulerait l'intérêt de HttpOnly (le JS lirait la session)
        expect(csrf.name).toBe("vakeo_admin_csrf");
        expect(csrf.attributes).not.toContain("HttpOnly");
        expect(csrf.value).not.toBe(session.value);
    });

    test("stores only the sha256 of the session token", async () => {
        givenAdminLookup(await adminRow());
        mockAdminSession.create.mockResolvedValueOnce({});
        mockAdminUser.updateOne.mockResolvedValueOnce({});

        const res = await loginRequest({ email: "ops@vakeo.fr", password: PASSWORD });
        const [session] = setCookies(res);
        const [{ tokenHash }] = mockAdminSession.create.mock.calls.at(-1);

        expect(tokenHash).toBe(hashToken(session.value));
        expect(tokenHash).not.toBe(session.value);
        // le token clair ne doit apparaître nulle part en base
        expect(JSON.stringify(mockAdminSession.create.mock.calls.at(-1)[0])).not.toContain(session.value);
    });

    test("records the login time and a truncated IP", async () => {
        givenAdminLookup(await adminRow());
        mockAdminSession.create.mockResolvedValueOnce({});
        mockAdminUser.updateOne.mockResolvedValueOnce({});

        await loginRequest({ email: "ops@vakeo.fr", password: PASSWORD });

        const [sessionRow] = mockAdminSession.create.mock.calls.at(-1);
        expect(sessionRow.admin).toBe("admin1");
        expect(sessionRow.expiresAt.getTime()).toBeGreaterThan(Date.now());
        // minimisation RGPD : jamais l'IP complète de l'opérateur. La valeur
        // dépend de la résolution de `localhost` sur l'hôte de test (::1 ou
        // 127.0.0.1 via ::ffff:), donc on accepte explicitement les deux formes
        // tronquées plutôt que d'imposer une famille.
        expect(["0:0:0:0::", "127.0.0.0"]).toContain(sessionRow.ip);
        expect(mockAdminUser.updateOne).toHaveBeenCalledWith({ _id: "admin1" }, { $set: { lastLoginAt: expect.any(Date) } });
    });

    test("a wrong password is a uniform 401 and opens no session", async () => {
        givenAdminLookup(await adminRow());

        const res = await loginRequest({ email: "ops@vakeo.fr", password: "not the password" });

        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({ message: "Invalid credentials" });
        expect(mockAdminSession.create).not.toHaveBeenCalled();
        expect(res.headers.getSetCookie()).toHaveLength(0);
    });

    test("an unknown email answers exactly like a wrong password", async () => {
        givenAdminLookup(null);

        const res = await loginRequest({ email: "ghost@vakeo.fr", password: PASSWORD });

        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({ message: "Invalid credentials" });
        expect(mockAdminSession.create).not.toHaveBeenCalled();
    });

    test("a disabled account answers exactly like a wrong password", async () => {
        givenAdminLookup(await adminRow({ status: "disabled" }));

        const res = await loginRequest({ email: "ops@vakeo.fr", password: PASSWORD });

        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({ message: "Invalid credentials" });
        expect(mockAdminSession.create).not.toHaveBeenCalled();
    });

    test("a malformed email is a 422, before any lookup", async () => {
        const notAnEmail = await loginRequest({ email: "notanemail", password: PASSWORD });
        expect(notAnEmail.status).toBe(422);
        expect(await notAnEmail.json()).toEqual({ message: "email is not a valid address" });

        // un email qui ne peut pas correspondre à un compte ne doit coûter ni
        // lecture en base ni scrypt (le limiteur, monté avant le handler, compte
        // cela dit la requête dans le quota de 10)
        expect(mockAdminUser.findOne).not.toHaveBeenCalled();
        expect(mockAdminSession.create).not.toHaveBeenCalled();
    });

    test("an incomplete payload is a 422, not a credentials answer", async () => {
        const missingPassword = await loginRequest({ email: "ops@vakeo.fr" });
        expect(missingPassword.status).toBe(422);

        const notAString = await loginRequest({ email: 42, password: {} });
        expect(notAString.status).toBe(422);

        // la forme du payload est refusée avant toute lecture en base : aucune
        // recherche de compte pour une requête qui ne peut pas aboutir
        expect(mockAdminUser.findOne).not.toHaveBeenCalled();
    });
});

describe("POST /admin/auth/logout", () => {
    test("without the CSRF header: 403 and the session is kept", async () => {
        givenSessionFor(await adminRow());

        const res = await authedRequest("/admin/auth/logout", { method: "POST", csrf: false });

        expect(res.status).toBe(403);
        expect(mockAdminSession.deleteOne).not.toHaveBeenCalled();
    });

    test("with the CSRF header: 204, session revoked, both cookies cleared", async () => {
        givenSessionFor(await adminRow());
        mockAdminSession.deleteOne.mockResolvedValueOnce({});

        const res = await authedRequest("/admin/auth/logout", { method: "POST" });

        expect(res.status).toBe(204);
        expect(mockAdminSession.deleteOne).toHaveBeenCalledWith({ tokenHash: hashToken(SID) });

        const cookies = setCookies(res);
        expect(cookies).toHaveLength(2);
        for (const cookie of cookies) {
            expect(cookie.value).toBe("");
            expect(cookie.attributes).toContain("Max-Age=0");
        }
    });

    test("without a session cookie: 401", async () => {
        const res = await fetch(`${baseUrl}/admin/auth/logout`, {
            method: "POST",
            headers: { "x-admin-csrf": CSRF }
        });

        expect(res.status).toBe(401);
        expect(mockAdminSession.deleteOne).not.toHaveBeenCalled();
    });
});

describe("GET /admin/auth/me", () => {
    test("without the session cookie: 401", async () => {
        const res = await fetch(`${baseUrl}/admin/auth/me`);

        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({ message: "Unauthorized" });
        expect(mockAdminSession.findOne).not.toHaveBeenCalled();
    });

    test("with a live session: returns the admin", async () => {
        givenSessionFor(await adminRow());

        const res = await authedRequest("/admin/auth/me");

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
            admin: { id: "admin1", email: "ops@vakeo.fr", displayName: "Ops" }
        });
        // l'expiration est vérifiée en base, pas seulement par la purge TTL
        expect(mockAdminSession.findOne).toHaveBeenCalledWith({
            tokenHash: hashToken(SID),
            expiresAt: { $gt: expect.any(Date) }
        });
    });

    test("an expired session (no row) is a 401", async () => {
        givenSessionLookup(null);

        const res = await authedRequest("/admin/auth/me");

        expect(res.status).toBe(401);
    });

    test("a disabled account loses access even with an unexpired session", async () => {
        givenSessionFor(await adminRow({ status: "disabled" }));

        const res = await authedRequest("/admin/auth/me");

        expect(res.status).toBe(401);
    });

    test("lastSeenAt is only rewritten once every 5 minutes", async () => {
        givenSessionFor(await adminRow(), { lastSeenAt: new Date() });
        mockAdminSession.updateOne.mockResolvedValue({});
        expect((await authedRequest("/admin/auth/me")).status).toBe(200);
        expect(mockAdminSession.updateOne).not.toHaveBeenCalled();

        givenSessionFor(await adminRow(), { lastSeenAt: new Date(Date.now() - 6 * 60 * 1000) });
        expect((await authedRequest("/admin/auth/me")).status).toBe(200);
        // compare-and-set sur la valeur lue : la seconde requête concurrente ne
        // matche plus, une seule écriture par fenêtre
        expect(mockAdminSession.updateOne).toHaveBeenCalledWith(
            { _id: "sess1", lastSeenAt: expect.any(Date) },
            { $set: { lastSeenAt: expect.any(Date) } }
        );
    });
});

describe("POST /admin/auth/password", () => {
    const givenPasswordChange = async () => {
        const admin = {
            ...(await adminRow()),
            save: jest.fn(async () => {})
        };
        // le middleware résout d'abord la session, puis le service recharge le
        // compte avec son hash (select: false)
        givenSessionFor(admin);
        mockAdminUser.findById.mockReturnValueOnce({ select: () => Promise.resolve(admin) });
        return admin;
    };

    test("changes the password, keeps the current session and revokes the others", async () => {
        const admin = await givenPasswordChange();
        mockAdminSession.deleteMany.mockResolvedValueOnce({});

        const res = await authedRequest("/admin/auth/password", {
            method: "POST",
            body: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }
        });

        expect(res.status).toBe(204);
        expect(admin.save).toHaveBeenCalled();
        await expect(verifyPassword(NEW_PASSWORD, admin.passwordHash)).resolves.toBe(true);
        expect(admin.passwordChangedAt).toBeInstanceOf(Date);
        // la session de l'appelant survit, toutes les autres meurent : un token
        // volé ne doit pas survivre au changement de mot de passe
        expect(mockAdminSession.deleteMany).toHaveBeenCalledWith({
            admin: "admin1",
            tokenHash: { $ne: hashToken(SID) }
        });
    });

    test("a wrong current password is a 401 and nothing is written", async () => {
        const admin = await givenPasswordChange();

        const res = await authedRequest("/admin/auth/password", {
            method: "POST",
            body: { currentPassword: "not the password", newPassword: NEW_PASSWORD }
        });

        expect(res.status).toBe(401);
        // message distinct de celui du login : la requête est déjà authentifiée,
        // il n'y a aucun oracle d'existence à protéger et l'opérateur doit savoir
        // laquelle des deux valeurs est en cause
        expect(await res.json()).toEqual({ message: "Current password is invalid" });
        expect(admin.save).not.toHaveBeenCalled();
        expect(mockAdminSession.deleteMany).not.toHaveBeenCalled();
    });

    test("an unchanged new password is a 422 and nothing is written", async () => {
        const admin = await givenPasswordChange();
        mockAdminSession.deleteMany.mockResolvedValueOnce({});

        const res = await authedRequest("/admin/auth/password", {
            method: "POST",
            body: { currentPassword: PASSWORD, newPassword: PASSWORD }
        });

        expect(res.status).toBe(422);
        expect(await res.json()).toEqual({ message: "New password must be different from the current one" });
        // un « changement » qui ne change rien invaliderait les autres sessions
        // pour rien tout en laissant le secret d'origine valide
        expect(admin.save).not.toHaveBeenCalled();
        expect(mockAdminSession.deleteMany).not.toHaveBeenCalled();
    });

    test("a too short new password is a 422 and nothing is written", async () => {
        const admin = await givenPasswordChange();

        const res = await authedRequest("/admin/auth/password", {
            method: "POST",
            body: { currentPassword: PASSWORD, newPassword: "short" }
        });

        expect(res.status).toBe(422);
        expect(admin.save).not.toHaveBeenCalled();
    });

    test("without the CSRF header: 403", async () => {
        const admin = await givenPasswordChange();

        const res = await authedRequest("/admin/auth/password", {
            method: "POST",
            csrf: false,
            body: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }
        });

        expect(res.status).toBe(403);
        expect(admin.save).not.toHaveBeenCalled();
    });
});

describe("CSRF and cookie edge cases", () => {
    test("a CSRF header that differs from the cookie is a 403", async () => {
        givenSessionFor(await adminRow());

        const res = await fetch(`${baseUrl}/admin/auth/logout`, {
            method: "POST",
            headers: {
                Cookie: `${ADMIN_SESSION_COOKIE}=${SID}; ${ADMIN_CSRF_COOKIE}=${CSRF}`,
                "x-admin-csrf": "another-token"
            }
        });

        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ message: "Invalid CSRF token" });
        expect(mockAdminSession.deleteOne).not.toHaveBeenCalled();
    });

    test("GET /auth/me needs no CSRF header: the method is not mutating", async () => {
        givenSessionFor(await adminRow());

        // aucun x-admin-csrf : la garde ne s'applique qu'aux méthodes mutantes
        const res = await fetch(`${baseUrl}/admin/auth/me`, {
            headers: { Cookie: `${ADMIN_SESSION_COOKIE}=${SID}` }
        });

        expect(res.status).toBe(200);
    });

    test("an empty session cookie is a 401, without any lookup", async () => {
        const res = await fetch(`${baseUrl}/admin/auth/me`, {
            headers: { Cookie: `${ADMIN_SESSION_COOKIE}=; ${ADMIN_CSRF_COOKIE}=${CSRF}` }
        });

        expect(res.status).toBe(401);
        expect(mockAdminSession.findOne).not.toHaveBeenCalled();
    });

    test("a duplicated session cookie: the first occurrence wins", async () => {
        // cookie.parse ne réassigne pas un nom déjà vu (« only assign once ») :
        // la PREMIÈRE occurrence gagne — comportement figé par la spec #86.
        // Avec l'ordre d'envoi RFC 6265 §5.4 (chemin le plus long d'abord), un
        // homonyme plus spécifique envoyé avant le nôtre masque le cookie Path=/.
        givenSessionLookup({ _id: "sess1", lastSeenAt: new Date(), admin: await adminRow() });

        const res = await fetch(`${baseUrl}/admin/auth/me`, {
            headers: { Cookie: `${ADMIN_SESSION_COOKIE}=first; ${ADMIN_SESSION_COOKIE}=second` }
        });

        expect(res.status).toBe(200);
        expect(mockAdminSession.findOne).toHaveBeenCalledWith({
            tokenHash: hashToken("first"),
            expiresAt: { $gt: expect.any(Date) }
        });
    });
});

describe("requireAdmin (middleware contract)", () => {
    test("a valid session fills req.admin and req.adminSession, never the token", async () => {
        const { requireAdmin } = await import("../../middlewares/adminAuthMiddleware.mjs");
        givenSessionFor(await adminRow());

        const req = { headers: { cookie: `${ADMIN_SESSION_COOKIE}=${SID}` } };
        const next = jest.fn();

        await requireAdmin(req, {}, next);

        expect(next).toHaveBeenCalledTimes(1);
        // projection publique : jamais le document mongoose ni le hash
        expect(req.admin).toEqual({ id: "admin1", email: "ops@vakeo.fr", displayName: "Ops" });
        // id de la session (issue #86) + empreinte pour la révocation et
        // l'exclusion de la session courante — jamais le token en clair
        expect(req.adminSession).toEqual({ id: "sess1", tokenHash: hashToken(SID) });
        expect(JSON.stringify(req.adminSession)).not.toContain(SID);
        expect(JSON.stringify(req.admin)).not.toContain("passwordHash");
    });

    test("an unknown session raises UnauthorizedError without touching req", async () => {
        const { requireAdmin } = await import("../../middlewares/adminAuthMiddleware.mjs");
        givenSessionLookup(null);

        const req = { headers: { cookie: `${ADMIN_SESSION_COOKIE}=${SID}` } };
        const next = jest.fn();

        await expect(requireAdmin(req, {}, next)).rejects.toMatchObject({ statusCode: 401, message: "Unauthorized" });
        expect(next).not.toHaveBeenCalled();
        expect(req.admin).toBeUndefined();
        expect(req.adminSession).toBeUndefined();
    });
});

describe("pure helpers of the service", () => {
    let truncateIp, toPublicAdmin, toAdminSummary;

    beforeAll(async () => {
        ({ truncateIp, toPublicAdmin, toAdminSummary } = await import("../../services/adminAuthService.mjs"));
    });

    test("hashToken is a stable sha256 digest, never the token itself", () => {
        expect(hashToken(SID)).toBe(hashToken(SID));
        expect(hashToken(SID)).toHaveLength(64);
        expect(hashToken(SID)).not.toContain(SID);
        expect(hashToken(SID)).not.toBe(hashToken(`${SID}x`));
    });

    test("truncateIp keeps a /24 for IPv4", () => {
        expect(truncateIp("82.64.12.34")).toBe("82.64.12.0");
        // Node expose une IPv4 sur socket IPv6 sous cette forme
        expect(truncateIp("::ffff:82.64.12.34")).toBe("82.64.12.0");
    });

    test("truncateIp keeps a /64 for IPv6, zero hextets included", () => {
        expect(truncateIp("2001:db8:abcd:1234:5678::1")).toBe("2001:db8:abcd:1234::");
        expect(truncateIp("2001:db8::1")).toBe("2001:db8:0:0::");
        expect(truncateIp("::1")).toBe("0:0:0:0::");
        // IPv6 à queue IPv4 : le point ne doit pas la faire passer pour une IPv4
        expect(truncateIp("2001:db8::127.0.0.1")).toBe("2001:db8:0:0::");
        expect(truncateIp("64:ff9b::192.0.2.33")).toBe("64:ff9b:0:0::");
    });

    test("truncateIp returns nothing for a missing or unusable value", () => {
        expect(truncateIp(undefined)).toBeUndefined();
        expect(truncateIp("")).toBeUndefined();
        expect(truncateIp("not-an-ip")).toBeUndefined();
        expect(truncateIp("82.64.12")).toBeUndefined();
    });

    test("admin projections never leak the password hash", () => {
        const admin = { _id: "admin1", email: "ops@vakeo.fr", displayName: "Ops", status: "active", passwordHash: "scrypt$x" };

        expect(toPublicAdmin(admin)).toEqual({ id: "admin1", email: "ops@vakeo.fr", displayName: "Ops" });
        expect(toAdminSummary(admin)).toEqual({
            id: "admin1",
            email: "ops@vakeo.fr",
            displayName: "Ops",
            status: "active",
            lastLoginAt: null
        });
    });
});
