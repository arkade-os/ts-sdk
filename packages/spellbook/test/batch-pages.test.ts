import { describe, expect, it, vi } from "vitest";
import { selectWagerBatch, selectWagerBatchFromPages } from "../src/odds";

function orders(stakes: readonly number[]) {
    return stakes.map((stakeSats, index) =>
        Object.freeze({ id: String(index), stakeSats, exposureSats: stakeSats }),
    );
}

const limits = { maxOrders: 3, capacitySats: 10, exposureSats: 10 };

describe("selectWagerBatchFromPages", () => {
    it("matches the in-memory selector and preserves object identity across page boundaries", async () => {
        for (const length of [0, 7, 37]) {
            for (let seed = 0; seed < 8; seed++) {
                const queue = Object.freeze(
                    orders(Array.from({ length }, (_, i) => 1 + ((i * 13 + seed * 3) % 17))).map(
                        (offer, i) =>
                            Object.freeze({
                                ...offer,
                                exposureSats: offer.stakeSats + ((i * 7 + seed) % 13),
                            }),
                    ),
                );
                for (const caps of [
                    limits,
                    { maxOrders: 6, capacitySats: 35, exposureSats: 42 },
                    { maxOrders: 6, capacitySats: 47, exposureSats: 61 },
                ]) {
                    const expected = selectWagerBatch(queue, caps);
                    for (const size of [1, 3, 16, 29]) {
                        const pages: (typeof queue)[] = [[]];
                        for (let i = 0; i < queue.length; i += size) {
                            pages.push(queue.slice(i, i + size));
                        }
                        const selected = await selectWagerBatchFromPages(pages, caps);
                        expect(selected).toHaveLength(expected.length);
                        selected.forEach((offer, i) => expect(offer).toBe(expected[i]));
                    }
                }
            }
        }
    });

    it("closes a live async iterator without requesting more pages after the ordered pass fills", async () => {
        const queue = orders([2, 3, 4]);
        const readTail = vi.fn();
        const cleanup = vi.fn();
        async function* pages() {
            try {
                yield queue.slice(0, 1);
                yield queue.slice(1);
                readTail();
                throw new Error("this page is unnecessary");
            } finally {
                cleanup();
            }
        }
        const selected = await selectWagerBatchFromPages(pages(), limits);
        selected.forEach((offer, i) => expect(offer).toBe(queue[i]));
        expect(selected).toHaveLength(3);
        expect(readTail).not.toHaveBeenCalled();
        expect(cleanup).toHaveBeenCalledTimes(1);
    });

    it("reads beyond a full optimized prefix so later offers can restore ordered priority", async () => {
        const queue = orders([1, 8, 2, 2, 1]);
        expect(selectWagerBatch(queue.slice(0, 4), limits)).toEqual([queue[0], queue[2], queue[3]]);
        async function* pages() {
            yield queue.slice(0, 4);
            yield queue.slice(4);
        }
        const selected = await selectWagerBatchFromPages(pages(), limits);
        expect(selected).toEqual([queue[0], queue[1], queue[4]]);
    });

    it("validates limits before opening the iterator", async () => {
        const open = vi.fn(function* () {
            yield orders([1]);
        });
        await expect(
            selectWagerBatchFromPages({ [Symbol.iterator]: open }, { ...limits, maxOrders: 0 }),
        ).rejects.toThrow();
        expect(open).not.toHaveBeenCalled();
    });

    it("rejects duplicate IDs across pages read before the ordered pass fills", async () => {
        const [offer] = orders([1]);
        await expect(selectWagerBatchFromPages([[offer], [{ ...offer }]], limits)).rejects.toThrow(
            /distinct|duplicate|unique/i,
        );
    });

    it("propagates read failures before the ordered pass fills", async () => {
        const failure = new Error("could not load next page");
        async function* pages() {
            yield orders([1]);
            throw failure;
        }
        await expect(selectWagerBatchFromPages(pages(), limits)).rejects.toBe(failure);
    });
});
