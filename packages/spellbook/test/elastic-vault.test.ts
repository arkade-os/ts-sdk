import { describe, expect, it } from "vitest";
import {
    decodeLiquidityOrder,
    encodeLiquidityOrder,
    planElasticVault,
    quoteElasticLiquidityOrder,
    quoteElasticScale,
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
