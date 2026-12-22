import { expect, it } from "vitest";
import { planVaultRedemptions, quoteReserveRedemption } from "../src";

it("quotes the issuer's NAV subject to window, reserve and signed minimum", () => {
    const order = {
        navSats: 10001n,
        supply: 100n,
        burnShares: 30n,
        cashSats: 4000n,
        windowOpen: true,
    };
    expect(quoteReserveRedemption(order)).toMatchObject({
        payoutSats: 3000n,
        nextSupply: 70n,
        nextNavSats: 7001n,
        nextCashSats: 1000n,
    });
    for (const windowOpen of [false, "no" as unknown as boolean])
        expect(() => quoteReserveRedemption({ ...order, windowOpen })).toThrow(/closed/);
    expect(() => quoteReserveRedemption({ ...order, navSats: 0n })).toThrow(/positive NAV/);
    expect(() => quoteReserveRedemption({ ...order, supply: 0n })).toThrow(/positive NAV/);
    expect(() => quoteReserveRedemption({ ...order, cashSats: 2999n })).toThrow(/short/);
    expect(quoteReserveRedemption({ ...order, minimumSats: 3000n }).payoutSats).toBe(3000n);
    expect(() => quoteReserveRedemption({ ...order, minimumSats: 3001n })).toThrow(/minimum/);
    expect(() => quoteReserveRedemption({ ...order, navSats: 1n })).toThrow(/minimum/);
    expect(quoteReserveRedemption({ ...order, burnShares: 100n, cashSats: 11000n })).toMatchObject({
        payoutSats: 10001n,
        nextSupply: 0n,
        nextCashSats: 999n,
    });
    const floor = { ...order, floorSats: 330n };
    expect(quoteReserveRedemption({ ...floor, cashSats: 3330n }).nextCashSats).toBe(330n);
    expect(() => quoteReserveRedemption({ ...floor, cashSats: 3329n })).toThrow(/short/);
    for (const [field, name] of [
        ["cashSats", "reserve"],
        ["burnShares", "burn"],
        ["minimumSats", "minimum"],
        ["floorSats", "floor"],
    ])
        expect(() => quoteReserveRedemption({ ...order, [field]: -1n })).toThrow(
            `Invalid vault ${name}`,
        );
});

const treasury = { navSats: 100000n, cashSats: 6000n, supply: 100000n };
const request = {
    id: "outpointA",
    shares: 10000n,
    partial: true,
    minimumSats: 10000n,
    expiresAt: 20,
    owner: "LP",
};

it("pays at total NAV and returns every unburned share to the original owner", () => {
    const result = planVaultRedemptions(treasury, [request], 19);
    expect(result.decisions).toEqual([
        {
            order: request,
            action: "fill",
            burnShares: 6000n,
            payoutSats: 6000n,
            returnShares: 4000n,
        },
    ]);
    expect(result.next).toEqual({ supply: 94000n, navSats: 94000n, cashSats: 0n });
});

it("respects refusal, rounds signed minimums up, refunds at expiry and skips blocked orders", () => {
    const { decisions, next } = planVaultRedemptions(
        treasury,
        [
            { ...request, partial: false },
            { ...request, id: "b", minimumSats: 10001n },
            { ...request, id: "c", expiresAt: 18 },
            { ...request, id: "d", shares: 3000n, minimumSats: 3000n },
            { ...request, id: "e" },
        ],
        18,
    );
    expect(decisions.map((d) => d.action)).toEqual(["wait", "wait", "refund", "fill", "fill"]);
    expect(decisions[4]).toMatchObject({
        burnShares: 3000n,
        returnShares: 7000n,
        payoutSats: 3000n,
    });
    expect(next.cashSats).toBe(0n);
});

it("tries the entire floored payout before sizing a partial fill", () => {
    const state = { navSats: 10n, supply: 6n, cashSats: 6n };
    const order = { ...request, shares: 4n, minimumSats: 6n };
    const result = planVaultRedemptions(state, [order], 19);
    expect(result.decisions[0]).toMatchObject({ burnShares: 4n, payoutSats: 6n, returnShares: 0n });
    const next = planVaultRedemptions(
        { ...state, navSats: 7n, cashSats: 2n },
        [
            { ...order, minimumSats: 5n },
            { ...order, id: "b", shares: 2n, minimumSats: 2n },
        ],
        19,
    );
    expect(next.decisions[0].action).toBe("wait");
    expect(next.decisions[1]).toMatchObject({ burnShares: 2n, payoutSats: 2n });
});

it("returns excess units when the maximum partial burn pays the same floored amount", () => {
    const state = { navSats: 7n, cashSats: 3n, supply: 10n };
    const order = { ...request, shares: 8n, minimumSats: 5n };
    const result = planVaultRedemptions(state, [order], 19);
    expect(result.decisions[0]).toMatchObject({
        action: "fill",
        burnShares: 3n,
        payoutSats: 2n,
        returnShares: 5n,
    });
    expect(result.next).toEqual({ navSats: 5n, cashSats: 1n, supply: 7n });
});

it("never spends a duplicate funded request or more shares than exist", () => {
    expect(() => planVaultRedemptions(treasury, [request, request], 18)).toThrow(/Duplicate/);
    expect(() => planVaultRedemptions(treasury, [{ ...request, shares: 100001n }], 18)).toThrow(
        /exceed/,
    );
});

it("refuses a malformed ledger, clock or request", () => {
    for (const [change, now, floorSats] of [
        [{ navSats: 100000 }, 19, 0n],
        [{ navSats: 0n, cashSats: 0n }, 19, 0n],
        [{ cashSats: 6000 }, 19, 0n],
        [{ supply: 100000 }, 19, 0n],
        [{ supply: 0n }, 19, 0n],
        [{}, 19, 0],
        [{}, 19, -1n],
        [{}, 1.5, 0n],
        [{}, -1, 0n],
    ] as [object, number, bigint][])
        expect(() =>
            planVaultRedemptions({ ...treasury, ...change }, [], now, { floorSats }),
        ).toThrow("Invalid vault liquidity or clock");
    for (const change of [
        { id: 1 },
        { id: " " },
        { shares: 10000 },
        { shares: 0n },
        { minimumSats: 1 },
        { minimumSats: -1n },
        { partial: 1 },
        { expiresAt: 20.5 },
        { expiresAt: 0 },
    ])
        expect(() =>
            planVaultRedemptions(treasury, [{ ...request, ...change } as typeof request], 19),
        ).toThrow("Duplicate or invalid vault redemption");
});

it("conserves cash, equity and owner shares across small integer ledgers", () => {
    for (let n = 1n; n <= 13n; n++)
        for (let supply = 1n; supply <= 9n; supply++)
            for (let cash = 0n; cash <= n; cash++) {
                const initial = { supply, navSats: n, cashSats: cash };
                const half = supply / 2n;
                const orders = [half, supply - half]
                    .filter(Boolean)
                    .map((shares, i) => ({ ...request, id: String(i), shares, minimumSats: 0n }));
                const { decisions, next } = planVaultRedemptions(initial, orders, 10);
                let paid = 0n,
                    burned = 0n;
                for (const decision of decisions) {
                    if (decision.action !== "fill") continue;
                    const { order, returnShares, burnShares, payoutSats } = decision;
                    expect(burnShares + returnShares).toBe(order.shares);
                    expect(payoutSats).toBeGreaterThan(0n);
                    expect(payoutSats).toBe((burnShares * (n - paid)) / (supply - burned));
                    if (returnShares) {
                        const nav = n - paid,
                            units = supply - burned;
                        const limit = ((cash - paid) * units) / nav;
                        expect(payoutSats).toBe((limit * nav) / units);
                        expect(((burnShares - 1n) * nav) / units).toBeLessThan(payoutSats);
                    }
                    paid += payoutSats;
                    burned += burnShares;
                }
                expect(paid).toBeLessThanOrEqual(cash);
                expect(next).toEqual({
                    navSats: n - paid,
                    cashSats: cash - paid,
                    supply: supply - burned,
                });
            }
});

it("plans the same fills above a reserve floor and keeps the floor in cash", () => {
    for (let n = 1n; n <= 13n; n++)
        for (let supply = 1n; supply <= 9n; supply++)
            for (let cash = 0n; cash <= n; cash++)
                for (let minimumSats = 0n; minimumSats <= n; minimumSats++)
                    for (const partial of [true, false]) {
                        const half = supply / 2n;
                        const orders = [half, supply - half].filter(Boolean).map((shares, i) => ({
                            ...request,
                            id: String(i),
                            shares,
                            minimumSats,
                            partial,
                        }));
                        const plain = planVaultRedemptions(
                            { supply, navSats: n, cashSats: cash },
                            orders,
                            10,
                        );
                        const floored = planVaultRedemptions(
                            { supply, navSats: n, cashSats: cash + 330n },
                            orders,
                            10,
                            { floorSats: 330n },
                        );
                        expect(floored.decisions).toEqual(plain.decisions);
                        expect(floored.next).toEqual({
                            ...plain.next,
                            cashSats: plain.next.cashSats + 330n,
                        });
                    }
});

it("waits every order while the reserve holds only its floor", () => {
    const floorOnly = { navSats: 1000n, supply: 1000n, cashSats: 330n };
    const orders = [
        { ...request, shares: 500n },
        { ...request, id: "b", shares: 500n, minimumSats: 0n },
    ];
    const { decisions, next } = planVaultRedemptions(floorOnly, orders, 19, { floorSats: 330n });
    expect(decisions.map((d) => d.action)).toEqual(["wait", "wait"]);
    expect(next).toEqual(floorOnly);
});

it("pays the last holders full NAV from a reserve of NAV plus the floor", () => {
    const final = { ...request, shares: 1000n, minimumSats: 1000n, partial: false };
    const last = { navSats: 1000n, supply: 1000n, cashSats: 1330n };
    expect(planVaultRedemptions(last, [final], 19, { floorSats: 330n })).toMatchObject({
        decisions: [{ action: "fill", burnShares: 1000n, payoutSats: 1000n }],
        next: { navSats: 0n, supply: 0n, cashSats: 330n },
    });
    const short = { ...last, cashSats: 1329n };
    expect(planVaultRedemptions(short, [final], 19, { floorSats: 330n }).decisions[0].action).toBe(
        "wait",
    );
    for (const [cashSats, floorSats] of [
        [1330n, 0n],
        [329n, 330n],
        [1330n, -1n],
    ])
        expect(() =>
            planVaultRedemptions({ ...last, cashSats }, [final], 19, { floorSats }),
        ).toThrow(/Invalid vault liquidity/);
});
