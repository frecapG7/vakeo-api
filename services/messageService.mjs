import mongoose from "mongoose";
import Message from "../models/messageModel.mjs";
import Event from "../models/eventModel.mjs";
import { InvalidError, NotFoundError } from "../utils/errors.mjs";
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

    const messages = await Message.find(query, 'text createdAt readBy reactions', {
        limit,
        sort: {
            createdAt: -1,
            _id: -1
        }
    }).populate("user", "name avatar");

    if (!viewerId) return messages;

    // `reportedByMe` drives the anti-doublon state on the client. The reports
    // live in their own collection, so it costs one indexed query per listing.
    const reportedIds = await getReportedSubjectIds(tripId, viewerId, "message", messages.map((message) => message._id));
    return messages.map((message) => ({
        ...message.toObject(),
        reportedByMe: reportedIds.has(String(message._id))
    }));
}


export const deleteMessage = async (tripId, messageId, userId) => {
    const message = await Message.findOneAndDelete({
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

const getReactions = async (tripId, messageId) => {
    const message = await Message.findOne({ _id: messageId, trip: tripId }, "reactions");
    return message?.reactions ?? [];
};

export const addReaction = async (tripId, messageId, userId, emoji) => {
    assertAllowedEmoji(emoji);
    if (!(await Message.exists({ _id: messageId, trip: tripId })))
        throw new NotFoundError(`Message ${messageId} not found`);

    // Fast path: the emoji is already on the message — add the user atomically.
    const existing = await Message.updateOne(
        { _id: messageId, trip: tripId, "reactions.emoji": emoji },
        { $addToSet: { "reactions.$.users": userId } }
    );
    if (existing.matchedCount === 0) {
        // Emoji not yet on the message — attach a fresh reaction subdoc.
        const created = await Message.updateOne(
            { _id: messageId, trip: tripId, "reactions.emoji": { $ne: emoji } },
            { $push: { reactions: { emoji, users: [userId] } } }
        );
        if (created.matchedCount === 0) {
            // A concurrent request attached the same emoji between the two updates.
            await Message.updateOne(
                { _id: messageId, trip: tripId, "reactions.emoji": emoji },
                { $addToSet: { "reactions.$.users": userId } }
            );
        }
    }

    return getReactions(tripId, messageId);
};

export const removeReaction = async (tripId, messageId, userId, emoji) => {
    assertAllowedEmoji(emoji);
    if (!(await Message.exists({ _id: messageId, trip: tripId })))
        throw new NotFoundError(`Message ${messageId} not found`);

    await Message.updateOne(
        { _id: messageId, trip: tripId, "reactions.emoji": emoji },
        { $pull: { "reactions.$.users": userId } }
    );
    // Drop the reaction entry once its last user is gone.
    await Message.updateOne(
        {
            _id: messageId,
            trip: tripId,
            reactions: { $elemMatch: { emoji: emoji, users: { $size: 0 } } }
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
        // Pipeline lookups rather than localField/foreignField: `select: false`
        // does not exist in an aggregation, so a plain $lookup hands back the
        // whole joined document. For `tripusers` that document carries `token`,
        // the seat's identity secret (v3 auth). Two independent layers keep it
        // off the wire, either sufficient alone today: this lookup-level
        // projection, and the field-by-field rebuild in the final $project
        // below. Both stay — each is the other's regression net.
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
                lastMessage: "$lastMessage.text",
                lastMessageDate: "$lastMessage.createdAt",
                lastMessageUser: {
                    // Rebuilt field by field, not `"$userData"`: if the lookup
                    // above ever regresses to a plain join, this still cannot
                    // re-emit the raw TripUser document.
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