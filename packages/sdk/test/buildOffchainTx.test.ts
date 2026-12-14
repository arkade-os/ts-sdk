import { schnorr } from "@noble/curves/secp256k1.js";
import { p2tr } from "@scure/btc-signer";
import { hex } from "@scure/base";
import { describe, expect, it } from "vitest";
import { getNetwork } from "../src/networks";
import { VtxoScript } from "../src/script/base";
import { CLTVMultisigTapscript, CSVMultisigTapscript } from "../src/script/tapscript";
import { buildOffchainTx, type ArkTxInput } from "../src/utils/arkTransaction";
import { ConditionWitness, getArkPsbtFields, PrevArkTxField } from "../src/utils/unknownFields";

const key = schnorr.getPublicKey(new Uint8Array(32).fill(3));
const pay = p2tr(key, undefined, getNetwork("regtest"));
const serverUnrollScript = CSVMultisigTapscript.decode(
    hex.decode("039d0440b2752079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798ac"),
);

const input = (extra: Partial<ArkTxInput> = {}, absoluteTimelock = 800_000n): ArkTxInput => {
    const script = new VtxoScript([
        CLTVMultisigTapscript.encode({ absoluteTimelock, pubkeys: [key] }).script,
    ]);
    return {
        txid: "11".repeat(32),
        vout: 0,
        value: 1_000,
        tapLeafScript: script.leaves[0],
        tapTree: script.encode(),
        ...extra,
    };
};
const outputs = [{ script: pay.script, amount: 1_000n }];

describe("buildOffchainTx", () => {
    it("sets PrevArkTx on the ark tx and ConditionWitness on it and its checkpoint", () => {
        const prevArkTx = new Uint8Array([1, 2, 3]);
        const preimage = new Uint8Array([4, 5, 6]);
        const { arkTx, checkpoints } = buildOffchainTx(
            [input({ prevArkTx, conditionWitness: [preimage] })],
            outputs,
            serverUnrollScript,
        );
        expect(getArkPsbtFields(arkTx, 0, PrevArkTxField)).toEqual([prevArkTx]);
        expect(getArkPsbtFields(arkTx, 0, ConditionWitness)).toEqual([[preimage]]);
        expect(getArkPsbtFields(checkpoints[0], 0, ConditionWitness)).toEqual([[preimage]]);
    });

    it("takes the ark tx's nLockTime and nSequences from locks", () => {
        const { arkTx, checkpoints } = buildOffchainTx([input()], outputs, serverUnrollScript, {
            lockTime: 900_000,
            sequences: [0xfffffffd],
        });
        expect(arkTx.lockTime).toBe(900_000);
        expect(arkTx.getInput(0).sequence).toBe(0xfffffffd);
        expect(checkpoints[0].lockTime).toBe(800_000);
    });
});
