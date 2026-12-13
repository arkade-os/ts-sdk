import { describe, expect, it } from "vitest";
import {
    MAX_TOKEN_VAULT_FEE_BPS,
    assertVaultActivityTotals,
    pinVaultLineage,
    quoteVaultDeposit,
    quoteVaultPosition,
    quoteVaultWithdrawal,
    summarizeVaultActivity,
    traceVaultLineage,
    validateTokenVaultFees,
    vaultSharePerformance,
    type IndexedVaultOutput,
} from "../src/token-vault";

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
        expect(() => quoteVaultPosition(10n, 10n, [{ shares: 0n }])).toThrow();
        expect(() => quoteVaultPosition(10n, 10n, [{ shares: -1n }])).toThrow();
        expect(() => quoteVaultPosition(10n, 10n, [{ shares: 1 as unknown as bigint }])).toThrow();
        expect(() => quoteVaultPosition(10n, 10n, [{ shares: 5n }, { shares: 6n }])).toThrow();
        expect(() => quoteVaultPosition(10n, 10n, [{ shares: 1n, costSats: -1n }])).toThrow();
        expect(() =>
            quoteVaultPosition(10n, 10n, [
                { shares: 1n },
                { shares: 1n, costSats: 1 as unknown as bigint },
            ]),
        ).toThrow();
    });
});

describe("indexed vault history", () => {
    const [opening, admission, renewed, settlement, commitment, another] = [
        "a",
        "b",
        "c",
        "d",
        "e",
        "f",
    ].map((char) => char.repeat(64));
    const coin = (txid: string, fields: Partial<IndexedVaultOutput> = {}) => ({
        txid,
        value: 100_330,
        ...fields,
    });

    it("orders shuffled offchain spends, value-preserving renewals and settlement", () => {
        const seed = coin(opening, { arkTxId: admission, settledBy: "" });
        const funded = coin(admission, { value: 100_830, arkTxId: "", settledBy: commitment });
        const replacement = {
            ...coin(renewed, {
                value: funded.value,
                commitmentTxIds: [commitment, commitment],
                arkTxId: settlement,
            }),
            label: "renewal",
        };
        const tip = coin(settlement, { value: 99_840 });
        const history = [
            replacement,
            tip,
            seed,
            funded,
            coin(another, { commitmentTxIds: [commitment] }),
        ];
        expect(traceVaultLineage(history, opening, settlement)).toEqual([
            seed,
            funded,
            replacement,
            tip,
        ]);
        expect(traceVaultLineage(history, opening, admission)).toEqual([seed, funded]);
    });

    it("pins verified rows by value and incoming link while permitting a new spend of the tip", () => {
        const seed = coin(opening, { arkTxId: admission });
        const head = coin(admission);
        const pin = pinVaultLineage([seed, head]);
        expect(pin.version).toBe(1);
        expect(pin.headTxid).toBe(admission);
        expect(pin.matchesPrefix([seed])).toBe(false);
        expect(pin.matchesPrefix([seed, { ...head, arkTxId: settlement }, coin(settlement)])).toBe(
            true,
        );
        expect(pin.matchesPrefix([seed, { ...head, value: head.value + 1 }])).toBe(false);
        seed.arkTxId = another;
        expect(pin.matchesPrefix([seed, head])).toBe(false);
        expect(pin.matchesPrefix([{ ...seed, arkTxId: admission }, head])).toBe(true);
    });

    it("detects an altered renewal even when output IDs and amounts are unchanged", () => {
        const a = coin(opening, { settledBy: commitment });
        const b = coin(renewed, { commitmentTxIds: [commitment] });
        const pin = pinVaultLineage([a, b]);
        expect(pin.matchesPrefix([a, { ...b, commitmentTxIds: [another, commitment] }])).toBe(true);
        expect(pin.matchesPrefix([a, { ...b, isPreconfirmed: true }])).toBe(false);
        expect(pin.matchesPrefix([{ ...a, arkTxId: renewed }, b])).toBe(false);
        a.settledBy = another;
        b.commitmentTxIds = [another];
        expect(pin.matchesPrefix([a, b])).toBe(false);
    });

    it("refuses to pin empty, disconnected or repeated rows", () => {
        const seed = coin(opening, { arkTxId: admission });
        expect(() => pinVaultLineage([])).toThrow(/empty/i);
        expect(() => pinVaultLineage([seed, coin(another)])).toThrow(/invalid/i);
        expect(() => pinVaultLineage([seed, coin(admission, { arkTxId: opening }), seed])).toThrow(
            /invalid/i,
        );
    });

    it("ignores preconfirmed outputs as renewal candidates", () => {
        const seed = coin(opening, { settledBy: commitment });
        const candidate = coin(renewed, { commitmentTxIds: [commitment], isPreconfirmed: true });
        expect(() => traceVaultLineage([seed, candidate], opening, renewed)).toThrow(/incomplete/i);
    });

    it("requires a unique renewal and avoids reusing earlier outputs in the chain", () => {
        const seed = coin(opening, { arkTxId: admission, commitmentTxIds: [commitment] });
        const funded = coin(admission, { settledBy: commitment });
        const candidate = coin(renewed, { commitmentTxIds: [commitment] });
        expect(traceVaultLineage([seed, funded, candidate], opening, renewed)).toEqual([
            seed,
            funded,
            candidate,
        ]);
        const duplicate = coin(another, { commitmentTxIds: [commitment] });
        expect(() =>
            traceVaultLineage([seed, funded, candidate, duplicate], opening, renewed),
        ).toThrow(/ambiguous/i);
    });

    it("rejects a missing offchain link and offchain and renewal cycles", () => {
        const seed = coin(opening, { arkTxId: admission });
        expect(() => traceVaultLineage([seed], opening, renewed)).toThrow(/incomplete/i);
        const loop = coin(admission, { arkTxId: opening });
        expect(() => traceVaultLineage([seed, loop], opening, renewed)).toThrow(/circular/i);
        const renewedLoop = coin(admission, {
            settledBy: commitment,
            commitmentTxIds: [commitment],
        });
        expect(() => traceVaultLineage([seed, renewedLoop], opening, renewed)).toThrow(/circular/i);
    });

    it("rejects duplicate outputs and malformed amounts or references", () => {
        const seed = coin(opening);
        expect(() => traceVaultLineage([seed, seed], opening, opening)).toThrow(/duplicate/i);
        expect(() => traceVaultLineage([seed], opening, "invalid")).toThrow(/endpoints/i);
        for (const malformed of [
            coin(opening, { value: Number.MAX_SAFE_INTEGER + 1 }),
            coin(opening, { arkTxId: "invalid" }),
            coin(opening, { commitmentTxIds: ["invalid"] }),
        ]) {
            expect(() => traceVaultLineage([malformed], opening, opening)).toThrow(/malformed/i);
        }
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
        for (const invalid of [
            { navSats: 0n },
            { supply: -1n },
            { navSats: 100 },
            { supply: "1" },
        ]) {
            const position = { ...opening, ...invalid } as typeof opening;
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
        expect(quoteVaultWithdrawal(10_013n, 100_000n, 100_000n, MAX_TOKEN_VAULT_FEE_BPS)).toEqual({
            feeSats: 0n,
            grossSats: 10_013n,
            payoutSats: 10_013n,
            nextSupply: 0n,
            nextNavSats: 0n,
        });
    });

    it.each([0, 1, 150, MAX_TOKEN_VAULT_FEE_BPS])(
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
        const policy = { depositFeeBps: 0, withdrawalFeeBps: MAX_TOKEN_VAULT_FEE_BPS };
        const fees = validateTokenVaultFees(policy);
        expect(fees).toEqual(policy);
        expect(fees).not.toBe(policy);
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
            [idle, state(0n, 0n, 500n)],
            [idle, funded, state(110_000n, 109_950n, 500n)],
            [idle, funded, state(110_000n, 109_950n)],
        ]) {
            expect(() =>
                summarizeVaultActivity(history, fees, { atomicLiquidity: true }),
            ).toThrow();
        }
    });

    it("rejects incomplete or inconsistent state transitions", () => {
        const idle = state(100_000n);
        const funded = state(100_000n, 100_000n, 1000n);
        expect(() => summarizeVaultActivity([], fees)).toThrow("idle bootstrap");
        expect(() => summarizeVaultActivity([funded], fees)).toThrow("idle bootstrap");
        for (const history of [
            [idle, state(0n)],
            [idle, state(100_000n, 100_000n, -1n)],
            [idle, state(120_000n, 120_000n)],
            [idle, state(98_000n, 98_000n)],
            [idle, state(101_000n, 100_000n, 1000n)],
            [idle, funded, state(101_001n)],
            [idle, funded, state(100_000n, 100_000n, 2000n)],
        ])
            expect(() => summarizeVaultActivity(history, fees)).toThrow();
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
        for (const change of [{ feesSats: -1n }, { lockedStakeSats: -1n }, { depositsSats: 10000 }])
            expect(() =>
                assertVaultActivityTotals({ ...totals, ...change } as typeof totals, 104_540n),
            ).toThrow("amounts");
    });
});
