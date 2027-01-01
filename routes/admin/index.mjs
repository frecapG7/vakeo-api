import express from "express";
import auth from "./auth.mjs";
import { requireTrustedOrigin } from "../../middlewares/adminAuthMiddleware.mjs";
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

// Attrape-tout : une route admin inconnue répond 404 `{ message }` par
// `errorMiddleware`, comme le reste de l'API. Sans lui, Express renverrait son
// 404 HTML par défaut — et une faute de frappe dans une URL admin deviendrait
// indiscernable d'une panne côté front.
app.use((req, res, next) => {
    throw new NotFoundError(`Unknown admin route: ${req.method} ${req.originalUrl}`);
});

export default app;
