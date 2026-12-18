import { test } from "node:test";
import assert from "node:assert/strict";
import { toAtomic, fromAtomic, displayPrice, displayPriceString } from "../src/assets.ts";
import { planOffer, quoteOffer } from "../src/offer.ts";
import type { Market } from "../src/types.ts";
import { BTC, makeCorridorMarket, makeMarket, mockFetch } from "./helpers.ts";

// --- conversion (Arkade Assets are 8-decimal) ---

test("toAtomic: exact display -> atomic at 8 decimals", () => {
    assert.equal(toAtomic("1.5", 8), 150_000_000n);
    assert.equal(toAtomic("1", 8), 100_000_000n);
    assert.equal(toAtomic(0.01, 8), 1_000_000n);
    assert.equal(toAtomic("0.00000001", 8), 1n);
});

test("toAtomic: converts across decimals and rejects over-precise amounts", () => {
    assert.equal(toAtomic("1.5", 6), 1_500_000n); // e.g. USDT
    assert.throws(() => toAtomic("1.123456789", 8), /more precision/);
    assert.throws(() => toAtomic("-1", 8), /non-negative/);
});

test("fromAtomic: atomic -> display, trimmed and untrimmed", () => {
    assert.equal(fromAtomic(150_000_000n, 8), "1.5");
    assert.equal(fromAtomic(150_000_000n, 8, { trim: false }), "1.50000000");
    assert.equal(fromAtomic(100_000_000n, 8), "1");
    assert.equal(fromAtomic(1n, 8), "0.00000001");
});

test("conversion round-trips", () => {
    for (const v of ["0.00000001", "1", "3739.84", "0.05"]) {
        assert.equal(fromAtomic(toAtomic(v, 8), 8), v);
    }
});

test("displayPriceString: identity at equal decimals, scales across differing decimals", () => {
    assert.equal(
        displayPriceString({ num: 377000n, den: 1n }, { baseDecimals: 8, quoteDecimals: 8 }),
        "377000.00000000",
    );
    // 1 BTC = 65000 USDT => atomic price 650 (quote 6dp / base 8dp) displays as 65000.
    assert.equal(
        displayPriceString({ num: 650n, den: 1n }, { baseDecimals: 8, quoteDecimals: 6 }),
        "65000.00000000",
    );
});

test("displayPrice: the same scaling, exact — the string form is its renderer", () => {
    // Equal decimals: identity, so the rational passes through untouched.
    assert.deepEqual(
        displayPrice({ num: 377000n, den: 1n }, { baseDecimals: 8, quoteDecimals: 8 }),
        {
            num: 377000n,
            den: 1n,
        },
    );
    // Fewer quote decimals scales the numerator; more scales the denominator.
    assert.deepEqual(displayPrice({ num: 650n, den: 1n }, { baseDecimals: 8, quoteDecimals: 6 }), {
        num: 65000n,
        den: 1n,
    });
    assert.deepEqual(displayPrice({ num: 1n, den: 1n }, { baseDecimals: 6, quoteDecimals: 8 }), {
        num: 1n,
        den: 100n,
    });
});

// Why the rational form is exported and not just the string: a consumer that
// COMPUTES with the price (a rate row, an inversion) cannot round first.
test("displayPrice: survives prices the string form truncates to zero", () => {
    const decimals = { baseDecimals: 8, quoteDecimals: 8 };
    const tiny = { num: 1n, den: 1_000_000_000n }; // 1e-9, below 8 fraction digits

    assert.equal(displayPriceString(tiny, decimals), "0.00000000");
    // The rational keeps it, so the give-side inversion is still finite and exact
    // — off the string it would have been a division by zero.
    const { num, den } = displayPrice(tiny, decimals);
    assert.equal(Number(den) / Number(num), 1e9);
});

test("planOffer: charges a declared carrier only when we deliver the asset", () => {
    const priced = {
        give: "base" as const,
        giveAmount: "1",
        feedValue: "377000",
        carrierSats: 330n,
    };
    const plain = planOffer({ market: arkadeMarket(), ...priced });
    const charged = planOffer({
        market: arkadeMarket({ charges_delivered_carrier: true }),
        ...priced,
    });
    assert.ok(charged.receive.atomic < plain.receive.atomic);

    assert.equal(
        planOffer({ market: arkadeMarket(), ...priced }).receive.atomic,
        plain.receive.atomic,
    );

    const giving = {
        give: "quote" as const,
        giveAmount: "1",
        feedValue: "377000",
        carrierSats: 330n,
    };
    assert.equal(
        planOffer({ market: arkadeMarket({ charges_delivered_carrier: true }), ...giving }).receive
            .atomic,
        planOffer({ market: arkadeMarket(), ...giving }).receive.atomic,
    );
});

test("planOffer: refuses a negative carrier, which would invert both of its uses", () => {
    const priced = {
        give: "quote" as const,
        giveAmount: "1",
        feedValue: "377000",
        carrierSats: -330n,
    };
    assert.throws(
        () => planOffer({ market: arkadeMarket(), ...priced }),
        /carrierSats must not be negative/,
    );
    assert.throws(
        () =>
            planOffer({
                market: arkadeMarket({ charges_delivered_carrier: true }),
                give: "base",
                giveAmount: "1",
                feedValue: "377000",
                carrierSats: -330n,
            }),
        /carrierSats must not be negative/,
    );
});

test("planOffer: refuses to price a declared carrier without the Service's dust", () => {
    const priced = { give: "base" as const, giveAmount: "1", feedValue: "377000" };
    assert.throws(
        () => planOffer({ market: arkadeMarket({ charges_delivered_carrier: true }), ...priced }),
        /carrierSats/,
    );
    assert.ok(planOffer({ market: arkadeMarket(), ...priced }).receive.atomic > 0n);
    assert.ok(
        planOffer({
            market: arkadeMarket({ charges_delivered_carrier: true }),
            ...priced,
            carrierSats: 330n,
        }).receive.atomic > 0n,
    );
});

test("planOffer: charges the carrier on a reduced index entry, whose id is the legacy one", () => {
    // The reducer puts the v0 id in `id`, so reading it never sees "/asset:".
    const reduced = {
        id: "depix",
        caip19_id: DEPIX_ID,
        name: "DePix",
        ticker: "DePix",
        decimals: 8,
    };
    const priced = {
        give: "base" as const,
        giveAmount: "1",
        feedValue: "377000",
        carrierSats: 330n,
    };
    assert.ok(
        planOffer({
            market: arkadeMarket({ quote_asset: reduced, charges_delivered_carrier: true }),
            ...priced,
        }).receive.atomic <
            planOffer({ market: arkadeMarket({ quote_asset: reduced }), ...priced }).receive.atomic,
    );
});

test("planOffer: charges no carrier when the received asset is not on the arkade rail", () => {
    // A real market (the namespace halves are orthogonal), but it settles over Lightning.
    const overLightning = {
        id: `bolt11:bitcoin/asset:${"4".repeat(68)}`,
        name: "DePix",
        ticker: "DePix",
        decimals: 8,
    };
    const priced = {
        give: "base" as const,
        giveAmount: "1",
        feedValue: "377000",
        carrierSats: 330n,
    };
    assert.equal(
        planOffer({
            market: arkadeMarket({ quote_asset: overLightning, charges_delivered_carrier: true }),
            ...priced,
        }).receive.atomic,
        planOffer({ market: arkadeMarket({ quote_asset: overLightning }), ...priced }).receive
            .atomic,
    );
});

test("planOffer: returns the carrier the maker fronted, with no card field gating it", () => {
    const feed = { feedValue: "377000", giveAmount: "1" };
    const fronting = { market: arkadeMarket(), give: "quote" as const, ...feed };
    assert.equal(
        planOffer({ ...fronting, carrierSats: 330n }).receive.atomic -
            planOffer(fronting).receive.atomic,
        330n,
    );

    const depositingBtc = { market: arkadeMarket(), give: "base" as const, ...feed };
    assert.equal(
        planOffer({ ...depositingBtc, carrierSats: 330n }).receive.atomic,
        planOffer(depositingBtc).receive.atomic,
    );
});

test("planOffer: charges the carrier on a legacy issuance id, but not on legacy btc", () => {
    const legacy = { id: "4".repeat(68), name: "DePix", ticker: "DePix", decimals: 8 };
    const priced = {
        give: "base" as const,
        giveAmount: "1",
        feedValue: "377000",
        carrierSats: 330n,
    };
    assert.ok(
        planOffer({
            market: arkadeMarket({ quote_asset: legacy, charges_delivered_carrier: true }),
            ...priced,
        }).receive.atomic <
            planOffer({ market: arkadeMarket({ quote_asset: legacy }), ...priced }).receive.atomic,
    );
    const btcOut = { give: "quote" as const, giveAmount: "1", feedValue: "377000" };
    const legacyBtc = { base_asset: { ...BTC, id: "btc" }, quote_asset: legacy };
    assert.equal(
        planOffer({
            market: arkadeMarket({ ...legacyBtc, charges_delivered_carrier: true }),
            ...btcOut,
        }).receive.atomic,
        planOffer({ market: arkadeMarket(legacyBtc), ...btcOut }).receive.atomic,
    );
});

test("planOffer: rejects a negative bigint amount like a negative string", () => {
    const base = { market: arkadeMarket(), give: "base" as const, feedValue: "377000" };
    assert.throws(() => planOffer({ ...base, wantAmount: -1n }), /non-negative/);
    assert.throws(() => planOffer({ ...base, giveAmount: -1n }), /non-negative/);
});

test("planOffer: refuses to charge the carrier to a deposit that does not settle in sats", () => {
    const market = arkadeMarket({
        base_asset: { id: DEPIX_ID, name: "DePix", ticker: "DePix", decimals: 8 },
        quote_asset: ERC20,
        charges_delivered_carrier: true,
    });
    const give = { give: "quote" as const, giveAmount: "1", feedValue: "1" };
    assert.throws(() => planOffer({ market, ...give, carrierSats: 330n }), /settle in sats/);
});

test("planOffer: returns the carrier only on a leg that settles in sats", () => {
    for (const asset of [ERC20, ETH]) {
        const market = arkadeMarket({
            base_asset: { id: DEPIX_ID, name: "DePix", ticker: "DePix", decimals: 8 },
            quote_asset: asset,
        });
        const give = { market, give: "base" as const, giveAmount: "1", feedValue: "377000" };
        assert.equal(
            planOffer({ ...give, carrierSats: 330n }).receive.atomic,
            planOffer(give).receive.atomic,
            asset.id,
        );
    }
});

test("planOffer: no deposit returns no carrier, and a want the carrier covers costs one unit", () => {
    const shared = {
        market: arkadeMarket({ min_base_amount: "100" }),
        give: "quote" as const,
        feedValue: "377000",
        carrierSats: 330n,
    };
    assert.equal(planOffer({ ...shared, giveAmount: 0n }).receive.atomic, 0n);
    const covered = planOffer({ ...shared, wantAmount: 200n });
    assert.equal(covered.deposit.atomic, 1n);
    assert.ok(planOffer({ ...shared, giveAmount: 1n }).receive.atomic >= 200n);
});

test("planOffer: wantAmount inverts giveAmount with deposit charges applied", () => {
    const market = arkadeMarket({
        solver_fee: { base: { flat: "1000000" }, quote: { flat: "7000000" } },
        charges_delivered_carrier: true,
    });
    for (const give of ["base", "quote"] as const) {
        const priced = { market, give, feedValue: "377000", carrierSats: 330n };
        const forward = planOffer({ ...priced, giveAmount: "1" });
        const back = planOffer({ ...priced, wantAmount: forward.receive.atomic });
        // Never over-asks; any shortfall is floor/ceil quantisation, not the charges.
        assert.ok(back.deposit.atomic <= forward.deposit.atomic, `${give} inverse over-asked`);
        const { num, den } = forward.price;
        const perReceivedUnit = (give === "quote" ? num / den : den / num) + 1n;
        assert.ok(
            forward.deposit.atomic - back.deposit.atomic <= perReceivedUnit,
            `${give} drifted beyond rounding`,
        );
    }
});

test("planOffer: the inverse is the LEAST deposit that reaches the want amount", () => {
    const markets: [string, Market][] = [
        ["plain", arkadeMarket()],
        ["fee_flat", arkadeMarket({ fee_flat: "1000000" })],
        [
            "solver_fee",
            arkadeMarket({
                solver_fee: {
                    base: { flat: "1000000", bps: 17 },
                    quote: { flat: "7000000", bps: 43 },
                },
            }),
        ],
        ["carrier", arkadeMarket({ charges_delivered_carrier: true })],
        ["6-decimal quote", makeMarket()],
    ];
    for (const [label, market] of markets) {
        for (const feedValue of ["377000", "377000.5", "65000", "3", "0.004"]) {
            for (const give of ["base", "quote"] as const) {
                for (const want of [1n, 2n, 999n, 100_001n, 373_983_626_017n]) {
                    const shared = { market, give, feedValue, safetyBps: 50, carrierSats: 330n };
                    const where = `${label} ${give} @${feedValue} want=${want}`;
                    const deposit = planOffer({ ...shared, wantAmount: want }).deposit.atomic;
                    const reached = planOffer({ ...shared, giveAmount: deposit }).receive.atomic;
                    assert.ok(
                        reached >= want,
                        `${where}: deposit ${deposit} under-funds it, reaching only ${reached}`,
                    );
                    if (deposit > 0n) {
                        const under = planOffer({ ...shared, giveAmount: deposit - 1n }).receive
                            .atomic;
                        assert.ok(
                            under < want,
                            `${where}: ${deposit - 1n} already reaches ${under}, so ${deposit} is not least`,
                        );
                    }
                }
            }
        }
    }
});

test("planOffer: solver_fee supersedes fee_flat rather than adding to it", () => {
    const priced = { give: "base" as const, giveAmount: "1", feedValue: "377000" };
    const none = planOffer({ market: arkadeMarket(), ...priced }).receive.atomic;

    assert.equal(
        planOffer({ market: arkadeMarket({ fee_flat: "5000", solver_fee: {} }), ...priced }).receive
            .atomic,
        none,
    );

    // The give-base double-count: a base flat fee beside fee_flat must not stack.
    const only = arkadeMarket({ solver_fee: { base: { flat: "1000000" } } });
    assert.equal(
        planOffer({
            market: arkadeMarket({ fee_flat: "5000", solver_fee: { base: { flat: "1000000" } } }),
            ...priced,
        }).receive.atomic,
        planOffer({ market: only, ...priced }).receive.atomic,
    );
    assert.ok(planOffer({ market: only, ...priced }).receive.atomic < none);
});

test("planOffer: solver_fee charges the deposited side and ignores the other", () => {
    const both = { base: { flat: "1000000" }, quote: { flat: "7000000" } };
    for (const give of ["base", "quote"] as const) {
        const priced = { give, giveAmount: "1", feedValue: "377000" };
        const deposited = { [give]: both[give] };
        assert.equal(
            planOffer({ market: arkadeMarket({ solver_fee: both }), ...priced }).receive.atomic,
            planOffer({ market: arkadeMarket({ solver_fee: deposited }), ...priced }).receive
                .atomic,
            `only the ${give} fee may apply when depositing ${give}`,
        );
        assert.ok(
            planOffer({ market: arkadeMarket({ solver_fee: deposited }), ...priced }).receive
                .atomic < planOffer({ market: arkadeMarket(), ...priced }).receive.atomic,
        );
    }
});

test("planOffer: the spread itself can differ by direction", () => {
    const market = arkadeMarket({
        fee_bps: 900,
        solver_fee: { base: { bps: 10 }, quote: { bps: 900 } },
    });
    const wide = arkadeMarket({ fee_bps: 900 });
    const priced = { giveAmount: "1", feedValue: "377000" };
    assert.ok(
        planOffer({ market, give: "base", ...priced }).receive.atomic >
            planOffer({ market: wide, give: "base", ...priced }).receive.atomic,
        "a base deposit should get the narrow spread",
    );
    assert.equal(
        planOffer({ market, give: "quote", ...priced }).receive.atomic,
        planOffer({ market: wide, give: "quote", ...priced }).receive.atomic,
        "a quote deposit should get the market-wide spread",
    );
});

test("planOffer: names the field when a market's asset decimals are malformed", () => {
    const m = arkadeMarket() as any;
    delete m.quote_asset.decimals;
    assert.throws(
        () =>
            planOffer({
                market: m,
                give: "base",
                giveAmount: "1",
                feedValue: "377000",
            }),
        /quote_asset\.decimals must be a non-negative integer/,
    );
});

// --- offer quotes ---

const DEPIX_ID = `arkade:bitcoin/asset:${"4".repeat(68)}`;
const ERC20 = {
    id: `eip155:1/erc20:0x${"a".repeat(40)}`,
    name: "USDC",
    ticker: "USDC",
    decimals: 6,
};
const ETH = { id: "eip155:1/slip44:60", name: "Ether", ticker: "ETH", decimals: 18 };

function arkadeMarket(overrides: Partial<Market> = {}): Market {
    return makeMarket({
        quote_asset: {
            id: DEPIX_ID,
            name: "Decentralized Pix",
            ticker: "DePix",
            decimals: 8,
        },
        price_feed: "https://feed.example.com/depix",
        ...overrides,
    });
}

test("planOffer: give base, receive quote (human amounts, 8 decimals)", () => {
    const plan = planOffer({
        market: arkadeMarket(),
        give: "base",
        giveAmount: "0.01", // 0.01 BTC
        feedValue: "377000", // DePix per BTC
        safetyBps: 50,
    });
    assert.equal(plan.give, "base");
    assert.equal(plan.deposit.atomic, 1_000_000n);
    assert.equal(plan.deposit.display, "0.01");
    // floor(1_000_000 * 377000 * (10000-30-50) / 10000)
    const expected = (1_000_000n * 377000n * 9920n) / 10000n;
    assert.equal(plan.receive.atomic, expected);
    assert.equal(plan.receive.atomic, 373_984_000_000n);
    assert.equal(plan.receive.display, "3739.84");
    assert.equal(plan.receive.asset.ticker, "DePix");
    assert.equal(plan.priceDisplay, "377000.00000000");
    // Limits are checked on the received (quote) side — the side the solver pays out.
    assert.equal(plan.limits.withinLimits, true);
    assert.equal(plan.limits.min!.display, "0.01"); // 1_000_000 quote atomic
    assert.equal(plan.limits.min!.asset.ticker, "DePix");
    assert.equal(plan.limits.max!.display, "10000000"); // 10^15 quote atomic
});

test("planOffer: give quote, receive base (reverse, priced with 1/P)", () => {
    const plan = planOffer({
        market: arkadeMarket(),
        give: "quote",
        giveAmount: "3770", // DePix
        feedValue: "377000",
        safetyBps: 50,
    });
    assert.equal(plan.give, "quote");
    assert.equal(plan.deposit.atomic, 377_000_000_000n);
    // floor(377_000_000_000 * 9920 / (377000 * 10000)) = 992_000 sats
    assert.equal(plan.receive.atomic, 992_000n);
    assert.equal(plan.receive.display, "0.00992");
    assert.equal(plan.receive.asset.ticker, "BTC");
    // base side (received) 992_000 within [1000, 5_000_000]
    assert.equal(plan.limits.withinLimits, true);
    assert.equal(plan.limits.min!.display, "0.00001"); // 1000 sats
    assert.equal(plan.limits.max!.display, "0.05"); // 5_000_000 sats
});

test("planOffer: a receive amount outside the receive side's bounds fails withinLimits", () => {
    // Raise min_quote_amount above the computed receive amount: the trade is too small.
    const plan = planOffer({
        market: arkadeMarket({ min_quote_amount: "10000000000" }),
        give: "base",
        giveAmount: 500n, // receive ~ 500 * 377000 * 0.992 << min_quote
        feedValue: "377000",
        safetyBps: 50,
    });
    assert.equal(plan.limits.min!.atomic, 10_000_000_000n);
    assert.equal(plan.limits.withinLimits, false);
});

test("planOffer: a disabled receive side yields null bounds and never passes limits", () => {
    // The solver only pays out quote; a maker giving quote (receiving base) can't be served.
    const plan = planOffer({
        market: arkadeMarket({ min_base_amount: "0", max_base_amount: "0" }),
        give: "quote",
        giveAmount: "3770",
        feedValue: "377000",
        safetyBps: 50,
    });
    assert.equal(plan.limits.min, null);
    assert.equal(plan.limits.max, null);
    assert.equal(plan.limits.withinLimits, false);
});

test("planOffer: accepts a raw atomic bigint give amount", () => {
    const plan = planOffer({
        market: arkadeMarket(),
        give: "base",
        giveAmount: 1_000_000n,
        feedValue: "377000",
        safetyBps: 50,
    });
    assert.equal(plan.deposit.display, "0.01");
    assert.equal(plan.receive.atomic, 373_984_000_000n);
});

test("planOffer: can plan from a desired receive amount", () => {
    const plan = planOffer({
        market: arkadeMarket(),
        give: "base",
        wantAmount: "3739.84",
        feedValue: "377000",
        safetyBps: 50,
    });
    assert.equal(plan.deposit.atomic, 1_000_000n);
    assert.equal(plan.deposit.display, "0.01");
    assert.equal(plan.receive.atomic, 373_984_000_000n);
    assert.equal(plan.receive.display, "3739.84");
});

test("planOffer: a market's fee_flat comes off the receive amount", () => {
    const args = {
        give: "base" as const,
        giveAmount: "0.01",
        feedValue: "377000",
        safetyBps: 50,
    };
    const without = planOffer({ market: arkadeMarket(), ...args });
    const withFlat = planOffer({ market: arkadeMarket({ fee_flat: "1000000" }), ...args });
    assert.equal(without.receive.atomic - withFlat.receive.atomic, 1_000_000n);
});

test("planOffer: give and want directions round-trip through a flat fee", () => {
    // The inverse has to add the flat fee back before dividing, or planning
    // from a receive amount quotes a deposit that under-funds it.
    const market = arkadeMarket({ fee_flat: "1000000" });
    const shared = { market, give: "base" as const, feedValue: "377000", safetyBps: 50 };
    const forward = planOffer({ ...shared, giveAmount: "0.01" });
    const back = planOffer({ ...shared, wantAmount: forward.receive.display });
    assert.equal(back.deposit.atomic, forward.deposit.atomic);
});

test("planOffer: wanting nothing costs nothing, even with a flat fee", () => {
    // The minimum deposit to receive 0 is 0 — computeWantAmount(0) is 0, so
    // quoting the flat fee's worth here would not be the inverse of anything.
    const plan = planOffer({
        market: arkadeMarket({ fee_flat: "1000000" }),
        give: "base",
        wantAmount: "0",
        feedValue: "377000",
        safetyBps: 50,
    });
    assert.equal(plan.deposit.atomic, 0n);
});

test("planOffer: a receive amount the flat fee clamped to zero round-trips to zero", () => {
    // The reachable version of the above: a forward plan whose flat fee eats the
    // whole receive amount, fed back through the inverse.
    const market = arkadeMarket({ fee_flat: "1000000000000" });
    const shared = { market, give: "base" as const, feedValue: "377000", safetyBps: 50 };
    const forward = planOffer({ ...shared, giveAmount: "0.00000001" });
    assert.equal(forward.receive.atomic, 0n);
    assert.equal(planOffer({ ...shared, wantAmount: forward.receive.display }).deposit.atomic, 0n);
});

test("planOffer: rejects impossible wanted amounts", () => {
    assert.throws(
        () =>
            planOffer({
                market: arkadeMarket(),
                give: "base",
                wantAmount: "1",
                feedValue: "377000",
                safetyBps: 10_000,
            }),
        /cannot satisfy wantAmount/,
    );
});

test("quoteOffer: prices a carrier-charging market, which it could not reach at all", async () => {
    const fetchImpl = mockFetch({
        "https://feed.example.com/depix": {
            body: JSON.stringify({ symbol: "BTCBRL", price: "377000" }),
        },
    });
    const market = arkadeMarket({ charges_delivered_carrier: true });
    const opts = { give: "base" as const, giveAmount: "0.01", safetyBps: 50, fetchImpl };
    await assert.rejects(quoteOffer(market, opts), /carrierSats/);
    const charged = await quoteOffer(market, { ...opts, carrierSats: 330n });
    const plain = await quoteOffer(arkadeMarket(), { ...opts, carrierSats: 330n });
    assert.ok(charged.receive.atomic < plain.receive.atomic);
});

test("quoteOffer: one call fetches the feed then plans (mock fetch)", async () => {
    const fetchImpl = mockFetch({
        "https://feed.example.com/depix": {
            body: JSON.stringify({ symbol: "BTCBRL", price: "377000" }),
        },
    });
    const plan = await quoteOffer(arkadeMarket(), {
        give: "base",
        giveAmount: "0.01",
        safetyBps: 50,
        fetchImpl,
    });
    assert.equal(plan.receive.display, "3739.84");
    assert.equal(plan.receive.atomic, 373_984_000_000n);
});

test("quoteOffer: fetches the feed for the side the maker gives", async () => {
    const fetchImpl = mockFetch({
        "https://sell.example.com/btc": { body: JSON.stringify({ bid: "100000" }) },
        "https://buy.example.com/btc": { body: JSON.stringify({ ask: "110000" }) },
    });
    const market = arkadeMarket({
        price_feeds: {
            base: {
                price_feed: "https://sell.example.com/btc",
                price_feed_schema: { type: "json", price_path: "/bid" },
            },
            quote: {
                price_feed: "https://buy.example.com/btc",
                price_feed_schema: { type: "json", price_path: "/ask" },
            },
        },
    });
    const base = await quoteOffer(market, {
        give: "base",
        giveAmount: "0.01",
        safetyBps: 0,
        fetchImpl,
    });
    const quote = await quoteOffer(market, {
        give: "quote",
        giveAmount: "1100",
        safetyBps: 0,
        fetchImpl,
    });
    assert.equal(base.priceDisplay, "100000.00000000");
    assert.equal(quote.priceDisplay, "110000.00000000");
    assert.equal(quote.receive.display, "0.00997");
});

test("planOffer: a same-asset corridor market prices at exactly 1, conceding only the spread", () => {
    const plan = planOffer({
        market: makeCorridorMarket("lightning", { fee_bps: 25 }),
        give: "base",
        giveAmount: 100_000n,
        safetyBps: 50,
    });
    // floor(100_000 * 1 * (10000 - 25 - 50) / 10000)
    assert.equal(plan.receive.atomic, 99_250n);
    assert.equal(plan.priceDisplay, "1.00000000");
    assert.equal(plan.limits.withinLimits, true);
});

test("planOffer: still demands a feed value for a cross-asset market", () => {
    assert.throws(
        () => planOffer({ market: makeMarket(), give: "base", giveAmount: 100_000n }),
        /needs feedValue/,
    );
});

test("quoteOffer: fetches nothing for a same-asset corridor market", async () => {
    // An empty route table 404s any fetch, so success proves nothing was fetched.
    const plan = await quoteOffer(makeCorridorMarket("onchain", { fee_bps: 40 }), {
        give: "base",
        giveAmount: 100_000n,
        safetyBps: 0,
        fetchImpl: mockFetch({}),
    });
    // floor(100_000 * (10000 - 40) / 10000)
    assert.equal(plan.receive.atomic, 99_600n);
});
