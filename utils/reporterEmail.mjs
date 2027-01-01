import { InvalidError } from "./errors.mjs";

/**
 * Adresse de contact du signalant (DSA art. 16, décision D9, issue #87).
 *
 * Règle unique, appelée par `contentReportService` — jamais par les routes :
 * - absente, `null` ou vide après trim → `null` (aucune valeur à écrire) ;
 * - valide → la valeur normalisée (`trim` puis `lowercase`) ;
 * - plus de 254 caractères, forme invalide ou valeur non-string → `InvalidError` (422).
 *
 * Le helper est pur : aucune I/O, aucun modèle. La règle « clé omise du document
 * plutôt que `null` » appartient au service qui construit le document — c'est
 * elle qui garde l'index `reporterEmail` sparse utile.
 *
 * Sémantique : c'est une adresse de contact, pas une identité. Elle ne crée
 * aucun anti-doublon, ne rattache aucun siège et ne rend pas un signalement du
 * canal public « identifié ».
 */

/** Longueur maximale d'une adresse (RFC 5321 : 254 octets pour le chemin inversé). */
export const REPORTER_EMAIL_MAX_LENGTH = 254;

/**
 * Forme d'une adresse : une partie locale, un domaine, un point. Volontairement
 * permissive (pas de RFC 5322) — le but est de refuser une saisie qui ne peut
 * pas être délivrée, pas de valider un carnet d'adresses.
 * @param {string} email - adresse déjà normalisée
 * @returns {boolean} vrai si la forme est plausible
 */
const isEmail = (email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

/**
 * Normalise (ou refuse) une adresse de signalant.
 * @param {*} value - valeur brute du corps de requête
 * @returns {string|null} adresse normalisée, ou `null` quand il n'y en a pas
 * @throws {InvalidError} valeur non-string, trop longue ou de forme invalide (422)
 */
export const normalizeReporterEmail = (value) => {
    if (value === undefined || value === null)
        return null;
    if (typeof value !== "string")
        throw new InvalidError("reporterEmail must be a string");

    const normalized = value.trim().toLowerCase();
    if (normalized.length === 0)
        return null;
    if (normalized.length > REPORTER_EMAIL_MAX_LENGTH)
        throw new InvalidError(`reporterEmail must be at most ${REPORTER_EMAIL_MAX_LENGTH} characters`);
    if (!isEmail(normalized))
        throw new InvalidError("reporterEmail is not a valid address");

    return normalized;
};
