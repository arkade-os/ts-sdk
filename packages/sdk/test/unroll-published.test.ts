import { afterEach, describe, expect, it, vi } from "vitest";
import { Unroll } from "../src/wallet/unroll";
import { ChainTxType } from "../src/providers/indexer";

vi.mock("../src/wallet/exit/finalizeVirtualTx", () => ({
    finalizeVirtualTx: () => ({ id: "t1" }),
}));

/** A session whose one virtual tx, t1, is not on chain when the step is planned. */
function unrollStep(explorer: { getTxStatus: () => Promise<unknown> }, refusal: Error) {
    const onchain = {
        ...explorer,
        broadcastTransaction: vi.fn(async () => {
            throw refusal;
        }),
    };
    const session = new Unroll.Session(
        {
            txid: "t1",
            vout: 0,
            chain: [{ txid: "t1", expiresAt: "", type: ChainTxType.ARK, spends: [] }],
        },
        { bumpP2A: async () => ["parent", "child"] } as never,
        onchain as never,
        { getVirtualTxs: async () => ({ txs: ["PSBT"] }) } as never,
    );
    return { session, onchain };
}

describe("Unroll.Session's UNROLL step", () => {
    afterEach(() => vi.useRealTimers());

    it("is done when the operator already published its transaction", async () => {
        const getTxStatus = vi
            .fn()
            .mockRejectedValueOnce(new Error("not found"))
            .mockResolvedValue({ confirmed: false });
        const { session, onchain } = unrollStep(
            { getTxStatus },
            new Error("insufficient fee, rejecting replacement, less fees than conflicting txs"),
        );
        const step = await session.next();
        expect(step.type).toBe(Unroll.StepType.UNROLL);
        await expect(step.do()).resolves.toBeUndefined();
        expect(onchain.broadcastTransaction).toHaveBeenCalledWith("parent", "child");
        expect(getTxStatus).toHaveBeenLastCalledWith("t1");
    });

    it("fails with the broadcast's error when nobody published its transaction", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout"] });
        const { session } = unrollStep(
            { getTxStatus: vi.fn().mockRejectedValue(new Error("not found")) },
            new Error("bad-txns-inputs-missingorspent"),
        );
        const step = await session.next();
        let settled = false;
        const done = step.do().finally(() => (settled = true));
        done.catch(() => {});
        // The explorer is asked again, a second apart, before the error stands.
        while (!settled) await vi.advanceTimersByTimeAsync(1000);
        await expect(done).rejects.toThrow(/missingorspent/);
    });
});
