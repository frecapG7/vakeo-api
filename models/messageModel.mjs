import mongoose from "mongoose";
import { CONTENT_REPORT_REASONS } from "./contentReportModel.mjs";

/**
 * Modération d'un message (spec admin §4.5, issue #88, décision D3).
 *
 * **L'absence du chemin signifie « visible »** : c'est pour ça qu'il s'agit d'un
 * sous-schéma unique (`_id: false`) et non d'un objet imbriqué littéral — un
 * chemin imbriqué mongoose existe toujours (`{}` sur un document neuf), ce qui
 * imposerait une migration et un test « vide vs absent » à chaque lecture. Ici
 * un `$unset` rend réellement le chemin absent, et aucun document existant n'a
 * besoin d'être touché.
 *
 * Le texte n'est jamais effacé : la preuve doit rester disponible pour
 * l'autorité compétente et pour le journal (`ModerationDecision`). C'est la
 * lecture publique (`messageService`) qui masque.
 */
const moderationSchema = new mongoose.Schema({
    state: {
        type: String,
        enum: ["removed"],
        required: true
    },
    at: {
        type: Date,
        required: true
    },
    by: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "AdminUser",
        required: true
    },
    decisionId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "ModerationDecision",
        required: false
    },
    reasonCode: {
        type: String,
        enum: CONTENT_REPORT_REASONS,
        required: false
    }
}, {
    _id: false
});


const modelSchema = new mongoose.Schema({
    text: {
        type: String,
        maxlength: 500,
        required: true
    },
    trip: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Trip",
        required: true
    },
    user: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "TripUser",
        required: true
    },
    event: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Event",
        required: false
    },
    readBy: [{
        user: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "TripUser",
            required: true
        },
        readAt: {
            type: Date,
            default: Date.now
        }
    }],
    reactions: [{
        emoji: {
            type: String,
            required: true
        },
        users: [{
            type: mongoose.Schema.Types.ObjectId,
            ref: "TripUser"
        }]
    }],
    // Absent = visible. Posé par une décision `remove`, retiré (`$unset`) par la
    // décision `restore` (cf. services/moderationService.mjs).
    moderation: {
        type: moderationSchema,
        required: false
    }
}, {
    timestamps: true
});

// Add indexes for performance
modelSchema.index({ trip: 1, event: 1, createdAt: -1 });


modelSchema.static('markAsRead', async function (messageId, userId) {
    await this.updateOne(
        { _id: messageId, readBy: { $not: { $elemMatch: { user: userId } } } },
        { $push: { readBy: { user: userId } } }
    );
});

const Message = mongoose.model("Message", modelSchema);

export default Message;