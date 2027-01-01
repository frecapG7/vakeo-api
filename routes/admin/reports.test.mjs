import { jest } from "@jest/globals";
import { InvalidError, NotFoundError } from "../../utils/errors.mjs";
import { ADMIN_SESSION_COOKIE, ADMIN_CSRF_COOKIE } from "../../utils/adminCookies.mjs";

/**
 * Routes de la file de signalements (issue #87) — harnais du dépôt : vraie app
 * express sur un port éphémère, `fetch`, **vrai routeur `routes/admin/index.mjs`**
 * monté, modèles `AdminSession`/`AdminUser` et **service `adminReportService`
 * mockés**, middleware d'authentification **réel**.
 *
 * Le service est mocké ici (ses filtres, son curseur et sa sérialisation sont
 * couverts par `services/adminReportService.test.mjs`) : ce fichier prouve le
 * câblage — gardes branchées, statuts, corps `{ message }`, acteur du triage
 * venant de la session, et attrape-tout toujours dernier.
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

const mockListReports = jest.fn();
const mockGetReport = jest.fn();
const mockReviewReport = jest.fn();

jest.unstable_mockModule("../../models/adminUserModel.mjs", () => ({
    default: mockAdminUser,
    ADMIN_USER_STATUSES: ["active", "disabled"]
}));
jest.unstable_mockModule("../../models/adminSessionModel.mjs", () => ({ default: mockAdminSession }));
jest.unstable_mockModule("../../services/adminReportService.mjs", () => ({
    listReports: mockListReports,
    getReport: mockGetReport,
    reviewReport: mockReviewReport
}));
jest.unstable_mockModule("../../services/moderationService.mjs", () => ({
    decide: jest.fn(),
    history: jest.fn(),
    toDecisionDTO: jest.fn(),
    loadAdminsById: jest.fn(),
    DECISION_PROJECTION: "subjectType subjectId trip action reasonCode reasonText decidedBy reports createdAt reversedAt reversedBy"
}));

const SID = "sid-token-value";
const CSRF = "csrf-token-value";
const ADMIN = { _id: "admin1", email: "ops@vakeo.fr", displayName: "Ops", status: "active" };
const REPORT_ID = "65c1aaaaaaaaaaaaaaaaaa01";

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

describe("gardes des trois routes", () => {
    test("without a cookie, all three answer 401 Unauthorized and touch nothing", async () => {
        const responses = [
            await fetch(`${baseUrl}/admin/reports`),
            await fetch(`${baseUrl}/admin/reports/${REPORT_ID}`),
            await fetch(`${baseUrl}/admin/reports/${REPORT_ID}`, {
                method: "PATCH",
                headers: { "Content-Type": "application/json", "x-admin-csrf": CSRF },
                body: JSON.stringify({ status: "reviewed" })
            })
        ];

        for (const res of responses) {
            expect(res.status).toBe(401);
            expect(await res.json()).toEqual({ message: "Unauthorized" });
        }
        expect(mockListReports).not.toHaveBeenCalled();
        expect(mockGetReport).not.toHaveBeenCalled();
        expect(mockReviewReport).not.toHaveBeenCalled();
    });

    test("a GET needs no CSRF header: a read is not a double-submit", async () => {
        givenSession();
        mockListReports.mockResolvedValueOnce({ reports: [], nextCursor: null });

        const res = await authedRequest("/reports", { csrf: false });

        expect(res.status).toBe(200);
    });

    test("a PATCH without the CSRF header is a 403, service untouched", async () => {
        givenSession();

        const res = await authedRequest(`/reports/${REPORT_ID}`, {
            method: "PATCH",
            csrf: false,
            body: { status: "reviewed" }
        });

        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ message: "Invalid CSRF token" });
        expect(mockReviewReport).not.toHaveBeenCalled();
    });
});

describe("GET /admin/reports", () => {
    test("delegates the filters and serves the page", async () => {
        givenSession();
        mockListReports.mockResolvedValueOnce({ reports: [{ id: REPORT_ID }], nextCursor: "next" });

        const res = await authedRequest("/reports?status=pending,reviewed&subjectId=abc&limit=10");

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ reports: [{ id: REPORT_ID }], nextCursor: "next" });
        expect(mockListReports).toHaveBeenCalledWith({
            status: "pending,reviewed",
            subjectType: undefined,
            reason: undefined,
            subjectId: "abc",
            from: undefined,
            to: undefined,
            cursor: undefined,
            limit: "10"
        });
    });

    test("a service InvalidError surfaces as 422 with its message", async () => {
        givenSession();
        mockListReports.mockRejectedValueOnce(new InvalidError('status must be a comma-separated list of: pending, reviewed, dismissed (unknown: foo)'));

        const res = await authedRequest("/reports?status=foo");

        expect(res.status).toBe(422);
        expect((await res.json()).message).toContain("unknown: foo");
    });
});

describe("GET /admin/reports/:reportId", () => {
    test("serves the report wrapped in { report }", async () => {
        givenSession();
        mockGetReport.mockResolvedValueOnce({ report: { id: REPORT_ID, subjectReportCount: 3, anonymousReportCount: 2 } });

        const res = await authedRequest(`/reports/${REPORT_ID}`);

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
            report: { id: REPORT_ID, subjectReportCount: 3, anonymousReportCount: 2 }
        });
        expect(mockGetReport).toHaveBeenCalledWith(REPORT_ID);
    });

    test("a NotFoundError surfaces as 404", async () => {
        givenSession();
        mockGetReport.mockRejectedValueOnce(new NotFoundError(`Report ${REPORT_ID} not found`));

        const res = await authedRequest(`/reports/${REPORT_ID}`);

        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ message: `Report ${REPORT_ID} not found` });
    });
});

describe("PATCH /admin/reports/:reportId", () => {
    test("delegates the triage with the session operator as actor", async () => {
        givenSession();
        mockReviewReport.mockResolvedValueOnce({ report: { id: REPORT_ID, status: "dismissed" } });

        const res = await authedRequest(`/reports/${REPORT_ID}`, {
            method: "PATCH",
            body: { status: "dismissed", note: "Boutade entre membres." }
        });

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ report: { id: REPORT_ID, status: "dismissed" } });
        // L'acteur vient de la session, jamais du corps.
        expect(mockReviewReport).toHaveBeenCalledWith(
            REPORT_ID,
            { status: "dismissed", note: "Boutade entre membres." },
            ADMIN._id
        );
    });

    test("a service InvalidError surfaces as 422", async () => {
        givenSession();
        mockReviewReport.mockRejectedValueOnce(new InvalidError("Unexpected field: statut"));

        const res = await authedRequest(`/reports/${REPORT_ID}`, {
            method: "PATCH",
            body: { statut: "dismissed" }
        });

        expect(res.status).toBe(422);
        expect(await res.json()).toEqual({ message: "Unexpected field: statut" });
    });

    test("an unknown report is a 404", async () => {
        givenSession();
        mockReviewReport.mockRejectedValueOnce(new NotFoundError(`Report ${REPORT_ID} not found`));

        const res = await authedRequest(`/reports/${REPORT_ID}`, {
            method: "PATCH",
            body: { status: "reviewed" }
        });

        expect(res.status).toBe(404);
    });
});

describe("attrape-tout du routeur admin", () => {
    test("an unknown route under the reports prefix is still a JSON 404", async () => {
        givenSession();

        const res = await authedRequest("/report");

        expect(res.status).toBe(404);
        expect((await res.json()).message).toBe("Unknown admin route: GET /admin/report");
    });

    test("a mutating unknown route stays a 404 even without a session", async () => {
        // Les gardes sont portées par les préfixes /reports et /moderation : une
        // URL inconnue atteint l'attrape-tout et répond 404 `{ message }`, comme
        // en L1 — un montage de gardes sans chemin aurait répondu 401 et rendu
        // les fautes de frappe indiscernables d'un défaut de session.
        const res = await fetch(`${baseUrl}/admin/report`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-admin-csrf": CSRF }
        });

        expect(res.status).toBe(404);
        expect((await res.json()).message).toBe("Unknown admin route: POST /admin/report");
    });
});
