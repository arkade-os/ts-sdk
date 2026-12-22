import { describe, expect, it } from "vitest";
import {
    buildExecutorRenewalTemplate,
    executorRenewalArguments,
    type RenewalArtifact,
} from "../src/template";

const id = "11".repeat(32);
const child = "CONTRACT:Member(<owner>,<share.gidx>)";
const leafChild = "CONTRACT:Order(<owner>)";
const artifact: RenewalArtifact = {
    constructorInputs: [
        { name: "owner", type: "bytes32" },
        { name: "share", type: "AssetId" },
        { name: "enabled", type: "bool" },
    ],
    functions: [
        { arkade: { asm: [`<${child}>`] }, leaves: [{ asm: [`<${leafChild}>`] }] },
        { arkade: { asm: [`<${child}>`] }, leaves: [] },
    ],
};
const bytes = (value: number) => new Uint8Array(32).fill(value);
const args = {
    owner: bytes(33),
    "share.gidx": 4n,
    enabled: 0n,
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

describe("constructor arguments", () => {
    it("binds flattened constructors and child scripts with the compiled placeholder names", () => {
        expect(executorRenewalArguments(artifact, args)).toEqual(encoded);
    });

    it("converts keys and booleans, also inside arrays and structs", () => {
        const typed: RenewalArtifact = {
            ...artifact,
            constructorInputs: [
                { name: "owner", type: "pubkey" },
                { name: "oracles", type: "pubkey[2]" },
                { name: "share", type: "AssetId" },
                { name: "enabled", type: "bool" },
                { name: "terms", type: "Terms[2]" },
            ],
            structs: [
                {
                    name: "Terms",
                    fields: [
                        { name: "payee", type: "pubkey" },
                        { name: "final", type: "bool" },
                    ],
                },
            ],
        };
        const compressed = Uint8Array.of(3, ...bytes(7));
        expect(
            executorRenewalArguments(typed, {
                ...args,
                "oracles.0": bytes(5),
                "oracles.1": compressed,
                "terms.0.final": 0,
                "terms.1.payee": bytes(6),
                "terms.1.final": 1n,
            }),
        ).toEqual({
            ...encoded,
            owner: `02${"21".repeat(32)}`,
            "oracles.0": `02${"05".repeat(32)}`,
            "oracles.1": `03${"07".repeat(32)}`,
            "terms.0.final": false,
            "terms.1.payee": `02${"06".repeat(32)}`,
            "terms.1.final": true,
        });
    });

    it("requires bound 32-byte child programs", () => {
        for (const contract_Order_owner of [undefined, bytes(1).slice(1)])
            expect(() =>
                executorRenewalArguments(artifact, { ...args, contract_Order_owner }),
            ).toThrow(/Missing renewal contract binding/);
    });

    it("rejects unsafe numbers and other types", () => {
        for (const invalid of [-1.25, Infinity, 2n ** 53n, -(2n ** 53n), "not a bound value"]) {
            expect(() =>
                executorRenewalArguments(artifact, { ...args, "share.gidx": invalid }),
            ).toThrow(/Unsupported renewal constructor argument share.gidx/);
        }
    });
});

describe("buildExecutorRenewalTemplate", () => {
    const options = { beforeExpirySeconds: 7200, packetTypes: [] };

    it("pins the whole document, whose hash is the template's id", () => {
        const document = buildExecutorRenewalTemplate(artifact, id, args, {
            beforeExpirySeconds: 7200,
            packetTypes: [32, 33, 34, 35, 36, 37],
            packetGuards: [{ type: 35, value: Uint8Array.of(1) }],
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

    it("routes required assets before the remainder so other coins are ineligible", () => {
        const control = `${"ab".repeat(32)}0000`;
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

    it("guards several packets, zero bytes included, and copies the others", () => {
        const { rules } = buildExecutorRenewalTemplate(artifact, id, args, {
            ...options,
            packetTypes: [34, 35, 47],
            packetGuards: [
                { type: 34, value: Uint8Array.of(1, 0, 0, 0) },
                { type: 35, value: Uint8Array.of(0) },
            ],
        }).packets;
        expect(rules).toMatchObject([
            { type: 34, action: "emit", data: expect.stringContaining(" 0x01000000 ") },
            { type: 35, action: "emit", data: expect.stringContaining(" 0x00 ") },
            { type: 47, action: "copy", from: "funds" },
        ]);
    });

    it("rejects unsupported packet types and guards that check nothing", () => {
        for (const packetTypes of [[0], [1], [5], [256], [35, 35], [35.5]]) {
            expect(() =>
                buildExecutorRenewalTemplate(artifact, id, args, { ...options, packetTypes }),
            ).toThrow(/Invalid or repeated renewal packet type/);
        }
        const guard = { type: 35, value: Uint8Array.of(1) };
        const guarded = (packetGuards: (typeof guard)[]) => () =>
            buildExecutorRenewalTemplate(artifact, id, args, {
                ...options,
                packetTypes: [35],
                packetGuards,
            });
        const incomplete = /Renewal guard needs a listed packet type and nonempty value/;
        expect(guarded([{ ...guard, type: 36 }])).toThrow(incomplete);
        expect(guarded([{ ...guard, value: new Uint8Array() }])).toThrow(incomplete);
        expect(guarded([guard, guard])).toThrow(/Repeated renewal guard/);
    });

    it("rejects malformed artifact IDs and renewal windows", () => {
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
