import { describe, expect, it } from "vitest";
import { maxFundingAmount, selectFunding } from "../src/funding";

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
        expect(() => selectFunding(coins(0), 1, policy)).toThrow(RangeError);
        expect(() => selectFunding(coins(5), 1.5, policy)).toThrow(RangeError);
        expect(() => selectFunding(coins(5), 1, { ...policy, maxInputs: 0 })).toThrow(RangeError);
        expect(() => maxFundingAmount([5], -1, policy)).toThrow(RangeError);
        expect(() => maxFundingAmount([max + 1], 0, policy)).toThrow(RangeError);
        expect(() => maxFundingAmount([5], max, { ...policy, minChange: -1 })).toThrow(RangeError);
        expect(() => selectFunding(coins(max - 1, max - 1), max, policy)).toThrow(RangeError);
        expect(() => maxFundingAmount([max - 1, max - 1], max, policy)).toThrow(RangeError);
        expect(selectFunding(coins(max), max, policy)).toHaveLength(1);
    });
});
