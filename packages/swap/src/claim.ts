import { lockupSpendPath, lockupTerms, type SwapLockupScript } from "./lockupContract";
/**
 * The receive corridors' completion: the trader claims the solver-funded
 * lockup with its own preimage.
 *
 * On `lightning:BTC->arkade:BTC` and `onchain:BTC->arkade:BTC` the trader is the covenant's
 * `receiver` and generated `P`, so the collaborative claim leaf (preimage + receiver + server) is
 * spendable the moment the lockup lands, with no covclaimd. Mirror of `pushRefundWithoutReceiver`,
 * except:
 *
 * - The preimage rides the PSBT's `ConditionWitness`, attached AFTER signing on the ark tx and
 *   every checkpoint; attaching it first yields `INVALID_SIGNATURE` (`claimWithPreimageIdentity`
 *   owns that ordering).
 * - The leaf is NOT covenant-pinned, so one aggregate output pays wherever the trader says; the
 *   destination is required, defaulting honestly to the swap's payout address.
 */
import { base64, hex } from "@scure/base";
import {
    CSVMultisigTapscript,
    type Identity,
    type Network,
    type VirtualCoin,
    Transaction,
    buildOffchainTx,
    claimWithPreimageIdentity,
    isVtxoSpent,
    signAndSubmitOffchainTx,
    toXOnly,
} from "@arkade-os/sdk";

import { assertPreimageMatches, gateError } from "./onchainHtlc";
import {
    assertNoneSwept,
    boundedLockupSpend,
    lockupAssetOutputs,
    lockupInputs,
    type LockupSpendIndexer,
    type LockupVtxo,
    operatorUnrollScript,
    type SwapOperator,
} from "./refund";

/**
 * The lockup is funded for less than the swap agreed.
 *
 * The attack: the solver funds the correctly derived script with dust, so local script derivation
 * proves nothing. Claiming anyway publishes `P`, letting the solver settle the payer's Lightning
 * HTLC in full.
 *
 * @deprecated The claim path is internal to the drive; watch it with `client.onUpdate()`. Moved off the package root to `@arkade-os/swap/protocol`.
 */
export class LockupAmountMismatchError extends Error {
    readonly name = "LockupAmountMismatchError";
    readonly reason = "amount_mismatch";
    readonly expectedAmount: number;
    readonly lockedAmount: number;
    constructor(expectedAmount: number, lockedAmount: number) {
        super(
            `lockup holds ${lockedAmount} sats, below the agreed ${expectedAmount} — ` +
                "refusing to publish the preimage",
        );
        this.expectedAmount = expectedAmount;
        this.lockedAmount = lockedAmount;
    }
}

/**
 * Refuse an amount the value gate cannot compare against (`rfq.ts`'s `assertFinite` rule).
 *
 * `NaN` and `undefined` fail every comparison, so they delete the gate rather than fail it, and
 * `P` goes out for a dust lockup. Both are reachable: `expectedAmount` comes from a persisted
 * record (`undefined` = predates the field) and values are `Number()`d off indexer JSON.
 */
const assertFiniteAmount = (value: number, reason: string, label: string): void => {
    if (Number.isFinite(value)) return;
    throw gateError(reason, `${label} is not a finite number (${String(value)})`);
};

/**
 * Build, sign, and push the collaborative claim of a receive-corridor lockup, moving the live
 * outputs to the trader's destination and revealing `P` (the solver reads it off the claim).
 *
 * Preimage and funded VALUE are checked BEFORE signing: `P` reaches the operator at SUBMIT, so a
 * later check has already leaked it. Swept outputs are left out (one non-live input would sink
 * the aggregate tx). The server countersignature is verified per input, so "reported claimed,
 * nothing landed" fails immediately.
 *
 * One push spends at most `MAX_LOCKUP_SPEND_INPUTS` live outputs, the largest. `left` counts the
 * live outputs it did not take (swept ones never count: the receiver cannot spend them). Until it
 * is zero, call again with the outputs not in `spent` and `partiallyClaimed: true`.
 */
export async function pushClaim(
    operator: SwapOperator,
    input: {
        /** The receive-direction covenant (see `lightningReceiveContract`). */
        contract: SwapLockupScript;
        /** The trader's `receiver` signer, built from the swap's `secrets` with `contractSigner`. */
        receiver: Identity;
        /** `P`, 32 bytes — the trader generated it at request time. */
        preimage: Uint8Array;
        vtxos: readonly LockupVtxo[];
        /** Where the claimed sats land — the swap's payout address, decoded. */
        destinationPkScript: Uint8Array;
        /** What the lockup must carry: the quote's `to_amount`, captured at REQUEST time and
         * persisted. Required so the guard cannot be skipped. */
        expectedAmount: number;
        /** Set once `P` is public on this lockup: the value gate protects
         * nothing by then and would only strand the remainder. */
        partiallyClaimed?: boolean;
        /** @see operatorUnrollScript */
        network?: Network;
        oneShot?: boolean;
    },
): Promise<{ txid: string; amount: number; left: number; spent: readonly LockupVtxo[] }> {
    if (input.vtxos.length === 0) throw new Error("nothing to claim: no funded outputs");

    // Only the sender's leaf recovers a swept output, so it is not the receiver's to wait on.
    const live = input.vtxos.filter((vtxo) => !vtxo.recoverable);
    if (live.length === 0) assertNoneSwept(input.vtxos, input.contract);

    // Summed across every live output: funding split over several is legitimate. What this
    // claim leaves stays ours until the solver's CLTV, and the next pass takes it.
    const funded = live.reduce((sum, vtxo) => sum + vtxo.value, 0);
    assertFiniteAmount(funded, "lockup_malformed", "the lockup's summed value");
    // Only on the comparing path: once `P` is public, refusing an old record would strand funds.
    if (!input.partiallyClaimed) {
        assertFiniteAmount(input.expectedAmount, "invalid_gate_input", "expectedAmount");
        if (input.expectedAmount <= 0) {
            throw gateError("invalid_gate_input", "expectedAmount is not positive");
        }
        if (funded < input.expectedAmount) {
            throw new LockupAmountMismatchError(input.expectedAmount, funded);
        }
    }
    const vtxos = boundedLockupSpend(live);
    const locked = vtxos.reduce((sum, vtxo) => sum + vtxo.value, 0);

    const terms = lockupTerms(input.contract);
    assertPreimageMatches(input.preimage, terms.preimageHash);

    const serverUnrollScript = await operatorUnrollScript(operator, input.network);

    const path = lockupSpendPath(input.contract, "claim");

    const txid = await signAndSubmitOffchainTx({
        identity: claimWithPreimageIdentity(input.receiver, input.preimage),
        provider: operator,
        inputs: lockupInputs(vtxos, input.contract, path),
        // One aggregate output: this leaf inspects nothing about the output set.
        outputs: [
            { script: input.destinationPkScript, amount: BigInt(locked) },
            ...lockupAssetOutputs(vtxos),
        ],
        serverUnrollScript,
        verifyServerSignatures: { serverPubkey: terms.server },
        oneShot: input.oneShot,
    });
    return { txid, amount: locked, left: live.length - vtxos.length, spent: vtxos };
}

/** A claim of ours the operator accepted but never finalized, with the checkpoints it spends the
 * lockup through, rebuilt from the claim leaf. */
export interface PendingClaim {
    arkTxid: string;
    checkpoints: Transaction[];
}

/**
 * Every claim of ours the operator accepted but never finalized (a two-step submit whose finalize
 * was lost): it has published `P`, yet the claimed sats do not exist until finalized. Ours = the
 * claim leaf rebuilds its checkpoints under the current or a deprecated operator key. Any other
 * pending spend is left out: it proves neither that it is ours nor that `P` is public. Needs no
 * keys, so a caller can tell whether anything is owed before resolving any.
 */
export async function findPendingClaims(
    operator: SwapOperator,
    indexer: LockupSpendIndexer,
    input: {
        contract: SwapLockupScript;
        /** @see operatorUnrollScript */
        network?: Network;
    },
): Promise<PendingClaim[]> {
    const { vtxos } = await indexer.getVtxos({
        scripts: [hex.encode(input.contract.pkScript)],
        pendingOnly: true,
    });
    const byArkTx = new Map<string, VirtualCoin[]>();
    for (const vtxo of vtxos ?? []) {
        if (!isVtxoSpent(vtxo) || !vtxo.spentBy || !vtxo.arkTxId) continue;
        byArkTx.set(vtxo.arkTxId, [...(byArkTx.get(vtxo.arkTxId) ?? []), vtxo]);
    }
    if (byArkTx.size === 0) return [];

    const current = await operatorUnrollScript(operator, input.network);
    const { deprecatedSigners } = await operator.getInfo();
    const unrollScripts = [
        current,
        ...(deprecatedSigners ?? []).flatMap(({ pubkey }) =>
            pubkey
                ? [
                      CSVMultisigTapscript.encode({
                          ...current.params,
                          pubkeys: [toXOnly(hex.decode(pubkey), "deprecated signer")],
                      }),
                  ]
                : [],
        ),
    ];
    const claims: PendingClaim[] = [];
    for (const [arkTxid, spent] of byArkTx) {
        const live = spent.map(({ txid, vout, value }) => ({
            txid,
            vout,
            value: Number(value),
            recoverable: false,
        }));
        const total = live.reduce((sum, vtxo) => sum + vtxo.value, 0);
        // Only the checkpoints matter: their txids depend on the inputs alone.
        const checkpoints = unrollScripts
            .map(
                (unroll) =>
                    buildOffchainTx(
                        lockupInputs(
                            live,
                            input.contract,
                            lockupSpendPath(input.contract, "claim"),
                        ),
                        [{ script: input.contract.pkScript, amount: BigInt(total) }],
                        unroll,
                    ).checkpoints,
            )
            .find(
                (built) =>
                    built.length === spent.length &&
                    built.every((checkpoint, i) => checkpoint.id === spent[i]!.spentBy),
            );
        if (checkpoints) claims.push({ arkTxid, checkpoints });
    }
    return claims;
}

/**
 * Finalize every claim of ours the operator accepted but never finalized (see
 * {@link findPendingClaims}). arkd replaces its stored checkpoint signatures with the ones sent, so
 * the server's are carried over from the indexer's copy.
 *
 * @returns The ark txids finalized; empty when nothing of ours was pending.
 */
export async function finalizePendingClaim(
    operator: SwapOperator,
    indexer: LockupSpendIndexer,
    input: {
        contract: SwapLockupScript;
        /** The trader's `receiver` signer, as for {@link pushClaim}. */
        receiver: Identity;
        preimage: Uint8Array;
        /** @see operatorUnrollScript */
        network?: Network;
    },
): Promise<string[]> {
    const claims = await findPendingClaims(operator, indexer, input);
    if (claims.length === 0) return [];

    assertPreimageMatches(input.preimage, lockupTerms(input.contract).preimageHash);
    const signer = claimWithPreimageIdentity(input.receiver, input.preimage);
    const ours = hex.encode(await input.receiver.xOnlyPublicKey());
    const finalized: string[] = [];
    for (const { arkTxid, checkpoints } of claims) {
        const { txs } = await indexer.getVirtualTxs(checkpoints.map((checkpoint) => checkpoint.id));
        const stored = new Map(
            txs.map((raw) => {
                const tx = Transaction.fromPSBT(base64.decode(raw));
                return [tx.id, tx] as const;
            }),
        );
        const signed = await Promise.all(
            checkpoints.map(async (checkpoint) => {
                const theirs = stored.get(checkpoint.id);
                if (!theirs) {
                    throw new Error(
                        `pending claim ${arkTxid}: no stored checkpoint ${checkpoint.id}`,
                    );
                }
                const server = (theirs.getInput(0).tapScriptSig ?? []).filter(
                    ([{ pubKey }]) => hex.encode(pubKey) !== ours,
                );
                // An indexer in `withheld` exposure strips them from unauthenticated reads, and
                // a finalize without them is refused: say so instead of sending it every pass.
                if (server.length === 0) {
                    throw new Error(
                        `pending claim ${arkTxid}: the indexer served checkpoint ${checkpoint.id} ` +
                            "without the operator's signature, so it cannot be finalized from here",
                    );
                }
                const tx = await signer.sign(checkpoint, [0]);
                tx.updateInput(0, {
                    tapScriptSig: [...(tx.getInput(0).tapScriptSig ?? []), ...server],
                });
                return base64.encode(tx.toPSBT());
            }),
        );
        await operator.finalizeTx(arkTxid, signed);
        finalized.push(arkTxid);
    }
    return finalized;
}
