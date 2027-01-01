import crypto from "crypto";
import { InvalidError } from "./errors.mjs";

/**
 * Hachage des mots de passe du back-office (spec admin §5.1, décision D4).
 *
 * scrypt de `node:crypto` : aucune dépendance ajoutée, et l'algorithme est
 * memory-hard, donc nettement plus cher à attaquer sur GPU que bcrypt/PBKDF2.
 * Les paramètres (N=2^15, r=8, p=1) sont écrits DANS l'empreinte stockée : le
 * jour où on les durcit, les mots de passe déjà en base restent vérifiables
 * avec leurs propres paramètres, sans migration de masse.
 *
 * Format stocké : `scrypt$N$r$p$salt_b64$key_b64`. Fonctions pures (aucun accès
 * base, aucun état) : c'est la seule partie de l'authentification admin qui est
 * testable directement.
 */

export const SCRYPT_N = 2 ** 15;
export const SCRYPT_R = 8;
export const SCRYPT_P = 1;
export const SALT_BYTES = 16;
export const KEY_BYTES = 64;

/**
 * Longueur minimale d'un mot de passe admin (spec §5.1) : compte d'opérateur
 * unique, sans 2FA, exposé sur Internet — on ne descend pas en dessous.
 */
export const ADMIN_PASSWORD_MIN_LENGTH = 12;

const HASH_PREFIX = "scrypt";
const HASH_PARTS = 6;

// Node plafonne scrypt à 32 Mio de mémoire par défaut, et N=2^15 avec r=8 en
// demande exactement 128 * N * r = 32 Mio : le budget entier, sans marge. On
// relève explicitement le plafond pour que ces paramètres restent valides si le
// défaut de Node change, et pour que toute dérive des paramètres échoue ici au
// lieu de faire tomber la vérification en silence.
const SCRYPT_MAX_MEM = 64 * 1024 * 1024;

/**
 * Dérive une clé scrypt en version promesse (`crypto.scrypt` est en callback).
 * @param {string} password - mot de passe en clair
 * @param {Buffer} salt - sel binaire
 * @param {{N: number, r: number, p: number, keyLength: number}} params - coût et longueur de clé
 * @returns {Promise<Buffer>} la clé dérivée
 */
const deriveKey = (password, salt, { N, r, p, keyLength }) =>
    new Promise((resolve, reject) => {
        crypto.scrypt(password, salt, keyLength, { N, r, p, maxmem: SCRYPT_MAX_MEM }, (err, key) =>
            err ? reject(err) : resolve(key)
        );
    });

/**
 * Décompose une empreinte stockée. Toute forme inattendue retourne `null` :
 * une empreinte illisible ne doit jamais lever (elle vient de la base, mais un
 * document corrompu ne doit pas transformer un login en 500).
 * @param {*} stored - valeur du champ `passwordHash`
 * @returns {object|null} `{ N, r, p, salt, key }` ou `null`
 */
const parseHash = (stored) => {
    if (typeof stored !== "string") return null;

    const parts = stored.split("$");
    if (parts.length !== HASH_PARTS) return null;

    const [prefix, rawN, rawR, rawP, saltB64, keyB64] = parts;
    if (prefix !== HASH_PREFIX) return null;

    const N = Number(rawN);
    const r = Number(rawR);
    const p = Number(rawP);
    if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return null;
    if (N < 2 || r < 1 || p < 1) return null;

    const salt = Buffer.from(saltB64, "base64");
    const key = Buffer.from(keyB64, "base64");
    // Tailles attendues, pas seulement « non vide » : une empreinte tronquée
    // resterait sinon vérifiable — scrypt produit sa clé par blocs de 32 octets,
    // donc les 32 premiers octets d'une clé de 64 valident le mot de passe.
    if (salt.length < SALT_BYTES || key.length < KEY_BYTES) return null;

    return { N, r, p, salt, key };
};

/**
 * Valide un nouveau mot de passe avant toute écriture.
 * @param {*} password - valeur reçue du client
 * @throws {InvalidError} si absent, non textuel ou trop court (422)
 */
export const validateNewPassword = (password) => {
    if (typeof password !== "string" || password.length === 0)
        throw new InvalidError("Password is required");
    if (password.length < ADMIN_PASSWORD_MIN_LENGTH)
        throw new InvalidError(`Password must be at least ${ADMIN_PASSWORD_MIN_LENGTH} characters long`);
};

/**
 * Hache un mot de passe avec un sel neuf.
 * @param {string} password - mot de passe en clair
 * @returns {Promise<string>} empreinte au format `scrypt$N$r$p$salt_b64$key_b64`
 * @throws {InvalidError} si le mot de passe n'est pas une chaîne
 */
export const hashPassword = async (password) => {
    if (typeof password !== "string")
        throw new InvalidError("Password must be a string");

    const salt = crypto.randomBytes(SALT_BYTES);
    const key = await deriveKey(password, salt, {
        N: SCRYPT_N,
        r: SCRYPT_R,
        p: SCRYPT_P,
        keyLength: KEY_BYTES
    });

    return [
        HASH_PREFIX,
        SCRYPT_N,
        SCRYPT_R,
        SCRYPT_P,
        salt.toString("base64"),
        key.toString("base64")
    ].join("$");
};

/**
 * Vérifie un mot de passe contre une empreinte stockée.
 *
 * Comparaison à temps constant (`timingSafeEqual`) : un `===` sortirait au
 * premier octet différent et laisserait mesurer le préfixe correct. Sur des
 * empreintes de longueur inattendue `timingSafeEqual` lève, donc on compare
 * d'abord les longueurs — information publique, les tailles sont fixes.
 *
 * @param {*} password - mot de passe en clair présenté par le client
 * @param {*} stored - empreinte lue en base
 * @returns {Promise<boolean>} `false` sur toute anomalie, jamais d'exception non contrôlée
 */
export const verifyPassword = async (password, stored) => {
    const parsed = parseHash(stored);
    if (!parsed || typeof password !== "string") return false;

    let candidate;
    try {
        candidate = await deriveKey(password, parsed.salt, {
            N: parsed.N,
            r: parsed.r,
            p: parsed.p,
            keyLength: parsed.key.length
        });
    } catch {
        // Paramètres hors budget mémoire de scrypt (empreinte forgée ou
        // corrompue) : c'est un refus, pas une erreur serveur.
        return false;
    }

    if (candidate.length !== parsed.key.length) return false;
    return crypto.timingSafeEqual(candidate, parsed.key);
};
