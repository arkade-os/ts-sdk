import { readFileSync } from "node:fs";
import { compile } from "@arkade-os/compiler";
import { schnorr } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";
import { describe, expect, it } from "vitest";
import { decodeTapscript, UnifiedHTLC } from "../src";
import artifact from "../src/script/contracts/unified-htlc.json";

const key = (byte: number) => schnorr.getPublicKey(new Uint8Array(32).fill(byte));
const seconds = (value: bigint) => ({ type: "seconds" as const, value });

const arkade = {
    rail: "arkade",
    sender: key(1),
    receiver: key(2),
    operatorKey: key(3),
    preimageHash: new Uint8Array(20).fill(7),
    refundLocktime: 1_800_000_000n,
    claimDelay: seconds(1024n),
    jointRefundDelay: seconds(1024n),
    soloRefundDelay: seconds(2048n),
    senderScript: key(4),
    receiverScript: key(5),
    minClaimSat: 102_000n,
    claimFeeCapSat: 0n,
} satisfies UnifiedHTLC.Options;

const bitcoin = {
    ...arkade,
    rail: "bitcoin",
    sender: arkade.receiver,
    receiver: arkade.sender,
    senderScript: key(6),
    receiverScript: key(7),
    claimDelay: seconds(2048n),
    soloRefundDelay: seconds(1024n),
    minExitDelay: seconds(1024n),
    minClaimSat: 99_000n,
    claimFeeCapSat: 1000n,
} satisfies UnifiedHTLC.Options;

describe("UnifiedHTLC", () => {
    it("recompiles the source to the same artifact bytecode", async () => {
        const entry = "unified-htlc.ark";
        const source = readFileSync(
            new URL(`../src/script/contracts/${entry}`, import.meta.url),
            "utf8",
        ).replace(/\r\n/g, "\n");
        const { artifact: fresh } = await compile({ entry, files: { [entry]: source } });
        expect(artifact.source.files[entry]).toBe(source);
        expect(fresh?.compiler).toEqual(artifact.compiler);
        expect(fresh?.functions).toEqual(artifact.functions);
        expect(fresh?.codeHash).toBe(
            "sha256:1280ba739012a5ff57a8dcd303edaf22082c8d3486334b58cf9766d3a7970919",
        );
        expect(fresh?.codeHash).toBe(artifact.codeHash);
    });

    it.each([arkade, bitcoin])("binds the shared nine-leaf tree on $rail", (options) => {
        const script = UnifiedHTLC.script(options);
        expect(script.compiled.map((fn) => [fn.name, fn.def.group])).toEqual([
            ["nonInteractiveClaim", "payReceiver"],
            ["nonInteractiveRefund", "paySender"],
            ["nonInteractiveRefundWithoutReceiver", "paySender"],
            ["claim", "claim"],
            ["refund", "refund"],
            ["refundWithoutReceiver", "refundWithoutReceiver"],
            ["unilateralClaim", "unilateralClaim"],
            ["unilateralRefund", "unilateralRefund"],
            ["unilateralRefundWithoutReceiver", "unilateralRefundWithoutReceiver"],
        ]);
        const csv = (name: string) =>
            decodeTapscript(script.functionByName(name)!.leafScript).params.timelock;
        expect(csv("unilateralClaim")).toEqual(options.claimDelay);
        expect(csv("unilateralRefund")).toEqual(options.jointRefundDelay);
        expect(csv("unilateralRefundWithoutReceiver")).toEqual(options.soloRefundDelay);
    });

    it("commits the fee cap only in the claim covenant", () => {
        const paid = UnifiedHTLC.script(bitcoin);
        const full = UnifiedHTLC.script({ ...bitcoin, claimFeeCapSat: 0n });
        const changed = paid.compiled.filter(
            (fn, i) => hex.encode(fn.leafScript) !== hex.encode(full.compiled[i].leafScript),
        );
        expect(changed.map((fn) => fn.name)).toEqual(["nonInteractiveClaim"]);
        expect(paid.pkScript).not.toEqual(full.pkScript);
    });

    it("binds the asset id in lookup order when an asset is required", () => {
        const txid = Uint8Array.from({ length: 32 }, (_, i) => i);
        expect(UnifiedHTLC.args(arkade)).toMatchObject({
            "asset.txid": new Uint8Array(32),
            "asset.gidx": 0,
            minAssetAmount: 0n,
        });
        expect(
            UnifiedHTLC.args({ ...arkade, asset: { txid, groupIndex: 2, amount: 21n } }),
        ).toMatchObject({
            "asset.txid": txid.slice().reverse(),
            "asset.gidx": 2,
            minAssetAmount: 21n,
        });
    });

    it.each([0n, -1n, 1n << 63n])("rejects an invalid asset minimum %s", (amount) => {
        expect(() =>
            UnifiedHTLC.args({
                ...arkade,
                asset: { txid: new Uint8Array(32).fill(1), groupIndex: 2, amount },
            }),
        ).toThrow(/asset amount must be a positive script integer/);
    });

    it("refuses an unsafe or unencodable relative delay", () => {
        expect(() => UnifiedHTLC.args({ ...arkade, soloRefundDelay: arkade.claimDelay })).toThrow(
            /claimDelay must open first/,
        );
        expect(() => UnifiedHTLC.args({ ...bitcoin, jointRefundDelay: seconds(512n) })).toThrow(
            /soloRefundDelay must open first/,
        );
        expect(() => UnifiedHTLC.args({ ...bitcoin, minExitDelay: seconds(1536n) })).toThrow(
            /must reach minExitDelay/,
        );
        expect(() =>
            UnifiedHTLC.args({ ...bitcoin, jointRefundDelay: { type: "blocks", value: 144n } }),
        ).toThrow(/same unit/);
        expect(() => UnifiedHTLC.args({ ...arkade, claimDelay: seconds(513n) })).toThrow();
    });

    it("refuses a block-height locktime for Bitcoin co-signing with seconds", () => {
        expect(() => UnifiedHTLC.args({ ...bitcoin, refundLocktime: 500n })).toThrow(
            /refundLocktime must be a timestamp/,
        );
        expect(() => UnifiedHTLC.args({ ...bitcoin, refundLocktime: 0x1_0000_0000n })).toThrow(
            /positive uint32/,
        );
    });

    it("requires a positive claim floor and a zero fee cap on Arkade", () => {
        expect(() => UnifiedHTLC.args({ ...arkade, minClaimSat: 0n })).toThrow(/minClaimSat/);
        expect(() => UnifiedHTLC.args({ ...arkade, claimFeeCapSat: 1n })).toThrow(/must be zero/);
        expect(() => UnifiedHTLC.args({ ...bitcoin, claimFeeCapSat: -1n })).toThrow(
            /claimFeeCapSat/,
        );
    });
});
