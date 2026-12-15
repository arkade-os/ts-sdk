import { schnorr } from "@noble/curves/secp256k1.js";
import { base64, hex } from "@scure/base";
import { DEFAULT_SEQUENCE, SigHash } from "@scure/btc-signer";
import { TAP_LEAF_VERSION, tapLeafHash } from "@scure/btc-signer/payment.js";
import { equalBytes } from "@scure/btc-signer/utils.js";
import { SCRIPT_QUERY_CHUNK_SIZE } from "../../contracts/constants";
import { emulatorInputIndexes } from "../../contracts/onchainSpend";
import { ChainTxType } from "../../providers/indexer";
import type { OnchainProvider } from "../../providers/onchain";
import { scriptFromTapLeafScript } from "../../script/base";
import { CSVMultisigTapscript, MultisigTapscript } from "../../script/tapscript";
import { cosignersOutputScript } from "../../tree/validation";
import { findP2AOutput } from "../../utils/anchor";
import { verifyTapscriptSignatures } from "../../utils/arkTransaction";
import { toXOnly } from "../../utils/keys";
import { Transaction } from "../../utils/transaction";
import { getArkPsbtFields, OperatorKeyTweak, VtxoTreeExpiry } from "../../utils/unknownFields";
import type { VirtualCoin } from "../index";
import type { ExitChainResolver } from "./resolver";

export interface VerifyVtxoChainParams {
    vtxo: Pick<VirtualCoin, "txid" | "vout" | "value" | "script">;
    resolver: ExitChainResolver;
    onchain: Pick<OnchainProvider, "getTxStatus" | "getRawTransaction">;
    /** Trusted operator sweep key (x-only or compressed), e.g. wallet.forfeitPubkey. */
    forfeitPubkey: Uint8Array;
    /** Trusted signer for ARK receipts. Use null only for a locally verified settlement. */
    operatorPubkey: Uint8Array | null;
    /** For TREE receipts, the txid returned by wallet.settle(), never from the indexer. */
    trustedCommitmentTxid?: string;
}

const TXID = /^[0-9a-f]{64}$/;
// arkd limits page size only. Bound verification work before requesting PSBTs.
const MAX_VTXO_CHAIN_NODES = 1024;

function isP2TR(script: Uint8Array): boolean {
    return script.length === 34 && script[0] === 0x51 && script[1] === 0x20;
}

function readOutput(tx: Transaction, vout: number) {
    const output = tx.getOutput(vout);
    const script = output.script;
    // The indexer presents a sub-dust OP_RETURN as a spendable P2TR script.
    if (script?.length === 34 && script[0] === 0x6a && script[1] === 0x20) {
        throw new Error(`Unsupported sub-dust VTXO at ${tx.id}:${vout}`);
    }
    return output;
}

function verifyBatchOutput(tree: Transaction, script: Uint8Array, forfeitPubkey: Uint8Array) {
    const expiries = getArkPsbtFields(tree, 0, VtxoTreeExpiry);
    if (expiries.length !== 1) throw new Error("Expected one TREE expiry");
    const sweep = CSVMultisigTapscript.encode({ timelock: expiries[0], pubkeys: [forfeitPubkey] });
    // The PSBT supplies the cosigners and expiry. Bind both to the confirmed output.
    if (!equalBytes(script, cosignersOutputScript(tree, tapLeafHash(sweep.script)))) {
        throw new Error(`Invalid batch output for TREE ${tree.id}`);
    }
}

function validParent(child: ChainTxType, parent: ChainTxType | undefined, vout: number): boolean {
    switch (child) {
        case ChainTxType.TREE:
            return parent === ChainTxType.TREE || (parent === ChainTxType.COMMITMENT && vout === 0);
        case ChainTxType.CHECKPOINT:
            return parent === ChainTxType.TREE || parent === ChainTxType.ARK;
        case ChainTxType.ARK:
            return parent === ChainTxType.CHECKPOINT && vout === 0;
        default:
            return false;
    }
}

async function readCommitment(txid: string, onchain: VerifyVtxoChainParams["onchain"]) {
    if (!(await onchain.getTxStatus(txid)).confirmed) {
        throw new Error(`Commitment ${txid} is not confirmed`);
    }
    const tx = Transaction.fromRaw(await onchain.getRawTransaction(txid));
    if (tx.id !== txid) throw new Error(`Commitment txid mismatch for ${txid}`);
    return tx;
}

function verifySignatures(tx: Transaction, type: ChainTxType, operatorPubkey: string | null) {
    if (type === ChainTxType.TREE) {
        const { tapKeySig, witnessUtxo } = tx.getInput(0);
        const { script, amount } = witnessUtxo!;
        const message = tx.preimageWitnessV1(0, [script], SigHash.DEFAULT, [amount]);
        if (
            !tapKeySig ||
            tapKeySig.length !== 64 ||
            !schnorr.verify(tapKeySig, message, script.subarray(2))
        ) {
            throw new Error(`Invalid TREE signature for ${tx.id}`);
        }
        return;
    }

    for (let i = 0; i < tx.inputsLength; i++) {
        const { tapKeySig, tapLeafScript, tapScriptSig } = tx.getInput(i);
        if (
            tapKeySig ||
            tapLeafScript?.length !== 1 ||
            tapLeafScript[0][1].at(-1) !== TAP_LEAF_VERSION
        ) {
            throw new Error(`Expected one tapscript spend for ${tx.id} input ${i}`);
        }
        const script = scriptFromTapLeafScript(tapLeafScript[0]);
        const { pubkeys } = MultisigTapscript.decode(script).params;
        const keys = pubkeys.map((pk) => hex.encode(pk));
        if (new Set(keys).size !== keys.length || (tapScriptSig?.length ?? 0) > keys.length) {
            throw new Error(`Unexpected multisig signers for ${tx.id} input ${i}`);
        }
        if (operatorPubkey !== null && !keys.includes(operatorPubkey)) {
            if (
                getArkPsbtFields(tx, i, OperatorKeyTweak).length ||
                emulatorInputIndexes(tx).has(i)
            ) {
                throw new Error(`Unsupported operator key tweak for ${tx.id} input ${i}`);
            }
            throw new Error(`Missing expected operator signer for ${tx.id} input ${i}`);
        }
        verifyTapscriptSignatures(tx, i, keys, [], [SigHash.DEFAULT], tapLeafHash(script));
    }
}

/**
 * Check a received output against its signed ancestry and confirmed commitments.
 * Pass the expected amount and script and a trusted onchain provider.
 * Use `createExitChainResolver({ indexer })` to avoid caching PSBTs before verification.
 * Throws if any link is missing, invalid or unsupported.
 *
 * Every batch output must commit to the sweep path for `forfeitPubkey`. Anyone can
 * copy that public key. For ARK receipts, `operatorPubkey` must sign every ARK and
 * CHECKPOINT input. For a settled TREE, pass `operatorPubkey: null` and pin the
 * commitment txid from your own settlement, independently of the resolver.
 *
 * Supports TREE key spends and plain multisig CHECKPOINT and ARK spends with
 * SIGHASH_DEFAULT. Each must have a P2A anchor. The SDK checks up to 1,024 chain
 * entries, including commitments and repeated ancestors. Sub-dust outputs and
 * tweaked operator signatures are unsupported. Expiry and spendability are not checked.
 */
export async function verifyVtxoChain({
    vtxo,
    resolver,
    onchain,
    operatorPubkey,
    forfeitPubkey,
    trustedCommitmentTxid,
}: VerifyVtxoChainParams): Promise<void> {
    const { txid: target, vout, value, script } = vtxo;
    if (!TXID.test(target) || !Number.isInteger(vout) || vout < 0 || vout > 0xffffffff) {
        throw new Error("Invalid VTXO outpoint");
    }
    if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid VTXO value");
    if (operatorPubkey !== null && !(operatorPubkey instanceof Uint8Array)) {
        throw new Error("operatorPubkey must be a Uint8Array or null");
    }
    const expectedOperator =
        operatorPubkey === null ? null : hex.encode(toXOnly(operatorPubkey, "operatorPubkey"));
    if (!(forfeitPubkey instanceof Uint8Array)) throw new Error("Missing forfeitPubkey");
    const sweepKey = new Uint8Array(toXOnly(forfeitPubkey, "forfeitPubkey"));
    if (
        expectedOperator === null &&
        (!trustedCommitmentTxid || !TXID.test(trustedCommitmentTxid))
    ) {
        throw new Error("TREE verification requires a trusted commitment txid");
    }

    // arkd can list a shared ancestor once per branch. Only its type is used here:
    // logical spends can differ from the physical prevouts of checkpoints.
    const chain = await resolver.getVtxoChain({ txid: target, vout });
    if (chain.length > MAX_VTXO_CHAIN_NODES) {
        throw new Error(`VTXO chain exceeds limit of ${MAX_VTXO_CHAIN_NODES} entries`);
    }
    const typeByTxid = new Map<string, ChainTxType>();
    for (const { txid, type } of chain) {
        if (!TXID.test(txid)) throw new Error("Invalid transaction id in VTXO chain");
        if (typeByTxid.has(txid) && typeByTxid.get(txid) !== type) {
            throw new Error(`Conflicting transaction types for ${txid}`);
        }
        typeByTxid.set(txid, type);
    }
    const targetType = typeByTxid.get(target);
    if (targetType !== ChainTxType.TREE && targetType !== ChainTxType.ARK) {
        throw new Error(`Missing TREE or ARK transaction for ${target}`);
    }
    if (expectedOperator !== null && targetType === ChainTxType.TREE) {
        throw new Error(`Cannot verify operator signature for TREE target ${target}`);
    }
    if (expectedOperator === null && targetType === ChainTxType.ARK) {
        throw new Error("ARK verification requires an operator signer key");
    }

    const virtualTxids = [...typeByTxid.keys()].filter(
        (id) => typeByTxid.get(id) !== ChainTxType.COMMITMENT,
    );
    const transactions = new Map<string, Transaction>();
    // Each txid costs about as much URL space as an indexed script.
    for (let i = 0; i < virtualTxids.length; i += SCRIPT_QUERY_CHUNK_SIZE) {
        const chunk = virtualTxids.slice(i, i + SCRIPT_QUERY_CHUNK_SIZE);
        const pending = new Set(chunk);
        const psbts = await resolver.getVirtualTxs(chunk);
        if (psbts.length > pending.size) {
            throw new Error(`Expected at most ${pending.size} virtual transaction PSBTs`);
        }
        for (const psbt of psbts) {
            const tx = Transaction.fromPSBT(base64.decode(psbt));
            const id = tx.id;
            if (!pending.delete(id)) throw new Error(`Unexpected or duplicate PSBT for ${id}`);
            transactions.set(id, tx);
        }
        if (pending.size) throw new Error("Missing virtual transaction PSBT");
    }

    const output = readOutput(transactions.get(target)!, vout);
    if (
        !output.script ||
        !isP2TR(output.script) ||
        output.amount !== BigInt(value) ||
        !equalBytes(output.script, hex.decode(script))
    ) {
        throw new Error(`Received output does not match ${target}:${vout}`);
    }

    const spent = new Set<string>();
    const visited = new Set<string>();
    const stack = [target];
    while (stack.length) {
        const txid = stack.pop()!;
        if (visited.has(txid)) continue;
        visited.add(txid);
        const tx = transactions.get(txid)!;
        const type = typeByTxid.get(txid)!;
        if (!tx.inputsLength || (type !== ChainTxType.ARK && tx.inputsLength !== 1)) {
            throw new Error(`Invalid input count for ${txid}`);
        }

        if (tx.lockTime !== 0) throw new Error(`Unexpected locktime in ${txid}`);
        let totalIn = 0n;
        for (let i = 0; i < tx.inputsLength; i++) {
            const input = tx.getInput(i);
            if (
                !input.txid ||
                input.index === undefined ||
                input.sequence !== DEFAULT_SEQUENCE ||
                input.finalScriptSig?.length ||
                input.finalScriptWitness ||
                (input.sighashType ?? SigHash.DEFAULT) !== SigHash.DEFAULT
            ) {
                throw new Error(`Unsupported input ${i} in ${txid}`);
            }
            const parentId = hex.encode(input.txid);
            const parentType = typeByTxid.get(parentId);
            const outpoint = `${parentId}:${input.index}`;
            if (!validParent(type, parentType, input.index))
                throw new Error(`Invalid parent ${outpoint} for ${txid}`);
            if (spent.has(outpoint)) throw new Error(`Double spend of ${outpoint}`);
            spent.add(outpoint);

            if (parentType === ChainTxType.COMMITMENT) {
                if (trustedCommitmentTxid !== undefined && parentId !== trustedCommitmentTxid) {
                    throw new Error("TREE does not spend the trusted commitment");
                }
                transactions.set(parentId, await readCommitment(parentId, onchain));
                visited.add(parentId);
            } else {
                stack.push(parentId);
            }
            const { script, amount } = readOutput(transactions.get(parentId)!, input.index);
            if (!script || !isP2TR(script) || amount === undefined)
                throw new Error(`Invalid prevout ${outpoint}`);
            if (parentType === ChainTxType.COMMITMENT) verifyBatchOutput(tx, script, sweepKey);
            const prev = input.witnessUtxo;
            if (prev && (prev.amount !== amount || !equalBytes(prev.script, script))) {
                throw new Error(`Mismatched witnessUtxo for ${outpoint}`);
            }
            // scure checks the control block and parity on decode or when the prevout
            // becomes available. Every input's sighash commits to all of these prevouts.
            if (!prev) tx.updateInput(i, { witnessUtxo: { script, amount } }, true);
            totalIn += amount;
        }

        let totalOut = 0n;
        for (let i = 0; i < tx.outputsLength; i++) {
            const { amount } = tx.getOutput(i);
            if (amount === undefined || amount < 0n) throw new Error(`Invalid amount in ${txid}`);
            totalOut += amount;
        }
        // Even when the operator charges a fee, it goes to the P2A output.
        findP2AOutput(tx);
        if (totalOut !== totalIn) throw new Error(`Inputs and outputs do not balance in ${txid}`);
        verifySignatures(tx, type, expectedOperator);
    }
    if (visited.size !== typeByTxid.size) throw new Error("Unrelated transactions in VTXO chain");
    if (visited.size === virtualTxids.length) throw new Error("Missing commitment in VTXO chain");
}
