import { describe, expect, it, vi } from "vitest";
import { selectWagerBatch, selectWagerBatchFromPages, summarizeWagerBatch } from "../src";

type Order = { id: string; stakeSats: number; exposureSats: number };
type Limits = { maxOrders: number; capacitySats: number; exposureSats: number };

function orders(amounts: readonly (readonly [number, number])[]): Order[] {
    return amounts.map(([stakeSats, exposureSats], index) => ({
        id: String(index),
        stakeSats,
        exposureSats,
    }));
}

function fits(batch: readonly Order[], limits: Limits): boolean {
    return (
        batch.length <= limits.maxOrders &&
        batch.reduce((sum, order) => sum + order.stakeSats, 0) <= limits.capacitySats &&
        batch.reduce((sum, order) => sum + order.exposureSats, 0) <= limits.exposureSats
    );
}

function exact(candidates: readonly Order[], limits: Limits): Order[] {
    const oldest = candidates.find((candidate) => fits([candidate], limits));
    if (!oldest) return [];
    let best: Order[] = [];
    // Enumerate all subsets. The oldest candidate occupies the highest bit
    // so descending masks visit earlier queue positions first.
    for (let mask = (1 << candidates.length) - 1; mask > 0; mask--) {
        const batch = candidates.filter(
            (_, index) => mask & (1 << (candidates.length - 1 - index)),
        );
        if (batch.length > best.length && batch.includes(oldest) && fits(batch, limits)) {
            best = batch;
        }
    }
    return best;
}

describe("selectWagerBatch", () => {
    it("keeps the oldest bet while filling six slots around a large exposure", () => {
        const small = [1_000, 1_000] as const;
        const queue = orders([small, [1_900, 118_484], small, small, small, small, small]);
        const limits = { maxOrders: 6, capacitySats: 400_000, exposureSats: 120_000 };
        expect(selectWagerBatch(queue, limits)).toEqual([queue[0], ...queue.slice(2)]);
    });

    it("matches an exhaustive subset search across short queues and both limits", () => {
        for (let seed = 0; seed < 80; seed++) {
            const queue = orders(
                Array.from({ length: 1 + (seed % 8) }, (_, index) => {
                    const stake = 1 + ((seed * (index + 2) + index * 3) % 11);
                    return [stake, stake + ((seed + index * 5) % 19)];
                }),
            );
            for (const maxOrders of [1, 3, 6]) {
                for (const capacitySats of [0, 5, 16, 36]) {
                    for (const exposureSats of [3, 15, 41]) {
                        const limits = { maxOrders, capacitySats, exposureSats };
                        expect(selectWagerBatch(queue, limits)).toEqual(exact(queue, limits));
                    }
                }
            }
        }
    });

    it("preserves candidate identity and queue order without mutating its input", () => {
        const queue = Object.freeze(
            orders([
                [31, 31],
                [5, 8],
                [5, 8],
                [1, 30],
            ]).map((candidate) => Object.freeze(candidate)),
        );
        const result = selectWagerBatch(queue, {
            maxOrders: 2,
            capacitySats: 10,
            exposureSats: 16,
        });
        expect(result).toHaveLength(2);
        expect(result[0]).toBe(queue[1]);
        expect(result[1]).toBe(queue[2]);
        expect(queue.map((candidate) => candidate.id)).toEqual(["0", "1", "2", "3"]);
    });

    it("never admits fewer tickets than queue-order greedy selection on a longer queue", () => {
        for (let seed = 0; seed < 12; seed++) {
            const queue = orders(
                Array.from({ length: 32 }, (_, index) => {
                    const stake = 1 + ((index + 3 * seed) % 13);
                    return [stake, stake + ((index * 7 + seed) % 28)];
                }),
            );
            const limits = { maxOrders: 6, capacitySats: 18 + seed, exposureSats: 53 + seed };
            const greedy: Order[] = [];
            for (const candidate of queue) {
                if (fits([...greedy, candidate], limits)) greedy.push(candidate);
            }
            const batch = selectWagerBatch(queue, limits);
            expect(batch.length).toBeGreaterThanOrEqual(greedy.length);
            expect(fits(batch, limits)).toBe(true);
            expect(batch[0]).toBe(greedy[0]);
            expect(queue.filter((candidate) => batch.includes(candidate))).toEqual(batch);
        }
    });

    const select = (stakes: number[], maxOrders: number, sats: number) =>
        selectWagerBatch(plainOrders(stakes), {
            maxOrders,
            capacitySats: sats,
            exposureSats: sats,
        }).map(({ id }) => Number(id));

    it("searches the first 16 eligible offers and fills the rest in queue order", () => {
        // A stake of 10 is eligible, but never fits next to the oldest offer.
        const waiting = (count: number) => Array<number>(count).fill(10);
        expect(select([1, 8, ...waiting(12), 2, 2], 3, 10)).toEqual([0, 14, 15]);
        expect(select([1, 8, ...waiting(13), 2, 2], 3, 10)).toEqual([0, 1]);
        expect(select([1, 8, 2, 2, ...waiting(12), 2], 3, 10)).toEqual([0, 2, 3]);
        expect(select([1, 8, 2, 2, ...waiting(12), 2], 4, 10)).toEqual([0, 2, 3, 16]);
    });

    it("prefers earlier offers when two batches have the same size", () => {
        expect(select([1, 8, 5, 4, 3, 3, 3], 3, 10)).toEqual([0, 2, 3]);
        const queue = [10, 70, 30, 30, 30, ...Array<number>(11).fill(100)];
        expect(select([...queue, 10, 10], 7, 100)).toEqual([0, 1, 16, 17]);
        expect(select([...queue, 5, 5, 5, 5], 7, 100)).toEqual([0, 1, 16, 17, 18, 19]);
    });

    it("skips an offer above either limit when it looks for the oldest eligible one", () => {
        const limits = { maxOrders: 3, capacitySats: 10, exposureSats: 20 };
        for (const first of [[11, 12] as const, [5, 21] as const]) {
            const queue = orders([first, [1, 1], [8, 8], [2, 2], [2, 2]]);
            expect(selectWagerBatch(queue, limits)).toEqual([queue[1], queue[3], queue[4]]);
        }
    });

    it("rejects malformed candidate IDs, stake or exposure and invalid limits", () => {
        const limits = { maxOrders: 6, capacitySats: 100, exposureSats: 100 };
        const [candidate] = orders([[10, 11]]);
        for (const bad of [
            { ...candidate, id: "" },
            { ...candidate, id: 7 as never },
            { ...candidate, stakeSats: 0 },
            { ...candidate, stakeSats: 9.5 },
            { ...candidate, exposureSats: 9 },
            { ...candidate, exposureSats: Number.MAX_SAFE_INTEGER + 1 },
        ]) {
            expect(() => selectWagerBatch([bad], limits)).toThrow();
        }
        expect(() => selectWagerBatch([candidate, { ...candidate }], limits)).toThrow();
        for (const bad of [
            { ...limits, maxOrders: 0 },
            { ...limits, maxOrders: Number.POSITIVE_INFINITY },
            { ...limits, capacitySats: -1 },
            { ...limits, capacitySats: NaN },
            { ...limits, exposureSats: -1 },
            { ...limits, exposureSats: 1.5 },
        ]) {
            expect(() => selectWagerBatch([candidate], bad)).toThrow();
        }
    });
});

describe("summarizeWagerBatch", () => {
    const evenOdds = { stakeSats: 500, payoutSats: 990 };
    const highMultiplier = { stakeSats: 500, payoutSats: 31_680 };
    const limits = { maxOrders: 2, capacitySats: 1_000, exposureSats: 31_680 };

    it("keeps the conservative reserve separate from the maximum pool loss", () => {
        expect(summarizeWagerBatch([evenOdds], limits)).toEqual({
            count: 1,
            stakeSats: 500,
            maxPayoutSats: 990,
            maxLossSats: 490,
            exposureSats: 500,
        });
    });

    it("sums mixed payouts and accepts each limit at equality", () => {
        expect(summarizeWagerBatch([evenOdds, highMultiplier], limits)).toEqual({
            count: 2,
            stakeSats: 1_000,
            maxPayoutSats: 32_670,
            maxLossSats: 31_670,
            exposureSats: 31_680,
        });
    });

    it("rejects empty or oversized batches and excess stake or exposure", () => {
        const tickets = [evenOdds, highMultiplier];
        expect(() => summarizeWagerBatch([], limits)).toThrow(/batch size/);
        expect(() => summarizeWagerBatch(tickets, { ...limits, maxOrders: 1 })).toThrow(
            /batch size/,
        );
        expect(() => summarizeWagerBatch(tickets, { ...limits, capacitySats: 999 })).toThrow(
            /stake capacity/,
        );
        expect(() => summarizeWagerBatch(tickets, { ...limits, exposureSats: 31_679 })).toThrow(
            /exposure budget/,
        );
    });

    it("rejects invalid limits, stake and payout", () => {
        for (const bad of [
            { ...limits, maxOrders: 0 },
            { ...limits, maxOrders: Number.POSITIVE_INFINITY },
            { ...limits, capacitySats: -1 },
            { ...limits, capacitySats: NaN },
            { ...limits, exposureSats: -1 },
            { ...limits, exposureSats: 1.5 },
        ]) {
            expect(() => summarizeWagerBatch([evenOdds], bad)).toThrow(/batch limits/);
        }
        for (const stakeSats of [-1, 0, 500.5, Number.MAX_SAFE_INTEGER + 1]) {
            expect(() => summarizeWagerBatch([{ ...evenOdds, stakeSats }], limits)).toThrow(
                /Invalid stake/,
            );
        }
        for (const payoutSats of [-1, 499, 500, 989.5, Number.MAX_SAFE_INTEGER + 1]) {
            expect(() => summarizeWagerBatch([{ ...evenOdds, payoutSats }], limits)).toThrow(
                /winning payout/,
            );
        }
    });

    it("rejects an unsafe gross sum even when stake and exposure fit", () => {
        const payoutSats = Number.MAX_SAFE_INTEGER;
        const large = { stakeSats: 2, payoutSats };
        const small = { stakeSats: 1, payoutSats: 2 };
        expect(() =>
            summarizeWagerBatch([large, small], { ...limits, exposureSats: payoutSats }),
        ).toThrow(/Unsafe batch payout/);
    });
});

function plainOrders(stakes: readonly number[]) {
    return stakes.map((stakeSats, index) =>
        Object.freeze({ id: String(index), stakeSats, exposureSats: stakeSats }),
    );
}

describe("selectWagerBatchFromPages", () => {
    const limits = { maxOrders: 3, capacitySats: 10, exposureSats: 10 };

    it("matches the in-memory selector and preserves object identity across page boundaries", async () => {
        for (const length of [0, 7, 37]) {
            for (let seed = 0; seed < 8; seed++) {
                const queue = Object.freeze(
                    plainOrders(
                        Array.from({ length }, (_, i) => 1 + ((i * 13 + seed * 3) % 17)),
                    ).map((offer, i) =>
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
        const queue = plainOrders([2, 3, 4]);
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
        const queue = plainOrders([1, 8, 2, 2, 1]);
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
            yield plainOrders([1]);
        });
        await expect(
            selectWagerBatchFromPages({ [Symbol.iterator]: open }, { ...limits, maxOrders: 0 }),
        ).rejects.toThrow();
        expect(open).not.toHaveBeenCalled();
    });

    it("rejects duplicate IDs across pages read before the ordered pass fills", async () => {
        const [offer] = plainOrders([1]);
        await expect(selectWagerBatchFromPages([[offer], [{ ...offer }]], limits)).rejects.toThrow(
            /distinct|duplicate|unique/i,
        );
    });

    it("propagates read failures before the ordered pass fills", async () => {
        const failure = new Error("could not load next page");
        async function* pages() {
            yield plainOrders([1]);
            throw failure;
        }
        await expect(selectWagerBatchFromPages(pages(), limits)).rejects.toBe(failure);
    });
});
