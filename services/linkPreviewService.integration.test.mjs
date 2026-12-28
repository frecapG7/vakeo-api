import { jest } from "@jest/globals";
import { getPreview } from "./linkPreviewService.mjs";

// Real network tests are opt-in because third-party availability and anti-bot
// responses vary. They validate the contract, not guaranteed enrichment.
const describeIntegration = process.env.RUN_LINK_PREVIEW_INTEGRATION === "1"
    ? describe
    : describe.skip;

const SITES = [
    {
        provider: "booking",
        url: "https://www.booking.com/hotel/fr/le-cosy",
        fallbackTitle: "Booking.com",
    },
    {
        provider: "airbnb",
        url: "https://www.airbnb.fr/s/Paris--France/homes",
        fallbackTitle: "Airbnb",
    },
    {
        provider: "tricount",
        url: "https://www.tricount.com/",
        fallbackTitle: "Tricount",
    },
    {
        provider: "tricount",
        url: "https://www.tricount.com/__link-preview-missing__",
        fallbackTitle: "Tricount",
        expectHomeFallback: true,
    },
    {
        provider: "easyjet",
        url: "https://www.easyjet.com/",
        fallbackTitle: "easyJet",
    },
];

jest.setTimeout(120000);

describeIntegration("getPreview real-site integration (opt-in)", () => {
    test.each(SITES)("$provider — $url", async ({ provider, url, fallbackTitle, expectHomeFallback = false }) => {
        const result = await getPreview(url);
        console.info(`[integration] ${provider}: fallback=${result.data.fallback}, reason=${result.data.fallbackReason ?? "none"}, metadataUrl=${result.data.metadataUrl}, title=${JSON.stringify(result.data.title)}`);

        expect(result.success).toBe(true);
        expect(result.data.provider).toBe(provider);
        expect(result.data.fallback).toEqual(expect.any(Boolean));
        expect(result.data.url).toBe(url);
        expect(new URL(result.data.url).protocol).toBe("https:");
        expect(result.data.siteUrl).toBe(`${new URL(url).origin}/`);
        expect(result.data).toHaveProperty("metadataUrl");

        if (expectHomeFallback) {
            expect(result.data.fallback).toBe(true);
            expect(result.data.url).toBe(url);
            expect(new URL(result.data.metadataUrl).origin).toBe(new URL(result.data.siteUrl).origin);
        }

        if (result.data.fallback) {
            expect(result.data.url).toBe(url);
            expect(["bot_blocked", "fetch_error"]).toContain(result.data.fallbackReason);

            if (result.data.metadataUrl !== null) {
                expect(new URL(result.data.metadataUrl).protocol).toBe("https:");
                expect(result.data.title).toEqual(expect.any(String));
                expect(result.data.title.length).toBeGreaterThan(0);
                return;
            }

            expect(result.data.title).toBe(fallbackTitle);
            expect(result.data.description).toEqual(expect.any(String));
            expect(result.data.description.length).toBeGreaterThan(0);
            expect(result.data.image).toBeNull();
            expect(result.data.icon).toBeNull();
            return;
        }

        expect(result.data.fallbackReason).toBeNull();
        expect(result.data.metadataUrl).toEqual(expect.any(String));
        expect(result.data.title).toEqual(expect.any(String));
        expect(result.data.title.length).toBeGreaterThan(0);
    });
});
