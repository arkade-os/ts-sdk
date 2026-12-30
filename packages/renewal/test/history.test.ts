import { describe, expect, it, vi } from "vitest";
import { type RenewalCoin, traceRenewalChain, traceRenewalOrigin } from "../src";

type VaultCoin = RenewalCoin & { renewal: boolean; packet: string };

function coin(txid: string, from?: string, to?: string): VaultCoin {
    return {
        txid,
        vout: 0,
        script: "5120abcd",
        value: 500,
        assets: [
            { assetId: "control", amount: 1n },
            { assetId: "share", amount: 10n },
        ],
        commitmentTxIds: from ? [from] : undefined,
        settledBy: to,
        renewal: Boolean(from),
        packet: "funded",
    };
}

const original = { ...coin("a", undefined, "batch1"), isPreconfirmed: true };
const middle = coin("b", "batch1", "batch2");
const latest = { ...coin("c", "batch2"), commitmentTxIds: ["batch2", "batch2"] };
const isRenewal = (output: VaultCoin) => output.renewal;
const samePacket = (candidate: VaultCoin, current: VaultCoin) =>
    candidate.packet === current.packet;

const others = [
    { ...middle, txid: "script", script: "5120ffff" },
    { ...middle, txid: "amount", value: 501 },
    { ...middle, txid: "asset", assets: [{ assetId: "other", amount: 10n }] },
    { ...middle, txid: "quantity", assets: [{ assetId: "control", amount: 2n }] },
    { ...middle, txid: "packet", packet: "idle" },
];

it("follows a chain in both directions across an unordered history", async () => {
    const history = [latest, original, middle];
    const verify = vi.fn(async (candidate: VaultCoin, current: VaultCoin) =>
        samePacket(candidate, current),
    );
    expect(await traceRenewalChain(original, history, verify)).toBe(latest);
    expect(verify.mock.calls).toEqual([
        [middle, original],
        [latest, middle],
    ]);
    verify.mockClear();
    expect(
        await traceRenewalOrigin(latest, history, async (output) => isRenewal(output), verify),
    ).toBe(original);
    expect(verify.mock.calls).toEqual([
        [middle, latest],
        [original, middle],
    ]);
});

describe("traceRenewalChain", () => {
    it("skips outputs with another script, amount, assets, packet or status", async () => {
        const reordered = { ...middle, assets: [...(middle.assets ?? [])].reverse() };
        const history = [
            latest,
            ...others,
            { ...middle, txid: "preconfirmed", isPreconfirmed: true },
            reordered,
        ];
        const verify = vi.fn(samePacket);
        expect(await traceRenewalChain(original, history, verify)).toBe(latest);
        expect(verify.mock.calls.map(([candidate]) => candidate.txid).sort()).toEqual([
            "b",
            "c",
            "packet",
        ]);
    });

    it("returns undefined while the index is incomplete or nothing verifies", async () => {
        const pending = { ...middle, commitmentTxIds: undefined };
        expect(await traceRenewalChain(original, [pending, latest], samePacket)).toBeUndefined();
        expect(await traceRenewalChain(original, [middle], samePacket)).toBeUndefined();
        expect(await traceRenewalChain(original, [latest, middle], () => false)).toBeUndefined();
    });

    it("stops at an ordinary spend", async () => {
        const spent = { ...middle, arkTxId: "payment" };
        expect(await traceRenewalChain(original, [latest, spent], samePacket)).toBe(spent);
    });

    it("rejects ambiguous and circular history and passes on verification errors", async () => {
        await expect(
            traceRenewalChain(original, [middle, coin("d", "batch1")], samePacket),
        ).rejects.toThrow("Ambiguous renewal continuation");
        const first = coin("a", "batch2", "batch1");
        await expect(traceRenewalChain(first, [first, middle], samePacket)).rejects.toThrow(
            "Circular renewal history",
        );
        const failure = new Error("invalid output");
        await expect(
            traceRenewalChain(original, [middle], () => {
                throw failure;
            }),
        ).rejects.toBe(failure);
    });
});

describe("traceRenewalOrigin", () => {
    it("returns an original output by reference without verifying a predecessor", async () => {
        const verify = vi.fn(samePacket);
        expect(await traceRenewalOrigin(original, [], isRenewal, verify)).toBe(original);
        expect(verify).not.toHaveBeenCalled();
    });

    it("skips ordinary spends and outputs with another script, amount, assets or batch", async () => {
        const reordered = { ...middle, assets: [...(middle.assets ?? [])].reverse() };
        const history = [
            ...others,
            { ...middle, txid: "spent", arkTxId: "normal-spend" },
            { ...middle, txid: "unrelated", settledBy: "unrelated-batch" },
            original,
            reordered,
        ];
        const verify = vi.fn(samePacket);
        expect(await traceRenewalOrigin(latest, history, isRenewal, verify)).toBe(original);
        expect(verify.mock.calls.map(([candidate]) => candidate.txid).sort()).toEqual([
            "a",
            "b",
            "packet",
        ]);
    });

    it("returns undefined while commitments or verified predecessors are missing", async () => {
        const history = [middle, original];
        const pending = { ...latest, commitmentTxIds: undefined };
        expect(await traceRenewalOrigin(pending, history, isRenewal, samePacket)).toBeUndefined();
        expect(await traceRenewalOrigin(latest, [middle], isRenewal, samePacket)).toBeUndefined();
        expect(await traceRenewalOrigin(latest, history, isRenewal, () => false)).toBeUndefined();
    });

    it("rejects ambiguous predecessors and circular history", async () => {
        const duplicate = { ...middle, vout: 1 };
        await expect(
            traceRenewalOrigin(latest, [middle, duplicate, original], isRenewal, samePacket),
        ).rejects.toThrow("Ambiguous renewal continuation");
        const cycle = { ...latest, settledBy: "batch1" };
        await expect(
            traceRenewalOrigin(cycle, [middle, cycle], isRenewal, samePacket),
        ).rejects.toThrow("Circular renewal history");
    });

    it("passes on errors from both callbacks", async () => {
        const failure = new Error("could not load indexed transaction");
        const fail = async () => {
            throw failure;
        };
        await expect(traceRenewalOrigin(latest, [middle], fail, samePacket)).rejects.toBe(failure);
        await expect(traceRenewalOrigin(latest, [middle], isRenewal, fail)).rejects.toBe(failure);
    });
});
