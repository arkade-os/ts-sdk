import { describe, expect, it } from "vitest";
import {
    buildExecutorRenewalTemplate,
    executorRenewalArguments,
    type RenewalArtifact,
    renewalSchedule,
    traceRenewalChain,
    type RenewalCoin,
} from "../src/renewal";

const id = "11".repeat(32);
const child = "CONTRACT:Member(<owner>,<share.gidx>)";
const leafChild = "CONTRACT:Order(<owner>)";
const artifact: RenewalArtifact = {
    constructorInputs: [{ name: "owner" }, { name: "share" }, { name: "enabled" }],
    functions: [
        { arkade: { asm: [`<${child}>`] }, leaves: [{ asm: [`<${leafChild}>`] }] },
        { arkade: { asm: [`<${child}>`] }, leaves: [] },
    ],
};
const bytes = (value: number) => new Uint8Array(32).fill(value);
const args = {
    owner: bytes(33),
    "share.gidx": 4n,
    enabled: false,
    operatorKey: bytes(99),
    contract_Member_owner_share_gidx: bytes(51),
    contract_Order_owner: bytes(68),
};
const encoded = {
    owner: "21".repeat(32),
    "share.gidx": 4,
    enabled: false,
    [child]: "33".repeat(32),
    [leafChild]: "44".repeat(32),
};

describe("renewalSchedule", () => {
    const policy = { beforeExpirySeconds: 7200, fallbackDelaySeconds: 600 };

    it("computes time-based renewal and fallback in Unix milliseconds", () => {
        const expiresAt = 1_797_500_000_000;
        expect(renewalSchedule({ ...policy, expiresAt, expiresAtHeight: null })).toEqual({
            kind: "time",
            expiresAt,
            opensAt: expiresAt - 7_200_000,
            fallbackAt: expiresAt - 6_600_000,
        });
        expect(
            renewalSchedule({ ...policy, expiresAt: 7_200_000, fallbackDelaySeconds: 0 }),
        ).toEqual({
            kind: "time",
            expiresAt: 7_200_000,
            opensAt: 0,
            fallbackAt: 0,
        });
    });

    it("returns the block height without assuming a timestamp", () => {
        expect(renewalSchedule({ ...policy, expiresAt: null, expiresAtHeight: 950_000 })).toEqual({
            kind: "height",
            expiresAtHeight: 950_000,
        });
    });

    it.each([null, 0, -1, 7_199_999, 7_200_000.1, NaN, Infinity, 8_640_000_000_000_001])(
        "returns unknown for expiry %s",
        (expiresAt) => {
            expect(renewalSchedule({ ...policy, expiresAt })).toEqual({ kind: "unknown" });
        },
    );

    it.each([0, -1, 2.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
        "returns unknown for height %s",
        (expiresAtHeight) => {
            expect(renewalSchedule({ ...policy, expiresAt: null, expiresAtHeight })).toEqual({
                kind: "unknown",
            });
        },
    );

    it("returns unknown when both expiry units are supplied", () => {
        expect(
            renewalSchedule({ ...policy, expiresAt: 1_797_500_000_000, expiresAtHeight: 950_000 }),
        ).toEqual({ kind: "unknown" });
    });

    it.each([
        { beforeExpirySeconds: 0 },
        { beforeExpirySeconds: -1 },
        { beforeExpirySeconds: 7200.5 },
        { beforeExpirySeconds: Number.MAX_SAFE_INTEGER },
        { fallbackDelaySeconds: -1 },
        { fallbackDelaySeconds: 600.5 },
        { fallbackDelaySeconds: 7200 },
        { fallbackDelaySeconds: 7201 },
        { fallbackDelaySeconds: Infinity },
    ])("rejects invalid policy %j", (override) => {
        expect(() => renewalSchedule({ ...policy, ...override, expiresAt: null })).toThrow(
            RangeError,
        );
    });
});

describe("Executor renewal templates", () => {
    it("binds flattened constructors and child scripts with the compiled placeholder names", () => {
        expect(executorRenewalArguments(artifact, args)).toEqual(encoded);
    });

    it("binds x-only pubkeys, including array elements, as even compressed keys", () => {
        const typed: RenewalArtifact = {
            ...artifact,
            constructorInputs: [
                { name: "owner", type: "pubkey" },
                { name: "oracles", type: "pubkey[2]" },
                { name: "share", type: "AssetId" },
                { name: "enabled", type: "bool" },
            ],
        };
        const compressed = Uint8Array.of(3, ...bytes(7));
        expect(
            executorRenewalArguments(typed, {
                ...args,
                "oracles.0": bytes(5),
                "oracles.1": compressed,
            }),
        ).toEqual({
            ...encoded,
            owner: `02${"21".repeat(32)}`,
            "oracles.0": `02${"05".repeat(32)}`,
            "oracles.1": `03${"07".repeat(32)}`,
        });
    });

    it("routes required assets before the remainder so other coins are ineligible", () => {
        const control = `${"ab".repeat(32)}0000`;
        const options = { beforeExpirySeconds: 7200, packetTypes: [] };
        const document = buildExecutorRenewalTemplate(artifact, id, args, {
            ...options,
            requiredAssets: [{ assetId: control, amount: 1n }],
        });
        expect(document.outputs[0].assets).toEqual([
            { from: "funds", asset: control, amount: 1 },
            { from: "funds" },
        ]);
        for (const requiredAssets of [
            [{ assetId: control.slice(2), amount: 1n }],
            [{ assetId: control.toUpperCase(), amount: 1n }],
            [
                { assetId: control, amount: 1n },
                { assetId: control, amount: 2n },
            ],
        ]) {
            expect(() =>
                buildExecutorRenewalTemplate(artifact, id, args, { ...options, requiredAssets }),
            ).toThrow(/Invalid or repeated required renewal asset/);
        }
        for (const amount of [0n, -1n, 2n ** 53n]) {
            expect(() =>
                buildExecutorRenewalTemplate(artifact, id, args, {
                    ...options,
                    requiredAssets: [{ assetId: control, amount }],
                }),
            ).toThrow(/positive safe integer/);
        }
    });

    it("keeps the existing proof template document and packet order", () => {
        const document = buildExecutorRenewalTemplate(artifact, id, args, {
            beforeExpirySeconds: 7200,
            packetTypes: [32, 33, 34, 35, 36, 37],
            packetGuard: { type: 35, value: Uint8Array.of(1) },
        });
        expect(JSON.stringify(document)).toBe(
            JSON.stringify({
                format: "template/v1",
                type: "proof",
                inputs: [
                    {
                        name: "funds",
                        contract: { definition: { artifact: id }, arguments: encoded },
                        spend: { function: "renew", leaf: "renew" },
                    },
                ],
                outputs: [
                    {
                        name: "renewed",
                        value: { from: "funds" },
                        locking: { from: "funds" },
                        assets: [{ from: "funds" }],
                    },
                ],
                fees: { from: "funds", max: 0 },
                packets: {
                    rules: [
                        { type: 32, action: "copy", from: "funds" },
                        { type: 33, action: "copy", from: "funds" },
                        { type: 34, action: "copy", from: "funds" },
                        {
                            type: 35,
                            action: "emit",
                            from: "funds",
                            data: "$(35 OP_PUSHCURRENTINPUTINDEX OP_INSPECTINPUTPACKET OP_VERIFY OP_DUP 0x01 OP_EQUALVERIFY)",
                        },
                        { type: 36, action: "copy", from: "funds" },
                        { type: 37, action: "copy", from: "funds" },
                    ],
                },
                delegation: { schedule: { funds: { before_expiry_seconds: 7200 } } },
            }),
        );
    });

    it("handles both zero bytes in the guard and templates that simply copy packets", () => {
        const options = { beforeExpirySeconds: 7200, packetTypes: [35] };
        expect(buildExecutorRenewalTemplate(artifact, id, args, options).packets.rules).toEqual([
            { type: 35, action: "copy", from: "funds" },
        ]);
        const document = buildExecutorRenewalTemplate(artifact, id, args, {
            ...options,
            packetGuard: { type: 35, value: Uint8Array.of(0) },
        });
        expect(document.packets.rules[0]).toHaveProperty("data", expect.stringContaining("0x00"));
    });

    it("guards independent packet fields and preserves the remaining records", () => {
        const marker = { type: 34, value: Uint8Array.of(1, 0, 0, 0) };
        const options = {
            beforeExpirySeconds: 7200,
            packetTypes: [34, 35, 47],
            packetGuards: [marker, { type: 35, value: Uint8Array.of(0) }],
        };
        const { rules } = buildExecutorRenewalTemplate(artifact, id, args, options).packets;
        expect(rules).toMatchObject([
            { type: 34, action: "emit", data: expect.stringContaining("0x01000000") },
            { type: 35, action: "emit", data: expect.stringContaining("0x00") },
            { type: 47, action: "copy", from: "funds" },
        ]);
        expect(() =>
            buildExecutorRenewalTemplate(artifact, id, args, { ...options, packetGuard: marker }),
        ).toThrow(/Repeated renewal guard/);
    });

    it("requires bound 32-byte child programs", () => {
        expect(() =>
            executorRenewalArguments(artifact, {
                ...args,
                contract_Order_owner: bytes(1).slice(1),
            }),
        ).toThrow(/Missing renewal contract binding/);
    });

    it("rejects unsafe constructor numbers before producing a document", () => {
        for (const invalid of [-1.25, Infinity, 2n ** 53n, -(2n ** 53n), "not a bound value"]) {
            expect(() =>
                executorRenewalArguments(artifact, { ...args, "share.gidx": invalid }),
            ).toThrow(/Unsupported renewal constructor argument share.gidx/);
        }
    });

    it("rejects unsupported packet rules and a guard that would omit state", () => {
        for (const packetTypes of [[0], [1], [5], [256], [35, 35], [35.5]]) {
            expect(() =>
                buildExecutorRenewalTemplate(artifact, id, args, {
                    beforeExpirySeconds: 7200,
                    packetTypes,
                }),
            ).toThrow(/Invalid or repeated renewal packet type/);
        }
        for (const packetGuard of [
            { type: 36, value: Uint8Array.of(1) },
            { type: 35, value: new Uint8Array() },
        ]) {
            expect(() =>
                buildExecutorRenewalTemplate(artifact, id, args, {
                    beforeExpirySeconds: 7200,
                    packetTypes: [35],
                    packetGuard,
                }),
            ).toThrow(/Renewal guard needs a listed packet type and nonempty value/);
        }
    });

    it("rejects malformed artifact IDs and renewal windows", () => {
        const options = { beforeExpirySeconds: 7200, packetTypes: [] };
        expect(() => buildExecutorRenewalTemplate(artifact, "abc", args, options)).toThrow(
            /Invalid Executor artifact ID/,
        );
        for (const beforeExpirySeconds of [-1, 0, 0.1, Infinity, 2 ** 53]) {
            expect(() =>
                buildExecutorRenewalTemplate(artifact, id, args, {
                    ...options,
                    beforeExpirySeconds,
                }),
            ).toThrow(/Renewal window must be a positive whole number/);
        }
    });
});

describe("traceRenewalChain", () => {
    const coin = (txid: string, from: string, to?: string): RenewalCoin => ({
        txid,
        vout: 0,
        script: "5120abcd",
        value: 500,
        assets: [{ assetId: "share", amount: 10n }],
        commitmentTxIds: [from],
        settledBy: to,
    });
    const first = coin("a", "initial", "batch1");
    const second = coin("b", "batch1", "batch2");
    const last = coin("c", "batch2");
    it("matches the committed output across unordered batches and ignores unrelated payments", async () => {
        const others = [
            { ...second, script: "other" },
            { ...second, value: 501 },
            { ...second, assets: [] },
            { ...second, isPreconfirmed: true },
            coin("different-packets", "batch1"),
        ];
        const result = await traceRenewalChain(
            first,
            [last, ...others, second],
            async (c) => c.txid !== "different-packets",
        );
        expect(result).toBe(last);
    });
    it("reports an incomplete index without releasing the original position", async () => {
        const pending = { ...second, commitmentTxIds: undefined };
        expect(await traceRenewalChain(first, [pending, last], () => true)).toBeUndefined();
        expect(await traceRenewalChain(first, [second], () => true)).toBeUndefined();
        expect(await traceRenewalChain(first, [last, second], () => false)).toBeUndefined();
    });
    it("stops at an ordinary spend", async () => {
        const spent = { ...second, arkTxId: "payment" };
        expect(await traceRenewalChain(first, [last, spent], () => true)).toBe(spent);
    });
    it("rejects ambiguous matches and cycles and propagates verification errors", async () => {
        await expect(
            traceRenewalChain(first, [second, coin("d", "batch1")], () => true),
        ).rejects.toThrow("Ambiguous");
        const cycle = { ...second, settledBy: "initial" };
        await expect(traceRenewalChain(first, [first, cycle], () => true)).rejects.toThrow(
            "Circular",
        );
        await expect(
            traceRenewalChain(first, [second], () => {
                throw new Error("invalid output");
            }),
        ).rejects.toThrow("invalid output");
    });
});
