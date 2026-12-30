import { test } from "node:test";
import assert from "node:assert/strict";
import {
    extractFeedPrice,
    fetchFeedValue,
    fetchText,
    parseJsonPointer,
    readJsonPointer,
    type FetchLike,
} from "../src/feed.ts";
import { mockFetch } from "./helpers.ts";

const PRICE_FIELD = { type: "json", price_path: "/price" } as const;
const COINGECKO_BTC_USD = { type: "json", price_path: "/bitcoin/usd" } as const;
const FEED = "https://api.example.test/price";

test("fetchText: a timeout aborts the request and still rejects as a timeout", async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const fetchImpl: FetchLike = (_url, init) => {
        signals.push(init?.signal);
        return new Promise(() => {});
    };
    await assert.rejects(fetchText(FEED, { fetchImpl, timeoutMs: 5 }), /timeout after 5ms/);
    assert.equal(signals[0]?.aborted, true);
});

test("fetchText: cancellation while the body is pending rejects and aborts the request", {
    timeout: 1_000,
}, async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const reading = Promise.withResolvers<void>();
    const fetchImpl: FetchLike = async (_url, init) => {
        signals.push(init?.signal);
        return {
            ok: true,
            status: 200,
            text: () => {
                reading.resolve();
                return new Promise(() => {});
            },
        };
    };
    const controller = new AbortController();
    const pending = fetchText(FEED, { fetchImpl, signal: controller.signal });
    await reading.promise;
    const reason = new Error("user left");
    controller.abort(reason);
    await assert.rejects(pending, (error) => error === reason);
    assert.equal(signals[0]?.aborted, true);
});

test("fetchText: an already-aborted signal sends no request", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
        calls++;
        return { ok: true, status: 200, text: async () => "1" };
    };
    const signal = AbortSignal.abort(new Error("gone"));
    await assert.rejects(fetchText(FEED, { fetchImpl, signal }), /gone/);
    assert.equal(calls, 0);
});

test("parseJsonPointer: decodes RFC 6901 escaped tokens", () => {
    assert.deepEqual(parseJsonPointer("/a~1b/c~0d"), ["a/b", "c~d"]);
});

test("readJsonPointer: reads object fields and array indexes", () => {
    const body = { prices: [{ value: "65000" }] };
    assert.equal(readJsonPointer(body, "/prices/0/value"), "65000");
});

test("readJsonPointer: an array's length is not an array index", () => {
    assert.throws(() => readJsonPointer([10, 20], "/length"), /not found/);
    assert.throws(() => readJsonPointer([10, 20], "/01"), /not found/);
    assert.equal(readJsonPointer([10, 20], "/1"), 20);
    assert.equal(readJsonPointer({ length: 7 }, "/length"), 7);
});

test("extractFeedPrice: reads named price fields by declared path", () => {
    assert.equal(
        extractFeedPrice({ symbol: "BTCUSDT", price: "65000.12" }, PRICE_FIELD),
        "65000.12",
    );
});

test("extractFeedPrice: reads CoinGecko simple price responses", () => {
    assert.equal(extractFeedPrice({ bitcoin: { usd: 64455 } }, COINGECKO_BTC_USD), 64455);
});

test("extractFeedPrice: rejects missing and non-numeric paths", () => {
    assert.throws(
        () => extractFeedPrice({ bitcoin: { usd: "n/a" } }, COINGECKO_BTC_USD),
        /numeric/,
    );
    assert.throws(
        () => extractFeedPrice({ bitcoin: { eur: 55200 } }, COINGECKO_BTC_USD),
        /not found/,
    );
});

test("fetchFeedValue: uses the market feed schema for JSON feeds", async () => {
    const feed = "https://api.example.test/price";
    const value = await fetchFeedValue(feed, COINGECKO_BTC_USD, {
        fetchImpl: mockFetch({
            [feed]: { body: JSON.stringify({ bitcoin: { usd: 64455 } }) },
        }),
    });
    assert.equal(value, 64455);
});
