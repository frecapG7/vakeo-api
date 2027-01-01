import express from "express";
import { rateLimit, ipKeyGenerator } from "express-rate-limit";
import config from "../../config.mjs";
import { login, logoutByTokenHash, changePassword, toPublicAdmin } from "../../services/adminAuthService.mjs";
import { requireAdmin, requireAdminCsrf } from "../../middlewares/adminAuthMiddleware.mjs";
import { adminCookies, clearedAdminCookies, mintCsrfToken } from "../../utils/adminCookies.mjs";

const app = express();

// Le login est la seule porte non authentifiée du back-office, et le seul endroit
// où un mot de passe peut être deviné : 10 essais / 15 min / IP. Bien plus serré
// que le limiteur global (1000/15min), qui protège du volume, pas du bourrage.
export const adminLoginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    // Handler explicite : par défaut, express-rate-limit renvoie du texte brut
    // (`text/html`) que le front ne peut pas mapper comme le reste des erreurs.
    // Le 429 doit sortir dans le format `{ message }` de `errorMiddleware`,
    // sinon `res.json()` casse et l'écran ne peut pas afficher « trop de
    // tentatives ». Message en anglais, comme toutes les erreurs de l'API.
    handler: (req, res) => res.status(429).json({
        message: "Too many requests, please try again later."
    }),
    // Deux sources selon l'exploitation, dans cet ordre de confiance :
    // - derrière un proxy de confiance (TRUST_PROXY_HOPS > 0), `req.ip` vient du
    //   X-Forwarded-For que Traefik complète avec l'adresse réelle : c'est la
    //   seule granularité par client disponible, et le conteneur n'est alors pas
    //   publié. `ipKeyGenerator` regroupe les IPv6 par préfixe, sinon un client
    //   IPv6 change de seau à chaque adresse temporaire ;
    // - hors proxy (hops = 0 : dev, conteneur exposé), `req.ip` sortirait d'un
    //   en-tête que l'appelant fabrique — une valeur neuve à chaque essai
    //   rendrait la limite décorative. Seul le pair TCP fait alors foi.
    // CONTRAT D'EXPLOITATION : si le port de l'API est publié directement en
    // production, TRUST_PROXY_HOPS doit valoir 0. `config.mjs` valide la valeur
    // (entier ≥ 0) et `index.mjs` s'en sert aussi pour `trust proxy`, donc les
    // deux lectures ne peuvent pas diverger.
    keyGenerator: (req) => {
        if (config.trustProxyHops > 0) return ipKeyGenerator(req.ip);

        // `::ffff:82.64.12.34` et `82.64.12.34` sont le même client : sans
        // normalisation il aurait deux seaux.
        const remote = req.socket.remoteAddress ?? "unknown-remote-address";
        return remote.startsWith("::ffff:") ? remote.slice(7) : remote;
    }
});

/**
 * POST /admin/auth/login — ouvre une session.
 * @body {string} email
 * @body {string} password
 * @returns {object} 200 { admin: { id, email, displayName } } + cookies de session
 *   et CSRF. 401 « Invalid credentials » quelle que soit la cause (email inconnu,
 *   mauvais mot de passe, compte désactivé), 422 payload incomplet, 429 au-delà
 *   de 10 essais en 15 minutes.
 *
 * Le contrôle d'origine (`requireTrustedOrigin`, monté au niveau du routeur)
 * passe avant ce limiteur : il est local — aucune requête DB, aucun scrypt — et
 * une origine étrangère ne doit pas consommer le quota de 10 essais de
 * l'opérateur.
 */
app.post("/auth/login", adminLoginLimiter, async (req, res) => {
    const { email, password } = req.body ?? {};
    const { admin, token } = await login(email, password, {
        ip: req.ip,
        userAgent: req.get("user-agent")
    });

    // Le cookie de session est HttpOnly : aucun script ne le lit, une XSS ne
    // peut donc pas emporter la session. Le jeton CSRF qui l'accompagne est un
    // second secret, indépendant, lisible par le front (double-submit).
    // Posé AVANT le corps : `json()` fige les en-têtes.
    res.setHeader("Set-Cookie", adminCookies(token, mintCsrfToken(), config));
    return res.status(200).json({ admin: toPublicAdmin(admin) });
});

/**
 * POST /admin/auth/logout — révoque la session courante.
 * @returns {void} 204, cookies effacés. 401 sans session, 403 sans en-tête CSRF.
 */
app.post("/auth/logout", requireAdmin, requireAdminCsrf, async (req, res) => {
    // L'empreinte, pas le token : il ne circule pas sur `req`.
    await logoutByTokenHash(req.adminSession.tokenHash);
    res.setHeader("Set-Cookie", clearedAdminCookies(config));
    return res.status(204).end();
});

/**
 * GET /admin/auth/me — identité de la session courante (amorçage de l'UI).
 * @returns {object} 200 { admin }, 401 sans session valide.
 */
app.get("/auth/me", requireAdmin, (req, res) => {
    // `req.admin` est déjà la projection publique posée par le middleware.
    return res.status(200).json({ admin: req.admin });
});

/**
 * POST /admin/auth/password — change le mot de passe du compte connecté.
 * @body {string} currentPassword
 * @body {string} newPassword - 12 caractères minimum
 * @returns {void} 204. Les autres sessions du compte sont révoquées, la courante
 *   est conservée. 401 mot de passe actuel faux, 403 CSRF, 422 nouveau mot de
 *   passe invalide.
 */
app.post("/auth/password", requireAdmin, requireAdminCsrf, async (req, res) => {
    const { currentPassword, newPassword } = req.body ?? {};
    await changePassword(req.admin.id, currentPassword, newPassword, {
        keepTokenHash: req.adminSession.tokenHash
    });
    return res.status(204).end();
});

export default app;
