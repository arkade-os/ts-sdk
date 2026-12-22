import { describe, expect, it } from "vitest";
import { fixedOddsEquityRange, maxFixedOddsStake, minFixedOddsWins, quoteFixedOdds } from "../src";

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
        expect(quoteFixedOdds(1000, { outcomes: 2, wins: 1, edgeBps: 100 })).toEqual({
            payoutSats: 1980,
            exposureSats: 1000,
        });
        expect(() => quoteFixedOdds(Number.MAX_SAFE_INTEGER, odds)).toThrow("Unsafe payout");
        expect(() => maxFixedOddsStake({ ...odds, wins: 0 }, 5, 5)).toThrow("Invalid odds");
    });
});

describe("fixedOddsEquityRange", () => {
    it("includes the exact equity limits of a 500-sat Lottery ticket", () => {
        const lottery = { outcomes: 64, wins: 1, edgeBps: 100 };
        expect(fixedOddsEquityRange(500, lottery, 2000, 1_000_000)).toEqual({
            minEquitySats: 155_900,
            maxEquitySats: 999_500,
        });
        expect(fixedOddsEquityRange(500, lottery, 2000, 156_400)).toEqual({
            minEquitySats: 155_900,
            maxEquitySats: 155_900,
        });
        expect(fixedOddsEquityRange(500, lottery, 2000, 156_399)).toBeUndefined();
    });

    it("matches an exhaustive equity search for rounded payouts and exposure", () => {
        for (const outcomes of [2, 4, 7])
            for (let wins = 1; wins <= outcomes; wins++)
                for (const edgeBps of [0, 100, 3333, 10000])
                    for (const exposureBps of [0, 2000, 3333, 10000])
                        for (const maxEquity of [0n, 8n, 19n, 37n])
                            for (let stake = 1n; stake <= 8n; stake++) {
                                const payout =
                                    (stake * BigInt(outcomes) * BigInt(10000 - edgeBps)) /
                                    BigInt(10000 * wins);
                                const eligible: number[] = [];
                                for (let equity = 0n; equity <= maxEquity; equity++) {
                                    const budget = (equity * BigInt(exposureBps)) / 10000n;
                                    if (
                                        payout > stake &&
                                        stake <= budget &&
                                        payout - stake <= budget &&
                                        equity + stake <= maxEquity
                                    ) {
                                        eligible.push(Number(equity));
                                    }
                                }
                                expect(
                                    fixedOddsEquityRange(
                                        Number(stake),
                                        { outcomes, wins, edgeBps },
                                        exposureBps,
                                        Number(maxEquity),
                                    ),
                                ).toEqual(
                                    eligible.length
                                        ? {
                                              minEquitySats: eligible[0],
                                              maxEquitySats: eligible.at(-1),
                                          }
                                        : undefined,
                                );
                            }
    });
});

describe("minFixedOddsWins", () => {
    it("matches an exhaustive odds search for both sides of the payout limit", () => {
        for (const outcomes of [2, 5, 9])
            for (const edgeBps of [0, 100, 3333, 10000])
                for (const budget of [0n, 1n, 4n, 8n, 25n])
                    for (const capacity of [0n, 1n, 5n, 30n])
                        for (let stake = 1n; stake <= 8n; stake++) {
                            let expected: number | undefined;
                            for (let wins = 1; wins <= outcomes; wins++) {
                                const payout =
                                    (stake * BigInt(outcomes) * BigInt(10000 - edgeBps)) /
                                    BigInt(10000 * wins);
                                if (
                                    payout > stake &&
                                    stake <= capacity &&
                                    stake <= budget &&
                                    payout - stake <= budget
                                ) {
                                    expected = wins;
                                    break;
                                }
                            }
                            expect(
                                minFixedOddsWins(
                                    Number(stake),
                                    { outcomes, edgeBps },
                                    Number(budget),
                                    Number(capacity),
                                ),
                            ).toBe(expected);
                        }
    });
});

describe("fixed-odds inverse input limits", () => {
    const odds = { outcomes: 2, wins: 1, edgeBps: 0 };
    const max = Number.MAX_SAFE_INTEGER;

    it("excludes unsafe payouts and handles safe limits without precision loss", () => {
        const stake = Math.floor(max / 2);
        expect(fixedOddsEquityRange(stake, odds, 10000, max)).toEqual({
            minEquitySats: stake,
            maxEquitySats: stake + 1,
        });
        expect(fixedOddsEquityRange(stake + 1, odds, 10000, max)).toBeUndefined();
        expect(fixedOddsEquityRange(1, { ...odds, outcomes: max }, 10000, max)).toEqual({
            minEquitySats: max - 1,
            maxEquitySats: max - 1,
        });
        expect(minFixedOddsWins(stake + 1, odds, max, max)).toBeUndefined();
        expect(minFixedOddsWins(max - 2, { outcomes: max, edgeBps: 0 }, max, max)).toBe(max - 2);
    });

    it("rejects fractional, negative and unsafe limits", () => {
        // BigInt throws a RangeError of its own, so match our message.
        const rejects = (...calls: (() => unknown)[]) => {
            for (const call of calls) expect(call).toThrow(/^Invalid/);
        };
        for (const invalid of [-1, 0.5, max + 1, Infinity, NaN]) {
            rejects(
                () => fixedOddsEquityRange(invalid, odds, 2000, 100),
                () => fixedOddsEquityRange(1, odds, 2000, invalid),
                () => minFixedOddsWins(invalid, odds, 100, 100),
                () => minFixedOddsWins(1, odds, invalid, 100),
                () => minFixedOddsWins(1, odds, 100, invalid),
                () => maxFixedOddsStake(odds, invalid, 100),
                () => maxFixedOddsStake(odds, 100, invalid),
                () => quoteFixedOdds(invalid, odds),
                () => quoteFixedOdds(1, { ...odds, wins: invalid }),
                () => quoteFixedOdds(1, { ...odds, outcomes: invalid }),
            );
        }
        for (const invalid of [-1, 0.5, 10001]) {
            rejects(
                () => fixedOddsEquityRange(1, odds, invalid, 100),
                () => fixedOddsEquityRange(1, { ...odds, edgeBps: invalid }, 2000, 100),
                () => minFixedOddsWins(1, { ...odds, edgeBps: invalid }, 100, 100),
            );
        }
        rejects(
            () => fixedOddsEquityRange(1, { ...odds, wins: 0 }, 2000, 100),
            () => minFixedOddsWins(1, { ...odds, outcomes: 0 }, 100, 100),
            () => fixedOddsEquityRange(0, odds, 2000, 100),
            () => minFixedOddsWins(0, odds, 100, 100),
        );
    });
});
