import type { Asset, IWallet, NormalizedExtendedVirtualCoin, Recipient } from "../index";

export type PaymentStatus = "pending" | "sent" | "settled" | "failed";

export interface RouteResult {
    railId: string;
    txid?: string;
    preimage?: string;
    swapId?: string;
    /** The contract the payment funded, on a rail that pays through one (`collab-exit`). Store it
     *  with {@link txid} to ask after a restart. */
    contractAddress?: string;
}

/** An in-flight payment. Observe it — its outcome may also arrive out-of-band
 *  (swap monitor / webhook) and surface as a tx in the wallet's history. */
export interface PaymentHandle {
    readonly id: string;
    readonly status: PaymentStatus;
    /** Progress stream; returns an unsubscribe fn. Replays the latest update.
     *  A terminal `"failed"` update carries the rejection in `error` (for swap rails
     *  a `SwapError` whose `isRefundable`/`pendingSwap` drive recovery). */
    subscribe(
        fn: (u: { status: PaymentStatus; result?: RouteResult; error?: unknown }) => void,
    ): () => void;
    /** OPTIONAL await — resolves on a terminal result, rejects on the timeout.
     *  Fire-and-forget rails may never resolve it; that is allowed. */
    settled(opts?: { timeoutMs?: number }): Promise<RouteResult>;
}

/**
 * A priced route. The amounts are **receiver-exact** on every rail, so options rank on cost and
 * rails swap without changing what the recipient gets. Rails whose primitive *deducts* its fee
 * (collaborative exit) gross the amount up; a rail that can't (it doesn't choose the fee) flags
 * it via `claimFeeDeductedFromPayout`. `collab-exit` is the exception: the executor takes its
 * actual fee out of the funded `total`, up to twice `fee` or `fee` + 500 sats, whichever is more
 * (never so much that the payout falls under the operator's minimum), so the recipient gets
 * `amount` only when the executor charges the quoted fee, and `minAmount` at worst.
 *
 * `fee` is an estimate where cost is fixed later: the collaborative exit omits per-input intent
 * fees unless {@link PaymentRequest.selectedVtxos} is named. A display/ranking figure, not a
 * guarantee.
 */
export interface RouteQuote {
    railId: string;
    /** Sats delivered to the recipient. */
    amount: number;
    /** The least the recipient can get, set by a rail whose payout can fall under {@link amount}. */
    minAmount?: number;
    /** Sats charged on top of {@link amount}; an estimate where the cost is fixed later. */
    fee: number;
    /** `amount + fee` — what leaves the wallet. */
    total: number;
    /**
     * Unix seconds after which the counterparty stops honouring this quote. Absent means "no
     * check possible" (rails without a counterparty), not "never expires"; {@link send} may
     * still refuse, since swap rails re-check validity at spend time.
     */
    validUntil?: number;
    /**
     * @experimental The asset shape is provisional, expected to converge with the v2 swap
     * client's `give`/`take`/`amountOn` over `AssetRef` in v0.5; not stable 0.4.x API.
     *
     * The asset view; absent means BTC only. `amount` stays the sats carrier, not zero. On a
     * cross-asset route `delivered`/`spent` are different assets, so the purchase price lands in
     * `fee`; prefer `assets.spent` for a cost display.
     */
    assets?: {
        delivered: Asset;
        spent: Asset;
    };
    /** Execute. Returns an observable handle, never a bare result. */
    send(): Promise<PaymentHandle>;
    meta?: Record<string, unknown>;
}

export interface RouterPreferences {
    /** Ordered rail ids; first matching+available wins. Default ships in the factory. */
    priority?: string[];
    disabled?: string[];
    caps?: Record<string, unknown>;
    /** route() behaviour when >1 option survives ranking. Default "first". */
    tieBreak?: "first" | "require-choice";
}

export interface RouterContext {
    /** A rail needing more than this takes it as a constructor dep, rather than
     *  narrowing the context every other rail shares. */
    wallet: IWallet;
    /** Loosely typed in core to avoid a dependency on boltz-swap; swap rails cast it. */
    swaps?: unknown;
    prefs: RouterPreferences;
}

/** Mirrors {@link Recipient}: an Arkade address is the same string for BTC and
 *  for an asset, so the AMOUNT names the asset, never the target. */
export interface PaymentRequest {
    /** Raw target: bare address/invoice, or a BIP21 URI. */
    raw: string;
    /** Explicit sats; supplements/overrides any amount encoded in `raw`. */
    amount?: number;
    /** @experimental — provisional, see {@link RouteQuote.assets}.
     *
     *  Additive: an asset transfer also moves sats, so a 500 USDX request
     *  legitimately has both. A rail that cannot deliver assets must REFUSE. */
    assets?: Asset[];
    /**
     * Spend exactly these (normalized) virtual outputs, as {@link SendParams.selectedVtxos}:
     * ungated like `settle({ inputs })`, and a shortfall is an error, not a top-up. Only rails
     * spending the wallet's own coins (`ark`, `ark-asset`, `onchain`, `collab-exit`) can honour
     * it; counterparty-funded rails must REFUSE, not ignore it.
     */
    selectedVtxos?: NormalizedExtendedVirtualCoin[];
}

/** A payment rail — registered by id, mirrors the ActivityRegistry resolver shape. */
export interface PaymentRail {
    id: string;
    /** Classification only — amount-blind; takes the request for uniformity. */
    match(req: PaymentRequest, ctx: RouterContext): boolean;
    /** Availability gate — where a rail drops itself for an out-of-limits amount. */
    available?(req: PaymentRequest, ctx: RouterContext): boolean | Promise<boolean>;
    quote(req: PaymentRequest, ctx: RouterContext): Promise<RouteQuote>;
}

export interface PaymentOption {
    railId: string;
    /** Lazy — resolves fee/amount + prepares execution only when called. The
     *  amount is fixed by the request, so this is no-arg. */
    quote(): Promise<RouteQuote>;
}
