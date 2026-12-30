import { jest } from "@jest/globals";
import psl from "psl";
import { getPreview } from "./linkPreviewService.mjs";

// Real network tests are opt-in because third-party availability and anti-bot
// responses vary. They validate the contract, not guaranteed enrichment.
// They are skipped by default and never run in CI. Run them manually with:
//   RUN_LINK_PREVIEW_INTEGRATION=1 npm test -- linkPreviewService.integration
const describeIntegration = process.env.RUN_LINK_PREVIEW_INTEGRATION === "1"
    ? describe
    : describe.skip;

const SITES = [
    {
        url: "https://www.booking.com/hotel/fr/le-cosy",
        fallbackTitle: "booking.com",
    },
    {
        url: "https://www.airbnb.fr/s/Paris--France/homes",
        fallbackTitle: "airbnb.fr",
    },
    {
        url: "https://www.tricount.com/",
        fallbackTitle: "tricount.com",
    },
    {
        url: "https://www.tricount.com/__link-preview-missing__",
        fallbackTitle: "tricount.com",
        expectHomeFallback: true,
    },
    {
        url: "https://www.easyjet.com/",
        fallbackTitle: "easyjet.com",
    },
];

jest.setTimeout(120000);

describeIntegration("getPreview real-site integration (opt-in)", () => {
    test.each(SITES)("$url", async ({ url, fallbackTitle, expectHomeFallback = false }) => {
        const result = await getPreview(url);
        console.info(`[integration] ${url}: fallback=${result.fallback}, reason=${result.fallbackReason ?? "none"}, metadataUrl=${result.metadataUrl}, title=${JSON.stringify(result.title)}`);

        expect(result).not.toHaveProperty("success");
        expect(result).not.toHaveProperty("data");
        expect(result).not.toHaveProperty("provider");
        expect(result.fallback).toEqual(expect.any(Boolean));
        expect(result.url).toBe(url);
        expect(new URL(result.url).protocol).toBe("https:");
        expect(result.siteUrl).toBe(`${new URL(url).origin}/`);
        expect(result).toHaveProperty("metadataUrl");

        if (expectHomeFallback && result.fallback && result.metadataUrl !== null) {
            const metadataDomain = psl.get(new URL(result.metadataUrl).hostname);
            const siteDomain = psl.get(new URL(result.siteUrl).hostname);
            expect(metadataDomain).toBe(siteDomain);
        }

        if (result.fallback) {
            expect(["bot_blocked", "fetch_error"]).toContain(result.fallbackReason);

            if (result.metadataUrl !== null) {
                expect(new URL(result.metadataUrl).protocol).toBe("https:");
                expect(result.title).toEqual(expect.any(String));
                expect(result.title.length).toBeGreaterThan(0);
                return;
            }

            expect(result.title).toBe(fallbackTitle);
            expect(result.description).toBeNull();
            expect(result.image).toBeNull();
            expect(result.icon).toBeNull();
            return;
        }

        expect(result.fallbackReason).toBeNull();
        expect(result.metadataUrl).toEqual(expect.any(String));
        expect(result.title).toEqual(expect.any(String));
        expect(result.title.length).toBeGreaterThan(0);
    });
});
