import { test } from "node:test";
import assert from "node:assert/strict";
import {
    ASSET_ID_FORMS,
    cardErrors,
    marketLegAssetId,
    validateCard,
    validateIndex,
} from "../src/validate.ts";
import {
    NETWORKS,
    isRfqMarket,
    isSameAssetMarket,
    marketCorridor,
    marketPairKey,
} from "../src/types.ts";
import { makeCorridorMarket, makeMarket, makeOneSidedMarket } from "./helpers.ts";

function validCard(): any {
    return { version: 0, name: "alice", markets: [makeMarket()] };
}

function validIndex(): any {
    const card = validCard();
    return {
        version: 0,
        network: "bitcoin",
        generated_at: 1_700_000_000,
        commit: "a".repeat(40),
        markets: [{ ...card.markets[0], solver: "alice" }],
    };
}

test("marketLegAssetId: upgrades both legacy legs on their own corridors", () => {
    const issuanceId = "a".repeat(68);
    const cases = [
        [undefined, "arkade"],
        ["lightning", "bolt11"],
        ["onchain", "bitcoin"],
    ] as const;
    for (const network of NETWORKS) {
        for (const [index, [legacy, corridor]] of cases.entries()) {
            const [quoteLegacy, quoteCorridor] = cases[(index + 1) % cases.length]!;
            const market = {
                base_asset: { id: issuanceId },
                base_corridor: legacy,
                quote_asset: { id: "btc" },
                quote_corridor: quoteLegacy,
            };
            assert.equal(
                marketLegAssetId(market, "base", network),
                `${corridor}:${network}/asset:${issuanceId}`,
            );
            assert.equal(
                marketLegAssetId(market, "quote", network),
                `${quoteCorridor}:${network}/slip44:${network === "bitcoin" ? 0 : 1}`,
            );
        }
    }
});

test("marketLegAssetId: preserves valid canonical ids and prefers caip19_id to a short id", () => {
    const erc20 = `eip155:1/erc20:0x${"b".repeat(40)}`;
    const market = {
        base_asset: { id: erc20 },
        quote_asset: { id: "btc", caip19_id: "bolt11:regtest/slip44:1" },
    };
    assert.equal(marketLegAssetId(market, "base", "bitcoin"), erc20);
    assert.equal(marketLegAssetId(market, "quote", "bitcoin"), "bolt11:regtest/slip44:1");
});

test("marketLegAssetId: rejects malformed or missing ids", () => {
    for (const id of ["arkade:regtest/slip44:0", "arkade:nope/slip44:1", "not/an-id", "usdt", ""]) {
        assert.equal(marketLegAssetId({ base_asset: { id } }, "base", "regtest"), undefined, id);
    }
    assert.equal(
        marketLegAssetId({ base_asset: { id: "btc", caip19_id: "invalid" } }, "base", "regtest"),
        undefined,
    );
    assert.equal(marketLegAssetId({}, "quote", "regtest"), undefined);
});

test("validateCard: accepts a well-formed card", () => {
    const r = validateCard(validCard());
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.ok(r.value);
});

test("price_decimals admits negative exponents down to -18 in cards and indexes", () => {
    for (const priceDecimals of [-1, -18, -19]) {
        const card = validCard();
        const index = validIndex();
        card.markets[0].price_decimals = priceDecimals;
        index.markets[0].price_decimals = priceDecimals;
        for (const result of [validateCard(card), validateIndex(index)]) {
            assert.equal(result.ok, priceDecimals >= -18, result.errors.join("; "));
            if (priceDecimals < -18) {
                assert.match(
                    result.errors.join("\n"),
                    /price_decimals must be an integer in -18\.\.18/,
                );
            }
        }
    }
});

test("validateCard: accepts a legacy v0 corridor card during the compatibility window", () => {
    const card = {
        version: 0,
        name: "ln-solver-mutinynet",
        discovery_pubkey: "3f831510a6d7678d0c90d7d6fbc4057720517e2e30681ef4c87cc57aaf57e8d5",
        transports: { nostr: { relays: ["wss://nostr.arkade.sh"] } },
        markets: [
            {
                pair: "BTC/lightning:BTC",
                base_asset: { id: "btc", name: "Bitcoin", ticker: "BTC", decimals: 8 },
                quote_asset: { id: "btc", name: "Bitcoin", ticker: "BTC", decimals: 8 },
                quote_corridor: "lightning",
                fee_bps: 30,
                min_base_amount: "1000",
                max_base_amount: "50000",
                min_quote_amount: "1000",
                max_quote_amount: "25000",
            },
        ],
        sig: "9eb76dddd0c793a0d0a7bf1a78ea63e41a8e751df006721c116be0898b4189d2a9ea4b4fb23ddd8c0c88cf5c425f6ca96fab4d6dc1f8c5986cca143ccee8404a",
    };

    const result = validateCard(card);

    assert.equal(result.ok, true, result.errors.join("; "));
});

test("legacy v0 helpers classify a short-id corridor market like its canonical equivalent", () => {
    const market = {
        base_asset: { id: "btc" },
        quote_asset: { id: "btc" },
        quote_corridor: "lightning",
    };

    assert.equal(marketCorridor(market, "base"), "arkade");
    assert.equal(marketCorridor(market, "quote"), "bolt11");
    assert.equal(isSameAssetMarket(market), true);
    assert.equal(isRfqMarket(market), true);
    assert.equal(marketPairKey(market), "arkade:btc/lightning:btc");
});

test("validateCard: rejects a hybrid market with legacy fields and canonical ids", () => {
    const card = validCard();
    card.markets[0].pair = "BTC/USDT";

    const result = validateCard(card);

    assert.equal(result.ok, false);
    assert.match(result.errors.join("\n"), /must be "btc" or 68 lowercase hex chars/);
});

/**
 * The v1 happy path through `validateCard` itself, not through the reducer.
 *
 * The distinction is the point: the reducer's golden test covers a v1 EVM card
 * end to end, but the reducer is what CI runs. `validateCard` is the
 * dependency-free path a maker SDK calls on a card a user PINNED, where no CI
 * ever looked. Everything else about v1 here is negative — version 2 rejected,
 * an ethereum market without version 1 rejected — so without this the accepting
 * direction of the rule is only asserted on the side that is not shipped to
 * makers.
 */
test("validateCard: accepts a v1 card carrying an EVM corridor market", () => {
    const card = validCard();
    card.version = 1;
    card.discovery_pubkey = "d".repeat(64);
    card.transports = { nostr: { relays: ["wss://relay.example.com"] } };
    card.markets[0] = {
        ...card.markets[0],
        quote_asset: {
            id: "eip155:1/erc20:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
            name: "USD Coin",
            ticker: "USDC",
            decimals: 6,
        },
        price_feed: "https://feed.example.com/x",
        price_feed_schema: { type: "json", price_path: "/price" },
        price_decimals: 8,
    };
    const r = validateCard(card);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal(r.value?.version, 1);
});

test("validateCard: an EVM market spanning two chains is cross-asset, not same-asset", () => {
    const card = validCard();
    card.version = 1;
    card.discovery_pubkey = "d".repeat(64);
    card.transports = { nostr: { relays: ["wss://relay.example.com"] } };
    const usdc = (chain: number) => ({
        id: `eip155:${chain}/erc20:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48`,
        name: "USD Coin",
        ticker: "USDC",
        decimals: 6,
    });
    const market = { ...card.markets[0], base_asset: usdc(1), quote_asset: usdc(137) };
    delete market.price_feed;
    delete market.price_feed_schema;
    delete market.price_decimals;

    card.markets[0] = {
        ...market,
        price_feed: "https://feed.example.com/x",
        price_feed_schema: { type: "json", price_path: "/price" },
        price_decimals: 8,
    };
    assert.equal(validateCard(card).ok, true, "a feed must be allowed across chains");

    card.markets[0] = market;
    const bare = validateCard(card);
    assert.equal(bare.ok, false, "and required: pricing two chains' USDC at 1 is a mispricing");
    assert.ok(
        bare.errors.some((e) => /is required when the sides carry different assets/.test(e)),
        bare.errors.join("; "),
    );
});

/**
 * The chain's own coin, identified by the SLIP-44 coin type rather than a
 * contract address it has none of.
 *
 * Separate from the token case above because it exercises a different branch of
 * the `id` pattern, and because it is the shape that was inexpressible before
 * the `eip155`/`slip44` combination existed — a `BTC/ETH` market simply could
 * not be written.
 */
test("validateCard: accepts a v1 card whose EVM side is the chain's native coin", () => {
    const card = validCard();
    card.version = 1;
    card.discovery_pubkey = "d".repeat(64);
    card.transports = { nostr: { relays: ["wss://relay.example.com"] } };
    card.markets[0] = {
        ...card.markets[0],
        quote_asset: { id: "eip155:1/slip44:60", name: "Ether", ticker: "ETH", decimals: 18 },
        price_feed: "https://feed.example.com/x",
        price_feed_schema: { type: "json", price_path: "/price" },
        price_decimals: 8,
    };
    const r = validateCard(card);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
});

test("validateCard: accepts a market carrying fee_flat, and one omitting it", () => {
    // Optional: omitted means none, so both shapes are well-formed. The market
    // key set is closed, so this also pins fee_flat as a known field rather than
    // one rejected as unknown.
    const withFlat = validCard();
    withFlat.markets[0].fee_flat = "1000";
    const r = validateCard(withFlat);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal(validateCard(validCard()).ok, true);
});

test("validateCard: accepts solver_fee, including alongside the fee_flat it supersedes", () => {
    const c = validCard();
    c.markets[0].solver_fee = { base: { bps: 30, flat: "330" }, quote: { bps: 30, flat: "50" } };
    assert.equal(validateCard(c).ok, true, JSON.stringify(validateCard(c).errors));

    c.markets[0].fee_flat = "50";
    assert.equal(validateCard(c).ok, true, JSON.stringify(validateCard(c).errors));

    const partial = validCard();
    partial.markets[0].solver_fee = { base: { flat: "330" } };
    assert.equal(validateCard(partial).ok, true, JSON.stringify(validateCard(partial).errors));
    assert.equal(validateCard(validCard()).ok, true);
});

test("validateCard: accepts charges_delivered_carrier, and a market omitting it", () => {
    const c = validCard();
    c.markets[0].charges_delivered_carrier = true;
    assert.equal(validateCard(c).ok, true, JSON.stringify(validateCard(c).errors));
    assert.equal(validateCard(validCard()).ok, true);
});

test("validateCard: accepts an optionally signed card", () => {
    const c = validCard();
    c.discovery_pubkey = "d".repeat(64);
    c.sig = "0".repeat(128);
    assert.equal(validateCard(c).ok, true);
});

const RELAYS = { nostr: { relays: ["wss://relay.example.com"] } };

test("validateCard: a card without markets is a pointer, which needs discovery_pubkey, transports and sig", () => {
    const pointer = (): any => ({
        version: 0,
        name: "alice",
        discovery_pubkey: "d".repeat(64),
        transports: RELAYS,
        sig: "0".repeat(128),
    });
    const r = validateCard(pointer());
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    for (const key of ["discovery_pubkey", "transports", "sig"]) {
        const c = pointer();
        delete c[key];
        assert.match(
            validateCard(c).errors.join("\n"),
            new RegExp(`${key} is required when markets is absent`),
        );
    }
});

test("cardErrors: validateCard plus the directory's network and the registry's sig rule", () => {
    const c = validCard();
    assert.deepEqual(cardErrors(c, "bitcoin"), []);
    assert.match(
        cardErrors(c, "mutinynet").join("\n"),
        /names network "bitcoin" but this card lives under the "mutinynet"/,
    );
    c.markets = [makeCorridorMarket("lightning")];
    c.discovery_pubkey = "d".repeat(64);
    c.transports = RELAYS;
    assert.equal(validateCard(c).ok, true, "a pinned corridor card needs no sig");
    assert.match(
        cardErrors(c, "bitcoin").join("\n"),
        /sig is required when any market has a non-arkade corridor/,
    );
    assert.match(
        cardErrors({ ...c, fee: 1 }, "bitcoin").join("\n"),
        /\/fee is not an allowed property/,
    );
});

test("validateIndex: checks solvers when present", () => {
    const idx = validIndex();
    idx.solvers = [
        { name: "alice", discovery_pubkey: "d".repeat(64), transports: RELAYS },
        { name: "bob", discovery_pubkey: "e".repeat(64) },
    ];
    assert.equal(
        validateIndex(idx, "bitcoin").ok,
        true,
        JSON.stringify(validateIndex(idx, "bitcoin").errors),
    );
    idx.solvers[1].discovery_pubkey = "E".repeat(64);
    idx.solvers.push("carol");
    const errors = validateIndex(idx, "bitcoin").errors.join("\n");
    assert.match(errors, /\/solvers\/1\/discovery_pubkey/);
    assert.match(errors, /\/solvers\/2 must be an object/);
});

// The emulator co-signer key is a property of the network, not of a solver, and
// is now pinned per-network in the SDK. A card carrying it is rejected outright
// rather than ignored: `validateCard` is strict, mirroring the card schema's
// additionalProperties:false. A well-formed key fails the same way a malformed
// one does — the property is simply gone.
test("validateCard: rejects a card carrying emulator_pubkey", () => {
    const c = validCard();
    c.emulator_pubkey = "c".repeat(64);
    const r = validateCard(c);
    assert.equal(r.ok, false, "a card carrying emulator_pubkey must not validate");
    assert.match(r.errors.join("\n"), /\/emulator_pubkey is not an allowed property/);
});

test("validateCard: accepts a card without emulator_pubkey", () => {
    const c = validCard();
    assert.equal(Object.hasOwn(c, "emulator_pubkey"), false);
    const r = validateCard(c);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
});

test("validateCard: accepts a corridor card carrying the RFQ rendezvous", () => {
    const c = validCard();
    c.markets[0] = {
        ...c.markets[0],
        quote_asset: { ...c.markets[0].base_asset, id: "bolt11:bitcoin/slip44:0" },
    };
    delete c.markets[0].price_feed;
    delete c.markets[0].price_feed_schema;
    delete c.markets[0].price_decimals;
    // Card-level format checks only — signature verification is the reducer's job.
    c.discovery_pubkey = "d".repeat(64);
    c.sig = "0".repeat(128);
    c.transports = { nostr: { relays: ["wss://relay.example.com"] } };
    const r = validateCard(c);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
});

test("validateCard: tolerates unknown nostr-transport keys alongside relays", () => {
    // The nostr config object stays open to future settings (e.g. per-relay
    // read/write markers) without a schema break.
    const c = validCard();
    c.markets[0] = {
        ...c.markets[0],
        quote_asset: { ...c.markets[0].base_asset, id: "bolt11:bitcoin/slip44:0" },
    };
    delete c.markets[0].price_feed;
    delete c.markets[0].price_feed_schema;
    delete c.markets[0].price_decimals;
    c.discovery_pubkey = "d".repeat(64);
    c.sig = "0".repeat(128);
    c.transports = { nostr: { relays: ["wss://relay.example.com"], read: true, write: false } };
    const r = validateCard(c);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
});

test("validateCard: accepts valid ws:// and wss:// nostr relays in transports", () => {
    const ws = validCard();
    ws.transports = { nostr: { relays: ["ws://relay.example.com"], read: true, write: false } };
    assert.equal(validateCard(ws).ok, true);

    const wss = validCard();
    wss.transports = { nostr: { relays: ["wss://relay.example.com"], read: true, write: false } };
    assert.equal(validateCard(wss).ok, true);
});

/**
 * arkade:BTC base, bolt11:USDT (an Arkade-issued asset moved over Lightning)
 * quote — different assets, so the feed fields stay required exactly as on a
 * spot market.
 *
 * ALSO the case that pins the chain-namespace half of the id and the
 * asset-namespace half as ORTHOGONAL: the asset-namespace half names the
 * asset, the chain-namespace half names the rail it settles on. The quote
 * here is an Arkade-issued asset id on the `bolt11` chain namespace, and
 * that is a real market — an asset moved over Lightning — not a
 * contradiction. See the `bolt11:.../asset:` entry in `ASSET_ID_FORMS`
 * (validate.ts), which exists specifically so this stays expressible.
 *
 * Said here because two independent reviewers, before this id was bundled
 * with the corridor, inferred the opposite — that an id's FORM should be
 * constrained by its corridor, so an Arkade-asset id would be arkade-only —
 * and a validator built on that reading rejects this market. If the model is
 * ever meant to tighten, it is a spec decision and a breaking change for
 * published cards, not a missing check.
 */
test("validateCard: accepts a cross-asset corridor market carrying a feed", () => {
    const c = validCard();
    c.markets[0] = {
        ...c.markets[0],
        quote_asset: { ...c.markets[0].quote_asset, id: `bolt11:bitcoin/asset:${"a".repeat(68)}` },
    };
    c.discovery_pubkey = "d".repeat(64);
    c.transports = { nostr: { relays: ["wss://relay.example.com"] } };
    const r = validateCard(c);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
});

test("validateCard: accepts valid HTTP and HTTPS price feeds", () => {
    const httpCard = validCard();
    httpCard.markets[0].price_feed = "http://feed.example.com/btcusdt";
    assert.equal(validateCard(httpCard).ok, true);

    const httpsCard = validCard();
    httpsCard.markets[0].price_feed = "https://feed.example.com/btcusdt";
    assert.equal(validateCard(httpsCard).ok, true);
});

test("validateCard and validateIndex: accept directional price_feed overrides", () => {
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
    const card = { version: 0, name: "alice", markets: [market] };
    const index = {
        version: 0,
        network: "bitcoin",
        generated_at: 1_700_000_000,
        commit: "a".repeat(40),
        markets: [{ ...market, solver: "alice" }],
    };
    assert.equal(validateCard(card).ok, true, JSON.stringify(validateCard(card).errors));
    assert.equal(
        validateIndex(index, "bitcoin").ok,
        true,
        JSON.stringify(validateIndex(index).errors),
    );
});

test("validateCard: rejects directional feeds on a same-asset market", () => {
    const card = {
        version: 0,
        name: "alice",
        markets: [
            makeCorridorMarket("lightning", {
                price_feeds: {
                    base: {
                        price_feed: "https://sell.example.com/btc",
                        price_feed_schema: { type: "json", price_path: "/price" },
                    },
                },
            }),
        ],
    };
    const result = validateCard(card);
    assert.equal(result.ok, false);
    assert.match(result.errors.join("\n"), /price_feeds must be absent on a same-asset market/);
});

test("validateCard: accepts a market with both sides off-rail (no canonical leg order)", () => {
    // bolt11:BTC / bitcoin:BTC — a submarine-swap market with no Arkade side.
    // The arkade-must-be-base rule fires only when exactly one side is arkade;
    // the rendezvous requirements still apply.
    const c = validCard();
    c.markets[0] = {
        ...c.markets[0],
        base_asset: { ...c.markets[0].base_asset, id: "bolt11:bitcoin/slip44:0" },
        quote_asset: { ...c.markets[0].base_asset, id: "bitcoin:bitcoin/slip44:0" },
    };
    delete c.markets[0].price_feed;
    delete c.markets[0].price_feed_schema;
    delete c.markets[0].price_decimals;
    c.discovery_pubkey = "d".repeat(64);
    c.sig = "0".repeat(128);
    c.transports = { nostr: { relays: ["wss://relay.example.com"] } };
    const r = validateCard(c);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
});

test("validateCard: accepts a one-sided market (the other side disabled with 0/0)", () => {
    for (const solves of ["base", "quote"] as const) {
        const r = validateCard({
            version: 0,
            name: "alice",
            markets: [makeOneSidedMarket(solves)],
        });
        assert.equal(r.ok, true, `${solves}: ${JSON.stringify(r.errors)}`);
    }
});

const CARD_REJECTIONS: Array<{ name: string; mutate: (c: any) => void; expect: RegExp }> = [
    // 2, not 1: 1 became a REAL version when EVM corridors landed, so the old
    // fixture stopped testing "unknown version" and started testing a valid one.
    { name: "bad version", mutate: (c) => (c.version = 2), expect: /version/ },
    { name: "bad name pattern", mutate: (c) => (c.name = "Alice"), expect: /name/ },
    {
        name: "additional property",
        mutate: (c) => (c.extra = true),
        expect: /not an allowed property/,
    },
    {
        name: "asset additional property",
        mutate: (c) => (c.markets[0].base_asset.extra = true),
        expect: /base_asset\/extra is not an allowed property/,
    },
    {
        name: "base min > max",
        mutate: (c) => (c.markets[0].min_base_amount = "9000000"),
        expect: /min_base_amount \(9000000\) > max_base_amount/,
    },
    {
        name: "quote min > max",
        mutate: (c) => (c.markets[0].min_quote_amount = "2000000000000000"),
        expect: /min_quote_amount \(2000000000000000\) > max_quote_amount/,
    },
    {
        name: "missing limit field",
        mutate: (c) => delete c.markets[0].max_quote_amount,
        expect: /max_quote_amount must be a decimal string/,
    },
    {
        name: "zero min on an enabled side",
        mutate: (c) => (c.markets[0].min_quote_amount = "0"),
        expect: /min_quote_amount must be >= 1 when max_quote_amount > 0/,
    },
    {
        name: "number amount (wrong encoding)",
        mutate: (c) => (c.markets[0].max_quote_amount = 5000000),
        expect: /max_quote_amount must be a decimal string/,
    },
    {
        name: "non-canonical amount (leading zeros)",
        mutate: (c) => (c.markets[0].min_base_amount = "0100"),
        expect: /min_base_amount must be a decimal string/,
    },
    {
        name: "both sides disabled",
        mutate: (c) => {
            c.markets[0].min_base_amount = "0";
            c.markets[0].max_base_amount = "0";
            c.markets[0].min_quote_amount = "0";
            c.markets[0].max_quote_amount = "0";
        },
        expect: /at least one side/,
    },
    {
        name: "identical legs",
        mutate: (c) => {
            c.markets[0].quote_asset = { ...c.markets[0].base_asset };
            delete c.markets[0].price_feed;
            delete c.markets[0].price_feed_schema;
            delete c.markets[0].price_decimals;
        },
        expect: /market legs must differ/,
    },
    {
        name: "feed on a same-asset corridor market",
        mutate: (c) => {
            c.markets[0].quote_asset = {
                ...c.markets[0].base_asset,
                id: "bolt11:bitcoin/slip44:0",
            };
        },
        expect: /must be absent on a same-asset market/,
    },
    {
        name: "cross-asset market without a feed",
        mutate: (c) => {
            delete c.markets[0].price_feed;
            delete c.markets[0].price_feed_schema;
            delete c.markets[0].price_decimals;
        },
        expect: /is required when the sides carry different assets/,
    },
    {
        name: "arkade side not base",
        mutate: (c) => {
            c.markets[0].base_asset = { ...c.markets[0].base_asset, id: "bolt11:bitcoin/slip44:0" };
        },
        expect: /must be the base side/,
    },
    {
        // "liquid" is not a recognised chain namespace — now an ordinary
        // asset-id pattern rejection, since the corridor is bundled into the id
        // rather than living in a separate field an "unknown corridor" enum
        // check could target.
        name: "unknown corridor",
        mutate: (c) => (c.markets[0].quote_asset.id = "liquid:bitcoin/slip44:0"),
        expect: /quote_asset\/id must be/,
    },
    {
        name: "corridor market without the RFQ rendezvous",
        mutate: (c) => {
            c.markets[0].quote_asset = {
                ...c.markets[0].base_asset,
                id: "bolt11:bitcoin/slip44:0",
            };
            delete c.markets[0].price_feed;
            delete c.markets[0].price_feed_schema;
            delete c.markets[0].price_decimals;
        },
        expect: /transports is required when any market has a non-arkade corridor/,
    },
    {
        name: "corridor market without discovery_pubkey",
        mutate: (c) => {
            c.transports = RELAYS;
            c.markets[0].quote_asset = {
                ...c.markets[0].base_asset,
                id: "bolt11:bitcoin/slip44:0",
            };
            delete c.markets[0].price_feed;
            delete c.markets[0].price_feed_schema;
            delete c.markets[0].price_decimals;
        },
        expect: /discovery_pubkey is required when any market has a non-arkade corridor/,
    },
    {
        name: "EVM corridor market on a version 0 card",
        mutate: (c) => {
            c.discovery_pubkey = "d".repeat(64);
            c.transports = RELAYS;
            c.markets[0].quote_asset = {
                id: "eip155:1/erc20:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
                name: "USD Coin",
                ticker: "USDC",
                decimals: 6,
            };
        },
        expect: /version must be 1 when a market uses a corridor introduced after version 0/,
    },
    {
        name: "non-ws[s] relay",
        mutate: (c) => (c.transports = { nostr: { relays: ["https://relay.example.com"] } }),
        expect: /must be a ws\[s\]:\/\/ URL/,
    },
    {
        name: "empty relays list",
        mutate: (c) => (c.transports = { nostr: { relays: [] } }),
        expect: /transports\/nostr\/relays/,
    },
    {
        name: "missing relays key",
        mutate: (c) => (c.transports = { nostr: { read: true } }),
        expect: /transports\/nostr\/relays/,
    },
    {
        name: "empty transports map",
        mutate: (c) => (c.transports = {}),
        expect: /transports/,
    },
    {
        name: "unsupported relay protocol",
        mutate: (c) => (c.transports = { custom: { relays: ["wss://relay.example.com"] } }),
        expect: /transports/,
    },
    {
        name: "bad relay protocol",
        mutate: (c) => (c.transports = { "Nostr!": { relays: ["wss://relay.example.com"] } }),
        expect: /transports\/Nostr!/,
    },
    { name: "bad asset id", mutate: (c) => (c.markets[0].base_asset.id = "xyz"), expect: /id/ },
    {
        name: "bad price feed schema",
        mutate: (c) => (c.markets[0].price_feed_schema.price_path = "bitcoin/usd"),
        expect: /JSON Pointer/,
    },
    {
        name: "malformed price feed URL",
        mutate: (c) => (c.markets[0].price_feed = "http://"),
        expect: /price_feed/,
    },
    {
        name: "empty directional price feeds",
        mutate: (c) => (c.markets[0].price_feeds = {}),
        expect: /price_feeds must name at least one direction/,
    },
    {
        name: "directional price feed missing schema",
        mutate: (c) =>
            (c.markets[0].price_feeds = {
                base: { price_feed: "https://feed.example.com/bid" },
            }),
        expect: /price_feeds\/base\/price_feed_schema is required/,
    },
    {
        name: "malformed directional price feed URL",
        mutate: (c) =>
            (c.markets[0].price_feeds = {
                quote: {
                    price_feed: "http://",
                    price_feed_schema: { type: "json", price_path: "/price" },
                },
            }),
        expect: /price_feeds\/quote\/price_feed/,
    },
    {
        name: "unknown directional price feed key",
        mutate: (c) =>
            (c.markets[0].price_feeds = {
                buy: {
                    price_feed: "https://feed.example.com/ask",
                    price_feed_schema: { type: "json", price_path: "/price" },
                },
            }),
        expect: /price_feeds\/buy is not an allowed property/,
    },
    {
        name: "price_decimals above 18",
        mutate: (c) => (c.markets[0].price_decimals = 19),
        expect: /price_decimals must be an integer in -18\.\.18/,
    },
    { name: "fee out of range", mutate: (c) => (c.markets[0].fee_bps = 20_000), expect: /fee_bps/ },
    {
        name: "sig without pubkey",
        mutate: (c) => (c.sig = "0".repeat(128)),
        expect: /discovery_pubkey/,
    },
    { name: "empty markets", mutate: (c) => (c.markets = []), expect: /markets/ },
    { name: "missing required", mutate: (c) => delete c.markets[0].fee_bps, expect: /fee_bps/ },
    {
        name: "non-canonical fee_flat",
        mutate: (c) => (c.markets[0].fee_flat = "01"),
        expect: /fee_flat/,
    },
    {
        name: "non-canonical solver_fee flat",
        mutate: (c) => (c.markets[0].solver_fee = { base: { flat: "01" } }),
        expect: /solver_fee\/base\/flat/,
    },
    {
        name: "market fee_bps wider than every solver_fee spread",
        mutate: (c) => (c.markets[0].solver_fee = { base: { bps: 5 } }),
        expect: /fee_bps must equal the widest/,
    },
    {
        name: "solver_fee bps wider than the market fee_bps",
        mutate: (c) => (c.markets[0].solver_fee = { base: { bps: 31 } }),
        expect: /fee_bps must equal the widest/,
    },
    {
        name: "unknown solver_fee key",
        mutate: (c) => (c.markets[0].solver_fee = { fixed: { flat: "330" } }),
        expect: /solver_fee\/fixed/,
    },
    {
        name: "solver_fee not an object",
        mutate: (c) => (c.markets[0].solver_fee = "30"),
        expect: /solver_fee/,
    },
    {
        name: "non-boolean carrier charge",
        mutate: (c) => (c.markets[0].charges_delivered_carrier = "yes"),
        expect: /charges_delivered_carrier/,
    },
    {
        name: "negative fee_flat",
        mutate: (c) => (c.markets[0].fee_flat = "-1"),
        expect: /fee_flat/,
    },
];

for (const { name, mutate, expect } of CARD_REJECTIONS) {
    test(`validateCard rejects: ${name}`, () => {
        const c = validCard();
        mutate(c);
        const r = validateCard(c);
        assert.equal(r.ok, false, `${name} should fail`);
        assert.match(r.errors.join("\n"), expect);
    });
}

test("validateIndex: accepts a well-formed index", () => {
    const r = validateIndex(validIndex(), "bitcoin");
    assert.equal(r.ok, true, JSON.stringify(r.errors));
});

test("validateIndex: tolerates unknown forward-compatible fields", () => {
    const idx = validIndex();
    idx.future_field = 123;
    idx.markets[0].future_market_field = "x";
    assert.equal(validateIndex(idx, "bitcoin").ok, true);
});

test("validateIndex: rejects unknown version", () => {
    const idx = validIndex();
    idx.version = 1;
    assert.match(validateIndex(idx).errors.join("\n"), /version/);
});

test("validateIndex: rejects a network mismatch", () => {
    const r = validateIndex(validIndex(), "signet");
    assert.equal(r.ok, false);
    assert.match(r.errors.join("\n"), /expected "signet"/);
});

test("validateIndex: rejects a bad commit and a market missing solver", () => {
    const idx = validIndex();
    idx.commit = "nothex";
    delete idx.markets[0].solver;
    const r = validateIndex(idx, "bitcoin");
    assert.equal(r.ok, false);
    assert.match(r.errors.join("\n"), /commit/);
    assert.match(r.errors.join("\n"), /solver/);
});

test("validateIndex: rejects a v0 id that names another asset than its caip19_id", () => {
    const idx = validIndex();
    const { base_asset, quote_asset } = idx.markets[0];
    idx.markets[0] = {
        ...idx.markets[0],
        base_asset: { ...base_asset, id: "btc", caip19_id: base_asset.id },
        quote_asset: { ...quote_asset, id: "a".repeat(68), caip19_id: quote_asset.id },
        pair: "BTC/USDT",
    };
    assert.equal(validateIndex(idx, "bitcoin").ok, true, validateIndex(idx).errors.join("\n"));
    idx.markets[0].base_asset.id = "c".repeat(68);
    assert.deepEqual(validateIndex(idx, "bitcoin").errors, [
        "/markets/0/base_asset/id must be the v0 projection of caip19_id",
    ]);
});

test("validateIndex: a v0 id that refuses string conversion is an error, not a throw", () => {
    const idx = validIndex();
    const { base_asset } = idx.markets[0];
    const id = JSON.parse('{"toString":null}') as string;
    idx.markets[0] = {
        ...idx.markets[0],
        base_asset: { ...base_asset, id, caip19_id: base_asset.id },
    };
    assert.deepEqual(validateIndex(idx, "bitcoin").errors, [
        '/markets/0/base_asset/id must be "btc" or 68 lowercase hex chars',
    ]);
});

test("validateIndex: rejects a market whose ids name another network than the index", () => {
    const idx = validIndex();
    idx.network = "signet";
    assert.deepEqual(validateIndex(idx, "signet").errors, [
        '/markets/0 base_asset/id names network "bitcoin", expected "signet" for this index',
        '/markets/0 quote_asset/id names network "bitcoin", expected "signet" for this index',
    ]);
    const dual = validIndex();
    dual.markets[0] = {
        ...makeCorridorMarket("lightning"),
        base_asset: {
            ...dual.markets[0].base_asset,
            id: "btc",
            caip19_id: "arkade:signet/slip44:1",
        },
        quote_asset: {
            ...dual.markets[0].base_asset,
            id: "btc",
            caip19_id: "bolt11:signet/slip44:1",
        },
        quote_corridor: "lightning",
        pair: "BTC/lightning:BTC",
        solver: "bob",
    };
    assert.match(validateIndex(dual, "bitcoin").errors.join("\n"), /names network "signet"/);
});

test("validateIndex: rejects two solvers entries with one name", () => {
    const idx = validIndex();
    const entry = (pk: string) => ({ name: "carol", discovery_pubkey: pk, transports: RELAYS });
    idx.solvers = [entry("a".repeat(64))];
    assert.equal(validateIndex(idx, "bitcoin").ok, true);
    idx.solvers.push(entry("b".repeat(64)));
    assert.deepEqual(validateIndex(idx, "bitcoin").errors, [
        "/solvers/1/name duplicates an earlier entry",
    ]);
});

// Cards and index entries part ways here, and the difference is deliberate.
// `validateCard` is strict, so a card carrying emulator_pubkey is rejected;
// index entries are checked non-strictly, so a registry still publishing the
// stale key is tolerated rather than made unreadable by an updated client.
// index.schema.json is additionalProperties:false and does reject it — the
// permissive path is this client's, not the schema's.
test("validateIndex: ignores a stale emulator_pubkey on a market entry", () => {
    const idx = validIndex();
    idx.markets[0].emulator_pubkey = "c".repeat(64);
    const r = validateIndex(idx, "bitcoin");
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal(Object.hasOwn(r.value!.markets[0], "emulator_pubkey"), true);
});

/**
 * The rejection MESSAGE, not just the rejection.
 *
 * `ASSET_ID` accepts four forms and the message listed three: `native` was
 * added to the pattern and not to the sentence beside it. Every test passed,
 * because tests check what a validator ACCEPTS and nothing had ever read what
 * it says when it refuses — so a solver author submitting a bad id would have
 * been told, authoritatively, that a form the code accepts is not valid.
 *
 * Driven from `ASSET_ID_FORMS`, which is now the single list the pattern and
 * the message are both built from — so a fifth form extends this test with it
 * and cannot be asserted about in only one place. An earlier version of this
 * test claimed to assert "against the pattern" while iterating a hand-copied
 * list of four strings, which is the same coupling-by-copying that produced the
 * drift it was written to catch: adding an alternative and forgetting the
 * sentence left it green.
 */
const BASE_ASSET_ID_PATH = "/markets/0/base_asset/id ";

test("validateCard: the asset-id message names every form the pattern accepts", () => {
    const card = validCard();
    card.markets[0].base_asset = { ...card.markets[0].base_asset, id: "not-an-asset-id" };
    const r = validateCard(card);
    assert.equal(r.ok, false);
    // Scoped to the asset under test. A bare "/id " matches the quote asset's
    // error too, which reads the same but is not the one this sets up.
    const message = r.errors.find((e) => e.startsWith(BASE_ASSET_ID_PATH)) ?? "";
    for (const { describedAs } of ASSET_ID_FORMS) {
        assert.ok(
            message.includes(describedAs),
            `rejection message omits ${describedAs}: ${message}`,
        );
    }
});

/**
 * The other half of the binding: each form the list describes is one the
 * pattern actually accepts.
 *
 * Without this, `ASSET_ID_FORMS` could grow an entry whose `pattern` is wrong
 * and only the sentence would change — the message would advertise a form the
 * validator refuses, which is the same lie as the original drift with the
 * direction reversed.
 */
test("validateCard: every form ASSET_ID_FORMS describes is one the pattern accepts", () => {
    const NETWORK_REF = "(?:bitcoin|signet|mutinynet|regtest)";
    const BTC_SLIP44_REF = "(?:bitcoin/slip44:0|(?:signet|mutinynet|regtest)/slip44:1)";
    const sample: Record<string, string> = {
        [`arkade:${BTC_SLIP44_REF}`]: "arkade:bitcoin/slip44:0",
        [`arkade:${NETWORK_REF}/asset:[0-9a-f]{68}`]: `arkade:bitcoin/asset:${"a".repeat(68)}`,
        [`bolt11:${BTC_SLIP44_REF}`]: "bolt11:mutinynet/slip44:1",
        [`bolt11:${NETWORK_REF}/asset:[0-9a-f]{68}`]: `bolt11:bitcoin/asset:${"a".repeat(68)}`,
        [`bitcoin:${BTC_SLIP44_REF}`]: "bitcoin:bitcoin/slip44:0",
        [`bitcoin:${NETWORK_REF}/asset:[0-9a-f]{68}`]: `bitcoin:bitcoin/asset:${"a".repeat(68)}`,
        "eip155:[1-9][0-9]{0,31}/slip44:(?:0|[1-9][0-9]{0,9})": "eip155:1/slip44:60",
        "eip155:[1-9][0-9]{0,31}/erc20:0x[0-9a-f]{40}": `eip155:1/erc20:0x${"b".repeat(40)}`,
    };
    for (const { pattern } of ASSET_ID_FORMS) {
        const value = sample[pattern];
        assert.ok(value !== undefined, `no sample id for the form ${pattern} — add one`);
        const card = validCard();
        card.markets[0].base_asset = { ...card.markets[0].base_asset, id: value };
        const r = validateCard(card);
        // Scoped, so a form that breaks a DIFFERENT asset's id cannot be reported
        // against whichever form this loop happens to reach first — which is how an
        // earlier version of this test blamed "btc" for a mutation to the 68-hex
        // form, and would have sent a reader to the wrong line.
        assert.ok(
            !r.errors.some((e) => e.startsWith(BASE_ASSET_ID_PATH)),
            `ASSET_ID_FORMS describes ${pattern} but the pattern rejects ${value}`,
        );
    }
});

function cardWithEip155Reference(reference: string): any {
    const card = validCard();
    card.version = 1;
    card.discovery_pubkey = "d".repeat(64);
    card.transports = { nostr: { relays: ["wss://relay.example.com"] } };
    card.markets[0].quote_asset = {
        id: `eip155:${reference}/slip44:60`,
        name: "Ether",
        ticker: "ETH",
        decimals: 18,
    };
    return card;
}

test("validateCard: accepts a 32-character EIP-155 reference allowed by CAIP-2", () => {
    const result = validateCard(cardWithEip155Reference("1".repeat(32)));

    assert.equal(result.ok, true, result.errors.join("; "));
});

test("validateCard: rejects an EIP-155 reference beyond the CAIP-2 limit", () => {
    const result = validateCard(cardWithEip155Reference("1".repeat(33)));

    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => error.startsWith("/markets/0/quote_asset/id ")));
});
