import { describe, expect, it } from "vitest";
import {
    quoteVaultDeposit,
    quoteVaultPosition,
    quoteVaultWithdrawal,
    validateTokenVaultFees,
    vaultBalance,
    vaultProRata,
    vaultSharePerformance,
} from "../src";

it("keeps senior shortfalls, zero residual and rounding exact across large units", () => {
    const result = vaultBalance(900n, 1000n);
    expect(result).toEqual({ equity: -100n, residual: 0n, shortfall: 100n });
    expect(vaultProRata(result.residual, 42n, 42n)).toBe(0n);
    const large = 1n << 62n;
    expect(vaultProRata(large, 2n, 3n)).toBe(3074457345618258602n);
    expect(vaultProRata(large, 9n, 9n)).toBe(large);
    for (const units of [0n, 1n])
        expect(() => vaultProRata(10n, units, 0n)).toThrow("exceed available supply");
    expect(() => vaultProRata(10n, 2n, 1n)).toThrow("exceed available supply");
    expect(() => vaultProRata(-1n, 1n, 1n)).toThrow("Invalid vault value");
    expect(() => vaultProRata(1n, -1n, 1n)).toThrow("Invalid vault units");
    expect(() => vaultProRata(1n, 0n, -1n)).toThrow("Invalid vault supply");
    for (const backing of [-1n, 1 as unknown as bigint])
        expect(() => vaultBalance(backing, 1n)).toThrow("Invalid vault backing");
    expect(() => vaultBalance(1n, -1n)).toThrow("Invalid vault liabilities");
});

describe("token vault quotes", () => {
    it("rounds the deposit fee up and the share mint down", () => {
        expect(quoteVaultDeposit(10_001n, 100_000n, 1_003n, 150)).toEqual({
            feeSats: 16n,
            mintedShares: 9_869n,
            nextSupply: 109_869n,
            nextNavSats: 11_004n,
        });
    });

    it("charges a rounded fee against the floored gross payout", () => {
        expect(quoteVaultWithdrawal(10_013n, 100_000n, 9_997n, 123)).toEqual({
            feeSats: 13n,
            grossSats: 1_000n,
            payoutSats: 987n,
            nextSupply: 90_003n,
            nextNavSats: 9_026n,
        });
    });

    it("pays every remaining sat of NAV on the final share burn", () => {
        expect(quoteVaultWithdrawal(10_013n, 100_000n, 100_000n, 1000)).toEqual({
            feeSats: 0n,
            grossSats: 10_013n,
            payoutSats: 10_013n,
            nextSupply: 0n,
            nextNavSats: 0n,
        });
    });

    it.each([0, 1, 150, 1000])(
        "preserves remaining shareholders' NAV per unit at %i bps",
        (bps) => {
            const nav = 80_030n;
            const supply = 51_033_000n;
            const amount = 10_001n;
            const deposit = quoteVaultDeposit(nav, supply, amount, bps);
            expect(deposit.nextNavSats * supply).toBeGreaterThanOrEqual(nav * deposit.nextSupply);
            const withdrawal = quoteVaultWithdrawal(
                deposit.nextNavSats,
                deposit.nextSupply,
                deposit.mintedShares,
                bps,
            );
            expect(withdrawal.payoutSats).toBeLessThanOrEqual(amount);
            expect(withdrawal.nextNavSats * deposit.nextSupply).toBeGreaterThanOrEqual(
                deposit.nextNavSats * withdrawal.nextSupply,
            );
        },
    );

    it("returns exact zero-fee quotes and preserves zero after rounding", () => {
        expect(quoteVaultDeposit(10n, 10n, 1n).mintedShares).toBe(1n);
        expect(quoteVaultWithdrawal(10n, 10n, 1n).payoutSats).toBe(1n);
        expect(quoteVaultDeposit(10n, 10n, 1n, 1).mintedShares).toBe(0n);
        expect(quoteVaultWithdrawal(10n, 10n, 1n, 1).payoutSats).toBe(0n);
        expect(quoteVaultWithdrawal(10n, 10n, 0n, 1).nextSupply).toBe(10n);
    });

    it("keeps share arithmetic exact beyond Number.MAX_SAFE_INTEGER", () => {
        const nav = 100_000n;
        const supply = BigInt(Number.MAX_SAFE_INTEGER) + 1_777n;
        const quote = quoteVaultDeposit(nav, supply, 10_000n, 1000);
        expect(quote.mintedShares).toBe((supply * 9n) / 100n);
        expect(quote.nextSupply).toBe(supply + (supply * 9n) / 100n);
    });

    it("validates and copies the fee policy", () => {
        const policy = { depositFeeBps: 0, withdrawalFeeBps: 1000 };
        const fees = validateTokenVaultFees(policy);
        expect(fees).toEqual(policy);
        expect(fees).not.toBe(policy);
        expect(() => validateTokenVaultFees(undefined as unknown as typeof policy)).toThrow(
            "policy is missing",
        );
        for (const invalid of [-1, 1.5, 1001, Number.NaN]) {
            expect(() => validateTokenVaultFees({ ...policy, depositFeeBps: invalid })).toThrow();
            expect(() =>
                validateTokenVaultFees({ ...policy, withdrawalFeeBps: invalid }),
            ).toThrow();
        }
    });

    it("rejects unusable positions, invalid amounts, and invalid fees on final redemption", () => {
        expect(() => quoteVaultDeposit(10n, 0n, 1n)).toThrow();
        expect(() => quoteVaultDeposit(10n, 10n, 0n)).toThrow();
        expect(() => quoteVaultWithdrawal(0n, 10n, 1n)).toThrow();
        expect(() => quoteVaultWithdrawal(10n, 10n, -1n)).toThrow();
        expect(() => quoteVaultWithdrawal(10n, 10n, 11n)).toThrow();
        expect(() => quoteVaultWithdrawal(10n, 10n, 10n, 1001)).toThrow();
    });
});

describe("vault position quotes", () => {
    it("redeems the two liquidity deposits in either order", () => {
        const first = quoteVaultDeposit(600_000n, 600_000_000_000n, 20_000n, 50);
        const second = quoteVaultDeposit(first.nextNavSats, first.nextSupply, 10_000n, 50);
        const large = { shares: first.mintedShares, costSats: 20_000n };
        const small = { shares: second.mintedShares, costSats: 10_000n };
        const expected = {
            shares: 29_848_395_161n,
            ownershipPpm: 47_389n,
            grossSats: 29_855n,
            feeSats: 225n,
            payoutSats: 29_632n,
            costSats: 30_000n,
            pnlSats: -368n,
        };
        expect(
            quoteVaultPosition(second.nextNavSats, second.nextSupply, [small, large], 75),
        ).toEqual(expected);
        expect(
            quoteVaultPosition(second.nextNavSats, second.nextSupply, [large, small], 75),
        ).toEqual(expected);
    });

    it("accounts for per-lot rounding and retained fees in the supplied order", () => {
        const first = { shares: 8n };
        const second = { shares: 9n };
        expect(quoteVaultPosition(5n, 20n, [first, second], 75)).toMatchObject({
            grossSats: 4n,
            payoutSats: 3n,
            feeSats: 2n,
        });
        expect(quoteVaultPosition(5n, 20n, [second, first], 75)).toMatchObject({
            grossSats: 4n,
            payoutSats: 2n,
            feeSats: 2n,
        });
    });

    it("returns all equity on full exit and charges only the earlier burns", () => {
        expect(
            quoteVaultPosition(
                100n,
                100n,
                [
                    { shares: 40n, costSats: 0n },
                    { shares: 60n, costSats: 20n },
                ],
                100,
            ),
        ).toEqual({
            shares: 100n,
            ownershipPpm: 1_000_000n,
            grossSats: 100n,
            feeSats: 1n,
            payoutSats: 100n,
            costSats: 20n,
            pnlSats: 80n,
        });
    });

    it("keeps unknown basis distinct from zero and supports empty holdings", () => {
        expect(
            quoteVaultPosition(10n, 10n, [{ shares: 1n }, { shares: 2n, costSats: 0n }]),
        ).toMatchObject({ payoutSats: 3n, costSats: undefined, pnlSats: undefined });
        expect(quoteVaultPosition(10n, 10n, [])).toEqual({
            shares: 0n,
            ownershipPpm: 0n,
            grossSats: 0n,
            feeSats: 0n,
            payoutSats: 0n,
            costSats: 0n,
            pnlSats: 0n,
        });
    });

    it("withholds full redemption amounts if even a later lot has no net payout", () => {
        expect(
            quoteVaultPosition(
                10n,
                10n,
                [
                    { shares: 2n, costSats: 1n },
                    { shares: 1n, costSats: 0n },
                ],
                1,
            ),
        ).toMatchObject({
            grossSats: 3n,
            feeSats: undefined,
            payoutSats: undefined,
            costSats: 1n,
            pnlSats: undefined,
        });
    });

    it("rejects invalid vault amounts, fees, lots and acquisition costs", () => {
        expect(() => quoteVaultPosition(0n, 10n, [])).toThrow();
        expect(() => quoteVaultPosition(10n, 0n, [])).toThrow();
        expect(() => quoteVaultPosition(10n, 10n, [], 1001)).toThrow();
        expect(() => quoteVaultPosition(10n, 10n, [], 1.5)).toThrow();
        for (const lot of [undefined, { shares: 0n }, { shares: -1n }, { shares: 1 }])
            expect(() => quoteVaultPosition(10n, 10n, [lot as { shares: bigint }])).toThrow(
                "positive shares",
            );
        expect(() => quoteVaultPosition(10n, 10n, [{ shares: 5n }, { shares: 6n }])).toThrow();
        // The first lot pays nothing, so the second one is never priced.
        expect(() => quoteVaultPosition(1n, 10n, [{ shares: 1n }, { shares: 20n }])).toThrow(
            "exceed the outstanding supply",
        );
        expect(() => quoteVaultPosition(10n, 10n, [{ shares: 1n, costSats: -1n }])).toThrow();
        expect(() =>
            quoteVaultPosition(10n, 10n, [
                { shares: 1n },
                { shares: 1n, costSats: 1 as unknown as bigint },
            ]),
        ).toThrow();
    });
});

describe("vault share performance", () => {
    const opening = { navSats: 100_000n, supply: 100_000_000_000n };
    const units = 1_000_000n;

    it("keeps the share value unchanged after a proportional deposit", () => {
        const deposit = quoteVaultDeposit(opening.navSats, opening.supply, 50_000n);
        const current = { navSats: deposit.nextNavSats, supply: deposit.nextSupply };
        expect(vaultSharePerformance(opening, current, units)).toEqual({
            openingMicrosats: 1_000_000n,
            currentMicrosats: 1_000_000n,
            changePpm: 0n,
            direction: 0,
        });
    });

    it.each([
        [125_000n, 1_250_000n, 250_000n, 1],
        [75_000n, 750_000n, -250_000n, -1],
    ])(
        "reports signed performance at %s sats of equity",
        (navSats, price, changePpm, direction) => {
            expect(vaultSharePerformance(opening, { ...opening, navSats }, units)).toEqual({
                openingMicrosats: 1_000_000n,
                currentMicrosats: price,
                changePpm,
                direction,
            });
        },
    );

    it("uses the exact opening ratio for a fractional share price", () => {
        const large = 1n << 80n;
        const start = { navSats: 2n * large, supply: 3n * large };
        const end = { navSats: 7n * large, supply: 8n * large };
        expect(vaultSharePerformance(start, end, 2n)).toEqual({
            openingMicrosats: 1_333_333n,
            currentMicrosats: 1_750_000n,
            changePpm: 312_500n,
            direction: 1,
        });
        expect(vaultSharePerformance(end, start, 2n).changePpm).toBe(-238_095n);
    });

    it.each([
        [1n, 1_000_000n, 1],
        [-1n, 999_999n, -1],
    ])("preserves the direction of a change that rounds to zero", (delta, price, direction) => {
        const start = { navSats: 10_000_000n, supply: 10_000_000n };
        expect(
            vaultSharePerformance(start, { ...start, navSats: start.navSats + delta }, 1n),
        ).toEqual({
            openingMicrosats: 1_000_000n,
            currentMicrosats: price,
            changePpm: 0n,
            direction,
        });
    });

    it("requires positive bigint inputs for both active vault positions and the display scale", () => {
        for (const position of [
            undefined,
            { ...opening, navSats: 0n },
            { ...opening, supply: -1n },
            { ...opening, navSats: 100 },
            { ...opening, supply: "1" },
        ] as (typeof opening)[]) {
            expect(() => vaultSharePerformance(position, opening, units)).toThrow("positive NAV");
            expect(() => vaultSharePerformance(opening, position, units)).toThrow("positive NAV");
        }
        for (const invalid of [0n, -1n, 1, "1"]) {
            expect(() => vaultSharePerformance(opening, opening, invalid as bigint)).toThrow(
                "positive number of units",
            );
        }
    });
});
