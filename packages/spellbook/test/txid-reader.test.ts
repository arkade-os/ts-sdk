import { describe, expect, it, vi } from "vitest";
import { createTxidBatchReader } from "../src/beacon-order";

type Row = { id: string; spent?: boolean };
type FetchBatch = (ids: string[]) => Promise<readonly Row[]>;

const a = "a".repeat(64);
const b = "b".repeat(64);
const c = "c".repeat(64);
const identify = (row: Row) => row.id;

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
});
