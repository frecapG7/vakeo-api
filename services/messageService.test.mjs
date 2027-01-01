import Message from "../models/messageModel.mjs";
import { ALLOWED_REACTIONS, addReaction, removeReaction } from "./messageService.mjs";
import { InvalidError } from "../utils/errors.mjs";

describe("messageModel — reactions schema", () => {
    test("schema has a reactions array of subdocs", () => {
        const reactions = Message.schema.path("reactions");
        expect(reactions).toBeDefined();
        expect(reactions.instance).toBe("Array");
    });

    test("reaction subdoc has required emoji and users array", () => {
        expect(Message.schema.path("reactions.emoji")).toBeDefined();
        expect(Message.schema.path("reactions.emoji").instance).toBe("String");
        expect(Message.schema.path("reactions.emoji").options.required).toBe(true);
        expect(Message.schema.path("reactions.users")).toBeDefined();
        expect(Message.schema.path("reactions.users").instance).toBe("Array");
    });
});

describe("messageService — reactions whitelist", () => {
    test("whitelist holds exactly the five standard emojis", () => {
        expect(ALLOWED_REACTIONS).toEqual([
            "\u{1F44D}", // thumbs up
            "\u{1F44E}", // thumbs down
            "\u{2764}\u{FE0F}", // red heart
            "\u{1F602}", // face with tears of joy
            "\u{1F622}" // crying face
        ]);
    });

    test("addReaction rejects emojis outside the whitelist (422)", async () => {
        await expect(addReaction("trip123", "msg1", "user1", "\u{1F419}"))
            .rejects.toThrow(InvalidError);
    });

    test("removeReaction rejects emojis outside the whitelist (422)", async () => {
        await expect(removeReaction("trip123", "msg1", "user1", "\u{1F419}"))
            .rejects.toThrow(InvalidError);
    });
});

describe("messageModel — moderation schema", () => {
    test("moderation is absent on a new message (absent = visible)", () => {
        // Sous-schéma unique, pas un chemin imbriqué : un chemin littéral
        // existerait en `{}` sur tous les documents neufs.
        expect(Message.schema.path("moderation")).toBeDefined();
        expect(new Message({ text: "hi", trip: "65c1cccccccccccccccccc01", user: "65c1dddddddddddddddddd01" }).moderation)
            .toBeUndefined();
        expect(Message.schema.path("moderation._id")).toBeUndefined();
    });

    test("only the removed state exists, and it records who/when/why", () => {
        expect(Message.schema.path("moderation.state").options.enum).toEqual(["removed"]);
        expect(Message.schema.path("moderation.at").instance).toBe("Date");
        expect(Message.schema.path("moderation.by").options.ref).toBe("AdminUser");
        expect(Message.schema.path("moderation.decisionId").options.ref).toBe("ModerationDecision");
        expect(Message.schema.path("moderation.reasonCode").options.enum)
            .toEqual(["spam", "harassment", "illicit", "other"]);
    });
});

/**
 * DB-backed reaction flows (add/remove against MongoDB, including the
 * concurrent first-reaction race) require a live connection and are
 * verified via manual/integration testing, not unit tests — see docs/v3-notes.md.
 */