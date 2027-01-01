import { readFileSync } from "node:fs";
import { compile as compileBitcoin } from "@arkade-os/compiler";
import { compile } from "@arkade-os/compiler-0.1.0";
import { schnorr } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";
import { describe, expect, it } from "vitest";
import { arkade as scripts, decodeTapscript, UnifiedHTLC } from "../src";
import artifact from "../src/script/contracts/unified-htlc.json";
import bitcoinV2 from "../src/script/contracts/unified-htlc-v2.json";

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
    it("recompiles the Bitcoin payout version", async () => {
        const entry = "unified-htlc-v2.ark";
        const source = readFileSync(
            new URL(`../src/script/contracts/${entry}`, import.meta.url),
            "utf8",
        ).replace(/\r\n/g, "\n");
        const { artifact: fresh } = await compileBitcoin({ entry, files: { [entry]: source } });
        expect(fresh?.codeHash).toBe(
            "sha256:d2bad8c31870ce032df7b6369be97a83b84819515e183cecf159f6a45de9f50b",
        );
        expect({ ...fresh, updatedAt: bitcoinV2.updatedAt }).toEqual(bitcoinV2);
    });

    it("reconstructs a SegWit v2 lockup from the public program and arguments", () => {
        const hash = new Uint8Array(20).fill(8);
        const payoutPkScript = Uint8Array.of(0, hash.length, ...hash);
        const options = {
            ...bitcoin,
            payoutPkScript,
            receiverScript: UnifiedHTLC.payoutProgram(payoutPkScript),
        };
        const program = UnifiedHTLC.programFor(options);
        const args = UnifiedHTLC.args(options);

        expect(UnifiedHTLC.programFor(bitcoin)).toBe(UnifiedHTLC.program);
        expect(program).not.toBe(UnifiedHTLC.program);
        expect(args["receiverScript.version"]).toBe(0);
        expect(args["receiverScript.program"]).toEqual(hash);
        const restored = new scripts.ArkadeProgramScript(program, args, {
            operatorKey: options.operatorKey,
        });
        expect(restored.pkScript).toEqual(UnifiedHTLC.script(options).pkScript);
    });

    it("binds the output version even when the program is identical", () => {
        const make = (prefix: string) => ({
            ...bitcoin,
            payoutPkScript: hex.decode(prefix + hex.encode(bitcoin.receiverScript)),
        });
        const witness = UnifiedHTLC.script(make("0020"));
        const taproot = UnifiedHTLC.script(make("5120"));
        expect(witness.pkScript).not.toEqual(taproot.pkScript);
        expect(taproot.pkScript).not.toEqual(UnifiedHTLC.script(bitcoin).pkScript);
        expect(() => UnifiedHTLC.script({ ...make("0020"), receiverScript: key(8) })).toThrow(
            /payout/,
        );
        expect(() =>
            UnifiedHTLC.script({
                ...make("0020"),
                asset: { txid: key(4), groupIndex: 0, amount: 1n },
            }),
        ).toThrow(/asset/);
    });

    it.each([
        "",
        "6a",
        "5220" + "31".repeat(32),
        "0014" + "ab".repeat(21),
        "004c14" + "ab".repeat(20),
    ])("rejects a nonstandard payout %s", (script) => {
        expect(() => UnifiedHTLC.payoutProgram(hex.decode(script))).toThrow();
    });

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
            "sha256:7083c06cdf430682c923fd759ef23bb114dd74a74285d84b54d33bd26ea13d1b",
        );
        expect(fresh?.codeHash).toBe(artifact.codeHash);
        // Catches a hand edit the hash checks miss, such as the constructor widths the SDK enforces.
        expect({ ...fresh, updatedAt: artifact.updatedAt }).toEqual(artifact);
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

    it("zeroes the asset arguments of a Bitcoin-only lockup", () => {
        expect(UnifiedHTLC.args(arkade)).toMatchObject({
            "asset.txid": new Uint8Array(32),
            "asset.gidx": 0,
            minAssetAmount: 0n,
        });
    });

    it.each([21n, 0n])("refuses an asset lockup with minimum %s", (amount) => {
        const asset = { txid: new Uint8Array(32).fill(1), groupIndex: 2, amount };
        for (const options of [arkade, bitcoin]) {
            expect(() => UnifiedHTLC.script({ ...options, asset })).toThrow(/asset lockups/);
        }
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
