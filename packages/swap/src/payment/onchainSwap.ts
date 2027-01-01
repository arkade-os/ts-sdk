/**
 * `onchain-swap` — pay an L1 address out of an Arkade balance through a solver, via the v2 swap
 * client. Ranked ahead of core's `collab-exit` and `onchain` rails: an out-of-range request
 * drops this rail at `available()` and a collaborative exit wins with no error. The id is what
 * an app's `priority` array names, so it must stay `"onchain-swap"`.
 *
 * **The claim fee.** The L1 claim pays its miner fee out of the HTLC output. The client budgets
 * for it, so the rail asks for the exact payout: adding an estimate here would pay it to the
 * recipient on top.
 */
import type { PaymentRail, RouteQuote } from "@arkade-os/sdk";
import {
    RailUnavailableError,
    assertNoAssets,
    assertNoSelection,
    assetsOf,
    btcTarget,
    resolveSendAmount,
    selectionOf,
    tryResolveSendAmount,
} from "@arkade-os/sdk";
import { ONCHAIN_CLAIM_VSIZE, payoutDustForAddress } from "../onchainHtlc";
import { SwapRefusal } from "../rfq";
import { RFQ_CONTRACT_VERSION_UNSUPPORTED } from "../rfq-contract";
import type { QuoteInput } from "../client/quote";
import { SolverRoutesUnavailable } from "../client/solverRouting";
import {
    quoteMeta,
    railAvailable,
    receiverExact,
    swapHandle,
    type SwapRailClient,
} from "./swapRail";

export const ONCHAIN_SWAP_RAIL = "onchain-swap";

const refusedVersion = (error: unknown): boolean =>
    error instanceof SwapRefusal &&
    error.reason === "unsupported_payload" &&
    error.errorCode === RFQ_CONTRACT_VERSION_UNSUPPORTED;

/** Inputs of {@link claimFeeSats}. `onchainSwapRail` only validates the rate: the client's
 * `corridors.onchain` sets the fee it pays. */
export interface OnchainSwapRailDeps {
    /** Sat/vB. */
    readonly claimFeeRateSatVb: number;
    readonly claimVsize?: number;
}

/** A claim's fee, rounded up as the builder rounds it. `claimVsize` defaults to
 * {@link ONCHAIN_CLAIM_VSIZE}. */
export const claimFeeSats = (deps: OnchainSwapRailDeps): bigint =>
    BigInt(Math.ceil((deps.claimVsize ?? ONCHAIN_CLAIM_VSIZE) * deps.claimFeeRateSatVb));

/**
 * Register alongside core's rails, ranked ahead of `collab-exit` and `onchain`:
 * `["ark", "lightning", "onchain-swap", "collab-exit", "onchain"]`. See
 * {@link createSwapPaymentRouter}.
 * Without `onchainClaimFee`, quotes omit `meta.claimFeeSats` and `meta.htlcAmountSats`.
 * If every attempted solver refuses the contract version, the router can quote another rail.
 */
export function onchainSwapRail(client: SwapRailClient, deps: OnchainSwapRailDeps): PaymentRail {
    if (!Number.isFinite(deps.claimFeeRateSatVb) || deps.claimFeeRateSatVb <= 0) {
        throw new Error(
            `${ONCHAIN_SWAP_RAIL}: claimFeeRateSatVb must be positive, got ${deps.claimFeeRateSatVb}`,
        );
    }
    const inputFor = (address: string, amount: number): QuoteInput => ({
        to: address,
        amount: BigInt(amount),
        amountOn: "take",
    });

    return {
        id: ONCHAIN_SWAP_RAIL,
        match: (req) => btcTarget(req.raw) !== undefined,

        available: async (req) => {
            // BTC only: an Arkade asset has no L1 form, and paying the carrier sats delivers none.
            if (assetsOf(req).length > 0 || selectionOf(req) !== undefined) return false;
            const address = btcTarget(req.raw);
            if (address === undefined) return false;
            const dust = payoutDustForAddress(address);
            const amount = tryResolveSendAmount(req.raw, req.amount);
            if (dust === undefined || amount === undefined || BigInt(amount) < dust) return false;
            // The corridor validates the address's network, so a `tb1…` on mainnet drops here.
            return railAvailable(client, inputFor(address, amount));
        },

        quote: async (req): Promise<RouteQuote> => {
            const address = btcTarget(req.raw);
            if (address === undefined) {
                throw new Error(`${ONCHAIN_SWAP_RAIL}: the request carries no bitcoin address`);
            }
            assertNoAssets(ONCHAIN_SWAP_RAIL, req);
            assertNoSelection(ONCHAIN_SWAP_RAIL, req);
            const amount = resolveSendAmount(ONCHAIN_SWAP_RAIL, req.raw, req.amount);
            const dust = payoutDustForAddress(address);
            if (dust === undefined) {
                throw new Error(`${ONCHAIN_SWAP_RAIL}: unsupported Bitcoin destination`);
            }
            if (BigInt(amount) < dust) {
                throw new Error(
                    `${ONCHAIN_SWAP_RAIL}: a payout of ${amount} sat is under the ` +
                        `${dust} sat dust limit`,
                );
            }
            let quote;
            try {
                quote = await client.quote(inputFor(address, amount));
            } catch (error) {
                const declined =
                    error instanceof SolverRoutesUnavailable
                        ? error.attempts.length > 0 &&
                          error.attempts.every((attempt) => refusedVersion(attempt.error))
                        : refusedVersion(error);
                if (!declined) throw error;
                throw new RailUnavailableError("No solver accepted the Bitcoin HTLC version", {
                    cause: error,
                });
            }
            // The built-in client guarantees this; a custom `SwapRailClient` may not.
            if (quote.take.amount !== BigInt(amount)) {
                throw new Error(
                    `${ONCHAIN_SWAP_RAIL}: quoted a payout of ${quote.take.amount} sat, ` +
                        `not the ${amount} sat requested`,
                );
            }
            const amounts = receiverExact(ONCHAIN_SWAP_RAIL, {
                amount: quote.take.amount,
                fee: quote.fee.amount,
                total: quote.give.amount,
            });
            const claimFee = quote.onchainClaimFee;
            return {
                railId: ONCHAIN_SWAP_RAIL,
                ...amounts,
                meta: {
                    ...quoteMeta(quote),
                    ...(claimFee === undefined
                        ? {}
                        : {
                              claimFeeSats: Number(claimFee),
                              // What the solver locks on L1, before the claim's fee.
                              htlcAmountSats: Number(quote.take.amount + claimFee),
                          }),
                },
                send: () => swapHandle(ONCHAIN_SWAP_RAIL, client, quote),
            };
        },
    };
}
