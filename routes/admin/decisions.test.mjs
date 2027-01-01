import { jest } from "@jest/globals";
import { InvalidError, NotFoundError } from "../../utils/errors.mjs";
import { ADMIN_SESSION_COOKIE, ADMIN_CSRF_COOKIE } from "../../utils/adminCookies.mjs";

/**
 * Routes des décisions de modération (issue #88) — vrai routeur
 * `routes/admin/index.mjs` monté, modèles `AdminSession`/`AdminUser` et
 * **service `moderationService` mockés**, middleware d'authentification réel.
 *
 * Les invariants (retrait déjà actif, type non masquable, transactions,
 * traduction de `E11000`) sont couverts par
 * `services/moderationService.flows.test.mjs` ; ce fichier prouve le câblage :
 * gardes, statuts, acteur venant de la session, corps `{ message }`, et
 * attrape-tout toujours dernier.
 */

const mockAdminUser = {
    find: jest.fn(),
    findOne: jest.fn(),
    findById: jest.fn(),
    exists: jest.fn(),
    create: jest.fn(),
    updateOne: jest.fn(),
    findOneAndUpdate: jest.fn()
};

const mockAdminSession = {
    create: jest.fn(),
    findOne: jest.fn(),
    deleteOne: jest.fn(),
    deleteMany: jest.fn(),
    updateOne: jest.fn()
};

const mockDecide = jest.fn();
const mockHistory = jest.fn();

jest.unstable_mockModule("../../models/adminUserModel.mjs", () => ({
    default: mockAdminUser,
    ADMIN_USER_STATUSES: ["active", "disabled"]
}));
jest.unstable_mockModule("../../models/adminSessionModel.mjs", () => ({ default: mockAdminSession }));
jest.unstable_mockModule("../../services/moderationService.mjs", () => ({
    decide: mockDecide,
    history: mockHistory,
    toDecisionDTO: jest.fn(),
    loadAdminsById: jest.fn(),
    DECISION_PROJECTION: "subjectType subjectId trip action reasonCode reasonText decidedBy reports createdAt reversedAt reversedBy"
}));
jest.unstable_mockModule("../../services/adminReportService.mjs", () => ({
    listReports: jest.fn(),
    getReport: jest.fn(),
    reviewReport: jest.fn()
}));

const SID = "sid-token-value";
const CSRF = "csrf-token-value";
const ADMIN = { _id: "admin1", email: "ops@vakeo.fr", displayName: "Ops", status: "active" };
const SUBJECT_ID = "65c1bbbbbbbbbbbbbbbbbb01";
const CREATED_AT = "2026-01-05T10:00:00.000Z";

let baseUrl, server;

beforeAll(async () => {
    const express = (await import("express")).default;
    const { handleError } = await import("../../middlewares/errorMiddleware.mjs");
    const adminRouter = (await import("./index.mjs")).default;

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

beforeEach(() => {
    jest.clearAllMocks();
    mockAdminSession.updateOne.mockResolvedValue({});
});

const givenSession = (admin = ADMIN) => {
    mockAdminSession.findOne.mockReturnValueOnce({
        populate: async () => ({ _id: "sess1", lastSeenAt: new Date(), admin })
    });
};

const authedRequest = (path, { method = "GET", body, csrf = true } = {}) => fetch(`${baseUrl}/admin${path}`, {
    method,
    headers: {
        "Content-Type": "application/json",
        Cookie: `${ADMIN_SESSION_COOKIE}=${SID}; ${ADMIN_CSRF_COOKIE}=${CSRF}`,
        ...(csrf ? { "x-admin-csrf": CSRF } : {})
    },
    body: body ? JSON.stringify(body) : undefined
});

const decisionBody = (overrides = {}) => ({
    subjectType: "message",
    subjectId: SUBJECT_ID,
    action: "remove",
    reasonCode: "harassment",
    reasonText: "Propos visant nommément un participant (art. 17).",
    ...overrides
});

const decisionDTO = (overrides = {}) => ({
    id: "decision1",
    subjectType: "message",
    subjectId: SUBJECT_ID,
    trip: "65c1cccccccccccccccccc01",
    action: "remove",
    reasonCode: "harassment",
    reasonText: "Propos visant nommément un participant (art. 17).",
    decidedBy: { id: ADMIN._id, email: ADMIN.email },
    reports: [],
    createdAt: CREATED_AT,
    reversedAt: null,
    reversedBy: null,
    ...overrides
});

describe("gardes", () => {
    test("POST without a session is a 401 and calls nothing", async () => {
        const res = await fetch(`${baseUrl}/admin/moderation/decisions`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-admin-csrf": CSRF },
            body: JSON.stringify(decisionBody())
        });

        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({ message: "Unauthorized" });
        expect(mockDecide).not.toHaveBeenCalled();
    });

    test("POST without the CSRF header is a 403, service untouched", async () => {
        givenSession();

        const res = await authedRequest("/moderation/decisions", {
            method: "POST",
            csrf: false,
            body: decisionBody()
        });

        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ message: "Invalid CSRF token" });
        expect(mockDecide).not.toHaveBeenCalled();
    });

    test("GET needs no CSRF header", async () => {
        givenSession();
        mockHistory.mockResolvedValueOnce({ decisions: [], nextCursor: null });

        const res = await authedRequest("/moderation/decisions", { csrf: false });

        expect(res.status).toBe(200);
    });
});

describe("POST /admin/moderation/decisions", () => {
    test("delegates the strict body and the session operator as actor", async () => {
        givenSession();
        mockDecide.mockResolvedValueOnce(decisionDTO());

        const body = decisionBody();
        const res = await authedRequest("/moderation/decisions", { method: "POST", body });

        expect(res.status).toBe(201);
        expect(await res.json()).toEqual({ decision: decisionDTO() });
        // Le corps est transmis entier : c'est le service qui refuse une clé
        // inconnue. L'acteur, lui, vient de la session et de rien d'autre.
        expect(mockDecide).toHaveBeenCalledWith(body, ADMIN._id);
    });

    test("a service InvalidError surfaces as 422 with its message", async () => {
        givenSession();
        mockDecide.mockRejectedValueOnce(new InvalidError(
            'action remove is not supported for subjectType "event" in v1: only "message" can be masked'
        ));

        const res = await authedRequest("/moderation/decisions", {
            method: "POST",
            body: decisionBody({ subjectType: "event" })
        });

        expect(res.status).toBe(422);
        expect(await res.json()).toEqual({
            message: 'action remove is not supported for subjectType "event" in v1: only "message" can be masked'
        });
    });

    test("a service NotFoundError surfaces as 404", async () => {
        givenSession();
        mockDecide.mockRejectedValueOnce(new NotFoundError(`message ${SUBJECT_ID} not found`));

        const res = await authedRequest("/moderation/decisions", { method: "POST", body: decisionBody() });

        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ message: `message ${SUBJECT_ID} not found` });
    });
});

describe("GET /admin/moderation/decisions", () => {
    test("delegates the filters and serves the journal", async () => {
        givenSession();
        mockHistory.mockResolvedValueOnce({ decisions: [decisionDTO()], nextCursor: "next" });

        const res = await authedRequest("/moderation/decisions?subjectType=message&limit=500");

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ decisions: [decisionDTO()], nextCursor: "next" });
        // Le plafond de 100 est appliqué par le service.
        expect(mockHistory).toHaveBeenCalledWith({
            subjectType: "message",
            subjectId: undefined,
            cursor: undefined,
            limit: "500"
        });
    });

    test("a service InvalidError surfaces as 422", async () => {
        givenSession();
        mockHistory.mockRejectedValueOnce(new InvalidError("Invalid cursor format"));

        const res = await authedRequest("/moderation/decisions?cursor=nope");

        expect(res.status).toBe(422);
        expect(await res.json()).toEqual({ message: "Invalid cursor format" });
    });
});

describe("attrape-tout", () => {
    test("an unknown route under the moderation prefix is a JSON 404", async () => {
        givenSession();

        const res = await authedRequest("/moderation/decisions/unknown");

        expect(res.status).toBe(404);
        expect((await res.json()).message).toBe("Unknown admin route: GET /admin/moderation/decisions/unknown");
    });
});
