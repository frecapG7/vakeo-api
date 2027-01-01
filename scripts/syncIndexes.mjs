/**
 * Création des index déclarés par les schémas (spec admin §9 et §14.1, issue #88 D-L3-8).
 *
 * À lancer **avant** de mettre en trafic le code qui dépend des nouveaux index
 * (L2 : `status_1_createdAt_-1`, `reporterEmail_1` ; L3 :
 * `subjectType_1_subjectId_1_createdAt_-1`, `createdAt_-1` et l'index partiel
 * unique `subjectType_1_subjectId_1`) : sans eux, la file trie toute la
 * collection et l'invariant I1 n'a pas d'arbitre.
 *
 * Usage (depuis la racine du repo) :
 *   node scripts/syncIndexes.mjs --dry-run   # affiche toCreate / toDrop, n'écrit rien
 *   node scripts/syncIndexes.mjs             # applique
 * En production, via l'hôte : `docker exec -it vakeo-api node scripts/syncIndexes.mjs --dry-run`
 *
 * `--dry-run` n'est pas un confort : `syncIndexes()` **supprime** les index que
 * le schéma ne déclare pas, et un index créé hors schéma (à la main, par une
 * ancienne version) disparaîtrait sans que personne ne le voie. On lit donc le
 * diff avant de l'appliquer, et un drop détecté en `--dry-run` sort en code 1.
 *
 * Aucune écriture de données, aucun appel réseau hors Mongo : le script est
 * exécutable pendant que l'API tourne.
 */
import mongoose from "mongoose";
import connect from "../config/dbConfig.mjs";
import ContentReport from "../models/contentReportModel.mjs";
import Message from "../models/messageModel.mjs";
import ModerationDecision from "../models/moderationDecisionModel.mjs";
import AdminUser from "../models/adminUserModel.mjs";
import AdminSession from "../models/adminSessionModel.mjs";

/**
 * Modèles synchronisés. L4 ajoutera `Trip`, `TripUser` et `Event` en une ligne —
 * le script porte une liste, pas une condition.
 *
 * `AdminUser` et `AdminSession` sont là depuis L1 et n'ont pas attendu L4 :
 * `AdminSession` porte l'index **TTL** de `expiresAt`, et si `autoIndex` est
 * désactivé en production, l'index n'existe pas — donc la session n'expire
 * jamais, sans que rien ne le signale. Le script est le seul endroit où cette
 * création est explicite et vérifiable avant la MEP.
 */
const MODELS = [
    ["ContentReport", ContentReport],
    ["Message", Message],
    ["ModerationDecision", ModerationDecision],
    ["AdminUser", AdminUser],
    ["AdminSession", AdminSession]
];

const DRY_RUN = process.argv.includes("--dry-run");

/**
 * Affiche un bloc de noms d'index, ou son absence.
 * @param {string} label - préfixe d'affichage
 * @param {string[]} names - noms d'index
 * @returns {void}
 */
const printIndexes = (label, names) => {
    if (names.length === 0) {
        console.log(`  ${label}: (aucun)`);
        return;
    }
    console.log(`  ${label}:`);
    for (const name of names)
        console.log(`    ${name}`);
};

const main = async () => {
    // `connect()` sort déjà en code 1 si la base est injoignable.
    await connect();

    let failures = 0;
    let pendingDrops = 0;

    try {
        for (const [name, model] of MODELS) {
            try {
                // `diffIndexes` est la seule source fiable de « ce que
                // syncIndexes ferait » : il inclut les drops, qu'un simple
                // listIndexes ne distingue pas d'un index à conserver.
                const { toCreate = [], toDrop = [] } = await model.diffIndexes();

                console.log(`${name}${DRY_RUN ? " (dry-run)" : ""}`);
                printIndexes("à créer", toCreate);
                printIndexes("à supprimer", toDrop);

                if (toDrop.length > 0) {
                    pendingDrops += toDrop.length;
                    console.log("  ATTENTION: index supprimé(s) — vérifier qu'aucune requête ne compte dessus");
                }

                if (!DRY_RUN) {
                    await model.syncIndexes();
                    console.log("  appliqué");
                }
            } catch (error) {
                failures += 1;
                console.error(`${name}: ÉCHEC — ${error?.message ?? error}`);
            }
        }
    } finally {
        // Fermeture systématique : un script laissé connecté bloque le
        // déploiement suivant sur un pool épuisé.
        await mongoose.disconnect();
    }

    if (failures > 0) {
        console.error(`${failures} modèle(s) en échec : la base n'est pas prête.`);
        process.exit(1);
    }
    if (DRY_RUN && pendingDrops > 0) {
        // Un drop en dry-run est une décision d'exploitation, pas un détail :
        // on refuse de laisser un opérateur enchaîner sur `syncIndexes` nu sans
        // l'avoir vue.
        console.error(`${pendingDrops} index seraient supprimés : relancer sans --dry-run après validation explicite.`);
        process.exit(1);
    }

    console.log(DRY_RUN ? "dry-run terminé, aucune écriture" : "index synchronisés");
    process.exit(0);
};

main().catch(async (error) => {
    console.error(`syncIndexes: ${error?.message ?? error}`);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
});
