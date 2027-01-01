import crypto from "crypto";

/**
 * Transport des cookies de session du back-office (spec admin §5.2 / §5.4).
 *
 * Helpers purs : construction des en-têtes `Set-Cookie`, lecture de l'en-tête
 * `Cookie` entrant, comparaison à temps constant du jeton CSRF. Le parsing de
 * `Cookie` est fait à la main — le seul cookie du projet tient dans deux
 * attributs, et `cookie-parser` serait une dépendance pour une analyse de 10
 * lignes.
 */

/** Cookie de session : le secret lui-même. */
export const ADMIN_SESSION_COOKIE = "vakeo_admin_sid";

/** Cookie CSRF : lisible par le JS du back-office (double-submit), donc sans HttpOnly. */
export const ADMIN_CSRF_COOKIE = "vakeo_admin_csrf";

/** En-tête que le front recopie depuis le cookie CSRF sur chaque mutation. */
export const ADMIN_CSRF_HEADER = "x-admin-csrf";

const CSRF_TOKEN_BYTES = 32;

/**
 * Extrait les paires nom/valeur d'un en-tête `Cookie`.
 * Un segment malformé est ignoré plutôt que de faire échouer la requête : un
 * cookie étranger ne doit pas pouvoir bloquer l'authentification.
 *
 * En cas de doublon de nom, la DERNIÈRE occurrence gagne (`cookies[name]`
 * écrase). C'est le comportement voulu, pas un effet de bord : la RFC 6265 §5.4
 * impose d'envoyer les cookies du chemin le plus long au plus court, donc notre
 * cookie `Path=/` arrive en dernier — un cookie homonyme plus spécifique, lui,
 * arrive avant et ne peut pas usurper la session.
 *
 * @param {string|undefined} header - contenu brut de l'en-tête `Cookie`
 * @returns {Object<string, string>} paires décodées (objet vide si absent)
 */
export const parseCookies = (header) => {
    const cookies = {};
    if (typeof header !== "string") return cookies;

    for (const segment of header.split(";")) {
        const separator = segment.indexOf("=");
        if (separator < 1) continue;

        const name = segment.slice(0, separator).trim();
        const value = segment.slice(separator + 1).trim();
        if (!name) continue;

        try {
            cookies[name] = decodeURIComponent(value);
        } catch {
            // Valeur non percent-encodée : on la garde telle quelle.
            cookies[name] = value;
        }
    }

    return cookies;
};

/**
 * Compare deux jetons sans sortir au premier caractère différent.
 *
 * Un `===` sur une chaîne sort au premier octet qui diffère : le temps de
 * réponse laisse alors reconstituer le jeton octet par octet. `timingSafeEqual`
 * lève sur des longueurs différentes, d'où le test de longueur préalable (les
 * longueurs ne sont pas secrètes).
 *
 * @param {*} a - première chaîne
 * @param {*} b - seconde chaîne
 * @returns {boolean} vrai si les deux chaînes sont identiques
 */
export const constantTimeEquals = (a, b) => {
    if (typeof a !== "string" || typeof b !== "string") return false;

    const left = Buffer.from(a, "utf8");
    const right = Buffer.from(b, "utf8");
    if (left.length !== right.length || left.length === 0) return false;

    return crypto.timingSafeEqual(left, right);
};

/**
 * Mint un jeton CSRF aléatoire (double-submit : il n'est jamais stocké).
 * @returns {string} 32 octets en base64url
 */
export const mintCsrfToken = () => crypto.randomBytes(CSRF_TOKEN_BYTES).toString("base64url");

/**
 * Sérialise un `Set-Cookie`.
 * @param {string} name - nom du cookie
 * @param {string} value - valeur (déjà encodée si besoin)
 * @param {object} options - `{ maxAgeSeconds, httpOnly, secure, domain }`
 * @returns {string} valeur de l'en-tête
 */
const serializeCookie = (name, value, { maxAgeSeconds, httpOnly, secure, domain }) => {
    const parts = [`${name}=${value}`, "Path=/", `Max-Age=${maxAgeSeconds}`];

    // HttpOnly : le JS ne peut pas lire le cookie, donc une XSS ne peut pas
    // exfiltrer la session. Le cookie CSRF y échappe volontairement (voir plus bas).
    if (httpOnly) parts.push("HttpOnly");

    // SameSite=Lax : le front (admin.allinapp.fr) et l'API (api.allinapp.fr)
    // sont sur le même site (eTLD+1 allinapp.fr), le cookie circule donc ; en
    // revanche aucun POST cross-site ne l'emporte.
    parts.push("SameSite=Lax");
    if (secure) parts.push("Secure");
    if (domain) parts.push(`Domain=${domain}`);

    return parts.join("; ");
};

/**
 * Construit les deux `Set-Cookie` d'une session qui vient d'être ouverte.
 * @param {string} sessionToken - token opaque (secret de session)
 * @param {string} csrfToken - jeton CSRF indépendant
 * @param {object} config - config applicative (`adminSessionTtlHours`, `adminCookieDomain`, `adminCookieSecure`)
 * @returns {string[]} `[cookie de session, cookie CSRF]`
 */
export const adminCookies = (sessionToken, csrfToken, config) => {
    const options = {
        maxAgeSeconds: config.adminSessionTtlHours * 3600,
        // Secure par défaut, et seule une valeur `false` explicite (dev sur
        // http://localhost) l'enlève : un cookie de session posé en clair n'est
        // pas rattrapable, alors qu'un cookie Secure sur http casse bruyamment.
        secure: config.adminCookieSecure !== false,
        domain: config.adminCookieDomain
    };

    return [
        serializeCookie(ADMIN_SESSION_COOKIE, sessionToken, { ...options, httpOnly: true }),
        // Sans HttpOnly (et c'est le seul) : le double-submit exige que le front
        // relise cette valeur pour la renvoyer dans x-admin-csrf. Ce n'est pas un
        // secret de session, l'exposer ne donne aucun accès.
        serializeCookie(ADMIN_CSRF_COOKIE, csrfToken, { ...options, httpOnly: false })
    ];
};

/**
 * Construit les deux `Set-Cookie` d'effacement (logout).
 * @param {object} config - config applicative
 * @returns {string[]} `[cookie de session effacé, cookie CSRF effacé]`
 */
export const clearedAdminCookies = (config) => {
    const options = {
        // Max-Age=0 : le navigateur supprime le cookie immédiatement. La purge
        // côté base (suppression de la ligne de session) est ce qui révoque
        // vraiment l'accès ; ceci nettoie le client.
        maxAgeSeconds: 0,
        // Mêmes drapeaux qu'à la pose : un cookie qui ne diffère que par un
        // attribut n'est pas celui qu'on cherche à supprimer.
        secure: config.adminCookieSecure !== false,
        domain: config.adminCookieDomain
    };

    return [
        serializeCookie(ADMIN_SESSION_COOKIE, "", { ...options, httpOnly: true }),
        serializeCookie(ADMIN_CSRF_COOKIE, "", { ...options, httpOnly: false })
    ];
};
