import config from "../config.mjs";
import { getSessionContext, hashToken, toPublicAdmin } from "../services/adminAuthService.mjs";
import { UnauthorizedError, ForbiddenError } from "../utils/errors.mjs";
import {
    ADMIN_SESSION_COOKIE,
    ADMIN_CSRF_COOKIE,
    ADMIN_CSRF_HEADER,
    parseCookies,
    constantTimeEquals
} from "../utils/adminCookies.mjs";

/**
 * Gardes du back-office (issue #86, spec admin §5.3).
 *
 * `/admin` est monté hors de la garde `x-api-key` globale (D6) : cette clé est
 * publique, embarquée dans l'app mobile, elle ne prouve rien sur un opérateur.
 * Toute la sécurité de la surface passe donc par ces middlewares.
 */

// Méthodes mutantes : les seules qu'un site tiers peut exploiter pour écrire.
// GET/HEAD/OPTIONS sont des lectures ; elles ne sont donc soumises ni au
// contrôle d'origine ni au double-submit.
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Origine d'une URL absolue, ou `null` si elle est illisible.
 * @param {string} url - URL complète (`Referer`)
 * @returns {string|null} `scheme://host[:port]`
 */
const originOf = (url) => {
    try {
        return new URL(url).origin;
    } catch {
        return null;
    }
};

/**
 * Vérifie qu'une requête mutante vient de l'origine du back-office.
 *
 * Pourquoi en plus du CSRF : le double-submit ne protège que la session
 * existante. `POST /auth/login` n'a justement pas de session (donc pas de jeton
 * CSRF à comparer), alors qu'un formulaire tiers peut y poster des identifiants
 * et faire poser les cookies d'une session que l'attaquant contrôle — la
 * « login CSRF ». Comparer `Origin` ferme ce trou avec la même mécanique :
 * une seule valeur connue, fournie par le navigateur, non lisible par un site
 * tiers.
 *
 * Comparaison stricte et non à temps constant, volontairement : `ADMIN_ORIGIN`
 * est publique, il n'y a aucun secret à reconstituer par mesure de temps. Le
 * temps constant n'est utilisé que là où la valeur comparée est secrète
 * (le jeton CSRF, `constantTimeEquals`).
 *
 * Sans `ADMIN_ORIGIN`, la garde est inopérante : `config.mjs` refuse justement
 * de démarrer si `ADMIN_COOKIE_DOMAIN` (marqueur de prod) est posé sans elle,
 * pour qu'un fail-open ne puisse pas passer la MEP en silence. Le seul mode où
 * elle est inactive est donc le dev local (proxy Vite, même origine).
 *
 * @throws {ForbiddenError} origine absente, `null` ou différente (403)
 */
export const requireTrustedOrigin = (req, res, next) => {
    if (!MUTATING_METHODS.has(req.method)) return next();

    const allowed = config.adminOrigin;
    if (!allowed) return next();

    const origin = req.get("origin");
    if (origin) {
        if (origin !== allowed) throw new ForbiddenError("Unexpected origin");
        return next();
    }

    // Pas d'`Origin` : les navigateurs en envoient toujours un sur une méthode
    // mutante, donc on ne se rabat sur `Referer` que pour les clients qui
    // l'omettent en le fournissant quand même.
    const referer = req.get("referer");
    if (!referer) throw new ForbiddenError("Missing Origin header");
    if (originOf(referer) !== allowed) throw new ForbiddenError("Unexpected origin");

    next();
};

/**
 * Charge la session admin de la requête.
 *
 * Pose `req.admin` en projection publique (`{ id, email, displayName }`, jamais
 * le document mongoose ni `passwordHash`) et `req.adminSession = { id, tokenHash }` :
 * `id` est l'identifiant de la ligne `AdminSession`, `tokenHash` l'empreinte du
 * token — ce que la révocation et l'exclusion de la session courante ont besoin
 * de connaître. **Le token en clair ne remonte jamais sur `req`** — un log
 * applicatif ou une capture de contexte ne doivent pas pouvoir le recopier.
 *
 * @throws {UnauthorizedError} cookie absent, token inconnu, session expirée ou compte désactivé (401)
 */
export const requireAdmin = async (req, res, next) => {
    const token = parseCookies(req.headers.cookie)[ADMIN_SESSION_COOKIE];

    const context = await getSessionContext(token);
    if (!context) throw new UnauthorizedError("Unauthorized");

    req.admin = toPublicAdmin(context.admin);
    // L'empreinte remplace le token : `logout` supprime la ligne par elle, et le
    // changement de mot de passe épargne la session courante en la comparant.
    req.adminSession = { id: String(context.session._id), tokenHash: hashToken(token) };

    next();
};

/**
 * Exige l'en-tête CSRF sur toute méthode mutante (double-submit).
 *
 * Le cookie CSRF seul ne suffit pas : un cross-site peut faire partir le cookie
 * (`SameSite=Lax` limite déjà, mais un sous-domaine du même site passerait), en
 * revanche un site tiers ne peut pas lire la valeur pour la recopier dans
 * l'en-tête. C'est l'égalité des deux qui prouve une intention same-origin.
 *
 * @throws {ForbiddenError} en-tête ou cookie absent, ou valeurs différentes (403)
 */
export const requireAdminCsrf = (req, res, next) => {
    if (!MUTATING_METHODS.has(req.method)) return next();

    const expected = parseCookies(req.headers.cookie)[ADMIN_CSRF_COOKIE];
    const provided = req.get(ADMIN_CSRF_HEADER);

    if (!expected || !provided || !constantTimeEquals(provided, expected))
        throw new ForbiddenError("Invalid CSRF token");

    next();
};
