import { InMemoryAssetSwapRepository, type Swap, type SwapClient } from "@arkade-os/swap";
import { describe, expect, it } from "vitest";
import type { PlanLine } from "../scripts/recover-legacy-plan";
import { drive, report, type Action } from "../scripts/recover-legacy-swaps";
import legacyFixture from "./fixtures/legacy-swap-records.json";

type Answer<T> = T | Error;
/** `then`: the swap's outcome once this call returns. */
type Recovery = { recovered: boolean; txid?: string; then?: string };

const line = (action: PlanLine["action"]): PlanLine => ({
    id: "q",
    store: "record",
    kind: "offer",
    action,
    note: "",
});

/** A client holding one swap, `offer:q`, whose `recover` calls take the scripted answers in turn. */
function fake(outcome: string, cancel: Answer<string>, recoveries: Answer<Recovery>[] = []) {
    const calls: string[] = [];
    let current = outcome;
    const answer = <T>(value: Answer<T>): T => {
        if (value instanceof Error) throw value;
        return value;
    };
    const client = {
        swaps: async () => [{ id: "offer:q", outcome: current } as unknown as Swap],
        cancel: async () => {
            calls.push("cancel");
            return { outcome: answer(cancel) };
        },
        recover: async () => {
            calls.push("recover");
            const result = answer(recoveries.shift() ?? { recovered: true });
            current = result.then ?? current;
            return result;
        },
    } as unknown as SwapClient;
    return { client, calls };
}

// A drive that is not finished after its first round sleeps `pollMs`, past the test's timeout.
const run = async (client: SwapClient, plan: PlanLine[], pollMs = 60_000) => {
    const acted = new Map<string, Action>();
    await drive(client, plan, acted, { timeoutMs: 120_000, pollMs });
    return acted;
};

describe("drive", () => {
    it.each([
        ["returns", "needs_recovery"] as const,
        ["throws", new Error("cannot cancel")] as const,
    ])("recovers a swept offer whose cancel %s instead", async (_, cancel) => {
        const { client, calls } = fake("needs_recovery", cancel, [{ recovered: true, txid: "t1" }]);
        const acted = await run(client, [line("cancel")]);
        expect(calls).toEqual(["cancel", "recover"]);
        expect(acted.get("q")).toMatchObject({ txid: "t1", reason: "recovered" });
    });

    it("retries a round whose outputs are not home yet, keeping its txid", async () => {
        const { client, calls } = fake("needs_recovery", "cancelled", [
            { recovered: false, txid: "t1" },
            { recovered: true },
        ]);
        const acted = await run(client, [line("drive")], 1);
        expect(calls).toEqual(["recover", "recover"]);
        expect(acted.get("q")).toMatchObject({ txid: "t1", reason: "recovered" });
    });

    it.each([
        ["a failed swap", "failed", "drive"],
        ["a row the export marks done", "needs_recovery", "none"],
    ] as const)("retries an incomplete round on %s", async (_, outcome, action) => {
        const { client, calls } = fake(outcome, "cancelled", [
            { recovered: false, txid: "t1" },
            { recovered: true },
        ]);
        const acted = await run(client, [line(action)], 1);
        expect(calls).toEqual(["recover", "recover"]);
        expect(acted.get("q")).toMatchObject({ txid: "t1", reason: "recovered" });
    });

    it("counts a round recovered once the swap no longer needs recovery", async () => {
        const { client, calls } = fake("needs_recovery", "cancelled", [
            { recovered: false, txid: "t1", then: "cancelled" },
        ]);
        const acted = await run(client, [line("drive")], 1);
        expect(calls).toEqual(["recover"]);
        expect(acted.get("q")).toMatchObject({ txid: "t1", reason: "recovered" });
    });

    it("keeps the round's txid when the retry is refused, and stops", async () => {
        const { client, calls } = fake("needs_recovery", "cancelled", [
            { recovered: false, txid: "t1" },
            new Error("nothing left"),
        ]);
        const acted = await run(client, [line("drive")], 1);
        expect(calls).toEqual(["recover", "recover"]);
        expect(acted.get("q")).toMatchObject({
            txid: "t1",
            reason: "recovery round ran; retry refused: nothing left",
        });
    });

    it("does not wait on an open offer it has no cancel for", async () => {
        const { client, calls } = fake("open", "cancelled");
        await run(client, []);
        expect(calls).toEqual([]);
    });

    it("ends on an offer whose cancel was refused", async () => {
        const { client } = fake("accepted", new Error("not cancellable"));
        const acted = await run(client, [line("cancel")]);
        expect(acted.get("q")?.reason).toBe("cancel refused: not cancellable");
    });
});

describe("report", () => {
    it("reads a v1 RFQ row's txid from the RFQ store", async () => {
        const repository = new InMemoryAssetSwapRepository();
        const row = { ...legacyFixture.v1[0], refundTxid: "t9" };
        await repository.saveRfqSwap(row as never);
        const client = {
            swaps: async () => [{ id: row.rfqId, outcome: "refunded" } as unknown as Swap],
        } as unknown as SwapClient;
        const plan: PlanLine[] = [
            { id: row.rfqId, store: "rfq-v1", kind: row.kind, action: "drive", note: "" },
        ];
        const [reported] = await report(client, repository, plan, new Map());
        expect(reported).toMatchObject({ outcome: "refunded", txid: "t9" });
    });
});
