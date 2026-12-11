import {
    assetIdOf,
    computeWantAmount,
    marketLegKey,
    quoteOffer,
    type DiscoveredMarket,
    type OfferPlan,
    type Side,
    type QuoteOfferOptions,
} from "@arkade-os/solver-discovery";
import { makeCachedFeedFetch } from "../markets";
import type { DiscoveryLeg } from "./aliases";
import { QuoteVerificationFailed } from "./errors";
import type { SwapPolicy } from "./policy";
import { SolverUnavailable } from "../transportErrors";

export const FEED_TTL_MS = 30_000;

export interface FeedFetch {
    readonly fetch: typeof fetch;
}

export const feedFetch = (base: typeof fetch = fetch): FeedFetch => ({
    fetch: makeCachedFeedFetch(FEED_TTL_MS, base),
});

export const quoteAdvertisedPlan = (
    card: DiscoveredMarket,
    options: QuoteOfferOptions,
    policy?: SwapPolicy,
): Promise<OfferPlan> =>
    quoteOffer(card, options).catch((cause: unknown) => {
        const cancelled =
            options.signal?.aborted ||
            (cause !== null &&
                typeof cause === "object" &&
                "name" in cause &&
                cause.name === "AbortError");
        if (policy?.solverRouting === undefined || cancelled) throw cause;
        throw new SolverUnavailable("The solver's advertised price is unavailable", { cause });
    });

/**
 * The spread in take-leg units, where it is exact (give units would need a division by price): what
 * the deposit would buy at the feed price with no fee, minus what the trader is actually paid out.
 *
 * `carrierSats` is what an asset deposit carried to the filler, netted off a BTC payout: a payout
 * that returns it charges nothing for it, and one that does not shows it as fee.
 * `chargedCarrierSats` is what a BTC deposit paid for the carrier delivered with an asset payout.
 * It buys that carrier, not the asset, so it comes off the deposit before the fair conversion.
 */
export const feedSpread = (
    plan: OfferPlan,
    take: bigint,
    carrierSats = 0n,
    chargedCarrierSats = 0n,
): bigint => {
    const fair = computeWantAmount({
        deposit: plan.deposit.atomic,
        give: plan.give,
        price: plan.price,
        feeBps: 0,
        safetyBps: 0,
        depositCharges: chargedCarrierSats,
    });
    const spread = fair + carrierSats - take;
    return spread > 0n ? spread : 0n;
};

/** Whether the plan charged a BTC deposit for the delivered carrier: it does so only where it reads
 * the payout as an asset, which it knows by the CAIP-19 `/asset:` id alone. */
export const chargesCarrier = (plan: OfferPlan): boolean =>
    plan.market.charges_delivered_carrier === true &&
    (assetIdOf(plan.receive.asset) ?? "").includes("/asset:");

/**
 * The plan prices the legs that were asked for, in the orientation asked for.
 *
 * Compared through `marketLegKey` rather than the raw `AssetInfo.id`, because a
 * card spells its sides two ways and both reach here: the canonical CAIP-19 id
 * a current registry publishes, and the legacy `"btc"`-or-68-hex form an older
 * card carries beside a `*_corridor` field. That helper normalises the second
 * into `<corridor>:<id>` and leaves the first alone, which is exactly the pair
 * of spellings `eligibleMarkets` already selects by — so this check accepts the
 * cards the routing read accepted, instead of refusing a canonical one as a
 * pair mismatch it never was.
 */
export const verifyPlanLegs = (
    plan: OfferPlan,
    legs: { give: DiscoveryLeg; take: DiscoveryLeg },
    give: Side,
): void => {
    const take: Side = give === "base" ? "quote" : "base";
    const spelled = (side: Side): string => marketLegKey(plan.market, side);
    const names = (side: Side, leg: DiscoveryLeg): boolean =>
        spelled(side) === leg.marketId || spelled(side) === `${leg.corridor}:${leg.assetId}`;
    if (plan.give !== give || !names(give, legs.give) || !names(take, legs.take)) {
        throw new QuoteVerificationFailed(
            "pair",
            `${legs.give.marketId}->${legs.take.marketId}`,
            `${spelled(give)}->${spelled(take)}`,
        );
    }
};
