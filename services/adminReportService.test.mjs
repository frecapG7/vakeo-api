import { jest } from "@jest/globals";
import { InvalidError, NotFoundError } from "../utils/errors.mjs";

/**
 * File de signalements du back-office (issue #87) — tests de service.
 *
 * Modèles mockés (`ContentReport`, `Trip`, `TripUser`, `AdminUser`,
 * `ModerationDecision` et les modèles de sujets que `contentReportService`
 * importe), service réel : les filtres, le curseur, l'agrégation des compteurs
 * et la sérialisation SONT la logique du lot. Aucun test ne touche une vraie
 * base : les reads passent par des tableaux mockés, et les assertions portent
 * aussi sur la query réellement construite.
 */

const mockContentReport = {
    find: jest.fn(),
    findOne: jest.fn(),
    updateOne: jest.fn(),
    aggregate: jest.fn(),
    distinct: jest.fn(),
    create: jest.fn()
};
const mockModerationDecision = { find: jest.fn(), findOne: jest.fn(), create: jest.fn(), updateOne: jest.fn() };
const mockTrip = { find: jest.fn(), findOne: jest.fn(), exists: jest.fn() };
const mockTripUser = { find: jest.fn(), findOne: jest.fn(), exists: jest.fn() };
const mockAdminUser = { find: jest.fn(), findOne: jest.fn() };
const mockMessage = { findOne: jest.fn() };
const mockEvent = { findOne: jest.fn() };
const mockTripStop = { findOne: jest.fn() };
const mockPoll = { findOne: jest.fn() };
const mockLink = { findOne: jest.fn() };
const mockGood = { findOne: jest.fn() };

const CONTENT_REPORT_SUBJECTS = ["message", "event", "trip", "tripUser", "tripStop", "poll", "link", "good"];
const CONTENT_REPORT_REASONS = ["spam", "harassment", "illicit", "other"];
const CONTENT_REPORT_STATUSES = ["pending", "reviewed", "dismissed"];

jest.unstable_mockModule("../models/contentReportModel.mjs", () => ({
    default: mockContentReport,
    CONTENT_REPORT_SUBJECTS,
    CONTENT_REPORT_REASONS,
    CONTENT_REPORT_STATUSES
}));
jest.unstable_mockModule("../models/moderationDecisionModel.mjs", () => ({
    default: mockModerationDecision,
    MODERATION_ACTIONS: ["remove", "restore"]
}));
jest.unstable_mockModule("../models/tripModel.mjs", () => ({ default: mockTrip }));
jest.unstable_mockModule("../models/tripUserModel.mjs", () => ({ default: mockTripUser }));
jest.unstable_mockModule("../models/adminUserModel.mjs", () => ({
    default: mockAdminUser,
    ADMIN_USER_STATUSES: ["active", "disabled"]
}));
jest.unstable_mockModule("../models/messageModel.mjs", () => ({ default: mockMessage }));
jest.unstable_mockModule("../models/eventModel.mjs", () => ({ default: mockEvent }));
jest.unstable_mockModule("../models/tripStopModel.mjs", () => ({ default: mockTripStop }));
jest.unstable_mockModule("../models/pollModel.mjs", () => ({ default: mockPoll, Poll: mockPoll }));
jest.unstable_mockModule("../models/linkModel.mjs", () => ({ default: mockLink }));
jest.unstable_mockModule("../models/goodModel.mjs", () => ({ default: mockGood }));

const { listReports, getReport, reviewReport } = await import("./adminReportService.mjs");

const REPORT_ID = "65c1aaaaaaaaaaaaaaaaaa01";
const REPORT_ID_2 = "65c1aaaaaaaaaaaaaaaaaa02";
const SUBJECT_ID = "65c1bbbbbbbbbbbbbbbbbb01";
const TRIP_ID = "65c1cccccccccccccccccc01";
const REPORTER_ID = "65c1dddddddddddddddddd01";
const ADMIN_ID = "65c1eeeeeeeeeeeeeeeeee01";
const CREATED_AT = new Date("2026-01-05T10:00:00.000Z");

beforeEach(() => {
    jest.clearAllMocks();
    mockContentReport.aggregate.mockResolvedValue([]);
    mockModerationDecision.find.mockResolvedValue([]);
});

/** Document ContentReport tel que la file le lit. */
const reportRow = (overrides = {}) => ({
    _id: REPORT_ID,
    subjectType: "message",
    subjectId: SUBJECT_ID,
    trip: TRIP_ID,
    reporter: REPORTER_ID,
    reporterEmail: undefined,
    reason: "harassment",
    comment: "Il vise nommément quelqu'un.",
    subjectText: "T'es vraiment un nul, dégage.",
    status: "pending",
    createdAt: CREATED_AT,
    reviewedAt: null,
    reviewedBy: null,
    reviewNote: null,
    ...overrides
});

describe("adminReportService.listReports — filtres", () => {
    test("defaults to the last 30 days, 25 per page, and no status filter", async () => {
        mockContentReport.find.mockResolvedValueOnce([]);
        mockTrip.find.mockResolvedValue([]);
        mockTripUser.find.mockResolvedValue([]);

        await listReports();

        const [query, projection, options] = mockContentReport.find.mock.calls[0];
        expect(options).toEqual({ limit: 25, sort: { createdAt: -1, _id: -1 } });
        expect(projection).toContain("reporterEmail");
        expect(projection).toContain("reviewNote");
        // Aucun filtre de statut par défaut : la file sert tous les statuts.
        expect(JSON.stringify(query.$and)).not.toContain("status");
        const window = query.$and[0].createdAt;
        expect(window.$lte.getTime() - window.$gte.getTime()).toBe(30 * 24 * 3600 * 1000);
    });

    test("comma-separated filters become $in clauses, trimmed and deduplicated", async () => {
        mockContentReport.find.mockResolvedValueOnce([]);
        mockTrip.find.mockResolvedValue([]);
        mockTripUser.find.mockResolvedValue([]);

        await listReports({
            status: " reviewed , dismissed , reviewed ",
            subjectType: "message,event",
            reason: "spam",
            subjectId: SUBJECT_ID,
            from: "2025-12-01T00:00:00.000Z",
            to: "2025-12-31T00:00:00.000Z"
        });

        const [query] = mockContentReport.find.mock.calls[0];
        expect(query.$and).toEqual([
            { createdAt: { $gte: new Date("2025-12-01T00:00:00.000Z"), $lte: new Date("2025-12-31T00:00:00.000Z") } },
            { status: { $in: ["reviewed", "dismissed"] } },
            { subjectType: { $in: ["message", "event"] } },
            { reason: { $in: ["spam"] } },
            { subjectId: SUBJECT_ID }
        ]);
    });

    test("an empty or absent parameter filters nothing", async () => {
        mockContentReport.find.mockResolvedValue([]);
        mockTrip.find.mockResolvedValue([]);
        mockTripUser.find.mockResolvedValue([]);

        await listReports({ status: "", subjectType: " , ", reason: null });

        expect(mockContentReport.find.mock.calls[0][0].$and).toHaveLength(1);
    });

    test("an unknown value fails the whole request and names it", async () => {
        await expect(listReports({ status: "pending,foo" })).rejects.toThrow(InvalidError);
        await expect(listReports({ status: "pending,foo" })).rejects.toThrow(/unknown: foo/);
        await expect(listReports({ subjectType: "chat" })).rejects.toThrow(InvalidError);
        await expect(listReports({ reason: "insulte" })).rejects.toThrow(InvalidError);
        expect(mockContentReport.find).not.toHaveBeenCalled();
    });

    test("an unreadable date, an inverted window or a malformed subjectId is a 422", async () => {
        await expect(listReports({ from: "2026-13-01" })).rejects.toThrow("from must be an ISO 8601 date");
        await expect(listReports({ to: "hier" })).rejects.toThrow("to must be an ISO 8601 date");
        await expect(listReports({ from: "2026-02-01T00:00:00.000Z", to: "2026-01-01T00:00:00.000Z" }))
            .rejects.toThrow("from must be before to");
        await expect(listReports({ subjectId: "not-an-id" })).rejects.toThrow("subjectId must be a valid id");
        expect(mockContentReport.find).not.toHaveBeenCalled();
    });

    test("from alone keeps to = now, limit above 100 is capped", async () => {
        mockContentReport.find.mockResolvedValueOnce([]);
        mockTrip.find.mockResolvedValue([]);
        mockTripUser.find.mockResolvedValue([]);

        const before = Date.now();
        await listReports({ from: "2026-01-01T00:00:00.000Z", limit: 500 });

        const [query, , options] = mockContentReport.find.mock.calls[0];
        expect(query.$and[0].createdAt.$lte.getTime()).toBeGreaterThanOrEqual(before);
        expect(options.limit).toBe(100);
    });
});

describe("adminReportService.listReports — pagination", () => {
    test("an incomplete page has no next cursor", async () => {
        mockContentReport.find.mockResolvedValueOnce([reportRow()]);
        mockTrip.find.mockResolvedValue([]);
        mockTripUser.find.mockResolvedValue([]);

        const { nextCursor } = await listReports({ limit: 25 });

        expect(nextCursor).toBeNull();
    });

    test("a full page returns buildCursor(createdAt, _id) of the last row", async () => {
        mockContentReport.find.mockResolvedValueOnce([
            reportRow(),
            reportRow({ _id: REPORT_ID_2 })
        ]);
        mockTrip.find.mockResolvedValue([]);
        mockTripUser.find.mockResolvedValue([]);

        const { nextCursor } = await listReports({ limit: 2 });

        expect(nextCursor).toBe(Buffer.from(JSON.stringify({
            createdAt: CREATED_AT.toISOString(),
            _id: REPORT_ID_2
        })).toString("base64"));
    });

    test("a cursor resumes the listing without dropping the date window", async () => {
        mockContentReport.find.mockResolvedValueOnce([]);
        mockTrip.find.mockResolvedValue([]);
        mockTripUser.find.mockResolvedValue([]);

        const cursor = Buffer.from(JSON.stringify({
            createdAt: CREATED_AT.toISOString(),
            _id: REPORT_ID_2
        })).toString("base64");
        await listReports({ cursor });

        const [query] = mockContentReport.find.mock.calls[0];
        expect(query.$and.at(-1)).toEqual({
            $or: [
                { createdAt: { $lt: CREATED_AT.toISOString() } },
                { createdAt: CREATED_AT.toISOString(), _id: { $lt: REPORT_ID_2 } }
            ]
        });
    });

    test("an unreadable cursor, or one without the sort keys, is a 422", async () => {
        await expect(listReports({ cursor: "bm90LWEtY3Vyc29y" })).rejects.toThrow("Invalid cursor format");
        const withoutId = Buffer.from(JSON.stringify({ createdAt: CREATED_AT.toISOString() })).toString("base64");
        await expect(listReports({ cursor: withoutId })).rejects.toThrow("Invalid cursor format");
        expect(mockContentReport.find).not.toHaveBeenCalled();
    });
});

describe("adminReportService.listReports — sérialisation", () => {
    test("resolves trip and seat, and serves the exact key set", async () => {
        mockContentReport.find.mockResolvedValueOnce([reportRow({ reporterEmail: "tiers@example.fr" })]);
        mockTrip.find.mockResolvedValue([{ _id: TRIP_ID, encodedId: "v1.AbC", name: "Road trip Albanie" }]);
        mockTripUser.find.mockResolvedValue([{ _id: REPORTER_ID, name: "Alex" }]);

        const { reports } = await listReports();

        expect(reports[0]).toEqual({
            id: REPORT_ID,
            subjectType: "message",
            subjectId: SUBJECT_ID,
            trip: { id: TRIP_ID, encodedId: "v1.AbC", name: "Road trip Albanie" },
            reporter: { id: REPORTER_ID, name: "Alex" },
            reporterEmail: "tiers@example.fr",
            reason: "harassment",
            comment: "Il vise nommément quelqu'un.",
            subjectText: "T'es vraiment un nul, dégage.",
            status: "pending",
            createdAt: CREATED_AT,
            reviewedAt: null,
            reviewedBy: null,
            reviewNote: null
        });
        // Aucune fuite du document brut.
        expect(Object.keys(reports[0])).not.toContain("_id");
        expect(Object.keys(reports[0])).not.toContain("__v");
        expect(Object.keys(reports[0])).not.toContain("updatedAt");
        // Une requête par collection, jamais une par ligne.
        expect(mockTrip.find).toHaveBeenCalledTimes(1);
        expect(mockTripUser.find).toHaveBeenCalledTimes(1);
        expect(mockAdminUser.find).not.toHaveBeenCalled();
    });

    test("a deleted trip keeps its id with null name/encodedId", async () => {
        mockContentReport.find.mockResolvedValueOnce([reportRow()]);
        mockTrip.find.mockResolvedValue([]);
        mockTripUser.find.mockResolvedValue([{ _id: REPORTER_ID, name: "Alex" }]);

        const { reports } = await listReports();

        expect(reports[0].trip).toEqual({ id: TRIP_ID, encodedId: null, name: null });
    });

    test("a deleted seat stays a seat: { id, name: null } — not null", async () => {
        mockContentReport.find.mockResolvedValueOnce([reportRow()]);
        mockTrip.find.mockResolvedValue([]);
        mockTripUser.find.mockResolvedValue([]);

        const { reports } = await listReports();

        // Un signalement de siège n'est pas un signalement anonyme.
        expect(reports[0].reporter).toEqual({ id: REPORTER_ID, name: null });
    });

    test("a public report has reporter: null and its contact address", async () => {
        mockContentReport.find.mockResolvedValueOnce([reportRow({ reporter: null, reporterEmail: "tiers@example.fr" })]);
        mockTrip.find.mockResolvedValue([]);

        const { reports } = await listReports();

        expect(reports[0].reporter).toBeNull();
        expect(reports[0].reporterEmail).toBe("tiers@example.fr");
        expect(mockTripUser.find).not.toHaveBeenCalled();
    });

    test("an absent reporterEmail is served as null, and reviewedBy as { id, email }", async () => {
        mockContentReport.find.mockResolvedValueOnce([
            reportRow({ status: "reviewed", reviewedBy: ADMIN_ID, reviewedAt: CREATED_AT, reviewNote: "traité" })
        ]);
        mockTrip.find.mockResolvedValue([]);
        mockTripUser.find.mockResolvedValue([]);
        mockAdminUser.find.mockResolvedValue([{ _id: ADMIN_ID, email: "fondateur@allinapp.fr" }]);

        const { reports } = await listReports();

        expect(reports[0].reporterEmail).toBeNull();
        expect(reports[0].reviewedBy).toEqual({ id: ADMIN_ID, email: "fondateur@allinapp.fr" });
        expect(reports[0].reviewNote).toBe("traité");
        // Un seul AdminUser.find pour toute la page.
        expect(mockAdminUser.find).toHaveBeenCalledTimes(1);
    });
});

describe("adminReportService.getReport — détail", () => {
    test("an unknown or malformed id is a 404, never a CastError", async () => {
        await expect(getReport("not-an-id")).rejects.toBeInstanceOf(NotFoundError);
        expect(mockContentReport.findOne).not.toHaveBeenCalled();

        mockContentReport.findOne.mockResolvedValueOnce(null);
        await expect(getReport(REPORT_ID)).rejects.toThrow(`Report ${REPORT_ID} not found`);
    });

    test("counters come from a single aggregation, anonymous ones included", async () => {
        mockContentReport.findOne.mockResolvedValueOnce(reportRow({ reporter: null }));
        mockContentReport.aggregate.mockResolvedValueOnce([{ subjectReportCount: 3, anonymousReportCount: 2 }]);
        mockTrip.find.mockResolvedValue([]);
        mockMessage.findOne.mockResolvedValueOnce({ _id: SUBJECT_ID, text: "…", user: "author1", moderation: undefined });

        const { report } = await getReport(REPORT_ID);

        expect(report.subjectReportCount).toBe(3);
        expect(report.anonymousReportCount).toBe(2);
        expect(mockContentReport.aggregate).toHaveBeenCalledTimes(1);
        const [pipeline] = mockContentReport.aggregate.mock.calls[0];
        expect(pipeline[0].$match.subjectType).toBe("message");
        // `aggregate` ne caste pas : l'id doit être un ObjectId.
        expect(String(pipeline[0].$match.subjectId)).toBe(SUBJECT_ID);
        expect(pipeline[1].$group.anonymousReportCount).toEqual({
            $sum: { $cond: [{ $eq: ["$reporter", null] }, 1, 0] }
        });
    });

    test("an empty aggregation serves zeroes, and the neutral values are always present", async () => {
        mockContentReport.findOne.mockResolvedValueOnce(reportRow());
        mockContentReport.aggregate.mockResolvedValueOnce([]);
        mockTrip.find.mockResolvedValue([]);
        mockTripUser.find.mockResolvedValue([]);
        mockMessage.findOne.mockResolvedValueOnce({ _id: SUBJECT_ID, text: "…", user: "author1" });

        const { report } = await getReport(REPORT_ID);

        expect(report.subjectReportCount).toBe(0);
        expect(report.anonymousReportCount).toBe(0);
        expect(report.decisions).toEqual([]);
        expect(report.subject).toEqual({ exists: true, moderation: null });
    });

    test("a deleted subject is exists: false, with the snapshot and the registry intact", async () => {
        mockContentReport.findOne.mockResolvedValueOnce(reportRow());
        mockMessage.findOne.mockResolvedValueOnce(null);
        mockModerationDecision.find.mockResolvedValueOnce([{
            _id: "decision1",
            subjectType: "message",
            subjectId: SUBJECT_ID,
            trip: TRIP_ID,
            action: "remove",
            reasonCode: "harassment",
            reasonText: "Propos visant nommément un participant.",
            decidedBy: ADMIN_ID,
            reports: [REPORT_ID],
            createdAt: CREATED_AT,
            reversedAt: CREATED_AT,
            reversedBy: ADMIN_ID
        }]);
        mockAdminUser.find.mockResolvedValue([{ _id: ADMIN_ID, email: "fondateur@allinapp.fr" }]);
        mockTrip.find.mockResolvedValue([]);
        mockTripUser.find.mockResolvedValue([]);

        const { report } = await getReport(REPORT_ID);

        expect(report.subject).toEqual({ exists: false, moderation: null });
        expect(report.subjectText).toBe("T'es vraiment un nul, dégage.");
        // Le registre survit au contenu.
        expect(report.decisions).toHaveLength(1);
        expect(report.decisions[0].reversedBy).toEqual({ id: ADMIN_ID, email: "fondateur@allinapp.fr" });
    });

    test("a removed subject exposes { state, at, reasonCode } only", async () => {
        mockContentReport.findOne.mockResolvedValueOnce(reportRow());
        mockMessage.findOne.mockResolvedValueOnce({
            _id: SUBJECT_ID,
            text: "…",
            user: "author1",
            moderation: {
                state: "removed",
                at: CREATED_AT,
                by: ADMIN_ID,
                decisionId: "decision1",
                reasonCode: "harassment"
            }
        });
        mockTrip.find.mockResolvedValue([]);
        mockTripUser.find.mockResolvedValue([]);

        const { report } = await getReport(REPORT_ID);

        expect(report.subject).toEqual({
            exists: true,
            moderation: { state: "removed", at: CREATED_AT, reasonCode: "harassment" }
        });
        // Ni `by`, ni `decisionId` : l'auteur de l'acte est dans `decisions`.
        expect(Object.keys(report.subject.moderation)).toEqual(["state", "at", "reasonCode"]);
    });

    test("the detail decision list is bounded and newest first", async () => {
        mockContentReport.findOne.mockResolvedValueOnce(reportRow());
        mockMessage.findOne.mockResolvedValueOnce(null);
        mockTrip.find.mockResolvedValue([]);

        await getReport(REPORT_ID);

        expect(mockModerationDecision.find).toHaveBeenCalledWith(
            { subjectType: "message", subjectId: SUBJECT_ID },
            expect.any(String),
            { limit: 20, sort: { createdAt: -1, _id: -1 } }
        );
    });
});

describe("adminReportService.reviewReport — triage", () => {
    test("pending -> reviewed stamps operator, date and note", async () => {
        mockContentReport.findOne
            .mockResolvedValueOnce(reportRow())
            .mockResolvedValueOnce(reportRow({ status: "reviewed", reviewedBy: ADMIN_ID, reviewedAt: CREATED_AT }));
        mockContentReport.updateOne.mockResolvedValueOnce({});
        mockTrip.find.mockResolvedValue([]);
        mockTripUser.find.mockResolvedValue([]);
        mockAdminUser.find.mockResolvedValue([{ _id: ADMIN_ID, email: "fondateur@allinapp.fr" }]);

        const { report } = await reviewReport(REPORT_ID, { status: "reviewed", note: "  traité  " }, ADMIN_ID);

        expect(report.status).toBe("reviewed");
        expect(report.reviewedBy).toEqual({ id: ADMIN_ID, email: "fondateur@allinapp.fr" });
        const [filter, update] = mockContentReport.updateOne.mock.calls[0];
        expect(filter).toEqual({ _id: REPORT_ID });
        expect(update).toEqual({
            $set: {
                status: "reviewed",
                reviewedBy: ADMIN_ID,
                reviewedAt: expect.any(Date),
                reviewNote: "traité"
            }
        });
    });

    test("an empty note is stored as null", async () => {
        mockContentReport.findOne.mockResolvedValue(reportRow());
        mockContentReport.updateOne.mockResolvedValue({});
        mockTrip.find.mockResolvedValue([]);
        mockTripUser.find.mockResolvedValue([]);

        await reviewReport(REPORT_ID, { status: "dismissed", note: "   " }, ADMIN_ID);

        expect(mockContentReport.updateOne.mock.calls[0][1].$set.reviewNote).toBeNull();
    });

    test("reviewed -> reviewed is a no-op: no write, object served", async () => {
        mockContentReport.findOne.mockResolvedValueOnce(reportRow({ status: "reviewed", reviewedBy: ADMIN_ID }));
        mockTrip.find.mockResolvedValue([]);
        mockTripUser.find.mockResolvedValue([]);
        mockAdminUser.find.mockResolvedValue([{ _id: ADMIN_ID, email: "fondateur@allinapp.fr" }]);

        const { report } = await reviewReport(REPORT_ID, { status: "reviewed", note: "autre" }, "admin2");

        expect(mockContentReport.updateOne).not.toHaveBeenCalled();
        // L'attribution du premier opérateur est préservée.
        expect(report.reviewedBy).toEqual({ id: ADMIN_ID, email: "fondateur@allinapp.fr" });
    });

    test("reviewed -> dismissed re-stamps the new operator", async () => {
        mockContentReport.findOne
            .mockResolvedValueOnce(reportRow({ status: "reviewed", reviewedBy: ADMIN_ID }))
            .mockResolvedValueOnce(reportRow({ status: "dismissed", reviewedBy: "admin2" }));
        mockContentReport.updateOne.mockResolvedValueOnce({});
        mockTrip.find.mockResolvedValue([]);
        mockTripUser.find.mockResolvedValue([]);
        mockAdminUser.find.mockResolvedValue([{ _id: "admin2", email: "associe@allinapp.fr" }]);

        const { report } = await reviewReport(REPORT_ID, { status: "dismissed" }, "admin2");

        expect(mockContentReport.updateOne.mock.calls[0][1].$set.reviewedBy).toBe("admin2");
        expect(report.reviewedBy).toEqual({ id: "admin2", email: "associe@allinapp.fr" });
    });

    test("back to pending unsets the three triage fields", async () => {
        mockContentReport.findOne
            .mockResolvedValueOnce(reportRow({ status: "dismissed", reviewedBy: ADMIN_ID, reviewNote: "x" }))
            .mockResolvedValueOnce(reportRow());
        mockContentReport.updateOne.mockResolvedValueOnce({});
        mockTrip.find.mockResolvedValue([]);
        mockTripUser.find.mockResolvedValue([]);

        await reviewReport(REPORT_ID, { status: "pending" }, ADMIN_ID);

        expect(mockContentReport.updateOne.mock.calls[0][1]).toEqual({
            $set: { status: "pending" },
            $unset: { reviewedBy: "", reviewedAt: "", reviewNote: "" }
        });
    });

    test("an unknown body key is a 422 naming it, before any read", async () => {
        await expect(reviewReport(REPORT_ID, { statut: "dismissed" }, ADMIN_ID))
            .rejects.toThrow("Unexpected field: statut");
        expect(mockContentReport.findOne).not.toHaveBeenCalled();
    });

    test("an unknown or missing status and a bad note are 422, before any read", async () => {
        await expect(reviewReport(REPORT_ID, { status: "removed" }, ADMIN_ID)).rejects.toThrow("status must be one of");
        await expect(reviewReport(REPORT_ID, {}, ADMIN_ID)).rejects.toThrow("status must be one of");
        await expect(reviewReport(REPORT_ID, { status: "reviewed", note: 42 }, ADMIN_ID)).rejects.toThrow("note must be a string");
        await expect(reviewReport(REPORT_ID, { status: "reviewed", note: "x".repeat(501) }, ADMIN_ID))
            .rejects.toThrow("note must be at most 500 characters");
        expect(mockContentReport.findOne).not.toHaveBeenCalled();
    });

    test("an unknown report is a 404", async () => {
        mockContentReport.findOne.mockResolvedValueOnce(null);

        await expect(reviewReport(REPORT_ID, { status: "reviewed" }, ADMIN_ID))
            .rejects.toBeInstanceOf(NotFoundError);
        expect(mockContentReport.updateOne).not.toHaveBeenCalled();
    });
});
