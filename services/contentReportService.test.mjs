import ContentReport from "../models/contentReportModel.mjs";
import {
    CONTENT_REPORT_REASONS,
    CONTENT_REPORT_SUBJECTS,
    reportContent,
    reportContentAnonymously
} from "./contentReportService.mjs";
import { InvalidError } from "../utils/errors.mjs";

describe("contentReportModel — schema", () => {
    test("schema has a subjectType path constrained to the subject whitelist", () => {
        const subjectTypePath = ContentReport.schema.path("subjectType");
        expect(subjectTypePath).toBeDefined();
        expect(subjectTypePath.options.required).toBe(true);
        expect(subjectTypePath.options.enum).toEqual(CONTENT_REPORT_SUBJECTS);
    });

    test("schema carries a polymorphic subjectId and a denormalised trip", () => {
        expect(ContentReport.schema.path("subjectId").options.required).toBe(true);
        expect(ContentReport.schema.path("trip").options.ref).toBe("Trip");
        expect(ContentReport.schema.path("reporter").options.ref).toBe("TripUser");
    });

    test("reporter is optional (public channel reports carry no identity)", () => {
        expect(ContentReport.schema.path("reporter").options.required).toBeFalsy();
    });

    test("reason is constrained to the reason whitelist", () => {
        expect(ContentReport.schema.path("reason").options.enum).toEqual(CONTENT_REPORT_REASONS);
    });

    test("comment is optional and capped at 500 characters", () => {
        const commentPath = ContentReport.schema.path("comment");
        expect(commentPath.options.required).toBeFalsy();
        expect(commentPath.options.maxlength).toBe(500);
    });

    test("subjectText snapshot is required and capped like a comment", () => {
        expect(ContentReport.schema.path("subjectText").options.required).toBe(true);
        expect(ContentReport.schema.path("subjectText").options.maxlength).toBe(500);
    });

    test("status defaults to pending", () => {
        expect(ContentReport.schema.path("status").options.default).toBe("pending");
    });

    test("one report per (subject, reporter) is enforced by a partial unique index", () => {
        const indexes = ContentReport.schema.indexes();
        const unique = indexes.find(([, options]) => options?.unique);
        expect(unique).toBeDefined();
        expect(unique[0]).toEqual({ subjectType: 1, subjectId: 1, reporter: 1 });
        // Partial, otherwise every anonymous report of an item (reporter: null)
        // would collide on a single row.
        expect(unique[1].partialFilterExpression).toEqual({ reporter: { $type: "objectId" } });
    });

    test("reporterEmail is optional, capped at 254 and normalized by the schema", () => {
        // DSA art. 16: the address is captured (deferred acknowledgement), never
        // required — the seat channel does not send one.
        const path = ContentReport.schema.path("reporterEmail");
        expect(path).toBeDefined();
        expect(path.options.required).toBeFalsy();
        expect(path.options.maxlength).toBe(254);
        expect(path.options.lowercase).toBe(true);
        expect(path.options.trim).toBe(true);
    });

    test("triage fields are declared and point at AdminUser", () => {
        expect(ContentReport.schema.path("reviewedBy").options.ref).toBe("AdminUser");
        expect(ContentReport.schema.path("reviewedBy").options.required).toBeFalsy();
        expect(ContentReport.schema.path("reviewedAt").instance).toBe("Date");
        expect(ContentReport.schema.path("reviewNote").options.maxlength).toBe(500);
    });

    test("the admin queue indexes exist alongside the trip and unique ones", () => {
        const indexes = ContentReport.schema.indexes();
        const definitions = indexes.map(([definition]) => definition);

        // Queue filtered by status, newest first (la vue par défaut du front).
        expect(definitions).toContainEqual({ status: 1, createdAt: -1 });
        // Trip scope is untouched by the admin lot.
        expect(definitions).toContainEqual({ trip: 1, createdAt: -1 });

        const email = indexes.find(([definition]) => definition.reporterEmail === 1);
        expect(email).toBeDefined();
        // Sparse: most reports carry no address and must not bloat the index.
        expect(email[1].sparse).toBe(true);

        // `{ createdAt: -1 }` appartient à L4 (issue #87) : le lot L2 ne doit
        // pas l'introduire.
        expect(definitions).not.toContainEqual({ createdAt: -1 });
    });
});

describe("contentReportService — reporterEmail validation", () => {
    // The address is validated before any DB access, so these run without mocks
    // (a regression would reach a model and fail fast on "not-an-id" instead of
    // hanging on a connection).
    const base = { subjectType: "message", subjectId: "not-an-id", reason: "spam" };

    test("a malformed address is rejected on both channels (422)", async () => {
        await expect(reportContent("trip123", "user1", { ...base, reporterEmail: "not-an-email" }))
            .rejects.toBeInstanceOf(InvalidError);
        await expect(reportContentAnonymously({ ...base, reporterEmail: "not-an-email" }))
            .rejects.toBeInstanceOf(InvalidError);
    });

    test("a non-string address is rejected (422)", async () => {
        for (const reporterEmail of [42, true, { $ne: null }, ["a@b.fr"]]) {
            await expect(reportContent("trip123", "user1", { ...base, reporterEmail }))
                .rejects.toBeInstanceOf(InvalidError);
            await expect(reportContentAnonymously({ ...base, reporterEmail }))
                .rejects.toBeInstanceOf(InvalidError);
        }
    });

    test("an address longer than 254 characters is rejected (422)", async () => {
        const tooLong = `${"a".repeat(250)}@vakeo.fr`;
        await expect(reportContent("trip123", "user1", { ...base, reporterEmail: tooLong }))
            .rejects.toBeInstanceOf(InvalidError);
        await expect(reportContentAnonymously({ ...base, reporterEmail: tooLong }))
            .rejects.toBeInstanceOf(InvalidError);
    });

    test("an address without a dotted domain is rejected (422)", async () => {
        await expect(reportContentAnonymously({ ...base, reporterEmail: "ops@vakeo" }))
            .rejects.toBeInstanceOf(InvalidError);
    });
});

describe("contentReportService — payload validation", () => {
    test("subject whitelist covers every user-generated content type of a trip", () => {
        expect(CONTENT_REPORT_SUBJECTS).toEqual([
            "message", "event", "trip", "tripUser", "tripStop", "poll", "link", "good"
        ]);
    });

    test("reason whitelist holds exactly the four client-facing motives", () => {
        expect(CONTENT_REPORT_REASONS).toEqual(["spam", "harassment", "illicit", "other"]);
    });

    test("an unknown subject type is rejected (422)", async () => {
        await expect(reportContent("trip123", "user1", { subjectType: "wallet", subjectId: "6511111111111111111111a1", reason: "spam" }))
            .rejects.toThrow(InvalidError);
        await expect(reportContentAnonymously({ subjectType: "wallet", subjectId: "6511111111111111111111a1", reason: "spam" }))
            .rejects.toThrow(InvalidError);
    });

    test("a reason outside the whitelist is rejected (422)", async () => {
        await expect(reportContent("trip123", "user1", { subjectType: "message", subjectId: "6511111111111111111111a1", reason: "boring" }))
            .rejects.toThrow(InvalidError);
    });

    test("a missing reason is rejected (422)", async () => {
        await expect(reportContent("trip123", "user1", { subjectType: "message", subjectId: "6511111111111111111111a1" }))
            .rejects.toThrow(InvalidError);
    });

    test("a non-string comment is rejected (422)", async () => {
        await expect(reportContent("trip123", "user1", { subjectType: "message", subjectId: "6511111111111111111111a1", reason: "spam", comment: 42 }))
            .rejects.toThrow(InvalidError);
    });

    test("a comment longer than 500 characters is rejected (422)", async () => {
        await expect(reportContent("trip123", "user1", { subjectType: "message", subjectId: "6511111111111111111111a1", reason: "spam", comment: "x".repeat(501) }))
            .rejects.toThrow(InvalidError);
    });

    test("validation happens before any DB access", async () => {
        // No DB connection in tests: reaching a model would hang or throw a
        // different error, so a clean 422 proves the early return.
        await expect(reportContent("trip123", "user1", { subjectType: "event", subjectId: "6511111111111111111111a1", reason: "boring" }))
            .rejects.toBeInstanceOf(InvalidError);
    });
});

/**
 * Subject resolution, self-report rejection, unique-index fallback and the
 * `reportedByMe` lookup are covered with mocked models in
 * contentReportService.flows.test.mjs; the same paths against a live MongoDB
 * are verified manually — see docs/v3-notes.md.
 */
