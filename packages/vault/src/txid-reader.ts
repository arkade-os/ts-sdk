import { isTransactionId } from "./outpoint";

export interface TxidBatchReader<T> {
    /** One row, or undefined if the provider has none. Never cached once it has settled. */
    (txid: string): Promise<T | undefined>;
    /** Every row in the order of `ids`, or an error if one is missing. */
    requireAll(ids: readonly string[]): Promise<T[]>;
}

const INVALID_ID = "Expected a lowercase 64-character transaction ID";

function validateIds(requested: string[]): void {
    if (!requested.every(isTransactionId)) throw new TypeError(INVALID_ID);
    if (new Set(requested).size !== requested.length) {
        throw new Error("Duplicate transaction ID");
    }
}

/**
 * Start up to 100 required reads next to `use`, and keep their rows for its lookups. Fails if a
 * required row is missing, even when `use` never asks for it, so keep side effects out of `use`.
 */
export async function withTxidPrefetch<T, R>(
    read: TxidBatchReader<T>,
    ids: readonly string[],
    use: (lookup: (txid: string) => Promise<T | undefined>) => Promise<R>,
): Promise<R> {
    if (ids.length > 100) throw new RangeError("Cannot prefetch more than 100 transactions");
    const requested = Array.from(ids);
    validateIds(requested);
    const retained = new Map(requested.map((id) => [id, read(id)]));
    async function verify() {
        return use((id) => retained.get(id) ?? read(id));
    }
    const required = Promise.all(retained.values()).then((rows) => {
        if (rows.includes(undefined)) throw new Error("Missing transaction in batch");
    });
    try {
        const [, result] = await Promise.all([required, verify()]);
        return result;
    } finally {
        retained.clear();
    }
}

type Pending<T> = {
    resolve: (value: T | undefined) => void;
    reject: (reason: unknown) => void;
};

/**
 * Join lookups made in the same tick into requests of at most `maxBatchSize` IDs, from 1 to 100,
 * with at most `maxConcurrentBatches` requests at a time, from 1 to 16. Concurrent lookups of one
 * ID share a request. A failed request rejects only its own IDs.
 */
export function createTxidBatchReader<T>(
    fetchBatch: (ids: string[]) => Promise<readonly T[]>,
    identify: (row: T) => string,
    maxBatchSize: number,
    maxConcurrentBatches = 4,
): TxidBatchReader<T> {
    if (!Number.isInteger(maxBatchSize) || maxBatchSize < 1 || maxBatchSize > 100) {
        throw new RangeError("Transaction batch size must be an integer from 1 to 100");
    }

    if (
        !Number.isInteger(maxConcurrentBatches) ||
        maxConcurrentBatches < 1 ||
        maxConcurrentBatches > 16
    ) {
        throw new RangeError("Concurrent transaction batches must be an integer from 1 to 16");
    }

    let active = 0;
    const queued = new Map<string, Pending<T>>();
    const pending = new Map<string, Promise<T | undefined>>();

    async function load(batch: [string, Pending<T>][]): Promise<void> {
        const ids = batch.map(([id]) => id);
        const expected = new Set(ids);
        try {
            const rows = new Map<string, T>();
            for (const row of await fetchBatch(ids)) {
                const id = identify(row);
                if (!expected.has(id)) throw new Error("Unrequested transaction in batch");
                if (rows.has(id)) throw new Error("Duplicate transaction in batch");
                rows.set(id, row);
            }
            for (const [id, request] of batch) request.resolve(rows.get(id));
        } catch (error) {
            for (const [, request] of batch) request.reject(error);
        } finally {
            for (const [id] of batch) pending.delete(id);
            active--;
            if (queued.size) queueMicrotask(flush);
        }
    }

    function flush(): void {
        while (queued.size && active < maxConcurrentBatches) {
            const batch: [string, Pending<T>][] = [];
            for (const entry of queued) {
                queued.delete(entry[0]);
                batch.push(entry);
                if (batch.length === maxBatchSize) break;
            }
            active++;
            void load(batch);
        }
    }

    function read(txid: string): Promise<T | undefined> {
        if (!isTransactionId(txid)) return Promise.reject(new TypeError(INVALID_ID));
        const existing = pending.get(txid);
        if (existing) return existing;
        const promise = new Promise<T | undefined>((resolve, reject) => {
            queued.set(txid, { resolve, reject });
        });
        pending.set(txid, promise);
        if (queued.size === 1) queueMicrotask(flush);
        return promise;
    }

    async function requireAll(ids: readonly string[]): Promise<T[]> {
        const requested = Array.from(ids);
        validateIds(requested);
        const rows: T[] = [];
        const window = maxBatchSize * maxConcurrentBatches;
        for (let i = 0; i < requested.length; i += window) {
            const group = await Promise.all(requested.slice(i, i + window).map(read));
            for (const row of group) {
                if (row === undefined) throw new Error("Missing transaction in batch");
                rows.push(row);
            }
        }
        return rows;
    }

    return Object.assign(read, { requireAll });
}
