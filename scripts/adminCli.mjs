/**
 * CLI de provisionnement des comptes du back-office (spec admin §5.1).
 *
 * Aucune route ne crée, désactive ou réinitialise un compte : cette surface est
 * un outil interne à deux opérateurs, et une route de gestion des comptes serait
 * une cible de plus pour un gain nul (elle n'aurait pas d'écran).
 *
 * Le mot de passe est TOUJOURS lu sur stdin, jamais en argument : un argument
 * finit dans `ps`, dans l'historique du shell et dans les logs du terminal.
 *
 * Usage (depuis la racine du repo) :
 *   node scripts/adminCli.mjs create --email ops@vakeo.fr --display-name "Ops"
 *   node scripts/adminCli.mjs list
 *   node scripts/adminCli.mjs disable --email ops@vakeo.fr
 *   node scripts/adminCli.mjs enable --email ops@vakeo.fr
 *   node scripts/adminCli.mjs reset-password --email ops@vakeo.fr
 *
 * En production, via l'hôte : `docker exec -it vakeo-api node scripts/adminCli.mjs …`
 * Code de sortie non nul sur toute erreur (usage invalide, compte inconnu, base
 * injoignable) : un script de provisioning qui échoue avec le code 0 fait croire
 * que le compte existe.
 */
import readline from "readline";
import { StringDecoder } from "string_decoder";
import mongoose from "mongoose";
import connect from "../config/dbConfig.mjs";
import {
    provisionAdmin,
    setStatus,
    resetPassword as resetAdminPassword,
    listAdmins
} from "../services/adminAuthService.mjs";

const USAGE = `Usage:
  node scripts/adminCli.mjs create --email <email> [--display-name <nom>]
  node scripts/adminCli.mjs list
  node scripts/adminCli.mjs disable --email <email>
  node scripts/adminCli.mjs enable --email <email>
  node scripts/adminCli.mjs reset-password --email <email>`;

const [, , command, ...rest] = process.argv;

// Restauration du terminal partagée : le mode raw est un état du TTY, pas du
// processus. Un kill externe (SIGINT/SIGTERM) ou une erreur sur stdin doit le
// rendre, sinon le shell de l'opérateur reste sans écho et sans édition de ligne
// après la sortie du script.
let restoreTerminal = () => {};

const stopWithSignal = (code) => {
    restoreTerminal();
    process.exit(code);
};

// Ctrl-C en mode raw ne produit PAS de SIGINT (ISIG est désactivé) : c'est
// `readHiddenLine` qui le traite. Ces handlers couvrent le kill externe.
process.on("SIGINT", () => stopWithSignal(130));
process.on("SIGTERM", () => stopWithSignal(143));

/**
 * Lit une ligne sur un terminal en mode raw : c'est NOUS qui lisons les
 * caractères, donc le driver du TTY n'affiche rien — le mot de passe ne reste
 * ni à l'écran, ni dans le scrollback, ni dans un fichier de log si la sortie
 * est capturée avec `| tee`. (`terminal: false` + `output: undefined` ne suffit
 * pas : sans mode raw, c'est le terminal lui-même qui echo la frappe.)
 *
 * Aucun écho, pas même une astérisque : sur un poste partagé, le nombre de
 * caractères d'un mot de passe est déjà une information.
 *
 * @param {string} prompt - texte affiché avant la saisie
 * @returns {Promise<string>} la ligne saisie, sans le saut de ligne
 */
const readHiddenLine = (prompt) => {
    process.stdout.write(prompt);

    return new Promise((resolve) => {
        const stdin = process.stdin;
        // Les frappes arrivent par morceaux d'octets : le décodeur recolle un
        // caractère multi-octets coupé entre deux chunks plutôt que de le perdre.
        const decoder = new StringDecoder("utf8");
        let value = "";
        // 0 = saisie normale, 1 = juste après ESC, 2 = dans une séquence CSI/SS3
        let escape = 0;

        const stop = () => {
            stdin.removeListener("data", onData);
            stdin.removeListener("end", finish);
            stdin.removeListener("error", finish);
            if (typeof stdin.setRawMode === "function") stdin.setRawMode(false);
            restoreTerminal = () => {};
            stdin.pause();
            process.stdout.write("\n");
        };

        const finish = () => {
            stop();
            resolve(value);
        };

        // Un kill externe ne doit pas laisser le shell sans écho ni édition de
        // ligne : c'est ce point unique que les handlers de signal appellent.
        restoreTerminal = () => {
            if (typeof stdin.setRawMode === "function") stdin.setRawMode(false);
        };

        const onData = (chunk) => {
            for (const char of decoder.write(chunk)) {
                if (char === "\r" || char === "\n") {
                    stop();
                    resolve(value);
                    return;
                }
                // Ctrl-C : rendre le terminal utilisable avant de sortir.
                if (char === "\u0003") {
                    stop();
                    process.exit(130);
                }
                // Ctrl-D : fin de saisie, la valeur courante est rendue.
                if (char === "\u0004") {
                    stop();
                    resolve(value);
                    return;
                }
                // Flèches, F1-F12, PageUp… : le terminal envoie ESC puis une
                // séquence de plusieurs octets. En mode raw, elle arriverait telle
                // quelle dans le mot de passe, invisiblement — on l'avale. Une
                // séquence CSI/SS3 se termine par un octet final 0x40-0x7e.
                if (escape === 2) {
                    if (char >= "@" && char <= "~") escape = 0;
                    continue;
                }
                if (escape === 1) {
                    escape = char === "[" || char === "O" ? 2 : 0;
                    continue;
                }
                if (char === "\u001b") {
                    escape = 1;
                    continue;
                }
                if (char === "\u007f" || char === "\b") {
                    value = value.slice(0, -1);
                    continue;
                }
                value += char;
            }
        };

        // stdin fermé (pipe épuisé, Ctrl-D du driver) ou en erreur : on rend ce
        // qu'on a, la validation du service refusera une saisie vide.
        stdin.once("end", finish);
        stdin.once("error", finish);

        stdin.setRawMode(true);
        stdin.resume();
        stdin.on("data", onData);
    });
};

/**
 * Lit une ligne sur un stdin non interactif (pipe, redirection).
 * Rien n'est tapé, donc rien ne peut être echo : le mode raw est inutile ici,
 * et il n'est même pas disponible (stdin n'est pas un TTY dans ce cas).
 *
 * @returns {Promise<string>} la première ligne, chaîne vide si stdin est vide
 */
const readPipedLine = () => {
    process.stdout.write("Password: ");

    return new Promise((resolve) => {
        const rl = readline.createInterface({ input: process.stdin, output: undefined, terminal: false });
        let answered = false;

        rl.once("line", (line) => {
            answered = true;
            rl.close();
            process.stdout.write("\n");
            resolve(line);
        });
        // stdin épuisé sans ligne : la validation du service refusera la chaîne
        // vide par un message clair.
        rl.once("close", () => {
            if (answered) return;
            process.stdout.write("\n");
            resolve("");
        });
    });
};

/**
 * Lit un mot de passe, avec confirmation quand un humain est devant le terminal.
 * Pas de double saisie en mode piped : `echo … | adminCli create` est un usage
 * légitime de provisioning automatisé, une confirmation le rendrait impossible
 * (et un pipe n'affiche rien de toute façon).
 *
 * @returns {Promise<string>} le mot de passe saisi
 * @throws {Error} confirmation différente de la saisie
 */
const readPassword = async () => {
    if (!process.stdin.isTTY) return readPipedLine();

    const password = await readHiddenLine("Password: ");
    const confirmation = await readHiddenLine("Confirm password: ");
    if (password !== confirmation) throw new Error("Passwords do not match");
    return password;
};

/**
 * Extrait la valeur d'un drapeau `--nom valeur`.
 * @param {string[]} args - arguments restants
 * @param {string} name - nom du drapeau (sans les tirets)
 * @returns {string|undefined} la valeur, ou `undefined` si absent
 */
const readFlag = (args, name) => {
    const index = args.indexOf(`--${name}`);
    if (index === -1) return undefined;

    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) return undefined;
    return value;
};

/**
 * Exige un drapeau, sinon sort en erreur d'usage.
 * @param {string[]} args - arguments restants
 * @param {string} name - nom du drapeau
 * @returns {string} la valeur
 */
const requireFlag = (args, name) => {
    const value = readFlag(args, name);
    if (!value) throw new Error(`Missing --${name}\n\n${USAGE}`);
    return value;
};

/**
 * Valide la sous-commande et ses drapeaux AVANT toute connexion : une faute de
 * frappe doit répondre tout de suite, pas après un timeout Mongo.
 * @param {string} name - sous-commande
 * @param {string[]} args - arguments restants
 * @returns {object} options validées
 */
const parseCommand = (name, args) => {
    switch (name) {
        case "create":
            return {
                email: requireFlag(args, "email"),
                displayName: readFlag(args, "display-name")
            };
        case "list":
            return {};
        case "disable":
        case "enable":
        case "reset-password":
            return { email: requireFlag(args, "email") };
        default:
            throw new Error(`Unknown command "${name}"\n\n${USAGE}`);
    }
};

/**
 * Exécute une sous-commande déjà validée.
 * @param {string} name - sous-commande
 * @param {object} options - options issues de `parseCommand`
 * @returns {Promise<void>}
 */
const run = async (name, options) => {
    switch (name) {
        case "create": {
            const password = await readPassword();
            const admin = await provisionAdmin({ ...options, password });
            console.log(`Created admin ${admin.email} (${admin.id})`);
            return;
        }
        case "list": {
            const admins = await listAdmins();
            if (admins.length === 0) {
                console.log("No admin accounts.");
                return;
            }
            for (const admin of admins) {
                const lastLogin = admin.lastLoginAt
                    ? new Date(admin.lastLoginAt).toISOString()
                    : "never";
                console.log(`${admin.email}\t${admin.displayName ?? "-"}\t${admin.status}\t${lastLogin}`);
            }
            return;
        }
        case "disable":
        case "enable": {
            const status = name === "disable" ? "disabled" : "active";
            const admin = await setStatus(options.email, status);
            console.log(`${admin.email} is now ${status}; its sessions were revoked`);
            return;
        }
        case "reset-password": {
            const password = await readPassword();
            await resetAdminPassword(options.email, password);
            console.log(`Password updated for ${options.email}; its sessions were revoked`);
            return;
        }
        default:
            throw new Error(`Unknown command "${name}"\n\n${USAGE}`);
    }
};

try {
    if (!command) throw new Error(USAGE);
    const options = parseCommand(command, rest);
    await connect();
    await run(command, options);
    await mongoose.disconnect();
    process.exit(0);
} catch (err) {
    console.error(`Error: ${err.message}`);
    // Best effort : une base déjà hors ligne ne doit pas masquer la vraie erreur.
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
}
