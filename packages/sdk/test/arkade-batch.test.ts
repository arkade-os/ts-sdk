import { describe, it, expect, vi, beforeEach } from "vitest";
import { base64, hex } from "@scure/base";
import { sha256 } from "@scure/btc-signer/utils.js";
import { Address, OutScript, Script, SigHash } from "@scure/btc-signer";

// The handler must delegate graph/recipient validation to the shared
// validators; mock both so the test drives only the wiring.
vi.mock("../src/tree/validation", () => ({
    validateVtxoTxGraph: vi.fn(),
    validateConnectorsTxGraph: vi.fn(),
}));
// The commitment-equality assertion stays real: it is under test below.
vi.mock("../src/wallet/validation", async (importActual) => ({
    ...(await importActual<typeof import("../src/wallet/validation")>()),
    validateBatchRecipients: vi.fn(),
}));

import { createArkadeBatchHandler, type ArkadeBatchInput } from "../src/arkade/batch";
import { validateBatchRecipients, ErrOffchainOutputNotFound } from "../src/wallet/validation";
import { validateVtxoTxGraph } from "../src/tree/validation";
import { Transaction } from "../src/utils/transaction";
import { ConditionWitness, getArkPsbtFields } from "../src/utils/unknownFields";
import { VtxoScript } from "../src/script/base";
import { ConditionMultisigTapscript } from "../src/script/tapscript";
import { networks } from "../src/networks";
import type { Recipient } from "../src/wallet";
import type { SignerSession } from "../src/tree/signingSession";
import type {
    OperatorProvider,
    BatchStartedEvent,
    TreeSigningStartedEvent,
} from "../src/providers/ark";
import type { EmulatorProvider } from "../src/providers/emulator";
import type { Identity } from "../src/identity";
import type { Proof } from "../src/proof";
import type { TxTree } from "../src/tree/txTree";

const SIGNER_XONLY = "11".repeat(32);
const INTENT_ID = "intent-123";

function makeSession() {
    return {
        getPublicKey: vi.fn(async () => hex.decode("02" + SIGNER_XONLY)),
        init: vi.fn(async () => {}),
        getNonces: vi.fn(async () => ({}) as never),
        aggregatedNonces: vi.fn(),
        sign: vi.fn(),
    } as unknown as SignerSession;
}

const FORFEIT_ADDRESS = Address(networks.regtest).encode({
    type: "tr",
    pubkey: hex.decode("22".repeat(32)),
});

function makeArkProvider() {
    return {
        confirmRegistration: vi.fn(async () => {}),
        getInfo: vi.fn(async () => ({
            forfeitPubkey: "02" + "22".repeat(32),
            forfeitAddress: FORFEIT_ADDRESS,
            dust: 1000,
        })),
        submitTreeNonces: vi.fn(async () => {}),
        submitTreeSignatures: vi.fn(async () => {}),
        submitSignedForfeitTxs: vi.fn(async () => {}),
    } as unknown as OperatorProvider;
}

function makeEmulator() {
    return {
        submitFinalization: vi.fn(async () => ({ signedForfeits: [], signedCommitmentTx: null })),
    } as unknown as EmulatorProvider;
}

/** A commitment tx PSBT; `amount` makes distinct fixtures distinguishable. */
function commitment(amount: bigint): string {
    const tx = new Transaction({ allowUnknownOutputs: true });
    tx.addOutput({ script: new Uint8Array([0x51]), amount });
    return base64.encode(tx.toPSBT());
}

function makeEvents() {
    const commitmentTx = new Transaction({ allowUnknownOutputs: true });
    commitmentTx.addOutput({ script: new Uint8Array([0x51]), amount: 5000n });

    const batchStarted = {
        id: "batch-1",
        intentIdHashes: [hex.encode(sha256(new TextEncoder().encode(INTENT_ID)))],
        batchExpiry: 100n,
    } as unknown as BatchStartedEvent;

    const treeSigningStarted = {
        id: "batch-1",
        cosignersPublicKeys: ["02" + SIGNER_XONLY],
        unsignedCommitmentTx: base64.encode(commitmentTx.toPSBT()),
    } as unknown as TreeSigningStartedEvent;

    const vtxoTree = { leaves: () => [] } as unknown as TxTree;

    return { batchStarted, treeSigningStarted, vtxoTree };
}

const DECLARED_OUTPUT = {
    script: new Uint8Array([0x51, 0x20, ...new Uint8Array(32).fill(7)]),
    amount: 1000n,
};

/** A proof declaring `outputs`; the leading zero-amount OP_RETURN is
 * what `Proof.create` writes when the caller declared none. */
function proofDeclaring(outputs: { script: Uint8Array; amount: bigint }[] = []): string {
    const tx = new Transaction({ allowUnknownOutputs: true });
    tx.addOutput({ script: new Uint8Array([0x6a]), amount: 0n });
    for (const output of outputs) tx.addOutput(output);
    return base64.encode(tx.toPSBT());
}

function makeHandler(
    session: SignerSession,
    arkProvider: OperatorProvider,
    recipients?: Recipient[],
    emulator: EmulatorProvider = {} as unknown as EmulatorProvider,
    signedProof: string = proofDeclaring(),
    onchainOutputIndexes: number[] = [],
) {
    return createArkadeBatchHandler(
        INTENT_ID,
        [],
        {} as unknown as Identity,
        signedProof,
        { onchain_output_indexes: onchainOutputIndexes } as unknown as Proof.RegisterMessage,
        session,
        arkProvider,
        emulator,
        networks.regtest,
        recipients,
    );
}

describe("createArkadeBatchHandler recipient validation", () => {
    beforeEach(() => {
        vi.mocked(validateBatchRecipients).mockReset();
        vi.mocked(validateVtxoTxGraph).mockReset();
    });

    it("validates expected recipients against the vtxo tree before signing", async () => {
        const session = makeSession();
        const recipients: Recipient[] = [{ address: "ark1qexample", amount: 1000 }];
        const handler = makeHandler(session, makeArkProvider(), recipients);
        const { batchStarted, treeSigningStarted, vtxoTree } = makeEvents();

        await handler.onBatchStarted(batchStarted);
        const { skip } = await handler.onTreeSigningStarted(treeSigningStarted, vtxoTree);

        expect(skip).toBe(false);
        expect(validateVtxoTxGraph).toHaveBeenCalledTimes(1);
        expect(validateBatchRecipients).toHaveBeenCalledTimes(1);
        const [txArg, leavesArg, recipientsArg, networkArg] =
            vi.mocked(validateBatchRecipients).mock.calls[0];
        expect(txArg.getOutput(0)?.amount).toBe(5000n);
        expect(leavesArg).toEqual([]);
        expect(recipientsArg).toBe(recipients);
        expect(networkArg).toBe(networks.regtest);
    });

    it("aborts signing when a recipient is missing from the tree", async () => {
        const session = makeSession();
        vi.mocked(validateBatchRecipients).mockImplementation(() => {
            throw ErrOffchainOutputNotFound("ark1qexample");
        });
        const handler = makeHandler(session, makeArkProvider(), [
            { address: "ark1qexample", amount: 1000 },
        ]);
        const { batchStarted, treeSigningStarted, vtxoTree } = makeEvents();

        await handler.onBatchStarted(batchStarted);
        await expect(handler.onTreeSigningStarted(treeSigningStarted, vtxoTree)).rejects.toThrow(
            /output not found/,
        );
        expect(session.init).not.toHaveBeenCalled();
    });

    it("skips recipient validation when none are provided (compat)", async () => {
        const session = makeSession();
        const handler = makeHandler(session, makeArkProvider());
        const { batchStarted, treeSigningStarted, vtxoTree } = makeEvents();

        await handler.onBatchStarted(batchStarted);
        const { skip } = await handler.onTreeSigningStarted(treeSigningStarted, vtxoTree);

        expect(skip).toBe(false);
        expect(validateBatchRecipients).not.toHaveBeenCalled();
    });

    it("falls back to the proof's own outputs when no recipients are given", async () => {
        const session = makeSession();
        const handler = makeHandler(
            session,
            makeArkProvider(),
            undefined,
            undefined,
            proofDeclaring([DECLARED_OUTPUT]),
        );
        const { batchStarted, treeSigningStarted } = makeEvents();
        const leaf = new Transaction({ allowUnknownOutputs: true });
        leaf.addOutput(DECLARED_OUTPUT);
        const vtxoTree = { leaves: () => [leaf] } as unknown as TxTree;

        await handler.onBatchStarted(batchStarted);
        const { skip } = await handler.onTreeSigningStarted(treeSigningStarted, vtxoTree);

        expect(skip).toBe(false);
        expect(session.init).toHaveBeenCalled();
    });

    it("aborts when the tree omits an output the proof declared", async () => {
        const session = makeSession();
        const handler = makeHandler(
            session,
            makeArkProvider(),
            undefined,
            undefined,
            proofDeclaring([DECLARED_OUTPUT]),
        );
        const { batchStarted, treeSigningStarted, vtxoTree } = makeEvents();

        await handler.onBatchStarted(batchStarted);
        await expect(handler.onTreeSigningStarted(treeSigningStarted, vtxoTree)).rejects.toThrow(
            /offchain output 1 of the proof is not present/,
        );
        expect(session.init).not.toHaveBeenCalled();
    });
});

describe("createArkadeBatchHandler commitment tx equality", () => {
    beforeEach(() => {
        vi.mocked(validateBatchRecipients).mockReset();
        vi.mocked(validateVtxoTxGraph).mockReset();
    });

    async function runUntilFinalization(finalCommitmentTx: string) {
        const arkProvider = makeArkProvider();
        const emulator = makeEmulator();
        const handler = makeHandler(makeSession(), arkProvider, undefined, emulator);
        const { batchStarted, treeSigningStarted, vtxoTree } = makeEvents();

        await handler.onBatchStarted(batchStarted);
        await handler.onTreeSigningStarted(treeSigningStarted, vtxoTree);

        return {
            arkProvider,
            finalize: handler.onBatchFinalization({ commitmentTx: finalCommitmentTx } as never),
        };
    }

    it("rejects a finalization commitment tx that differs from the validated one", async () => {
        const { arkProvider, finalize } = await runUntilFinalization(commitment(9999n));

        await expect(finalize).rejects.toThrow(
            /finalization commitment tx .* differs from the validated commitment tx/,
        );
        expect(arkProvider.submitSignedForfeitTxs).not.toHaveBeenCalled();
    });

    it("accepts the validated commitment tx at finalization", async () => {
        // Same 5000n output as makeEvents' tree-signing commitment.
        const { arkProvider, finalize } = await runUntilFinalization(commitment(5000n));

        await finalize;
        expect(arkProvider.submitSignedForfeitTxs).toHaveBeenCalledTimes(1);
    });
});

// A batch that never signs the tree (onchain-only outputs) reaches finalization
// with no validated commitment txid, so recipients have not been checked yet.
describe("createArkadeBatchHandler finalization without tree signing", () => {
    beforeEach(() => {
        vi.mocked(validateBatchRecipients).mockReset();
        vi.mocked(validateVtxoTxGraph).mockReset();
    });

    const ONCHAIN_ADDRESS = Address(networks.regtest).encode({
        type: "tr",
        pubkey: hex.decode("33".repeat(32)),
    });

    /** A commitment tx paying `amount` to `ONCHAIN_ADDRESS`. */
    function onchainCommitment(amount: bigint): string {
        const tx = new Transaction({ allowUnknownOutputs: true });
        tx.addOutput({
            script: OutScript.encode(Address(networks.regtest).decode(ONCHAIN_ADDRESS)),
            amount,
        });
        return base64.encode(tx.toPSBT());
    }

    async function finalizeWithout(commitmentTx: string, recipients?: Recipient[]) {
        const arkProvider = makeArkProvider();
        const emulator = makeEmulator();
        const handler = makeHandler(makeSession(), arkProvider, recipients, emulator);

        await handler.onBatchStarted(makeEvents().batchStarted);

        return {
            arkProvider,
            emulator,
            finalize: handler.onBatchFinalization({ commitmentTx } as never),
        };
    }

    it("rejects a commitment tx that does not pay the requested recipient", async () => {
        const { arkProvider, emulator, finalize } = await finalizeWithout(onchainCommitment(900n), [
            { address: ONCHAIN_ADDRESS, amount: 1000 },
        ]);

        await expect(finalize).rejects.toThrow(/onchain output not found/);
        expect(emulator.submitFinalization).not.toHaveBeenCalled();
        expect(arkProvider.submitSignedForfeitTxs).not.toHaveBeenCalled();
    });

    it("accepts a commitment tx paying the requested recipient exactly", async () => {
        const { arkProvider, finalize } = await finalizeWithout(onchainCommitment(1000n), [
            { address: ONCHAIN_ADDRESS, amount: 1000 },
        ]);

        await finalize;
        expect(arkProvider.submitSignedForfeitTxs).toHaveBeenCalledTimes(1);
    });

    it("does not re-check recipients when tree signing already validated them", async () => {
        const arkProvider = makeArkProvider();
        const handler = makeHandler(
            makeSession(),
            arkProvider,
            [{ address: ONCHAIN_ADDRESS, amount: 1000 }],
            makeEmulator(),
        );
        const { batchStarted, treeSigningStarted, vtxoTree } = makeEvents();

        await handler.onBatchStarted(batchStarted);
        await handler.onTreeSigningStarted(treeSigningStarted, vtxoTree);

        // makeEvents' commitment pays no one; only the finalization-time guard
        // would object, and it must stay disarmed here.
        await handler.onBatchFinalization({ commitmentTx: commitment(5000n) } as never);

        expect(validateBatchRecipients).toHaveBeenCalledTimes(1);
        expect(arkProvider.submitSignedForfeitTxs).toHaveBeenCalledTimes(1);
    });

    it("stays permissive when no recipients are provided (compat)", async () => {
        const { arkProvider, finalize } = await finalizeWithout(onchainCommitment(900n));

        await finalize;
        expect(arkProvider.submitSignedForfeitTxs).toHaveBeenCalledTimes(1);
    });
});

describe("createArkadeBatchHandler without a signer", () => {
    const keyless = (input: ArkadeBatchInput, emulator?: EmulatorProvider) => () =>
        createArkadeBatchHandler(
            INTENT_ID,
            [input],
            undefined,
            proofDeclaring(),
            { onchain_output_indexes: [] } as unknown as Proof.RegisterMessage,
            makeSession(),
            makeArkProvider(),
            emulator,
            networks.regtest,
        );

    it("refuses boarding inputs when an emulator co-signs", () => {
        const boarding = { txid: "aa".repeat(32), vout: 0, value: 1000 };

        expect(keyless(boarding as unknown as ArkadeBatchInput, makeEmulator())).toThrow(
            /boarding inputs need a signer unless the operator runs their Arkade Script/,
        );
    });

    it("refuses a boarding input with no Arkade script when the operator signs", () => {
        const boarding = {
            txid: "aa".repeat(32),
            vout: 0,
            value: 1000,
            arkadeScriptBytes: new Uint8Array(0),
        };

        expect(keyless(boarding as unknown as ArkadeBatchInput)).toThrow(
            /inputs without an Arkade script need a signer/,
        );
    });

    it("refuses a boarding input whose forfeit leaf is not the leaf its proof spends", () => {
        const [board, other] = new VtxoScript([new Uint8Array([0x51]), new Uint8Array([0x52])])
            .leaves;
        const boarding = {
            txid: "aa".repeat(32),
            vout: 0,
            value: 1000,
            forfeitTapLeafScript: other,
            proofTapLeafScript: board,
            arkadeScriptBytes: new Uint8Array([1]),
        };

        expect(keyless(boarding as unknown as ArkadeBatchInput)).toThrow(
            /must spend the leaf its proof spends/,
        );
    });

    it("refuses a boarding input whose forfeit leaf has the proof leaf's script but another control block", () => {
        const [board] = new VtxoScript([new Uint8Array([0x51]), new Uint8Array([0x52])]).leaves;
        const boarding = {
            txid: "aa".repeat(32),
            vout: 0,
            value: 1000,
            forfeitTapLeafScript: [
                { ...board[0], internalKey: new Uint8Array(32).fill(1) },
                board[1],
            ],
            proofTapLeafScript: board,
            arkadeScriptBytes: new Uint8Array([1]),
        };

        expect(keyless(boarding as unknown as ArkadeBatchInput)).toThrow(
            /must spend the leaf its proof spends/,
        );
    });

    it("refuses a virtual input with no Arkade script, whose forfeit needs a key", () => {
        const plain = {
            txid: "bb".repeat(32),
            vout: 0,
            value: 1000,
            script: "5120" + "11".repeat(32),
            arkadeScriptBytes: new Uint8Array(0),
        };

        expect(keyless(plain as unknown as ArkadeBatchInput, makeEmulator())).toThrow(
            /inputs without an Arkade script need a signer/,
        );
    });
});

describe("createArkadeBatchHandler forfeits", () => {
    beforeEach(() => {
        vi.mocked(validateBatchRecipients).mockReset();
        vi.mocked(validateVtxoTxGraph).mockReset();
    });

    it("carries an input's condition witness onto its forfeit, which arkd evaluates", async () => {
        const preimage = new Uint8Array(32).fill(9);
        const leaf = ConditionMultisigTapscript.encode({
            conditionScript: Script.encode(["SHA256", sha256(preimage), "EQUAL"]),
            pubkeys: [hex.decode("33".repeat(32))],
        }).script;
        const vtxoScript = new VtxoScript([leaf]);
        const coin = (vout: number, extraWitness?: Uint8Array[]) =>
            ({
                txid: "cc".repeat(32),
                vout,
                value: 5000,
                script: hex.encode(vtxoScript.pkScript),
                tapTree: vtxoScript.encode(),
                forfeitTapLeafScript: vtxoScript.findLeaf(hex.encode(leaf)),
                proofTapLeafScript: vtxoScript.findLeaf(hex.encode(leaf)),
                arkadeScriptBytes: new Uint8Array([0x51]),
                virtualStatus: { state: "settled" },
                status: { confirmed: true },
                createdAt: new Date(),
                ...(extraWitness ? { extraWitness } : {}),
            }) as unknown as ArkadeBatchInput;
        const connector = () => {
            const tx = new Transaction();
            tx.addOutput({
                script: new Uint8Array([0x51, 0x20, ...new Uint8Array(32).fill(5)]),
                amount: 330n,
            });
            return tx;
        };
        const connectorTree = {
            leaves: () => [connector(), connector()],
            iterator: function* () {},
        } as unknown as TxTree;
        const arkProvider = makeArkProvider();
        const emulator = makeEmulator();
        const handler = createArkadeBatchHandler(
            INTENT_ID,
            [coin(0, [preimage]), coin(1)],
            undefined,
            proofDeclaring(),
            { onchain_output_indexes: [] } as unknown as Proof.RegisterMessage,
            makeSession(),
            arkProvider,
            emulator,
            networks.regtest,
        );
        const { batchStarted, treeSigningStarted, vtxoTree } = makeEvents();

        await handler.onBatchStarted(batchStarted);
        await handler.onTreeSigningStarted(treeSigningStarted, vtxoTree);
        await handler.onBatchFinalization(
            { commitmentTx: commitment(5000n) } as never,
            undefined,
            connectorTree,
        );

        const forfeits = vi.mocked(emulator.submitFinalization).mock.calls[0][1] as string[];
        const fields = forfeits.map((f) =>
            getArkPsbtFields(Transaction.fromPSBT(base64.decode(f)), 0, ConditionWitness),
        );
        expect(fields).toEqual([[[preimage]], []]);
    });
});

describe("createArkadeBatchHandler boarding inputs", () => {
    const script = new VtxoScript([new Uint8Array([0x51])]);
    const boarding = {
        txid: "aa".repeat(32),
        vout: 0,
        value: 1000,
        status: { confirmed: true },
        tapTree: script.encode(),
        forfeitTapLeafScript: script.leaves[0],
        proofTapLeafScript: script.leaves[0],
        arkadeScriptBytes: new Uint8Array([1]),
    } as unknown as ArkadeBatchInput;

    function served(): string {
        const tx = new Transaction({ allowUnknownOutputs: true });
        tx.addInput({
            txid: hex.decode(boarding.txid),
            index: boarding.vout,
            sighashType: SigHash.ALL_ANYONECANPAY,
        });
        tx.addOutput({ script: new Uint8Array([0x51]), amount: 1000n });
        return base64.encode(tx.toPSBT());
    }

    it("signs a boarding input under SIGHASH_DEFAULT whatever sighash the server declared", async () => {
        const signer = { sign: vi.fn(async (tx: Transaction) => tx) };
        const handler = createArkadeBatchHandler(
            INTENT_ID,
            [boarding],
            signer as unknown as Identity,
            proofDeclaring(),
            { onchain_output_indexes: [] } as unknown as Proof.RegisterMessage,
            makeSession(),
            makeArkProvider(),
            makeEmulator(),
            networks.regtest,
        );

        await handler.onBatchStarted(makeEvents().batchStarted);
        await handler.onBatchFinalization({ commitmentTx: served() } as never);

        const [signed] = signer.sign.mock.calls[0];
        expect(signed.getInput(0).sighashType).toBe(SigHash.DEFAULT);
    });

    it("leaves a boarding input to the operator when no emulator co-signs", async () => {
        const arkProvider = makeArkProvider();
        const handler = createArkadeBatchHandler(
            INTENT_ID,
            [boarding],
            undefined,
            proofDeclaring(),
            { onchain_output_indexes: [] } as unknown as Proof.RegisterMessage,
            makeSession(),
            arkProvider,
            undefined,
            networks.regtest,
        );

        await handler.onBatchStarted(makeEvents().batchStarted);
        await handler.onBatchFinalization({ commitmentTx: served() } as never);

        const [, commitment] = vi.mocked(arkProvider.submitSignedForfeitTxs).mock.calls[0];
        const input = Transaction.fromPSBT(base64.decode(commitment!)).getInput(0);
        expect(input.tapLeafScript).toEqual([script.leaves[0]]);
        expect(input.tapScriptSig).toBeUndefined();
    });

    it("refuses, before confirming, an arkd that does not sign a boarding input", async () => {
        const arkProvider = makeArkProvider();
        vi.mocked(arkProvider.getInfo).mockResolvedValueOnce({
            ...(await arkProvider.getInfo()),
            version: "v0.9.27-rc.6",
        } as never);
        const handler = createArkadeBatchHandler(
            INTENT_ID,
            [boarding],
            undefined,
            proofDeclaring(),
            { onchain_output_indexes: [] } as unknown as Proof.RegisterMessage,
            makeSession(),
            arkProvider,
            undefined,
            networks.regtest,
        );

        await expect(handler.onBatchStarted(makeEvents().batchStarted)).rejects.toThrow(
            /does not sign a boarding input/,
        );
        expect(arkProvider.confirmRegistration).not.toHaveBeenCalled();
    });

    it("signs only the boarding inputs whose leaf names the signer's key", async () => {
        const key = new Uint8Array(32).fill(7);
        const owned = new VtxoScript([Script.encode([key, "CHECKSIG"])]);
        const mine = { ...boarding, txid: "bb".repeat(32), forfeitTapLeafScript: owned.leaves[0] };
        const signer = {
            xOnlyPublicKey: async () => key,
            sign: vi.fn(async (tx: Transaction, _indices?: number[]) => tx),
        };
        const arkProvider = makeArkProvider();
        const handler = createArkadeBatchHandler(
            INTENT_ID,
            [boarding, { ...mine, proofTapLeafScript: owned.leaves[0] } as ArkadeBatchInput],
            signer as unknown as Identity,
            proofDeclaring(),
            { onchain_output_indexes: [] } as unknown as Proof.RegisterMessage,
            makeSession(),
            arkProvider,
            undefined,
            networks.regtest,
        );
        const tx = new Transaction({ allowUnknownOutputs: true });
        for (const txid of [(boarding as { txid: string }).txid, mine.txid]) {
            tx.addInput({ txid: hex.decode(txid), index: 0 });
        }
        tx.addOutput({ script: new Uint8Array([0x51]), amount: 2000n });

        await handler.onBatchStarted(makeEvents().batchStarted);
        await handler.onBatchFinalization({ commitmentTx: base64.encode(tx.toPSBT()) } as never);

        expect(signer.sign.mock.calls[0][1]).toEqual([1]);
    });

    it("refuses, before confirming, a boarding input left to the operator that spends another leaf than its proof", async () => {
        const [board, other] = new VtxoScript([new Uint8Array([0x51]), new Uint8Array([0x52])])
            .leaves;
        const signer = {
            xOnlyPublicKey: async () => new Uint8Array(32).fill(7),
            sign: vi.fn(async (tx: Transaction) => tx),
        };
        const arkProvider = makeArkProvider();
        const handler = createArkadeBatchHandler(
            INTENT_ID,
            [
                {
                    ...boarding,
                    forfeitTapLeafScript: other,
                    proofTapLeafScript: board,
                } as ArkadeBatchInput,
            ],
            signer as unknown as Identity,
            proofDeclaring(),
            { onchain_output_indexes: [] } as unknown as Proof.RegisterMessage,
            makeSession(),
            arkProvider,
            undefined,
            networks.regtest,
        );

        await expect(handler.onBatchStarted(makeEvents().batchStarted)).rejects.toThrow(
            /left to the operator must spend the leaf its proof spends/,
        );
        expect(arkProvider.confirmRegistration).not.toHaveBeenCalled();
    });
});
