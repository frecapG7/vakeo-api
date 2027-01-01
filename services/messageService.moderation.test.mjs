import { jest } from "@jest/globals";

/**
 * Masquage en lecture des messages retirés (issue #88 § Masquage en lecture) —
 * `Message` et `contentReportService` mockés.
 *
 * Fichier séparé volontairement : `messageService.test.mjs` importe le modèle
 * **réel** pour ses assertions de schéma, et le registre de modules ESM est figé
 * par fichier — un `unstable_mockModule` y serait inopérant (même raison que le
 * découpage `contentReports.test.mjs` / `sub-resources.test.mjs`).
 */

const mockMessage = {
    find: jest.fn(),
    findOne: jest.fn(),
    findOneAndDelete: jest.fn(),
    exists: jest.fn(),
    updateOne: jest.fn(),
    aggregate: jest.fn(),
    updateMany: jest.fn()
};
const mockEvent = { countDocuments: jest.fn() };
const mockGetReportedSubjectIds = jest.fn();

jest.unstable_mockModule("../models/messageModel.mjs", () => ({ default: mockMessage }));
jest.unstable_mockModule("../models/eventModel.mjs", () => ({ default: mockEvent }));
jest.unstable_mockModule("./contentReportService.mjs", () => ({
    getReportedSubjectIds: mockGetReportedSubjectIds,
    reportContent: jest.fn(),
    reportContentAnonymously: jest.fn(),
    resolveSubject: jest.fn(),
    CONTENT_REPORT_REASONS: ["spam", "harassment", "illicit", "other"],
    CONTENT_REPORT_SUBJECTS: ["message", "event", "trip", "tripUser", "tripStop", "poll", "link", "good"]
}));

const { search, getHubConversations, addReaction, removeReaction, deleteMessage } = await import("./messageService.mjs");
const { ForbiddenError, NotFoundError } = await import("../utils/errors.mjs");

const TRIP_ID = "65c1cccccccccccccccccc01";
const MESSAGE_ID = "65c1bbbbbbbbbbbbbbbbbb01";
const OTHER_ID = "65c1bbbbbbbbbbbbbbbbbb02";
const USER_ID = "65c1dddddddddddddddddd01";
const CREATED_AT = new Date("2026-01-05T10:00:00.000Z");

const removedRow = (overrides = {}) => ({
    _id: MESSAGE_ID,
    text: "T'es vraiment un nul, dégage.",
    createdAt: CREATED_AT,
    user: { _id: USER_ID, name: "Alex", avatar: null },
    readBy: [{ user: USER_ID }],
    reactions: [{ emoji: "\u{1F44D}", users: [USER_ID] }],
    moderation: { state: "removed", at: CREATED_AT, by: "admin1", decisionId: "decision1", reasonCode: "harassment" },
    ...overrides
});

const visibleRow = (overrides = {}) => ({
    _id: OTHER_ID,
    text: "Salut !",
    createdAt: CREATED_AT,
    user: { _id: USER_ID, name: "Alex", avatar: null },
    readBy: [],
    reactions: [],
    ...overrides
});

/** Rend `Message.find(...).populate(...)` résolutoire sur `rows`. */
const givenSearchRows = (rows) => {
    mockMessage.find.mockReturnValueOnce({ populate: async () => rows });
};

beforeEach(() => {
    jest.clearAllMocks();
    mockGetReportedSubjectIds.mockResolvedValue(new Set());
});

describe("search — message retiré", () => {
    test("la projection inclut moderation (sinon le masque ne se déclenche jamais)", async () => {
        givenSearchRows([]);

        await search(TRIP_ID, null, 10, null, null);

        const [query, projection, options] = mockMessage.find.mock.calls[0];
        expect(query).toEqual({ trip: TRIP_ID, event: null });
        expect(projection).toBe("text createdAt readBy reactions moderation");
        expect(options).toEqual({ limit: 10, sort: { createdAt: -1, _id: -1 } });
    });

    test("sans viewerId : text: \"\", moderation: { removed: true }, ni readBy ni reactions", async () => {
        givenSearchRows([removedRow()]);

        const [message] = await search(TRIP_ID, null, 10);

        expect(message).toEqual({
            _id: MESSAGE_ID,
            createdAt: CREATED_AT,
            user: { _id: USER_ID, name: "Alex", avatar: null },
            text: "",
            moderation: { removed: true }
        });
        // `text: ""` et non `null` : un client 3.3.0 affiche une bulle vide.
        expect(message.text).toBe("");
        expect(Object.hasOwn(message, "readBy")).toBe(false);
        expect(Object.hasOwn(message, "reactions")).toBe(false);
        // L'identité de l'opérateur et le motif ne sortent pas de /admin.
        expect(message.moderation).toEqual({ removed: true });
        // Pas de `reportedByMe` pour un appelant anonyme.
        expect(Object.hasOwn(message, "reportedByMe")).toBe(false);
    });

    test("un message visible est servi inchangé", async () => {
        givenSearchRows([visibleRow()]);

        const [message] = await search(TRIP_ID, null, 10);

        expect(message).toEqual(visibleRow());
    });

    test("le masque s'applique aussi quand aucun viewerId n'est fourni (piège du lot)", async () => {
        // L'ancien retour de documents bruts est exactement le chemin qui
        // laisserait fuiter le texte.
        givenSearchRows([removedRow(), visibleRow()]);

        const messages = await search(TRIP_ID, null, 10);

        expect(messages[0].text).toBe("");
        expect(messages[1].text).toBe("Salut !");
    });

    test("avec viewerId : reportedByMe est présent dans les deux cas", async () => {
        givenSearchRows([removedRow(), visibleRow()]);
        mockGetReportedSubjectIds.mockResolvedValue(new Set([MESSAGE_ID]));

        const messages = await search(TRIP_ID, null, 10, null, USER_ID);

        expect(messages[0]).toEqual({
            _id: MESSAGE_ID,
            createdAt: CREATED_AT,
            user: { _id: USER_ID, name: "Alex", avatar: null },
            text: "",
            moderation: { removed: true },
            reportedByMe: true
        });
        expect(messages[1].reportedByMe).toBe(false);
        expect(mockGetReportedSubjectIds).toHaveBeenCalledWith(TRIP_ID, USER_ID, "message", [MESSAGE_ID, OTHER_ID]);
    });
});

describe("getHubConversations — aperçu neutre", () => {
    test("la condition sur le dernier message retiré est dans le pipeline", async () => {
        mockMessage.aggregate.mockResolvedValueOnce([]);

        await getHubConversations(TRIP_ID, null);

        const [pipeline] = mockMessage.aggregate.mock.calls[0];
        const project = pipeline.find((stage) => stage.$project);
        expect(project.$project.lastMessage).toEqual({
            $cond: [
                { $eq: ["$lastMessage.moderation.state", "removed"] },
                null,
                "$lastMessage.text"
            ]
        });
    });

    test("lastMessage: null, mais lastMessageUser et lastMessageDate intacts", async () => {
        // Contrainte de compatibilité : l'app 3.3.0 lit `lastMessageUser.name`
        // SANS garde — un null produirait un crash, pas une dégradation.
        const hubRow = {
            conversationId: "event1",
            title: "Road trip Albanie",
            lastMessage: null,
            lastMessageDate: CREATED_AT,
            lastMessageUser: { _id: USER_ID, name: "Alex", avatar: null },
            unreadCount: 2
        };
        mockMessage.aggregate.mockResolvedValueOnce([hubRow]);

        const [conversation] = await getHubConversations(TRIP_ID, USER_ID);

        expect(conversation.lastMessage).toBeNull();
        expect(conversation.lastMessageUser).toEqual({ _id: USER_ID, name: "Alex", avatar: null });
        expect(conversation.lastMessageDate).toBe(CREATED_AT);
        expect(conversation.unreadCount).toBe(2);
        // Aucun champ `moderation` ajouté à la réponse du hub.
        expect(Object.keys(conversation)).not.toContain("moderation");
    });

    test("un dernier message visible garde son texte", async () => {
        mockMessage.aggregate.mockResolvedValueOnce([{
            conversationId: null,
            title: "General",
            lastMessage: "Salut !",
            lastMessageDate: CREATED_AT,
            lastMessageUser: { _id: USER_ID, name: "Alex" },
            unreadCount: 0
        }]);

        const [conversation] = await getHubConversations(TRIP_ID);

        expect(conversation.lastMessage).toBe("Salut !");
        // Anonyme : le compteur de non-lus n'est pas servi (comportement existant).
        expect(Object.hasOwn(conversation, "unreadCount")).toBe(false);
    });
});

describe("getHubConversations — aucune fuite du document TripUser", () => {
    /** Document `tripusers` tel qu'il existe en base : le token y est. */
    const seatDocument = {
        _id: USER_ID,
        name: "Alex",
        avatar: null,
        token: "seat-token-secret",
        consent: { cgu: { version: "1" } },
        restrictions: ["halal"]
    };

    /** Applique une projection `{ champ: 1 }` comme le ferait Mongo. */
    const applyProjection = (doc, spec) => Object.fromEntries(
        Object.entries(spec).filter(([, keep]) => keep === 1).map(([field]) => [field, doc[field]])
    );

    const lookupOf = (pipeline, collection) => pipeline.find(
        (stage) => stage.$lookup?.from === collection
    ).$lookup;

    test("le $lookup tripusers est un pipeline projeté, jamais localField/foreignField", async () => {
        mockMessage.aggregate.mockResolvedValueOnce([]);

        await getHubConversations(TRIP_ID, USER_ID);

        const [pipeline] = mockMessage.aggregate.mock.calls[0];
        const lookup = lookupOf(pipeline, "tripusers");

        // Une agrégation n'applique pas les `select: false` du schéma : un
        // `$lookup` simple ramènerait `token`, donc le siège d'un autre membre.
        expect(lookup.localField).toBeUndefined();
        expect(lookup.foreignField).toBeUndefined();
        expect(lookup.pipeline).toEqual([
            { $match: { $expr: { $eq: ["$_id", "$$userId"] } } },
            { $project: { _id: 1, name: 1, avatar: 1 } }
        ]);
    });

    test("le $lookup events ne sert que ce que la réponse expose (name)", async () => {
        mockMessage.aggregate.mockResolvedValueOnce([]);

        await getHubConversations(TRIP_ID, USER_ID);

        const [pipeline] = mockMessage.aggregate.mock.calls[0];
        const lookup = lookupOf(pipeline, "events");

        expect(lookup.localField).toBeUndefined();
        expect(lookup.pipeline).toEqual([
            { $match: { $expr: { $eq: ["$_id", "$$eventId"] } } },
            { $project: { _id: 1, name: 1 } }
        ]);
    });

    test("le siège servi ne porte que _id/name/avatar, et aucun token", async () => {
        mockMessage.aggregate.mockResolvedValueOnce([{
            conversationId: "event1",
            title: "Road trip Albanie",
            lastMessage: null,
            lastMessageDate: CREATED_AT,
            lastMessageUser: { _id: USER_ID, name: "Alex", avatar: null },
            unreadCount: 1
        }]);

        await getHubConversations(TRIP_ID, USER_ID);
        const [pipeline] = mockMessage.aggregate.mock.calls[0];

        // La projection déclarée dans le pipeline, appliquée à un document qui
        // PORTE un token, ne peut pas l'émettre.
        const projected = applyProjection(seatDocument, lookupOf(pipeline, "tripusers").pipeline[1].$project);
        expect(Object.keys(projected)).toEqual(["_id", "name", "avatar"]);
        expect(projected).not.toHaveProperty("token");
        expect(projected).not.toHaveProperty("consent");

        // Et le $project de sortie reconstruit explicitement le trio : même si le
        // `$lookup` régressait, la réponse ne pourrait pas embarquer le document.
        const project = pipeline.find((stage) => stage.$project).$project;
        expect(project.lastMessageUser).toEqual({
            _id: "$userData._id",
            name: "$userData.name",
            avatar: "$userData.avatar"
        });
    });

    test("la conversation servie n'expose que les clés du contrat", async () => {
        mockMessage.aggregate.mockResolvedValueOnce([{
            conversationId: "event1",
            title: "Road trip Albanie",
            lastMessage: null,
            lastMessageDate: CREATED_AT,
            lastMessageUser: { _id: USER_ID, name: "Alex", avatar: null },
            unreadCount: 1
        }]);

        const [conversation] = await getHubConversations(TRIP_ID, USER_ID);

        expect(Object.keys(conversation).sort()).toEqual([
            "conversationId",
            "lastMessage",
            "lastMessageDate",
            "lastMessageUser",
            "title",
            "unreadCount"
        ]);
        expect(Object.keys(conversation.lastMessageUser).sort()).toEqual(["_id", "avatar", "name"]);
        expect(JSON.stringify(conversation)).not.toContain("seat-token-secret");
        expect(JSON.stringify(conversation)).not.toContain("token");
    });
});

describe("deleteMessage — la preuve art. 17 ne s'efface pas", () => {
    test("un message retiré n'est pas supprimable par son auteur (403, aucune écriture)", async () => {
        mockMessage.findOne.mockResolvedValue({ _id: MESSAGE_ID, moderation: { state: "removed" } });

        await expect(deleteMessage(TRIP_ID, MESSAGE_ID, USER_ID))
            .rejects.toThrow("is under moderation and kept as evidence");

        // Refus AVANT la suppression : la décision reste adossée à un sujet qui
        // existe, et le texte conservé pour l'autorité n'est pas effacé.
        await expect(deleteMessage(TRIP_ID, MESSAGE_ID, USER_ID)).rejects.toBeInstanceOf(ForbiddenError);
        expect(mockMessage.findOneAndDelete).not.toHaveBeenCalled();
    });

    test("un message visible reste supprimable par son auteur (comportement inchangé)", async () => {
        mockMessage.findOne.mockResolvedValueOnce({ _id: MESSAGE_ID });
        mockMessage.findOneAndDelete.mockResolvedValueOnce({ _id: MESSAGE_ID });

        await expect(deleteMessage(TRIP_ID, MESSAGE_ID, USER_ID)).resolves.toBeUndefined();

        expect(mockMessage.findOneAndDelete).toHaveBeenCalledWith({
            _id: MESSAGE_ID,
            trip: TRIP_ID,
            user: USER_ID
        });
    });

    test("un message inconnu (ou d'un autre auteur) reste un no-op silencieux", async () => {
        mockMessage.findOne.mockResolvedValueOnce(null);
        mockMessage.findOneAndDelete.mockResolvedValueOnce(null);

        await expect(deleteMessage(TRIP_ID, MESSAGE_ID, USER_ID)).resolves.toBeUndefined();
        expect(mockMessage.findOneAndDelete).toHaveBeenCalledTimes(1);
    });
});

describe("réactions sur un message retiré", () => {
    test("addReaction lève NotFoundError, comme sur un message supprimé", async () => {
        mockMessage.exists.mockResolvedValueOnce(false);

        await expect(addReaction(TRIP_ID, MESSAGE_ID, USER_ID, "\u{1F44D}"))
            .rejects.toBeInstanceOf(NotFoundError);
        // Le filtre de masquage est dans le test d'existence…
        expect(mockMessage.exists.mock.calls[0][0]).toEqual({
            _id: MESSAGE_ID,
            trip: TRIP_ID,
            "moderation.state": { $ne: "removed" }
        });
        // … et aucune réaction n'est ajoutée.
        expect(mockMessage.updateOne).not.toHaveBeenCalled();
    });

    test("removeReaction lève NotFoundError aussi", async () => {
        mockMessage.exists.mockResolvedValueOnce(false);

        await expect(removeReaction(TRIP_ID, MESSAGE_ID, USER_ID, "\u{1F44D}"))
            .rejects.toBeInstanceOf(NotFoundError);
        expect(mockMessage.updateOne).not.toHaveBeenCalled();
    });

    test("les écritures de réaction portent le filtre, et la relecture finale aussi", async () => {
        mockMessage.exists.mockResolvedValueOnce(true);
        mockMessage.updateOne.mockResolvedValue({ matchedCount: 1 });
        mockMessage.findOne.mockResolvedValueOnce({ reactions: [] });

        await addReaction(TRIP_ID, OTHER_ID, USER_ID, "\u{1F44D}");

        for (const [filter] of mockMessage.updateOne.mock.calls)
            expect(filter["moderation.state"]).toEqual({ $ne: "removed" });
        // La relecture finale lève NotFoundError quand plus rien ne correspond :
        // elle porte donc le même filtre que le test d'existence.
        expect(mockMessage.findOne.mock.calls[0][0]["moderation.state"]).toEqual({ $ne: "removed" });
    });

    test("la relecture finale d'un message retiré entre-temps est un 404", async () => {
        mockMessage.exists.mockResolvedValueOnce(true);
        mockMessage.updateOne.mockResolvedValue({ matchedCount: 1 });
        mockMessage.findOne.mockResolvedValueOnce(null);

        await expect(addReaction(TRIP_ID, OTHER_ID, USER_ID, "\u{1F44D}"))
            .rejects.toBeInstanceOf(NotFoundError);
    });
});
