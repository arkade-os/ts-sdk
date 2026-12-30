import { isTransactionId } from "./outpoint";

export interface IndexedVaultOutput {
    txid: string;
    /** Whole sats, a number as the SDK's indexer returns them. Only compared, never summed. */
    value: number;
    arkTxId?: string;
    settledBy?: string;
    isPreconfirmed?: boolean;
    commitmentTxIds?: readonly string[];
}

const isOptionalLink = (id: unknown) => id === undefined || id === "" || isTransactionId(id);
const renewalKey = (commitment: string, value: number) => `${commitment}:${value}`;

/**
 * Order indexed control outputs from bootstrap through the requested head. Pass only the vault's
 * control outputs, one per transaction. A renewal links by its batch and an unchanged value.
 */
export function traceVaultLineage<T extends IndexedVaultOutput>(
    coins: readonly T[],
    seed: string,
    head: string,
): T[] {
    if (!isTransactionId(seed) || !isTransactionId(head))
        throw new Error("Invalid vault lineage endpoints");

    const outputs = new Map<string, T>();
    const renewals = new Map<string, Set<T>>();
    for (const coin of coins) {
        if (
            !coin ||
            !isTransactionId(coin.txid) ||
            !Number.isSafeInteger(coin.value) ||
            coin.value <= 0 ||
            !isOptionalLink(coin.arkTxId) ||
            !isOptionalLink(coin.settledBy) ||
            (coin.isPreconfirmed !== undefined && typeof coin.isPreconfirmed !== "boolean") ||
            (coin.commitmentTxIds !== undefined &&
                (!Array.isArray(coin.commitmentTxIds) ||
                    !coin.commitmentTxIds.every(isTransactionId)))
        )
            throw new Error("Malformed vault lineage output");
        if (outputs.has(coin.txid)) throw new Error("Duplicate vault lineage output");
        outputs.set(coin.txid, coin);
        if (!coin.isPreconfirmed) {
            for (const commitment of coin.commitmentTxIds ?? []) {
                const key = renewalKey(commitment, coin.value);
                const candidates = renewals.get(key) ?? new Set<T>();
                candidates.add(coin);
                renewals.set(key, candidates);
            }
        }
    }

    const chain: T[] = [];
    const seen = new Set<string>();
    let current = outputs.get(seed);
    while (current) {
        if (seen.has(current.txid)) throw new Error("Circular vault lineage");
        seen.add(current.txid);
        chain.push(current);
        if (current.txid === head) return chain;
        for (const commitment of current.commitmentTxIds ?? [])
            renewals.get(renewalKey(commitment, current.value))?.delete(current);
        if (current.arkTxId) {
            current = outputs.get(current.arkTxId);
        } else if (current.settledBy) {
            const candidates = renewals.get(renewalKey(current.settledBy, current.value));
            if (candidates?.size === 0) throw new Error("Circular vault lineage");
            if (candidates && candidates.size > 1) throw new Error("Ambiguous vault renewal");
            current = candidates?.values().next().value;
        } else break;
    }
    throw new Error("Incomplete vault lineage");
}

function incomingLink(previous: IndexedVaultOutput | undefined, current: IndexedVaultOutput) {
    if (!previous) return "seed";
    if (previous.arkTxId) return previous.arkTxId === current.txid ? "spend" : undefined;
    const batch = previous.settledBy;
    if (
        isTransactionId(batch) &&
        previous.value === current.value &&
        !current.isPreconfirmed &&
        Array.isArray(current.commitmentTxIds) &&
        current.commitmentTxIds.includes(batch)
    ) {
        return batch;
    }
    return undefined;
}

/**
 * Pin an already verified, ordered lineage for comparison with a freshly traced chain. A match
 * says that the history up to the pinned head is the same, not that the head is still unspent.
 */
export function pinVaultLineage(chain: readonly IndexedVaultOutput[]) {
    if (!chain.length) throw new Error("Empty vault lineage");
    const seen = new Set<string>();
    const pinned = Array.from(chain, (coin, i) => {
        const { txid, value } = coin;
        const link = incomingLink(chain[i - 1], coin);
        if (
            !link ||
            seen.has(txid) ||
            !isTransactionId(txid) ||
            !Number.isSafeInteger(value) ||
            value <= 0
        ) {
            throw new Error("Invalid vault lineage prefix");
        }
        seen.add(txid);
        return { txid, value, link };
    });
    return Object.freeze({
        version: 1 as const,
        headTxid: pinned[pinned.length - 1].txid,
        matchesPrefix(next: readonly IndexedVaultOutput[]): boolean {
            return pinned.every(({ txid, value, link }, i) => {
                const coin = next[i];
                return (
                    coin?.txid === txid &&
                    coin.value === value &&
                    incomingLink(next[i - 1], coin) === link
                );
            });
        },
    });
}
