import { describe, expect, it } from "vitest";
import {
    decodeLiquidityOrder,
    encodeLiquidityOrder,
    planElasticVault,
    quoteElasticLiquidityOrder,
    quoteElasticPartialFill,
    quoteElasticScale,
    quoteLiquidityOrder,
    type ElasticSlot,
    type LiquidityOrder,
} from "../src/elastic-vault";

const bank = { phase: "idle", supply: 100_000n, navSats: 100_000n, activeCount: 0 };
const parked = { phase: "idle", navSats: 0n, ready: true };
const targets = [true, true, true, true];
const policy = { depositFeeBps: 50, withdrawalFeeBps: 75 };
const member = { shares: 100_000n, value: 330n };
const exit: LiquidityOrder = {
    kind: "withdraw",
    amount: 10_000n,
    minimum: 7_940n,
    expires: 1_800_000_000,
    payout: new Uint8Array(32).fill(1),
    nonce: new Uint8Array(16).fill(2),
};

describe("Full NAV withdrawals", () => {
    const partialPolicy = { ...policy, partialFill: 1 as const };
    const request = { ...exit, partialFill: true as const, minimum: 9_925n };
    const cash = { ...bank, navSats: 20_000n, activeCount: 4 };
    const slots = targets.map((_, i) => ({
        phase: i === 3 ? "funded" : "idle",
        navSats: 20_000n,
        lockedStakeSats: i === 3 ? 500n : 0n,
    }));

    it("carries active and stalled games without draining idle slots", () => {
        const ready = slots.map((s) => ({ ...s, ready: true }));
        const item = { order: request };
        const queue = {
            fees: partialPolicy,
            orders: [item],
            member: () => ({ ...member, shares: 10_000n }),
        };
        const fill = { action: "fill", order: item };
        expect(planElasticVault(cash, ready, targets, queue)).toEqual(fill);
        const busy = ready.map((s) => ({ ...s, phase: "funded" }));
        expect(planElasticVault(cash, busy, targets, queue)).toEqual(fill);
        expect(planElasticVault(cash, [undefined, ...ready.slice(1)], targets, queue).action).toBe(
            "wait",
        );
        const low = { ...cash, navSats: 1n, supply: 80_001n };
        expect(planElasticVault(low, ready, targets, queue)).toEqual({
            action: "scale",
            lane: 0,
            amount: 0n,
            draining: true,
        });
        expect(planElasticVault(low, busy, targets, queue).action).toBe("wait");
        const high = { order: { ...request, minimum: 10_001n } };
        expect(planElasticVault(cash, ready, targets, { ...queue, orders: [high] }).action).toBe(
            "wait",
        );
    });

    it("binds partial-fill consent separately from ordinary and cash-only burns", () => {
        const bytes = encodeLiquidityOrder(request);
        expect(bytes[0]).toBe(4);
        expect(decodeLiquidityOrder(bytes)).toEqual(request);
        bytes[0] = 5;
        expect(() => decodeLiquidityOrder(bytes)).toThrow(/kind/);
        expect(() => encodeLiquidityOrder({ ...request, kind: "deposit" })).toThrow(/partial/);
        expect(() => encodeLiquidityOrder({ ...request, cashOnly: true })).toThrow(/partial/);
        expect(() => quoteLiquidityOrder(policy, bank, request, member)).toThrow(/elastic/);
        expect(() => quoteElasticLiquidityOrder(partialPolicy, cash, request, member)).toThrow(
            /parked/,
        );
        expect(() => quoteElasticPartialFill(policy, cash, slots, exit, member)).toThrow(/consent/);
    });

    it("pays full NAV with a locked stake and returns shares held beyond the request", () => {
        expect(quoteElasticPartialFill(policy, cash, slots, request, member)).toEqual({
            totalNavSats: 100_000n,
            burnShares: 10_000n,
            memberSats: 10_255n,
            memberShares: 90_000n,
            feeSats: 75n,
            nextNavSats: 10_075n,
            nextSupply: 90_000n,
        });
    });

    it("rounds the signed minimum up and refuses even a fractional shortfall", () => {
        const all = { ...request, amount: bank.supply, minimum: 99_249n };
        expect(quoteElasticPartialFill(policy, cash, slots, all, member)).toEqual({
            totalNavSats: 100_000n,
            burnShares: 19_999n,
            memberSats: 20_179n,
            memberShares: 80_001n,
            feeSats: 150n,
            nextNavSats: 151n,
            nextSupply: 80_001n,
        });
        expect(() =>
            quoteElasticPartialFill(policy, cash, slots, { ...all, minimum: 99_250n }, member),
        ).toThrow(/minimum/);
        expect(quoteElasticLiquidityOrder(partialPolicy, bank, all, member)).toEqual({
            memberSats: 100_330n,
            memberShares: 0n,
            feeSats: 0n,
            nextNavSats: 0n,
            nextSupply: 0n,
        });
    });

    it("maximizes affordable gross without burning spare fractional units", () => {
        const fees = { ...policy, withdrawalFeeBps: 0 };
        const terms = { ...request, amount: 2n, minimum: 2n };
        const state = { navSats: 2n, supply: 2n, activeCount: 1 };
        const heads = [{ navSats: 1n }, parked, parked, parked];
        const lp = { ...member, shares: 2n };
        expect(quoteElasticPartialFill(fees, state, heads, terms, lp)).toMatchObject({
            burnShares: 1n,
            nextNavSats: 1n,
            memberShares: 1n,
            memberSats: 331n,
        });
    });

    it("skips an incompatible order before reading its funds or merging a lane", () => {
        const cashOnly = { ...exit, cashOnly: true as const };
        const ready = slots.map((s) => ({ ...s, ready: true }));
        const valid = { order: exit };
        for (const [fees, order] of [
            [policy, request],
            [partialPolicy, cashOnly],
        ] as const) {
            expect(() => quoteElasticLiquidityOrder(fees, bank, order, member)).toThrow(/series/);
            const queue = {
                fees,
                orders: [{ order }],
                member: (r: { order: LiquidityOrder }) => {
                    if (r.order === order) throw new Error("Read incompatible order");
                    return member;
                },
            };
            expect(planElasticVault(cash, ready, targets, queue).action).toBe("wait");
            const next = { ...queue, orders: [...queue.orders, valid] };
            expect(
                planElasticVault(
                    bank,
                    targets.map(() => parked),
                    targets,
                    next,
                ),
            ).toEqual({
                action: "fill",
                order: valid,
            });
        }
    });

    it("propagates unexpected quote errors instead of treating them as blocked orders", () => {
        const ready = slots.map((s) => ({ ...s, ready: true }));
        const queue = {
            fees: partialPolicy,
            orders: [{ order: request }],
            member: () => ({
                shares: member.shares,
                get value(): bigint {
                    throw new Error("Missing indexed value");
                },
            }),
        };
        expect(() => planElasticVault(cash, ready, targets, queue)).toThrow(/indexed value/);
    });

    it("checks other refill lanes and only requires the heads the next fill will spend", () => {
        const fees = { ...policy, withdrawalFeeBps: 0, partialFill: 1 as const };
        const terms = { ...request, amount: 10n, minimum: 500n };
        const low = { ...bank, navSats: 1n, supply: 100n, activeCount: 2 };
        const queue = {
            fees,
            orders: [{ order: terms }],
            member: () => ({ ...member, shares: 100n }),
        };
        const a = { ...parked, navSats: 1n };
        const b = { ...parked, navSats: 9_998n };
        const cold = { ...parked, ready: false };
        const want = [true, true, false, false];
        const merge = { action: "scale", lane: 1, amount: 0n, draining: true };
        expect(planElasticVault(low, [a, b, parked, parked], want, queue)).toEqual(merge);
        const one = { ...low, activeCount: 1 };
        expect(planElasticVault(one, [parked, b, cold, parked], want, queue)).toEqual(merge);
        const final = { ...queue, orders: [{ order: { ...terms, amount: 100n } }] };
        expect(
            planElasticVault(one, [parked, b, cold, parked], [false, true, false, false], final)
                .action,
        ).toBe("wait");
    });

    it("keeps all requested units when the floored gross fits exactly", () => {
        const state = { navSats: 5n, supply: 10n, activeCount: 1 };
        const heads = [{ navSats: 3n }, parked, parked, parked];
        const terms = { ...request, amount: 6n, minimum: 4n };
        const fees = { ...policy, withdrawalFeeBps: 0 };
        const lp = { ...member, shares: 8n };
        expect(quoteElasticPartialFill(fees, state, heads, terms, lp)).toMatchObject({
            burnShares: 6n,
            nextNavSats: 1n,
            memberShares: 2n,
            memberSats: 334n,
        });
    });

    it("refuses incomplete inputs, unaffordable burns and unfunded requested amounts", () => {
        const all = { ...request, amount: bank.supply, minimum: 1n };
        const quote = (state = cash, heads = slots, lp = member) =>
            quoteElasticPartialFill(policy, state, heads, all, lp);
        expect(() => quote(cash, slots.slice(1))).toThrow(/four/);
        expect(() => quote({ ...cash, activeCount: 0 })).toThrow(/active/);
        expect(() => quote({ ...cash, activeCount: 3 })).toThrow(/count/);
        expect(() => quote({ ...cash, supply: 0n })).toThrow(/supply/);
        expect(() => quote({ ...cash, navSats: 1n })).toThrow(/cash/);
        expect(() => quote({ ...cash, navSats: 2n })).toThrow(/minimum/);
        expect(() => quote(cash, slots, { ...member, shares: 99_999n })).toThrow(/burn/);
    });
});

describe("Elastic treasury", () => {
    it("binds pricing consent and recipient to the exact 66-byte order", () => {
        const bytes = encodeLiquidityOrder({ ...exit, cashOnly: true });
        expect(Buffer.from(bytes).toString("hex")).toBe(
            "03" + "01".repeat(32) + "102700000000041f0000000000d2496b00" + "02".repeat(16),
        );
        const parsed = decodeLiquidityOrder(bytes);
        bytes.fill(0);
        expect(parsed).toEqual({ ...exit, cashOnly: true });
        expect(encodeLiquidityOrder(exit)[0]).toBe(2);
        expect(() => decodeLiquidityOrder(bytes)).toThrow(/kind/);
        expect(() => decodeLiquidityOrder(bytes.slice(1))).toThrow(/size/);
        expect(() => encodeLiquidityOrder({ ...exit, kind: "deposit", cashOnly: true })).toThrow(
            /cash-only/,
        );
        expect(() => encodeLiquidityOrder({ ...exit, minimum: 0n })).toThrow(/minimum/);
        expect(() => encodeLiquidityOrder({ ...exit, expires: 2 ** 32 })).toThrow(/expiry/);
    });

    it("retains the deposit fee and pays all equity to the final shareholder", () => {
        const deposit: LiquidityOrder = {
            ...exit,
            kind: "deposit",
            amount: 10_001n,
            minimum: 9950n,
        };
        const buyer = { shares: 0n, value: 10_331n };
        expect(quoteElasticLiquidityOrder(policy, bank, deposit, buyer)).toEqual({
            nextNavSats: 110_001n,
            nextSupply: 109_950n,
            memberSats: 330n,
            memberShares: 9950n,
            feeSats: 51n,
        });
        expect(() =>
            quoteElasticLiquidityOrder(policy, bank, { ...deposit, minimum: 9951n }, buyer),
        ).toThrow(/minimum/);
        expect(() =>
            quoteElasticLiquidityOrder(policy, { ...bank, navSats: 990_000n }, deposit, buyer),
        ).toThrow(/NAV/);
        const final = { ...exit, amount: bank.supply };
        expect(
            quoteElasticLiquidityOrder(policy, { ...bank, navSats: 5_000_000n }, final, member),
        ).toEqual({
            nextNavSats: 0n,
            nextSupply: 0n,
            memberSats: 5_000_330n,
            memberShares: 0n,
            feeSats: 0n,
        });
        expect(() =>
            quoteElasticLiquidityOrder(policy, bank, { ...final, cashOnly: true }, member),
        ).toThrow(/outstanding/);
    });

    it("splits a common treasury and realizes independent slot results without minting", () => {
        const slots = Array.from({ length: 4 }, () => ({ ...parked }));
        const state = { ...bank };
        function apply(lane: number, amount: bigint) {
            const { bankNav, slotNav, activeCount } = quoteElasticScale(
                state,
                slots[lane]!,
                amount,
            );
            state.navSats = bankNav;
            state.activeCount = activeCount;
            slots[lane]!.navSats = slotNav;
        }
        for (let i = 0; i < 4; i++) {
            expect(planElasticVault(state, slots, targets)).toEqual({
                action: "scale",
                lane: i,
                amount: 20_000n,
                draining: false,
            });
            apply(i, 20_000n);
        }
        expect(planElasticVault(state, slots, targets)).toEqual({
            action: "wait",
            reason: "stable",
        });
        for (const [lane, change] of [500n, -490n, 500n, -490n].entries()) {
            slots[lane]!.navSats += change;
            expect(
                planElasticVault(
                    state,
                    slots,
                    targets.map(() => false),
                ),
            ).toEqual({ action: "scale", lane, amount: 0n, draining: false });
            apply(lane, 0n);
        }
        expect(state).toEqual({ ...bank, navSats: 100_020n });
    });

    it.each([
        undefined,
        { ...parked, navSats: 20_000n, phase: "funded" },
        { ...parked, navSats: 20_000n, ready: false },
    ])(
        "keeps blocked equity out of cash-only pricing and waits on ordinary withdrawals (%o)",
        (blocked) => {
            const slots: (ElasticSlot | undefined)[] = [
                blocked,
                { ...parked, navSats: 20_000n },
                parked,
                parked,
            ];
            const cash = { ...bank, activeCount: 2, navSats: 60_000n };
            const order = { ...exit, cashOnly: true as const };
            const projected = { ...bank, activeCount: 1, navSats: 80_000n };
            expect(projected).toMatchObject({ navSats: 80_000n, activeCount: 1 });
            expect(() => quoteElasticLiquidityOrder(policy, projected, exit, member)).toThrow(
                /parked/,
            );
            expect(() =>
                quoteElasticLiquidityOrder(policy, projected, { ...order, minimum: 7941n }, member),
            ).toThrow(/minimum/);
            expect(quoteElasticLiquidityOrder(policy, projected, order, member)).toMatchObject({
                feeSats: 60n,
                memberSats: 8270n,
            });
            const select = {
                fees: policy,
                orders: [{ order: exit }, { order: { ...order, minimum: 7941n } }, { order }],
                member: () => member,
            };
            expect(planElasticVault(cash, slots, targets, select)).toEqual({
                action: "scale",
                lane: 1,
                amount: 0n,
                draining: true,
            });
            slots[1] = parked;
            expect(
                planElasticVault(
                    { ...cash, activeCount: 1, navSats: 80_000n },
                    slots,
                    targets,
                    select,
                ),
            ).toEqual({ action: "fill", order: { order } });
        },
    );

    it.each([undefined, { ...parked, ready: false }])(
        "skips a final redemption missing a parked control (%o)",
        (offline) => {
            const retirement = { order: { ...exit, amount: bank.supply } };
            const deposit = { order: { ...exit, kind: "deposit" as const } };
            const queue = {
                fees: policy,
                orders: [retirement, deposit],
                member: (req: { order: LiquidityOrder }) =>
                    req === retirement ? member : { shares: 0n, value: 10_330n },
            };
            const slots = [parked, parked, parked, offline];
            expect(planElasticVault(bank, slots, targets, queue)).toEqual({
                action: "fill",
                order: deposit,
            });
            expect(
                planElasticVault(bank, slots, targets, { ...queue, orders: [retirement] }),
            ).toMatchObject({ action: "scale", draining: false });
            expect(
                planElasticVault(bank, [parked, parked, parked, parked], targets, queue),
            ).toEqual({ action: "fill", order: retirement });
        },
    );
    it("does not report stable capacity when the right count of slots is on the wrong lanes", () => {
        const slots = [{ ...parked, navSats: 20_000n, phase: "funded" }, undefined, parked, parked];
        expect(
            planElasticVault({ ...bank, activeCount: 1 }, slots, [false, true, false, false]),
        ).toEqual({ action: "wait", reason: "busy" });
    });
    it("rejects unsafe moves and waits on conflicting snapshots", () => {
        const slots = [parked, parked, parked, parked];
        expect(() => planElasticVault(bank, slots, [true])).toThrow(/four/);
        expect(planElasticVault({ ...bank, activeCount: 1 }, slots, targets)).toEqual({
            action: "wait",
            reason: "inconsistent",
        });
        expect(planElasticVault({ ...bank, navSats: 4999n }, slots, targets)).toEqual({
            action: "wait",
            reason: "insufficient",
        });
        expect(planElasticVault({ ...bank, navSats: 5000n }, slots, targets)).toMatchObject({
            amount: 2500n,
        });
        expect(() => quoteElasticScale(bank, parked, 50_001n)).toThrow(/half/);
        expect(() => quoteElasticScale(bank, { ...parked, phase: "funded" }, 0n)).toThrow(
            /pending/,
        );
        expect(() => quoteElasticScale({ ...bank, navSats: 5_000_000n }, parked, 999_999n)).toThrow(
            /headroom/,
        );
    });
});
