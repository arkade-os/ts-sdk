import { describe, expect, it, vi } from "vitest";
import { createTxidBatchReader } from "../src/beacon-order";
import { withTxidPrefetch } from "../src/txid-reader";

type Row = { id: string; spent?: boolean };
type FetchBatch = (ids: string[]) => Promise<readonly Row[]>;

const a = "a".repeat(64);
const b = "b".repeat(64);
const c = "c".repeat(64);
const identify = (row: Row) => row.id;

function deferredBatches() {
    const batches: {
        resolve: (rows: readonly Row[]) => void;
        reject: (reason: unknown) => void;
    }[] = [];
    const fetchBatch = vi.fn<FetchBatch>(
        () =>
            new Promise((resolve, reject) => {
                batches.push({ resolve, reject });
            }),
    );
    return { batches, fetchBatch };
}

describe("createTxidBatchReader", () => {
    it("bounds batched reads and maps responses by ID across missing and reversed rows", async () => {
        const fetchBatch = vi.fn<FetchBatch>().mockImplementation(async (ids) =>
            ids
                .filter((id) => id !== c)
                .reverse()
                .map((id) => ({ id })),
        );
        const read = createTxidBatchReader(fetchBatch, identify, 2);

        const result = await Promise.all([read(a), read(b), read(c)]);

        expect(fetchBatch.mock.calls).toEqual([[[a, b]], [[c]]]);
        expect(result).toEqual([{ id: a }, { id: b }, undefined]);
    });

    it("shares queued and in-flight duplicates without caching the result", async () => {
        const fetchBatch = vi.fn<FetchBatch>();
        let complete!: (rows: Row[]) => void;
        fetchBatch
            .mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        complete = resolve;
                    }),
            )
            .mockResolvedValueOnce([{ id: a, spent: true }]);
        const read = createTxidBatchReader(fetchBatch, identify, 12);

        const first = read(a);
        expect(read(a)).toBe(first);
        await Promise.resolve();
        expect(read(a)).toBe(first);
        complete([{ id: a, spent: false }]);
        await expect(first).resolves.toEqual({ id: a, spent: false });
        await expect(read(a)).resolves.toEqual({ id: a, spent: true });
        expect(fetchBatch.mock.calls).toEqual([[[a]], [[a]]]);
    });

    it("schedules requests made synchronously inside a provider call", async () => {
        const fetchBatch = vi.fn<FetchBatch>();
        const read = createTxidBatchReader(fetchBatch, identify, 12);
        let nested: Promise<Row | undefined> | undefined;
        fetchBatch.mockImplementation(async (ids) => {
            if (ids.includes(a)) nested = read(b);
            return ids.map((id) => ({ id }));
        });

        await expect(read(a)).resolves.toEqual({ id: a });
        expect(nested).toBeDefined();
        await expect(nested).resolves.toEqual({ id: b });
        expect(fetchBatch.mock.calls).toEqual([[[a]], [[b]]]);
    });

    it("allows retries after a missing row or a provider failure", async () => {
        const failure = new Error("Indexer unavailable");
        const fetchBatch = vi
            .fn<FetchBatch>()
            .mockResolvedValueOnce([])
            .mockRejectedValueOnce(failure)
            .mockResolvedValueOnce([{ id: a }]);
        const read = createTxidBatchReader(fetchBatch, identify, 12);

        await expect(read(a)).resolves.toBeUndefined();
        await expect(read(a)).rejects.toBe(failure);
        await expect(read(a)).resolves.toEqual({ id: a });
        expect(fetchBatch).toHaveBeenCalledTimes(3);
    });

    it.each([
        ["explicit", 2, 2],
        ["default", undefined, 4],
    ] as const)(
        "limits concurrent batches with the %s limit",
        async (_label, configured, limit) => {
            const { batches, fetchBatch } = deferredBatches();
            const read = createTxidBatchReader(fetchBatch, identify, 1, configured);
            const ids = Array.from({ length: limit + 3 }, (_, i) => i.toString(16).repeat(64));
            const requests = ids.slice(0, limit + 2).map(read);
            await Promise.resolve();
            expect(fetchBatch.mock.calls).toEqual(ids.slice(0, limit).map((id) => [[id]]));

            requests.push(read(ids[limit + 2]));
            await Promise.resolve();
            expect(read(ids[limit])).toBe(requests[limit]);
            expect(fetchBatch).toHaveBeenCalledTimes(limit);

            // The first batch can stay unresolved while a later completion advances the queue.
            batches[1].resolve([{ id: ids[1] }]);
            await expect(requests[1]).resolves.toEqual({ id: ids[1] });
            await Promise.resolve();
            expect(fetchBatch).toHaveBeenCalledTimes(limit + 1);
            expect(fetchBatch).toHaveBeenLastCalledWith([ids[limit]]);
            batches[limit].resolve([{ id: ids[limit] }]);
            await expect(requests[limit]).resolves.toEqual({ id: ids[limit] });
            await Promise.resolve();
            expect(fetchBatch).toHaveBeenCalledTimes(limit + 2);
            expect(fetchBatch).toHaveBeenLastCalledWith([ids[limit + 1]]);

            for (const [index, batch] of batches.entries()) batch.resolve([{ id: ids[index] }]);
            await Promise.all(requests.slice(0, limit + 2));
            await Promise.resolve();
            expect(fetchBatch).toHaveBeenLastCalledWith([ids[limit + 2]]);
            batches[limit + 2].resolve([{ id: ids[limit + 2] }]);
            expect(await Promise.all(requests)).toEqual(ids.map((id) => ({ id })));
        },
    );

    it.each(["provider rejection", "invalid rows"])(
        "frees a slot and allows retries after %s",
        async (failure) => {
            const { batches, fetchBatch } = deferredBatches();
            const read = createTxidBatchReader(fetchBatch, identify, 1, 1);
            const first = read(a);
            const outcome = expect(first).rejects.toThrow(
                failure === "provider rejection" ? "offline" : "Unrequested",
            );
            const queued = read(b);
            await Promise.resolve();
            expect(fetchBatch).toHaveBeenCalledExactlyOnceWith([a]);

            if (failure === "provider rejection") batches[0].reject(new Error("offline"));
            else batches[0].resolve([{ id: c }]);
            await outcome;
            const retry = read(a);
            expect(retry).not.toBe(first);
            await Promise.resolve();
            expect(fetchBatch.mock.calls).toEqual([[[a]], [[b]]]);

            batches[1].resolve([{ id: b }]);
            await expect(queued).resolves.toEqual({ id: b });
            await Promise.resolve();
            expect(fetchBatch.mock.calls).toEqual([[[a]], [[b]], [[a]]]);
            batches[2].resolve([{ id: a }]);
            await expect(retry).resolves.toEqual({ id: a });
        },
    );

    it.each([
        ["Duplicate", [{ id: a }, { id: a }]],
        ["Unrequested", [{ id: a }, { id: c }]],
    ] as const)("rejects an entire batch with %s result rows", async (message, malformed) => {
        const fetchBatch = vi
            .fn<FetchBatch>()
            .mockResolvedValueOnce(malformed)
            .mockResolvedValueOnce([{ id: c }]);
        const read = createTxidBatchReader(fetchBatch, identify, 2);

        const result = await Promise.allSettled([read(a), read(b), read(c)]);

        expect(result).toEqual([
            {
                status: "rejected",
                reason: expect.objectContaining({ message: expect.stringContaining(message) }),
            },
            {
                status: "rejected",
                reason: expect.objectContaining({ message: expect.stringContaining(message) }),
            },
            { status: "fulfilled", value: { id: c } },
        ]);
    });

    it("rejects malformed IDs before calling the provider and checks the batch size", async () => {
        const fetchBatch = vi.fn<FetchBatch>();
        for (const bound of [0, -1, 1.5, 101, Infinity, NaN]) {
            expect(() => createTxidBatchReader(fetchBatch, identify, bound)).toThrow(RangeError);
        }
        const read = createTxidBatchReader(fetchBatch, identify, 100);
        for (const id of ["", a + "0", a.toUpperCase(), "g".repeat(64), a.slice(1) + "\n"]) {
            await expect(read(id)).rejects.toThrow(TypeError);
        }
        expect(fetchBatch).not.toHaveBeenCalled();
    });

    it("validates the concurrent batch limit separately from the batch size", () => {
        const fetchBatch = vi.fn<FetchBatch>();
        for (const limit of [0, -1, 1.5, 17, Infinity, NaN]) {
            expect(() => createTxidBatchReader(fetchBatch, identify, 1, limit)).toThrow(RangeError);
        }
        for (const limit of [1, 16, undefined]) {
            expect(() => createTxidBatchReader(fetchBatch, identify, 1, limit)).not.toThrow();
        }
        expect(fetchBatch).not.toHaveBeenCalled();
    });
});

describe("createTxidBatchReader.requireAll", () => {
    it("waits for the whole window and shares pending IDs with individual reads", async () => {
        const { batches, fetchBatch } = deferredBatches();
        const read = createTxidBatchReader(fetchBatch, identify, 2, 2);
        const d = "d".repeat(64);
        const e = "e".repeat(64);
        const ids = [a, b, c, d, e];
        const all = read.requireAll(ids);
        const shared = read(c);
        ids[4] = "f".repeat(64);
        await Promise.resolve();
        expect(fetchBatch.mock.calls).toEqual([[[a, b]], [[c, d]]]);

        batches[1].resolve([{ id: d }, { id: c }]);
        await expect(shared).resolves.toEqual({ id: c });
        expect(fetchBatch).toHaveBeenCalledTimes(2);
        batches[0].resolve([{ id: b }, { id: a }]);
        await vi.waitFor(() => expect(fetchBatch).toHaveBeenLastCalledWith([e]));
        batches[2].resolve([{ id: e }]);
        await expect(all).resolves.toEqual([a, b, c, d, e].map((id) => ({ id })));
    });

    it("validates the whole ID list before fetching and accepts empty input", async () => {
        const fetchBatch = vi.fn<FetchBatch>();
        const read = createTxidBatchReader(fetchBatch, identify, 1, 1);
        await expect(read.requireAll([a, "invalid"])).rejects.toThrow(TypeError);
        await expect(read.requireAll([a, b, a])).rejects.toThrow(/duplicate/i);
        await expect(read.requireAll([])).resolves.toEqual([]);
        expect(fetchBatch).not.toHaveBeenCalled();
    });

    it("stops on a missing row and starts fresh when retried", async () => {
        const fetchBatch = vi
            .fn<FetchBatch>(async (ids) => ids.map((id) => ({ id })))
            .mockResolvedValueOnce([{ id: a }]);
        const read = createTxidBatchReader(fetchBatch, identify, 2, 1);
        await expect(read.requireAll([a, b, c])).rejects.toThrow(/missing transaction/i);
        expect(fetchBatch).toHaveBeenCalledExactlyOnceWith([a, b]);
        await expect(read.requireAll([a, b, c])).resolves.toEqual([a, b, c].map((id) => ({ id })));
        expect(fetchBatch.mock.calls).toEqual([[[a, b]], [[a, b]], [[c]]]);
    });
});

describe("withTxidPrefetch", () => {
    it("starts all requested reads alongside the callback and shares the current batch", async () => {
        const { batches, fetchBatch } = deferredBatches();
        const read = createTxidBatchReader(fetchBatch, identify, 12);
        const use = vi.fn(async (lookup: (id: string) => Promise<Row | undefined>) => {
            expect(await lookup(a)).toEqual({ id: a, spent: false });
            expect(await lookup(c)).toEqual({ id: c, spent: true });
            expect(await lookup(a)).toEqual({ id: a, spent: false });
            return lookup;
        });
        const prefetch = withTxidPrefetch(read, [a, b], use);
        const shared = read(b);
        await Promise.resolve();
        expect(use).toHaveBeenCalledOnce();
        expect(fetchBatch).toHaveBeenCalledExactlyOnceWith([a, b]);
        fetchBatch.mockImplementation(async (ids) => ids.map((id) => ({ id, spent: true })));
        batches[0].resolve([{ id: b }, { id: a, spent: false }]);

        await expect(shared).resolves.toEqual({ id: b });
        const lookup = await prefetch;
        expect(fetchBatch.mock.calls).toEqual([[[a, b]], [[c]]]);
        await expect(lookup(a)).resolves.toEqual({ id: a, spent: true });
        await expect(withTxidPrefetch(read, [a], (next) => next(a))).resolves.toEqual({
            id: a,
            spent: true,
        });
        expect(fetchBatch.mock.calls).toEqual([[[a, b]], [[c]], [[a]], [[a]]]);
    });

    it("validates the full list before starting provider reads or the callback", async () => {
        const fetchBatch = vi.fn<FetchBatch>();
        const read = createTxidBatchReader(fetchBatch, identify, 12);
        const use = vi.fn(async () => {});
        const oversized = Array.from({ length: 101 }, (_, i) => i.toString(16).padStart(64, "0"));
        await expect(withTxidPrefetch(read, [a, b.toUpperCase()], use)).rejects.toThrow();
        await expect(withTxidPrefetch(read, [a, b, a], use)).rejects.toThrow();
        await expect(withTxidPrefetch(read, oversized, use)).rejects.toThrow();
        expect(fetchBatch).not.toHaveBeenCalled();
        expect(use).not.toHaveBeenCalled();
    });

    it("requires all selected rows even when the callback never uses the lookup", async () => {
        const failure = new Error("Indexer unavailable");
        const fetchBatch = vi
            .fn<FetchBatch>()
            .mockResolvedValueOnce([{ id: a }])
            .mockRejectedValueOnce(failure)
            .mockResolvedValueOnce([{ id: a, spent: true }, { id: b }]);
        const read = createTxidBatchReader(fetchBatch, identify, 12);
        const use = async () => "done";

        await expect(withTxidPrefetch(read, [a, b], use)).rejects.toThrow(/missing/i);
        await expect(withTxidPrefetch(read, [a, b], use)).rejects.toBe(failure);
        await expect(withTxidPrefetch(read, [a, b], use)).resolves.toBe("done");
        expect(fetchBatch.mock.calls).toEqual([[[a, b]], [[a, b]], [[a, b]]]);
    });

    it("isolates providers and clears the lookup when the callback rejects", async () => {
        const failure = new Error("Verification failed");
        const firstProvider = vi
            .fn<FetchBatch>()
            .mockResolvedValueOnce([{ id: a, spent: false }])
            .mockResolvedValueOnce([{ id: a, spent: true }]);
        const otherProvider = vi.fn<FetchBatch>().mockResolvedValue([{ id: a, spent: true }]);
        const first = createTxidBatchReader(firstProvider, identify, 12);
        const other = createTxidBatchReader(otherProvider, identify, 12);
        let leakedLookup!: (id: string) => Promise<Row | undefined>;

        const unsuccessful = withTxidPrefetch(first, [a], async (lookup) => {
            leakedLookup = lookup;
            expect(await lookup(a)).toEqual({ id: a, spent: false });
            throw failure;
        });
        const independent = withTxidPrefetch(other, [a], (lookup) => lookup(a));
        await Promise.all([
            expect(unsuccessful).rejects.toBe(failure),
            expect(independent).resolves.toEqual({ id: a, spent: true }),
        ]);
        await expect(leakedLookup(a)).resolves.toEqual({ id: a, spent: true });
        expect(firstProvider.mock.calls).toEqual([[[a]], [[a]]]);
        expect(otherProvider).toHaveBeenCalledExactlyOnceWith([a]);
    });
});
