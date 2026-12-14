import { schnorr } from "@noble/curves/secp256k1.js";
import { base64, hex } from "@scure/base";
import { describe, expect, it, vi } from "vitest";
import { verifyVtxoChain } from "../src";
import { ChainTxType, type ChainTx } from "../src/providers/indexer";
import { DefaultVtxo } from "../src/script/default";
import { CSVMultisigTapscript } from "../src/script/tapscript";
import { P2A } from "../src/utils/anchor";
import { buildOffchainTx } from "../src/utils/arkTransaction";
import { Transaction } from "../src/utils/transaction";

describe("verifyVtxoChain", () => {
    const userPriv = new Uint8Array(32).fill(1);
    const serverPriv = new Uint8Array(32).fill(2);
    const treePriv = new Uint8Array(32).fill(3);
    const userPubKey = schnorr.getPublicKey(userPriv);
    const serverPubKey = schnorr.getPublicKey(serverPriv);
    const treePubKey = schnorr.getPublicKey(treePriv);
    const defaultScript = new DefaultVtxo.Script({
        pubKey: userPubKey,
        serverPubKey,
        csvTimelock: { value: 144n, type: "blocks" },
    });
    const unroll = CSVMultisigTapscript.encode({
        pubkeys: [serverPubKey],
        timelock: { type: "blocks", value: 144n },
    });
    const treePrevScript = new Uint8Array([0x51, 0x20, ...treePubKey]);
    const commitment = new Transaction({ version: 2 });
    commitment.addInput({ txid: "11".repeat(32), index: 0 });
    commitment.addOutput({ script: treePrevScript, amount: 20_000n });

    const makeTree = (secondOutScript = defaultScript.pkScript, extra = 0n, anchor = true) => {
        const tx = new Transaction({ version: 3 });
        tx.addInput({ txid: commitment.id, index: 0 });
        tx.addOutput({ script: defaultScript.pkScript, amount: 10_000n });
        tx.addOutput({ script: secondOutScript, amount: 10_000n + extra });
        if (anchor) tx.addOutput(P2A);
        const sigHash = tx.preimageWitnessV1(0, [treePrevScript], 0, [20_000n]);
        tx.updateInput(0, { tapKeySig: schnorr.sign(sigHash, treePriv) });
        return tx;
    };

    const makeOffchain = (inputs: { txid: string; vout: number }[]) => {
        const { arkTx, checkpoints } = buildOffchainTx(
            inputs.map(({ txid, vout }) => ({
                txid,
                vout,
                value: 10_000,
                tapLeafScript: defaultScript.forfeit(),
                tapTree: defaultScript.encode(),
            })),
            [{ amount: 20_000n, script: defaultScript.pkScript }],
            unroll,
        );
        for (const tx of [...checkpoints, arkTx]) {
            tx.sign(userPriv);
            tx.sign(serverPriv);
        }
        return { arkTx, checkpoints };
    };

    const onchain = {
        getRawTransaction: async () => commitment.toBytes(),
        getTxStatus: async () => ({ confirmed: true as const, blockHeight: 1, blockTime: 1 }),
    };
    const script = hex.encode(defaultScript.pkScript);
    const root: ChainTx = {
        type: ChainTxType.COMMITMENT,
        txid: commitment.id,
        expiresAt: "",
        spends: [],
    };
    function branch(tree = makeTree()) {
        const chain = [
            { type: ChainTxType.TREE, txid: tree.id, expiresAt: "", spends: [commitment.id] },
            root,
        ];
        const vtxo = { txid: tree.id, vout: 0, value: 10_000, script };
        const resolver = {
            getVtxoChain: async () => chain,
            getVirtualTxs: async () => [base64.encode(tree.toPSBT())],
        };
        return { vtxo, resolver, onchain, operatorPubkey: null };
    }

    function offchain(conflicting = false) {
        const tree = makeTree();
        const other = conflicting ? makeTree(treePrevScript) : tree;
        const inputs = [
            { txid: tree.id, vout: 0 },
            { txid: other.id, vout: conflicting ? 0 : 1 },
        ];
        const { arkTx, checkpoints } = makeOffchain(inputs);
        // arkd walks each input outpoint, so branches can repeat a shared TREE and commitment.
        const chain = [
            {
                type: ChainTxType.ARK,
                txid: arkTx.id,
                expiresAt: "",
                spends: checkpoints.map((c) => c.id),
            },
            ...checkpoints.map((c, i) => ({
                type: ChainTxType.CHECKPOINT,
                txid: c.id,
                expiresAt: "",
                spends: [`${inputs[i].txid}:${inputs[i].vout}`],
            })),
            ...[tree, other].flatMap((t) => [
                { type: ChainTxType.TREE, txid: t.id, expiresAt: "", spends: [root.txid] },
                root,
            ]),
        ];
        const txs = [tree, ...checkpoints, arkTx, ...(conflicting ? [other] : [])];
        const resolver = {
            getVtxoChain: async () => chain,
            getVirtualTxs: async () => txs.map((tx) => base64.encode(tx.toPSBT())),
        };
        const vtxo = { txid: arkTx.id, vout: 0, value: 20_000, script };
        return { vtxo, resolver, onchain, operatorPubkey: serverPubKey, checkpoints, arkTx };
    }

    it("accepts a signed TREE without PSBT prevout or internal key metadata", async () => {
        await verifyVtxoChain(branch());
    });

    it("accepts distinct outputs of one TREE spent through two checkpoints", async () => {
        await verifyVtxoChain(offchain());
    });

    it("rejects two signed trees spending the same batch output", async () => {
        await expect(verifyVtxoChain(offchain(true))).rejects.toThrow(/double spend|spent twice/i);
    });

    it("checks the signature on the second ARK input even when the txid is unchanged", async () => {
        const proof = offchain();
        proof.arkTx.updateInput(1, { tapScriptSig: undefined }, true);
        proof.arkTx.signIdx(userPriv, 1);
        expect(proof.arkTx.id).toBe(proof.vtxo.txid);
        await expect(verifyVtxoChain(proof)).rejects.toThrow(/missing signatures/i);
    });

    it("rejects a substituted checkpoint control block without a witnessUtxo", async () => {
        const proof = offchain();
        const cp = proof.checkpoints[0];
        const leaf = cp.getInput(0).tapLeafScript![0];
        leaf[0].version ^= 1;
        cp.updateInput(0, { witnessUtxo: undefined, tapLeafScript: undefined }, true);
        cp.updateInput(0, { tapLeafScript: [leaf] }, true);
        await expect(verifyVtxoChain(proof)).rejects.toThrow(/parity/i);
    });
    it("rejects a bad signature with the correct TREE txid", async () => {
        const tree = makeTree();
        tree.updateInput(0, { tapKeySig: new Uint8Array(64) }, true);
        await expect(verifyVtxoChain(branch(tree))).rejects.toThrow(/signature/i);
    });
    it.each([1n, -1n])("rejects a signed sibling output off by %s sat", async (extra) => {
        const tree = makeTree(defaultScript.pkScript, extra);
        await expect(verifyVtxoChain(branch(tree))).rejects.toThrow(/balance/i);
    });
    it("rejects a signed TREE without an anchor", async () => {
        const tree = makeTree(defaultScript.pkScript, 0n, false);
        await expect(verifyVtxoChain(branch(tree))).rejects.toThrow(/P2A output not found/);
    });
    it("rejects an invalid outpoint before querying the indexer", async () => {
        const proof = branch();
        const getChain = vi.spyOn(proof.resolver, "getVtxoChain");
        proof.vtxo.txid = "../other";
        await expect(verifyVtxoChain(proof)).rejects.toThrow(/outpoint/i);
        expect(getChain).not.toHaveBeenCalled();
    });
    it("rejects a fabricated PSBT prevout", async () => {
        const tree = makeTree();
        tree.updateInput(0, { witnessUtxo: { amount: 20_001n, script: treePrevScript } }, true);
        await expect(verifyVtxoChain(branch(tree))).rejects.toThrow(/witnessUtxo|prevout/i);
    });
    it.each([
        { value: 9_999 },
        { script: hex.encode(treePrevScript) },
        { vout: 3 },
        { txid: "00".repeat(32) },
    ])("binds the received output to %o", async (mismatch) => {
        const proof = branch();
        await expect(
            verifyVtxoChain({ ...proof, vtxo: { ...proof.vtxo, ...mismatch } }),
        ).rejects.toThrow();
    });
    it("rejects an unconfirmed commitment", async () => {
        await expect(
            verifyVtxoChain({
                ...branch(),
                onchain: { ...onchain, getTxStatus: async () => ({ confirmed: false }) },
            }),
        ).rejects.toThrow(/confirm/i);
    });
    it("rejects a different raw commitment transaction", async () => {
        await expect(
            verifyVtxoChain({
                ...branch(),
                onchain: { ...onchain, getRawTransaction: async () => makeTree().toBytes() },
            }),
        ).rejects.toThrow(/commitment/i);
    });
    it("rejects unrelated chain entries", async () => {
        const proof = branch();
        (await proof.resolver.getVtxoChain()).push({ ...root, txid: "22".repeat(32) });
        await expect(verifyVtxoChain(proof)).rejects.toThrow(/unrelated|unreachable/i);
    });
    it("rejects an incomplete set of PSBTs", async () => {
        const proof = branch();
        proof.resolver.getVirtualTxs = async () => [];
        await expect(verifyVtxoChain(proof)).rejects.toThrow(/missing/i);
    });

    it("rejects an offchain chain signed only by attacker keys", async () => {
        const expectedOperator = schnorr.getPublicKey(new Uint8Array(32).fill(4));
        const proof = offchain();
        await verifyVtxoChain({ ...proof, operatorPubkey: null });
        await expect(
            verifyVtxoChain({ ...proof, operatorPubkey: expectedOperator }),
        ).rejects.toThrow(/operator/i);
    });
    it("rejects a TREE target in strict mode before fetching PSBTs", async () => {
        const proof = branch();
        const getVirtualTxs = vi.spyOn(proof.resolver, "getVirtualTxs");
        await expect(verifyVtxoChain({ ...proof, operatorPubkey: serverPubKey })).rejects.toThrow(
            /TREE/i,
        );
        expect(getVirtualTxs).not.toHaveBeenCalled();
    });
    it("accepts a compressed operator signer key", async () => {
        const compressed = new Uint8Array([0x02, ...serverPubKey]);
        await verifyVtxoChain({ ...offchain(), operatorPubkey: compressed });
    });
    it("does not silently opt out when the operator key is missing", async () => {
        const { vtxo, resolver } = branch();
        // @ts-expect-error JavaScript callers can omit this required field.
        await expect(verifyVtxoChain({ vtxo, resolver, onchain })).rejects.toThrow(
            /operatorPubkey/,
        );
    });
    it("rejects a malformed operator key before querying the indexer", async () => {
        const proof = branch();
        const getChain = vi.spyOn(proof.resolver, "getVtxoChain");
        const malformed = new Uint8Array([0x04, ...serverPubKey]);
        await expect(verifyVtxoChain({ ...proof, operatorPubkey: malformed })).rejects.toThrow(
            /operatorPubkey/,
        );
        expect(getChain).not.toHaveBeenCalled();
    });
    it("accepts a chain at the 1024-entry limit with repeated shared ancestors", async () => {
        const proof = offchain();
        const chain = await proof.resolver.getVtxoChain();
        while (chain.length < 1024) chain.push(root);
        await verifyVtxoChain(proof);
    });
    it("rejects a chain over the 1024-entry limit before fetching PSBTs", async () => {
        const proof = offchain();
        const chain = await proof.resolver.getVtxoChain();
        while (chain.length < 1025) chain.push(root);
        const getVirtualTxs = vi.spyOn(proof.resolver, "getVirtualTxs");
        await expect(verifyVtxoChain(proof)).rejects.toThrow(/1024/);
        expect(getVirtualTxs).not.toHaveBeenCalled();
    });
    it("rejects an oversized PSBT response before parsing", async () => {
        const proof = branch();
        proof.resolver.getVirtualTxs = async () => ["not-base64!!!", "also-not-base64!!!"];
        await expect(verifyVtxoChain(proof)).rejects.toThrow(/at most 1/i);
    });
});
