import { jest } from "@jest/globals";
import { ADMIN_SESSION_COOKIE } from "../../utils/adminCookies.mjs";

/**
 * Garde d'origine du back-office (login CSRF et compagnie).
 *
 * Fichier dédié pour la même raison que `auth.rateLimit.test.mjs` : la garde
 * s'exécute sur le login, donc chaque requête testée consomme le quota de 10
 * essais / 15 min du module de route. Étaler ces cas dans `auth.test.mjs`
 * ferait dépendre son seuil du nombre de requêtes des autres tests.
 *
 * Modèles mockés, service réel : aucun test ne touche une vraie base Mongo.
 */

const mockAdminUser = {
    findOne: jest.fn(),
    updateOne: jest.fn()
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
const SID = "sid-token-value";
const ADMIN_ORIGIN = "https://admin.vakeo.test";

let app, server, baseUrl, config, hashPassword;

beforeAll(async () => {
    const express = (await import("express")).default;
    const { handleError } = await import("../../middlewares/errorMiddleware.mjs");
    // Le routeur admin complet : le contrôle d'origine y est monté au niveau du
    // routeur (`routes/admin/index.mjs`), pas route par route.
    const adminRouter = (await import("./index.mjs")).default;
    const { default: appConfig } = await import("../../config.mjs");
    const passwordUtils = await import("../../utils/adminPassword.mjs");

    config = appConfig;
    hashPassword = passwordUtils.hashPassword;

    app = express();
    app.use(express.json());
    app.use("/admin", adminRouter);
    app.use(handleError);

    server = app.listen(0);
    baseUrl = `http://localhost:${server.address().port}`;
});

afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
});

// `config` est lu à chaque requête par le middleware : le muter ici suffit à
// simuler une prod où ADMIN_ORIGIN est défini, puis à revenir au mode dev.
beforeEach(() => {
    jest.clearAllMocks();
    config.adminOrigin = ADMIN_ORIGIN;
});

afterEach(() => {
    config.adminOrigin = null;
});

const adminRow = async () => ({
    _id: "admin1",
    email: "ops@vakeo.fr",
    displayName: "Ops",
    status: "active",
    passwordHash: await hashPassword(PASSWORD)
});

const givenAdminLookup = (admin) => {
    mockAdminUser.findOne.mockReturnValueOnce({ select: () => Promise.resolve(admin) });
};

const givenSessionFor = async (admin) => {
    mockAdminSession.findOne.mockReturnValueOnce({
        populate: async () => ({ _id: "sess1", lastSeenAt: new Date(), admin })
    });
};

const loginWith = (headers) => fetch(`${baseUrl}/admin/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ email: "ops@vakeo.fr", password: PASSWORD })
});

describe("POST /admin/auth/login — origin guard", () => {
    test("a foreign origin is refused (403) and opens no session", async () => {
        givenAdminLookup(await adminRow());

        const res = await loginWith({ Origin: "https://evil.test" });

        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ message: "Unexpected origin" });
        // la garde passe avant le limiteur ET avant le service : aucune session,
        // aucun cookie, aucun scrypt consommé
        expect(mockAdminSession.create).not.toHaveBeenCalled();
        expect(res.headers.getSetCookie()).toHaveLength(0);
    });

    test("the configured origin passes (200)", async () => {
        givenAdminLookup(await adminRow());
        mockAdminSession.create.mockResolvedValueOnce({});
        mockAdminUser.updateOne.mockResolvedValueOnce({});

        const res = await loginWith({ Origin: ADMIN_ORIGIN });

        expect(res.status).toBe(200);
        expect(mockAdminSession.create).toHaveBeenCalled();
    });

    test("no Origin and no Referer on a mutation is refused (403)", async () => {
        givenAdminLookup(await adminRow());

        const res = await loginWith({});

        // fail-closed : sans en-tête, il n'y a rien à comparer, et un navigateur
        // envoie toujours Origin sur une méthode mutante
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ message: "Missing Origin header" });
        expect(mockAdminSession.create).not.toHaveBeenCalled();
    });

    test("a matching Referer is accepted when Origin is absent (200)", async () => {
        givenAdminLookup(await adminRow());
        mockAdminSession.create.mockResolvedValueOnce({});
        mockAdminUser.updateOne.mockResolvedValueOnce({});

        const res = await loginWith({ Referer: `${ADMIN_ORIGIN}/login` });

        expect(res.status).toBe(200);
    });

    test("`Origin: null` (iframe sandbox, file://) is refused (403)", async () => {
        givenAdminLookup(await adminRow());

        const res = await loginWith({ Origin: "null" });

        expect(res.status).toBe(403);
        expect(mockAdminSession.create).not.toHaveBeenCalled();
    });

    test("a suffix of the admin domain is refused (403)", async () => {
        givenAdminLookup(await adminRow());

        // piège classique : l'origine autorisée en préfixe d'un domaine attaquant
        const res = await loginWith({ Origin: "https://admin.vakeo.test.evil.com" });

        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ message: "Unexpected origin" });
    });

    test("an exotic port on the admin host is refused (403)", async () => {
        givenAdminLookup(await adminRow());

        // même hôte, autre port = autre origine : le cookie de session ne doit pas
        // pouvoir être posé depuis un service tiers de la même machine
        const res = await loginWith({ Origin: `${ADMIN_ORIGIN}:8443` });

        expect(res.status).toBe(403);
    });

    test("a foreign Referer alone is refused (403)", async () => {
        givenAdminLookup(await adminRow());

        const res = await loginWith({ Referer: "https://evil.test/login" });

        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ message: "Unexpected origin" });
    });

    test("an unparsable Referer is refused (403)", async () => {
        givenAdminLookup(await adminRow());

        const res = await loginWith({ Referer: "not-a-url" });

        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ message: "Unexpected origin" });
    });

    test("without ADMIN_ORIGIN the guard lets everything through (dev, curl)", async () => {
        // c'est le seul mode où aucune origine admin n'est connue (proxy Vite)
        config.adminOrigin = null;
        givenAdminLookup(await adminRow());
        mockAdminSession.create.mockResolvedValueOnce({});
        mockAdminUser.updateOne.mockResolvedValueOnce({});

        const res = await loginWith({ Origin: "http://localhost:5173" });

        expect(res.status).toBe(200);
    });

    test("GET /admin/auth/me is exempt from the origin guard", async () => {
        await givenSessionFor(await adminRow());

        const res = await fetch(`${baseUrl}/admin/auth/me`, {
            headers: { Cookie: `${ADMIN_SESSION_COOKIE}=${SID}` }
        });

        expect(res.status).toBe(200);
    });
});

describe("POST /admin/auth/logout — origin guard", () => {
    test("a foreign origin is refused before the session is even resolved", async () => {
        const res = await fetch(`${baseUrl}/admin/auth/logout`, {
            method: "POST",
            headers: { Cookie: `${ADMIN_SESSION_COOKIE}=${SID}`, Origin: "https://evil.test" }
        });

        expect(res.status).toBe(403);
        // 403 avant le 401 : une requête cross-site n'a pas à faire travailler la
        // base, et son origine est vérifiée avant la session
        expect(mockAdminSession.findOne).not.toHaveBeenCalled();
        expect(mockAdminSession.deleteOne).not.toHaveBeenCalled();
    });
});
