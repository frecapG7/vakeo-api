import express from "express";
import auth from "./auth.mjs";
import reports from "./reports.mjs";
import decisions from "./decisions.mjs";
import { requireAdmin, requireAdminCsrf, requireTrustedOrigin } from "../../middlewares/adminAuthMiddleware.mjs";
import { NotFoundError } from "../../utils/errors.mjs";

const app = express();

/**
 * Routeur du back-office (D2 : les endpoints admin vivent dans cette API, un
 * seul déploiement et un seul jeu de tests).
 *
 * Les sous-routeurs déclarent leur préfixe complet (`/auth/...`), comme
 * `routes/v3/index.mjs` le fait pour la plupart des siens : le contrat HTTP
 * `/admin/auth/...` se lit d'un seul coup d'œil, sans remonter la chaîne de
 * montage.
 */

// Contrôle d'origine monté AU NIVEAU DU ROUTEUR, pas route par route : une
// route mutante ajoutée en L2+ ne peut pas l'oublier. Il s'auto-exempte sur
// GET/HEAD/OPTIONS, et reste inopérant en dev local (sans ADMIN_ORIGIN).
app.use(requireTrustedOrigin);

app.use(auth);
// L2 (file de signalements) et L3 (décisions + masquage) : gardes montées ICI,
// au niveau du routeur, pour qu'une route ajoutée dans ces sous-routeurs ne
// puisse pas les oublier. `requireAdminCsrf` s'auto-exempte sur GET/HEAD/OPTIONS.
//
// Les gardes sont portées par les seuls préfixes des deux lots, et non par un
// `app.use(requireAdmin, requireAdminCsrf, reports)` nu : un montage sans chemin
// s'applique à TOUTE requête qui atteint cette ligne, y compris une route admin
// inconnue — qui répondrait alors 401 au lieu du 404 de l'attrape-tout, et
// casserait le contrat de L1 (une faute de frappe dans une URL admin reste
// lisible sans session). Les deux sous-routeurs gardent donc leur préfixe complet.
app.use(["/reports", "/moderation"], requireAdmin, requireAdminCsrf);
app.use(reports);
app.use(decisions);

// Attrape-tout : une route admin inconnue répond 404 `{ message }` par
// `errorMiddleware`, comme le reste de l'API. Sans lui, Express renverrait son
// 404 HTML par défaut — et une faute de frappe dans une URL admin deviendrait
// indiscernable d'une panne côté front.
app.use((req, res, next) => {
    throw new NotFoundError(`Unknown admin route: ${req.method} ${req.originalUrl}`);
});

export default app;
