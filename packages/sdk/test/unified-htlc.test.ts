import { readFileSync } from "node:fs";
import { compile } from "@arkade-os/compiler";
import { compile as compileLegacy } from "@arkade-os/compiler-0.1.0";
import { schnorr } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";
import { hash160 } from "@scure/btc-signer/utils.js";
import { beforeAll, describe, expect, it } from "vitest";
import {
    asset as assetExt,
    decodeTapscript,
    EmulatorPacket,
    Extension,
    Transaction,
    UnifiedHTLC,
    UnifiedHTLCLegacy,
} from "../src";
import artifact from "../src/script/contracts/unified-htlc.json";
import legacyArtifact from "../src/script/contracts/unified-htlc-legacy.json";

interface VmPrevout {
    amount: bigint;
    script: string;
}

interface VmExecuteRequest {
    script: string;
    stack?: string[];
    tx: string;
    inputIndex: number;
    prevouts: VmPrevout[];
    intentMessage?: string;
    assetPacket?: string;
    leaf?: string;
}

interface VmExecuteResult {
    stack: string[];
    error?: string;
    valid: boolean;
}

let executeVm: (req: VmExecuteRequest) => Promise<VmExecuteResult>;

beforeAll(async () => {
    const vmUrl = new URL("../../vm/dist/index.js", import.meta.url).href;
    const mod = (await import(vmUrl)) as { execute: typeof executeVm };
    executeVm = mod.execute;
});

const key = (byte: number) => schnorr.getPublicKey(new Uint8Array(32).fill(byte));
const p2tr = (byte: number) => Uint8Array.of(0x51, 0x20, ...key(byte));
const p2wpkh = (byte: number) => Uint8Array.of(0x00, 0x14, ...new Uint8Array(20).fill(byte));
const p2wsh = (byte: number) => Uint8Array.of(0x00, 0x20, ...new Uint8Array(32).fill(byte));
const p2sh = (byte: number) => Uint8Array.of(0xa9, 0x14, ...new Uint8Array(20).fill(byte), 0x87);
const p2pkh = (byte: number) =>
    Uint8Array.of(0x76, 0xa9, 0x14, ...new Uint8Array(20).fill(byte), 0x88, 0xac);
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
    senderScript: p2tr(4),
    receiverScript: p2tr(5),
    minClaimSat: 102_000n,
    claimFeeCapSat: 0n,
} satisfies UnifiedHTLC.Options;

const bitcoin = {
    ...arkade,
    rail: "bitcoin",
    sender: arkade.receiver,
    receiver: arkade.sender,
    senderScript: p2tr(6),
    receiverScript: p2tr(7),
    claimDelay: seconds(2048n),
    soloRefundDelay: seconds(1024n),
    minExitDelay: seconds(1024n),
    minClaimSat: 99_000n,
    claimFeeCapSat: 1000n,
} satisfies UnifiedHTLC.Options;

describe("UnifiedHTLC", () => {
    it("recompiles canonical and legacy sources to their committed artifacts", async () => {
        const entry = "unified-htlc.ark";
        const source = readFileSync(
            new URL(`../src/script/contracts/${entry}`, import.meta.url),
            "utf8",
        ).replace(/\r\n/g, "\n");
        const { artifact: fresh, diagnostics } = await compile(
            { entry, files: { [entry]: source } },
            { debug: false },
        );
        expect(diagnostics).toEqual([]);
        expect(artifact.source.files[entry]).toBe(source);
        expect(fresh?.codeHash).toBe(
            "sha256:0d0ff0bbd219fa4bb9ab0f17f45bf553967aedf2f8ffc1f2a3f14b335b8a7b49",
        );
        expect({ ...fresh, updatedAt: artifact.updatedAt }).toEqual(artifact);

        const legacySource = readFileSync(
            new URL("../src/script/contracts/unified-htlc-legacy.ark", import.meta.url),
            "utf8",
        ).replace(/\r\n/g, "\n");
        const { artifact: freshLegacy } = await compileLegacy({
            entry,
            files: { [entry]: legacySource },
        });
        expect(freshLegacy?.codeHash).toBe(
            "sha256:7083c06cdf430682c923fd759ef23bb114dd74a74285d84b54d33bd26ea13d1b",
        );
        expect({ ...freshLegacy, updatedAt: legacyArtifact.updatedAt }).toEqual(legacyArtifact);
        expect(
            UnifiedHTLCLegacy.script({
                ...arkade,
                senderScript: key(4),
                receiverScript: key(5),
            }).pkScript.length,
        ).toBe(34);
    });

    it.each([arkade, bitcoin])(
        "places nonInteractive leaves first and unilateral leaves last on $rail",
        (options) => {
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
            // Depths: 0..5 and 8 sit at depth 3 (129B control block); only 6..7 sit at depth 4.
            expect(script.leaves.map((leaf) => leaf[0].merklePath.length)).toEqual([
                3, 3, 3, 3, 3, 3, 4, 4, 3,
            ]);
            const csv = (name: string) =>
                decodeTapscript(script.functionByName(name)!.leafScript).params.timelock;
            expect(csv("unilateralClaim")).toEqual(options.claimDelay);
            expect(csv("unilateralRefund")).toEqual(options.jointRefundDelay);
            expect(csv("unilateralRefundWithoutReceiver")).toEqual(options.soloRefundDelay);
        },
    );

    it("commits the fee cap only in the claim covenant", () => {
        const paid = UnifiedHTLC.script(bitcoin);
        const full = UnifiedHTLC.script({ ...bitcoin, claimFeeCapSat: 0n });
        const changed = paid.compiled.filter(
            (fn, i) => hex.encode(fn.leafScript) !== hex.encode(full.compiled[i].leafScript),
        );
        expect(changed.map((fn) => fn.name)).toEqual(["nonInteractiveClaim"]);
        expect(paid.pkScript).not.toEqual(full.pkScript);
    });

    it("binds asset lockups on Arkade with minClaimSat = 0 and reverses asset.txid", () => {
        expect(UnifiedHTLC.args(arkade)).toMatchObject({
            "asset.txid": new Uint8Array(32),
            "asset.gidx": 0,
            minAssetAmount: 0n,
        });

        const txid = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
        const locked = UnifiedHTLC.args({
            ...arkade,
            minClaimSat: 0n,
            asset: { txid, groupIndex: 7, amount: 0xffff_ffff_ffff_ffffn },
        });
        expect(locked).toMatchObject({
            minClaimSat: 0n,
            "asset.txid": Uint8Array.from(txid).reverse(),
            "asset.gidx": 7,
            minAssetAmount: 0xffff_ffff_ffff_ffffn,
        });

        expect(() =>
            UnifiedHTLC.args({ ...bitcoin, asset: { txid, groupIndex: 0, amount: 1n } }),
        ).toThrow(/Bitcoin asset lockups/);
        expect(() =>
            UnifiedHTLC.args({ ...arkade, asset: { txid, groupIndex: 0, amount: 0n } }),
        ).toThrow(/positive uint64/);
        expect(() =>
            UnifiedHTLC.args({
                ...arkade,
                asset: { txid, groupIndex: 0, amount: 0x1_0000_0000_0000_0000n },
            }),
        ).toThrow(/positive uint64/);
        expect(() =>
            UnifiedHTLC.args({
                ...arkade,
                asset: { txid: new Uint8Array(32), groupIndex: 0, amount: 1n },
            }),
        ).toThrow(/non-zero 32-byte/);
        expect(() =>
            UnifiedHTLC.args({ ...arkade, asset: { txid, groupIndex: 65536, amount: 1n } }),
        ).toThrow(/groupIndex/);
    });

    it("validates ScriptPubKey across all standard Bitcoin scripts and enforces P2TR on Arkade", () => {
        const scripts = [p2tr(8), p2wpkh(8), p2wsh(8), p2sh(8), p2pkh(8)];
        const derived = new Set(
            scripts.flatMap((s) => [
                hex.encode(UnifiedHTLC.script({ ...bitcoin, receiverScript: s }).pkScript),
                hex.encode(UnifiedHTLC.script({ ...bitcoin, senderScript: s }).pkScript),
            ]),
        );
        expect(derived.size).toBe(scripts.length * 2);

        for (const nonTr of [p2wpkh(8), p2wsh(8), p2sh(8), p2pkh(8)]) {
            expect(() => UnifiedHTLC.args({ ...arkade, receiverScript: nonTr })).toThrow(/P2TR/);
            expect(() => UnifiedHTLC.args({ ...arkade, senderScript: nonTr })).toThrow(/P2TR/);
        }
        // Off-curve x-only coordinate (x = 5) is rejected on both rails so funds cannot be burned.
        const offCurve = hex.decode(
            "51200000000000000000000000000000000000000000000000000000000000000005",
        );
        expect(() => UnifiedHTLC.args({ ...arkade, receiverScript: offCurve })).toThrow(/P2TR/);
        expect(() => UnifiedHTLC.args({ ...bitcoin, receiverScript: offCurve })).toThrow(
            /unsupported Bitcoin/,
        );

        for (const bad of [
            "",
            "6a04deadbeef",
            "51024e73",
            "5220" + "31".repeat(32),
            "0014" + "ab".repeat(21),
            "004c14" + "ab".repeat(20),
        ]) {
            expect(() =>
                UnifiedHTLC.args({ ...bitcoin, receiverScript: hex.decode(bad) }),
            ).toThrow();
            expect(() => UnifiedHTLC.args({ ...bitcoin, senderScript: hex.decode(bad) })).toThrow();
        }
    });

    it("refuses unsafe delays, bad locktimes, and invalid sat bounds", () => {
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
        expect(() => UnifiedHTLC.args({ ...bitcoin, refundLocktime: 500n })).toThrow(
            /refundLocktime must be a timestamp/,
        );
        expect(() => UnifiedHTLC.args({ ...bitcoin, refundLocktime: 0x1_0000_0000n })).toThrow(
            /positive uint32/,
        );
        expect(() => UnifiedHTLC.args({ ...arkade, minClaimSat: 0n })).toThrow(/minClaimSat/);
        expect(() => UnifiedHTLC.args({ ...arkade, claimFeeCapSat: 1n })).toThrow(/must be zero/);
        expect(() => UnifiedHTLC.args({ ...bitcoin, claimFeeCapSat: -1n })).toThrow(
            /claimFeeCapSat/,
        );
    });
});

describe("UnifiedHTLC VM verification (@arkade-os/vm)", () => {
    const preimage = new Uint8Array(32).fill(0x42);
    const assetA = assetExt.AssetId.create("aa".repeat(32), 0);
    const assetB = assetExt.AssetId.create("bb".repeat(32), 1);

    function runLeaf(
        htlc: ReturnType<typeof UnifiedHTLC.script>,
        leafName:
            | "nonInteractiveClaim"
            | "nonInteractiveRefund"
            | "nonInteractiveRefundWithoutReceiver",
        params: {
            inputs: readonly { txidByte: number; amount: bigint; script?: Uint8Array }[];
            inputIndex: number;
            outputs: readonly { script: Uint8Array; amount: bigint }[];
            packets?: readonly Extension["packets"][number][];
            extAt?: number;
            intentMessage?: string;
        },
    ) {
        const fn = htlc.functionByName(leafName)!;
        const tx = new Transaction({ version: 2, lockTime: 1_800_000_000 });
        const prevouts: VmPrevout[] = params.inputs.map((inp, idx) => {
            tx.addInput({ txid: new Uint8Array(32).fill(inp.txidByte + idx), index: 0 });
            return {
                amount: inp.amount,
                script: hex.encode(inp.script ?? htlc.pkScript),
            };
        });
        const ep = EmulatorPacket.create([
            { vin: params.inputIndex, script: fn.arkadeScript!, witness: new Uint8Array(1) },
        ]);
        const extOut = Extension.create([...(params.packets ?? []), ep]).txOut();
        params.outputs.forEach((o, idx) => {
            if (idx === params.extAt) tx.addOutput(extOut);
            tx.addOutput(o);
        });
        if (params.extAt === undefined || params.extAt < 0 || params.extAt >= params.outputs.length)
            tx.addOutput(extOut);

        return executeVm({
            script: hex.encode(fn.arkadeScript!),
            tx: hex.encode(tx.toBytes(true, false)),
            inputIndex: params.inputIndex,
            prevouts,
            leaf: hex.encode(fn.leafScript),
            ...(params.intentMessage === undefined ? {} : { intentMessage: params.intentMessage }),
        });
    }

    it.each([
        ["P2TR", p2tr(11), p2tr(12)],
        ["P2WPKH", p2wpkh(13), p2wpkh(14)],
        ["P2WSH", p2wsh(15), p2wsh(16)],
        ["P2SH", p2sh(17), p2sh(18)],
        ["P2PKH", p2pkh(19), p2pkh(20)],
        ["mixed P2WPKH/P2SH", p2wpkh(21), p2sh(22)],
    ] as const)(
        "executes Bitcoin claims and refunds for %s and rejects script-type confusion",
        async (_, receiverScript, senderScript) => {
            const htlc = UnifiedHTLC.script({
                ...bitcoin,
                preimageHash: hash160(preimage),
                receiverScript,
                senderScript,
                minClaimSat: 9_000n,
                claimFeeCapSat: 1_000n,
            });

            // Valid claim at fee cap, and valid overfunded claim preserving input - feeCap.
            const okClaim = await runLeaf(htlc, "nonInteractiveClaim", {
                inputs: [{ txidByte: 1, amount: 10_000n }],
                inputIndex: 0,
                outputs: [{ script: receiverScript, amount: 9_000n }],
            });
            expect(okClaim.valid, okClaim.error).toBe(true);

            const overfunded = await runLeaf(htlc, "nonInteractiveClaim", {
                inputs: [{ txidByte: 1, amount: 12_000n }],
                inputIndex: 0,
                outputs: [{ script: receiverScript, amount: 11_000n }],
            });
            expect(overfunded.valid, overfunded.error).toBe(true);

            // Short by 1 sat on either minClaimSat or input - feeCap is rejected.
            for (const [inAmt, outAmt] of [
                [10_000n, 8_999n],
                [9_500n, 8_999n],
                [12_000n, 10_999n],
            ] as const) {
                const short = await runLeaf(htlc, "nonInteractiveClaim", {
                    inputs: [{ txidByte: 1, amount: inAmt }],
                    inputIndex: 0,
                    outputs: [{ script: receiverScript, amount: outAmt }],
                });
                expect(short.valid).toBe(false);
            }

            // Valid refunds on both nonInteractiveRefund and nonInteractiveRefundWithoutReceiver.
            for (const leaf of [
                "nonInteractiveRefund",
                "nonInteractiveRefundWithoutReceiver",
            ] as const) {
                const okRefund = await runLeaf(htlc, leaf, {
                    inputs: [{ txidByte: 2, amount: 10_000n }],
                    inputIndex: 0,
                    outputs: [{ script: senderScript, amount: 10_000n }],
                });
                expect(okRefund.valid, okRefund.error).toBe(true);

                const shortRefund = await runLeaf(htlc, leaf, {
                    inputs: [{ txidByte: 2, amount: 10_000n }],
                    inputIndex: 0,
                    outputs: [{ script: senderScript, amount: 9_999n }],
                });
                expect(shortRefund.valid).toBe(false);
            }

            // Cross-script confusion: paying senderScript on claim, or flipping witness version on same 32B.
            const wrongDest = await runLeaf(htlc, "nonInteractiveClaim", {
                inputs: [{ txidByte: 1, amount: 10_000n }],
                inputIndex: 0,
                outputs: [{ script: senderScript, amount: 9_000n }],
            });
            expect(wrongDest.valid).toBe(false);

            if (receiverScript.length === 34) {
                const flippedVersion = Uint8Array.from(receiverScript);
                flippedVersion[0] ^= 0x51;
                const confused = await runLeaf(htlc, "nonInteractiveClaim", {
                    inputs: [{ txidByte: 1, amount: 10_000n }],
                    inputIndex: 0,
                    outputs: [{ script: flippedVersion, amount: 9_000n }],
                });
                expect(confused.valid).toBe(false);
            }
        },
    );

    it("enforces asset lockups with minClaimSat = 0 and blocks every inflation, burn, divert, and proof attack", async () => {
        const htlc = UnifiedHTLC.script({
            ...arkade,
            preimageHash: hash160(preimage),
            minClaimSat: 0n,
            asset: { txid: assetA.txid, groupIndex: assetA.groupIndex, amount: 500n },
        });
        const groupOf = (
            id: assetExt.AssetId | null,
            ins: [number, bigint][],
            outs: [number, bigint][],
            md: assetExt.Metadata[] = [],
        ) =>
            assetExt.AssetGroup.create(
                id,
                null,
                ins.map(([vin, amt]) => assetExt.AssetInput.create(vin, amt)),
                outs.map(([vout, amt]) => assetExt.AssetOutput.create(vout, amt)),
                md,
            );

        // 1. Valid claim with 330-sat carrier + 500 units of assetA (and overfunded 700 units).
        for (const units of [500n, 700n]) {
            const ok = await runLeaf(htlc, "nonInteractiveClaim", {
                inputs: [{ txidByte: 1, amount: 330n }],
                inputIndex: 0,
                outputs: [{ script: arkade.receiverScript, amount: 330n }],
                packets: [assetExt.Packet.create([groupOf(assetA, [[0, units]], [[0, units]])])],
            });
            expect(ok.valid, ok.error).toBe(true);
        }

        // 2. Carrier-sat skim (329 < 330) fails even when minClaimSat == 0.
        const carrierSkim = await runLeaf(htlc, "nonInteractiveClaim", {
            inputs: [{ txidByte: 1, amount: 330n }],
            inputIndex: 0,
            outputs: [{ script: arkade.receiverScript, amount: 329n }],
            packets: [assetExt.Packet.create([groupOf(assetA, [[0, 500n]], [[0, 500n]])])],
        });
        expect(carrierSkim.valid).toBe(false);

        // 3. Underfunded asset (499 < 500): rejected on claim, accepted on refund!
        const underPacket = [assetExt.Packet.create([groupOf(assetA, [[0, 499n]], [[0, 499n]])])];
        const shortClaim = await runLeaf(htlc, "nonInteractiveClaim", {
            inputs: [{ txidByte: 1, amount: 330n }],
            inputIndex: 0,
            outputs: [{ script: arkade.receiverScript, amount: 330n }],
            packets: underPacket,
        });
        expect(shortClaim.valid).toBe(false);
        const underRefund = await runLeaf(htlc, "nonInteractiveRefundWithoutReceiver", {
            inputs: [{ txidByte: 1, amount: 330n }],
            inputIndex: 0,
            outputs: [{ script: arkade.senderScript, amount: 330n }],
            packets: underPacket,
        });
        expect(underRefund.valid, underRefund.error).toBe(true);

        // 4. Adversarial asset attacks on BOTH claim and permissionless timeout refund:
        const attacks: [string, Extension["packets"]][] = [
            ["missing asset packet", []],
            [
                "self-controlled +1 inflation",
                [
                    assetExt.Packet.create([
                        groupOf(
                            assetA,
                            [[0, 500n]],
                            [
                                [0, 500n],
                                [1, 1n],
                            ],
                        ),
                    ]),
                ],
            ],
            [
                "second group reissuing controlled assetB",
                [
                    assetExt.Packet.create([
                        groupOf(assetA, [[0, 500n]], [[0, 500n]]),
                        groupOf(assetB, [], [[1, 1_000_000n]]),
                    ]),
                ],
            ],
            [
                "fresh asset issuance (delta > 0, isFresh)",
                [assetExt.Packet.create([groupOf(null, [], [[0, 500n]])])],
            ],
            [
                "partial burn (delta = -1)",
                [assetExt.Packet.create([groupOf(assetA, [[0, 500n]], [[0, 499n]])])],
            ],
            [
                "full burn (delta = -500)",
                [assetExt.Packet.create([groupOf(assetA, [[0, 500n]], [])])],
            ],
            [
                "diverting asset to output 1 while keeping sats at output 0",
                [assetExt.Packet.create([groupOf(assetA, [[0, 500n]], [[1, 500n]])])],
            ],
            [
                "wrong asset id at output 0",
                [assetExt.Packet.create([groupOf(assetB, [[0, 500n]], [[0, 500n]])])],
            ],
            [
                "oversized >520B asset packet fails closed",
                [
                    assetExt.Packet.create([
                        groupOf(
                            assetA,
                            [[0, 500n]],
                            [[0, 500n]],
                            [
                                assetExt.Metadata.create(
                                    new Uint8Array([0x6b]),
                                    new Uint8Array(530).fill(0x78),
                                ),
                            ],
                        ),
                    ]),
                ],
            ],
        ];
        for (const [name, packets] of attacks) {
            const c = await runLeaf(htlc, "nonInteractiveClaim", {
                inputs: [{ txidByte: 1, amount: 330n }],
                inputIndex: 0,
                outputs: [
                    { script: arkade.receiverScript, amount: 330n },
                    { script: p2tr(99), amount: 330n },
                ],
                packets,
            });
            expect(c.valid, `claim should reject ${name}`).toBe(false);

            if (name !== "missing asset packet" && name !== "wrong asset id at output 0") {
                const r = await runLeaf(htlc, "nonInteractiveRefundWithoutReceiver", {
                    inputs: [{ txidByte: 1, amount: 330n }],
                    inputIndex: 0,
                    outputs: [
                        { script: arkade.senderScript, amount: 330n },
                        { script: p2tr(99), amount: 330n },
                    ],
                    packets,
                });
                expect(r.valid, `refund should reject ${name}`).toBe(false);
            }
        }

        // 5. Batch registration proofs: valid at vin=1 -> vout=0; rejected on attacks.
        const proofPacket = [assetExt.Packet.create([groupOf(assetA, [[1, 500n]], [[0, 500n]])])];
        const validProof = await runLeaf(htlc, "nonInteractiveClaim", {
            inputs: [
                { txidByte: 10, amount: 0n, script: p2tr(30) },
                { txidByte: 20, amount: 330n },
            ],
            inputIndex: 1,
            outputs: [{ script: arkade.receiverScript, amount: 330n }],
            packets: proofPacket,
            intentMessage: '{"type":"register"}',
        });
        expect(validProof.valid, validProof.error).toBe(true);

        const proofAttacks: [string, Partial<Parameters<typeof runLeaf>[2]>][] = [
            ["delete proof", { intentMessage: '{"type":"delete","expire_at":1}' }],
            [
                "onchain_output_indexes [0]",
                { intentMessage: '{"type":"register","onchain_output_indexes":[0]}' },
            ],
            [
                "onchain_output_indexes [1]",
                { intentMessage: '{"type":"register","onchain_output_indexes":[1]}' },
            ],
            ["extension before payout", { extAt: 0 }],
            [
                "HTLC at vin=2",
                {
                    inputs: [
                        { txidByte: 10, amount: 0n, script: p2tr(30) },
                        { txidByte: 15, amount: 330n, script: p2tr(31) },
                        { txidByte: 20, amount: 330n },
                    ],
                    inputIndex: 2,
                    packets: [assetExt.Packet.create([groupOf(assetA, [[2, 500n]], [[0, 500n]])])],
                },
            ],
        ];
        for (const [label, overrides] of proofAttacks) {
            const bad = await runLeaf(htlc, "nonInteractiveClaim", {
                inputs: [
                    { txidByte: 10, amount: 0n, script: p2tr(30) },
                    { txidByte: 20, amount: 330n },
                ],
                inputIndex: 1,
                outputs: [
                    { script: arkade.receiverScript, amount: 330n },
                    { script: p2tr(99), amount: 330n },
                ],
                packets: proofPacket,
                intentMessage: '{"type":"register"}',
                ...overrides,
            });
            expect(bad.valid, `proof should reject ${label}`).toBe(false);
        }
    });

    it("matches the reference specification across 400 seeded differential fuzz trials", async () => {
        // Deterministic PRNG (Mulberry32) so every failure reproduces from its trial index.
        let state = 0x5eed_c0de;
        const nextU32 = () => {
            state = (state + 0x6d2b79f5) | 0;
            let t = Math.imul(state ^ (state >>> 15), 1 | state);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
            return (t ^ (t >>> 14)) >>> 0;
        };
        const pick = <T>(arr: readonly T[]): T => arr[nextU32() % arr.length];

        const scripts = [p2tr(41), p2wpkh(42), p2wsh(43), p2sh(44), p2pkh(45), p2tr(46)];

        for (let trial = 0; trial < 400; trial++) {
            const isClaim = (nextU32() & 1) === 0;
            const hasAsset = (nextU32() & 1) === 1;
            const rail = hasAsset ? ("arkade" as const) : pick(["arkade", "bitcoin"] as const);
            const receiverScript = rail === "arkade" ? p2tr(41) : pick(scripts);
            const senderScript = rail === "arkade" ? p2tr(46) : pick(scripts);
            const minClaimSat = hasAsset ? pick([0n, 330n, 5_000n]) : pick([330n, 10_000n]);
            const feeCap = rail === "arkade" ? 0n : pick([0n, 500n, 1_500n]);
            const minAsset = hasAsset ? pick([1n, 500n, 10_000_000_000_000_000n]) : 0n;

            const htlc = UnifiedHTLC.script(
                rail === "arkade"
                    ? {
                          ...arkade,
                          preimageHash: hash160(preimage),
                          receiverScript,
                          senderScript,
                          minClaimSat,
                          claimFeeCapSat: 0n,
                          ...(hasAsset
                              ? {
                                    asset: {
                                        txid: assetA.txid,
                                        groupIndex: assetA.groupIndex,
                                        amount: minAsset,
                                    },
                                }
                              : {}),
                      }
                    : {
                          ...bitcoin,
                          preimageHash: hash160(preimage),
                          receiverScript,
                          senderScript,
                          minClaimSat,
                          claimFeeCapSat: feeCap,
                      },
            );

            const isProof = nextU32() % 3 === 0;
            const intentMessage = isProof
                ? pick([
                      '{"type":"register"}',
                      '{"type":"register"}',
                      '{"type":"delete"}',
                      '{"type":"register","onchain_output_indexes":[0]}',
                  ])
                : undefined;

            const activeIn = isProof ? pick([1, 1, 2]) : pick([0, 0, 1]);
            const numInputs = activeIn + 1;
            const inputValue = pick([330n, 5_000n, 12_000n]);
            const targetScript = isClaim ? receiverScript : senderScript;
            const requiredFloor = isClaim
                ? inputValue - feeCap > minClaimSat
                    ? inputValue - feeCap
                    : minClaimSat
                : inputValue;

            const outScript =
                nextU32() % 5 === 0 ? pick([...scripts, hex.decode("6a021234")]) : targetScript;
            const outValue =
                requiredFloor + pick([0n, 0n, 100n, -1n, requiredFloor > 0n ? -requiredFloor : 0n]);
            if (outValue < 0n) continue;

            const numNormalOutputs = Math.max(isProof ? 1 : activeIn + 1, 2);
            const payoutSlot = isProof ? 0 : activeIn;
            const outputs = Array.from({ length: numNormalOutputs }, (_, idx) =>
                idx === payoutSlot
                    ? { script: outScript, amount: outValue }
                    : { script: p2tr(80 + idx), amount: 546n },
            );
            const extBefore = nextU32() % 10 === 0;

            // Asset scenario
            const assetMode = pick([
                "none",
                "exact",
                "exact",
                "short",
                "over_conserved",
                "inflate",
                "burn",
                "two_groups",
                "divert",
            ] as const);
            const inAssetAmt = minAsset > 0n ? minAsset : 100n;
            let packets: Extension["packets"] = [];
            let inMap = new Map<string, bigint>();
            let outMap = new Map<string, bigint>();
            let groupsCount = 0;
            let allConservedNonFresh = true;

            // Output indices shift by +1 when the extension output is inserted at index 0.
            const actualPayoutIdx = extBefore ? payoutSlot + 1 : payoutSlot;
            const otherIdx = actualPayoutIdx === 0 ? 1 : 0;

            if (assetMode !== "none") {
                groupsCount = 1;
                if (assetMode === "exact") {
                    inMap.set("A", inAssetAmt);
                    outMap.set("A", inAssetAmt);
                    packets = [
                        assetExt.Packet.create([
                            assetExt.AssetGroup.create(
                                assetA,
                                null,
                                [assetExt.AssetInput.create(activeIn, inAssetAmt)],
                                [assetExt.AssetOutput.create(actualPayoutIdx, inAssetAmt)],
                                [],
                            ),
                        ]),
                    ];
                } else if (assetMode === "short" && inAssetAmt > 1n) {
                    const amt = inAssetAmt - 1n;
                    inMap.set("A", amt);
                    outMap.set("A", amt);
                    packets = [
                        assetExt.Packet.create([
                            assetExt.AssetGroup.create(
                                assetA,
                                null,
                                [assetExt.AssetInput.create(activeIn, amt)],
                                [assetExt.AssetOutput.create(actualPayoutIdx, amt)],
                                [],
                            ),
                        ]),
                    ];
                } else if (assetMode === "over_conserved") {
                    const amt = inAssetAmt + 25n;
                    inMap.set("A", amt);
                    outMap.set("A", amt);
                    packets = [
                        assetExt.Packet.create([
                            assetExt.AssetGroup.create(
                                assetA,
                                null,
                                [assetExt.AssetInput.create(activeIn, amt)],
                                [assetExt.AssetOutput.create(actualPayoutIdx, amt)],
                                [],
                            ),
                        ]),
                    ];
                } else if (assetMode === "inflate") {
                    inMap.set("A", inAssetAmt);
                    outMap.set("A", inAssetAmt);
                    allConservedNonFresh = false;
                    packets = [
                        assetExt.Packet.create([
                            assetExt.AssetGroup.create(
                                assetA,
                                null,
                                [assetExt.AssetInput.create(activeIn, inAssetAmt)],
                                [
                                    assetExt.AssetOutput.create(actualPayoutIdx, inAssetAmt),
                                    assetExt.AssetOutput.create(otherIdx, 1n),
                                ],
                                [],
                            ),
                        ]),
                    ];
                } else if (assetMode === "burn" && inAssetAmt > 1n) {
                    inMap.set("A", inAssetAmt);
                    outMap.set("A", inAssetAmt - 1n);
                    allConservedNonFresh = false;
                    packets = [
                        assetExt.Packet.create([
                            assetExt.AssetGroup.create(
                                assetA,
                                null,
                                [assetExt.AssetInput.create(activeIn, inAssetAmt)],
                                [assetExt.AssetOutput.create(actualPayoutIdx, inAssetAmt - 1n)],
                                [],
                            ),
                        ]),
                    ];
                } else if (assetMode === "two_groups") {
                    groupsCount = 2;
                    inMap.set("A", inAssetAmt);
                    outMap.set("A", inAssetAmt);
                    packets = [
                        assetExt.Packet.create([
                            assetExt.AssetGroup.create(
                                assetA,
                                null,
                                [assetExt.AssetInput.create(activeIn, inAssetAmt)],
                                [assetExt.AssetOutput.create(actualPayoutIdx, inAssetAmt)],
                                [],
                            ),
                            assetExt.AssetGroup.create(
                                assetB,
                                null,
                                [assetExt.AssetInput.create(0, 5n)],
                                [assetExt.AssetOutput.create(otherIdx, 5n)],
                                [],
                            ),
                        ]),
                    ];
                    if (activeIn === 0) inMap.set("B", 5n);
                } else if (assetMode === "divert") {
                    inMap.set("A", inAssetAmt);
                    packets = [
                        assetExt.Packet.create([
                            assetExt.AssetGroup.create(
                                assetA,
                                null,
                                [assetExt.AssetInput.create(activeIn, inAssetAmt)],
                                [assetExt.AssetOutput.create(otherIdx, inAssetAmt)],
                                [],
                            ),
                        ]),
                    ];
                } else {
                    groupsCount = 0;
                }
            }

            // Reference specification of `pay()`
            const proofOk = !isProof || (intentMessage === '{"type":"register"}' && activeIn === 1);
            const checkedOutIdx = isProof ? 0 : activeIn;
            // When extAt === 0, TxOut[0] is the OP_RETURN extension output!
            const actualOutAtChecked =
                extBefore && checkedOutIdx === 0
                    ? { script: new Uint8Array([0x6a]), amount: 0n }
                    : extBefore
                      ? outputs[checkedOutIdx - 1]
                      : outputs[checkedOutIdx];

            const scriptMatches =
                actualOutAtChecked !== undefined &&
                hex.encode(actualOutAtChecked.script) === hex.encode(targetScript);
            const valueMatches =
                actualOutAtChecked !== undefined && actualOutAtChecked.amount >= requiredFloor;
            const outAssetsAtChecked = checkedOutIdx === actualPayoutIdx ? outMap : new Map();
            const tunnelMatches =
                inMap.size === outAssetsAtChecked.size &&
                [...inMap].every(([k, v]) => outAssetsAtChecked.get(k) === v);
            const minAssetMatches =
                !isClaim ||
                minAsset === 0n ||
                (groupsCount > 0 && (outAssetsAtChecked.get("A") ?? 0n) >= minAsset);
            const packetConserved =
                groupsCount === 0 || (groupsCount === 1 && allConservedNonFresh);

            const expectedValid =
                proofOk &&
                scriptMatches &&
                valueMatches &&
                tunnelMatches &&
                minAssetMatches &&
                packetConserved;

            const inputs = Array.from({ length: numInputs }, (_, idx) =>
                idx === activeIn
                    ? { txidByte: 50, amount: inputValue }
                    : {
                          txidByte: 60 + idx,
                          amount: isProof && idx === 0 ? 0n : 1_000n,
                          script: p2tr(70 + idx),
                      },
            );

            const vmRes = await runLeaf(
                htlc,
                isClaim ? "nonInteractiveClaim" : "nonInteractiveRefundWithoutReceiver",
                {
                    inputs,
                    inputIndex: activeIn,
                    outputs,
                    packets,
                    ...(extBefore ? { extAt: 0 } : {}),
                    intentMessage,
                },
            );
            expect(
                vmRes.valid,
                `trial ${trial} mismatch (isClaim=${isClaim}, rail=${rail}, isProof=${isProof}, msg=${intentMessage}, activeIn=${activeIn}, extBefore=${extBefore}, assetMode=${assetMode}, outVal=${outValue}, floor=${requiredFloor}): vmErr=${vmRes.error}`,
            ).toBe(expectedValid);
        }
    });
});
