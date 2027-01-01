import dotenv from "dotenv";
// dotenv >= 18 logs the injected env vars by default; keep the previous silent behavior.
dotenv.config({ quiet: true });

const tokenSecret = process.env.TOKEN_SECRET;
if (typeof tokenSecret !== "string" || tokenSecret.length < 32)
    throw new Error("TOKEN_SECRET is missing or too short (min 32 chars) - refusing to start");

// Durée de vie d'une session admin, en heures. Validée au chargement comme
// TOKEN_SECRET : une valeur aberrante (0, négative, "12h") produirait des
// sessions expirées à la naissance ou un TTL silencieusement NaN — mieux vaut
// refuser de démarrer que de découvrir la panne à la première connexion.
// Défaut 8 h : la session est à durée FIXE (pas de refresh glissant), donc le
// TTL est aussi la fenêtre pendant laquelle un cookie volé reste utilisable.
// Plus court coûte une reconnexion, plus long coûte de la surface ; réductible
// en prod via ADMIN_SESSION_TTL_HOURS sans toucher au code.
const adminSessionTtlHoursRaw = process.env.ADMIN_SESSION_TTL_HOURS ?? "8";
const adminSessionTtlHours = Number(adminSessionTtlHoursRaw);
if (!/^\d+$/.test(String(adminSessionTtlHoursRaw).trim()) || !Number.isInteger(adminSessionTtlHours) || adminSessionTtlHours <= 0)
    throw new Error("ADMIN_SESSION_TTL_HOURS must be a positive integer - refusing to start");

// `Secure` du cookie de session : actif par défaut, et seule la valeur "false"
// le désactive. Le défaut inverse (déduire Secure de ENVIRONMENT) échouait
// ouvert : `environment` vaut "development" quand la variable est oubliée, donc
// une prod mal configurée aurait servi le cookie de session en clair. Une valeur
// ni "true" ni "false" est refusée plutôt qu'interprétée — un `ADMIN_COOKIE_SECURE=no`
// passerait sinon pour "true" et casserait le login en http://localhost sans rien dire.
const adminCookieSecureRaw = String(process.env.ADMIN_COOKIE_SECURE ?? "true").trim().toLowerCase();
if (adminCookieSecureRaw !== "true" && adminCookieSecureRaw !== "false")
    throw new Error('ADMIN_COOKIE_SECURE must be "true" or "false" - refusing to start');
const adminCookieSecure = adminCookieSecureRaw === "true";

// Origine CORS du back-office, normalisée au chargement : la garde d'origine
// compare à la chaîne exacte, donc un slash final ou un port explicite (:443)
// posé à la main ferait échouer TOUTES les requêtes mutantes en silence.
// `URL#origin` ramène la valeur à sa forme canonique.
const adminOriginRaw = process.env.ADMIN_ORIGIN;
let adminOrigin = null;
if (adminOriginRaw) {
    if (adminOriginRaw.includes("*"))
        throw new Error("ADMIN_ORIGIN must be a single explicit origin, not a wildcard - refusing to start");

    let parsed;
    try {
        parsed = new URL(adminOriginRaw);
    } catch {
        throw new Error(`ADMIN_ORIGIN is not a valid URL ("${adminOriginRaw}") - refusing to start`);
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:")
        throw new Error(`ADMIN_ORIGIN must be an http(s) origin ("${adminOriginRaw}") - refusing to start`);

    adminOrigin = parsed.origin;
}

// `ADMIN_COOKIE_DOMAIN` n'est renseigné que sur un vrai domaine (jamais en dev
// local) : c'est un marqueur de production. Le voir posé sans `ADMIN_ORIGIN`
// signifie que le contrôle d'origine du back-office resterait inactif, donc que
// le login CSRF redeviendrait possible par simple formulaire cross-site. On
// refuse de démarrer plutôt que de laisser un fail-open silencieux.
if (process.env.ADMIN_COOKIE_DOMAIN && !adminOrigin)
    throw new Error("ADMIN_COOKIE_DOMAIN is set without ADMIN_ORIGIN: the admin origin guard would stay disabled (login CSRF) - set ADMIN_ORIGIN or remove ADMIN_COOKIE_DOMAIN - refusing to start");

// Nombre de proxys de confiance devant l'API. `0` est une valeur UTILE (port
// publié directement : aucun en-tête de proxy n'est cru), donc pas de `|| 1` —
// il transformait silencieusement « 0 » en « 1 » et rendait le contrat
// d'exploitation du limiteur de login impossible à tenir.
const trustProxyHopsRaw = process.env.TRUST_PROXY_HOPS ?? "1";
const trustProxyHops = Number(trustProxyHopsRaw);
if (!/^\d+$/.test(String(trustProxyHopsRaw).trim()))
    throw new Error("TRUST_PROXY_HOPS must be a non-negative integer - refusing to start");


export default {
    port: process.env.PORT || 3000,
    environment: process.env.ENVIRONMENT || 'development',

    api_key: process.env.API_KEY,


    token_secret: tokenSecret,

    // Back-office (cf. docs/v3-notes.md § « Back-office admin »).
    // Absente = pas de CORS admin : en dev le proxy Vite sert le front sur la
    // même origine, donc aucune origine supplémentaire à autoriser.
    adminOrigin,
    // Absent = cookie limité à l'hôte qui le pose (dev sur localhost). En prod :
    // `allinapp.fr`, sinon le cookie posé par api.allinapp.fr ne serait pas
    // envoyé aux appels émis depuis admin.allinapp.fr.
    adminCookieDomain: process.env.ADMIN_COOKIE_DOMAIN || null,
    // Secure par défaut : ne le désactiver qu'en dev explicite (http://localhost).
    adminCookieSecure,
    adminSessionTtlHours,
    // Utilisé deux fois, avec le même sens : `app.set('trust proxy', …)` dans
    // index.mjs et le choix de la clé du limiteur de login.
    trustProxyHops,

    db: {
        user: process.env.MONGODB_USER,
        password: process.env.MONGODB_PASSWORD,
        cluster: process.env.MONGODB_CLUSTER,
        dbName: process.env.MONGODB_DBNAME || "test",
        options: process.env.MONGODB_OPTIONS,
        debug: process.env.MONGODB_DEBUG || false
    }


}