import { jest } from "@jest/globals";
import config from "../../config.mjs";

/**
 * Régression review #89 — req.ip dans les routes admin montées en sous-app
 * express(). Au montage, Express hérite les settings de l'app parente
 * (application.js : handler 'mount' + chaîne de prototypes sur settings), donc
 * derrière un proxy de confiance req.ip reste l'adresse cliente du
 * X-Forwarded-For et le limiteur de login garde UN SEAU PAR CLIENT.
 *
 * Le harnais reproduit l'ordre d'index.mjs : trust proxy posé AVANT le montage
 * du routeur admin. Si un jour ce comportement cassait (sous-app qui ne
 * hériterait plus, ordre de montage modifié), ce test passerait au rouge :
 * toutes les clientes partageant le seau de l'IP du proxy, la 12e requête
 * répondrait 429 au lieu de 401.
 *
 * Fichier dédié : le store du limiteur appartient au module de route, et ce
 * test épuise volontairement un seau (11 tentatives depuis la même IP).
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
const IP_A = "198.51.100.1";
const IP_B = "198.51.100.2";
const IP_C = "203.0.113.7";

let server, baseUrl, hopsInitial, adminDoc;

beforeAll(async () => {
    hopsInitial = config.trustProxyHops;
    config.trustProxyHops = 1; // mode proxy, comme index.mjs derrière Traefik

    const express = (await import("express")).default;
    const { handleError } = await import("../../middlewares/errorMiddleware.mjs");
    const adminRouter = (await import("./index.mjs")).default;
    const { hashPassword } = await import("../../utils/adminPassword.mjs");

    adminDoc = {
        _id: "admin-id-1",
        email: "ops@vakeo.fr",
        displayName: "Ops",
        status: "active",
        passwordHash: await hashPassword(PASSWORD)
    };

    const app = express();
    // même ordre qu'index.mjs : trust proxy posé AVANT le montage de /admin
    app.set("trust proxy", config.trustProxyHops);
    app.use(express.json());
    app.use("/admin", adminRouter);
    app.use(handleError);

    server = app.listen(0);
    baseUrl = `http://localhost:${server.address().port}`;
});

afterAll(async () => {
    config.trustProxyHops = hopsInitial;
    await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
    jest.clearAllMocks();
});

const loginFrom = (ip, email = "brute@vakeo.fr", password = "guess") =>
    fetch(`${baseUrl}/admin/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": ip },
        body: JSON.stringify({ email, password })
    });

test("derrière un proxy de confiance, le limiteur garde un seau par cliente à travers le montage en sous-app", async () => {
    // email inconnu : chaque essai coûte un scrypt leurre puis répond 401
    mockAdminUser.findOne.mockImplementation(() => ({ select: async () => null }));

    for (let attempt = 1; attempt <= 10; attempt++) {
        expect((await loginFrom(IP_A)).status).toBe(401);
    }
    // 11e tentative de la même cliente : son seau est plein
    expect((await loginFrom(IP_A)).status).toBe(429);
    // une AUTRE cliente garde son propre seau : si req.ip était l'IP du proxy
    // (seau unique partagé), cette requête répondrait 429
    expect((await loginFrom(IP_B)).status).toBe(401);
});

test("l'IP journalisée en session est l'adresse cliente tronquée, pas celle du proxy", async () => {
    mockAdminUser.findOne.mockImplementation(() => ({ select: async () => adminDoc }));

    const res = await loginFrom(IP_C, "ops@vakeo.fr", PASSWORD);
    expect(res.status).toBe(200);

    expect(mockAdminSession.create).toHaveBeenCalledTimes(1);
    const session = mockAdminSession.create.mock.calls[0][0];
    expect(session.ip).toBe("203.0.113.0"); // /24 de l'adresse cliente
});
