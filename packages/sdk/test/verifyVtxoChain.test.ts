import { schnorr } from "@noble/curves/secp256k1.js";
import { base64, hex } from "@scure/base";
import * as musig from "@scure/btc-signer/musig2.js";
import { tapLeafHash } from "@scure/btc-signer/payment.js";
import { describe, expect, it, vi } from "vitest";
import { verifyVtxoChain } from "../src";
import { SCRIPT_QUERY_CHUNK_SIZE } from "../src/contracts/constants";
import { aggregateKeys } from "../src/musig2";
import { ChainTxType, type ChainTx } from "../src/providers/indexer";
import { DefaultVtxo } from "../src/script/default";
import { CSVMultisigTapscript } from "../src/script/tapscript";
import { P2A } from "../src/utils/anchor";
import { buildOffchainTx } from "../src/utils/arkTransaction";
import { Transaction } from "../src/utils/transaction";
import {
    CosignerPublicKey,
    OperatorKeyTweak,
    setArkPsbtField,
    VtxoTreeExpiry,
} from "../src/utils/unknownFields";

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
    const forfeitPubkey = schnorr.getPublicKey(new Uint8Array(32).fill(5));
    const expiry = { type: "blocks" as const, value: 144n };
    const sweep = CSVMultisigTapscript.encode({ pubkeys: [forfeitPubkey], timelock: expiry });
    const taprootTweak = tapLeafHash(sweep.script);
    const cosigners = [musig.IndividualPubkey(treePriv)];
    const { preTweakedKey, finalKey } = aggregateKeys(cosigners, true, { taprootTweak });
    const tweak = schnorr.utils.taggedHash("TapTweak", preTweakedKey.slice(1), taprootTweak);
    const treePrevScript = new Uint8Array([0x51, 0x20, ...finalKey.slice(1)]);
    const commitment = new Transaction({ version: 2 });
    commitment.addInput({ txid: "11".repeat(32), index: 0 });
    commitment.addOutput({ script: treePrevScript, amount: 20_000n });

    const makeTree = (
        secondOutScript = defaultScript.pkScript,
        extra = 0n,
        anchor = true,
        batch = commitment,
    ) => {
        const tx = new Transaction({ version: 3 });
        tx.addInput({ txid: batch.id, index: 0 });
        setArkPsbtField(tx, 0, CosignerPublicKey, { index: 0, key: cosigners[0] });
        setArkPsbtField(tx, 0, VtxoTreeExpiry, expiry);
        tx.addOutput({ script: defaultScript.pkScript, amount: 10_000n });
        tx.addOutput({ script: secondOutScript, amount: 10_000n + extra });
        if (anchor) tx.addOutput(P2A);
        const sigHash = tx.preimageWitnessV1(0, [batch.getOutput(0).script!], 0, [20_000n]);
        const nonce = musig.nonceGen(cosigners[0], treePriv);
        const session = new musig.Session(
            musig.nonceAggregate([nonce.public]),
            cosigners,
            sigHash,
            [tweak],
            [true],
        );
        const tapKeySig =
            batch === commitment
                ? session.partialSigAgg([session.sign(nonce.secret, treePriv)])
                : schnorr.sign(sigHash, treePriv);
        tx.updateInput(0, { tapKeySig });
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
    function branch(tree = makeTree(), batch = commitment) {
        const chain = [
            { type: ChainTxType.TREE, txid: tree.id, expiresAt: "", spends: [batch.id] },
            { ...root, txid: batch.id },
        ];
        const vtxo = { txid: tree.id, vout: 0, value: 10_000, script };
        const resolver = {
            getVtxoChain: async () => chain,
            getVirtualTxs: async () => [base64.encode(tree.toPSBT())],
        };
        return {
            vtxo,
            resolver,
            onchain: { ...onchain, getRawTransaction: async () => batch.toBytes() },
            forfeitPubkey,
            operatorPubkey: null,
            trustedCommitmentTxid: batch.id,
        };
    }

    function offchain(conflicting = false, tree = makeTree()) {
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
        return {
            vtxo,
            resolver,
            onchain,
            forfeitPubkey,
            operatorPubkey: serverPubKey,
            checkpoints,
            arkTx,
        };
    }

    it("accepts a signed TREE without PSBT prevout or internal key metadata", async () => {
        await verifyVtxoChain(branch());
    });

    it("accepts distinct outputs of one TREE spent through two checkpoints", async () => {
        await verifyVtxoChain(offchain());
    });

    it("rejects an attacker-signed TREE spending an ordinary confirmed P2TR output", async () => {
        const fake = new Transaction({ version: 2 });
        fake.addInput({ txid: "22".repeat(32), index: 0 });
        fake.addOutput({ script: new Uint8Array([0x51, 0x20, ...treePubKey]), amount: 20_000n });
        const tree = makeTree(defaultScript.pkScript, 0n, true, fake);
        await expect(verifyVtxoChain(branch(tree, fake))).rejects.toThrow(/invalid batch output/i);
    });
    it("requires a locally trusted commitment even when the sweep key matches", async () => {
        const proof = branch();
        await expect(
            verifyVtxoChain({ ...proof, trustedCommitmentTxid: undefined }),
        ).rejects.toThrow(/trusted commitment/i);
        await expect(
            verifyVtxoChain({ ...proof, trustedCommitmentTxid: "33".repeat(32) }),
        ).rejects.toThrow(/trusted commitment/i);
    });
    it("also checks the sweep key on an ARK receipt's TREE ancestor", async () => {
        await expect(
            verifyVtxoChain({ ...offchain(), forfeitPubkey: serverPubKey }),
        ).rejects.toThrow(/invalid batch output/i);
    });
    it("rejects missing TREE expiry instead of trusting the aggregate signature alone", async () => {
        const tree = makeTree();
        tree.updateInput(0, { unknown: undefined }, true);
        await expect(verifyVtxoChain(branch(tree))).rejects.toThrow(/TREE expiry/i);
    });

    it("distinguishes unsupported operator tweaks from a missing signer", async () => {
        const proof = offchain();
        proof.arkTx.updateInput(
            0,
            { unknown: [OperatorKeyTweak.encode([new Uint8Array(32).fill(1)])] },
            true,
        );
        await expect(verifyVtxoChain({ ...proof, operatorPubkey: forfeitPubkey })).rejects.toThrow(
            /unsupported operator key tweak/i,
        );
    });

    const subdust = new Uint8Array([0x6a, 0x20, ...defaultScript.pkScript.slice(2)]);
    it("identifies a sub-dust receipt even when the indexer reports P2TR", async () => {
        const proof = branch(makeTree(subdust));
        proof.vtxo.vout = 1;
        await expect(verifyVtxoChain(proof)).rejects.toThrow(/unsupported sub-dust/i);
    });
    it("identifies an input spending a sub-dust output", async () => {
        await expect(verifyVtxoChain(offchain(false, makeTree(subdust)))).rejects.toThrow(
            /unsupported sub-dust/i,
        );
    });

    it("verifies a long chain with bounded, order-independent PSBT requests", async () => {
        const childScript = new Uint8Array([0x51, 0x20, ...treePubKey]);
        const first = makeTree(childScript);
        const proof = branch(first);
        const chain = await proof.resolver.getVtxoChain();
        const psbts = new Map([[first.id, base64.encode(first.toPSBT())]]);
        for (let i = 0; i < 128; i++) {
            const child = new Transaction({ version: 3 });
            const parent = proof.vtxo.txid;
            child.addInput({ txid: parent, index: i === 0 ? 1 : 0 });
            child.addOutput({
                script: i === 127 ? defaultScript.pkScript : childScript,
                amount: 10_000n,
            });
            child.addOutput(P2A);
            const message = child.preimageWitnessV1(0, [childScript], 0, [10_000n]);
            child.updateInput(0, { tapKeySig: schnorr.sign(message, treePriv) });
            psbts.set(child.id, base64.encode(child.toPSBT()));
            chain.push({ ...root, type: ChainTxType.TREE, txid: child.id, spends: [parent] });
            proof.vtxo.txid = child.id;
        }
        const getVirtualTxs = vi.fn(async (ids: string[]) => {
            expect(ids.length).toBeLessThanOrEqual(SCRIPT_QUERY_CHUNK_SIZE);
            return ids.map((id) => psbts.get(id)!).reverse();
        });
        await verifyVtxoChain({ ...proof, resolver: { ...proof.resolver, getVirtualTxs } });
        expect(getVirtualTxs).toHaveBeenCalledTimes(
            Math.ceil(psbts.size / SCRIPT_QUERY_CHUNK_SIZE),
        );
    }, 15_000);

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
        await expect(
            verifyVtxoChain({
                ...proof,
                operatorPubkey: null,
                trustedCommitmentTxid: commitment.id,
            }),
        ).rejects.toThrow(/ARK verification requires/);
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
        await expect(verifyVtxoChain({ vtxo, resolver, onchain, forfeitPubkey })).rejects.toThrow(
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
