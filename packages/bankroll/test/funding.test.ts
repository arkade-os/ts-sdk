import { asset, Extension, UnknownPacket } from "@arkade-os/sdk";
import { describe, expect, it } from "vitest";
import { assertRefundableFunding, maxFundingAmount, selectFunding } from "../src";

describe("refund-compatible funding", () => {
    const id = asset.AssetId.create("11".repeat(32), 0);
    const shares = { assetId: id.toString(), amount: 100n };
    const transfer = (assetId: asset.AssetId, vout: number) =>
        asset.AssetGroup.create(
            assetId,
            null,
            [asset.AssetInput.create(0, shares.amount)],
            [asset.AssetOutput.create(vout, shares.amount)],
            [],
        );

    it("requires the whole funding transaction to be plain for a sats-only refund", () => {
        const plain = Extension.create([new UnknownPacket(44, new Uint8Array(58))]);
        expect(() => assertRefundableFunding(plain.getAssetPacket(), 0)).not.toThrow();
        const sibling = asset.Packet.create([transfer(id, 1)]);
        expect(() => assertRefundableFunding(sibling, 0)).toThrow("asset packet");
        expect(() => assertRefundableFunding(sibling, 1)).toThrow("asset packet");
        for (const packet of [{ groups: [] }, undefined as never])
            expect(() => assertRefundableFunding(packet, 0)).toThrow("asset packet");
        for (const vout of [-1, 0.5, NaN, 2 ** 32])
            expect(() => assertRefundableFunding(null, vout)).toThrow("output index");
    });

    it("checks the exact share allocation at the funded output", () => {
        const other = asset.AssetId.create("22".repeat(32), 1);
        const packet = asset.Packet.create([transfer(id, 0), transfer(other, 1)]);
        expect(() => assertRefundableFunding(packet, 0, shares)).not.toThrow();
        expect(() => assertRefundableFunding(null, 0, shares)).toThrow("share");
        expect(() => assertRefundableFunding(packet, 1, shares)).toThrow("share");
        expect(() => assertRefundableFunding(packet, 2, shares)).toThrow("share");
        expect(() => assertRefundableFunding(packet, 0, { ...shares, amount: 1n })).toThrow(
            "share",
        );
        const mixed = asset.Packet.create([transfer(id, 0), transfer(other, 0)]);
        expect(() => assertRefundableFunding(mixed, 0, shares)).toThrow("share");
    });

    it("rejects repeated, newly issued, empty and untyped share allocations", () => {
        const output = { vout: 0, amount: 100n };
        const check =
            (assetId: typeof id | null, outputs: (typeof output)[], amount = 100n) =>
            () =>
                assertRefundableFunding({ groups: [{ assetId, outputs }] }, 0, {
                    ...shares,
                    amount,
                });
        expect(check(id, [output])).not.toThrow();
        expect(check(id, [output, output])).toThrow("refund share");
        expect(check(null, [output])).toThrow("refund share");
        expect(check(id, [{ ...output, amount: 0n }], 0n)).toThrow("refund share");
        const number = 100 as never;
        expect(check(id, [{ ...output, amount: number }], number)).toThrow("refund share");
    });
});

const policy = { maxInputs: 2, minChange: 330 };
const coins = (...values: number[]) =>
    Object.freeze(values.map((value, id) => Object.freeze({ value, id })));

describe("bounded funding selection", () => {
    it("prefers an exact single input and otherwise the smallest single input that permits change", () => {
        const inputs = coins(1700, 1000, 1329, 1330, 800);
        expect(selectFunding(inputs, 1000, policy)).toEqual([inputs[1]]);
        expect(selectFunding(inputs, 999, policy)).toEqual([inputs[2]]);
        expect(inputs.map(({ value }) => value)).toEqual([1700, 1000, 1329, 1330, 800]);
    });

    it("combines the largest inputs when necessary and respects the input limit", () => {
        const inputs = coins(300, 600, 800);
        expect(selectFunding(inputs, 1000, policy)).toEqual([inputs[2], inputs[1]]);
        expect(selectFunding(inputs, 1399, policy)).toEqual([]);
        expect(selectFunding(inputs, 1400, policy)).toEqual([inputs[2], inputs[1]]);
        expect(selectFunding(inputs, 1700, policy)).toEqual([]);
    });

    it("quotes the largest fundable amount across both dust gaps and exact inputs", () => {
        const values = Object.freeze([600, 800, 1200]);
        expect(maxFundingAmount(values, 0, policy)).toBe(0);
        expect(maxFundingAmount([800, 600], 1399, policy)).toBe(1070);
        expect(maxFundingAmount(values, 1190, policy)).toBe(1190);
        expect(maxFundingAmount(values, 1200, policy)).toBe(1200);
        expect(maxFundingAmount(values, 2001, policy)).toBe(2000);
        expect(values).toEqual([600, 800, 1200]);
    });

    it("matches the largest selectable amount for several small funding sets", () => {
        for (const inputs of [coins(), coins(6), coins(4, 5, 6), coins(3, 5, 6, 11)]) {
            for (const maxInputs of [1, 2, 4]) {
                for (const minChange of [0, 2, 5]) {
                    const rules = { maxInputs, minChange };
                    let largest = 0;
                    for (let cap = 1; cap <= 30; cap++) {
                        if (selectFunding(inputs, cap, rules).length) largest = cap;
                        expect(
                            maxFundingAmount(
                                inputs.map(({ value }) => value),
                                cap,
                                rules,
                            ),
                        ).toBe(largest);
                    }
                }
            }
        }
    });

    it("rejects fractional, nonpositive and unsafe values", () => {
        const max = Number.MAX_SAFE_INTEGER;
        expect(() => selectFunding(coins(0), 1, policy)).toThrow("Input value");
        expect(() => selectFunding(coins(5), 0, policy)).toThrow("Payment amount");
        expect(() => selectFunding(coins(5), 1.5, policy)).toThrow(RangeError);
        expect(() => selectFunding(coins(5), 1, { ...policy, maxInputs: 0 })).toThrow(RangeError);
        expect(() => maxFundingAmount([5], -1, policy)).toThrow(RangeError);
        expect(() => maxFundingAmount([max + 1], 0, policy)).toThrow(RangeError);
        expect(() => maxFundingAmount([5], max, { ...policy, minChange: -1 })).toThrow(RangeError);
        expect(() => selectFunding(coins(max - 1, max - 1), max, policy)).toThrow(RangeError);
        expect(() => maxFundingAmount([max - 1, max - 1], max, policy)).toThrow(RangeError);
        expect(selectFunding(coins(max), max, policy)).toHaveLength(1);
        expect(maxFundingAmount([max - 1, max - 1], 5, policy)).toBe(5);
    });
});
