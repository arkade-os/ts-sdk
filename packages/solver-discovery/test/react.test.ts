import { test } from "node:test";
import assert from "node:assert/strict";
import { renderHook, tick } from "./hookHarness.ts";
import { makeMarket, mockFetch } from "./helpers.ts";
import { planOffer } from "../src/offer.ts";
import type { FetchLike } from "../src/feed.ts";
import type { Market } from "../src/types.ts";

const { useOfferQuote } = await import("../src/react.ts");

const A = makeMarket();
const B = makeMarket({ fee_bps: 40 });
const feed = mockFetch({ [A.price_feed!]: { body: '{"price":"65000"}' } });
const hanging: FetchLike = () => new Promise(() => {});

test("useOfferQuote: prices a carrier-charging market with carrierSats", async () => {
    const market = makeMarket({ charges_delivered_carrier: true });
    const h = renderHook(
        ({ carrierSats }: { carrierSats: bigint }) =>
            useOfferQuote(market, { fetchImpl: feed, initialGiveAmount: "0.01", carrierSats }),
        { carrierSats: 330n },
    );
    await tick();
    const quoted = h.settle();
    assert.equal(quoted.status, "success", String(quoted.error));
    const expected = planOffer({
        market,
        give: "base",
        giveAmount: "0.01",
        feedValue: "65000",
        carrierSats: 330n,
    });
    assert.equal(quoted.plan?.receive.atomic, expected.receive.atomic);
    h.rerender({ carrierSats: 331n });
    assert.equal(h.result.status, "loading");
    h.unmount();
});

async function quotedOnA() {
    const pending: (() => void)[] = [];
    const fetchImpl: FetchLike = () =>
        new Promise((resolve) =>
            pending.push(() =>
                resolve({ ok: true, status: 200, text: async () => '{"price":"65000"}' }),
            ),
        );
    const h = renderHook(
        ({ market }: { market: Market }) =>
            useOfferQuote(market, { fetchImpl, initialGiveAmount: "0.01" }),
        { market: A },
    );
    pending.shift()!();
    await tick();
    assert.equal(h.settle().status, "success");
    return h;
}

test("useOfferQuote: a market switch clears the computed amount the user left alone", async () => {
    const h = await quotedOnA();
    h.rerender({ market: B });
    await tick();
    const { wantAmount, status } = h.settle();
    assert.deepEqual({ wantAmount, status }, { wantAmount: "", status: "loading" });
    h.unmount();
});

test("useOfferQuote: a market switch keeps a computed amount the user typed over", async () => {
    const h = await quotedOnA();
    const typed = h.result.wantAmount;
    h.result.setWantAmount(typed);
    assert.equal(h.settle().status, "loading");
    h.rerender({ market: B });
    await tick();
    const { wantAmount, status } = h.settle();
    assert.deepEqual({ wantAmount, status }, { wantAmount: typed, status: "loading" });
    h.unmount();
});

test("useOfferQuote: aborting the caller's signal ends loading with the abort error", async () => {
    const caller = new AbortController();
    const h = renderHook(
        () =>
            useOfferQuote(A, {
                fetchImpl: hanging,
                signal: caller.signal,
                initialGiveAmount: "0.01",
            }),
        undefined,
    );
    assert.equal(h.result.status, "loading");
    caller.abort();
    await tick();
    const { status, error } = h.settle();
    assert.deepEqual({ status, name: error?.name }, { status: "error", name: "AbortError" });
    h.unmount();
});

test("useOfferQuote: a fetch rejecting with a value that has no string form reports an error", async () => {
    const fetchImpl: FetchLike = async () => {
        throw Object.create(null);
    };
    const h = renderHook(
        () => useOfferQuote(A, { fetchImpl, initialGiveAmount: "0.01" }),
        undefined,
    );
    await tick();
    const { status, error } = h.settle();
    assert.deepEqual(
        { status, message: error?.message },
        { status: "error", message: "unprintable error" },
    );
    h.unmount();
});

test("useOfferQuote: fetches the directional feed for the selected give side", async () => {
    const market = makeMarket({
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
    const fetchImpl = mockFetch({
        "https://sell.example.com/btc": { body: JSON.stringify({ bid: "100000" }) },
        "https://buy.example.com/btc": { body: JSON.stringify({ ask: "110000" }) },
    });
    const h = renderHook(
        () =>
            useOfferQuote(market, {
                fetchImpl,
                give: "quote",
                initialGiveAmount: "1100",
            }),
        undefined,
    );
    await tick();
    const quoted = h.settle();
    assert.equal(quoted.status, "success", String(quoted.error));
    assert.equal(quoted.feedValue, "110000");
    assert.equal(quoted.plan?.priceDisplay, "11000000.00000000");
    h.unmount();
});

test("useOfferQuote: a signal aborted before the quote starts reports an error", async () => {
    const signal = AbortSignal.abort();
    const h = renderHook(
        () => useOfferQuote(A, { fetchImpl: hanging, signal, initialGiveAmount: "0.01" }),
        undefined,
    );
    await tick();
    assert.equal(h.settle().status, "error");
    h.unmount();
});

test("useOfferQuote: the render after an amount edit reports the old plan as loading", async () => {
    const h = renderHook(
        () => useOfferQuote(A, { fetchImpl: feed, initialGiveAmount: "0.01" }),
        undefined,
    );
    await tick();
    const before = h.settle().plan;
    assert.equal(h.result.status, "success");

    h.result.setGiveAmount("0.02");
    const gap = h.render();
    assert.deepEqual({ status: gap.status, plan: gap.plan }, { status: "loading", plan: before });

    h.commit();
    await tick();
    const after = h.settle();
    assert.equal(after.status, "success");
    assert.notEqual(after.plan, before);
    h.unmount();
});
