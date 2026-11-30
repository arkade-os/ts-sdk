import { hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import { concatBytes } from "@scure/btc-signer/utils.js";
import { describe, expect, it } from "vitest";
import { Transaction as BtcSignerTransaction } from "@scure/btc-signer";
import { Transaction, VtxoScript, VtxoTaprootTree, setArkPsbtField } from "../src";
import { TapTreeCoder, toBIP371TapTree } from "../src/script/base";

/**
 * Some wallets write the spent tapleaf into `PSBT_IN_WITNESS_SCRIPT` of a P2TR
 * input. arkd accepts the transaction and indexers serve it, and scure >= 2.4
 * refuses it on decode ("witnessScript without P2WSH"). scure refuses to
 * encode it too, so the field is spliced into a valid PSBT.
 */

const script = new VtxoScript([0x51, 0x52, 0x53].map((op) => new Uint8Array([op])));
const amount = 1000n;

/** Insert `PSBT_IN_WITNESS_SCRIPT` right after the input's `PSBT_IN_WITNESS_UTXO`. */
function withWitnessScript(psbt: Uint8Array, prevScript: Uint8Array, witnessScript: Uint8Array) {
    const utxo = new Uint8Array(8 + 1 + prevScript.length);
    new DataView(utxo.buffer).setBigUint64(0, amount, true);
    utxo[8] = prevScript.length;
    utxo.set(prevScript, 9);
    const field = concatBytes(new Uint8Array([0x01, 0x01, utxo.length]), utxo);
    const at = indexOf(psbt, field);
    expect(at).toBeGreaterThan(0);
    const end = at + field.length;
    const added = concatBytes(new Uint8Array([0x01, 0x05, witnessScript.length]), witnessScript);
    return concatBytes(psbt.slice(0, end), added, psbt.slice(end));
}

function indexOf(haystack: Uint8Array, needle: Uint8Array): number {
    outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
        for (let j = 0; j < needle.length; j++) {
            if (haystack[i + j] !== needle[j]) continue outer;
        }
        return i;
    }
    return -1;
}

/** A P2TR spend carrying the fields the repair must leave alone. */
function taprootSpend(outputs: { script: Uint8Array; amount: bigint; tapTree?: any }[] = []) {
    const tx = new Transaction();
    tx.addInput({
        txid: new Uint8Array(32).fill(1),
        index: 0,
        witnessUtxo: { script: script.pkScript, amount },
        tapLeafScript: [script.leaves[0]],
    });
    tx.addOutput({ script: script.pkScript, amount: 900n });
    for (const output of outputs) tx.addOutput(output);
    setArkPsbtField(tx, 0, VtxoTaprootTree, script.encode());
    // A signature locks the outputs, so it goes last.
    tx.updateInput(0, {
        tapScriptSig: [
            [
                {
                    pubKey: schnorr.getPublicKey(new Uint8Array(32).fill(2)),
                    leafHash: new Uint8Array(32).fill(3),
                },
                new Uint8Array(64).fill(4),
            ],
        ],
    });
    return tx;
}

describe("Transaction.fromPSBT with a witness script on a taproot input", () => {
    it("drops the field and keeps the txid and the other fields", () => {
        const original = taprootSpend();
        const psbt = withWitnessScript(original.toPSBT(), script.pkScript, script.leaves[0][1]);

        expect(() => BtcSignerTransaction.fromPSBT(psbt)).toThrow(/witnessScript without P2WSH/);

        const tx = Transaction.fromPSBT(psbt);
        const input = tx.getInput(0);
        expect(tx.id).toBe(original.id);
        expect(input.witnessScript).toBeUndefined();
        expect(input.tapLeafScript).toEqual(original.getInput(0).tapLeafScript);
        expect(input.tapScriptSig).toEqual(original.getInput(0).tapScriptSig);
        expect(input.unknown).toEqual(original.getInput(0).unknown);
    });

    it("re-encodes without the field, so a strict reader accepts it", () => {
        const original = taprootSpend();
        const psbt = withWitnessScript(original.toPSBT(), script.pkScript, script.leaves[0][1]);

        const reencoded = Transaction.fromPSBT(psbt).toPSBT();

        expect(hex.encode(reencoded)).toBe(hex.encode(original.toPSBT()));
        expect(BtcSignerTransaction.fromPSBT(reencoded).id).toBe(original.id);
    });

    it("keeps rejecting a wrong witness script on a P2WSH input", () => {
        const p2wsh = new Uint8Array([0x00, 0x20, ...new Uint8Array(32).fill(7)]);
        const tx = new Transaction();
        tx.addInput({
            txid: new Uint8Array(32).fill(1),
            index: 0,
            witnessUtxo: { script: p2wsh, amount },
        });
        tx.addOutput({ script: p2wsh, amount: 900n });
        const psbt = withWitnessScript(tx.toPSBT(), p2wsh, new Uint8Array([0x51]));

        expect(() => Transaction.fromPSBT(psbt)).toThrow(/wsh wrong witnessScript hash/);
    });

    it("repairs a PSBT that also has a legacy output tap tree", () => {
        const original = taprootSpend([
            {
                script: script.pkScript,
                amount: 50n,
                tapTree: toBIP371TapTree(script.encode()),
            },
        ]);
        const valid = original.toPSBT();
        // Three leaves at depth 1 is the legacy form scure rejects.
        const legacy = script.encode();
        const bip371 = TapTreeCoder.encode(toBIP371TapTree(legacy));
        const treeAt = indexOf(valid, bip371);
        expect(treeAt).toBeGreaterThan(0);
        const legacyPsbt = new Uint8Array(valid);
        legacyPsbt.set(legacy, treeAt);
        const psbt = withWitnessScript(legacyPsbt, script.pkScript, script.leaves[0][1]);

        const tx = Transaction.fromPSBT(psbt);

        expect(tx.id).toBe(original.id);
        expect(tx.getInput(0).witnessScript).toBeUndefined();
        expect(tx.getOutput(1).tapTree).toEqual(toBIP371TapTree(script.encode()));
    });

    it("decodes valid PSBTs unchanged", () => {
        const original = taprootSpend();
        const psbt = original.toPSBT();

        const tx = Transaction.fromPSBT(psbt);

        expect(hex.encode(tx.toPSBT())).toBe(hex.encode(psbt));
    });
});
