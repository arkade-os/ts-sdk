import {
    ConditionWitness,
    EmulatorPacket,
    Extension,
    setArkPsbtField,
    Transaction,
} from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { base64, hex } from "@scure/base";
import { RawWitness } from "@scure/btc-signer/script.js";
import { expect, it } from "vitest";
import {
    buildDemoReturn,
    completeDemoReturn,
    demoReturnPolicy,
    reviewDemoReturn,
} from "../demo/covenant.js";
import { arkadeSighash, reviewContractReturn } from "../src/transaction.js";

const secret = new Uint8Array(32).fill(1);
const info = {
    key: hex.encode(schnorr.getPublicKey(secret)),
    operatorPubkey: hex.encode(schnorr.getPublicKey(new Uint8Array(32).fill(2))),
    payoutProgram: "88".repeat(32),
};
const decode = (psbt: string) => Transaction.fromPSBT(base64.decode(psbt));

it("matches the two-input ArkadeTapSighash vector", () => {
    const tx = new Transaction({ version: 3 });
    tx.addInput({
        txid: "55".repeat(32),
        index: 1,
        witnessUtxo: { amount: 10_000n, script: hex.decode("5120" + "33".repeat(32)) },
    });
    tx.addInput({
        txid: "66".repeat(32),
        index: 0,
        sequence: 0xfffffffe,
        witnessUtxo: { amount: 330n, script: hex.decode("5120" + "77".repeat(32)) },
    });
    tx.addOutput({ amount: 10_330n, script: hex.decode("5120" + info.payoutProgram) });
    const leaf = hex.decode("20" + "44".repeat(32) + "ac");
    expect(hex.encode(arkadeSighash(tx, 0, leaf))).toBe(
        "dc09bc14c997992e9cb51c03379fdebf6f2ca03e7c5273d935e597e63d2e1d4b",
    );
});

it("checks a checkpoint-linked return and places the verified signature in the emulator witness", () => {
    const params = buildDemoReturn(info);
    const review = reviewDemoReturn(info, params);
    expect(review.amount).toBe(10_000);
    // Independent Heroes signer over this transaction with the emulator witness blanked.
    expect(review.digest).toBe("2ff3389c752e58ae81eaf0b143195b5c91c87fec9762965d99b59e821027c670");
    const signature = schnorr.sign(hex.decode(review.digest), secret);
    const result = { signatures: [{ index: 0, signature: hex.encode(signature) }] };
    const assembled = completeDemoReturn(info, params, result);
    const tx = decode(assembled.tx);
    const checkpoint = decode(assembled.checkpoints[0]);
    expect(tx.id).toBe(assembled.txid);
    expect(tx.id).not.toBe(decode(params.tx).id);
    expect(hex.encode(tx.getInput(0).txid!)).toBe(checkpoint.id);
    expect(tx.getInput(0).witnessUtxo?.script).toEqual(checkpoint.getOutput(0).script);
    expect(tx.getOutput(0).amount).toBe(10_000n);
    expect(hex.encode(tx.getOutput(0).script!)).toBe("5120" + info.payoutProgram);
    const packet = Extension.fromBytes(tx.getOutput(1).script!).getPackets()[0];
    const entry = EmulatorPacket.fromBytes(packet.serialize()).entries[0];
    expect(RawWitness.decode(entry.witness!)).toEqual([signature]);
    result.signatures[0].signature = "00".repeat(64);
    expect(() => completeDemoReturn(info, params, result)).toThrow(/signature/);
});

it("refuses a different prevout, operator, payout, wallet-owned script or asset-bearing source", () => {
    const params = buildDemoReturn(info);
    const policy = demoReturnPolicy(info);
    expect(() => reviewDemoReturn({ ...info, operatorPubkey: info.key }, params)).toThrow();
    expect(() => reviewDemoReturn({ ...info, payoutProgram: info.key }, params)).toThrow();
    expect(() => reviewContractReturn(params, { ...policy, isWalletScript: () => true })).toThrow(
        /non-wallet/,
    );
    expect(() => reviewContractReturn(params, { ...policy, isWalletScript: () => false })).toThrow(
        /Payout/,
    );
    policy.sourceTx.updateInput(0, { index: 2 });
    expect(() => reviewContractReturn(params, policy)).toThrow(/registered/);
    policy.sourceTx.addOutput({ amount: 0n, script: hex.decode("6a0341524b") });
    expect(() => reviewContractReturn(params, policy)).toThrow(/assets/);
});

it("rejects unrecognized instructions, metadata, PSBT fields, packets and checkpoints", () => {
    const params = buildDemoReturn(info);
    const changed = (edit: (tx: Transaction) => void) => {
        const tx = decode(params.tx);
        edit(tx);
        return base64.encode(tx.toPSBT());
    };
    const input = params.inputs[0];
    for (const patch of [
        { digest: "00".repeat(32) },
        { inputs: [{ ...input, contract: { ...input.contract, codeHash: "untrusted" } }] },
        { inputs: [{ ...input, function: "unilateral" }] },
        { inputs: [{ ...input, sign: false }] },
        { inputs: [input, input] },
        { inputs: [input, ,] },
        { checkpoints: [] },
        { checkpoints: [params.tx] },
        { tx: changed((tx) => tx.updateInput(0, { sighashType: 1 })) },
        { tx: changed((tx) => setArkPsbtField(tx, 0, ConditionWitness, [Uint8Array.of(1)])) },
        { tx: changed((tx) => tx.updateOutput(0, { amount: 9000n })) },
        { tx: changed((tx) => tx.updateOutput(1, { script: hex.decode("6a0341524b") })) },
        { tx: changed((tx) => tx.addOutput({ amount: 0n, script: hex.decode("6a") })) },
    ])
        expect(() => reviewDemoReturn(info, { ...params, ...patch })).toThrow(/registered/);
});
