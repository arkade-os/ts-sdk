type Pending<T> = {
    resolve: (value: T | undefined) => void;
    reject: (reason: unknown) => void;
};

/** Groups concurrent lookups and shares outstanding reads without caching finished results. */
export function createTxidBatchReader<T>(
    fetchBatch: (ids: string[]) => Promise<readonly T[]>,
    identify: (row: T) => string,
    maxBatchSize: number,
): (txid: string) => Promise<T | undefined> {
    if (!Number.isInteger(maxBatchSize) || maxBatchSize < 1 || maxBatchSize > 100) {
        throw new RangeError("Transaction batch size must be an integer from 1 to 100");
    }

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
        }
    }

    function flush(): void {
        const requests = Array.from(queued);
        queued.clear();
        for (let start = 0; start < requests.length; start += maxBatchSize) {
            void load(requests.slice(start, start + maxBatchSize));
        }
    }

    return (txid) => {
        if (typeof txid !== "string" || txid.length !== 64 || !/^[a-f0-9]+$/.test(txid)) {
            return Promise.reject(
                new TypeError("Expected a lowercase 64-character transaction ID"),
            );
        }
        const existing = pending.get(txid);
        if (existing) return existing;
        const promise = new Promise<T | undefined>((resolve, reject) => {
            queued.set(txid, { resolve, reject });
        });
        pending.set(txid, promise);
        if (queued.size === 1) queueMicrotask(flush);
        return promise;
    };
}
