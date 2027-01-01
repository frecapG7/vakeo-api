import { jest } from "@jest/globals";

/**
 * Routeur `/admin` — conformité issue #86 : attrape-tout 404, montage hors
 * `x-api-key`, et CORS credentials.
 *
 * L'app express reproduit l'ORDRE de `index.mjs` (cors → /admin → garde
 * `headerapikey`) : c'est cet ordre qui prouve que `/admin` n'est pas derrière la
 * clé API globale (D6) et qu'une route admin inconnue répond un 404 JSON, pas le
 * 404 HTML d'Express ni la 401 de `passport`.
 *
 * Une app par scénario CORS : `cors(...)` fige ses options à la création, donc
 * on ne peut pas simuler « ADMIN_ORIGIN défini / absent » en mutant la config
 * après coup (ce serait tester un middleware qui ne lit plus la config).
 *
 * Modèles mockés, service réel : aucun test ne touche une vraie base Mongo.
 */

const mockAdminUser = {
    findOne: jest.fn(),
    updateOne: jest.fn(),
    findById: jest.fn(),
    exists: jest.fn(),
    create: jest.fn(),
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

const API_KEY = "test-api-key";
const PASSWORD = "correct horse battery staple";
const ADMIN_ORIGIN = "https://admin.allinapp.fr";

let express, cors, passport, handleError, adminRouter, config;

beforeAll(async () => {
    express = (await import("express")).default;
    cors = (await import("cors")).default;
    passport = (await import("passport")).default;
    const { HeaderAPIKeyStrategy } = await import("passport-headerapikey");
    ({ handleError } = await import("../../middlewares/errorMiddleware.mjs"));
    adminRouter = (await import("./index.mjs")).default;
    ({ default: config } = await import("../../config.mjs"));

    // Garde `headerapikey` comme dans index.mjs, avec une clé de test : ce qui
    // compte est l'ORDRE (admin monté avant), pas la valeur de la clé.
    passport.use(
        "headerapikey",
        new HeaderAPIKeyStrategy({ header: "x-api-key", prefix: "" }, false, (apiKey, done) => {
            if (apiKey === API_KEY) return done(null, true);
            return done(null, false);
        })
    );
});

/**
 * Monte l'app avec l'origine admin voulue, exécute `fn`, puis ferme le serveur.
 * @param {string|null} adminOrigin - valeur de `config.adminOrigin` pour ce scénario
 * @param {(baseUrl: string) => Promise<void>} fn - assertions
 * @returns {Promise<void>}
 */
const withApp = async (adminOrigin, fn) => {
    config.adminOrigin = adminOrigin;

    const app = express();
    app.use(cors(config.adminOrigin ? { origin: config.adminOrigin, credentials: true } : {}));
    app.use(express.json());
    app.use(passport.initialize());

    app.use("/admin", adminRouter);
    app.use("/", passport.authenticate("headerapikey", { session: false }), (req, res) => {
        res.status(200).json({ surface: "v3" });
    });
    app.use(handleError);

    const server = app.listen(0);
    try {
        await fn(`http://localhost:${server.address().port}`);
    } finally {
        await new Promise((resolve) => server.close(resolve));
        config.adminOrigin = null;
    }
};

beforeEach(() => {
    jest.clearAllMocks();
});

describe("unknown admin routes", () => {
    test("GET /admin/auth/unknown answers a JSON 404 from the router catch-all", async () => {
        await withApp(null, async (baseUrl) => {
            const res = await fetch(`${baseUrl}/admin/auth/unknown`);

            expect(res.status).toBe(404);
            expect(await res.json()).toEqual({
                message: "Unknown admin route: GET /admin/auth/unknown"
            });
        });
    });

    test("an unknown mutating route is also a 404", async () => {
        await withApp(null, async (baseUrl) => {
            const res = await fetch(`${baseUrl}/admin/nope`, { method: "POST" });

            expect(res.status).toBe(404);
            expect((await res.json()).message).toContain("Unknown admin route");
        });
    });

    test("under a guarded prefix, an unknown route asks for a session first", async () => {
        // L2/L3 montent `requireAdmin` sur les préfixes /reports et /moderation :
        // une URL inconnue SOUS ces préfixes répond 401 sans session (une route
        // protégée n'énumère pas sa surface), et 404 une fois authentifiée. Les
        // deux cas sont couverts : ici le 401, dans reports.test.mjs le 404.
        await withApp(null, async (baseUrl) => {
            const res = await fetch(`${baseUrl}/admin/reports/nope`, { method: "POST" });

            expect(res.status).toBe(401);
            expect(await res.json()).toEqual({ message: "Unauthorized" });
        });
    });
});

describe("/admin is mounted outside the global x-api-key gate", () => {
    test("a login without x-api-key reaches the service (no 401 from passport)", async () => {
        mockAdminUser.findOne.mockReturnValueOnce({ select: async () => null });

        await withApp(null, async (baseUrl) => {
            const res = await fetch(`${baseUrl}/admin/auth/login`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ email: "ops@vakeo.fr", password: PASSWORD })
            });

            // 401 de `UnauthorizedError` (« Invalid credentials »), pas de la garde
            // headerapikey : le corps le distingue sans ambiguïté
            expect(res.status).toBe(401);
            expect(await res.json()).toEqual({ message: "Invalid credentials" });
        });
    });

    test("the same request on the v3 surface still requires x-api-key", async () => {
        await withApp(null, async (baseUrl) => {
            const anonymous = await fetch(`${baseUrl}/trips`);
            expect(anonymous.status).toBe(401);

            const withKey = await fetch(`${baseUrl}/trips`, { headers: { "x-api-key": API_KEY } });
            expect(withKey.status).toBe(200);
            expect(await withKey.json()).toEqual({ surface: "v3" });
        });
    });
});

describe("CORS with an admin origin", () => {
    test("preflight OPTIONS answers the configured origin with credentials", async () => {
        await withApp(ADMIN_ORIGIN, async (baseUrl) => {
            const res = await fetch(`${baseUrl}/admin/auth/login`, {
                method: "OPTIONS",
                headers: {
                    Origin: ADMIN_ORIGIN,
                    "Access-Control-Request-Method": "POST",
                    "Access-Control-Request-Headers": "content-type,x-admin-csrf"
                }
            });

            expect(res.headers.get("access-control-allow-origin")).toBe(ADMIN_ORIGIN);
            expect(res.headers.get("access-control-allow-credentials")).toBe("true");
        });
    });

    test("without ADMIN_ORIGIN: wildcard, and no credentials (unchanged behaviour)", async () => {
        await withApp(null, async (baseUrl) => {
            const res = await fetch(`${baseUrl}/admin/auth/login`, {
                method: "OPTIONS",
                headers: { Origin: ADMIN_ORIGIN, "Access-Control-Request-Method": "POST" }
            });

            expect(res.headers.get("access-control-allow-origin")).toBe("*");
            expect(res.headers.get("access-control-allow-credentials")).toBeNull();
        });
    });

    test("a foreign origin never gets its own origin reflected", async () => {
        await withApp(ADMIN_ORIGIN, async (baseUrl) => {
            const res = await fetch(`${baseUrl}/admin/auth/login`, {
                method: "OPTIONS",
                headers: { Origin: "https://evil.test", "Access-Control-Request-Method": "POST" }
            });

            // `cors` avec une origine statique répond la valeur configurée, jamais
            // celle du demandeur : le navigateur rejette alors la réponse puisque
            // l'en-tête ne correspond pas à son origine. Ce test fige ce point —
            // réfléchir `Origin` (origin: true) transformerait la garde en passoire.
            const allowed = res.headers.get("access-control-allow-origin");
            expect(allowed).toBe(ADMIN_ORIGIN);
            expect(allowed).not.toBe("https://evil.test");
        });
    });
});
