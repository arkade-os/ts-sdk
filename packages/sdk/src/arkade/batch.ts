/**
 * Arkade Batch Handler
 *
 * Factory function that creates a `Batch.Handler` for arkade-script
 * transactions with emulator co-signing. Handles both on-chain
 * boarding inputs and off-chain virtual VTXO settlement in a single batch.
 *
 * @module arkade/batch
 */

import { base64, hex } from "@scure/base";
import { equalBytes, sha256 } from "@scure/btc-signer/utils.js";
import { SigHash, OutScript, Address, Script, TaprootControlBlock } from "@scure/btc-signer";
import { tapLeafHash } from "@scure/btc-signer/payment.js";

import type { Identity } from "../identity";
import { arkdPredates, type OperatorProvider } from "../providers/ark";
import type { EmulatorProvider, ConnectorTreeNode } from "../providers/emulator";
import type { Network } from "../networks";
import type { ExtendedCoin, Recipient } from "../wallet";
import type { SignerSession } from "../tree/signingSession";
import type {
    BatchStartedEvent,
    TreeSigningStartedEvent,
    TreeNoncesEvent,
    BatchFinalizationEvent,
} from "../providers/ark";

import {
    proofTapLeafScriptOf,
    scriptFromTapLeafScript,
    VtxoScript,
    type TapLeafScript,
} from "../script/base";
import { CSVMultisigTapscript } from "../script/tapscript";
import { assertValidBatchExpiry, resolveBatchExpiryPolicy } from "../wallet/batchExpiry";
import type { BatchExpiryPolicy } from "../wallet/batchExpiry";
import { Transaction } from "../utils/transaction";
import { ConditionWitness, setArkPsbtField } from "../utils/unknownFields";
import { validateConnectorsTxGraph, validateVtxoTxGraph } from "../tree/validation";
import {
    assertFinalCommitmentMatchesValidated,
    declaredIntentOutputs,
    validateBatchAgainstIntent,
    validateBatchAgainstIntentWithoutTree,
    validateBatchRecipients,
    validateBatchRecipientsWithoutTree,
} from "../wallet/validation";
import { buildForfeitTx } from "../forfeit";
import { Batch } from "../wallet/batch";
import { Proof } from "../proof";
import { isSubdust, isVirtualCoin, requiresForfeit } from "../wallet";
import { toXOnly } from "../utils/keys";
import type { ExtendedVirtualCoin } from "../wallet";
import type { TxTree } from "../tree/txTree";

/** An onchain boarding input to an arkade batch. */
export type ArkadeExtendedCoin = ExtendedCoin & {
    arkadeScriptBytes: Uint8Array;
};

/** A virtual output input to an arkade batch. */
export type ArkadeExtendedVirtualCoin = ExtendedVirtualCoin & {
    arkadeScriptBytes: Uint8Array;
};

/**
 * An input to {@link createArkadeBatchHandler}, boarding or virtual.
 *
 * @remarks
 * Spelled as a union so the discriminant {@link isVtxoCoin} reads — `script`, required on
 * `VirtualCoin` and absent from `ExtendedCoin` — is visible in the type. `ArkadeExtendedCoin[]`
 * alone would let a caller hand over a virtual output with no `script`, which the handler would
 * silently treat as boarding and settle without a forfeit.
 */
export type ArkadeBatchInput = ArkadeExtendedCoin | ArkadeExtendedVirtualCoin;

const isVtxoCoin = (input: ArkadeBatchInput): input is ArkadeExtendedVirtualCoin =>
    isVirtualCoin(input);

const sameLeaf = (a: TapLeafScript, b: TapLeafScript): boolean =>
    equalBytes(TaprootControlBlock.encode(a[0]), TaprootControlBlock.encode(b[0])) &&
    equalBytes(a[1], b[1]);

const leafNamesKey = (leaf: TapLeafScript, xOnlyKey: Uint8Array): boolean =>
    Script.decode(scriptFromTapLeafScript(leaf)).some(
        (op) => op instanceof Uint8Array && equalBytes(op, xOnlyKey),
    );

export function createArkadeBatchHandler(
    intentId: string,
    inputs: ArkadeBatchInput[],
    /**
     * Signs forfeits and boarding inputs. `undefined` only when every input's forfeit leaf names
     * just the server and the emulator, which co-signs at finalization, or, with no emulator, just
     * the operator, whose signer (a final arkd 0.9.27 or later) signs a boarding input itself.
     *
     * With no emulator, a boarding input with an Arkade script whose leaf does not name the
     * signer's key is left to the operator. A leaf that also needs a key the caller does not hold
     * reaches arkd unsigned and fails the batch, and arkd can convict the deposit's script for it.
     */
    signer: Identity | undefined,
    signedProof: string,
    message: Proof.RegisterMessage,
    session: SignerSession,
    arkProvider: OperatorProvider,
    /** Undefined when the operator runs the inputs' Arkade Script and signs at finalization. */
    emulator: EmulatorProvider | undefined,
    network: Network,
    /**
     * Expected recipients of the settlement, validated against the virtual
     * output tree before co-signing it, and — when tree signing did not run —
     * against the commitment tx before signing anything at finalization
     * (mirrors `Wallet.createBatchHandler`). Without this the handler signs
     * whatever the server proposes, on both paths.
     */
    recipients?: Recipient[],
    /** Overrides for the `batchExpiry` bounds; defaults derive from `network`. */
    batchExpiryPolicy?: Partial<BatchExpiryPolicy>,
): Batch.Handler {
    if (!signer && emulator && inputs.some((input) => !isVtxoCoin(input))) {
        throw new Error(
            "createArkadeBatchHandler: boarding inputs need a signer unless the operator runs their Arkade Script",
        );
    }
    if (!signer && inputs.some((input) => input.arkadeScriptBytes.length === 0)) {
        throw new Error("createArkadeBatchHandler: inputs without an Arkade script need a signer");
    }
    if (
        !signer &&
        inputs.some(
            (input) =>
                !isVtxoCoin(input) &&
                !sameLeaf(input.forfeitTapLeafScript, proofTapLeafScriptOf(input)),
        )
    ) {
        throw new Error(
            "createArkadeBatchHandler: a boarding input with no signer must spend the leaf its proof spends",
        );
    }
    // Boarding inputs arkd's signer signs, not the caller: with no emulator, those with an Arkade
    // script whose leaf the signer's key is not in.
    let operatorSigned: Promise<Set<ArkadeBatchInput>> | undefined;
    const operatorSignedInputs = () =>
        (operatorSigned ??= (async () => {
            const left = new Set<ArkadeBatchInput>();
            if (emulator) return left;
            const key = signer ? await signer.xOnlyPublicKey() : undefined;
            for (const input of inputs) {
                if (isVtxoCoin(input) || input.arkadeScriptBytes.length === 0) continue;
                if (key && leafNamesKey(input.forfeitTapLeafScript, key)) continue;
                if (!sameLeaf(input.forfeitTapLeafScript, proofTapLeafScriptOf(input))) {
                    throw new Error(
                        "createArkadeBatchHandler: a boarding input left to the operator must spend the leaf its proof spends",
                    );
                }
                left.add(input);
            }
            return left;
        })());
    let batchId: string;
    let sweepTapTreeRoot: Uint8Array;
    // Assigned only after the tree it commits to has been validated, so it
    // always names a commitment tx this handler has checked.
    let validatedCommitmentTxid: string | undefined;

    return {
        onBatchStarted: async (event: BatchStartedEvent): Promise<{ skip: boolean }> => {
            const utf8IntentId = new TextEncoder().encode(intentId);
            const intentIdHash = sha256(utf8IntentId);
            const intentIdHashStr = hex.encode(intentIdHash);

            if (!event.intentIdHashes.includes(intentIdHashStr)) return { skip: true };

            const info = await arkProvider.getInfo();
            // Bound the expiry before confirming, so a rejected round is never
            // confirmed to the operator.
            const timelock = assertValidBatchExpiry(
                event.batchExpiry,
                resolveBatchExpiryPolicy(network, {
                    advertisedVtxoTreeExpiry: info.vtxoTreeExpiry,
                    ...batchExpiryPolicy,
                }),
            );

            // arkd signs a boarding input itself only from 0.9.27; before that the round times out
            // unsigned and arkd convicts the deposit's script.
            const leftToOperator = await operatorSignedInputs();
            if (arkdPredates(info.version, 9, 27) === true && leftToOperator.size) {
                throw new Error(
                    `createArkadeBatchHandler: arkd ${info.version} does not sign a boarding input for the operator; arkd 0.9.27 or later does`,
                );
            }

            await arkProvider.confirmRegistration(intentId);

            batchId = event.id;

            const sweepTapscript = CSVMultisigTapscript.encode({
                timelock,
                pubkeys: [toXOnly(hex.decode(info.forfeitPubkey), "forfeit key")],
            }).script;

            sweepTapTreeRoot = tapLeafHash(sweepTapscript);
            return { skip: false };
        },

        onTreeSigningStarted: async (
            event: TreeSigningStartedEvent,
            vtxoTree: TxTree,
        ): Promise<{ skip: boolean }> => {
            const signerPubKey = await session.getPublicKey();
            const xonlySignerPubKey = toXOnly(signerPubKey, "signer key");
            const xOnlyPubkeys = event.cosignersPublicKeys.map((k) =>
                hex.encode(toXOnly(hex.decode(k), "cosigner key")),
            );

            if (!xOnlyPubkeys.includes(hex.encode(xonlySignerPubKey))) {
                return { skip: true };
            }

            const commitmentTx = Transaction.fromPSBT(base64.decode(event.unsignedCommitmentTx));

            validateVtxoTxGraph(vtxoTree, commitmentTx, sweepTapTreeRoot);

            // validate that all expected receivers are in the virtual output
            // tree with correct amounts and assets
            // The caller signed the proof's outputs, so an omitted `recipients`
            // is no longer an unchecked settlement.
            if (recipients && recipients.length > 0) {
                validateBatchRecipients(commitmentTx, vtxoTree.leaves(), recipients, network);
            } else {
                validateBatchAgainstIntent(
                    commitmentTx,
                    vtxoTree.leaves(),
                    declaredIntentOutputs(signedProof, message.onchain_output_indexes),
                );
            }

            const sharedOutput = commitmentTx.getOutput(0);
            if (!sharedOutput?.amount) {
                throw new Error("Shared output not found");
            }

            validatedCommitmentTxid = commitmentTx.id;

            await session.init(vtxoTree, sweepTapTreeRoot, sharedOutput.amount);

            const pubkey = hex.encode(await session.getPublicKey());
            const nonces = await session.getNonces();
            await arkProvider.submitTreeNonces(batchId, pubkey, nonces);

            return { skip: false };
        },

        onTreeNonces: async (event: TreeNoncesEvent): Promise<{ fullySigned: boolean }> => {
            const { hasAllNonces } = await session.aggregatedNonces(event.txid, event.nonces);

            if (!hasAllNonces) return { fullySigned: false };

            const signatures = await session.sign();
            const pubkey = hex.encode(await session.getPublicKey());
            await arkProvider.submitTreeSignatures(batchId, pubkey, signatures);

            return { fullySigned: true };
        },

        onBatchFinalization: async (
            event: BatchFinalizationEvent,
            _vtxoTree?: TxTree,
            connectorTree?: TxTree,
        ): Promise<void> => {
            const info = await arkProvider.getInfo();
            const forfeitOutputScript = OutScript.encode(
                Address(network).decode(info.forfeitAddress),
            );

            if (connectorTree) {
                validateConnectorsTxGraph(event.commitmentTx, connectorTree);
            }

            let commitmentPsbt = Transaction.fromPSBT(base64.decode(event.commitmentTx));
            assertFinalCommitmentMatchesValidated(
                commitmentPsbt,
                validatedCommitmentTxid,
                "arkade batch finalization",
            );

            // No validated txid means tree signing never ran, so the recipients
            // have not been checked yet and this commitment tx is the only thing
            // to check them against. Before any signature is handed over.
            if (!validatedCommitmentTxid) {
                if (recipients && recipients.length > 0) {
                    validateBatchRecipientsWithoutTree(commitmentPsbt, recipients, network);
                } else {
                    validateBatchAgainstIntentWithoutTree(
                        commitmentPsbt,
                        declaredIntentOutputs(signedProof, message.onchain_output_indexes),
                    );
                }
            }
            const signedForfeits: string[] = [];
            let connectorIndex = 0;
            const connectorLeaves = connectorTree?.leaves() || [];

            const boardingIndices: number[] = [];
            const signedIndices: number[] = [];
            const leftToOperator = await operatorSignedInputs();

            for (const input of inputs) {
                if (!isVtxoCoin(input)) {
                    let boardingIdx: number | null = null;
                    for (let i = 0; i < commitmentPsbt.inputsLength; i++) {
                        const psbtInput = commitmentPsbt.getInput(i);
                        if (!psbtInput.txid) continue;
                        if (
                            hex.encode(psbtInput.txid) === input.txid &&
                            psbtInput.index === input.vout
                        ) {
                            boardingIdx = i;
                            break;
                        }
                    }

                    if (boardingIdx === null) {
                        // Either the server left a registered boarding input out of the
                        // commitment tx, or this is a virtual output that reached us without
                        // `script` and so read as boarding. Both settle without the forfeit
                        // the server expects, which surfaces as an opaque `Bad Request` from
                        // `submitSignedForfeitTxs` — name the input here instead.
                        throw new Error(
                            `input ${input.txid}:${input.vout} is neither a virtual output nor ` +
                                `an input of the commitment tx; a virtual output must carry its ` +
                                `\`script\``,
                        );
                    }

                    commitmentPsbt.updateInput(boardingIdx, {
                        tapLeafScript: [input.forfeitTapLeafScript],
                        sighashType: SigHash.DEFAULT,
                    });
                    boardingIndices.push(boardingIdx);
                    if (!leftToOperator.has(input)) signedIndices.push(boardingIdx);
                    continue;
                }

                // Swept, unrolled or subdust VTXOs don't require a forfeit tx
                if (!requiresForfeit(input) || isSubdust(input, info.dust)) {
                    continue;
                }

                // Settlement: build forfeit from connector leaf
                if (connectorIndex >= connectorLeaves.length) {
                    throw new Error("not enough connectors received");
                }

                const connectorLeaf = connectorLeaves[connectorIndex++];
                const connectorTxId = connectorLeaf.id;
                const connectorOutput = connectorLeaf.getOutput(0);
                if (!connectorOutput?.amount || !connectorOutput?.script) {
                    throw new Error(
                        `Invalid connector output at index ${connectorIndex - 1}: missing amount or script`,
                    );
                }

                let forfeitTx = buildForfeitTx(
                    [
                        {
                            txid: input.txid,
                            index: input.vout,
                            witnessUtxo: {
                                amount: BigInt(input.value),
                                script: VtxoScript.decode(input.tapTree).pkScript,
                            },
                            sighashType: SigHash.DEFAULT,
                            tapLeafScript: [input.forfeitTapLeafScript],
                        },
                        {
                            txid: connectorTxId,
                            index: 0,
                            witnessUtxo: {
                                amount: connectorOutput.amount,
                                script: connectorOutput.script,
                            },
                        },
                    ],
                    forfeitOutputScript,
                );

                // arkd evaluates a condition leaf against this field when it verifies the forfeit.
                if (input.extraWitness?.length) {
                    setArkPsbtField(forfeitTx, 0, ConditionWitness, input.extraWitness);
                }
                if (signer) forfeitTx = await signer.sign(forfeitTx, [0]);
                signedForfeits.push(base64.encode(forfeitTx.toPSBT()));
            }

            // Sign boarding inputs on the commitment tx
            // The emulator already knows the arkade scripts from the proof,
            // so we don't modify the commitment tx outputs (which would change the txid).
            if (signedIndices.length > 0 && signer) {
                commitmentPsbt = await signer.sign(commitmentPsbt, signedIndices);
            }

            // Build connector tree nodes for the emulator
            let connectorTreeNodes: ConnectorTreeNode[] | null = null;
            if (connectorTree) {
                connectorTreeNodes = [];
                for (const subtree of connectorTree.iterator()) {
                    const children: Record<string, string> = {};
                    for (const [outputIndex, child] of subtree.children) {
                        children[String(outputIndex)] = child.txid;
                    }
                    connectorTreeNodes.push({
                        txid: subtree.txid,
                        tx: base64.encode(subtree.root.toPSBT()),
                        children,
                    });
                }
            }

            const hasBoardingInputs = boardingIndices.length > 0;
            const commitmentB64 = hasBoardingInputs
                ? base64.encode(commitmentPsbt.toPSBT())
                : event.commitmentTx;

            // Submit to the emulator for counter-signing
            const emuResult = emulator
                ? await emulator.submitFinalization(
                      { proof: signedProof, message },
                      signedForfeits,
                      connectorTreeNodes,
                      commitmentB64,
                  )
                : { signedForfeits, signedCommitmentTx: undefined };

            // Submit to server
            await arkProvider.submitSignedForfeitTxs(
                emuResult.signedForfeits,
                emuResult.signedCommitmentTx || (hasBoardingInputs ? commitmentB64 : undefined),
            );
        },
    };
}
