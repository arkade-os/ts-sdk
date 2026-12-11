import {
    EmulatorPacket,
    Extension,
    type ExtensionPacket,
    type GetVtxosOptions,
    type Outpoint,
    Transaction,
    UnknownPacket,
    type VirtualCoin,
} from "@arkade-os/sdk";
import { describe, expect, it } from "vitest";
import { liveCoin } from "../src/chain";
import type { DeploymentRecord } from "../src/records";

const MINE = `5120${"ab".repeat(32)}`;
const OTHER = `5120${"cd".repeat(32)}`;
const FUND = { txid: "f".repeat(64), vout: 0 };
const record = {
    contract: "C",
    pkScript: MINE,
    funding: { ...FUND, status: "confirmed" },
} as DeploymentRecord;

// An ark tx paying the given scripts, with the given packets; its id is what the stub indexer
// files it under.
function arkTx(scripts: string[], packets: ExtensionPacket[] = [], input = "e") {
    const tx = new Transaction();
    tx.addInput({ txid: input.repeat(64), index: 0 });
    for (const s of scripts) tx.addOutput({ script: Buffer.from(s, "hex"), amount: 1000n });
    if (packets.length > 0) tx.addOutput(Extension.create(packets).txOut());
    return { id: tx.id, psbt: Buffer.from(tx.toPSBT()).toString("base64") };
}

function stub(coins: Record<string, Partial<VirtualCoin>>, txs: Record<string, string>) {
    const key = (o: { txid: string; vout: number }) => `${o.txid}:${o.vout}`;
    return {
        getVtxos: async (opts?: GetVtxosOptions) => {
            const all = Object.entries(coins).map(([k, c]) => {
                const [txid, vout] = k.split(":");
                return { txid, vout: Number(vout), ...c } as VirtualCoin;
            });
            if (opts?.scripts)
                return { vtxos: all.filter((c) => opts.scripts?.includes(c.script)) };
            const wanted = (opts as { outpoints: Outpoint[] }).outpoints.map(key);
            return { vtxos: all.filter((c) => wanted.includes(key(c))) };
        },
        getVirtualTxs: async (ids: string[]) => ({ txs: ids.map((i) => txs[i]) }),
    };
}

describe("liveCoin", () => {
    it("follows two hops to the live coin", async () => {
        const a = arkTx([OTHER, MINE]);
        const b = arkTx([MINE, OTHER]);
        const indexer = stub(
            {
                [`${FUND.txid}:0`]: { spentBy: "cp1", arkTxId: a.id },
                [`${a.id}:1`]: { spentBy: "cp2", arkTxId: b.id },
                [`${b.id}:0`]: { spentBy: "" },
            },
            { [a.id]: a.psbt, [b.id]: b.psbt },
        );
        expect(await liveCoin(indexer, record)).toEqual({
            status: "live",
            outpoint: { txid: b.id, vout: 0 },
        });
    });

    it("is spent when the spender pays elsewhere", async () => {
        const a = arkTx([OTHER]);
        const indexer = stub(
            { [`${FUND.txid}:0`]: { spentBy: "cp1", arkTxId: a.id } },
            { [a.id]: a.psbt },
        );
        expect(await liveCoin(indexer, record)).toEqual({ status: "spent", by: a.id });
    });

    it("follows a renewal into the batch that settled the coin", async () => {
        const batch = "b".repeat(64);
        const indexer = stub(
            {
                [`${FUND.txid}:0`]: {
                    script: MINE,
                    value: 10_000,
                    spentBy: "ff",
                    settledBy: batch,
                },
                // Another payment to the address, renewed in the same batch.
                [`${"1".repeat(64)}:0`]: { script: MINE, value: 500, commitmentTxIds: [batch] },
                [`${"2".repeat(64)}:3`]: { script: MINE, value: 10_000, commitmentTxIds: [batch] },
            },
            {},
        );
        expect(await liveCoin(indexer, record)).toEqual({
            status: "live",
            outpoint: { txid: "2".repeat(64), vout: 3 },
        });
    });

    it("follows a renewal to the coin that carries its packets, not a decoy of its value", async () => {
        const batch = "b".repeat(64);
        // The funding tx's count, the renewal's copy of it beside its own emulator packet, and a
        // decoy's forged count, paid to the address in the same batch.
        const count = (n: number) => new UnknownPacket(2, Uint8Array.of(n));
        const covenant = EmulatorPacket.create([
            { vin: 1, script: Uint8Array.of(0x51), witness: new Uint8Array() },
        ]);
        const funding = arkTx([MINE], [count(4)], "1");
        const renewed = arkTx([MINE], [covenant, count(4)], "2");
        const decoy = arkTx([MINE], [count(99)], "3");
        const indexer = stub(
            {
                [`${funding.id}:0`]: {
                    script: MINE,
                    value: 10_000,
                    spentBy: "ff",
                    settledBy: batch,
                },
                [`${decoy.id}:0`]: { script: MINE, value: 10_000, commitmentTxIds: [batch] },
                [`${renewed.id}:0`]: { script: MINE, value: 10_000, commitmentTxIds: [batch] },
            },
            { [funding.id]: funding.psbt, [renewed.id]: renewed.psbt, [decoy.id]: decoy.psbt },
        );
        const funded = { ...record, funding: { ...record.funding, txid: funding.id } };
        expect(await liveCoin(indexer, funded)).toEqual({
            status: "live",
            outpoint: { txid: renewed.id, vout: 0 },
        });
    });

    it("follows a renewal that adds a packet, not a decoy of its value listed first", async () => {
        const batch = "b".repeat(64);
        const count = (n: number) => new UnknownPacket(2, Uint8Array.of(n));
        // Whoever builds a renewal may write a packet of its own beside the count it keeps.
        const funding = arkTx([MINE], [count(4)], "1");
        const renewed = arkTx([MINE], [count(4), new UnknownPacket(9, Uint8Array.of(1))], "2");
        const decoy = arkTx([MINE], [count(99)], "3");
        const indexer = stub(
            {
                [`${funding.id}:0`]: {
                    script: MINE,
                    value: 10_000,
                    spentBy: "ff",
                    settledBy: batch,
                },
                [`${decoy.id}:0`]: { script: MINE, value: 10_000, commitmentTxIds: [batch] },
                [`${renewed.id}:0`]: { script: MINE, value: 10_000, commitmentTxIds: [batch] },
            },
            { [funding.id]: funding.psbt, [renewed.id]: renewed.psbt, [decoy.id]: decoy.psbt },
        );
        const funded = { ...record, funding: { ...record.funding, txid: funding.id } };
        expect(await liveCoin(indexer, funded)).toEqual({
            status: "live",
            outpoint: { txid: renewed.id, vout: 0 },
        });
    });

    it("is spent when its batch pays the address only another value", async () => {
        const batch = "b".repeat(64);
        const indexer = stub(
            {
                [`${FUND.txid}:0`]: {
                    script: MINE,
                    value: 10_000,
                    spentBy: "ff",
                    settledBy: batch,
                },
                [`${"1".repeat(64)}:0`]: { script: MINE, value: 500, commitmentTxIds: [batch] },
            },
            {},
        );
        expect(await liveCoin(indexer, record)).toEqual({ status: "spent", by: "ff" });
    });

    it("ignores an unrelated coin at the same address", async () => {
        const indexer = stub(
            { [`${FUND.txid}:0`]: { spentBy: "" }, [`${"9".repeat(64)}:0`]: { spentBy: "" } },
            {},
        );
        expect(await liveCoin(indexer, record)).toEqual({ status: "live", outpoint: FUND });
    });
});
