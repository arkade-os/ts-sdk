import { test } from "node:test";
import assert from "node:assert/strict";
import {
    parseDecimal,
    deriveAtomicPrice,
    computeWantAmount,
    pow10,
    sideLimits,
} from "../src/pricing.ts";
import { makeMarket as market, makeOneSidedMarket } from "./helpers.ts";

test("pow10: rejects negatives, fractions, and NaN with a labeled error", () => {
    assert.throws(() => pow10(-1), /non-negative integer/);
    assert.throws(() => pow10(1.5), /non-negative integer/);
    assert.throws(() => pow10(NaN), /non-negative integer/);
});

test("parseDecimal: integers, fixed-point, scientific, signs, and numbers", () => {
    assert.deepEqual(parseDecimal("377000.00000000"), { num: 377000n, den: 1n });
    assert.deepEqual(parseDecimal("1.0002"), { num: 5001n, den: 5000n }); // 10002/10000 reduced
    assert.deepEqual(parseDecimal("0.00002"), { num: 1n, den: 50000n });
    assert.deepEqual(parseDecimal("1.23e-4"), { num: 123n, den: 1_000_000n });
    assert.deepEqual(parseDecimal("2e3"), { num: 2000n, den: 1n });
    assert.deepEqual(parseDecimal("-5"), { num: -5n, den: 1n });
    assert.deepEqual(parseDecimal(1.5), { num: 3n, den: 2n });
});

test("parseDecimal: rejects non-numeric input", () => {
    for (const bad of ["", "abc", "1.2.3", "0x10", "NaN", "1,000"]) {
        assert.throws(
            () => parseDecimal(bad),
            /not a decimal number/,
            `should reject ${JSON.stringify(bad)}`,
        );
    }
    assert.throws(() => parseDecimal(Infinity), /finite/);
});

test("parseDecimal: bounds magnitude so a hostile feed can't force a giant BigInt", () => {
    assert.throws(() => parseDecimal("1e2000000000"), /exponent out of range/);
    assert.throws(() => parseDecimal("1e-2000000000"), /exponent out of range/);
    assert.throws(() => parseDecimal("9".repeat(65)), /too many digits/);
    // Realistic values well within the bounds still parse.
    assert.deepEqual(parseDecimal("1e18"), { num: 10n ** 18n, den: 1n });
});

test("deriveAtomicPrice: price_decimals scales the raw feed value", () => {
    // Feed reports an 8-decimal fixed-point integer for 65000.
    assert.deepEqual(deriveAtomicPrice("6500000000000", { price_decimals: 8 }), {
        num: 65000n,
        den: 1n,
    });
    // Human decimal, no extra scaling.
    assert.deepEqual(deriveAtomicPrice("377000.00000000", { price_decimals: 0 }), {
        num: 377000n,
        den: 1n,
    });
});

test("deriveAtomicPrice: a negative price_decimals scales the feed up exactly", () => {
    assert.deepEqual(deriveAtomicPrice("0.00000922", { price_decimals: -6 }), {
        num: 461n,
        den: 50n,
    });
    assert.deepEqual(deriveAtomicPrice("1.5e-18", { price_decimals: -18 }), {
        num: 3n,
        den: 2n,
    });
});

test("deriveAtomicPrice: rejects exponents below the supported range", () => {
    assert.throws(
        () => deriveAtomicPrice("1", { price_decimals: -19 }),
        /price_decimals must be at least -18/,
    );
    assert.throws(() => deriveAtomicPrice("1", { price_decimals: -1.5 }), /non-negative integer/);
});

test("deriveAtomicPrice: rejects a zero/negative price", () => {
    assert.throws(() => deriveAtomicPrice("0", { price_decimals: 0 }), /must be positive/);
    assert.throws(() => deriveAtomicPrice("-1", { price_decimals: 0 }), /must be positive/);
});

test("sideLimits: max > 0 returns bounds, max = 0 (disabled) returns null", () => {
    const both = market();
    assert.deepEqual(sideLimits(both, "base"), { min: 1000n, max: 5_000_000n });
    assert.deepEqual(sideLimits(both, "quote"), { min: 1_000_000n, max: 1_000_000_000_000_000n });

    const quoteOnly = makeOneSidedMarket("quote"); // base bounds zeroed
    assert.equal(sideLimits(quoteOnly, "base"), null);
    assert.deepEqual(sideLimits(quoteOnly, "quote"), {
        min: 1_000_000n,
        max: 1_000_000_000_000_000n,
    });

    // Decimal strings carry amounts JSON numbers cannot: exact past 2^53.
    const huge = market({ max_quote_amount: "9007199254740993" });
    assert.equal(sideLimits(huge, "quote")!.max, 9007199254740993n);

    // Malformed bounds from unvalidated input read as disabled, never crash.
    assert.equal(sideLimits({ ...market(), min_quote_amount: undefined } as never, "quote"), null);
    assert.equal(sideLimits({ ...market(), max_quote_amount: "1e6" } as never, "quote"), null); // non-canonical
    assert.equal(sideLimits({ ...market(), max_quote_amount: 1000 } as never, "quote"), null); // number, not string
    assert.equal(sideLimits({ ...market(), min_quote_amount: "0100" } as never, "quote"), null); // leading zero

    // Validation-rejected shapes fail closed too: a zero min on an enabled side
    // would let a dust deposit pass withinLimits with a zero receive amount, and
    // min > max is an unsatisfiable range.
    assert.equal(sideLimits(market({ min_quote_amount: "0" }), "quote"), null);
    assert.equal(
        sideLimits(market({ min_base_amount: "5000001", max_base_amount: "5000000" }), "base"),
        null,
    );
});

test("computeWantAmount: giving base concedes fee + safety and floors", () => {
    const price = { num: 65000n, den: 1n }; // quote-atomic per base-atomic
    const want = computeWantAmount({
        deposit: 100_000_000n, // 1 BTC in sats
        give: "base",
        price,
        feeBps: 20,
        safetyBps: 50,
    });
    const mid = 100_000_000n * 65000n;
    const expected = mid - (mid * 70n + 9_999n) / 10_000n;
    assert.equal(want, expected);
});

test("computeWantAmount: deposit charges come off before the spread", () => {
    const price = { num: 65000n, den: 1n };
    const base = { give: "base" as const, price, feeBps: 20, safetyBps: 50 };
    assert.equal(
        computeWantAmount({ ...base, deposit: 100_000_000n, depositCharges: 330n }),
        computeWantAmount({ ...base, deposit: 100_000_000n - 330n }),
    );
    assert.equal(computeWantAmount({ ...base, deposit: 330n, depositCharges: 330n }), 0n);
});

test("computeWantAmount: giving quote is symmetric with 1/P", () => {
    const price = { num: 65000n, den: 1n };
    const want = computeWantAmount({
        deposit: 65_000_000_000n, // quote atomic units
        give: "quote",
        price,
        feeBps: 0,
        safetyBps: 0,
    });
    const expected = (65_000_000_000n * 1n) / 65000n;
    assert.equal(want, expected);
});

test("computeWantAmount: giving base subtracts fee_flat directly, same units", () => {
    // The flat fee is quote-asset atomic units and the want amount is quote
    // too, so no conversion is involved in this direction.
    const price = { num: 65000n, den: 1n };
    const want = computeWantAmount({
        deposit: 100_000_000n,
        give: "base",
        price,
        feeBps: 20,
        safetyBps: 50,
        feeFlat: 1_000_000n,
    });
    const mid = 100_000_000n * 65000n;
    const expected = mid - (mid * 70n + 9_999n) / 10_000n - 1_000_000n;
    assert.equal(want, expected);
});

test("computeWantAmount: giving quote converts fee_flat through the price, rounding against the maker", () => {
    // Want is base units here, so the quote-denominated flat fee converts by
    // den/num. 65001 quote is 1.0000153… base — the maker must be charged 2,
    // not 1, or the sub-unit silently favours them.
    const price = { num: 65000n, den: 1n };
    const want = computeWantAmount({
        deposit: 65_000_000_000n,
        give: "quote",
        price,
        feeBps: 0,
        safetyBps: 0,
        feeFlat: 65_001n,
    });
    assert.equal(want, 1_000_000n - 2n);
});

test("computeWantAmount: clamps to zero when fee_flat consumes the want amount", () => {
    // Consistent with the existing >=100% spread behaviour: zero, not negative
    // and not a throw.
    const price = { num: 1n, den: 1n };
    const want = computeWantAmount({
        deposit: 1_000n,
        give: "base",
        price,
        feeBps: 0,
        safetyBps: 0,
        feeFlat: 5_000n,
    });
    assert.equal(want, 0n);
});

test("computeWantAmount: omitting fee_flat is identical to passing zero", () => {
    const price = { num: 65000n, den: 1n };
    const args = { deposit: 100_000_000n, give: "base" as const, price, feeBps: 20, safetyBps: 50 };
    assert.equal(computeWantAmount(args), computeWantAmount({ ...args, feeFlat: 0n }));
});

test("computeWantAmount: exact for values beyond Number.MAX_SAFE_INTEGER", () => {
    const want = computeWantAmount({
        deposit: 10n ** 18n,
        give: "base",
        price: { num: 1n, den: 1n },
        feeBps: 0,
        safetyBps: 0,
    });
    assert.equal(want, 10n ** 18n);
    assert.ok(want > BigInt(Number.MAX_SAFE_INTEGER));
});

test("computeWantAmount: spread >= 100% yields zero", () => {
    const want = computeWantAmount({
        deposit: 1000n,
        give: "base",
        price: { num: 1n, den: 1n },
        feeBps: 9000,
        safetyBps: 1000,
    });
    assert.equal(want, 0n);
});

// The reference solver's exact-in payout, ported verbatim at tolerance 0 from
// arkade-os/intent-solver `packages/solver-core/src/core/assetExactInPrice.ts`
// as of 6c1986f3. An estimate above it is one the solver will not honour.
function referencePayout(args: {
    netInput: bigint;
    givesBase: boolean;
    baseDecimals: number;
    quoteDecimals: number;
    feeBps: number;
    feed: { mantissa: bigint; scale: number };
}): bigint {
    const BPS = 10_000n;
    const { netInput, givesBase, baseDecimals, quoteDecimals, feeBps, feed } = args;
    const scale = pow10(feed.scale);
    const baseUnit = pow10(baseDecimals);
    const quoteUnit = pow10(quoteDecimals);
    const mid = givesBase
        ? (netInput * feed.mantissa * BPS * quoteUnit) / (baseUnit * scale * BPS)
        : (netInput * baseUnit * scale * BPS) / (quoteUnit * feed.mantissa * BPS);
    const fee = (mid * BigInt(feeBps) + BPS - 1n) / BPS;
    return mid - fee;
}

test("computeWantAmount: equals the reference solver's payout across a grid", () => {
    let checked = 0;
    for (const mantissa of [1n, 7n, 65000n, 377000n, 1_000_003n]) {
        for (const scale of [0, 2, 8]) {
            for (const [baseDecimals, quoteDecimals] of [
                [8, 8],
                [8, 6],
                [6, 8],
                [8, 2],
            ]) {
                const price = {
                    num: mantissa * pow10(quoteDecimals),
                    den: pow10(scale) * pow10(baseDecimals),
                };
                for (const deposit of [1n, 2n, 333n, 10_007n, 1_000_000n, 99_999_999_999n]) {
                    for (const feeBps of [0, 1, 30, 137, 2500]) {
                        for (const give of ["base", "quote"] as const) {
                            const where = `${give} d=${deposit} m=${mantissa}e-${scale} ${baseDecimals}/${quoteDecimals} fee=${feeBps}`;
                            const reference = referencePayout({
                                netInput: deposit,
                                givesBase: give === "base",
                                baseDecimals,
                                quoteDecimals,
                                feeBps,
                                feed: { mantissa, scale },
                            });
                            assert.equal(
                                computeWantAmount({ deposit, give, price, feeBps, safetyBps: 0 }),
                                reference,
                                where,
                            );
                            assert.ok(
                                computeWantAmount({
                                    deposit,
                                    give,
                                    price,
                                    feeBps,
                                    safetyBps: 50,
                                }) <= reference,
                                `cushion raised the estimate above the solver: ${where}`,
                            );
                            checked++;
                        }
                    }
                }
            }
        }
    }
    assert.ok(checked > 1000, `grid too small: ${checked}`);
});
