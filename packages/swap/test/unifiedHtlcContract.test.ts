import { schnorr } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";
import { describe, expect, it } from "vitest";
import { UnifiedHTLC } from "../src/contracts/unifiedHtlc";
import artifact from "../src/contracts/unified-htlc.json";
import claimTemplate from "../src/contracts/unified_claim.json";
import onchainClaimTemplate from "../src/contracts/unified_onchain_claim.json";

const key = (byte: number) => schnorr.getPublicKey(new Uint8Array(32).fill(byte));
const p2tr = (byte: number) => hex.decode(`5120${hex.encode(key(byte))}`);
const seconds = (value: bigint) => ({ type: "seconds" as const, value });

const arkade = {
    rail: "arkade" as const,
    sender: key(1),
    receiver: key(2),
    operatorKey: key(3),
    preimageHash: new Uint8Array(20).fill(7),
    refundLocktime: 1_800_000_000n,
    claimDelay: seconds(1024n),
    jointRefundDelay: seconds(1024n),
    soloRefundDelay: seconds(2048n),
    senderScript: p2tr(4),
    receiverScript: p2tr(5),
    minClaimSat: 102_000n,
    claimFeeCapSat: 0n,
} satisfies UnifiedHTLC.Options;

const bitcoin = {
    ...arkade,
    rail: "bitcoin" as const,
    sender: arkade.receiver,
    receiver: arkade.sender,
    senderScript: hex.decode(`0014${"11".repeat(20)}`),
    receiverScript: hex.decode(`0014${"22".repeat(20)}`),
    claimDelay: seconds(2048n),
    soloRefundDelay: seconds(1024n),
    minExitDelay: seconds(1024n),
    minClaimSat: 99_000n,
    claimFeeCapSat: 1000n,
} satisfies UnifiedHTLC.Options;

describe("swap UnifiedHTLC", () => {
    it("pins the compiled artifact and the Executor claim templates", () => {
        expect(artifact.codeHash).toBe(
            "sha256:0d0ff0bbd219fa4bb9ab0f17f45bf553967aedf2f8ffc1f2a3f14b335b8a7b49",
        );
        expect(artifact.compiler).toMatchObject({ name: "arkadec", version: "0.3.1" });
        expect(claimTemplate.inputs[0].contract.definition.artifact).toBe(
            "93ecb10d6348d22faf884c316a7f5ec0d3ceff0245ad6e142bf62453714b05d7",
        );
        expect(onchainClaimTemplate.inputs[0].contract.definition.artifact).toBe(
            "93ecb10d6348d22faf884c316a7f5ec0d3ceff0245ad6e142bf62453714b05d7",
        );
        expect(claimTemplate.outputs[0].locking).toContain("OP_INSPECTINASSETCOUNT");
    });

    it.each([arkade, bitcoin])(
        "places nonInteractive leaves first and unilateral leaves last on $rail",
        (options) => {
            expect(UnifiedHTLC.script(options).compiled.map((fn) => fn.name)).toEqual([
                "nonInteractiveClaim",
                "nonInteractiveRefund",
                "nonInteractiveRefundWithoutReceiver",
                "claim",
                "refund",
                "refundWithoutReceiver",
                "unilateralClaim",
                "unilateralRefund",
                "unilateralRefundWithoutReceiver",
            ]);
        },
    );

    it("accepts a Bitcoin P2WPKH destination and refuses it on Arkade", () => {
        expect(UnifiedHTLC.script(bitcoin).pkScript).toHaveLength(34);
        expect(() =>
            UnifiedHTLC.args({ ...arkade, receiverScript: bitcoin.receiverScript }),
        ).toThrow(/P2TR/);
    });

    it("allows minClaimSat 0 only with an Arkade asset lockup, and reverses the asset txid", () => {
        expect(() => UnifiedHTLC.args({ ...arkade, minClaimSat: 0n })).toThrow(/minClaimSat/);
        const txid = new Uint8Array(32).fill(0xab);
        txid[0] = 0x01;
        const locked = UnifiedHTLC.args({
            ...arkade,
            minClaimSat: 0n,
            asset: { txid, groupIndex: 1, amount: 500n },
        });
        expect(locked.minClaimSat).toBe(0n);
        expect(locked.minAssetAmount).toBe(500n);
        expect(locked["asset.txid"]).toEqual(Uint8Array.from(txid).reverse());
        expect(() =>
            UnifiedHTLC.args({ ...bitcoin, asset: { txid, groupIndex: 0, amount: 1n } }),
        ).toThrow(/Bitcoin asset/);
    });
});
