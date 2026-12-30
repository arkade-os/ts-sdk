import { describe, expect, it } from "vitest";
import { assertVaultActivityTotals, summarizeVaultActivity } from "../src";

describe("token vault activity", () => {
    const fees = { depositFeeBps: 50, withdrawalFeeBps: 75 };
    const state = (navSats: bigint, supply = 100_000n, lockedStakeSats = 0n) => ({
        navSats,
        supply,
        lockedStakeSats,
    });

    it("reconciles seed, liquidity, fees, settled wagers and a pending admission", () => {
        const states = [
            state(100_000n),
            state(120_000n, 119_900n),
            state(120_000n, 119_900n, 1000n),
            state(120_000n, 119_900n, 1000n),
            state(119_020n, 119_900n),
            state(117_050n, 117_900n),
            state(117_050n, 117_900n, 500n),
        ];
        const summary = summarizeVaultActivity(states, fees);
        expect(summary).toMatchObject({
            initialSats: 100_000n,
            depositsSats: 20_000n,
            withdrawalsSats: 1_970n,
            feesSats: 115n,
            stakedSats: 1_000n,
            paidSats: 1_980n,
            gamePnlSats: -980n,
            lockedStakeSats: 500n,
        });
        expect(
            summary.events.map(({ index, kind, amountSats, feeSats }) => [
                index,
                kind,
                amountSats,
                feeSats,
            ]),
        ).toEqual([
            [0, "seed", 100_000n, 0n],
            [1, "deposit", 20_000n, 100n],
            [2, "admission", 1_000n, 0n],
            [3, "renewal", 0n, 0n],
            [4, "settlement", -980n, 0n],
            [5, "withdrawal", 1_970n, 15n],
            [6, "admission", 500n, 0n],
        ]);
        expect(
            summary.initialSats +
                summary.depositsSats -
                summary.withdrawalsSats +
                summary.gamePnlSats,
        ).toBe(117_050n);
    });

    it("counts a losing wager as realized pool profit when it settles", () => {
        const result = summarizeVaultActivity(
            [state(100_000n), state(100_000n, 100_000n, 500n), state(100_500n)],
            fees,
        );
        expect(result).toMatchObject({
            gamePnlSats: 500n,
            stakedSats: 500n,
            paidSats: 0n,
            lockedStakeSats: 0n,
        });
    });

    it("accounts for one liquidity fill and its admission at the same history index", () => {
        const opening = state(100_000n);
        const deposit = state(110_000n, 109_950n, 500n);
        const settlement = state(109_510n, 109_950n);
        const withdrawal = state(99_626n, 99_950n, 2_000n);
        const states = [opening, deposit, { ...deposit }, settlement, withdrawal];
        const options = { atomicLiquidity: true };
        expect(() => summarizeVaultActivity(states, fees)).toThrow("transition at index 1");
        expect(summarizeVaultActivity(states.slice(0, -1), fees, options)).toMatchObject({
            depositsSats: 10_000n,
            withdrawalsSats: 0n,
            feesSats: 50n,
            stakedSats: 500n,
            paidSats: 990n,
            lockedStakeSats: 0n,
        });
        const result = summarizeVaultActivity(states, fees, options);
        expect(result).toMatchObject({
            depositsSats: 10_000n,
            withdrawalsSats: 9_884n,
            feesSats: 125n,
            stakedSats: 500n,
            paidSats: 990n,
            gamePnlSats: -490n,
            lockedStakeSats: 2_000n,
        });
        expect(result.events).toEqual([
            {
                index: 0,
                kind: "seed",
                amountSats: 100_000n,
                feeSats: 0n,
                stakeSats: 0n,
                payoutSats: 0n,
            },
            {
                index: 1,
                kind: "deposit",
                amountSats: 10_000n,
                feeSats: 50n,
                stakeSats: 500n,
                payoutSats: 0n,
            },
            {
                index: 2,
                kind: "renewal",
                amountSats: 0n,
                feeSats: 0n,
                stakeSats: 0n,
                payoutSats: 0n,
            },
            {
                index: 3,
                kind: "settlement",
                amountSats: -490n,
                feeSats: 0n,
                stakeSats: 500n,
                payoutSats: 990n,
            },
            {
                index: 4,
                kind: "withdrawal",
                amountSats: 9_884n,
                feeSats: 75n,
                stakeSats: 2_000n,
                payoutSats: 0n,
            },
        ]);
        assertVaultActivityTotals(result, withdrawal.navSats);
    });

    it("rejects mismatched liquidity accounting and changes while funded with opt-in", () => {
        const idle = state(100_000n);
        const funded = state(100_000n, 100_000n, 500n);
        for (const history of [
            [idle, state(110_000n, 110_000n, 500n)],
            [idle, state(110_500n, 109_950n, 500n)],
            [idle, state(90_000n, 90_000n, 500n)],
            [idle, state(100_000n, 90_000n, 500n)],
            [idle, funded, state(110_000n, 109_950n, 500n)],
            [idle, funded, state(110_000n, 109_950n)],
        ]) {
            expect(() => summarizeVaultActivity(history, fees, { atomicLiquidity: true })).toThrow(
                `transition at index ${history.length - 1}`,
            );
        }
    });

    it("rejects incomplete or inconsistent state transitions", () => {
        const idle = state(100_000n);
        const funded = state(100_000n, 100_000n, 1000n);
        expect(() => summarizeVaultActivity([], fees)).toThrow("idle bootstrap");
        expect(() => summarizeVaultActivity([funded], fees)).toThrow("idle bootstrap");
        for (const history of [
            [idle, state(100_001n)],
            [idle, state(99_000n)],
            [idle, state(100_000n, 110_000n)],
            [idle, state(90_000n, 110_000n)],
            [idle, state(120_000n, 120_000n)],
            [idle, state(98_000n, 98_000n)],
            [idle, state(101_000n, 100_000n, 1000n)],
            [idle, funded, state(101_001n)],
            [idle, funded, state(100_000n, 100_000n, 2000n)],
        ])
            expect(() => summarizeVaultActivity(history, fees)).toThrow(
                `transition at index ${history.length - 1}`,
            );
    });

    it("rejects amounts that no active vault can have, and invalid fees", () => {
        const idle = state(100_000n);
        for (const [navSats, supply] of [
            [0n, 1n],
            [-1n, 1n],
            [1n, 0n],
            [1n, -1n],
        ])
            expect(() => summarizeVaultActivity([state(navSats, supply)], fees)).toThrow(
                "positive NAV and share supply",
            );
        for (const change of [
            { navSats: 100_000 },
            { supply: 100_000 },
            { lockedStakeSats: 500 },
            { lockedStakeSats: -1n },
        ])
            expect(() =>
                summarizeVaultActivity([idle, { ...idle, ...change } as typeof idle], fees),
            ).toThrow("Invalid vault activity state");
        expect(() => summarizeVaultActivity([idle], { ...fees, depositFeeBps: 1001 })).toThrow(
            "fee",
        );
    });
});

describe("vault activity reconciliation", () => {
    const totals = {
        initialSats: 100_000n,
        depositsSats: 10_000n,
        withdrawalsSats: 4_970n,
        feesSats: 80n,
        stakedSats: 500n,
        paidSats: 990n,
        gamePnlSats: -490n,
        lockedStakeSats: 2_000n,
    };

    it("counts net withdrawals once and excludes pending stakes", () => {
        assertVaultActivityTotals(totals, 104_540n);
        for (const wrongNav of [104_620n, 106_540n, 104_539n])
            expect(() => assertVaultActivityTotals(totals, wrongNav)).toThrow("equity");
    });

    it("rejects inconsistent results even when reported profit reconciles", () => {
        for (const change of [{ paidSats: 989n }, { stakedSats: 0n, paidSats: 490n }])
            expect(() => assertVaultActivityTotals({ ...totals, ...change }, 104_540n)).toThrow(
                "profit",
            );
    });

    it("validates amount types, signs and large values without rounding", () => {
        const large = 1n << 65n;
        assertVaultActivityTotals({ ...totals, depositsSats: large }, 94_540n + large);
        for (const change of [
            { initialSats: 0n },
            { feesSats: -1n },
            { lockedStakeSats: -1n },
            { depositsSats: 10000 },
        ])
            expect(() =>
                assertVaultActivityTotals({ ...totals, ...change } as typeof totals, 104_540n),
            ).toThrow("amounts");
        for (const navSats of [0n, -1n, 104_540 as never])
            expect(() => assertVaultActivityTotals(totals, navSats)).toThrow("amounts");
    });
});
