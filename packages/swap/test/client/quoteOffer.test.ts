import { describe, expect, it } from "vitest";
import type { DiscoveredMarket, OfferPlan } from "@arkade-os/solver-discovery";
import { QuoteVerificationFailed } from "../../src/client/errors";
import { verifyPlanLegs } from "../../src/client/quoteOffer";
import { USD_ASSET_ID, spotCard } from "./fixtures";

const ARKADE_BTC = {
    corridor: "arkade",
    assetId: "btc",
    marketId: "arkade:regtest/slip44:1",
} as const;
const ARKADE_USD = {
    corridor: "arkade",
    assetId: USD_ASSET_ID,
    marketId: `arkade:regtest/asset:${USD_ASSET_ID}`,
} as const;

const legs = { give: ARKADE_BTC, take: ARKADE_USD };
const planOf = (market: DiscoveredMarket) => ({ give: "base", market }) as unknown as OfferPlan;

describe("verifyPlanLegs", () => {
    it("accepts a plan whose card carries canonical CAIP-19 leg ids", () => {
        const canonical = {
            ...spotCard,
            base_asset: { ...spotCard.base_asset, caip19_id: ARKADE_BTC.marketId },
            quote_asset: { ...spotCard.quote_asset, caip19_id: ARKADE_USD.marketId },
        };
        expect(() => verifyPlanLegs(planOf(canonical), legs, "base")).not.toThrow();
    });

    it("refuses a plan that prices legs nobody asked for", () => {
        const other = {
            corridor: "arkade",
            assetId: "ff".repeat(34),
            marketId: `arkade:regtest/asset:${"ff".repeat(34)}`,
        } as const;
        expect(() =>
            verifyPlanLegs(planOf(spotCard), { give: ARKADE_BTC, take: other }, "base"),
        ).toThrow(QuoteVerificationFailed);
    });
});
