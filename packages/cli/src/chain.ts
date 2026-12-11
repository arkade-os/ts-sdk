import {
    asset,
    EmulatorPacket,
    Extension,
    type IndexerProvider,
    type Outpoint,
    Transaction,
    type VirtualCoin,
} from "@arkade-os/sdk";
import { UserError } from "./cli";
import type { DeploymentRecord } from "./records";

export type LiveCoin = { status: "live"; outpoint: Outpoint } | { status: "spent"; by: string };

// ponytail: one indexer round trip per spend of the contract; a cycle or a longer history than
// this fails loudly. Upgrade path: ask the indexer for the script's unspent coin directly.
const MAX_HOPS = 1000;

// Packets each transaction writes about itself: its assets, its covenants and (template/v1's
// packet 5, which the SDK does not model) the templates it advertises.
const OWN_PACKETS = new Set([asset.Packet.PACKET_TYPE, EmulatorPacket.PACKET_TYPE, 5]);

/** Each transaction's other packets, the state an app carries in them, by txid. */
async function statePackets(
    indexer: Pick<IndexerProvider, "getVirtualTxs">,
    txids: string[],
): Promise<Map<string, string[]>> {
    const { txs } = await indexer.getVirtualTxs(txids);
    const state = new Map<string, string[]>();
    for (const psbt of txs) {
        const tx = Transaction.fromPSBT(Buffer.from(psbt, "base64"));
        let packets: string[] = [];
        try {
            packets = Extension.fromTx(tx)
                .getPackets()
                .filter((p) => !OWN_PACKETS.has(p.type()))
                .map((p) => `${p.type()}:${Buffer.from(p.serialize()).toString("hex")}`);
        } catch {
            // No extension, or one that does not parse: no state.
        }
        state.set(tx.id, packets);
    }
    return state;
}

/**
 * The coin a renewal moved `coin` to: settled into the same batch at the contract's script, with
 * the same value, and, among several such, carrying every packet of the transaction that made
 * `coin`, as a renewal that keeps its state (Counter's) does, whatever else it adds.
 * ponytail: another payment of that value carrying those packets too, or a renewal that rewrites
 * its packets beside other payments of that value, is taken in the indexer's order; reads the
 * indexer's first page.
 */
async function renewal(
    indexer: Pick<IndexerProvider, "getVtxos" | "getVirtualTxs">,
    record: DeploymentRecord,
    coin: VirtualCoin,
): Promise<Outpoint | undefined> {
    const { vtxos } = await indexer.getVtxos({ scripts: [record.pkScript] });
    let next = vtxos.filter(
        (v) =>
            !v.isPreconfirmed &&
            v.value === coin.value &&
            v.commitmentTxIds?.includes(coin.settledBy as string),
    );
    if (next.length > 1) {
        const state = await statePackets(indexer, [coin.txid, ...next.map((v) => v.txid)]);
        const old = state.get(coin.txid) ?? [];
        const kept = next.filter((v) => old.every((p) => state.get(v.txid)?.includes(p)));
        if (kept.length > 0) next = kept;
    }
    return next[0] && { txid: next[0].txid, vout: next[0].vout };
}

/** Follows the funding coin through the ark txs and renewals that respawn the contract's script. */
export async function liveCoin(
    indexer: Pick<IndexerProvider, "getVtxos" | "getVirtualTxs">,
    record: DeploymentRecord,
): Promise<LiveCoin> {
    const { txid, vout } = record.funding;
    if (txid === undefined || vout === undefined) {
        throw new UserError(`${record.contract} has no funding outpoint yet`);
    }
    let outpoint: Outpoint = { txid, vout };
    for (let hop = 0; hop < MAX_HOPS; hop++) {
        const { vtxos } = await indexer.getVtxos({ outpoints: [outpoint] });
        const coin = vtxos.find((v) => v.txid === outpoint.txid && v.vout === outpoint.vout);
        if (!coin)
            throw new UserError(`the indexer does not know ${outpoint.txid}:${outpoint.vout}`);
        if (!coin.spentBy) return { status: "live", outpoint };
        const arkTxId = coin.arkTxId;
        if (!arkTxId) {
            const renewed = coin.settledBy && (await renewal(indexer, record, coin));
            if (!renewed) return { status: "spent", by: coin.spentBy };
            outpoint = renewed;
            continue;
        }
        const {
            txs: [psbt],
        } = await indexer.getVirtualTxs([arkTxId]);
        if (!psbt) throw new UserError(`the indexer does not know ark tx ${arkTxId}`);
        const tx = Transaction.fromPSBT(Buffer.from(psbt, "base64"));
        let next = -1;
        for (let i = 0; i < tx.outputsLength; i++) {
            const script = tx.getOutput(i).script;
            if (script && Buffer.from(script).toString("hex") === record.pkScript) {
                next = i;
                break;
            }
        }
        if (next < 0) return { status: "spent", by: arkTxId };
        outpoint = { txid: arkTxId, vout: next };
    }
    throw new UserError(`${record.contract}: more than ${MAX_HOPS} spends since funding`);
}
