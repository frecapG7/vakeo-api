import { getPreviewFromContent } from "link-preview-js";
import { Agent, fetch } from "undici";
import dns from "node:dns";
import net from "node:net";
import psl from "psl";
import { InvalidError, ForbiddenError } from "../utils/errors.mjs";

const TIMEOUT_MS = 10000;
const MAX_REDIRECTS = 3;
const MAX_BODY_BYTES = 1024 * 1024;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const getIpv6LeadingHextets = (value) => {
    const left = value.split("::")[0];
    const parts = left ? left.split(":") : [];
    return [
        parts.length > 0 ? Number.parseInt(parts[0], 16) : 0,
        parts.length > 1 ? Number.parseInt(parts[1], 16) : 0,
    ];
};

/**
 * True when an address must not be fetched: invalid, private, special-use,
 * transition mechanism, multicast or otherwise non-global.
 * @param {string} address - resolved IP address
 * @param {number} [family=4] - 4 or 6
 * @returns {boolean}
 */
export const isPrivateAddress = (address, family = 4) => {
    const value = String(address || "").toLowerCase().split("%")[0];

    if (family === 6 || value.includes(":")) {
        if (!net.isIPv6(value))
            return true;
        const [first, second] = getIpv6LeadingHextets(value);
        if ((first & 0xe000) !== 0x2000)
            return true; // Only global unicast 2000::/3 is allowed by default
        if (first === 0x2001 && (second & 0xfe00) === 0)
            return true; // 2001::/23 protocol assignments, including Teredo
        if (first === 0x2001 && second === 0x0db8)
            return true; // 2001:db8::/32 documentation
        if (first === 0x2002)
            return true; // 2002::/16 6to4, including embedded IPv4
        if (first === 0x3fff && (second & 0xf000) === 0)
            return true; // 3fff::/20 documentation
        return false;
    }

    if (!net.isIPv4(value))
        return true;
    const [a, b, c] = value.split(".").map(Number);
    if ([0, 10, 127].includes(a))
        return true;
    if (a === 100 && b >= 64 && b <= 127)
        return true;
    if (a === 169 && b === 254)
        return true;
    if (a === 172 && b >= 16 && b <= 31)
        return true;
    if (a === 192 && b === 168)
        return true;
    if (a === 192 && b === 0 && (c === 0 || c === 2))
        return true;
    if (a === 192 && b === 31 && c === 196)
        return true;
    if (a === 192 && b === 52 && c === 193)
        return true;
    if (a === 192 && b === 88 && c === 99)
        return true;
    if (a === 198 && (b === 18 || b === 19))
        return true;
    if (a === 198 && b === 51 && c === 100)
        return true;
    if (a === 203 && b === 0 && c === 113)
        return true;
    if (a >= 224)
        return true;
    return false;
};

/**
 * Resolves every address and rejects the host if any of them is non-public.
 * The returned addresses are pinned to the Agent used for the request.
 * @param {string} url - absolute https URL
 * @param {AbortSignal} [signal] - shared DNS + fetch timeout signal
 * @returns {Promise<Array<{address: string, family: number}>>}
 */
export const resolvePublicAddresses = (url, signal) => new Promise((resolve, reject) => {
    const { hostname } = new URL(url);
    let settled = false;
    const cleanup = () => signal?.removeEventListener("abort", onAbort);
    const settle = (callback) => {
        if (settled)
            return;
        settled = true;
        cleanup();
        callback();
    };
    const onAbort = () => settle(() => reject(signal.reason ?? new Error("DNS lookup aborted")));

    if (signal?.aborted)
        return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });

    dns.lookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
        if (settled)
            return;
        if (err)
            return settle(() => reject(new InvalidError(`Cannot resolve host "${hostname}"`)));
        if (!Array.isArray(addresses) || addresses.length === 0)
            return settle(() => reject(new InvalidError(`Cannot resolve host "${hostname}"`)));
        if (addresses.some(({ address, family }) => isPrivateAddress(address, family)))
            return settle(() => reject(new ForbiddenError("URL resolves to a private address")));
        settle(() => resolve(addresses));
    });
});

/**
 * Same-site redirect policy: allow the same host, its www variant, and its
 * subdomains. Redirect targets are resolved and validated on every hop.
 */
export const isSameSiteRedirect = (baseURL, forwardedURL) => {
    const baseUrl = new URL(baseURL);
    const forwardedUrl = new URL(forwardedURL);
    if (baseUrl.username || baseUrl.password || forwardedUrl.username || forwardedUrl.password)
        return false;
    if (forwardedUrl.protocol !== "https:" || forwardedUrl.port || !forwardedUrl.hostname.includes("."))
        return false;
    const base = baseUrl.hostname.toLowerCase().replace(/\.$/, "");
    const forwarded = forwardedUrl.hostname.toLowerCase().replace(/\.$/, "");
    if (net.isIP(base) || net.isIP(forwarded))
        return base === forwarded;
    const baseDomain = psl.get(base);
    const forwardedDomain = psl.get(forwarded);
    return Boolean(baseDomain && forwardedDomain && baseDomain === forwardedDomain);
};

const createPinnedAgent = (addresses) => new Agent({
    connect: {
        lookup: (hostname, options, callback) => {
            if (options?.all)
                return callback(null, addresses);
            const { address, family } = addresses[0];
            callback(null, address, family);
        },
    },
});

const previewFetchError = (message, fallbackReason = "fetch_error") =>
    Object.assign(new Error(message), { fallbackReason });

const cancelBody = async (response) => {
    if (response.body)
        await response.body.cancel();
};

const readBody = async (response) => {
    const contentLength = Number(response.headers.get("content-length"));
    if (contentLength > MAX_BODY_BYTES) {
        await cancelBody(response);
        throw previewFetchError("Response body too large");
    }
    if (!response.body)
        return "";

    const contentType = response.headers.get("content-type") ?? "";
    const charset = contentType.match(/charset\s*=\s*["']?([^;"'\s]+)/i)?.[1] ?? "utf-8";
    let decoder;
    try {
        decoder = new TextDecoder(charset);
    } catch {
        decoder = new TextDecoder();
    }

    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done)
                break;
            size += value.byteLength;
            if (size > MAX_BODY_BYTES) {
                await reader.cancel();
                throw previewFetchError("Response body too large");
            }
            chunks.push(decoder.decode(value, { stream: true }));
        }
        chunks.push(decoder.decode());
        return chunks.join("");
    } finally {
        reader.releaseLock();
    }
};

/**
 * Fetches and parses a page while preserving its hostname for TLS and Host.
 * DNS answers are validated then pinned in the connection lookup callback.
 */
export const fetchPage = async (url, headers) => {
    let currentUrl = url;
    const signal = AbortSignal.timeout(TIMEOUT_MS);

    for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount++) {
        let addresses;
        try {
            addresses = await resolvePublicAddresses(currentUrl, signal);
        } catch (err) {
            if (redirectCount > 0 && (err instanceof InvalidError || err instanceof ForbiddenError))
                throw previewFetchError(`Redirect target rejected: ${err.message}`);
            throw err;
        }
        const agent = createPinnedAgent(addresses);
        try {
            const response = await fetch(currentUrl, {
                headers,
                redirect: "manual",
                signal,
                dispatcher: agent,
            });

            if (REDIRECT_STATUSES.has(response.status)) {
                const location = response.headers.get("location");
                await cancelBody(response);
                if (!location)
                    throw previewFetchError("Redirect without location");
                if (redirectCount === MAX_REDIRECTS)
                    throw previewFetchError("Too many redirects");
                const forwardedUrl = new URL(location, currentUrl);
                if (!isSameSiteRedirect(url, forwardedUrl.toString()))
                    throw previewFetchError("Redirect rejected");
                currentUrl = forwardedUrl.toString();
                continue;
            }

            if (response.status >= 300 && response.status < 400) {
                await cancelBody(response);
                throw previewFetchError(`Unhandled HTTP ${response.status}`);
            }

            if (response.status >= 400) {
                const reason = [401, 403, 429].includes(response.status)
                    ? "bot_blocked"
                    : "fetch_error";
                await cancelBody(response);
                throw previewFetchError(`Upstream HTTP ${response.status}`, reason);
            }

            const contentType = response.headers.get("content-type") ?? "";
            if (!/^text\/html\b/i.test(contentType) && !/^application\/xhtml\+xml\b/i.test(contentType)) {
                await cancelBody(response);
                throw previewFetchError("Unsupported content type");
            }

            const data = await readBody(response);
            return await getPreviewFromContent({
                url: currentUrl,
                status: response.status,
                headers: Object.fromEntries(response.headers.entries()),
                data,
            }, { imagesPropertyType: "og" });
        } finally {
            await agent.close();
        }
    }

    throw previewFetchError("Too many redirects");
};
