import { describe, expect, it } from "vitest";
import {
    decodeLiquidityOrder,
    encodeLiquidityOrder,
    quoteElasticLiquidityOrder,
    quoteElasticPartialFill,
    quoteLiquidityOrder,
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
} from "./fixtures/pool";

describe("liquidity orders", () => {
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

    it("refuses to encode or decode terms that the contracts would not take", () => {
        const change = (terms: object) => ({ ...exit, ...terms }) as LiquidityOrder;
        for (const largest of [
            change({ amount: 1_000_000_000_000n, minimum: 5_000_000n }),
            change({ kind: "deposit", amount: 1_000_000n, minimum: 1_000_000_000_000n }),
        ])
            expect(decodeLiquidityOrder(encodeLiquidityOrder(largest))).toEqual(largest);
        for (const [message, terms] of [
            [/kind/, { kind: "swap" }],
            [/payout/, { payout: new Uint8Array(33) }],
            [/payout/, { payout: Array(32).fill(1) }],
            [/nonce/, { nonce: new Uint8Array(17) }],
            [/nonce/, { nonce: Array(16).fill(2) }],
            [/expiry/, { expires: 499_999_999 }],
            [/expiry/, { expires: 1_800_000_000.5 }],
            [/cash-only/, { cashOnly: false }],
            [/partial-fill/, { partialFill: false }],
            [/amount/, { amount: 10_000 }],
            [/amount/, { amount: 1_000_000_000_001n }],
            [/amount/, { kind: "deposit", amount: 1_000_001n }],
            [/minimum/, { minimum: 5_000_001n }],
        ] as const)
            expect(() => encodeLiquidityOrder(change(terms))).toThrow(message);
        expect(() => encodeLiquidityOrder(undefined as never)).toThrow(/order kind/);

        const bytes = encodeLiquidityOrder(exit);
        expect(() => decodeLiquidityOrder(Array.from(bytes) as never)).toThrow(/size/);
        expect(() => decodeLiquidityOrder(bytes.slice().fill(0, 33, 39))).toThrow(/amount/);
        expect(() => decodeLiquidityOrder(bytes.slice().fill(1, 49, 50))).toThrow(/expiry/);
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

    it("prices one order for a single pool and names the limit it breaks", () => {
        const deposit = { ...exit, kind: "deposit" as const, minimum: 9950n };
        const buyer = { shares: 0n, value: 10_330n };
        expect(quoteLiquidityOrder(policy, bank, { ...exit, minimum: 9925n }, member)).toEqual({
            nextNavSats: 90_075n,
            nextSupply: 90_000n,
            memberSats: 10_255n,
            memberShares: 90_000n,
            feeSats: 75n,
        });
        expect(quoteLiquidityOrder(policy, bank, deposit, buyer)).toEqual({
            nextNavSats: 110_000n,
            nextSupply: 109_950n,
            memberSats: 330n,
            memberShares: 9950n,
            feeSats: 50n,
        });
        for (const [message, state, order, holder] of [
            [/order NAV/, { ...bank, navSats: 0n }, exit, member],
            [/order NAV/, { ...bank, navSats: 1_000_001n }, exit, member],
            [/order supply/, { ...bank, supply: 0n }, exit, member],
            [/order supply/, { ...bank, supply: 1_000_000_000_001n }, exit, member],
            [/elastic pool/, bank, { ...exit, cashOnly: true as const }, member],
            [/standalone retirement/, bank, { ...exit, amount: bank.supply }, member],
            [/minimum sats/, bank, { ...exit, minimum: 9926n }, member],
            [/input value/, bank, exit, { ...member, value: 329n }],
            [/held shares/, bank, exit, { ...member, shares: bank.supply + 1n }],
            [/share burn/, bank, exit, { ...member, shares: exit.amount - 1n }],
            [/withdrawal output/, bank, exit, { ...member, value: 2_100_000_000_000_000n }],
            [/minimum shares/, bank, { ...deposit, minimum: 9951n }, buyer],
            [/without shares/, bank, deposit, { ...buyer, shares: 1n }],
            [/deposit change/, bank, deposit, { ...buyer, value: 10_329n }],
            [/resulting supply/, { ...bank, supply: 1_000_000_000_000n }, deposit, buyer],
        ] as const)
            expect(() => quoteLiquidityOrder(policy, state, order, holder)).toThrow(message);
    });

    it("prices elastic orders only against an idle treasury with a valid slot count", () => {
        const quote = (change: object) =>
            quoteElasticLiquidityOrder(policy, { ...bank, ...change }, exit, member);
        expect(quote({})).toMatchObject({ memberSats: 10_255n });
        for (const change of [{ phase: "funded" }, { activeCount: undefined }])
            expect(() => quote(change)).toThrow(/treasury state/);
        for (const activeCount of [-1, 0.5, 5])
            expect(() => quote({ activeCount })).toThrow(/treasury state/);
        for (const navSats of [0n, 5_000_001n])
            expect(() => quote({ navSats })).toThrow(/treasury cash/);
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
});

describe("partial fills", () => {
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
        // Seven units are worth exactly the cash, and the contract keeps at least one sat.
        const all = { ...terms, amount: 7n };
        expect(quoteElasticPartialFill(fees, state, heads, all, lp)).toMatchObject({
            burnShares: 5n,
            nextNavSats: 1n,
            memberShares: 3n,
            memberSats: 334n,
        });
    });

    it("refuses incomplete inputs, unaffordable burns and unfunded requested amounts", () => {
        const all = { ...request, amount: bank.supply, minimum: 1n };
        const quote = (state = cash, heads = slots, lp = member) =>
            quoteElasticPartialFill(policy, state, heads, all, lp);
        expect(() => quote(cash, slots.slice(1))).toThrow(/four/);
        expect(() =>
            quote(cash, [{ ...slots[0], navSats: 1_000_001n }, ...slots.slice(1)]),
        ).toThrow(/slot equity/);
        const inexact = { ...request, minimum: 9925 as never };
        expect(() => quoteElasticPartialFill(policy, cash, slots, inexact, member)).toThrow(
            /order minimum/,
        );
        expect(() => quote({ ...cash, activeCount: 0 })).toThrow(/active/);
        expect(() => quote({ ...cash, activeCount: 3 })).toThrow(/count/);
        expect(() => quote({ ...cash, supply: 0n })).toThrow(/supply/);
        expect(() => quote({ ...cash, navSats: 1n })).toThrow(/cash/);
        expect(() => quote({ ...cash, navSats: 2n })).toThrow(/minimum/);
        expect(() => quote(cash, slots, { ...member, shares: 99_999n })).toThrow(/burn/);
    });
});
