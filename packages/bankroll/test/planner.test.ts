import { describe, expect, it } from "vitest";
import {
    planElasticVault,
    quoteElasticLiquidityOrder,
    quoteElasticScale,
    type ElasticSlot,
    type LiquidityOrder,
} from "../src";
import {
    bank,
    cash,
    exit,
    member,
    parked,
    partialPolicy,
    policy,
    request,
    slots,
    targets,
} from "./fixtures/pool";

describe("full NAV withdrawals", () => {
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
        const idle = targets.map(() => parked);
        const plain = { ...queue, orders: [{ order: exit }] };
        expect(() => planElasticVault(bank, idle, targets, plain)).toThrow(/indexed value/);
    });

    it("skips a request without an eligible member and checks the fees of an empty queue", () => {
        const ready = slots.map((s) => ({ ...s, ready: true }));
        const idle = targets.map(() => parked);
        const none = { fees: partialPolicy, member: () => undefined };
        const wait = { action: "wait", reason: "busy" };
        const parkedPlan = planElasticVault(bank, idle, targets);
        expect(planElasticVault(cash, ready, targets)).toEqual({ ...wait, reason: "stable" });
        for (const order of [request, exit]) {
            const queue = { ...none, orders: [{ order }] };
            expect(planElasticVault(cash, ready, targets, queue).action).toBe("wait");
            expect(planElasticVault(bank, idle, targets, queue)).toEqual(parkedPlan);
        }
        const fees = { ...policy, withdrawalFeeBps: 1001 };
        expect(() => planElasticVault(bank, idle, targets, { ...none, fees, orders: [] })).toThrow(
            /fee/,
        );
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

    it("prefers one merge that is enough over two that also are", () => {
        const heads = [60n, 60n, 9_000n, 0n].map((navSats) => ({ ...parked, navSats }));
        const low = { ...bank, navSats: 1n, supply: 100n, activeCount: 3 };
        const queue = {
            fees: { ...partialPolicy, withdrawalFeeBps: 0 },
            orders: [{ order: { ...request, amount: 10n, minimum: 500n } }],
            member: () => ({ ...member, shares: 100n }),
        };
        expect(planElasticVault(low, heads, [true, true, true, false], queue)).toEqual({
            action: "scale",
            lane: 2,
            amount: 0n,
            draining: true,
        });
    });

    it("starts a withdrawal refill that needs two merges before it can fill", () => {
        const feeFree = { ...policy, withdrawalFeeBps: 0, partialFill: 1 as const };
        const low = { ...bank, navSats: 1n, supply: 100n, activeCount: 2 };
        const heads = [
            { ...parked, navSats: 5_000n },
            { ...parked, navSats: 5_000n },
            { ...parked, ready: false },
            parked,
        ];
        const order = { order: { ...request, amount: 10n, minimum: 500n } };
        const queue = {
            fees: feeFree,
            orders: [order],
            member: () => ({ ...member, shares: 100n }),
        };
        const want = [true, true, false, false];
        const drain = (lane: number) => ({ action: "scale", lane, amount: 0n, draining: true });
        expect(planElasticVault(low, heads, want, queue)).toEqual(drain(0));
        expect(
            planElasticVault(
                { ...low, navSats: 5_001n, activeCount: 1 },
                [parked, ...heads.slice(1)],
                want,
                queue,
            ),
        ).toEqual(drain(1));
        expect(
            planElasticVault(
                { ...low, navSats: 10_001n, activeCount: 0 },
                [parked, parked, ...heads.slice(2)],
                want,
                queue,
            ),
        ).toEqual({ action: "fill", order });
    });
});

describe("elastic treasury", () => {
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
            // As many sats as there are shares, which must not make it a final redemption.
            const deposit = {
                order: { ...exit, kind: "deposit" as const, amount: bank.supply },
            };
            const queue = {
                fees: policy,
                orders: [retirement, deposit],
                member: (req: { order: LiquidityOrder }) =>
                    req === retirement ? member : { shares: 0n, value: 100_330n },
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

    it("reports stable capacity only when every slot is known and on target", () => {
        const game = { ...parked, navSats: 20_000n, phase: "funded" };
        const plan = (second: ElasticSlot | undefined, want: boolean[]) =>
            planElasticVault({ ...bank, activeCount: 1 }, [game, second, parked, parked], want);
        const only = (lane: number) => targets.map((_, i) => i === lane);
        expect(plan(parked, only(0))).toEqual({ action: "wait", reason: "stable" });
        expect(plan(parked, only(-1))).toEqual({ action: "wait", reason: "busy" });
        expect(plan(undefined, only(0))).toEqual({ action: "wait", reason: "busy" });
        expect(plan(undefined, only(1))).toEqual({ action: "wait", reason: "busy" });
    });

    it("rejects unsafe moves and waits on conflicting snapshots", () => {
        const slots = [parked, parked, parked, parked];
        expect(() => planElasticVault(bank, slots, [true])).toThrow(/four/);
        expect(() => planElasticVault(bank, [parked], targets)).toThrow(/four/);
        expect(() => planElasticVault(bank, slots, [1 as never, true, true, true])).toThrow(
            /capacity target/,
        );
        expect(() => planElasticVault({ ...bank, supply: 0n }, slots, targets)).toThrow(/supply/);
        const withFirst = (navSats: bigint, phase = "idle") => [
            { ...parked, navSats, phase },
            ...slots.slice(1),
        ];
        expect(() =>
            planElasticVault({ ...bank, activeCount: 1 }, withFirst(1_000_001n), targets),
        ).toThrow(/slot equity/);
        for (const [state, heads] of [
            [{ ...bank, activeCount: 1 }, slots],
            [bank, withFirst(20_000n)],
            [{ ...bank, navSats: 5_000_000n, activeCount: 1 }, withFirst(1n)],
        ] as const)
            expect(planElasticVault(state, heads, targets)).toEqual({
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
        expect(
            planElasticVault({ ...bank, navSats: 3_000_000n }, slots, [true, false, false, false]),
        ).toMatchObject({ amount: 1_000_000n });
        // With a game out, no split of up to 1,000,000 sats leaves room for both to return.
        expect(
            planElasticVault(
                { ...bank, navSats: 4_200_000n, activeCount: 1 },
                withFirst(500_000n, "funded"),
                targets,
            ),
        ).toEqual({ action: "wait", reason: "insufficient" });
    });

    it("names the limit that a split or merge breaks", () => {
        const one = { ...bank, activeCount: 1 };
        const full = { ...bank, navSats: 5_000_000n };
        const game = { ...parked, navSats: 20_000n };
        for (const [message, state, slot, amount] of [
            [/pending/, bank, { ...parked, phase: "funded" }, 0n],
            [/slot equity/, one, { ...parked, navSats: 1_000_001n }, 0n],
            [/parked slot/, one, game, 2500n],
            [/parked slot/, { ...bank, activeCount: 4 }, parked, 2500n],
            [/split amount/, bank, parked, 2499n],
            [/split amount/, full, parked, 1_000_001n],
            [/half/, bank, parked, 50_001n],
            [/active slot/, one, parked, 0n],
            [/active slot/, bank, game, 0n],
            [/headroom/, full, parked, 999_999n],
        ] as const)
            expect(() => quoteElasticScale(state, slot, amount)).toThrow(message);
        expect(quoteElasticScale(full, parked, 1_000_000n)).toEqual({
            bankNav: 4_000_000n,
            slotNav: 1_000_000n,
            activeCount: 1,
        });
    });
});
