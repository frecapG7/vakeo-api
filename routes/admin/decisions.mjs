import express from "express";
import { decide, history } from "../../services/moderationService.mjs";

const app = express();

/**
 * Décisions de modération du back-office (issue #88, spec admin §6.2).
 *
 * Route = délégation + statut HTTP : les invariants (seul le message est
 * masquable en v1, retrait déjà actif, bornes de `reasonText`, transaction),
 * la clôture des signalements et le `$unset` du restore vivent dans
 * `moderationService`. Les gardes sont montées au niveau du routeur
 * (`routes/admin/index.mjs` : `requireAdmin`, `requireAdminCsrf` — ce dernier
 * s'auto-exempte sur les lectures).
 *
 * Le corps est transmis **entier** au service : c'est lui qui refuse une clé
 * inconnue (422), une faute de frappe sur `reportIds` ferait sinon clore toute
 * la file sans que personne ne s'en aperçoive.
 */

/**
 * POST /admin/moderation/decisions — enregistre une décision et l'applique.
 * @body {string} subjectType - type du sujet (8 valeurs)
 * @body {string} subjectId - id du sujet signalé
 * @body {string} action - `remove` (message uniquement en v1) ou `restore`
 * @body {string} reasonCode - motif (4 valeurs)
 * @body {string} reasonText - justification, 10 à 1000 caractères
 * @body {string[]} [reportIds] - signalements clos ; défaut : tous les `pending`
 *   du sujet (50 maximum, `[]` obligatoire pour un restore)
 * @returns {object} 201 { decision }. 403 sans CSRF, 404 sujet inconnu, 422
 *   payload invalide, type non masquable, retrait déjà actif ou rien à restaurer.
 */
app.post("/moderation/decisions", async (req, res) => {
    const decision = await decide(req.body ?? {}, req.admin.id);
    return res.status(201).json({ decision });
});

/**
 * GET /admin/moderation/decisions — journal des décisions, plus récentes d'abord.
 * @query {string} [subjectType] - filtre par type de sujet
 * @query {string} [subjectId] - filtre par sujet (historique d'un contenu)
 * @query {string} [cursor] - curseur opaque de la page précédente
 * @query {number} [limit] - 25 par défaut, 100 maximum
 * @returns {object} 200 { decisions, nextCursor }. 422 sur un filtre ou un
 *   curseur invalide. Aucune fenêtre temporelle par défaut : c'est un registre
 *   de preuve.
 */
app.get("/moderation/decisions", async (req, res) => {
    const { subjectType, subjectId, cursor, limit } = req.query;
    const { decisions, nextCursor } = await history({ subjectType, subjectId, cursor, limit });
    return res.status(200).json({ decisions, nextCursor });
});

export default app;
