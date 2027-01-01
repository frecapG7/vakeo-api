import crypto from "crypto";
import config from "../config.mjs";
import AdminUser, { ADMIN_USER_STATUSES } from "../models/adminUserModel.mjs";
import AdminSession from "../models/adminSessionModel.mjs";
import { hashPassword, verifyPassword, validateNewPassword } from "../utils/adminPassword.mjs";
import { InvalidError, NotFoundError, UnauthorizedError } from "../utils/errors.mjs";

/**
 * Authentification du back-office de modération (spec admin §5, lot L1).
 *
 * Modèle : session opaque et révocable (D4). Un login crée une ligne
 * `AdminSession` dont la base ne détient que le sha256 du token ; le token clair
 * vit uniquement dans le cookie du navigateur. Conséquences voulues :
 * - une session se révoque d'un `delete` (désactivation d'un compte, changement
 *   de mot de passe) sans attendre le TTL ;
 * - un dump Mongo ne rend aucune session utilisable ;
 * - aucun état serveur en mémoire : plusieurs instances API peuvent servir la
 *   même session.
 */

/**
 * Message unique des échecs de login (email inconnu, mauvais mot de passe,
 * compte désactivé). Un message qui distinguerait les cas ferait de l'endpoint
 * un oracle d'existence de comptes, sur la seule porte non authentifiée du
 * back-office.
 */
export const INVALID_CREDENTIALS_MESSAGE = "Invalid credentials";

/**
 * Message du mot de passe actuel faux sur `/auth/password`. Distinct du login
 * par construction : la requête est déjà authentifiée, il n'y a aucun oracle
 * d'existence de compte à protéger, et l'opérateur a besoin de savoir laquelle
 * des deux valeurs est en cause.
 */
export const INVALID_CURRENT_PASSWORD_MESSAGE = "Current password is invalid";

// Réécriture de `lastSeenAt` au plus une fois par 5 minutes et par session :
// sans ce plafond, chaque requête de l'UI (polling TanStack Query) produirait une
// écriture Mongo, pour une information dont la précision à la minute n'intéresse
// personne.
const LAST_SEEN_THROTTLE_MS = 5 * 60 * 1000;

const SESSION_TOKEN_BYTES = 32;
const USER_AGENT_MAX_LENGTH = 200;

/**
 * Empreinte du token de session, seule valeur stockée en base.
 * @param {string} token - token opaque (cookie `vakeo_admin_sid`)
 * @returns {string} sha256 hexadécimal
 */
export const hashToken = (token) => crypto.createHash("sha256").update(String(token), "utf8").digest("hex");

const mintSessionToken = () => crypto.randomBytes(SESSION_TOKEN_BYTES).toString("base64url");

const sessionTtlMs = () => config.adminSessionTtlHours * 3600 * 1000;

/**
 * Normalise un email comme le fait le schéma (trim + lowercase), pour que
 * `OPS@Vakeo.fr ` et `ops@vakeo.fr` désignent le même compte.
 * @param {*} email - valeur brute
 * @returns {string} email normalisé, chaîne vide si la valeur n'est pas un texte
 */
const normalizeEmail = (email) => (typeof email === "string" ? email.trim().toLowerCase() : "");

/**
 * Forme minimale d'une adresse email : une partie locale, un domaine, un point.
 * Volontairement permissif (pas de RFC 5322) : le but est de refuser une saisie
 * qui ne peut pas correspondre à un compte — la vérité reste l'index unique de
 * la collection. Un email malformé doit être une 422 plutôt qu'un 401
 * « credentials » : la forme n'est pas un secret de compte, et le 422 évite la
 * lecture en base (le limiteur de route compte la requête dans le quota dans
 * tous les cas).
 * @param {string} email - adresse déjà normalisée
 * @returns {boolean} vrai si la forme est plausible
 */
const isEmail = (email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

/**
 * Développe une IPv6 en ses huit groupes, pour pouvoir en garder un préfixe
 * stable : sans expansion, `2001:db8::1` et `2001:db8:1::` se ressembleraient.
 * @param {string} address - IPv6 éventuellement compressée
 * @returns {string[]} les huit groupes
 */
const expandIpv6 = (address) => {
    const [head, tail] = address.split("::");
    const headGroups = head ? head.split(":") : [];
    const tailGroups = tail ? tail.split(":") : [];
    const missing = Math.max(8 - headGroups.length - tailGroups.length, 0);
    return [...headGroups, ...Array(missing).fill("0"), ...tailGroups];
};

/**
 * Tronque une IP avant stockage (minimisation RGPD, spec §11).
 * @param {*} ip - valeur de `req.ip`
 * @returns {string|undefined} IPv4 en /24, IPv6 en /64
 */
export const truncateIp = (ip) => {
    if (typeof ip !== "string" || ip.length === 0) return undefined;

    // Node présente une connexion IPv4 sur un socket IPv6 sous la forme
    // `::ffff:127.0.0.1` : sans ce dépiégeage, une IPv4 serait tronquée comme
    // une IPv6 et donnerait une valeur inexploitable.
    const plain = ip.startsWith("::ffff:") ? ip.slice(7) : ip;

    // IPv4 seulement si le point est la SEULE notation : une IPv6 à queue IPv4
    // (`2001:db8::127.0.0.1`, NAT64) contient aussi des points et doit rester
    // dans la branche IPv6, sinon on stockerait « 2001:db8::127.0.0.0 ».
    if (plain.includes(".") && !plain.includes(":")) {
        const octets = plain.split(".");
        if (octets.length !== 4 || !octets.every((octet) => /^\d{1,3}$/.test(octet))) return undefined;
        return `${octets[0]}.${octets[1]}.${octets[2]}.0`;
    }

    if (!plain.includes(":")) return undefined;
    // /64 : le préfixe qu'un FAI délègue à un client, et le domaine dans lequel
    // tournent les adresses temporaires d'une même machine (RFC 4941) — assez
    // large pour instruire un incident, assez court pour ne pas désigner un
    // appareil.
    return `${expandIpv6(plain).slice(0, 4).join(":")}::`;
};

/**
 * Projection publique d'un compte admin (réponses HTTP).
 * @param {object} admin - document AdminUser
 * @returns {object} `{ id, email, displayName }`
 */
export const toPublicAdmin = (admin) => ({
    id: String(admin._id ?? admin.id),
    email: admin.email,
    displayName: admin.displayName
});

/**
 * Projection « inventaire » d'un compte admin (sortie du CLI `list`).
 * @param {object} admin - document AdminUser
 * @returns {object} compte + statut + dernière connexion
 */
export const toAdminSummary = (admin) => ({
    ...toPublicAdmin(admin),
    status: admin.status,
    lastLoginAt: admin.lastLoginAt ?? null
});

// Empreinte leurre, calculée une fois et à la demande : elle sert à donner à un
// email inconnu le même coût CPU qu'un mauvais mot de passe. Le message d'erreur
// est déjà uniforme, mais un écart de quelques dizaines de millisecondes
// suffirait à retrouver les emails qui existent.
let decoyHashPromise = null;
const decoyHash = () => {
    decoyHashPromise ??= hashPassword(mintSessionToken()).catch((err) => {
        // Un échec ponctuel de scrypt ne doit pas empoisonner le cache : sans ce
        // reset, la promesse rejetée resterait mémorisée et TOUS les logins
        // d'email inconnu répondraient 500 jusqu'au redémarrage. On propage
        // après le reset : si hashPassword échoue, la vraie vérification
        // échouerait aussi, donc un 500 est l'information honnête.
        decoyHashPromise = null;
        throw err;
    });
    return decoyHashPromise;
};

/**
 * Ouvre une session pour un compte au mot de passe correct.
 * @param {string} email - email saisi
 * @param {string} password - mot de passe saisi
 * @param {{ip?: string, userAgent?: string}} [context] - contexte de la requête, journalisé tronqué
 * @returns {Promise<{admin: object, token: string}>} le compte et le token clair à poser en cookie
 * @throws {InvalidError} payload incomplet (422)
 * @throws {UnauthorizedError} email inconnu, mauvais mot de passe ou compte désactivé (401)
 */
export const login = async (email, password, { ip, userAgent } = {}) => {
    if (typeof email !== "string" || typeof password !== "string" || !email.trim() || !password)
        throw new InvalidError("email and password are required");

    const normalizedEmail = normalizeEmail(email);
    // Forme invalide = 422, et surtout aucune lecture en base ni scrypt : laisser
    // partir "notanemail" en `findOne` en ferait un 401 « credentials » — un
    // oracle de forme — pour une requête qui ne peut pas aboutir. (Le limiteur
    // de route compte la requête dans le quota de 10 dans tous les cas, avant
    // cette validation.)
    if (!isEmail(normalizedEmail))
        throw new InvalidError("email is not a valid address");

    const admin = await AdminUser.findOne({ email: normalizedEmail }).select("+passwordHash");

    if (!admin) {
        // Email inconnu : on paie quand même une vérification scrypt avant de
        // refuser, pour ne pas répondre plus vite qu'à un mauvais mot de passe.
        await verifyPassword(password, await decoyHash());
        throw new UnauthorizedError(INVALID_CREDENTIALS_MESSAGE);
    }

    const passwordMatches = await verifyPassword(password, admin.passwordHash);

    // Le statut est testé APRÈS la vérification : un compte désactivé coûte le
    // même temps qu'un mauvais mot de passe, donc son état ne fuit pas non plus.
    if (!passwordMatches || admin.status !== "active")
        throw new UnauthorizedError(INVALID_CREDENTIALS_MESSAGE);

    const token = mintSessionToken();
    const now = new Date();

    await AdminSession.create({
        tokenHash: hashToken(token),
        admin: admin._id,
        expiresAt: new Date(now.getTime() + sessionTtlMs()),
        lastSeenAt: now,
        ip: truncateIp(ip),
        userAgent: typeof userAgent === "string" ? userAgent.slice(0, USER_AGENT_MAX_LENGTH) : undefined
    });

    await AdminUser.updateOne({ _id: admin._id }, { $set: { lastLoginAt: now } });

    return { admin, token };
};

/**
 * Révoque une session à partir de l'empreinte de son token.
 *
 * L'empreinte plutôt que le token : le middleware ne laisse pas le secret
 * remonter sur `req`, et une empreinte est déjà l'index unique de la collection
 * — la suppression est donc aussi directe qu'avec le token.
 *
 * Idempotent et sans erreur si l'empreinte est inconnue : un double clic sur
 * « déconnexion », ou une requête rejouée, ne doit pas produire un 500.
 * @param {string|undefined} tokenHash - sha256 hexadécimal du token de session
 * @returns {Promise<void>}
 */
export const logoutByTokenHash = async (tokenHash) => {
    if (!tokenHash) return;
    await AdminSession.deleteOne({ tokenHash });
};

/**
 * Résout une session active à partir de son token.
 *
 * Rend la session ET l'admin : le middleware a besoin de l'id de la session
 * (`req.adminSession.id`, attendu par l'issue #86) et de l'admin pour la
 * projection publique. Une seule requête, donc un seul aller-retour.
 *
 * @param {string|undefined} token - token clair de la session
 * @returns {Promise<{admin: object, session: object}|null>} la session chargée et son admin, ou `null`
 */
export const getSessionContext = async (token) => {
    if (!token) return null;

    // `expiresAt > now` plutôt que la seule purge TTL : l'index TTL laisse
    // jusqu'à une minute de mou, et c'est au serveur de refuser.
    const session = await AdminSession.findOne({
        tokenHash: hashToken(token),
        expiresAt: { $gt: new Date() }
    }).populate("admin");

    if (!session || !session.admin) return null;

    // Un compte désactivé garde une ligne de session tant que le TTL court :
    // l'accès doit tomber à la désactivation (D4), pas à l'expiration. On ne
    // fait pas confiance à `setStatus` pour avoir tout supprimé.
    if (session.admin.status !== "active") return null;

    const lastSeen = session.lastSeenAt ? new Date(session.lastSeenAt).getTime() : 0;
    if (!lastSeen || Date.now() - lastSeen > LAST_SEEN_THROTTLE_MS) {
        // Compare-and-set sur la valeur lue : deux requêtes concurrentes de la
        // même session n'écrivent qu'une fois, la seconde ne matche plus. Sans la
        // condition, un onglet qui interroge l'UI en boucle réécrirait la ligne à
        // chaque appel au lieu d'une fois par fenêtre.
        await AdminSession.updateOne(
            { _id: session._id, lastSeenAt: session.lastSeenAt },
            { $set: { lastSeenAt: new Date() } }
        );
    }

    return { admin: session.admin, session };
};

/**
 * Change le mot de passe du compte connecté et révoque ses autres sessions.
 * @param {string} adminId - id du compte (session courante)
 * @param {string} currentPassword - mot de passe actuel
 * @param {string} newPassword - nouveau mot de passe (≥ 12 caractères)
 * @param {{keepTokenHash?: string|null}} [options] - session à conserver (celle de l'appelant)
 * @returns {Promise<void>}
 * @throws {InvalidError} nouveau mot de passe invalide, ou identique à l'actuel (422)
 * @throws {NotFoundError} compte inexistant (404)
 * @throws {UnauthorizedError} mot de passe actuel faux (401)
 */
export const changePassword = async (adminId, currentPassword, newPassword, { keepTokenHash = null } = {}) => {
    validateNewPassword(newPassword);

    const admin = await AdminUser.findById(adminId).select("+passwordHash");
    if (!admin) throw new NotFoundError("Admin not found");

    const currentMatches = await verifyPassword(currentPassword, admin.passwordHash);
    if (!currentMatches) throw new UnauthorizedError(INVALID_CURRENT_PASSWORD_MESSAGE);

    // Un « changement » vers le mot de passe déjà en place n'en est pas un : il
    // donnerait l'illusion d'une rotation tout en laissant le secret d'origine
    // valide, et invaliderait les autres sessions pour rien.
    if (await verifyPassword(newPassword, admin.passwordHash))
        throw new InvalidError("New password must be different from the current one");

    admin.passwordHash = await hashPassword(newPassword);
    admin.passwordChangedAt = new Date();
    await admin.save();

    // Toutes les autres sessions meurent avec l'ancien mot de passe : un token
    // volé ne doit pas survivre à la reprise du compte (D4). Celle de l'appelant
    // est épargnée, sinon l'opérateur se déconnecte lui-même de son propre écran.
    const filter = { admin: admin._id };
    if (keepTokenHash) filter.tokenHash = { $ne: keepTokenHash };
    await AdminSession.deleteMany(filter);
};

/**
 * Crée un compte opérateur (CLI uniquement).
 * @param {{email: string, displayName?: string, password: string}} input - compte à créer
 * @returns {Promise<object>} projection publique du compte créé
 * @throws {InvalidError} email absent/malformé, mot de passe trop faible, email déjà pris (422)
 */
export const provisionAdmin = async ({ email, displayName, password } = {}) => {
    const normalizedEmail = normalizeEmail(email);
    if (!isEmail(normalizedEmail))
        throw new InvalidError("A valid email is required");
    validateNewPassword(password);

    if (await AdminUser.exists({ email: normalizedEmail }))
        throw new InvalidError("An admin account already exists with this email");

    try {
        const admin = await AdminUser.create({
            email: normalizedEmail,
            passwordHash: await hashPassword(password),
            displayName: typeof displayName === "string" && displayName.trim() ? displayName.trim() : undefined,
            status: "active",
            passwordChangedAt: new Date()
        });
        return toPublicAdmin(admin);
    } catch (err) {
        // Course entre le `exists` ci-dessus et l'insertion : l'index unique
        // tranche, on traduit le doublon en 422 au lieu d'un 500 illisible.
        if (err?.code === 11000)
            throw new InvalidError("An admin account already exists with this email");
        throw err;
    }
};

/**
 * Bascule le statut d'un compte et révoque ses sessions (CLI uniquement).
 * @param {string} email - email du compte
 * @param {string} status - `active` ou `disabled`
 * @returns {Promise<object>} projection publique du compte
 * @throws {InvalidError} statut inconnu (422)
 * @throws {NotFoundError} compte inexistant (404)
 */
export const setStatus = async (email, status) => {
    if (!ADMIN_USER_STATUSES.includes(status))
        throw new InvalidError(`status must be one of: ${ADMIN_USER_STATUSES.join(", ")}`);

    const admin = await AdminUser.findOneAndUpdate(
        { email: normalizeEmail(email) },
        { $set: { status } },
        { new: true }
    );
    if (!admin) throw new NotFoundError("Admin not found");

    // Toute bascule révoque les sessions, y compris à la réactivation : un token
    // qui a vécu pendant la désactivation ne doit pas revivre.
    await AdminSession.deleteMany({ admin: admin._id });

    return toPublicAdmin(admin);
};

/**
 * Remplace le mot de passe d'un compte hors session (CLI `reset-password`).
 * @param {string} email - email du compte
 * @param {string} password - nouveau mot de passe
 * @returns {Promise<void>}
 * @throws {InvalidError} mot de passe invalide (422)
 * @throws {NotFoundError} compte inexistant (404)
 */
export const resetPassword = async (email, password) => {
    validateNewPassword(password);

    const admin = await AdminUser.findOne({ email: normalizeEmail(email) });
    if (!admin) throw new NotFoundError("Admin not found");

    // Écriture ciblée plutôt que `admin.save()` : le document a été lu sans
    // `passwordHash` (select: false), un save le validerait comme absent.
    await AdminUser.updateOne(
        { _id: admin._id },
        { $set: { passwordHash: await hashPassword(password), passwordChangedAt: new Date() } }
    );

    // Un mot de passe réinitialisé dans l'urgence vaut parce que les sessions
    // ouvertes avec l'ancien sont fermées dans la même opération.
    await AdminSession.deleteMany({ admin: admin._id });
};

/**
 * Liste les comptes opérateurs (CLI `list`).
 * @returns {Promise<object[]>} comptes triés par email, projection inventaire
 */
export const listAdmins = async () => {
    const admins = await AdminUser.find({}).sort({ email: 1 });
    return admins.map(toAdminSummary);
};
