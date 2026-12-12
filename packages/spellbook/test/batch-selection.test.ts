import { describe, expect, it } from "vitest";
import { selectWagerBatch, summarizeWagerBatch } from "../src/odds";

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

    it("rejects malformed candidate IDs, stake or exposure and invalid limits", () => {
        const limits = { maxOrders: 6, capacitySats: 100, exposureSats: 100 };
        const [candidate] = orders([[10, 11]]);
        for (const bad of [
            { ...candidate, id: "" },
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
