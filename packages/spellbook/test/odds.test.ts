import { describe, expect, it } from "vitest";
import { maxFixedOddsStake, quoteFixedOdds } from "../src/odds";

describe("fixed odds", () => {
    it("matches an exhaustive stake search including indivisible gross payouts", () => {
        for (const outcomes of [3, 10, 64])
            for (let wins = 1; wins <= outcomes; wins++) {
                for (const edgeBps of [0, 100, 999, 10000]) {
                    const odds = { outcomes, wins, edgeBps };
                    for (const budget of [0, 2, 31, 170]) {
                        let expected = 0;
                        for (let s = 1; s <= 111; s++) {
                            const payout = Math.floor(
                                (s * outcomes * (10000 - edgeBps)) / (10000 * wins),
                            );
                            if (payout > s && Math.max(s, payout - s) <= budget) expected = s;
                        }
                        expect(maxFixedOddsStake(odds, budget, 111)).toBe(expected);
                    }
                }
            }
    });
    it("returns a maximum whose rounded gross payment can be represented exactly", () => {
        for (const odds of [
            { outcomes: 2, wins: 1, edgeBps: 0 },
            { outcomes: 100, wins: 3, edgeBps: 75 },
            { outcomes: 64, wins: 63, edgeBps: 100 },
        ]) {
            const max = maxFixedOddsStake(odds, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
            expect(quoteFixedOdds(max, odds).payoutSats).toBeGreaterThan(max);
            expect(() => quoteFixedOdds(max + 1, odds)).toThrow("Unsafe payout");
        }
    });
    it("quotes the stake-inclusive payment without losing integer precision", () => {
        const odds = { outcomes: 100, wins: 3, edgeBps: 75 };
        expect(quoteFixedOdds(1000, odds)).toEqual({ payoutSats: 33083, exposureSats: 32083 });
        expect(() => quoteFixedOdds(Number.MAX_SAFE_INTEGER, odds)).toThrow("Unsafe payout");
        expect(() => maxFixedOddsStake({ ...odds, wins: 0 }, 5, 5)).toThrow("Invalid odds");
    });
});
