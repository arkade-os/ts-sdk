import { base64 } from "@scure/base";
import { Transaction as BtcSignerTransaction } from "@scure/btc-signer";
import { concatBytes } from "@scure/btc-signer/utils.js";
import { describe, expect, it } from "vitest";
import { Transaction, VtxoScript } from "../src";
import { TapTreeCoder, toBIP371TapTree } from "../src/script/base";

// scure >= 2.4 refuses to encode a witness script on a P2TR input, so tests splice one in.

// Checkpoint f80e29…, as the mainnet indexer serves it.
const CHECKPOINT_PSBT =
    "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";

const CHECKPOINT_TXID = "f80e290f11eba117f462d080d5f8a9072d9437a23dc24ac8dec8f47dcbac561c";

const AMOUNT = 1000n;

function indexOf(haystack: Uint8Array, needle: Uint8Array): number {
    outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
        for (let j = 0; j < needle.length; j++) {
            if (haystack[i + j] !== needle[j]) continue outer;
        }
        return i;
    }
    return -1;
}

function withWitnessScript(psbt: Uint8Array, prevScript: Uint8Array, witnessScript: Uint8Array) {
    const utxo = new Uint8Array(8 + 1 + prevScript.length);
    new DataView(utxo.buffer).setBigUint64(0, AMOUNT, true);
    utxo[8] = prevScript.length;
    utxo.set(prevScript, 9);
    const field = concatBytes(new Uint8Array([0x01, 0x01, utxo.length]), utxo);
    const at = indexOf(psbt, field);
    expect(at).toBeGreaterThan(0);
    const end = at + field.length;
    const added = concatBytes(new Uint8Array([0x01, 0x05, witnessScript.length]), witnessScript);
    return concatBytes(psbt.slice(0, end), added, psbt.slice(end));
}

function spendOf(prevScript: Uint8Array): Transaction {
    const tx = new Transaction();
    tx.addInput({
        txid: new Uint8Array(32).fill(1),
        index: 0,
        witnessUtxo: { script: prevScript, amount: AMOUNT },
    });
    return tx;
}

describe("Transaction.fromPSBT with a witness script on a taproot input", () => {
    it("decodes a stored checkpoint, keeping its other input fields", () => {
        const psbt = base64.decode(CHECKPOINT_PSBT);

        expect(() => BtcSignerTransaction.fromPSBT(psbt)).toThrow(/witnessScript without P2WSH/);

        const tx = Transaction.fromPSBT(psbt);
        const input = tx.getInput(0);
        expect(tx.id).toBe(CHECKPOINT_TXID);
        expect(input.witnessScript).toBeUndefined();
        expect(input.tapLeafScript).toHaveLength(1);
        expect(input.tapScriptSig).toHaveLength(3);
        expect(input.unknown).toHaveLength(1);
        expect(BtcSignerTransaction.fromPSBT(tx.toPSBT()).id).toBe(CHECKPOINT_TXID);
    });

    it("keeps rejecting a wrong witness script on a P2WSH input", () => {
        const p2wsh = new Uint8Array([0x00, 0x20, ...new Uint8Array(32).fill(7)]);
        const tx = spendOf(p2wsh);
        tx.addOutput({ script: p2wsh, amount: 900n });
        const psbt = withWitnessScript(tx.toPSBT(), p2wsh, new Uint8Array([0x51]));

        expect(() => Transaction.fromPSBT(psbt)).toThrow(/wsh wrong witnessScript hash/);
    });

    it("repairs a PSBT that also carries a legacy output tap tree", () => {
        const script = new VtxoScript([0x51, 0x52, 0x53].map((op) => new Uint8Array([op])));
        const tx = spendOf(script.pkScript);
        tx.addOutput({
            script: script.pkScript,
            amount: 900n,
            tapTree: toBIP371TapTree(script.encode()),
        });
        const legacy = script.encode();
        const valid = TapTreeCoder.encode(toBIP371TapTree(legacy));
        expect(legacy.length).toBe(valid.length);
        const withLegacyTree = tx.toPSBT();
        const at = indexOf(withLegacyTree, valid);
        expect(at).toBeGreaterThan(0);
        withLegacyTree.set(legacy, at);
        expect(() => BtcSignerTransaction.fromPSBT(withLegacyTree)).toThrow(/tapTree/);

        const psbt = withWitnessScript(withLegacyTree, script.pkScript, script.leaves[0][1]);
        const repaired = Transaction.fromPSBT(psbt);

        expect(repaired.id).toBe(tx.id);
        expect(repaired.getInput(0).witnessScript).toBeUndefined();
        expect(repaired.getOutput(0).tapTree).toEqual(toBIP371TapTree(legacy));
    });
});
