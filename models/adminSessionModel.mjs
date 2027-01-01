import mongoose from "mongoose";

/**
 * Session opaque et révocable d'un opérateur du back-office (spec admin §4.2,
 * décision D4).
 *
 * Le token clair n'est jamais stocké : seul son sha256 est en base. Un dump de
 * la collection ne donne donc aucune session utilisable, et une session se
 * révoque en supprimant sa ligne — c'est ce qui rend la désactivation d'un
 * compte immédiate plutôt qu'effective à l'expiration.
 */

const adminSessionSchema = new mongoose.Schema({
    tokenHash: {
        type: String,
        required: true,
        unique: true
    },
    admin: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "AdminUser",
        required: true,
        index: true
    },
    expiresAt: {
        type: Date,
        required: true
    },
    lastSeenAt: {
        type: Date,
        required: true
    },
    // Tronquée (v4 : /24, v6 : /64) dans le service — minimisation RGPD : la
    // ligne de session sert à instruire un incident, pas à tracer une personne.
    ip: {
        type: String
    },
    userAgent: {
        type: String,
        maxLength: 200
    }
}, {
    timestamps: true
});

// Index TTL : Mongo purge les sessions expirées tout seul, sans job applicatif
// et même si l'API ne les relit jamais. Le moniteur TTL passe environ une fois
// par minute, ce n'est donc PAS la barrière de sécurité — le middleware filtre
// sur `expiresAt` à chaque requête. Cet index ne fait que borner la collection.
adminSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.model("AdminSession", adminSessionSchema);
