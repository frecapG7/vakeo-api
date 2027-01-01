import { jest } from "@jest/globals";
import { ADMIN_SESSION_COOKIE, ADMIN_CSRF_COOKIE } from "../../utils/adminCookies.mjs";

/**
 * Aucun `console.*` pendant les scénarios d'authentification (issue #86) :
 * ni mot de passe, ni token, ni cookie ne doivent pouvoir atterrir dans les logs
 * de l'hôte (`morgan` ne journalise que la requête, mais un `console.log` de
 * debug oublié dans un chemin d'erreur, si).
 *
 * Fichier dédié pour la même raison que `auth.rateLimit.test.mjs` : les deux
 * logins testés consomment le quota de 10 essais du module de route, qui doit
 * rester indépendant du nombre de requêtes des autres fichiers.
 *
 * Modèles mockés, service réel : aucun test ne touche une vraie base Mongo.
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

let server, baseUrl, hashPassword;

beforeAll(async () => {
    const express = (await import("express")).default;
    const { handleError } = await import("../../middlewares/errorMiddleware.mjs");
    const adminRouter = (await import("./index.mjs")).default;
    ({ hashPassword } = await import("../../utils/adminPassword.mjs"));

    const app = express();
    app.use(express.json());
    app.use("/admin", adminRouter);
    app.use(handleError);

    server = app.listen(0);
    baseUrl = `http://localhost:${server.address().port}`;
});

afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
});

const adminRow = async () => ({
    _id: "admin1",
    email: "ops@vakeo.fr",
    displayName: "Ops",
    status: "active",
    passwordHash: await hashPassword(PASSWORD)
});

const givenSessionFor = (admin) => {
    mockAdminSession.findOne.mockReturnValueOnce({
        populate: async () => ({ _id: "sess1", lastSeenAt: new Date(), admin })
    });
};

const login = (password) => fetch(`${baseUrl}/admin/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "ops@vakeo.fr", password })
});

const authed = (path, { method = "GET", body, csrf = true } = {}) => fetch(`${baseUrl}${path}`, {
    method,
    headers: {
        "Content-Type": "application/json",
        Cookie: `${ADMIN_SESSION_COOKIE}=${SID}; ${ADMIN_CSRF_COOKIE}=${CSRF}`,
        ...(csrf ? { "x-admin-csrf": CSRF } : {})
    },
    body: body ? JSON.stringify(body) : undefined
});

test("login (ok and ko), logout and password change log nothing", async () => {
    // Les spies sont posés APRÈS le chargement des modules : dotenv écrit son
    // « injected env » à l'import de config.mjs, ce n'est pas un log applicatif.
    const spies = ["log", "info", "warn", "error", "debug"].map((method) =>
        jest.spyOn(console, method).mockImplementation(() => {})
    );

    try {
        // login OK
        const admin = await adminRow();
        mockAdminUser.findOne.mockReturnValueOnce({ select: () => Promise.resolve(admin) });
        mockAdminSession.create.mockResolvedValueOnce({});
        mockAdminUser.updateOne.mockResolvedValueOnce({});
        expect((await login(PASSWORD)).status).toBe(200);

        // login KO (email inconnu : chemin de la vérification leurre)
        mockAdminUser.findOne.mockReturnValueOnce({ select: async () => null });
        expect((await login("not the password")).status).toBe(401);

        // logout
        givenSessionFor(await adminRow());
        mockAdminSession.deleteOne.mockResolvedValueOnce({});
        expect((await authed("/admin/auth/logout", { method: "POST" })).status).toBe(204);

        // changement de mot de passe
        const changed = { ...(await adminRow()), save: jest.fn(async () => {}) };
        givenSessionFor(changed);
        mockAdminUser.findById.mockReturnValueOnce({ select: () => Promise.resolve(changed) });
        mockAdminSession.deleteMany.mockResolvedValueOnce({});
        expect((await authed("/admin/auth/password", {
            method: "POST",
            body: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }
        })).status).toBe(204);

        const calls = spies.flatMap((spy) => spy.mock.calls);
        expect(calls).toEqual([]);
    } finally {
        spies.forEach((spy) => spy.mockRestore());
    }
});
