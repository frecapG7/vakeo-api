import { jest } from "@jest/globals";

const mockFetch = jest.fn();
const mockAgentClose = jest.fn();
const mockAgentConstructor = jest.fn(() => ({ close: mockAgentClose }));
const mockGetPreviewFromContent = jest.fn();

jest.unstable_mockModule("undici", () => ({
    fetch: mockFetch,
    Agent: mockAgentConstructor,
}));
jest.unstable_mockModule("link-preview-js", () => ({
    getPreviewFromContent: mockGetPreviewFromContent,
}));

const mockLookup = jest.fn();
jest.unstable_mockModule("node:dns", () => ({ default: { lookup: mockLookup } }));

const { getPreview, isPrivateAddress, isSameSiteRedirect } = await import("./linkPreviewService.mjs");
const { InvalidError, ForbiddenError } = await import("../utils/errors.mjs");

const publicLookup = (hostname, options, cb) => cb(null, [{ address: "93.184.216.34", family: 4 }]);
let warnSpy;

beforeEach(() => {
    jest.clearAllMocks();
    mockLookup.mockImplementation(publicLookup);
    mockAgentClose.mockResolvedValue(undefined);
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
    warnSpy.mockRestore();
});

const fullPreview = (overrides = {}) => ({
    url: "https://example.com/page",
    title: "Le bon plan",
    description: "Une super page",
    images: ["https://img.example.com/a.jpg"],
    favicons: ["https://img.example.com/favicon.ico"],
    ...overrides,
});

const htmlResponse = ({ status = 200, body = "<html></html>", contentType = "text/html", headers = {} } = {}) =>
    new Response(body, {
        status,
        headers: { "content-type": contentType, ...headers },
    });

const mockPreviewResponse = (preview, responseOptions = {}) => {
    mockFetch.mockResolvedValueOnce(htmlResponse(responseOptions));
    mockGetPreviewFromContent.mockResolvedValueOnce(preview);
};

describe("isPrivateAddress — SSRF ranges", () => {
    test.each([
        ["127.0.0.1", true],
        ["10.1.2.3", true],
        ["172.16.0.1", true],
        ["172.31.255.255", true],
        ["192.168.1.1", true],
        ["169.254.169.254", true],
        ["100.64.0.1", true],
        ["198.18.0.1", true],
        ["192.0.0.1", true],
        ["192.0.0.123", true],
        ["192.0.2.1", true],
        ["192.31.196.1", true],
        ["192.52.193.1", true],
        ["192.88.99.1", true],
        ["198.51.100.1", true],
        ["203.0.113.1", true],
        ["224.0.0.1", true],
        ["::1", true],
        ["fe80::1", true],
        ["fd12::1", true],
        ["fec0::1", true, 6],
        ["ff02::1", true, 6],
        ["::ffff:192.168.0.1", true],
        ["::ffff:7f00:1", true, 6],
        ["::7f00:1", true, 6],
        ["::ffff:8.8.8.8", true, 6],
        ["64:ff9b::a9fe:a9fe", true, 6],
        ["2002:a9fe:a9fe::", true, 6],
        ["2001::5efe:a9fe:a9fe", true, 6],
        ["2001:db8::1", true, 6],
        ["not-an-ip", true],
        ["8.8.8.8", false],
        ["172.32.0.1", false],
        ["93.184.216.34", false],
        ["2606:4700::1111", false, 6],
        ["2001:4860:4860::8888", false, 6],
    ])("%s → %p", (address, expected, family = 4) => {
        expect(isPrivateAddress(address, family)).toBe(expected);
    });
});

describe("isSameSiteRedirect — redirect policy", () => {
    test("allows https redirects to the same host", () => {
        expect(isSameSiteRedirect("https://booking.com/x", "https://booking.com/y")).toBe(true);
    });

    test("allows https www variants in both directions", () => {
        expect(isSameSiteRedirect("https://booking.com/x", "https://www.booking.com/y")).toBe(true);
        expect(isSameSiteRedirect("https://www.booking.com/x", "https://booking.com/y")).toBe(true);
    });

    test("allows https redirects to subdomains of the base host", () => {
        expect(isSameSiteRedirect("https://booking.com/x", "https://fr.booking.com/y")).toBe(true);
        expect(isSameSiteRedirect("https://www.booking.com/x", "https://secure.booking.com/y")).toBe(true);
    });

    test("rejects https to http downgrades, even on the same host", () => {
        expect(isSameSiteRedirect("https://booking.com/x", "http://booking.com/y")).toBe(false);
        expect(isSameSiteRedirect("https://booking.com/x", "http://www.booking.com/y")).toBe(false);
    });

    test("rejects non-default ports and single-label targets", () => {
        expect(isSameSiteRedirect("https://booking.com/x", "https://booking.com:8443/y")).toBe(false);
        expect(isSameSiteRedirect("https://booking.com/x", "https://localhost/y")).toBe(false);
    });

    test("rejects credentials in redirect URLs", () => {
        expect(isSameSiteRedirect("https://booking.com/x", "https://user:pass@booking.com/y")).toBe(false);
        expect(isSameSiteRedirect("https://user:pass@booking.com/x", "https://booking.com/y")).toBe(false);
    });

    test("rejects https redirects to other domains", () => {
        expect(isSameSiteRedirect("https://booking.com/x", "https://evil-booking.com/y")).toBe(false);
        expect(isSameSiteRedirect("https://booking.com/x", "https://attacker.com/y")).toBe(false);
    });

    test("does not treat a public suffix as a registrable domain", () => {
        expect(isSameSiteRedirect("https://www.co.uk/x", "https://evil.co.uk/y")).toBe(false);
        expect(isSameSiteRedirect("https://www.com/x", "https://evil.com/y")).toBe(false);
    });
});

describe("getPreview", () => {
    test("returns the preview and pins DNS without replacing the hostname", async () => {
        mockPreviewResponse(fullPreview());

        const result = await getPreview("https://example.com/page");

        expect(result).toEqual({
            url: "https://example.com/page",
            title: "Le bon plan",
            description: "Une super page",
            image: "https://img.example.com/a.jpg",
            icon: "https://img.example.com/favicon.ico",
            fallback: false,
            fallbackReason: null,
            siteUrl: "https://example.com/",
            metadataUrl: "https://example.com/page",
        });
        expect(mockFetch).toHaveBeenCalledTimes(1);
        expect(mockAgentClose).toHaveBeenCalledTimes(1);
        expect(mockFetch.mock.calls[0][0]).toBe("https://example.com/page");
        expect(mockFetch.mock.calls[0][1].headers["user-agent"]).toMatch(/Chrome/);

        const { lookup } = mockAgentConstructor.mock.calls[0][0].connect;
        const callback = jest.fn();
        lookup("example.com", { all: false }, callback);
        expect(callback).toHaveBeenCalledWith(null, "93.184.216.34", 4);
    });

    test("retries with the second browser profile when the first is bot-blocked", async () => {
        mockPreviewResponse(fullPreview({ title: "Just a moment..." }));
        mockPreviewResponse(fullPreview({
            url: "https://www.booking.com/hotel/fr/le-cosy",
            title: "Hôtel Le Cosy — Booking.com",
        }));

        const result = await getPreview("https://www.booking.com/hotel/fr/le-cosy");

        expect(result.title).toBe("Hôtel Le Cosy — Booking.com");
        expect(result.fallback).toBe(false);
        expect(result.fallbackReason).toBeNull();
        expect(result.metadataUrl).toBe("https://www.booking.com/hotel/fr/le-cosy");
        expect(mockFetch).toHaveBeenCalledTimes(2);
        expect(mockFetch.mock.calls[0][1].headers["user-agent"]).toMatch(/Chrome/);
        expect(mockFetch.mock.calls[1][1].headers["user-agent"]).toMatch(/Safari/);
    });

    test("uses home metadata when the deep link fails but the home succeeds", async () => {
        mockFetch
            .mockRejectedValueOnce(new Error("Network down"))
            .mockRejectedValueOnce(new Error("Network down"));
        mockPreviewResponse(fullPreview({
            url: "https://www.booking.com/",
            title: "Booking.com",
            description: "Des hôtels dans le monde entier.",
            images: ["https://img.example.com/booking-home.jpg"],
            favicons: ["https://img.example.com/booking-home.ico"],
        }));

        const result = await getPreview("https://www.booking.com/hotel/fr/le-cosy");

        expect(result).toEqual({
            url: "https://www.booking.com/hotel/fr/le-cosy",
            title: "Booking.com",
            description: "Des hôtels dans le monde entier.",
            image: "https://img.example.com/booking-home.jpg",
            icon: "https://img.example.com/booking-home.ico",
            fallback: true,
            fallbackReason: "fetch_error",
            siteUrl: "https://www.booking.com/",
            metadataUrl: "https://www.booking.com/",
        });
        expect(mockFetch).toHaveBeenCalledTimes(3);
        expect(mockFetch.mock.calls[2][0]).toBe("https://www.booking.com/");
    });

    test("degrades to the generic domain filler when the deep link and home fail", async () => {
        mockPreviewResponse(fullPreview({ title: "Attention Required! | Cloudflare" }));
        mockPreviewResponse(fullPreview({ title: "Sorry, you have been blocked" }));
        mockFetch.mockRejectedValueOnce(new Error("Home down"));

        const result = await getPreview("https://www.booking.com/hotel/fr/le-cosy");

        expect(result).toEqual({
            url: "https://www.booking.com/hotel/fr/le-cosy",
            title: "booking.com",
            description: null,
            image: null,
            icon: null,
            fallback: true,
            fallbackReason: "bot_blocked",
            siteUrl: "https://www.booking.com/",
            metadataUrl: null,
        });
        expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    test("degrades a home DNS failure to the generic filler instead of 422", async () => {
        let lookups = 0;
        mockLookup.mockImplementation((hostname, options, cb) => {
            lookups += 1;
            if (lookups >= 3)
                return cb(new Error("ENOTFOUND"));
            return publicLookup(hostname, options, cb);
        });
        mockFetch
            .mockRejectedValueOnce(new Error("Network down"))
            .mockRejectedValueOnce(new Error("Network down"));

        const result = await getPreview("https://www.booking.com/hotel/fr/le-cosy");

        expect(result).toEqual({
            url: "https://www.booking.com/hotel/fr/le-cosy",
            title: "booking.com",
            description: null,
            image: null,
            icon: null,
            fallback: true,
            fallbackReason: "fetch_error",
            siteUrl: "https://www.booking.com/",
            metadataUrl: null,
        });
        expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    test("degrades a home private address to the generic filler instead of 403", async () => {
        let lookups = 0;
        mockLookup.mockImplementation((hostname, options, cb) => {
            lookups += 1;
            if (lookups >= 3)
                return cb(null, [{ address: "127.0.0.1", family: 4 }]);
            return publicLookup(hostname, options, cb);
        });
        mockFetch
            .mockRejectedValueOnce(new Error("Network down"))
            .mockRejectedValueOnce(new Error("Network down"));

        const result = await getPreview("https://www.booking.com/hotel/fr/le-cosy");

        expect(result).toEqual({
            url: "https://www.booking.com/hotel/fr/le-cosy",
            title: "booking.com",
            description: null,
            image: null,
            icon: null,
            fallback: true,
            fallbackReason: "fetch_error",
            siteUrl: "https://www.booking.com/",
            metadataUrl: null,
        });
        expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    test("keeps the same generic domain fallback for any domain", async () => {
        mockPreviewResponse(fullPreview({ title: "Attention Required! | Cloudflare" }));
        mockPreviewResponse(fullPreview({ title: "Sorry, you have been blocked" }));

        const result = await getPreview("https://www.example.com/");

        expect(result).toEqual({
            url: "https://www.example.com/",
            title: "example.com",
            description: null,
            image: null,
            icon: null,
            fallback: true,
            fallbackReason: "bot_blocked",
            siteUrl: "https://www.example.com/",
            metadataUrl: null,
        });
    });

    test("distinguishes fetch errors from bot blocking", async () => {
        mockFetch
            .mockRejectedValueOnce(new Error("Network down"))
            .mockRejectedValueOnce(new Error("Network down"));

        const result = await getPreview("https://www.tricount.com/");

        expect(result).toEqual({
            url: "https://www.tricount.com/",
            title: "tricount.com",
            description: null,
            image: null,
            icon: null,
            fallback: true,
            fallbackReason: "fetch_error",
            siteUrl: "https://www.tricount.com/",
            metadataUrl: null,
        });
        expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    test("follows a same-site redirect and validates the new target", async () => {
        mockFetch.mockResolvedValueOnce(new Response(null, {
            status: 302,
            headers: { location: "/next" },
        }));
        mockPreviewResponse(fullPreview({ url: "https://example.com/next" }));

        const result = await getPreview("https://example.com/page");

        expect(result.fallback).toBe(false);
        expect(result.url).toBe("https://example.com/page");
        expect(result.metadataUrl).toBe("https://example.com/next");
        expect(mockFetch).toHaveBeenCalledTimes(2);
        expect(mockFetch.mock.calls[1][0]).toBe("https://example.com/next");
        expect(mockFetch.mock.calls[1][1].signal).toBe(mockFetch.mock.calls[0][1].signal);
        expect(mockLookup).toHaveBeenCalledTimes(2);
        expect(mockAgentClose).toHaveBeenCalledTimes(2);
    });

    test("does not follow cross-site redirects", async () => {
        mockFetch
            .mockResolvedValueOnce(new Response(null, {
                status: 302,
                headers: { location: "https://attacker.com/" },
            }))
            .mockResolvedValueOnce(new Response(null, {
                status: 302,
                headers: { location: "https://attacker.com/" },
            }));

        const result = await getPreview("https://example.com/");

        expect(result.fallbackReason).toBe("fetch_error");
        expect(mockFetch).toHaveBeenCalledTimes(2);
        expect(mockFetch.mock.calls.every(([target]) => target === "https://example.com/")).toBe(true);
        expect(mockGetPreviewFromContent).not.toHaveBeenCalled();
    });

    test("turns a private redirect target into fallback instead of 403", async () => {
        mockLookup.mockImplementation((hostname, options, cb) => {
            if (hostname === "private.example.com")
                return cb(null, [{ address: "127.0.0.1", family: 4 }]);
            return publicLookup(hostname, options, cb);
        });
        mockFetch
            .mockResolvedValueOnce(new Response(null, {
                status: 302,
                headers: { location: "https://private.example.com/" },
            }))
            .mockResolvedValueOnce(new Response(null, {
                status: 302,
                headers: { location: "https://private.example.com/" },
            }));

        const result = await getPreview("https://example.com/");

        expect(result.fallback).toBe(true);
        expect(result.fallbackReason).toBe("fetch_error");
        expect(mockFetch).toHaveBeenCalledTimes(2);
        expect(mockFetch.mock.calls.every(([target]) => target === "https://example.com/")).toBe(true);
        expect(mockLookup.mock.calls.some(([hostname]) => hostname === "private.example.com")).toBe(true);
    });

    test("stops after the maximum number of redirects", async () => {
        for (let attempt = 0; attempt < 8; attempt++) {
            mockFetch.mockResolvedValueOnce(new Response(null, {
                status: 302,
                headers: { location: "/hop" },
            }));
        }

        const result = await getPreview("https://example.com/");

        expect(result.fallbackReason).toBe("fetch_error");
        expect(mockFetch).toHaveBeenCalledTimes(8);
        expect(mockGetPreviewFromContent).not.toHaveBeenCalled();
    });

    test.each([401, 429])("maps HTTP %i to bot_blocked", async (status) => {
        mockFetch
            .mockResolvedValueOnce(htmlResponse({ status }))
            .mockResolvedValueOnce(htmlResponse({ status }));

        const result = await getPreview("https://example.com/");

        expect(result.fallbackReason).toBe("bot_blocked");
        expect(mockGetPreviewFromContent).not.toHaveBeenCalled();
    });

    test("aborts a pending DNS lookup with the shared timeout signal", async () => {
        const controller = new AbortController();
        const timeoutSpy = jest.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
        mockLookup.mockImplementation(() => {});

        try {
            const pendingResult = getPreview("https://example.com/");
            controller.abort();
            const result = await pendingResult;

            expect(result.fallbackReason).toBe("fetch_error");
            expect(mockFetch).not.toHaveBeenCalled();
        } finally {
            timeoutSpy.mockRestore();
        }
    });

    test("rejects non-HTML responses before parsing", async () => {
        mockFetch
            .mockResolvedValueOnce(htmlResponse({ contentType: "application/javascript" }))
            .mockResolvedValueOnce(htmlResponse({ contentType: "application/javascript" }));

        const result = await getPreview("https://example.com/");

        expect(result.fallbackReason).toBe("fetch_error");
        expect(mockGetPreviewFromContent).not.toHaveBeenCalled();
        expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    test("rejects responses above the body size limit", async () => {
        mockFetch
            .mockResolvedValueOnce(htmlResponse({ headers: { "content-length": "1048577" } }))
            .mockResolvedValueOnce(htmlResponse({ headers: { "content-length": "1048577" } }));

        const result = await getPreview("https://example.com/");

        expect(result.fallbackReason).toBe("fetch_error");
        expect(mockGetPreviewFromContent).not.toHaveBeenCalled();
        expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    test("rejects oversized streamed bodies without content-length", async () => {
        const largeResponse = () => new Response("x".repeat(1048577), {
            headers: { "content-type": "text/html" },
        });
        const first = largeResponse();
        const second = largeResponse();
        expect(first.headers.has("content-length")).toBe(false);
        expect(second.headers.has("content-length")).toBe(false);
        mockFetch
            .mockResolvedValueOnce(first)
            .mockResolvedValueOnce(second);

        const result = await getPreview("https://example.com/");

        expect(result.fallbackReason).toBe("fetch_error");
        expect(mockGetPreviewFromContent).not.toHaveBeenCalled();
    });

    test("rejects URL credentials (422)", async () => {
        await expect(getPreview("https://user:pass@example.com/")).rejects.toThrow(InvalidError);
        expect(mockFetch).not.toHaveBeenCalled();
    });

    test("rejects non-default ports (422)", async () => {
        await expect(getPreview("https://example.com:8443/")).rejects.toThrow(InvalidError);
        expect(mockFetch).not.toHaveBeenCalled();
    });

    test("rejects non-https URLs (422)", async () => {
        await expect(getPreview("http://example.com/page")).rejects.toThrow(InvalidError);
        expect(mockFetch).not.toHaveBeenCalled();
    });

    test("rejects malformed URLs (422)", async () => {
        await expect(getPreview("not a url")).rejects.toThrow(InvalidError);
        expect(mockFetch).not.toHaveBeenCalled();
    });

    test("rejects hosts resolving to private addresses — SSRF guard (403)", async () => {
        mockLookup.mockImplementation((hostname, options, cb) =>
            cb(null, [{ address: "10.0.0.8", family: 4 }]));

        await expect(getPreview("https://internal.example.com/")).rejects.toThrow(ForbiddenError);
        expect(mockFetch).not.toHaveBeenCalled();
    });

    test("rejects a host when any resolved address is private", async () => {
        mockLookup.mockImplementation((hostname, options, cb) => cb(null, [
            { address: "93.184.216.34", family: 4 },
            { address: "127.0.0.1", family: 4 },
        ]));

        await expect(getPreview("https://example.com/")).rejects.toThrow(ForbiddenError);
        expect(mockFetch).not.toHaveBeenCalled();
    });

    test("rejects unresolvable hosts (422)", async () => {
        mockLookup.mockImplementation((hostname, options, cb) => cb(new Error("ENOTFOUND")));

        await expect(getPreview("https://does-not-exist.example.com/")).rejects.toThrow(InvalidError);
        expect(mockFetch).not.toHaveBeenCalled();
    });
});
