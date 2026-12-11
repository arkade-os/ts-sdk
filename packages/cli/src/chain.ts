import { type IndexerProvider, type Outpoint, Transaction, type VirtualCoin } from "@arkade-os/sdk";
import { UserError } from "./cli";
import type { DeploymentRecord } from "./records";

export type LiveCoin = { status: "live"; outpoint: Outpoint } | { status: "spent"; by: string };

// ponytail: one indexer round trip per spend of the contract; a cycle or a longer history than
// this fails loudly. Upgrade path: ask the indexer for the script's unspent coin directly.
const MAX_HOPS = 1000;

/**
 * The coin a renewal moved `coin` to: settled into the same batch at the contract's script.
 * ponytail: a renewal keeps the value, which tells it apart from another payment to the address
 * renewed in that batch, unless both hold the same value; reads the indexer's first page.
 */
async function renewal(
    indexer: Pick<IndexerProvider, "getVtxos">,
    record: DeploymentRecord,
    coin: VirtualCoin,
): Promise<Outpoint | undefined> {
    const { vtxos } = await indexer.getVtxos({ scripts: [record.pkScript] });
    const batch = vtxos.filter(
        (v) => !v.isPreconfirmed && v.commitmentTxIds?.includes(coin.settledBy as string),
    );
    const next = batch.find((v) => v.value === coin.value) ?? batch[0];
    return next && { txid: next.txid, vout: next.vout };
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
