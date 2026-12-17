import { describe, expect, it, vi } from "vitest";
import { type RenewalCoin, traceRenewalChain, traceRenewalOrigin } from "../src/renewal";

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

describe("traceRenewalOrigin", () => {
    it("returns an original output by reference without verifying a predecessor", async () => {
        const verify = vi.fn(samePacket);
        expect(await traceRenewalOrigin(original, [], isRenewal, verify)).toBe(original);
        expect(verify).not.toHaveBeenCalled();
    });

    it("follows both directions across an unordered history and a preconfirmed original", async () => {
        const history = [latest, original, middle];
        const verify = vi.fn(async (candidate: VaultCoin, current: VaultCoin) => {
            return samePacket(candidate, current);
        });
        expect(
            await traceRenewalOrigin(latest, history, async (output) => isRenewal(output), verify),
        ).toBe(original);
        expect(verify.mock.calls).toEqual([
            [middle, latest],
            [original, middle],
        ]);
        expect(await traceRenewalChain(original, history, samePacket)).toBe(latest);
    });

    it("filters ordinary spends and continuations with different scripts, amounts or assets", async () => {
        const valid = { ...middle, assets: [...(middle.assets ?? [])].reverse() };
        const candidates = [
            { ...middle, txid: "script", script: "5120ffff" },
            { ...middle, txid: "amount", value: 501 },
            { ...middle, txid: "asset", assets: [{ assetId: "other", amount: 10n }] },
            { ...middle, txid: "quantity", assets: [{ assetId: "control", amount: 2n }] },
            { ...middle, txid: "spent", arkTxId: "normal-spend" },
            { ...middle, txid: "packet", packet: "idle" },
            { ...middle, txid: "unrelated", settledBy: "unrelated-batch" },
        ];
        const verify = vi.fn(samePacket);
        const history = [...candidates, original, valid];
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
        ).rejects.toThrow(/ambiguous/i);
        const cycle = { ...latest, settledBy: "batch1" };
        await expect(
            traceRenewalOrigin(cycle, [middle, cycle], isRenewal, samePacket),
        ).rejects.toThrow(/circular/i);
    });

    it("propagates renewal classification and predecessor verification errors", async () => {
        const failure = new Error("could not load indexed transaction");
        await expect(
            traceRenewalOrigin(
                latest,
                [middle],
                async () => {
                    throw failure;
                },
                samePacket,
            ),
        ).rejects.toBe(failure);
        await expect(
            traceRenewalOrigin(latest, [middle], isRenewal, async () => {
                throw failure;
            }),
        ).rejects.toBe(failure);
    });
});
