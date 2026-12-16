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
import type { NormalizedExtendedVirtualCoin } from "../../wallet/vtxo";
import { segwitProgram } from "../../script/executor/executorTemplate";
import type { IExecutorManager } from "../../wallet/executor";

export const COLLAB_EXIT_RAIL = "collab-exit";

/** The executor's bound (`maxFeeRounds`): fewer would refuse a fee it can price. */
const MAX_FEE_ROUNDS = 32;

type CollabExitExecutor = Pick<IExecutorManager, "supportsCollabExit" | "registerCollabExit">;

function segwitScript(address: string): Uint8Array | undefined {
    try {
        const script = offboardDestinationScript(address);
        return segwitProgram(script) ? script : undefined;
    } catch {
        return undefined;
    }
}

/**
 * When the funded contract's coin expires: with its earliest input. Unselected, that is the
 * wallet's earliest-expiring spendable coin, which generic selection spends first.
 */
async function fundingExpiry(
    wallet: RouterContext["wallet"],
    selected: NormalizedExtendedVirtualCoin[] | undefined,
): Promise<Date | undefined> {
    const coins =
        selected ??
        (await wallet.getSpendableVtxos({
            withRecoverable: false,
            genericallySpendableOnly: true,
        }));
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
 * own fee leaves, up to twice the quote: the recipient gets exactly `quote.amount` only when the
 * executor charges the quoted fee.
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
        available: async (req) => {
            if (assetsOf(req).length > 0) return false;
            const address = btcTarget(req.raw);
            if (address === undefined || !segwitScript(address)) return false;
            const amount = tryResolveSendAmount(req.raw, req.amount);
            if (amount === undefined || amount < DUST_AMOUNT) return false;
            const executor = await deps.executor();
            return executor !== undefined && (await executor.supportsCollabExit());
        },
        quote: async (req, ctx: RouterContext) => {
            assertNoAssets(COLLAB_EXIT_RAIL, req);
            const address = btcTarget(req.raw)!;
            const script = segwitScript(address);
            if (!script) throw new Error(`${COLLAB_EXIT_RAIL}: ${address} is not a segwit address`);
            const amount = resolveSendAmount(COLLAB_EXIT_RAIL, req.raw, req.amount);
            const executor = await deps.executor();
            if (!executor) throw new Error(`${COLLAB_EXIT_RAIL}: the wallet has no executor`);
            const selectedVtxos = selectionOf(req);
            const fee = exitFee(
                await deps.feeInfo(),
                amount,
                script,
                await fundingExpiry(ctx.wallet, selectedVtxos),
            );
            return {
                railId: COLLAB_EXIT_RAIL,
                amount,
                fee,
                total: amount + fee,
                send: async () =>
                    makeHandle(COLLAB_EXIT_RAIL, async (emit) => {
                        const { address: contract } = await executor.registerCollabExit(address, {
                            maxFee: fee * 2,
                        });
                        const funding = amount + fee;
                        const txid = selectedVtxos
                            ? await ctx.wallet.send({
                                  recipients: [{ address: contract, amount: funding }],
                                  selectedVtxos,
                              })
                            : await ctx.wallet.send({ address: contract, amount: funding });
                        const result = { railId: COLLAB_EXIT_RAIL, txid };
                        emit({ status: "sent", result });
                        return result;
                    }),
            };
        },
    };
}
