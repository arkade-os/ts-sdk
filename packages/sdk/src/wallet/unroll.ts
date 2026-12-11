import { hex } from "@scure/base";
import { SigHash, TaprootControlBlock } from "@scure/btc-signer";
import { TransactionInputUpdate } from "@scure/btc-signer/psbt.js";
import { sequenceToTimelock } from "../utils/timelock";
import { ChainTx, ChainTxType, IndexerProvider } from "../providers/indexer";
import { type VirtualTx, type VirtualTxRepository } from "../repositories/virtualTxRepository";
import { AnchorBumper } from "../utils/anchor";
import { OnchainProvider } from "../providers/onchain";
import { Outpoint } from ".";
import { VtxoScript } from "../script/base";
import { TxWeightEstimator } from "../utils/txSizeEstimator";
import { Wallet } from "./wallet";
import { Transaction } from "../utils/transaction";
import { DUST_AMOUNT } from "./utils";
import { providerFeeRate } from "./onchain";
import { chainTxTypeToChainedExit } from "./exit/chain";
import { finalizeVirtualTx } from "./exit/finalizeVirtualTx";
import { resolveUnilateralPath } from "./exit/path";
import { exitObserverFor, notifyExitObserved, type OnExitObserved } from "./exitObserver";
import { canSweepOnchain } from "./vtxo";

export namespace Unroll {
    export enum StepType {
        UNROLL,
        WAIT,
        DONE,
    }

    /**
     * Unroll step where the transaction has to be broadcasted in a 1C1P package
     */
    export type UnrollStep = {
        tx: Transaction;
        pkg: [parent: string, child: string];
    };

    /**
     * Wait step where the transaction has to be confirmed onchain
     */
    export type WaitStep = {
        txid: string;
    };

    /**
     * Done step where the unrolling process is complete
     */
    export type DoneStep = {
        vtxoTxid: string;
    };

    export type Step =
        | ({
              type: StepType.DONE;
          } & DoneStep)
        | ({
              type: StepType.UNROLL;
          } & UnrollStep)
        | ({
              type: StepType.WAIT;
          } & WaitStep);

    /**
     * Manages the unrolling process of a virtual output back to the Bitcoin blockchain.
     *
     * The Session class implements an async iterator that processes the unrolling steps:
     * 1. **WAIT**: Waits for a transaction to be confirmed onchain (if it's in mempool)
     * 2. **UNROLL**: Broadcasts the next transaction in the chain to the blockchain
     * 3. **DONE**: Indicates the unrolling process is complete
     *
     * The unrolling process works by traversing the transaction chain from the root (most recent)
     * to the leaf (oldest), broadcasting each transaction that isn't already onchain.
     *
     * @example
     * ```typescript
     * const session = await Unroll.Session.create(vtxoOutpoint, bumper, explorer, indexer);
     *
     * // iterate over the steps
     * for await (const doneStep of session) {
     *   switch (doneStep.type) {
     *     case Unroll.StepType.WAIT:
     *       console.log(`Transaction ${doneStep.txid} confirmed`);
     *       break;
     *     case Unroll.StepType.UNROLL:
     *       console.log(`Broadcasting transaction ${doneStep.tx.id}`);
     *       break;
     *     case Unroll.StepType.DONE:
     *       console.log(`Unrolling complete for virtual output ${doneStep.vtxoTxid}`);
     *       break;
     *   }
     * }
     * ```
     **/
    export class Session implements AsyncIterable<Step> {
        /** Create an unroll session from a virtual output outpoint and its dependency chain. */
        constructor(
            readonly toUnroll: Outpoint & { chain: ChainTx[] },
            readonly bumper: AnchorBumper,
            readonly explorer: OnchainProvider,
            readonly indexer: IndexerProvider,
            /**
             * Optional virtual-tx repository. When provided, each step's raw
             * tx is read from the repo first and fetched from the indexer on a
             * miss, then cached best-effort for later exits. Omitted ⇒ exact
             * previous behaviour (indexer only).
             */
            readonly virtualTxRepository?: VirtualTxRepository,
            /**
             * Fired once the chain is fully onchain (`StepType.DONE`), so a
             * wallet repository can be prompted to re-read the outpoint —
             * delta sync never would, filtering as it does on creation time.
             * Fired ONCE, so an observer that reads a lagging indexer gets no
             * second chance; see {@link exitObserverFor}. Best-effort — a
             * rejection never reaches the exit. Prefer {@link sessionFor},
             * which wires it from the wallet.
             */
            readonly onExitObserved?: OnExitObserved,
        ) {}

        /** Create an unroll session by loading the virtual output chain from the indexer. */
        static async create(
            toUnroll: Outpoint,
            bumper: AnchorBumper,
            explorer: OnchainProvider,
            indexer: IndexerProvider,
            virtualTxRepository?: VirtualTxRepository,
            onExitObserved?: OnExitObserved,
        ): Promise<Session> {
            const { chain } = await indexer.getVtxoChain(toUnroll);
            return new Session(
                { ...toUnroll, chain },
                bumper,
                explorer,
                indexer,
                virtualTxRepository,
                onExitObserved,
            );
        }

        /**
         * Resolve a chain tx's raw PSBT (base64). Repo first when configured;
         * indexer on a miss, then best-effort cached so a later exit doesn't
         * re-fetch. Never throws from the cache
         * write — exit correctness must not depend on persistence.
         */
        private async resolveVirtualTxBase64(next: ChainTx): Promise<string | undefined> {
            const repo = this.virtualTxRepository;
            if (repo) {
                try {
                    const stored = await repo.getVirtualTx(next.txid);
                    if (stored?.psbt) return stored.psbt;
                } catch {
                    // fall through to the indexer
                }
            }
            const fetched = await this.indexer.getVirtualTxs([next.txid]);
            const psbt = fetched.txs[0];
            if (psbt && repo) {
                const cached: VirtualTx = {
                    txid: next.txid,
                    psbt,
                    expiresAt: null,
                    type: chainTxTypeToChainedExit(next.type),
                };
                try {
                    await repo.upsertVirtualTxs([cached]);
                } catch {
                    // best-effort cache only
                }
            }
            return psbt;
        }

        /**
         * Get the next step to be executed
         *
         * @remarks
         * `do()` is the step, not a formality: every effect lives there, and at
         * `StepType.DONE` that includes firing {@link onExitObserved}. A caller
         * driving `next()` by hand must always await it — the async iterator
         * below does. Reading `type` and skipping `do()` leaves the exit
         * unobserved, and on the other step kinds unbroadcast.
         *
         * @returns The next step to be executed + the function to execute it
         */
        async next(): Promise<Step & { do: () => Promise<void> }> {
            let nextTxToBroadcast: ChainTx | undefined;

            const chain = this.toUnroll.chain;

            // Iterate through the chain from the end (root) to the beginning (leaf)
            for (let i = chain.length - 1; i >= 0; i--) {
                const chainTx = chain[i];

                // Skip commitment transactions as they are always onchain
                if (
                    chainTx.type === ChainTxType.COMMITMENT ||
                    chainTx.type === ChainTxType.UNSPECIFIED
                ) {
                    continue;
                }

                try {
                    // Check if the transaction is confirmed onchain
                    const txInfo = await this.explorer.getTxStatus(chainTx.txid);

                    // If found but not confirmed, it means the tx is in the mempool
                    // An unilateral exit is running, we must wait for it to be confirmed
                    if (!txInfo.confirmed) {
                        return {
                            type: StepType.WAIT,
                            txid: chainTx.txid,
                            do: doWait(this.explorer, chainTx.txid),
                        };
                    }
                } catch (e) {
                    // If the tx is not found, it's offchain, let's break
                    nextTxToBroadcast = chainTx;
                    break;
                }
            }

            if (!nextTxToBroadcast) {
                return {
                    type: StepType.DONE,
                    vtxoTxid: this.toUnroll.txid,
                    // The observation rides on `do` rather than the iterator so
                    // a caller driving `next()` by hand fires it too.
                    do: () =>
                        notifyExitObserved(this.onExitObserved, {
                            txid: this.toUnroll.txid,
                            vout: this.toUnroll.vout,
                        }),
                };
            }

            // Get the virtual transaction data (repo-first when configured).
            const virtualTxBase64 = await this.resolveVirtualTxBase64(nextTxToBroadcast);

            if (!virtualTxBase64) {
                throw new Error(`Tx ${nextTxToBroadcast.txid} not found`);
            }

            // Repo-first virtual tx (master) finalized via the shared helper
            // (extracted for reuse by the exit-package prepare flow).
            const tx = finalizeVirtualTx(nextTxToBroadcast.type, virtualTxBase64);

            const pkg = await this.bumper.bumpP2A(tx);
            return {
                type: StepType.UNROLL,
                tx,
                pkg,
                do: doUnroll(this.explorer, tx.id, pkg),
            };
        }

        /**
         * Iterate over the steps to be executed and execute them
         * @returns An async iterator over the executed steps
         */
        async *[Symbol.asyncIterator](): AsyncIterator<Step> {
            let lastStep: StepType | undefined;
            do {
                if (lastStep !== undefined) {
                    // wait 1 second before trying the next step in order to give time to the
                    // explorer to update the tx status
                    await sleep(1_000);
                }
                const step = await this.next();
                await step.do();
                yield step;
                lastStep = step.type;
            } while (lastStep !== StepType.DONE);
        }
    }

    /**
     * {@link Session.create} with everything the wallet already holds — explorer, indexer,
     * virtual-tx cache — plus the exit observer, which re-reads the outpoint at `StepType.DONE`
     * rather than waiting for a delta sync that cannot see the change. That single fire is a
     * prompt and not a guarantee — see {@link exitObserverFor}.
     *
     * Prefer this to building a `Session` by hand: an optional parameter only reaches callers who
     * know to pass it, which is the same failure mode the seam exists to close.
     */
    export async function sessionFor(
        wallet: Wallet,
        toUnroll: Outpoint,
        bumper: AnchorBumper,
    ): Promise<Session> {
        const manager = await wallet.getContractManager();
        return Session.create(
            toUnroll,
            bumper,
            wallet.onchainProvider,
            wallet.indexerProvider,
            wallet.virtualTxRepository,
            exitObserverFor(manager),
        );
    }

    /**
     * Complete the unroll of a virtual output by broadcasting the transaction that spends the CSV path.
     * @param wallet the wallet owning the virtual output(s)
     * @param vtxoTxids the txids of the virtual output(s) to complete unroll
     * @param outputAddress the address to send the unrolled funds to
     * @throws if the virtual output(s) are not fully unrolled, if the txids are not found, if the tx is not confirmed, if no exit path is found or not available
     * @returns the txid of the transaction spending the unrolled funds
     */
    export async function completeUnroll(
        wallet: Wallet,
        vtxoTxids: string[],
        outputAddress: string,
    ): Promise<string> {
        const signedTx = await prepareUnrollTransaction(wallet, vtxoTxids, outputAddress);
        await wallet.onchainProvider.broadcastTransaction(signedTx.hex);
        // The inputs ARE the exited VTXOs, so no second read is needed to name them. Refreshing
        // is best-effort: the broadcast already succeeded and a cache write must not undo that.
        await refreshSpentExitOutputs(wallet, signedTx);
        return signedTx.id;
    }
}

/**
 * Prepares the transaction that spends the CSV path to complete unrolling a VTXO.
 *
 * Caller-named txids, so the generic-spending gate does not apply — this spends
 * already-unrolled onchain funds, not the offchain coin set.
 *
 * @param wallet the wallet owning the VTXO(s)
 * @param vtxoTxIds the txids of the VTXO(s) to complete unroll
 * @param outputAddress the address to send the unrolled funds to
 * @throws if the VTXO(s) are not fully unrolled, if the txids are not found, if the tx is not confirmed, if no exit path is found or not available
 * @returns the transaction spending the unrolled funds
 */
export async function prepareUnrollTransaction(
    wallet: Wallet,
    vtxoTxIds: string[],
    outputAddress: string,
): Promise<Transaction> {
    // Tip, the stored coins, and the wallet key are independent. The per-coin
    // confirmation and path lookups below need all three and nothing from each other.
    const [chainTip, storedVtxos, walletDescriptor] = await Promise.all([
        wallet.onchainProvider.getChainTip(),
        wallet.getVtxos({ withUnrolled: true }),
        wallet.identity.xOnlyPublicKey().then((key) => hex.encode(key)),
    ]);

    const vtxos = storedVtxos.filter((vtxo) => vtxoTxIds.includes(vtxo.txid));

    if (vtxos.length === 0) {
        throw new Error("No vtxos to complete unroll");
    }

    const inputs: TransactionInputUpdate[] = [];
    let totalAmount = 0n;
    const txWeightEstimator = TxWeightEstimator.create();

    for (const vtxo of vtxos) {
        if (!canSweepOnchain(vtxo)) {
            throw new Error(
                `Vtxo ${vtxo.txid}:${vtxo.vout} cannot be swept onchain: it is not fully unrolled ` +
                    `(use unroll first), or its exit output was already spent`,
            );
        }
    }

    // The wallet's key has to come along: a handler that cannot place the
    // wallet among a contract's parties answers wrongly: the Arkade handler drops
    // its signer filter and offers leaves this wallet cannot sign, one of which
    // the shortest-delay pick would pre-sign.
    // Raw x-only hex is what the rest of the SDK passes as the descriptor (see
    // `assertSpendableNow`); handlers accept it alongside `tr(...)`.
    // Settled in list order so the first coin's failure is still the one thrown.
    const prepared = await Promise.allSettled(
        vtxos.map(async (vtxo) => {
            const [txStatus, resolved] = await Promise.all([
                wallet.onchainProvider.getTxStatus(vtxo.txid),
                resolveUnilateralPath({
                    vtxo,
                    scriptHex: hex.encode(VtxoScript.decode(vtxo.tapTree).pkScript),
                    contractRepository: wallet.contractRepository,
                    walletDescriptor,
                    currentTime: Date.now(),
                }),
            ]);
            if (!txStatus.confirmed) {
                throw new Error(`tx ${vtxo.txid} is not confirmed`);
            }

            const spendingLeaf = resolved.selection.leaf;
            const sequence = resolved.selection.sequence!;

            // preserve the historical precondition: the sweep must be valid NOW
            const timelock = sequenceToTimelock(sequence);
            const elapsed =
                timelock.type === "blocks"
                    ? chainTip.height >= txStatus.blockHeight + Number(timelock.value)
                    : chainTip.time >= txStatus.blockTime + Number(timelock.value);
            if (!elapsed) {
                throw new Error(`no available exit path found for vtxo ${vtxo.txid}:${vtxo.vout}`);
            }
            return { vtxo, spendingLeaf, sequence };
        }),
    );
    for (const result of prepared) {
        if (result.status === "rejected") throw result.reason;
        const { vtxo, spendingLeaf, sequence } = result.value;

        totalAmount += BigInt(vtxo.value);
        inputs.push({
            txid: vtxo.txid,
            index: vtxo.vout,
            tapLeafScript: [spendingLeaf],
            sequence,
            witnessUtxo: {
                amount: BigInt(vtxo.value),
                script: VtxoScript.decode(vtxo.tapTree).pkScript,
            },
            sighashType: SigHash.DEFAULT,
        });
        txWeightEstimator.addTapscriptInput(
            64,
            spendingLeaf[1].length,
            TaprootControlBlock.encode(spendingLeaf[0]).length,
        );
    }

    const tx = new Transaction({ version: 2 });
    for (const input of inputs) {
        tx.addInput(input);
    }

    txWeightEstimator.addOutputAddress(outputAddress, wallet.network);

    const feeRate = await providerFeeRate(wallet.onchainProvider);
    // Esplora returns a `number` and bitcoind regtest sometimes reports
    // fractional sat/vB (e.g. 1.006). `BigInt(1.006)` throws RangeError
    // — round up so we always pay AT LEAST the advertised rate and
    // satisfy BigInt's integer requirement.
    const feeAmount = txWeightEstimator.vsize().fee(BigInt(Math.ceil(feeRate)));
    if (feeAmount > totalAmount) {
        throw new Error("fee amount is greater than the total amount");
    }

    const sendAmount = totalAmount - feeAmount;
    if (sendAmount < BigInt(DUST_AMOUNT)) {
        throw new Error("send amount is less than dust amount");
    }

    tx.addOutputAddress(outputAddress, sendAmount, wallet.network);

    const signedTx = await wallet.identity.sign(tx);
    signedTx.finalize();
    return signedTx;
}

/**
 * Pull the authoritative state of the outpoints a completed unroll just spent, so the wallet stops
 * reporting them under the `unrolled` balance bucket. Swallows everything: this runs after a
 * successful broadcast.
 */
async function refreshSpentExitOutputs(wallet: Wallet, signedTx: Transaction): Promise<void> {
    const outpoints: Outpoint[] = [];
    for (let i = 0; i < signedTx.inputsLength; i++) {
        const input = signedTx.getInput(i);
        if (input.txid && input.index !== undefined) {
            outpoints.push({ txid: hex.encode(input.txid), vout: input.index });
        }
    }
    if (outpoints.length === 0) return;
    try {
        const manager = await wallet.getContractManager();
        await manager.refreshOutpoints(outpoints);
    } catch (e) {
        console.error("completeUnroll: failed to refresh the spent exit outputs", e);
    }
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Broadcasts a step's package. An unroll through a coin spent off chain makes the operator publish
 * that spend's checkpoint itself, so a package refused while its transaction is already out (a
 * conflicting fee child, or the transaction mined) is that step done.
 */
function doUnroll(
    onchainProvider: OnchainProvider,
    txid: string,
    pkg: Unroll.UnrollStep["pkg"],
): () => Promise<void> {
    return async () => {
        try {
            await onchainProvider.broadcastTransaction(...pkg);
        } catch (error) {
            if (!(await isPublished(onchainProvider, txid))) throw error;
        }
    };
}

/**
 * Whether the explorer knows `txid`. ponytail: it can lag the node by seconds, so it is asked ten
 * times a second apart; a longer lag leaves the broadcast's own error to stand.
 */
async function isPublished(onchainProvider: OnchainProvider, txid: string): Promise<boolean> {
    for (let i = 0; i < 10; i++) {
        try {
            await onchainProvider.getTxStatus(txid);
            return true;
        } catch {
            await sleep(1_000);
        }
    }
    return false;
}

function doWait(onchainProvider: OnchainProvider, txid: string): () => Promise<void> {
    return () => {
        return new Promise((resolve, reject) => {
            const interval = setInterval(async () => {
                try {
                    const txInfo = await onchainProvider.getTxStatus(txid);
                    if (txInfo.confirmed) {
                        clearInterval(interval);
                        resolve();
                    }
                } catch (e) {
                    clearInterval(interval);
                    reject(e);
                }
            }, 5_000);
        });
    };
}
