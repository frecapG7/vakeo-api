import express from "express";
import { listReports, getReport, reviewReport } from "../../services/adminReportService.mjs";

const app = express();

/**
 * File de signalements du back-office (issue #87, spec admin §6.1).
 *
 * Route = délégation + statut HTTP : les filtres, le curseur, les 422 et les 404
 * vivent dans `adminReportService`. Les gardes sont montées **au niveau du
 * routeur** (`routes/admin/index.mjs` : `requireAdmin`, `requireAdminCsrf`,
 * plus `requireTrustedOrigin` déjà en place depuis L1) — une route ajoutée ici
 * ne peut donc pas les oublier.
 *
 * Aucune autre route n'est exposée : pas de `POST`, pas de `DELETE`. Un
 * signalement ne se crée pas depuis le back-office et ne s'efface pas (D7).
 */

/**
 * GET /admin/reports — file filtrable, triée `createdAt: -1`.
 * @query {string} [status] - liste séparée par des virgules, aucun filtre par défaut
 * @query {string} [subjectType] - liste séparée par des virgules
 * @query {string} [reason] - liste séparée par des virgules
 * @query {string} [subjectId] - tous les signalements d'un même sujet
 * @query {string} [from] - ISO 8601, défaut maintenant − 30 jours
 * @query {string} [to] - ISO 8601, défaut maintenant
 * @query {string} [cursor] - curseur opaque de la page précédente
 * @query {number} [limit] - 25 par défaut, 100 maximum
 * @returns {object} 200 { reports, nextCursor }. 401 sans session, 422 sur un
 *   filtre hors whitelist, une date illisible ou un curseur malformé.
 */
app.get("/reports", async (req, res) => {
    const { status, subjectType, reason, subjectId, from, to, cursor, limit } = req.query;
    const { reports, nextCursor } = await listReports({
        status,
        subjectType,
        reason,
        subjectId,
        from,
        to,
        cursor,
        limit
    });
    return res.status(200).json({ reports, nextCursor });
});

/**
 * GET /admin/reports/:reportId — détail d'un signalement.
 * @returns {object} 200 { report }, l'objet de la file plus `subjectReportCount`,
 *   `anonymousReportCount`, `decisions` et `subject` (existence et modération
 *   courante du contenu signalé). 404 identique pour un id inconnu et malformé.
 */
app.get("/reports/:reportId", async (req, res) => {
    const { report } = await getReport(req.params.reportId);
    return res.status(200).json({ report });
});

/**
 * PATCH /admin/reports/:reportId — triage (aucune conséquence sur le contenu).
 * @body {string} status - `pending` | `reviewed` | `dismissed` (requis)
 * @body {string} [note] - note interne, ≤ 500 chars
 * @returns {object} 200 { report } — l'objet du détail, contexte recalculé.
 *   403 sans en-tête CSRF, 422 corps invalide (clé inconnue comprise), 404
 *   signalement inconnu.
 */
app.patch("/reports/:reportId", async (req, res) => {
    const { report } = await reviewReport(req.params.reportId, req.body ?? {}, req.admin.id);
    return res.status(200).json({ report });
});

export default app;
