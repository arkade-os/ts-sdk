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
import { meetsInputExpiryFloor } from "../../wallet/sendInputExpiry";
import type { InputExpiryFloor } from "../../wallet";
import { segwitProgram } from "../../script/executor/executorTemplate";
import type { CollabExitStatus, IExecutorManager } from "../../wallet/executor";
import { ArkAddress } from "../../script/address";

export const COLLAB_EXIT_RAIL = "collab-exit";

/** The executor's bound (`maxFeeRounds`): fewer would refuse a fee it can price. */
const MAX_FEE_ROUNDS = 32;

/** Sats the executor may charge over a quote of nothing: one P2TR output (43 vB) at ~11 sat/vB. */
const MIN_FEE_HEADROOM = 500;

/**
 * How long a funding coin must outlive the quote, in minutes: the wallet takes back a coin the
 * Executor has not exited after 60, its reclaim loop runs every 10, and 5 are margin. A coin that
 * lives that long can always be sent back offchain by a wallet that stays open.
 */
const FUNDING_EXPIRY_MARGIN_MINUTES = 60 + 10 + 5;

/** The floor of one quote: computed once, so the balance, the fee and the send agree on it. */
function fundingFloor(): InputExpiryFloor {
    const seconds = Math.floor(Date.now() / 1000) + FUNDING_EXPIRY_MARGIN_MINUTES * 60;
    return { kind: "time", value: BigInt(seconds) };
}

type CollabExitExecutor = Pick<
    IExecutorManager,
    "supportsCollabExit" | "registerCollabExit" | "collabExitStatus"
>;

/**
 * Why a collab-exit payment failed: the Executor did not exit the coin and the wallet took it
 * back, so the money is in the wallet and the recipient was not paid.
 */
export class CollabExitReturnedError extends Error {
    constructor(
        /** The transaction that took the coin back, when the wallet recorded it. */
        readonly txid?: string,
    ) {
        super(
            `${COLLAB_EXIT_RAIL}: the executor did not exit the coin; the wallet took it back` +
                (txid ? ` in ${txid}` : ""),
        );
        this.name = "CollabExitReturnedError";
    }
}

/**
 * How often a waiting payment reads its exit again whatever the events say: the contract's events
 * can stop for good. A wallet without an event stream has none, the pass that sends a coin back
 * also stops watching its contract, and a recovery's spend event can arrive before its txid is
 * recorded.
 */
const EXIT_REREAD_INTERVAL_MS = 60 * 1000;

/**
 * How many timed reads a payment gets: three hours of them, where the wallet takes the coin back
 * after one. Counted, not timed, so an app that was suspended does not come back to none left.
 */
const EXIT_REREADS = 3 * 60;

/**
 * Resolves with the exit's status once the Executor exits the coin `fundingTxid` paid to
 * `address`, and rejects with {@link CollabExitReturnedError} once the wallet takes it back. Reads
 * the status right after subscribing, in case the exit was faster, again on any event for the
 * contract and on `connection_reset`, and every minute for three hours. A read that fails is
 * logged and waits for the next one. Stops, and stays pending, if the wallet is disposed first.
 */
async function untilExitLands(
    wallet: RouterContext["wallet"],
    executor: CollabExitExecutor,
    address: string,
    fundingTxid: string,
): Promise<CollabExitStatus> {
    const script = hex.encode(ArkAddress.decode(address).pkScript);
    const manager = await wallet.getContractManager();
    return new Promise<CollabExitStatus>((resolve, reject) => {
        let finished = false;
        let reading = false;
        let again = false;
        let unsubscribe: (() => void) | undefined;
        let timer: ReturnType<typeof setInterval> | undefined;
        const stop = (): void => {
            unsubscribe?.();
            clearInterval(timer);
        };
        const finish = (settle: () => void): void => {
            finished = true;
            stop();
            settle();
        };
        // One read at a time; an event during a read asks for one more after it.
        const read = async (): Promise<void> => {
            // The status comes from the wallet's contract manager, which a read would start again.
            if (manager.isDisposed) return stop();
            if (reading) {
                again = true;
                return;
            }
            reading = true;
            try {
                do {
                    again = false;
                    try {
                        const status = await executor.collabExitStatus(address, fundingTxid);
                        if (finished) return;
                        if (status.status === "exited") return finish(() => resolve(status));
                        if (status.status === "returned") {
                            return finish(() => reject(new CollabExitReturnedError(status.txid)));
                        }
                    } catch (e) {
                        // The money is not known to be back: a failed read is not a failed payment.
                        console.warn(
                            `${COLLAB_EXIT_RAIL}: failed to read the exit of ${fundingTxid}`,
                            e,
                        );
                    }
                } while (again && !finished);
            } finally {
                reading = false;
            }
        };
        unsubscribe = manager.onContractEvent((event) => {
            if (event.type === "connection_reset" || event.contractScript === script) void read();
        });
        void read();
        let left = EXIT_REREADS;
        timer = setInterval(() => {
            if (--left === 0) clearInterval(timer);
            void read();
        }, EXIT_REREAD_INTERVAL_MS);
        // A pending payment must not keep a process alive.
        (timer as { unref?: () => void }).unref?.();
    });
}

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
 * Whether the wallet's onchain coins can pay now, with no batch. A wallet that cannot say, or
 * whose answer fails, counts as unable, so the rail stays on offer.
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

/**
 * The coins `send` can fund the contract with: the named ones, else those it would pick from, and
 * only coins that outlive `floor`, since the contract's coin takes its earliest input's expiry. One
 * named coin under it leaves none. A coin whose expiry is a height or unknown never passes.
 */
async function fundingCoins(
    wallet: RouterContext["wallet"],
    selected: NormalizedExtendedVirtualCoin[] | undefined,
    floor: InputExpiryFloor,
): Promise<NormalizedExtendedVirtualCoin[]> {
    if (selected) {
        const now = { timestamp: new Date() };
        return selected.every(
            (coin) => canSpendOffchain(coin, now) && meetsInputExpiryFloor(coin, floor),
        )
            ? selected
            : [];
    }
    return (
        await wallet.getSpendableVtxos({ withRecoverable: false, genericallySpendableOnly: true })
    ).filter((coin) => meetsInputExpiryFloor(coin, floor));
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
 * The executor takes its fee from the funded total: up to twice the quote, or 500 sats if that is
 * more, and never below the operator's minimum payout. The recipient gets exactly `quote.amount`
 * only when it charges the quoted fee.
 *
 * Sends to one destination at one fee share a contract: the executor exits its coins one at a
 * time, so a second payment waits for the first one's batch.
 *
 * The handle reports `sent` once the contract is funded, `settled` once the recipient is paid, and
 * `failed` with {@link CollabExitReturnedError} once the money came back. **`settled()` waits for
 * the batch, or over an hour when the exit fails**: unblock a UI on `sent`. After a restart, ask
 * {@link IExecutorManager.collabExitStatus}.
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
            const coins = await fundingCoins(ctx.wallet, selectionOf(req), fundingFloor());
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
            const inputExpiryFloor = fundingFloor();
            const fee = exitFee(
                await deps.feeInfo(),
                amount,
                script,
                fundingExpiry(
                    selectedVtxos ?? (await fundingCoins(ctx.wallet, undefined, inputExpiryFloor)),
                ),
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
                        const txid = await ctx.wallet.send({
                            recipients: [{ address: contract, amount: total }],
                            ...(selectedVtxos ? { selectedVtxos } : {}),
                            inputExpiryFloor,
                        });
                        const result = { railId: COLLAB_EXIT_RAIL, txid };
                        emit({ status: "sent", result });
                        await untilExitLands(ctx.wallet, executor, contract, txid);
                        emit({ status: "settled", result });
                        return result;
                    }),
            };
        },
    };
}
