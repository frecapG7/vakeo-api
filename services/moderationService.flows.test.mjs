import { jest } from "@jest/globals";
import mongoose from "mongoose";
import { InvalidError, NotFoundError } from "../utils/errors.mjs";

/**
 * Décisions de modération (issue #88) — comportement, modèles **mockés** et
 * `mongoose.startSession` espionné (pattern de `tripUserService.test.mjs`).
 *
 * Ce fichier tient les invariants du lot : ordre et atomicité des écritures,
 * refus avant toute écriture, traduction du `E11000` concurrent en 422, et
 * `endSession` dans tous les cas (aucune fuite de session).
 */

const mockContentReport = { find: jest.fn(), findOne: jest.fn(), updateMany: jest.fn(), create: jest.fn() };
const mockModerationDecision = { find: jest.fn(), findOne: jest.fn(), create: jest.fn(), updateOne: jest.fn() };
const mockMessage = { findOne: jest.fn(), updateOne: jest.fn() };
const mockAdminUser = { find: jest.fn(), findOne: jest.fn() };
const mockResolveSubject = jest.fn();

jest.unstable_mockModule("../models/contentReportModel.mjs", () => ({
    default: mockContentReport,
    CONTENT_REPORT_SUBJECTS: ["message", "event", "trip", "tripUser", "tripStop", "poll", "link", "good"],
    CONTENT_REPORT_REASONS: ["spam", "harassment", "illicit", "other"],
    CONTENT_REPORT_STATUSES: ["pending", "reviewed", "dismissed"]
}));
jest.unstable_mockModule("../models/moderationDecisionModel.mjs", () => ({
    default: mockModerationDecision,
    MODERATION_ACTIONS: ["remove", "restore"]
}));
jest.unstable_mockModule("../models/messageModel.mjs", () => ({ default: mockMessage }));
jest.unstable_mockModule("../models/adminUserModel.mjs", () => ({
    default: mockAdminUser,
    ADMIN_USER_STATUSES: ["active", "disabled"]
}));
jest.unstable_mockModule("./contentReportService.mjs", () => ({
    resolveSubject: mockResolveSubject,
    CONTENT_REPORT_SUBJECTS: ["message", "event", "trip", "tripUser", "tripStop", "poll", "link", "good"],
    CONTENT_REPORT_REASONS: ["spam", "harassment", "illicit", "other"]
}));

const { decide, history } = await import("./moderationService.mjs");

const ADMIN_ID = "65c1eeeeeeeeeeeeeeeeee01";
const ADMIN_2_ID = "65c1eeeeeeeeeeeeeeeeee02";
const SUBJECT_ID = "65c1bbbbbbbbbbbbbbbbbb01";
const TRIP_ID = "65c1cccccccccccccccccc01";
const REPORT_ID = "65c1aaaaaaaaaaaaaaaaaa01";
const REPORT_ID_2 = "65c1aaaaaaaaaaaaaaaaaa02";
const REASON_TEXT = "  Propos visant nommément un participant (art. 17).  ";
const CREATED_AT = new Date("2026-01-05T10:00:00.000Z");

/** Session factice : `withTransaction` exécute le callback, comme mongoose. */
const fakeSession = ({ reject } = {}) => {
    const session = {
        withTransaction: jest.fn(async (fn) => {
            if (reject) throw reject;
            return fn();
        }),
        endSession: jest.fn(async () => {})
    };
    jest.spyOn(mongoose, "startSession").mockResolvedValueOnce(session);
    return session;
};

const decisionRow = (overrides = {}) => ({
    _id: "decision1",
    subjectType: "message",
    subjectId: SUBJECT_ID,
    trip: TRIP_ID,
    action: "remove",
    reasonCode: "harassment",
    reasonText: "Propos visant nommément un participant (art. 17).",
    decidedBy: ADMIN_ID,
    reports: [REPORT_ID],
    createdAt: CREATED_AT,
    reversedAt: null,
    reversedBy: null,
    ...overrides
});

const removePayload = (overrides = {}) => ({
    subjectType: "message",
    subjectId: SUBJECT_ID,
    action: "remove",
    reasonCode: "harassment",
    reasonText: REASON_TEXT,
    ...overrides
});

beforeEach(() => {
    // `restoreAllMocks` défait les spies (`mongoose.startSession`), `clearAllMocks`
    // remet les compteurs à zéro : sans les deux, les `mockResolvedValueOnce`
    // d'un test fuient dans le suivant.
    jest.restoreAllMocks();
    jest.clearAllMocks();
    mockAdminUser.find.mockResolvedValue([{ _id: ADMIN_ID, email: "fondateur@allinapp.fr" }]);
    mockResolveSubject.mockResolvedValue({ trip: TRIP_ID, doc: { _id: SUBJECT_ID, trip: TRIP_ID } });
    mockContentReport.find.mockResolvedValue([]);
    mockContentReport.updateMany.mockResolvedValue({});
    mockMessage.updateOne.mockResolvedValue({});
    mockModerationDecision.findOne.mockResolvedValue(null);
    mockModerationDecision.updateOne.mockResolvedValue({ matchedCount: 1 });
    mockModerationDecision.find.mockResolvedValue([]);
    mockModerationDecision.create.mockImplementation(async ([doc]) => [{ _id: "decision1", createdAt: CREATED_AT, reversedAt: null, reversedBy: null, ...doc }]);
});

describe("decide — remove", () => {
    test("creates the decision, masks the message and closes the reports, in one transaction", async () => {
        const session = fakeSession();
        mockContentReport.find.mockResolvedValue([{ _id: REPORT_ID }]);

        const decision = await decide(removePayload(), ADMIN_ID);

        expect(decision).toEqual({
            id: "decision1",
            subjectType: "message",
            subjectId: SUBJECT_ID,
            trip: TRIP_ID,
            action: "remove",
            reasonCode: "harassment",
            reasonText: "Propos visant nommément un participant (art. 17).",
            decidedBy: { id: ADMIN_ID, email: "fondateur@allinapp.fr" },
            reports: [REPORT_ID],
            createdAt: CREATED_AT,
            reversedAt: null,
            reversedBy: null
        });

        // Le trip vient du SUJET résolu, jamais du corps.
        expect(mockResolveSubject).toHaveBeenCalledWith("message", SUBJECT_ID);
        expect(mockModerationDecision.create).toHaveBeenCalledWith([{
            subjectType: "message",
            subjectId: SUBJECT_ID,
            trip: TRIP_ID,
            action: "remove",
            reasonCode: "harassment",
            reasonText: "Propos visant nommément un participant (art. 17).",
            decidedBy: ADMIN_ID,
            reports: [REPORT_ID]
        }], { session });

        // Écriture du masque : les cinq champs, avec la session.
        expect(mockMessage.updateOne).toHaveBeenCalledWith(
            { _id: SUBJECT_ID },
            {
                $set: {
                    moderation: {
                        state: "removed",
                        at: expect.any(Date),
                        by: ADMIN_ID,
                        decisionId: "decision1",
                        reasonCode: "harassment"
                    }
                }
            },
            { session }
        );

        // Clôture : reviewed + qui + quand, sur les seuls ids clos, avec la session.
        expect(mockContentReport.updateMany).toHaveBeenCalledWith(
            { _id: { $in: [REPORT_ID] } },
            { $set: { status: "reviewed", reviewedBy: ADMIN_ID, reviewedAt: expect.any(Date) } },
            { session }
        );

        // Ordre imposé : décision d'abord, puis Message, puis signalements.
        const decisionOrder = mockModerationDecision.create.mock.invocationCallOrder[0];
        const messageOrder = mockMessage.updateOne.mock.invocationCallOrder[0];
        const reportsOrder = mockContentReport.updateMany.mock.invocationCallOrder[0];
        expect(decisionOrder).toBeLessThan(messageOrder);
        expect(messageOrder).toBeLessThan(reportsOrder);

        expect(session.endSession).toHaveBeenCalledTimes(1);
    });

    test("without reportIds, closes every pending report of the subject", async () => {
        fakeSession();
        mockContentReport.find.mockResolvedValue([{ _id: REPORT_ID }, { _id: REPORT_ID_2 }]);

        await decide(removePayload(), ADMIN_ID);

        expect(mockContentReport.find).toHaveBeenCalledWith(
            { subjectType: "message", subjectId: SUBJECT_ID, status: "pending" },
            "_id",
            { session: expect.anything() }
        );
        expect(mockModerationDecision.create.mock.calls[0][0][0].reports).toEqual([REPORT_ID, REPORT_ID_2]);
    });

    test("no pending report and no reportIds: the decision is created with reports: []", async () => {
        fakeSession();

        await decide(removePayload(), ADMIN_ID);

        expect(mockModerationDecision.create.mock.calls[0][0][0].reports).toEqual([]);
        expect(mockContentReport.updateMany).not.toHaveBeenCalled();
    });

    test("explicit reportIds close exactly those, whatever their previous status", async () => {
        fakeSession();
        mockContentReport.find.mockResolvedValue([{ _id: REPORT_ID }]);

        await decide(removePayload({ reportIds: [REPORT_ID, REPORT_ID] }), ADMIN_ID);

        // Doublons écartés (pas rejetés).
        expect(mockContentReport.find).toHaveBeenCalledWith(
            { _id: { $in: [REPORT_ID] }, subjectType: "message", subjectId: SUBJECT_ID },
            "_id",
            { session: expect.anything() }
        );
        expect(mockContentReport.updateMany).toHaveBeenCalledTimes(1);
    });

    test("a reportId from another subject is refused before any write", async () => {
        fakeSession();
        mockContentReport.find.mockResolvedValue([{ _id: REPORT_ID }]);

        await expect(decide(removePayload({ reportIds: [REPORT_ID, REPORT_ID_2] }), ADMIN_ID))
            .rejects.toThrow(`report ${REPORT_ID_2} is not about this message`);
        expect(mockMessage.updateOne).not.toHaveBeenCalled();
    });

    test("an unmaskable subject type is refused with the exact message, without a transaction", async () => {
        const start = jest.spyOn(mongoose, "startSession");

        for (const subjectType of ["event", "trip", "tripUser", "tripStop", "poll", "link", "good"]) {
            await expect(decide(removePayload({ subjectType }), ADMIN_ID)).rejects.toThrow(
                `action remove is not supported for subjectType "${subjectType}" in v1: only "message" can be masked`
            );
        }

        expect(start).not.toHaveBeenCalled();
        expect(mockModerationDecision.create).not.toHaveBeenCalled();
        expect(mockMessage.updateOne).not.toHaveBeenCalled();
    });

    test("removing an already removed subject is a 422, not a no-op", async () => {
        fakeSession();
        mockModerationDecision.findOne.mockResolvedValueOnce(decisionRow({ _id: "decision0" }));

        await expect(decide(removePayload(), ADMIN_ID))
            .rejects.toThrow(`message ${SUBJECT_ID} is already removed (decision decision0): restore it first`);
        expect(mockModerationDecision.create).not.toHaveBeenCalled();
        expect(mockMessage.updateOne).not.toHaveBeenCalled();
    });

    test("a concurrent duplicate (E11000) also ends as the same 422, never a 500", async () => {
        const session = fakeSession();
        // La course est tranchée par l'index unique partiel, pas par la lecture :
        // la pré-lecture ne voit rien, l'insertion perd, et la relecture donne
        // l'identifiant du gagnant pour le message d'erreur.
        mockModerationDecision.findOne
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(decisionRow({ _id: "decision0" }));
        mockModerationDecision.create.mockRejectedValueOnce(Object.assign(new Error("E11000 duplicate key"), { code: 11000 }));

        await expect(decide(removePayload(), ADMIN_ID))
            .rejects.toThrow(`message ${SUBJECT_ID} is already removed (decision decision0): restore it first`);

        // Le 500 est écarté, et rien n'a été écrit sur le contenu.
        expect(mockMessage.updateOne).not.toHaveBeenCalled();
        expect(mockContentReport.updateMany).not.toHaveBeenCalled();
        expect(session.endSession).toHaveBeenCalledTimes(1);
    });

    test("a message deleted between resolution and transaction aborts the decision (404)", async () => {
        const session = fakeSession();
        mockContentReport.find.mockResolvedValue([]);
        // `resolveSubject` a lu le message avant la transaction ; l'auteur le
        // supprime entre-temps : le masque ne matche plus rien.
        mockMessage.updateOne.mockResolvedValueOnce({ matchedCount: 0 });

        await expect(decide(removePayload(), ADMIN_ID)).rejects.toBeInstanceOf(NotFoundError);

        // La décision a été insérée DANS la transaction qui vient d'être annulée :
        // Mongo la défait (le mock de `withTransaction` exécute le callback sans
        // rollback, d'où l'assertion sur ce qui suit l'échec).
        expect(mockContentReport.updateMany).not.toHaveBeenCalled();
        expect(session.endSession).toHaveBeenCalledTimes(1);
    });

    test("an unknown subject is a 404, for both actions, without a transaction", async () => {
        const start = jest.spyOn(mongoose, "startSession");
        mockResolveSubject.mockResolvedValue(null);

        await expect(decide(removePayload(), ADMIN_ID)).rejects.toBeInstanceOf(NotFoundError);
        await expect(decide(removePayload({ action: "restore" }), ADMIN_ID)).rejects.toBeInstanceOf(NotFoundError);

        expect(start).not.toHaveBeenCalled();
    });

    test("a malformed subject id is a 404 without resolving anything", async () => {
        await expect(decide(removePayload({ subjectId: "not-an-id" }), ADMIN_ID))
            .rejects.toThrow("message not-an-id not found");
        expect(mockResolveSubject).not.toHaveBeenCalled();
    });
});

describe("decide — restore", () => {
    test("unset the moderation path and reverses the active removal", async () => {
        const session = fakeSession();
        mockModerationDecision.findOne.mockResolvedValueOnce(decisionRow({ _id: "decision0" }));
        mockModerationDecision.create.mockResolvedValueOnce([decisionRow({ _id: "decision2", action: "restore", reports: [], reasonCode: "other" })]);

        const decision = await decide(removePayload({ action: "restore", reasonCode: "other" }), ADMIN_ID);

        expect(decision.action).toBe("restore");
        expect(decision.reports).toEqual([]);
        // `$unset` du chemin ENTIER : la forme est indiscernable d'un message
        // jamais retiré.
        expect(mockMessage.updateOne).toHaveBeenCalledWith({ _id: SUBJECT_ID }, { $unset: { moderation: "" } }, { session });
        expect(mockModerationDecision.updateOne).toHaveBeenCalledWith(
            { _id: "decision0", reversedAt: null },
            { $set: { reversedAt: expect.any(Date), reversedBy: ADMIN_ID } },
            { session }
        );
        // La décision de restauration porte son propre motif, et ne clôt rien.
        expect(mockModerationDecision.create.mock.calls[0][0][0]).toMatchObject({
            action: "restore",
            reasonCode: "other",
            reports: []
        });
        // Une révocation ne rouvre pas les signalements clos.
        expect(mockContentReport.updateMany).not.toHaveBeenCalled();
    });

    test("without an active removal: 422, nothing written", async () => {
        const session = fakeSession();
        mockModerationDecision.findOne.mockResolvedValueOnce(null);

        await expect(decide(removePayload({ action: "restore" }), ADMIN_ID))
            .rejects.toThrow(`nothing to restore for message ${SUBJECT_ID}`);
        expect(mockModerationDecision.create).not.toHaveBeenCalled();
        expect(mockMessage.updateOne).not.toHaveBeenCalled();
        expect(session.endSession).toHaveBeenCalled();
    });

    test("a lost compare-and-set race ends as the same 422", async () => {
        fakeSession();
        mockModerationDecision.findOne.mockResolvedValueOnce(decisionRow({ _id: "decision0" }));
        mockModerationDecision.updateOne.mockResolvedValueOnce({ matchedCount: 0 });

        await expect(decide(removePayload({ action: "restore" }), ADMIN_ID))
            .rejects.toThrow(`nothing to restore for message ${SUBJECT_ID}`);
    });

    test("a restore on a non-message type is a 422, not a 404: the subject exists", async () => {
        const start = jest.spyOn(mongoose, "startSession");

        for (const subjectType of ["event", "trip", "tripUser", "tripStop", "poll", "link", "good"]) {
            await expect(decide(removePayload({ action: "restore", subjectType }), ADMIN_ID))
                .rejects.toThrow(
                    `nothing to restore for ${subjectType} ${SUBJECT_ID}: no removal can be taken on this type in v1`
                );
        }

        // Aucun `remove` n'a jamais pu être pris sur ces types : le dire en 422
        // plutôt que de laisser `resolveSubject` répondre `null` et d'affirmer
        // « introuvable » pour un sujet qui existe.
        expect(mockResolveSubject).not.toHaveBeenCalled();
        expect(start).not.toHaveBeenCalled();
        expect(mockModerationDecision.create).not.toHaveBeenCalled();
    });

    test("a restore on a message deleted by its author stays a 404", async () => {
        // Le 404 garde son sens propre : ici le sujet n'existe vraiment plus.
        mockResolveSubject.mockResolvedValue(null);

        await expect(decide(removePayload({ action: "restore" }), ADMIN_ID))
            .rejects.toBeInstanceOf(NotFoundError);
    });

    test("a non-empty reportIds is refused for a restore", async () => {
        const start = jest.spyOn(mongoose, "startSession");

        await expect(decide(removePayload({ action: "restore", reportIds: [REPORT_ID] }), ADMIN_ID))
            .rejects.toThrow("reportIds must be empty for a restore");
        expect(start).not.toHaveBeenCalled();
    });

    test("an empty reportIds is accepted for a restore", async () => {
        fakeSession();
        mockModerationDecision.findOne.mockResolvedValueOnce(decisionRow({ _id: "decision0" }));

        await expect(decide(removePayload({ action: "restore", reportIds: [] }), ADMIN_ID)).resolves.toBeDefined();
    });
});

describe("decide — validation du corps", () => {
    test("an unknown key is a 422 naming it, before any read", async () => {
        // L'acteur vient EXCLUSIVEMENT de la session : `decidedBy`/`reversedBy`
        // sont dans la data-driven, une injection dans le corps doit être refusée
        // avant toute lecture.
        for (const key of ["reportId", "decidedBy", "reversedBy"]) {
            await expect(decide({ ...removePayload(), [key]: ADMIN_2_ID }, ADMIN_ID))
                .rejects.toThrow(`Unexpected field: ${key}`);
        }
        expect(mockResolveSubject).not.toHaveBeenCalled();
    });

    test("enum and justification bounds are 422", async () => {
        const cases = [
            removePayload({ subjectType: "wallet" }),
            removePayload({ action: "delete" }),
            removePayload({ reasonCode: "boring" }),
            removePayload({ reasonText: "123456789" }),
            removePayload({ reasonText: "x".repeat(1001) }),
            removePayload({ reasonText: null }),
            removePayload({ reasonText: 42 })
        ];

        for (const payload of cases)
            await expect(decide(payload, ADMIN_ID)).rejects.toBeInstanceOf(InvalidError);

        expect(mockResolveSubject).not.toHaveBeenCalled();
        expect(mockModerationDecision.create).not.toHaveBeenCalled();
    });

    test("reportIds shapes are refused: malformed id, more than 50, non-array", async () => {
        await expect(decide(removePayload({ reportIds: ["nope"] }), ADMIN_ID)).rejects.toBeInstanceOf(InvalidError);
        await expect(decide(removePayload({ reportIds: "nope" }), ADMIN_ID)).rejects.toBeInstanceOf(InvalidError);
        await expect(decide(removePayload({
            reportIds: Array.from({ length: 51 }, (_, index) => `65c1aaaaaaaaaaaaaaaaa${String(index).padStart(3, "0")}`)
        }), ADMIN_ID)).rejects.toThrow("reportIds must contain at most 50 ids");
        expect(mockModerationDecision.create).not.toHaveBeenCalled();
    });

    test("a body that is not an object is a 422", async () => {
        await expect(decide(null, ADMIN_ID)).rejects.toBeInstanceOf(InvalidError);
        await expect(decide([], ADMIN_ID)).rejects.toBeInstanceOf(InvalidError);
    });
});

describe("decide — sessions", () => {
    test("endSession is called even when the transaction rejects", async () => {
        const session = fakeSession({ reject: new Error("transaction aborted") });

        await expect(decide(removePayload(), ADMIN_ID)).rejects.toThrow("transaction aborted");

        expect(session.endSession).toHaveBeenCalledTimes(1);
    });
});

describe("history", () => {
    test("a whole page is serialized and nextCursor is null", async () => {
        mockModerationDecision.find.mockResolvedValueOnce([decisionRow()]);

        const { decisions, nextCursor } = await history({});

        expect(nextCursor).toBeNull();
        expect(decisions[0].decidedBy).toEqual({ id: ADMIN_ID, email: "fondateur@allinapp.fr" });
        expect(decisions[0].reversedBy).toBeNull();
        expect(mockModerationDecision.find).toHaveBeenCalledWith({}, expect.any(String), {
            limit: 25,
            sort: { createdAt: -1, _id: -1 }
        });
    });

    test("decidedBy and reversedBy are resolved in a single AdminUser.find", async () => {
        mockModerationDecision.find.mockResolvedValueOnce([
            decisionRow({ _id: "d2", action: "restore", reports: [] }),
            decisionRow({ _id: "d1", reversedAt: CREATED_AT, reversedBy: ADMIN_2_ID })
        ]);
        mockAdminUser.find.mockResolvedValueOnce([
            { _id: ADMIN_ID, email: "fondateur@allinapp.fr" },
            { _id: ADMIN_2_ID, email: "associe@allinapp.fr" }
        ]);

        const { decisions } = await history({});

        expect(mockAdminUser.find).toHaveBeenCalledTimes(1);
        expect(decisions[1].reversedBy).toEqual({ id: ADMIN_2_ID, email: "associe@allinapp.fr" });
    });

    test("filters combine, and a lone subjectId is accepted", async () => {
        mockModerationDecision.find.mockResolvedValue([]);

        await history({ subjectType: "message", subjectId: SUBJECT_ID });
        expect(mockModerationDecision.find.mock.calls.at(-1)[0]).toEqual({
            $and: [{ subjectType: "message" }, { subjectId: SUBJECT_ID }]
        });

        await history({ subjectId: SUBJECT_ID });
        expect(mockModerationDecision.find.mock.calls.at(-1)[0]).toEqual({ subjectId: SUBJECT_ID });
    });

    test("no default time window: the journal is served whole", async () => {
        mockModerationDecision.find.mockResolvedValue([]);

        await history({});
        expect(mockModerationDecision.find.mock.calls.at(-1)[0]).toEqual({});
    });

    test("unknown filters and a malformed cursor are 422", async () => {
        mockModerationDecision.find.mockResolvedValue([]);

        await expect(history({ subjectType: "wallet" })).rejects.toBeInstanceOf(InvalidError);
        await expect(history({ subjectId: "not-an-id" })).rejects.toBeInstanceOf(InvalidError);
        await expect(history({ cursor: "bm90LWEtY3Vyc29y" })).rejects.toBeInstanceOf(InvalidError);
        expect(mockModerationDecision.find).not.toHaveBeenCalled();
    });

    test("limit is capped at 100 and defaults to 25", async () => {
        mockModerationDecision.find.mockResolvedValue([]);

        await history({ limit: "500" });
        expect(mockModerationDecision.find.mock.calls.at(-1)[2].limit).toBe(100);

        await history({});
        expect(mockModerationDecision.find.mock.calls.at(-1)[2].limit).toBe(25);
    });
});
