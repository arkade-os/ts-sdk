import { hex } from "@scure/base";
import { arkadeCashId, type ArkadeCashTx } from "./tracker";
import { ArkadeCash } from ".";
import { isSubdust, type VirtualCoin } from "../wallet";
import type { IndexerProvider } from "../providers/indexer";
import type { OnchainProvider } from "../providers/onchain";
import type { OperatorInfo } from "../providers/ark";
import { classifyAgainstSignerSet, signerSetFromInfo } from "../wallet/signerRotation";
import {
    getAllNormalizedVtxos,
    isPastExpiry,
    isVtxoSpent,
    resolveTimeHeight,
} from "../wallet/vtxo";

export type ArkadeCashStatus =
    | "available"
    | "claimed"
    | "recovering"
    | "expired"
    | "exited"
    | "unissued";

export interface ArkadeCashStatusReport {
    status: ArkadeCashStatus;
    amount: number;
    /** Funding transactions, each with the voucher's own share of it. */
    issues: ArkadeCashTx[];
    /**
     * Spending transactions, each with the voucher's own share of it (the coin's value, before
     * any intent fee). A claim is the offchain tx that spent the coin or, for a coin settled in a
     * batch, the commitment of that settlement.
     */
    claims: ArkadeCashTx[];
}

/** Sum coin values per transaction id, keeping first-seen order. */
function groupByTxid(coins: { txid: string; value: number }[]): ArkadeCashTx[] {
    const totals = new Map<string, number>();
    for (const { txid, value } of coins) totals.set(txid, (totals.get(txid) ?? 0) + value);
    return [...totals].map(([txid, amount]) => ({ txid, amount }));
}

export async function readArkadeCash(
    token: string,
    indexer: IndexerProvider,
    info: OperatorInfo,
    onchain?: OnchainProvider,
): Promise<ArkadeCashStatusReport> {
    const cash = ArkadeCash.fromString(token);
    const signer = classifyAgainstSignerSet(hex.encode(cash.serverPubKey), signerSetFromInfo(info));
    if (signer.status === "UNKNOWN_SIGNER") {
        throw new Error("ArkadeCash belongs to another operator");
    }
    const coins = await getAllNormalizedVtxos(indexer, [arkadeCashId(cash)]);
    return classifyArkadeCash(
        coins,
        info.dust,
        await resolveTimeHeight(onchain),
        signer.status === "EXPIRED",
    );
}

export function classifyArkadeCash(
    coins: VirtualCoin[],
    dust: bigint,
    now: { timestamp: Date; height?: number },
    awaitingSweep = false,
): ArkadeCashStatusReport {
    const eligible = coins.filter((coin) => !(coin.assets && coin.assets.length > 0));
    const hasSpent = eligible.some(isVtxoSpent);
    const hasLive = eligible.some((coin) => !isVtxoSpent(coin) && !coin.isUnrolled);
    const hasExit = eligible.some((coin) => !isVtxoSpent(coin) && coin.isUnrolled);
    // The indexer flags subdust swept; claimCash recovers it like a live coin.
    const recoverable = eligible.some(
        (coin) => !isVtxoSpent(coin) && coin.isSwept && !isSubdust(coin, dust),
    );
    const elapsedBatch = eligible.some(
        (coin) => !isVtxoSpent(coin) && !coin.isSwept && isPastExpiry(coin, now),
    );
    return {
        status:
            eligible.length === 0
                ? "unissued"
                : hasExit && !hasLive
                  ? "exited"
                  : hasSpent && !hasLive
                    ? "claimed"
                    : recoverable
                      ? "recovering"
                      : elapsedBatch || awaitingSweep
                        ? "expired"
                        : "available",
        amount: eligible.reduce((sum, coin) => sum + (isVtxoSpent(coin) ? 0 : coin.value), 0),
        issues: groupByTxid(eligible),
        claims: groupByTxid(
            // `||`: the indexer reports an unset id as an empty string, not as absent.
            eligible.flatMap((coin) => {
                const txid = coin.arkTxId || coin.settledBy;
                return txid ? [{ txid, value: coin.value }] : [];
            }),
        ),
    };
}
