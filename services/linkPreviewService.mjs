import { InvalidError, ForbiddenError } from "../utils/errors.mjs";
import { fetchPage } from "./linkPreviewFetcher.mjs";

export { isPrivateAddress, isSameSiteRedirect, resolvePublicAddresses } from "./linkPreviewFetcher.mjs";

/**
 * Two distinct, realistic browser header sets. The second one is the retry
 * profile used when the first is bounced by bot detection — many sites
 * (booking.com among them) rate-limit or block a single UA fingerprint.
 */
const BROWSER_PROFILES = [
    {
        "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
        "accept-language": "fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7",
        "sec-ch-ua": "\"Not A Brand\";v=\"8\", \"Chromium\";v=\"131\", \"Google Chrome\";v=\"131\"",
        "sec-ch-ua-mobile": "?0",
        "sec-ch-ua-platform": "\"Windows\"",
        "sec-fetch-dest": "document",
        "sec-fetch-mode": "navigate",
        "sec-fetch-site": "none",
        "sec-fetch-user": "?1",
        "upgrade-insecure-requests": "1",
    },
    {
        "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15",
        "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "accept-language": "fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7",
        "sec-fetch-dest": "document",
        "sec-fetch-mode": "navigate",
        "sec-fetch-site": "none",
    },
];

/**
 * Page titles that mean the site bounced us to a bot wall instead of the
 * actual content (Cloudflare interstitials, 403/404 pages, etc.).
 */
const DENIED_KEYWORDS = [
    /access\s+denied/i,
    /denied/i,
    /forbidden/i,
    /blocked/i,
    /403/i,
    /404/i,
    /restricted/i,
    /not\s+allowed/i,
    /not\s+found/i,
    /bot\s+detected/i,
    /unavailable/i,
    /service\s+unavailable/i,
    /please\s+enable\s+javascript/i,
    /security\s+check/i,
    /just\s+a\s+moment/i,
    /attention\s+required/i,
    /unusual\s+traffic/i,
    /verify\s+(you\s+are|that\s+you're)/i,
    /checking\s+(if|your)\s+browser/i,
    /captcha/i,
];

const isAccessDenied = (preview) =>
    !preview?.title || DENIED_KEYWORDS.some((keyword) => keyword.test(preview.title));

const validateUrl = (rawUrl) => {
    let parsed;
    try {
        parsed = new URL(rawUrl);
    } catch (err) {
        throw new InvalidError("Invalid url");
    }
    if (parsed.protocol !== "https:")
        throw new InvalidError("Only https URLs are supported");
    if (parsed.port)
        throw new InvalidError("Only https port 443 is supported");
    if (parsed.username || parsed.password)
        throw new InvalidError("URL credentials are not supported");
    if (!parsed.hostname.includes("."))
        throw new InvalidError("Invalid url");
    return parsed.toString();
};

const attemptPreview = async (url, headers) => {
    const preview = await fetchPage(url, headers);
    return {
        url,
        title: preview.title,
        description: preview.description ?? null,
        image: preview?.images?.[0] ?? null,
        icon: preview?.favicons?.[0] ?? null,
        fallback: false,
        fallbackReason: null,
        siteUrl: `${new URL(url).origin}/`,
        metadataUrl: preview.url,
    };
};

const getErrorCode = (err) => {
    let current = err;
    for (let depth = 0; current && depth < 5; depth++) {
        if (typeof current.code === "string" && current.code)
            return current.code;
        current = current.cause;
    }
    return err?.name ?? "UnknownError";
};

const tryProfiles = async (url, profiles, { rethrowValidationErrors = true } = {}) => {
    let fallbackReason = "fetch_error";

    for (const headers of profiles) {
        try {
            const result = await attemptPreview(url, headers);
            if (!isAccessDenied(result))
                return { result, fallbackReason: null };
            fallbackReason = "bot_blocked";
        } catch (err) {
            if (rethrowValidationErrors && (err instanceof InvalidError || err instanceof ForbiddenError))
                throw err;
            fallbackReason = err.fallbackReason ?? "fetch_error";
            const detail = err.fallbackReason ? err.message : getErrorCode(err);
            console.warn(`[link-preview] ${new URL(url).hostname} attempt failed (${detail}, ${fallbackReason})`);
        }
    }

    return { result: null, fallbackReason };
};

/**
 * Builds a preview card for a URL.
 * - Validates the URL (https only) and every resolved address (SSRF guard).
 * - Tries each browser profile until one gets real content.
 * - Keeps the submitted URL in url and the parsed page in metadataUrl.
 * - Tries the site home once when the deep link fails, then degrades to a
 *   generic domain fallback card derived from the URL origin.
 * @param {string} rawUrl - the URL to preview
 * @returns {Promise<object>} the preview card directly, without an envelope
 * @throws {InvalidError} malformed/unsupported initial URL or unresolvable host (422)
 * @throws {ForbiddenError} initial URL targets a private address (403)
 */
export const getPreview = async (rawUrl) => {
    const url = validateUrl(rawUrl);
    const siteUrl = `${new URL(url).origin}/`;
    const direct = await tryProfiles(url, BROWSER_PROFILES);

    if (direct.result)
        return direct.result;

    if (siteUrl !== url) {
        // Secondary fetch on an already-validated host: a transient DNS or
        // SSRF failure here must degrade to the generic filler, not escape
        // as 422/403 — only the initial URL may 403/422 per the contract.
        const home = await tryProfiles(siteUrl, [BROWSER_PROFILES[0]], { rethrowValidationErrors: false });
        if (home.result) {
            return {
                ...home.result,
                url,
                siteUrl,
                fallback: true,
                fallbackReason: direct.fallbackReason,
            };
        }
    }

    const { hostname } = new URL(url);
    return {
        url,
        title: hostname.replace(/^www\./, ""),
        description: null,
        image: null,
        icon: null,
        fallback: true,
        fallbackReason: direct.fallbackReason,
        siteUrl,
        metadataUrl: null,
    };
};
