import { jest } from "@jest/globals";

/**
 * Limiteur du login admin — fichier dédié, un seul test.
 *
 * Le store du limiteur appartient au module de route : le partager avec les
 * tests de delegation rendrait le seuil dépendant du nombre de logins déjà
 * tentés dans le fichier. Même raison, et même découpage, que
 * `routes/v3/contentReports.test.mjs` pour le canal public de signalement.
 *
 * Les modèles sont mockés : aucun test ne touche une vraie base Mongo.
 */

const mockAdminUser = {
    findOne: jest.fn()
};

jest.unstable_mockModule("../../models/adminUserModel.mjs", () => ({
    default: mockAdminUser,
    ADMIN_USER_STATUSES: ["active", "disabled"]
}));
jest.unstable_mockModule("../../models/adminSessionModel.mjs", () => ({
    default: { create: jest.fn(), findOne: jest.fn(), deleteOne: jest.fn(), deleteMany: jest.fn(), updateOne: jest.fn() }
}));

let server, baseUrl;

beforeAll(async () => {
    const express = (await import("express")).default;
    const { handleError } = await import("../../middlewares/errorMiddleware.mjs");
    const authRouter = (await import("./auth.mjs")).default;

    const app = express();
    app.use(express.json());
    app.use("/admin", authRouter);
    app.use(handleError);

    server = app.listen(0);
    baseUrl = `http://localhost:${server.address().port}`;
});

afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
});

const loginRequest = (password) => fetch(`${baseUrl}/admin/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "brute@vakeo.fr", password })
});

test("the login endpoint accepts 10 attempts per 15 min per IP, then answers a JSON 429", async () => {
    // email inconnu : chaque essai coûte une vérification scrypt avant le 401,
    // comme le ferait un vrai bourrage
    mockAdminUser.findOne.mockImplementation(() => ({ select: async () => null }));

    for (let attempt = 1; attempt <= 10; attempt++) {
        const res = await loginRequest(`guess-${attempt}`);
        expect(res.status).toBe(401);
    }

    const blocked = await loginRequest("guess-11");
    expect(blocked.status).toBe(429);
    // Le contrat compte autant que le statut : le front fait res.json() sur la
    // 429 pour afficher « trop de tentatives ». Le corps par défaut de
    // express-rate-limit est du texte brut, d'où ce handler explicite.
    expect(blocked.headers.get("content-type")).toContain("application/json");
    expect(await blocked.json()).toEqual({
        message: "Too many requests, please try again later."
    });
    // le 11e essai est arrêté avant le service : le quota protège le CPU, pas
    // seulement le compte
    expect(mockAdminUser.findOne).toHaveBeenCalledTimes(10);
});
