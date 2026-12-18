import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join, posix } from "node:path";
import { Ajv } from "ajv";
import addFormats from "ajv-formats";
import {
    AMOUNT_PATTERN,
    ASSET_ID_FORMS,
    ASSET_KEYS,
    CORRIDORS,
    LEGACY_ASSET_ID,
    MAX_ASSET_DECIMALS,
    MAX_RELAYS,
    NETWORKS,
    legacyAssetId,
    legacyMarketCorridor,
    marketPairKey,
    selectMarkets,
    validateIndex,
    type Network,
} from "../src/index.ts";
import { reduceNetwork, unknownNetworks } from "../src/registry.ts";
// @ts-expect-error The frozen 0.2.3 snapshot is plain JS without types.
import { validateIndex as validateIndexV023 } from "./compat/v023-validate.js";

const here = dirname(fileURLToPath(import.meta.url));
const FIXED_META = { generatedAt: 1700000000, commit: "a".repeat(40) };
const {
    cards: CARDS,
    golden: GOLDEN,
}: { cards: Record<string, any>; golden: Record<string, any> } = JSON.parse(
    readFileSync(join(here, "registry.fixtures.json"), "utf8"),
);

const readSchema = (name: string) =>
    JSON.parse(readFileSync(join(here, "..", "schema", name), "utf8"));
const card = (path: string) => structuredClone(CARDS[path]);

function compile(name: string) {
    const ajv = new Ajv({ allErrors: true, strict: true });
    // ajv-formats is CommonJS: under NodeNext its default import is the module object.
    addFormats.default(ajv);
    return ajv.compile(readSchema(name));
}

/** Reduce the fixture cards filed under `<dir>/<network>/`, as the CLI reads a registry. */
function reduceDir(dir: string, network: Network) {
    const files = Object.entries(CARDS)
        .filter(([path]) => posix.dirname(path) === `${dir}/${network}`)
        .map(([path, json]) => ({ file: posix.basename(path), raw: JSON.stringify(json) }));
    return reduceNetwork(files, network, FIXED_META);
}

const reduceAll = (dir: string) => NETWORKS.map((network) => reduceDir(dir, network));

test("golden: valid fixtures reduce to the checked-in golden index per network", () => {
    for (const result of reduceAll("valid/solvers")) {
        assert.equal(
            result.ok,
            true,
            `${result.network} should be ok: ${JSON.stringify(result.errors)}`,
        );
        assert.deepEqual(
            result.index,
            GOLDEN[result.network],
            `${result.network} index mismatches golden`,
        );
    }
});

test("a card with negative price_decimals reduces to a valid index", () => {
    const result = reduceDir("valid/negative-price-decimals", "bitcoin");
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    const index = result.index!;
    assert.equal(index.markets[0]?.price_decimals, -2);
    const clientResult = validateIndex(index, "bitcoin");
    assert.equal(clientResult.ok, true, clientResult.errors.join("; "));

    const validate = compile("index.schema.json");
    assert.equal(validate(index), true, JSON.stringify(validate.errors));
    index.markets[0]!.price_decimals = -19;
    assert.equal(validate(index), false);
    assert.ok(
        validate.errors?.some(
            ({ keyword, instancePath }) =>
                keyword === "minimum" && instancePath === "/markets/0/price_decimals",
        ),
    );
});

test("determinism: same inputs produce byte-identical output across runs", () => {
    assert.equal(
        JSON.stringify(reduceAll("valid/solvers")),
        JSON.stringify(reduceAll("valid/solvers")),
    );
});

test("sort order: within a pair, ascending fee_bps, ties broken by solver name", () => {
    const result = reduceDir("valid/solvers", "bitcoin");
    assert.equal(result.ok, true);
    // corridor-solver's arkade/bolt11 market is its own leg pair, after the BTC/USDT group.
    assert.deepEqual(
        result.index!.markets.map((m) => m.solver),
        ["alice", "carol", "bob", "corridor-solver"],
    );
});

// The signed-solver fixture uses the BIP340 test-vector #1 key. Re-sign an edited fixture with
// schnorr.sign(cardDigest(card), key), cardDigest from src/canonical.ts.
test("signed card: valid signature verifies; discovery_pubkey and transports propagate to the index", () => {
    const result = reduceDir("valid/solvers", "signet");
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    const entry = result.index!.markets.find((m) => m.solver === "signed-solver");
    assert.ok(entry);
    assert.equal(
        entry.discovery_pubkey,
        "dff1d77f2a671c5f36183726db2341be58feae1da2deced843240f7b502ba659",
    );
    assert.deepEqual(entry.transports, {
        nostr: { relays: ["wss://relay.example.com", "wss://relay2.example.com"] },
    });
});

// The corridor-solver fixture uses the same BIP340 test-vector #1 key.
test("a corridor card carrying no emulator_pubkey reduces cleanly", () => {
    const result = reduceDir("valid/solvers", "bitcoin");
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    const entry = result.index!.markets.find((m) => m.solver === "corridor-solver");
    assert.ok(entry);
    assert.equal(
        entry.discovery_pubkey,
        "dff1d77f2a671c5f36183726db2341be58feae1da2deced843240f7b502ba659",
    );
    assert.equal(
        Object.keys(entry).some((k) => k.includes("emulator")),
        false,
    );
});

test("corridor markets group by leg pair: bolt11 and bitcoin(onchain) BTC/BTC stay distinct", () => {
    const result = reduceDir("valid/solvers", "signet");
    assert.equal(result.ok, true);
    assert.deepEqual(
        result.index!.markets.map((m) => marketPairKey(m)),
        [
            "arkade:signet/slip44:1/bitcoin:signet/slip44:1",
            "arkade:signet/slip44:1/bolt11:signet/slip44:1",
            "bolt11:signet/slip44:1/bitcoin:signet/slip44:1",
        ],
    );
});

test("mixed: a broken network fails independently without blocking sibling networks", () => {
    const byNetwork = Object.fromEntries(reduceAll("mixed/solvers").map((r) => [r.network, r]));
    assert.equal(byNetwork.bitcoin!.ok, true);
    assert.equal(byNetwork.signet!.ok, false);
    assert.equal(byNetwork.mutinynet!.ok, true);
    assert.equal(byNetwork.regtest!.ok, true);
});

// Card rules live in validate.test.ts; these are the checks only the reducer makes.
const REJECTION_CASES: Array<{ case: string; expect: string }> = [
    { case: "name-mismatch", expect: "does not match filename" },
    { case: "duplicate-name", expect: "duplicate name" },
    {
        case: "network-mismatch",
        expect: 'names network "mutinynet" but this card lives under the "bitcoin" directory',
    },
    { case: "tampered-sig", expect: "sig does not verify" },
    { case: "pointer-bad-sig", expect: "sig does not verify" },
];

for (const { case: caseName, expect } of REJECTION_CASES) {
    test(`rejects: ${caseName}`, () => {
        const result = reduceDir(`invalid/${caseName}`, "bitcoin");
        assert.equal(result.ok, false, `${caseName} should fail validation`);
        const allMessages = result.errors.flatMap((e) => e.messages).join("\n");
        assert.ok(allMessages.includes(expect), `${caseName}: ${allMessages}`);
    });
}

test("the reducer admits exactly the relay and price_feed strings the card schema admits", () => {
    const validate = compile("card.schema.json");
    const rests = [
        "relay.example.com",
        "127.0.0.1:7000/a?b=c#d",
        "[::1]:443",
        "[",
        "relay.example.com/{x}",
        'relay.example.com/"q"',
        "relay.example.com/%zz",
        "relay.example.com/a\\b",
        "relay.example.com/é",
    ];
    const schemes = [
        ["wss://", "https://"],
        ["ws://", "http://"],
        ["WSS://", "HTTPS://"],
    ];
    const verdicts = rests.flatMap((rest) =>
        schemes.flatMap(([relayScheme, feedScheme]) => {
            const relay = card("valid/solvers/bitcoin/alice.json");
            relay.discovery_pubkey = "d".repeat(64);
            relay.transports = { nostr: { relays: [relayScheme + rest] } };
            const feed = card("valid/solvers/bitcoin/alice.json");
            feed.markets[0].price_feed = feedScheme + rest;
            const directional = card("valid/solvers/bitcoin/alice.json");
            directional.markets[0].price_feeds = {
                quote: {
                    price_feed: feedScheme + rest,
                    price_feed_schema: { type: "json", price_path: "/price" },
                },
            };
            return [relay, feed, directional].map((c) => {
                const files = [{ file: "alice.json", raw: JSON.stringify(c) }];
                const schemaOk = validate(c);
                const label = JSON.stringify(
                    c.transports ??
                        c.markets[0].price_feeds?.quote?.price_feed ??
                        c.markets[0].price_feed,
                );
                assert.equal(reduceNetwork(files, "bitcoin", FIXED_META).ok, schemaOk, label);
                return schemaOk;
            });
        }),
    );
    assert.ok(verdicts.includes(true) && verdicts.includes(false));
});

test("the reducer carries directional price feeds and the index schema accepts them", () => {
    const directional = card("valid/solvers/bitcoin/alice.json");
    directional.markets[0].price_feeds = {
        base: {
            price_feed: "https://sell.example.com/btc",
            price_feed_schema: { type: "json", price_path: "/bid" },
        },
        quote: {
            price_feed: "https://buy.example.com/btc",
            price_feed_schema: { type: "json", price_path: "/ask" },
        },
    };
    const result = reduceNetwork(
        [{ file: "alice.json", raw: JSON.stringify(directional) }],
        "bitcoin",
        FIXED_META,
    );
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.deepEqual(result.index!.markets[0]!.price_feeds, directional.markets[0].price_feeds);
    const validate = compile("index.schema.json");
    assert.equal(validate(result.index), true, JSON.stringify(validate.errors));
});

test("a card with malformed relays or price_feed is reported, not thrown on", () => {
    const broken = card("valid/solvers/bitcoin/alice.json");
    broken.discovery_pubkey = "d".repeat(64);
    broken.transports = { nostr: { relays: "wss://relay.example.com" } };
    broken.markets[0].price_feed = 5;
    const files = [{ file: "alice.json", raw: JSON.stringify(broken) }];
    assert.equal(reduceNetwork(files, "bitcoin", FIXED_META).ok, false);
});

test("reduction fails rather than publish an index its readers refuse", () => {
    const reduce = (c: unknown, meta = FIXED_META) => {
        const files = [{ file: "alice.json", raw: JSON.stringify(c) }];
        const result = reduceNetwork(files, "bitcoin", meta);
        assert.equal(result.ok, false);
        return result.errors.map((e) => `${e.file}: ${e.messages.join("; ")}`).join("\n");
    };
    const alice = card("valid/solvers/bitcoin/alice.json");
    const nan = { ...FIXED_META, generatedAt: Number.NaN };
    assert.match(reduce(alice, nan), /^generated index: \/generated_at must/);
    assert.match(
        reduce(alice, { ...FIXED_META, commit: "abc" }),
        /^generated index: \/commit must/,
    );
    alice.markets[0].quote_asset.ticker = "USD Coin";
    assert.match(reduce(alice), /^alice\.json: \/markets\/0 derives the v0 pair "BTC\/USD Coin"/);
    alice.markets[0].quote_asset.ticker = "USD.C-1_x";
    const ok = reduceNetwork(
        [{ file: "alice.json", raw: JSON.stringify(alice) }],
        "bitcoin",
        FIXED_META,
    );
    assert.equal(ok.ok, true, JSON.stringify(ok.errors));
});

test("cli: refuses a missing solvers/ root, an unknown flag and a bad timestamp; creates --out", () => {
    const cli = join(here, "..", "src", "cli.ts");
    const run = (cwd: string, ...args: string[]) =>
        spawnSync(process.execPath, ["--experimental-strip-types", cli, ...args], {
            cwd,
            encoding: "utf8",
            env: { ...process.env, GITHUB_STEP_SUMMARY: "" },
        });
    const root = mkdtempSync(join(tmpdir(), "solver-registry-"));
    try {
        assert.match(run(root, "--check").stderr, /^No solvers\/ directory/);
        mkdirSync(join(root, "solvers", "bitcoin"), { recursive: true });
        const alice = JSON.stringify(card("valid/solvers/bitcoin/alice.json"));
        writeFileSync(join(root, "solvers", "bitcoin", "alice.json"), alice);
        assert.notEqual(run(root, "--chek").status, 0);
        assert.equal(run(root, "--check", "--generated-at=abc").status, 1);
        const written = run(
            root,
            "--out=dist/v0",
            `--commit=${"a".repeat(40)}`,
            "--generated-at=7",
        );
        assert.equal(written.status, 0, written.stderr);
        const index = JSON.parse(readFileSync(join(root, "dist", "v0", "bitcoin.json"), "utf8"));
        assert.equal(index.generated_at, 7);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("index solvers: every card with a discovery_pubkey, pointers included, sorted by name", () => {
    const mutinynet = reduceDir("valid/solvers", "mutinynet");
    assert.equal(mutinynet.ok, true, JSON.stringify(mutinynet.errors));
    assert.deepEqual(mutinynet.index!.markets, []);
    // pointer.json is read after pointer-solver.json ("-" < "."), so this order is the sort's.
    assert.deepEqual(mutinynet.index!.solvers, [
        {
            name: "pointer",
            discovery_pubkey: "f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9",
            transports: { nostr: { relays: ["wss://relay2.example.com"] } },
        },
        {
            name: "pointer-solver",
            discovery_pubkey: "dff1d77f2a671c5f36183726db2341be58feae1da2deced843240f7b502ba659",
            transports: { nostr: { relays: ["wss://relay.example.com"] } },
        },
    ]);
    const bitcoin = reduceDir("valid/solvers", "bitcoin");
    assert.deepEqual(
        bitcoin.index!.solvers!.map((s) => s.name),
        ["corridor-solver"],
        "keyless spot cards have nothing to resolve",
    );
});

test("a card placed outside a known network directory is flagged", () => {
    assert.deepEqual(unknownNetworks(["bitcoin", "testnet"]), ["testnet"]);
});

test("NETWORKS constant covers bitcoin, signet, mutinynet, regtest", () => {
    assert.deepEqual([...NETWORKS], ["bitcoin", "signet", "mutinynet", "regtest"]);
});

test("the schemas' amount definitions match the client's AMOUNT_PATTERN", () => {
    // "^(0|[1-9][0-9]{0,29})$" minus the zero alternative.
    const enabled = AMOUNT_PATTERN.source.replace("(0|", "").replace(")$", "$");
    for (const name of ["card.schema.json", "index.schema.json"]) {
        const schema = readSchema(name);
        assert.equal(schema.definitions.amount.pattern, AMOUNT_PATTERN.source, name);
        assert.equal(schema.definitions.enabledAmount.pattern, enabled, name);
    }
});

// Third-party consumers run the schemas, so a form the client admits but a schema refuses
// surfaces as "this registry accepts a card my validator rejects".
test("the schemas' asset definitions match the client's ASSET_KEYS and decimals bound", () => {
    const assetIdPattern = `^(${ASSET_ID_FORMS.map((f) => f.pattern).join("|")})$`;
    for (const [name, caipKey, keys] of [
        ["card.schema.json", "id", [...ASSET_KEYS]],
        ["index.schema.json", "caip19_id", [...ASSET_KEYS, "caip19_id"]],
    ] as const) {
        const asset = readSchema(name).definitions.asset;
        assert.deepEqual(asset.required, [...ASSET_KEYS], name);
        assert.deepEqual(Object.keys(asset.properties).sort(), [...keys].sort(), name);
        assert.equal(asset.properties[caipKey].pattern, assetIdPattern, name);
        assert.equal(asset.properties.decimals.minimum, 0, name);
        assert.equal(asset.properties.decimals.maximum, MAX_ASSET_DECIMALS, name);
    }
    const index = readSchema("index.schema.json");
    assert.equal(index.definitions.asset.properties.id.pattern, LEGACY_ASSET_ID.source);
    const cardSchema = readSchema("card.schema.json");
    assert.deepEqual(cardSchema.definitions.legacyAsset.required, [...ASSET_KEYS]);
    assert.equal(cardSchema.definitions.legacyAsset.properties.id.pattern, LEGACY_ASSET_ID.source);
});

// The reducer copies a market with `...market`, so any field the card admits reaches the index.
test("every market field the card schema admits is carriable by the index schema", () => {
    const cardProps = Object.keys(
        readSchema("card.schema.json").properties.markets.items.properties,
    );
    const indexItems = readSchema("index.schema.json").properties.markets.items;
    assert.equal(
        indexItems.additionalProperties,
        false,
        "guard assumes the index closes its market object",
    );
    const missing = cardProps.filter((k) => !(k in indexItems.properties));
    assert.deepEqual(
        missing,
        [],
        `card market fields the index schema would reject: ${missing.join(", ")}`,
    );
});

test("card schema accepts both complete market shapes but rejects a hybrid", () => {
    const validate = compile("card.schema.json");
    const canonical = card("valid/solvers/bitcoin/alice.json");
    const legacy = card("legacy/solvers/mutinynet/ln-solver-mutinynet.json");

    assert.equal(validate(canonical), true, JSON.stringify(validate.errors));
    assert.equal(validate(legacy), true, JSON.stringify(validate.errors));
    canonical.markets[0].pair = "BTC/USDT";
    assert.equal(
        validate(canonical),
        false,
        "canonical ids plus a legacy pair must not form a third wire shape",
    );
});

test("the archived legacy signed card reduces to an index the current client accepts", () => {
    const result = reduceDir("legacy/solvers", "mutinynet");
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.equal(result.index!.markets.length, 2);
    assert.equal(validateIndex(result.index, "mutinynet").ok, true);
    assert.equal(result.index!.markets[0]!.base_asset.caip19_id, undefined);
});

test("every CORRIDORS entry appears as a chain namespace in the schemas' asset id pattern, and the relay bound matches", () => {
    for (const [name, caipKey] of [
        ["card.schema.json", "id"],
        ["index.schema.json", "caip19_id"],
    ] as const) {
        const idPattern = readSchema(name).definitions.asset.properties[caipKey].pattern as string;
        for (const corridor of CORRIDORS) {
            assert.ok(
                idPattern.includes(`${corridor}:`),
                `${name}: asset id pattern must embed "${corridor}:"`,
            );
        }
    }
    assert.equal(
        readSchema("card.schema.json").definitions.transports.properties.nostr.properties.relays
            .maxItems,
        MAX_RELAYS,
    );
    assert.equal(
        readSchema("index.schema.json").properties.markets.items.properties.transports.properties
            .nostr.properties.relays.maxItems,
        MAX_RELAYS,
    );
});

test("golden indexes validate under the client's validateIndex", () => {
    for (const network of NETWORKS) {
        const r = validateIndex(GOLDEN[network], network);
        assert.equal(r.ok, true, `${network}: ${r.errors.join("; ")}`);
    }
});

test("deprecated index fields: a v1 CAIP-19 card reduces to both the new ids and the derived v0 fields", () => {
    const bitcoin = reduceDir("valid/solvers", "bitcoin");
    const bolt11 = bitcoin.index!.markets.find((m) => m.solver === "corridor-solver")!;
    assert.equal(bolt11.quote_asset.caip19_id, "bolt11:bitcoin/slip44:0");
    assert.equal(bolt11.quote_asset.id, "btc", "the published id is down-projected for v0");
    assert.equal(bolt11.pair, "BTC/lightning:BTC");
    assert.equal(bolt11.quote_corridor, "lightning");
    assert.ok(
        !bolt11.pair!.includes("bolt11"),
        "a v0 consumer has never heard of the bolt11 namespace",
    );

    const signet = reduceDir("valid/solvers", "signet");
    const bothLegs = signet.index!.markets.find((m) => m.base_corridor !== undefined)!;
    assert.equal(bothLegs.pair, "lightning:BTC/onchain:BTC");
    assert.equal(bothLegs.base_corridor, "lightning");
    assert.equal(bothLegs.quote_corridor, "onchain");
    assert.equal(bothLegs.base_asset.id, "btc");
    assert.equal(bothLegs.quote_asset.id, "btc");
});

test("a market with no v0 asset id is held out of the index and reported", () => {
    const regtest = reduceDir("valid/solvers", "regtest");
    assert.equal(regtest.ok, true);
    assert.deepEqual(regtest.index!.markets, [], "the EVM fixture's markets must not be published");
    assert.equal(regtest.excluded!.length, 2);
    for (const held of regtest.excluded!) {
        assert.match(held, /^evm-solver: arkade:regtest\/slip44:1 -> eip155:1\//);
    }

    assert.equal(
        legacyAssetId("eip155:1/erc20:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"),
        undefined,
    );
    assert.equal(legacyAssetId("eip155:1/slip44:60"), undefined);
    assert.equal(legacyAssetId("arkade:bitcoin/slip44:0"), "btc");
    assert.equal(legacyAssetId("bolt11:mutinynet/slip44:1"), "btc");
    assert.equal(legacyAssetId(`arkade:bitcoin/asset:${"a".repeat(68)}`), "a".repeat(68));
});

test("deprecated index fields are derived from the asset ids, not carried from the card", () => {
    const corridorCard = card("valid/solvers/bitcoin/corridor-solver.json");
    for (const key of ["pair", "base_corridor", "quote_corridor"]) {
        assert.equal(corridorCard.markets[0][key], undefined, `the card must not carry ${key}`);
    }

    const leg = (id: string) => ({
        quote_asset: { id, name: "Bitcoin", ticker: "BTC", decimals: 8 },
    });
    assert.equal(legacyMarketCorridor(leg("bolt11:bitcoin/slip44:0"), "quote"), "lightning");
    assert.equal(legacyMarketCorridor(leg("bitcoin:bitcoin/slip44:0"), "quote"), "onchain");
    assert.equal(legacyMarketCorridor(leg("eip155:1/slip44:60"), "quote"), "eip155");
    assert.equal(legacyMarketCorridor(leg("arkade:bitcoin/slip44:0"), "quote"), "arkade");
});

test("selecting by CAIP-19 id works against a down-projected index", () => {
    const markets = reduceDir("valid/solvers", "signet").index!.markets;
    assert.deepEqual([...new Set(markets.map((m) => m.base_asset.id))], ["btc"]);

    const selected = selectMarkets(markets, {
        baseId: "arkade:signet/slip44:1",
        quoteId: "bolt11:signet/slip44:1",
    });
    assert.equal(selected.length, 1);
    assert.equal(selected[0]!.quote_asset.caip19_id, "bolt11:signet/slip44:1");
    assert.equal(selectMarkets(markets, { baseId: "btc", quoteId: "btc" }).length, 0);
});

// 0.2.3 is all-or-nothing: one bad market discovers zero markets for the whole network.
test("a migrated index still validates under the frozen discovery-client 0.2.3", () => {
    for (const result of reduceAll("valid/solvers")) {
        assert.equal(result.ok, true);
        assert.ok(
            Array.isArray(result.index!.solvers),
            "the root key 0.2.3 has never seen must be present",
        );
        const r = validateIndexV023(result.index!, result.network);
        assert.equal(r.ok, true, `${result.network} is rejected by 0.2.3: ${r.errors.join("; ")}`);
    }
});

test("golden indexes validate under index.schema.json, deprecated fields included", () => {
    const validate = compile("index.schema.json");
    for (const network of NETWORKS) {
        assert.ok(validate(GOLDEN[network]), `${network}: ${JSON.stringify(validate.errors)}`);
    }
});

// The 68-hex reference is the "endianness discriminator (gidx 258 = 0x0102)" entry of
// packages/sdk/src/extension/asset/assetIdVectors.json; keep the two in sync.
const ASSET_ID_VECTOR_REFERENCE =
    "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f200201";
const ASSET_ID_VECTOR = `arkade:bitcoin/asset:${ASSET_ID_VECTOR_REFERENCE}`;
const ASSET_ID_VECTOR_UPPERCASE = `arkade:bitcoin/asset:${ASSET_ID_VECTOR_REFERENCE.toUpperCase()}`;

test("all three copies of the asset identity rule accept the shared vector and reject uppercase", () => {
    const drift = (where: string) =>
        `asset id encoding drifted from @arkade-os/sdk ASSET_ID_VECTORS (${where})`;

    for (const [name, caipKey] of [
        ["card.schema.json", "id"],
        ["index.schema.json", "caip19_id"],
    ] as const) {
        const pattern = new RegExp(readSchema(name).definitions.asset.properties[caipKey].pattern);
        assert.ok(pattern.test(ASSET_ID_VECTOR), drift(name));
        assert.ok(!pattern.test(ASSET_ID_VECTOR_UPPERCASE), drift(`${name}: uppercase`));
        assert.ok(pattern.test("arkade:bitcoin/slip44:0"), drift(`${name}: slip44 sentinel`));
    }

    const index = GOLDEN.bitcoin;
    const withId = (caip19_id: string) => ({
        ...index,
        markets: index.markets.map((m: { quote_asset: object }, i: number) =>
            i === 0
                ? {
                      ...m,
                      quote_asset: { ...m.quote_asset, id: legacyAssetId(caip19_id), caip19_id },
                  }
                : m,
        ),
    });

    const accepted = validateIndex(withId(ASSET_ID_VECTOR), "bitcoin");
    assert.equal(accepted.ok, true, `${drift("validate.ts")}: ${JSON.stringify(accepted.errors)}`);

    const rejected = validateIndex(withId(ASSET_ID_VECTOR_UPPERCASE), "bitcoin");
    assert.equal(rejected.ok, false, drift("validate.ts: uppercase"));
    assert.ok(
        rejected.errors.some((e) => e.includes("quote_asset/caip19_id")),
        drift("validate.ts: uppercase must fail on the id, not incidentally"),
    );
});

test("both schemas enforce the 32-character CAIP-2 bound for EIP-155 references", () => {
    const maximum = `eip155:${"1".repeat(32)}/slip44:60`;
    const overlong = `eip155:${"1".repeat(33)}/slip44:60`;

    for (const [name, caipKey] of [
        ["card.schema.json", "id"],
        ["index.schema.json", "caip19_id"],
    ] as const) {
        const pattern = new RegExp(readSchema(name).definitions.asset.properties[caipKey].pattern);
        assert.equal(pattern.test(maximum), true, `${name} rejects the CAIP-2 maximum`);
        assert.equal(
            pattern.test(overlong),
            false,
            `${name} accepts a reference beyond the CAIP-2 maximum`,
        );
    }
});
