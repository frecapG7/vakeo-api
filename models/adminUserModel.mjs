import mongoose from "mongoose";

/**
 * Compte d'opérateur du back-office de modération (spec admin §4.1).
 *
 * Pas de route de création : les comptes sont provisionnés en ligne de commande
 * (`scripts/adminCli.mjs`), un back-office interne n'a pas d'inscription.
 *
 * Aucun champ `role` (décision D8) : deux comptes, mêmes droits. Un rôle sans
 * consommateur serait du code mort à maintenir et un faux sentiment de cloison.
 */

export const ADMIN_USER_STATUSES = ["active", "disabled"];

const adminUserSchema = new mongoose.Schema({
    email: {
        type: String,
        required: true,
        // unique : index créé par mongoose. `lowercase` + `trim` normalisent à
        // l'écriture pour que la comparaison au login n'ait pas d'ambiguïté de
        // casse ou d'espace, et le service normalise aussi à la lecture.
        unique: true,
        lowercase: true,
        trim: true
    },
    // select: false — le hash ne doit jamais accompagner une lecture ordinaire
    // (liste des comptes, session populée, sérialisation JSON). Seul le chemin
    // de login le demande explicitement.
    passwordHash: {
        type: String,
        required: true,
        select: false
    },
    displayName: {
        type: String,
        maxLength: 80,
        trim: true
    },
    status: {
        type: String,
        enum: ADMIN_USER_STATUSES,
        default: "active"
    },
    lastLoginAt: {
        type: Date
    },
    // Date du dernier changement de mot de passe : sert à juger de la fraîcheur
    // d'un accès lors d'un incident, sans journal d'audit complet.
    passwordChangedAt: {
        type: Date
    }
}, {
    timestamps: true
});

export default mongoose.model("AdminUser", adminUserSchema);
