import { hex } from "@scure/base";
import { base64 } from "@scure/base";
import { Script } from "@scure/btc-signer/script.js";
import { equalBytes } from "@scure/btc-signer/utils.js";
import { aggregateKeys } from "../musig2";
import { TxTree } from "./txTree";
import { CosignerPublicKey, getArkPsbtFields } from "../utils/unknownFields";
import { Transaction } from "../utils/transaction";

export const ErrInvalidSettlementTxOutputs = new Error("invalid settlement transaction outputs");
export const ErrEmptyTree = new Error("empty tree");
export const ErrNumberOfInputs = new Error("invalid number of inputs");
export const ErrWrongSettlementTxid = new Error("wrong settlement txid");
export const ErrInvalidAmount = new Error("invalid amount");
export const ErrNoLeaves = new Error("no leaves");
export const ErrInvalidTaprootScript = new Error("invalid taproot script");
export const ErrInvalidRoundTxOutputs = new Error("invalid round transaction outputs");
export const ErrWrongCommitmentTxid = new Error("wrong commitment txid");
export const ErrMissingCosignersPublicKeys = new Error("missing cosigners public keys");

const BATCH_OUTPUT_VTXO_INDEX = 0;
const BATCH_OUTPUT_CONNECTORS_INDEX = 1;

export function validateConnectorsTxGraph(settlementTxB64: string, connectorsGraph: TxTree): void {
    connectorsGraph.validate();

    if (connectorsGraph.root.inputsLength !== 1) throw ErrNumberOfInputs;

    const rootInput = connectorsGraph.root.getInput(0);

    const settlementTx = Transaction.fromPSBT(base64.decode(settlementTxB64));
    if (settlementTx.outputsLength <= BATCH_OUTPUT_CONNECTORS_INDEX)
        throw ErrInvalidSettlementTxOutputs;

    const expectedRootTxid = settlementTx.id;

    if (!rootInput.txid) throw ErrWrongSettlementTxid;

    if (hex.encode(rootInput.txid) !== expectedRootTxid) throw ErrWrongSettlementTxid;

    if (rootInput.index !== BATCH_OUTPUT_CONNECTORS_INDEX) throw ErrWrongSettlementTxid;
}

// ValidateVtxoTxGraph checks if the given virtual output tx graph is valid.
// The function validates:
// - the number of nodes
// - the number of leaves
// - children coherence with parent.
// - every control block and taproot output scripts.
// - input and output amounts.
export function validateVtxoTxGraph(
    graph: TxTree,
    roundTransaction: Transaction,
    sweepTapTreeRoot: Uint8Array,
): void {
    if (roundTransaction.outputsLength < BATCH_OUTPUT_VTXO_INDEX + 1) {
        throw ErrInvalidRoundTxOutputs;
    }

    const batchOutput = roundTransaction.getOutput(BATCH_OUTPUT_VTXO_INDEX);
    if (!batchOutput?.amount || !batchOutput.script) {
        throw ErrInvalidRoundTxOutputs;
    }
    const batchOutputAmount = batchOutput.amount;

    if (!graph.root) {
        throw ErrEmptyTree;
    }

    const rootInput = graph.root.getInput(0);
    const commitmentTxid = roundTransaction.id;

    if (
        !rootInput.txid ||
        hex.encode(rootInput.txid) !== commitmentTxid ||
        rootInput.index !== BATCH_OUTPUT_VTXO_INDEX
    ) {
        throw ErrWrongCommitmentTxid;
    }

    let sumRootValue = 0n;
    for (let i = 0; i < graph.root.outputsLength; i++) {
        const output = graph.root.getOutput(i);
        if (output?.amount) {
            sumRootValue += output.amount;
        }
    }

    if (sumRootValue !== batchOutputAmount) {
        throw ErrInvalidAmount;
    }

    const leaves = graph.leaves();
    if (leaves.length === 0) {
        throw ErrNoLeaves;
    }

    // The root is no node's child, so the edge loop below never binds the batch output.
    if (!equalBytes(batchOutput.script, cosignersOutputScript(graph.root, sweepTapTreeRoot))) {
        throw ErrInvalidRoundTxOutputs;
    }

    // validate the graph structure
    graph.validate();

    // iterates over all the nodes of the graph to verify that cosigners public keys are corresponding to the parent output
    for (const g of graph.iterator()) {
        for (const [childIndex, child] of g.children) {
            const parentOutput = g.root.getOutput(childIndex);
            if (!parentOutput?.script) {
                throw new Error(`parent output ${childIndex} not found`);
            }

            const expected = cosignersOutputScript(child.root, sweepTapTreeRoot);
            if (!equalBytes(parentOutput.script, expected)) {
                throw ErrInvalidTaprootScript;
            }
        }
    }
}

export function cosignersOutputScript(tx: Transaction, sweepTapTreeRoot: Uint8Array): Uint8Array {
    const cosigners = getArkPsbtFields(tx, 0, CosignerPublicKey);
    if (cosigners.length === 0) throw ErrMissingCosignersPublicKeys;
    const keys = cosigners.map((c) => c.key);
    const { finalKey } = aggregateKeys(keys, true, { taprootTweak: sweepTapTreeRoot });
    return Script.encode(["OP_1", finalKey.slice(1)]);
}
