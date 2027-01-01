import mongoose from "mongoose";
import Message from "../models/messageModel.mjs";
import Event from "../models/eventModel.mjs";
import { ForbiddenError, InvalidError, NotFoundError } from "../utils/errors.mjs";
import { readCursor } from "../utils/pagination.mjs";
import { getReportedSubjectIds } from "./contentReportService.mjs";

export const createMessage = async (trip, { text = "", user, event = null }) => {
    // Validate event belongs to trip if provided
    if (event) {
        const count = await Event.countDocuments({ _id: event, trip: trip });
        if (count === 0) {
            throw new Error(`Event ${event} not found or does not belong to trip ${trip}`);
        }
    }

    const message = new Message({
        text,
        trip,
        user,
        event,
        readBy: [{ user }]
    });
    return await message.save();
}

// Masquage des messages retirés (spec admin §8). Le texte n'est **jamais**
// supprimé en base — c'est la preuve pour l'autorité compétente et le journal
// `ModerationDecision` : c'est la lecture publique qui masque.
const MESSAGE_PROJECTION = 'text createdAt readBy reactions moderation';

const isRemoved = (message) => message?.moderation?.state === "removed";

/**
 * Copie plate d'un message : les listes servent des documents mongoose tant
 * qu'aucun drapeau n'est ajouté, un objet plat sinon.
 * @param {object} message - document mongoose ou objet plat
 * @returns {object} objet plat
 */
const toPlainMessage = (message) => (typeof message?.toObject === "function" ? message.toObject() : message);

/**
 * Forme publique d'un message retiré (issue #88 § `GET /v3/…/messages`) :
 * `{ _id, createdAt, user, text: "", moderation: { removed: true } }`.
 *
 * - `text: ""` — **jamais `null`**, jamais absent : un client 3.3.0 affiche une
 *   bulle vide, pas une bulle cassée (`null` est un cas de rendu non prévu) ;
 * - `moderation` vaut exactement `{ removed: true }` : ni `by`, ni `decisionId`,
 *   ni `reasonCode`, ni `at` — l'identité de l'opérateur et le motif ne sortent
 *   pas de `/admin` (D-L3-5) ;
 * - `readBy` et `reactions` sont **omis** : l'app 3.3.0 n'y accède que de façon
 *   optionnelle (`reactions?.map`), donc rien ne casse ;
 * - `_id`, `createdAt` et `user` restent servis : le message garde sa place, son
 *   auteur et sa date dans le fil ; `_id`/`createdAt` sont aussi ce dont
 *   `buildNextCursor` a besoin, un masque qui les oublierait casserait la
 *   pagination en silence.
 * @param {object} message - message dont `moderation.state === "removed"`
 * @returns {object} message masqué, sérialisable
 */
const maskRemovedMessage = (message) => {
    const plain = toPlainMessage(message);
    return {
        _id: plain._id,
        createdAt: plain.createdAt,
        user: plain.user,
        text: "",
        moderation: { removed: true }
    };
};

export const search = async (tripId, cursor, limit, eventId = null, viewerId = null) => {
    let query = {
        trip: tripId,
        event: eventId
    };

    if (cursor) {
        const cursorData = readCursor(cursor);
        if (!cursorData?._id || !cursorData?.createdAt)
            throw new InvalidError("Invalid cursor format");
        query.$or = [
            { createdAt: { $lt: cursorData.createdAt } },
            { createdAt: cursorData.createdAt, _id: { $lt: cursorData._id } }
        ]
    }

    if (limit > 100) {
        console.warn("Maximum limit for messages is 100");
        limit = 100;
    }

    const messages = await Message.find(query, MESSAGE_PROJECTION, {
        limit,
        sort: {
            createdAt: -1,
            _id: -1
        }
    }).populate("user", "name avatar");

    if (!viewerId) return messages.map((message) => (isRemoved(message) ? maskRemovedMessage(message) : message));

    // `reportedByMe` drives the anti-doublon state on the client. The reports
    // live in their own collection, so it costs one indexed query per listing.
    const reportedIds = await getReportedSubjectIds(tripId, viewerId, "message", messages.map((message) => message._id));
    return messages.map((message) => {
        const plain = isRemoved(message) ? maskRemovedMessage(message) : toPlainMessage(message);
        return {
            ...plain,
            reportedByMe: reportedIds.has(String(message._id))
        };
    });
}


export const deleteMessage = async (tripId, messageId, userId) => {
    // Un message retiré est une pièce de modération (art. 17) : sa suppression
    // dure effacerait le texte que la spec §4.5 dit conservé pour l'autorité, et
    // laisserait une `ModerationDecision` pointant sur un sujet inexistant. On
    // refuse donc AVANT de supprimer quoi que ce soit ; un message visible reste
    // supprimable normalement par son auteur.
    const message = await Message.findOne({ _id: messageId, trip: tripId, user: userId }, "moderation");
    if (message?.moderation?.state === "removed") {
        throw new ForbiddenError(
            `Message ${messageId} is under moderation and kept as evidence: it cannot be deleted`
        );
    }

    await Message.findOneAndDelete({
        _id: messageId,
        trip: tripId,
        user: userId
    });
    return;
}

export const ALLOWED_REACTIONS = ["\u{1F44D}", "\u{1F44E}", "\u{2764}\u{FE0F}", "\u{1F602}", "\u{1F622}"];
// thumbs up, thumbs down, heart, laughing with tears, crying

const assertAllowedEmoji = (emoji) => {
    if (!ALLOWED_REACTIONS.includes(emoji)) {
        throw new InvalidError(`Emoji must be one of: ${ALLOWED_REACTIONS.join(" ")}`);
    }
};

// Un message retiré est traité exactement comme un message supprimé (contrat
// de la spec admin §8) : `NotFoundError`, et aucun `$addToSet`/`$pull` ne peut
// s'appliquer entre la vérification et l'écriture. Le filtre est donc répété sur
// CHAQUE update, pas seulement sur le `exists`.
const REACTABLE_MESSAGE_FILTER = { "moderation.state": { $ne: "removed" } };

/**
 * Relecture finale des réactions : le filtre porte aussi le masquage, donc un
 * message retiré entre-temps aboutit au même `404` qu'un message supprimé.
 * @param {string} tripId - trip du message
 * @param {string} messageId - message concerné
 * @returns {Promise<object[]>} réactions à jour
 * @throws {NotFoundError} message absent, d'un autre trip, ou retiré (404)
 */
const getReactions = async (tripId, messageId) => {
    const message = await Message.findOne({ _id: messageId, trip: tripId, ...REACTABLE_MESSAGE_FILTER }, "reactions");
    if (!message)
        throw new NotFoundError(`Message ${messageId} not found`);
    return message.reactions ?? [];
};

export const addReaction = async (tripId, messageId, userId, emoji) => {
    assertAllowedEmoji(emoji);
    if (!(await Message.exists({ _id: messageId, trip: tripId, ...REACTABLE_MESSAGE_FILTER })))
        throw new NotFoundError(`Message ${messageId} not found`);

    // Fast path: the emoji is already on the message — add the user atomically.
    const existing = await Message.updateOne(
        { _id: messageId, trip: tripId, "reactions.emoji": emoji, ...REACTABLE_MESSAGE_FILTER },
        { $addToSet: { "reactions.$.users": userId } }
    );
    if (existing.matchedCount === 0) {
        // Emoji not yet on the message — attach a fresh reaction subdoc.
        const created = await Message.updateOne(
            { _id: messageId, trip: tripId, "reactions.emoji": { $ne: emoji }, ...REACTABLE_MESSAGE_FILTER },
            { $push: { reactions: { emoji, users: [userId] } } }
        );
        if (created.matchedCount === 0) {
            // A concurrent request attached the same emoji between the two updates.
            await Message.updateOne(
                { _id: messageId, trip: tripId, "reactions.emoji": emoji, ...REACTABLE_MESSAGE_FILTER },
                { $addToSet: { "reactions.$.users": userId } }
            );
        }
    }

    return getReactions(tripId, messageId);
};

export const removeReaction = async (tripId, messageId, userId, emoji) => {
    assertAllowedEmoji(emoji);
    if (!(await Message.exists({ _id: messageId, trip: tripId, ...REACTABLE_MESSAGE_FILTER })))
        throw new NotFoundError(`Message ${messageId} not found`);

    await Message.updateOne(
        { _id: messageId, trip: tripId, "reactions.emoji": emoji, ...REACTABLE_MESSAGE_FILTER },
        { $pull: { "reactions.$.users": userId } }
    );
    // Drop the reaction entry once its last user is gone.
    await Message.updateOne(
        {
            _id: messageId,
            trip: tripId,
            reactions: { $elemMatch: { emoji: emoji, users: { $size: 0 } } },
            ...REACTABLE_MESSAGE_FILTER
        },
        { $pull: { reactions: { emoji: emoji } } }
    );

    return getReactions(tripId, messageId);
};
export const markAllMessagesAsRead = async (tripId, userId, eventId = null, general = false) => {
    const filter = {
        trip: tripId,
        ...(general ? { event: null } : (eventId !== null ? { event: eventId } : {}))
    };
    await Message.updateMany(
        {
            ...filter,
            readBy: { $not: { $elemMatch: { user: userId } } }
        },
        {
            $push: { readBy: { user: userId } }
        }
    );
};

export const getUnreadConversationCount = async (tripId, userId) => {
    const tripObjectId = mongoose.Types.ObjectId.isValid(tripId)
        ? new mongoose.Types.ObjectId(tripId)
        : tripId;

    const userObjectId = mongoose.Types.ObjectId.isValid(userId)
        ? new mongoose.Types.ObjectId(userId)
        : userId;

    const conversationsWithUnread = await Message.aggregate([
        { $match: { trip: tripObjectId } },
        {
            $group: {
                _id: "$event",
                hasUnread: {
                    $sum: {
                        $cond: [
                            {
                                $eq: [
                                    { $size: {
                                        $filter: {
                                            input: { $ifNull: ["$readBy", []] },
                                            as: "r",
                                            cond: { $eq: ["$$r.user", userObjectId] }
                                        }
                                    }},
                                    0
                                ]
                            },
                            1,
                            0
                        ]
                    }
                }
            }
        },
        { $match: { hasUnread: { $gt: 0 } } },
        { $count: "count" }
    ]);

    return conversationsWithUnread.length > 0 ? conversationsWithUnread[0].count : 0;
}


export const getHubConversations = async (tripId, userId = null) => {
    const tripObjectId = mongoose.Types.ObjectId.isValid(tripId)
        ? new mongoose.Types.ObjectId(tripId)
        : tripId;

    const unreadMatch = userId
        ? { $not: { $elemMatch: { "readBy.user": new mongoose.Types.ObjectId(userId) } } }
        : { $expr: false };

    const unreadCondition = userId
        ? {
            "readBy": {
                $not: {
                    $elemMatch: {
                        user: new mongoose.Types.ObjectId(userId)
                    }
                }
            }
        }
        : {};

    const results = await Message.aggregate([
        { $match: { trip: tripObjectId } },
        { $sort: { createdAt: -1 } },
        {
            $group: {
                _id: "$event",
                lastMessage: { $first: "$$ROOT" },
                lastMessageUserId: { $first: "$user" }
            }
        },
        // Pipelines de projection stricts, JAMAIS `localField`/`foreignField` :
        // une agrégation n'applique pas les `select: false` du schéma, donc un
        // `$lookup` simple ramènerait le document `TripUser` ENTIER — `token`
        // compris, c'est-à-dire le secret d'identité v3 d'un siège (n'importe
        // quel membre pourrait prendre le siège d'un autre). Même raison pour
        // `events` : on ne sert que ce que la réponse expose (`name`).
        {
            $lookup: {
                from: "events",
                let: { eventId: "$_id" },
                pipeline: [
                    { $match: { $expr: { $eq: ["$_id", "$$eventId"] } } },
                    { $project: { _id: 1, name: 1 } }
                ],
                as: "eventData"
            }
        },
        {
            $lookup: {
                from: "tripusers",
                let: { userId: "$lastMessageUserId" },
                pipeline: [
                    { $match: { $expr: { $eq: ["$_id", "$$userId"] } } },
                    { $project: { _id: 1, name: 1, avatar: 1 } }
                ],
                as: "userData"
            }
        },
        {
            $lookup: {
                from: "messages",
                let: { eventId: "$_id" },
                pipeline: [
                    {
                        $match: {
                            $expr: {
                                $and: [
                                    { $eq: ["$trip", tripObjectId] },
                                    { $eq: ["$event", "$$eventId"] },
                                ]
                            },
                            ...unreadCondition
                        }
                    },
                    { $count: "count" }
                ],
                as: "unread"
            }
        },
        { $unwind: { path: "$eventData", preserveNullAndEmptyArrays: true } },
        { $unwind: { path: "$userData", preserveNullAndEmptyArrays: true } },
        { $sort: { "lastMessage.createdAt": -1 } },
        {
            $project: {
                _id: 0,
                conversationId: "$_id",
                title: { $ifNull: ["$eventData.name", "General"] },
                // Aperçu neutre (`null`) pour un dernier message retiré : le
                // texte masqué n'a pas à apparaître dans la liste des
                // conversations, et `null` est la valeur que le front sait déjà
                // rendre pour une conversation sans message.
                lastMessage: {
                    $cond: [
                        { $eq: ["$lastMessage.moderation.state", "removed"] },
                        null,
                        "$lastMessage.text"
                    ]
                },
                lastMessageDate: "$lastMessage.createdAt",
                // Trio EXPLICITE, en plus de la projection du `$lookup` : même si
                // ce dernier régressait un jour, la réponse ne peut pas embarquer
                // un champ ajouté au modèle `TripUser` (`token`, `consent`,
                // `restrictions`…). Défense en profondeur : la fuite était
                // silencieuse, elle doit rester impossible par construction.
                lastMessageUser: {
                    _id: "$userData._id",
                    name: "$userData.name",
                    avatar: "$userData.avatar"
                },
                unreadCount: { $ifNull: [{ $arrayElemAt: ["$unread.count", 0] }, 0] }
            }
        }
    ]);

    if (!userId) {
        return results.map(({ unreadCount, ...rest }) => rest);
    }

    return results;
}