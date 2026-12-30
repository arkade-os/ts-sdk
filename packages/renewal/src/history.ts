/** Indexer fields needed to trace same-script, full-value Executor renewals. */
export interface RenewalCoin {
    txid: string;
    vout: number;
    value: number;
    script: string;
    commitmentTxIds?: readonly string[];
    isPreconfirmed?: boolean;
    settledBy?: string;
    arkTxId?: string;
    assets?: readonly { assetId: string; amount: bigint }[];
}

type RenewalCheck<T> = (candidate: T, current: T) => Promise<boolean> | boolean;
type ProofCheck<T> = (coin: T) => Promise<boolean> | boolean;

function assetSet(coin: RenewalCoin) {
    return (coin.assets ?? [])
        .map(({ assetId, amount }) => assetId + ":" + amount)
        .sort()
        .join(",");
}

/** Index the snapshot once. One batch can contain several unrelated contract outputs. */
async function trace<T extends RenewalCoin>(
    start: T,
    history: readonly T[],
    verify: RenewalCheck<T>,
    isRenewal?: ProofCheck<T>,
): Promise<T | undefined> {
    const advance = isRenewal ?? ((coin: T) => !!coin.settledBy && !coin.arkTxId);
    if (!(await advance(start))) return start;
    const originalAssets = assetSet(start);
    const byCommitment = new Map<string, T[]>();
    for (const candidate of history) {
        if (
            candidate.script !== start.script ||
            candidate.value !== start.value ||
            assetSet(candidate) !== originalAssets
        )
            continue;
        if (isRenewal ? !candidate.settledBy || candidate.arkTxId : candidate.isPreconfirmed)
            continue;
        const ids = isRenewal ? [candidate.settledBy!] : new Set(candidate.commitmentTxIds);
        for (const id of ids) {
            const group = byCommitment.get(id);
            if (group) group.push(candidate);
            else byCommitment.set(id, [candidate]);
        }
    }

    const seen = new Set<string>();
    let coin = start;
    do {
        const point = coin.txid + ":" + coin.vout;
        if (seen.has(point)) throw new Error("Circular renewal history");
        seen.add(point);
        let match: T | undefined;
        const ids = isRenewal ? new Set(coin.commitmentTxIds) : [coin.settledBy!];
        for (const id of ids) {
            for (const candidate of byCommitment.get(id) ?? []) {
                if (!(await verify(candidate, coin))) continue;
                if (match) throw new Error("Ambiguous renewal continuation");
                match = candidate;
            }
        }
        if (!match) return undefined;
        coin = match;
    } while (await advance(coin));
    return coin;
}

/**
 * Follow confirmed proof renewals. The caller must also verify the contract's
 * output and packet commitments. A partially indexed chain returns undefined.
 * An ordinary Ark spend terminates the search, even if it also has a settlement.
 */
export function traceRenewalChain<T extends RenewalCoin>(
    original: T,
    history: readonly T[],
    verifyContinuation: RenewalCheck<T>,
): Promise<T | undefined> {
    return trace(original, history, verifyContinuation);
}

/**
 * Walk from a proof-renewed output back to the original action. Determine proof
 * status from the source transaction, never just from the presence of a batch.
 * Verify contract-specific state for each predecessor. An incomplete index
 * returns undefined and ambiguous or cyclic matches throw, as in traceRenewalChain.
 */
export function traceRenewalOrigin<T extends RenewalCoin>(
    latest: T,
    history: readonly T[],
    isRenewal: ProofCheck<T>,
    verifyPredecessor: RenewalCheck<T>,
): Promise<T | undefined> {
    return trace(latest, history, verifyPredecessor, isRenewal);
}
