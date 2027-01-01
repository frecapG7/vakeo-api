import { jest } from "@jest/globals";
import config from "../../config.mjs";

/**
 * Clé du limiteur de login admin — tests unitaires du keyGenerator exporté
 * par ./auth.mjs (finding de la review #89 : la branche sans proxy laissait
 * une IPv6 pleine, contournable par rotation d'adresses temporaires RFC 4941).
 *
 * Pas de requêtes HTTP ici : l'adresse de socket d'une vraie connexion de test
 * vaut toujours 127.0.0.1, donc le groupement IPv6 ne se teste qu'en appelant
 * la fonction directement. Le store du limiteur n'est pas touché : ce fichier
 * coexiste avec auth.rateLimit.test.mjs sans partager son quota.
 */

let adminLoginKeyGenerator;

beforeAll(async () => {
    ({ adminLoginKeyGenerator } = await import("./auth.mjs"));
});

const reqWith = (ip, remoteAddress) => ({ ip, socket: { remoteAddress } });

describe("adminLoginKeyGenerator", () => {
    const hopsInitial = config.trustProxyHops;

    afterEach(() => {
        config.trustProxyHops = hopsInitial;
    });

    test("derrière proxy : la clé vient de req.ip et groupe les IPv6 par /56", () => {
        config.trustProxyHops = 1;
        // deux adresses temporaires du même /56 : un seul seau malgré la rotation
        const first = adminLoginKeyGenerator(reqWith("2001:db8:abcd:1200::1", "10.0.0.1"));
        const rotated = adminLoginKeyGenerator(reqWith("2001:db8:abcd:12ff::99", "10.0.0.2"));
        expect(rotated).toBe(first);
        // un /56 différent : un autre seau
        expect(adminLoginKeyGenerator(reqWith("2001:db8:abcd:1300::1", "10.0.0.1"))).not.toBe(first);
    });

    test("sans proxy : la clé vient de l'IP de socket, avec le même groupement /56", () => {
        config.trustProxyHops = 0;
        // req.ip est ignoré dans ce mode : c'est une valeur que l'appelant fabrique
        const first = adminLoginKeyGenerator(reqWith("203.0.113.9", "2001:db8:abcd:1200::1"));
        const rotated = adminLoginKeyGenerator(reqWith("198.51.100.7", "2001:db8:abcd:12ff::99"));
        expect(rotated).toBe(first);
        expect(adminLoginKeyGenerator(reqWith("203.0.113.9", "2001:db8:abcd:1300::1"))).not.toBe(first);
    });

    test("IPv4 mappée ::ffff:a.b.c.d et IPv4 simple partagent la même clé, dans les deux modes", () => {
        for (const hops of [0, 1]) {
            config.trustProxyHops = hops;
            const mapped = adminLoginKeyGenerator(reqWith("::ffff:82.64.12.34", "::ffff:82.64.12.34"));
            const plain = adminLoginKeyGenerator(reqWith("82.64.12.34", "82.64.12.34"));
            expect(mapped).toBe("82.64.12.34");
            expect(plain).toBe(mapped);
        }
    });

    test("IPv4 inchangée, et socket absent = seau unique explicite", () => {
        config.trustProxyHops = 0;
        expect(adminLoginKeyGenerator(reqWith("82.64.12.34", "82.64.12.34"))).toBe("82.64.12.34");
        expect(adminLoginKeyGenerator(reqWith(undefined, undefined))).toBe("unknown-remote-address");
    });
});
