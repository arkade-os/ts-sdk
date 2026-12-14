// Offer quoting: human amounts in, human amounts out.
//
// `planOffer` ties the pieces together for a client that wants to fund an
// Arkade offer from either side: either "I will deposit this much" or "I want to
// receive this much". `quoteOffer` only adds the price-feed fetch so the output
// is ready for createOffer/funding code.

import {
    DEFAULT_CORRIDOR,
    assetIdOf,
    isAmount,
    isSameAssetMarket,
    legacyAssetId,
    marketCorridor,
    type AssetInfo,
    type Market,
    type Side,
    type SolverFee,
} from "./types.ts";
import {
    DEFAULT_SAFETY_BPS,
    computeWantAmount,
    deriveAtomicPrice,
    flatInReceivedUnits,
    otherSide,
    sideLimits,
    type Rational,
} from "./pricing.ts";
import { toAtomic, fromAtomic, displayPriceString } from "./assets.ts";
import { fetchFeedValue, type FetchFeedOptions } from "./feed.ts";

export interface OfferAmount {
    asset: AssetInfo;
    atomic: bigint;
    display: string;
}

/**
 * The size-limit check for a plan: applied to the side the maker receives (the
 * opposite of `plan.give`). The checked amount (and its asset) is the plan's
 * `receive`.
 */
export interface OfferPlanLimits {
    /** Bounds for the receive side; null when it is disabled (max = "0") — the market cannot pay it out. */
    min: OfferAmount | null;
    max: OfferAmount | null;
    /** Whether the received amount sits within [min, max]. Always false when the side is disabled. */
    withinLimits: boolean;
}

export interface OfferPlan {
    market: Market;
    /** The side the maker gives; the maker receives the other side. */
    give: Side;
    /** What the maker sends. */
    deposit: OfferAmount;
    /** What the maker receives (the want amount to request in the offer). */
    receive: OfferAmount;
    /** Atomic price used (quote-atomic per base-atomic). */
    price: Rational;
    /** Human price (quote-display per base-display) at 8 decimals. */
    priceDisplay: string;
    safetyBps: number;
    /** The market's size limits for the received side. */
    limits: OfferPlanLimits;
}

type AmountValue = string | number | bigint;

type OfferAmountInput =
    | {
          /** Amount to give: a display string/number (converted via the asset's decimals) or bigint atomic units. */
          giveAmount: AmountValue;
          wantAmount?: never;
      }
    | {
          giveAmount?: never;
          /** Amount to receive: a display string/number (converted via the asset's decimals) or bigint atomic units. */
          wantAmount: AmountValue;
      };

type ResolvedOfferAmount =
    | { kind: "give"; value: AmountValue }
    | { kind: "want"; value: AmountValue };

export type PlanOfferInput = {
    market: Market;
    /** Which side the maker deposits. */
    give: Side;
    /**
     * Raw value already read from the market's `price_feed`. Required for a
     * cross-asset market; ignored (and omissible) on a same-asset corridor
     * market, whose price is identically 1.
     */
    feedValue?: string | number;
    safetyBps?: number;
    /** The Service's dust. Required where a carrier charge is declared; omitting it otherwise under-asks. */
    carrierSats?: bigint;
} & OfferAmountInput;

// Not LEGACY_ASSET_ID, which also matches "btc".
const LEGACY_ISSUANCE_ID = /^[0-9a-f]{68}$/;

function isAssetLeg(asset: AssetInfo | undefined): boolean {
    const id = assetIdOf(asset) ?? "";
    return id.includes("/asset:") || LEGACY_ISSUANCE_ID.test(id);
}

function settlesInSats(asset: AssetInfo): boolean {
    const id = assetIdOf(asset);
    return id === "btc" || legacyAssetId(id) === "btc";
}

/** Only the ARKADE rail has a carrier: the namespace halves are orthogonal, so
 * `bolt11:…/asset:…` is a real market and an asset id alone does not imply one. */
function ridesOnCarrier(market: Market, side: Side): boolean {
    const asset = side === "base" ? market.base_asset : market.quote_asset;
    return marketCorridor(market, side) === DEFAULT_CORRIDOR && isAssetLeg(asset);
}

function amount(asset: AssetInfo, atomic: bigint): OfferAmount {
    return {
        asset,
        atomic,
        display: fromAtomic(atomic, asset.decimals),
    };
}

function inputAmount(value: AmountValue, decimals: number): bigint {
    if (typeof value !== "bigint") return toAtomic(value, decimals);
    if (value < 0n) throw new Error(`amount must be non-negative, got ${value}`);
    return value;
}

function resolveOfferAmount(input: {
    giveAmount?: AmountValue;
    wantAmount?: AmountValue;
}): ResolvedOfferAmount {
    if (input.giveAmount !== undefined) {
        if (input.wantAmount !== undefined)
            throw new Error("pass exactly one of giveAmount or wantAmount");
        return { kind: "give", value: input.giveAmount };
    }
    if (input.wantAmount !== undefined) return { kind: "want", value: input.wantAmount };
    throw new Error("pass exactly one of giveAmount or wantAmount");
}

function solverFlatDeposit(fee: SolverFee | undefined, give: Side): bigint {
    const raw = fee?.[give]?.flat;
    if (raw === undefined) return 0n;
    if (!isAmount(raw))
        throw new Error(`solver_fee.${give}.flat must be a canonical decimal-string amount`);
    return BigInt(raw);
}

function solverFeeBps(market: Market, give: Side): number {
    const bps = market.solver_fee?.[give]?.bps;
    return typeof bps === "number" ? bps : market.fee_bps;
}

function ceilDiv(num: bigint, den: bigint): bigint {
    if (den <= 0n) throw new Error("cannot divide by a non-positive denominator");
    return num === 0n ? 0n : (num + den - 1n) / den;
}

function depositForWant(input: {
    wantAmount: bigint;
    give: Side;
    price: Rational;
    feeBps: number;
    safetyBps: number;
    feeFlat: bigint;
    depositCharges: bigint;
}): bigint {
    // Wanting nothing costs nothing, whatever the fees are — and this must come
    // before the flat fee is added below, or asking for zero would quote the
    // flat fee's worth of deposit. computeWantAmount clamps a zero receive to
    // 0n, so anything else here would not be its inverse.
    if (input.wantAmount === 0n) return 0n;
    const netBps = 10000 - input.feeBps - input.safetyBps;
    if (netBps <= 0) {
        throw new Error("cannot satisfy wantAmount when fee_bps + safetyBps is >= 100%");
    }
    const net = BigInt(netBps);
    // The inverse of computeWantAmount, which subtracts the flat fee AFTER
    // applying the spread — so it goes back on before dividing, in the same
    // received-side units, via the shared conversion so the two cannot drift.
    const gross = input.wantAmount + flatInReceivedUnits(input.feeFlat, input.give, input.price);
    // computeWantAmount rounds twice, so this inverts each step separately: ONE
    // combined division is a different number, and the one that under-funds.
    const mid = ceilDiv(gross * 10000n, net);
    const netDeposit =
        input.give === "base"
            ? ceilDiv(mid * input.price.den, input.price.num)
            : ceilDiv(mid * input.price.num, input.price.den);
    // Off before the spread, so back on after the divisions, not inside `gross`.
    return netDeposit + input.depositCharges;
}

/**
 * Build a fully-resolved offer plan from an already-fetched feed value. Pure and
 * synchronous. `give: "base"` deposits the base asset and receives the quote;
 * `give: "quote"` is the reverse (priced with 1/P). The size-limit check runs
 * on the received side — the side the solver must pay out — so a market whose
 * receive side is disabled (max = "0") reports `limits.min/max: null`.
 *
 * A same-asset corridor market prices at exactly 1 atomic/atomic with no feed
 * involved; the plan concedes `fee_bps + safetyBps` as usual. For such RFQ
 * markets the plan is a pre-quote estimate — the binding amounts arrive in the
 * solver's quote, negotiated over the card's transports.
 */
export function planOffer(input: PlanOfferInput): OfferPlan {
    const { market, give } = input;
    const base = market.base_asset;
    const quote = market.quote_asset;
    // Fail fast with the field's name: on an unvalidated market a missing or
    // non-integer decimals would otherwise surface deep in the BigInt math as an
    // opaque "Cannot convert undefined to a BigInt".
    for (const key of ["base_asset", "quote_asset"] as const) {
        const d = market[key]?.decimals;
        if (typeof d !== "number" || !Number.isInteger(d) || d < 0) {
            throw new Error(`${key}.decimals must be a non-negative integer`);
        }
    }
    // Absent is the common case and means none. Present-but-malformed throws
    // rather than reading as zero: a fee that silently becomes 0 understates the
    // price, which is the one direction this must never fail in.
    if (market.fee_flat !== undefined && !isAmount(market.fee_flat)) {
        throw new Error("fee_flat must be a canonical decimal-string amount");
    }
    // Superseded, never summed — see `Market.solver_fee`.
    const feeFlat =
        market.solver_fee !== undefined || market.fee_flat === undefined
            ? 0n
            : BigInt(market.fee_flat);
    const depositAsset = give === "base" ? base : quote;
    const receiveAsset = give === "base" ? quote : base;
    // Off the DEPOSIT before the spread; an asset on both legs cancels the carrier.
    const carrierDue =
        market.charges_delivered_carrier === true &&
        ridesOnCarrier(market, otherSide(give)) &&
        !ridesOnCarrier(market, give);
    // Skipping the charge would under-deposit, as below.
    if (carrierDue && !settlesInSats(depositAsset)) {
        throw new Error(
            "this market charges for the delivered carrier in sats, and this deposit does not settle in sats",
        );
    }
    // Defaulting to zero here would under-deposit and get the offer refused after
    // it is funded on chain — the one failure this field exists to prevent.
    if (carrierDue && input.carrierSats === undefined) {
        throw new Error(
            "this market charges for the delivered carrier: pass carrierSats (the Service's dust)",
        );
    }
    // Negative would invert both uses — inflating the payout as a charge, shrinking
    // it as a return. The solver refuses it outright; so does this.
    if (input.carrierSats !== undefined && input.carrierSats < 0n) {
        throw new Error(`carrierSats must not be negative, got ${input.carrierSats}`);
    }
    const carrierCharged = carrierDue ? input.carrierSats! : 0n;
    const depositCharges = solverFlatDeposit(market.solver_fee, give) + carrierCharged;
    // Unconditional, and absent carrierSats only under-asks, which the solver
    // accepts — so unlike the charge this does not throw.
    const carrierReturned =
        ridesOnCarrier(market, give) && settlesInSats(receiveAsset)
            ? (input.carrierSats ?? 0n)
            : 0n;
    const safetyBps = input.safetyBps ?? DEFAULT_SAFETY_BPS;
    let price: Rational;
    if (isSameAssetMarket(market)) {
        price = { num: 1n, den: 1n };
    } else {
        if (input.feedValue === undefined || typeof market.price_decimals !== "number") {
            throw new Error("a cross-asset market needs feedValue and price_decimals to price");
        }
        price = deriveAtomicPrice(input.feedValue, { price_decimals: market.price_decimals });
    }
    const offerAmount = resolveOfferAmount(input);

    let depositAtomic: bigint;
    let receiveAtomic: bigint;

    if (offerAmount.kind === "give") {
        depositAtomic = inputAmount(offerAmount.value, depositAsset.decimals);
        receiveAtomic =
            computeWantAmount({
                deposit: depositAtomic,
                give,
                price,
                feeBps: solverFeeBps(market, give),
                safetyBps,
                feeFlat,
                depositCharges,
            }) + (depositAtomic > 0n ? carrierReturned : 0n);
    } else {
        receiveAtomic = inputAmount(offerAmount.value, receiveAsset.decimals);
        // Taken back off before inverting, since the forward direction added it last.
        const priced = receiveAtomic > carrierReturned ? receiveAtomic - carrierReturned : 0n;
        depositAtomic = depositForWant({
            wantAmount: priced,
            give,
            price,
            feeBps: solverFeeBps(market, give),
            safetyBps,
            feeFlat,
            depositCharges,
        });
        // The carrier covers this want, but it only comes back on a deposit it rode in on.
        if (depositAtomic === 0n && receiveAtomic > 0n) depositAtomic = 1n;
    }

    const priceDisplay = displayPriceString(price, {
        baseDecimals: base.decimals,
        quoteDecimals: quote.decimals,
    });

    const bounds = sideLimits(market, otherSide(give));
    return {
        market,
        give,
        deposit: amount(depositAsset, depositAtomic),
        receive: amount(receiveAsset, receiveAtomic),
        price,
        priceDisplay,
        safetyBps,
        limits: {
            min: bounds && amount(receiveAsset, bounds.min),
            max: bounds && amount(receiveAsset, bounds.max),
            withinLimits:
                bounds !== null && receiveAtomic >= bounds.min && receiveAtomic <= bounds.max,
        },
    };
}

export type QuoteOfferOptions = FetchFeedOptions & {
    give: Side;
    safetyBps?: number;
    /** Required on a market declaring `charges_delivered_carrier`, which `planOffer` refuses to price without. */
    carrierSats?: bigint;
} & OfferAmountInput;

/**
 * Fetch the market's advertised `price_feed`, then build an offer plan. This
 * quotes an offer; it does not submit or fund anything. A same-asset corridor
 * market advertises no feed and prices at exactly 1, so nothing is fetched.
 */
export async function quoteOffer(market: Market, opts: QuoteOfferOptions): Promise<OfferPlan> {
    const offerAmount = resolveOfferAmount(opts);
    let feedValue: string | number | undefined;
    if (!isSameAssetMarket(market)) {
        if (market.price_feed === undefined || market.price_feed_schema === undefined) {
            throw new Error("cross-asset market advertises no price feed");
        }
        feedValue = await fetchFeedValue(market.price_feed, market.price_feed_schema, opts);
    }
    if (offerAmount.kind === "give") {
        return planOffer({
            market,
            give: opts.give,
            carrierSats: opts.carrierSats,
            giveAmount: offerAmount.value,
            feedValue,
            safetyBps: opts.safetyBps,
        });
    }
    return planOffer({
        market,
        give: opts.give,
        carrierSats: opts.carrierSats,
        wantAmount: offerAmount.value,
        feedValue,
        safetyBps: opts.safetyBps,
    });
}
