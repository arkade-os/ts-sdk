import { hex } from "@scure/base";
import type { PaymentRail, RouterContext } from "../types";
import { btcTarget } from "../targets";
import {
    assertNoAssets,
    assetsOf,
    resolveSendAmount,
    selectionOf,
    tryResolveSendAmount,
} from "../amount";
import { makeHandle } from "../handle";
import { Estimator } from "../../arkfee";
import type { FeeInfo } from "../../providers/ark";
import { offboardDestinationScript } from "../../wallet/ramps";
import { DUST_AMOUNT } from "../../wallet/utils";
import { canSpendOffchain, type NormalizedExtendedVirtualCoin } from "../../wallet/vtxo";
import { segwitProgram } from "../../script/executor/executorTemplate";
import type { IExecutorManager } from "../../wallet/executor";

export const COLLAB_EXIT_RAIL = "collab-exit";

/** The executor's bound (`maxFeeRounds`): fewer would refuse a fee it can price. */
const MAX_FEE_ROUNDS = 32;

/**
 * What the executor may charge above a quote of nothing, in sats: about one P2TR output (43 vB) at
 * 11 sat/vB. The payout absorbs a fee that moves before the batch, down to the operator's floor.
 */
const MIN_FEE_HEADROOM = 500;

type CollabExitExecutor = Pick<IExecutorManager, "supportsCollabExit" | "registerCollabExit">;

/** What the operator takes of the payout, as numbers; `-1` is no limit. */
interface PayoutLimits {
    minPayout: number;
    maxPayout: number;
    maxFunding: number;
}

async function payoutLimits(wallet: RouterContext["wallet"]): Promise<PayoutLimits> {
    const info = await wallet.getOperatorInfo();
    return {
        minPayout: Math.max(DUST_AMOUNT, Number(info.utxoMinAmount)),
        maxPayout: Number(info.utxoMaxAmount),
        maxFunding: Number(info.vtxoMaxAmount),
    };
}

/** Why the operator would refuse the exit of `amount`, or undefined. `fee` is known once priced. */
function limitViolation(limits: PayoutLimits, amount: number, fee?: number): string | undefined {
    if (amount < limits.minPayout) return `${amount} sats is under the ${limits.minPayout} minimum`;
    if (limits.maxPayout >= 0 && amount > limits.maxPayout) {
        return `${amount} sats is over the ${limits.maxPayout} maximum`;
    }
    if (fee !== undefined && limits.maxFunding >= 0 && amount + fee > limits.maxFunding) {
        return `${amount + fee} sats funded is over the ${limits.maxFunding} coin maximum`;
    }
    return undefined;
}

/**
 * Whether the wallet's onchain coins can pay `amount` to `address` now, with no batch: what
 * `Ramps.offboardExact` tries first. A wallet that cannot say, or whose answer fails, is taken as
 * unable, so the rail stays on offer as it was before the check.
 */
async function onchainCoinsCanPay(
    wallet: RouterContext["wallet"],
    address: string,
    amount: number,
): Promise<boolean> {
    if (!("canSendOnchain" in wallet) || typeof wallet.canSendOnchain !== "function") return false;
    try {
        return (await wallet.canSendOnchain({ outputs: [{ address, amount }] })) === true;
    } catch (e) {
        console.warn(`${COLLAB_EXIT_RAIL}: failed to ask whether onchain coins can pay`, e);
        return false;
    }
}

function segwitScript(address: string): Uint8Array | undefined {
    try {
        const script = offboardDestinationScript(address);
        return segwitProgram(script) ? script : undefined;
    } catch {
        return undefined;
    }
}

/** The coins `send` can fund the contract with: the named ones, else those it would pick from. */
async function fundingCoins(
    wallet: RouterContext["wallet"],
    selected: NormalizedExtendedVirtualCoin[] | undefined,
): Promise<NormalizedExtendedVirtualCoin[]> {
    if (selected) {
        const now = { timestamp: new Date() };
        return selected.every((coin) => canSpendOffchain(coin, now)) ? selected : [];
    }
    return wallet.getSpendableVtxos({ withRecoverable: false, genericallySpendableOnly: true });
}

/**
 * When the funded contract's coin expires: with its earliest input. Unselected, that is the
 * wallet's earliest-expiring spendable coin, which generic selection spends first.
 */
function fundingExpiry(coins: readonly NormalizedExtendedVirtualCoin[]): Date | undefined {
    let earliest: Date | undefined;
    for (const { expiresAt } of coins) {
        if (expiresAt && (!earliest || expiresAt < earliest)) earliest = expiresAt;
    }
    return earliest;
}

function exitFee(fees: FeeInfo, amount: number, script: Uint8Array, expiry?: Date): number {
    const estimator = new Estimator(fees?.intentFee ?? {});
    const output = estimator.evalOnchainOutput({
        amount: BigInt(amount),
        script: hex.encode(script),
    }).satoshis;
    const birth = new Date();
    let fee = output;
    for (let round = 0; round < MAX_FEE_ROUNDS; round++) {
        const next =
            output +
            estimator.evalOffchainInput({
                amount: BigInt(amount + fee),
                type: "vtxo",
                weight: 0,
                birth,
                expiry,
            }).satoshis;
        if (next === fee) return fee;
        fee = next;
    }
    throw new Error(`${COLLAB_EXIT_RAIL}: the exit fee does not converge`);
}

/**
 * On-chain BTC send through the executor's `collab_exit` template: the wallet funds a delegated
 * contract offchain and the executor exits it in its next batch, without the wallet online.
 *
 * The contract is funded with the amount plus the quoted fee and the executor pays out what its
 * own fee leaves. It may charge up to twice the quote, or the quote plus 500 sats when that is
 * more, and never so much that the payout falls under the operator's minimum: the recipient gets
 * exactly `quote.amount` only when the executor charges the quoted fee. The rail drops itself for
 * an amount the operator would not take as an onchain output, or fund as one coin, and for a send
 * that the wallet's onchain coins can pay at once, which the `onchain` rail then takes.
 *
 * Sends to one destination at one fee share a contract: the executor exits its coins one at a
 * time, so a second payment waits for the first one's batch.
 */
export function collabExitRail(deps: {
    feeInfo: () => Promise<FeeInfo>;
    executor: () => Promise<CollabExitExecutor | undefined>;
}): PaymentRail {
    if (typeof deps?.feeInfo !== "function" || typeof deps?.executor !== "function") {
        throw new Error(`${COLLAB_EXIT_RAIL} rail: feeInfo and executor sources are required`);
    }
    return {
        id: COLLAB_EXIT_RAIL,
        match: (req) => btcTarget(req.raw) !== undefined,
        available: async (req, ctx: RouterContext) => {
            if (assetsOf(req).length > 0) return false;
            const address = btcTarget(req.raw);
            const script = address === undefined ? undefined : segwitScript(address);
            if (!script) return false;
            const amount = tryResolveSendAmount(req.raw, req.amount);
            if (amount === undefined) return false;
            const executor = await deps.executor();
            if (!executor) return false;
            const limits = await payoutLimits(ctx.wallet);
            if (limitViolation(limits, amount)) return false;
            if (!(await executor.supportsCollabExit())) return false;
            const coins = await fundingCoins(ctx.wallet, selectionOf(req));
            const balance = coins.reduce((sum, coin) => sum + coin.value, 0);
            if (balance < amount) return false;
            const fee = exitFee(await deps.feeInfo(), amount, script, fundingExpiry(coins));
            if (balance < amount + fee || limitViolation(limits, amount, fee)) return false;
            // Last, as the dearest check: onchain coins that can pay at once leave it to `onchain`.
            return (
                selectionOf(req) !== undefined ||
                !(await onchainCoinsCanPay(ctx.wallet, address!, amount))
            );
        },
        quote: async (req, ctx: RouterContext) => {
            assertNoAssets(COLLAB_EXIT_RAIL, req);
            const address = btcTarget(req.raw)!;
            const script = segwitScript(address);
            if (!script) throw new Error(`${COLLAB_EXIT_RAIL}: ${address} is not a segwit address`);
            const amount = resolveSendAmount(COLLAB_EXIT_RAIL, req.raw, req.amount);
            const limits = await payoutLimits(ctx.wallet);
            const early = limitViolation(limits, amount);
            if (early) throw new Error(`${COLLAB_EXIT_RAIL}: ${early}`);
            const executor = await deps.executor();
            if (!executor) throw new Error(`${COLLAB_EXIT_RAIL}: the wallet has no executor`);
            const selectedVtxos = selectionOf(req);
            const fee = exitFee(
                await deps.feeInfo(),
                amount,
                script,
                fundingExpiry(selectedVtxos ?? (await fundingCoins(ctx.wallet, undefined))),
            );
            const late = limitViolation(limits, amount, fee);
            if (late) throw new Error(`${COLLAB_EXIT_RAIL}: ${late}`);
            const total = amount + fee;
            // `amount >= minPayout`, so the cap is never under the quoted fee
            const maxFee = Math.min(
                Math.max(fee * 2, MIN_FEE_HEADROOM),
                amount + fee - limits.minPayout,
            );
            return {
                railId: COLLAB_EXIT_RAIL,
                amount,
                fee,
                total,
                send: async () =>
                    makeHandle(COLLAB_EXIT_RAIL, async (emit) => {
                        const { address: contract } = await executor.registerCollabExit(address, {
                            maxFee,
                        });
                        const txid = selectedVtxos
                            ? await ctx.wallet.send({
                                  recipients: [{ address: contract, amount: total }],
                                  selectedVtxos,
                              })
                            : await ctx.wallet.send({ address: contract, amount: total });
                        const result = { railId: COLLAB_EXIT_RAIL, txid };
                        emit({ status: "sent", result });
                        return result;
                    }),
            };
        },
    };
}
