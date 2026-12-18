// Dependency-free runtime validation for solver cards and per-network indexes.
//
// Deliberately hand-rolled rather than schema-driven: Ajv (and most JSON-Schema
// engines) compile validators with `new Function`, which is unavailable under a
// strict browser CSP and throws on Hermes (Expo / React Native). These checks
// mirror `schema/card.schema.json` / `schema/index.schema.json` and the extra
// cross-field rules the reducer enforces, with no `eval` and no dependencies.

import { LEGACY_ASSET_ID, qualifyLegacyAssetId } from "./legacyLegAssetId.ts";
import type { AssetInfo, Card, MarketLike, Network, NetworkIndex, Side } from "./types.ts";
import {
    AMOUNT_PATTERN,
    ARKADE_NETWORK_CORRIDORS,
    ASSET_KEYS,
    LIMIT_KEYS,
    MAX_ASSET_DECIMALS,
    MAX_RELAYS,
    NETWORKS,
    V1_CORRIDORS,
    assetIdOf,
    chainReferenceOf,
    isAmount,
    isNetwork,
    isRfqMarket,
    isSameAssetMarket,
    legacyAssetId,
    legacyMarketCorridor,
    marketCorridor,
    pairSideLabel,
} from "./types.ts";

export interface ValidationResult<T> {
    ok: boolean;
    errors: string[];
    /** Present only when ok === true. */
    value?: T;
}

/**
 * Every form an asset id may take, each with the words the rejection message
 * uses for it.
 *
 * ONE list, and the pattern and the message are both built from it: a form
 * added to the pattern must not be able to leave the sentence behind. That
 * drift is not hypothetical — `native` was added to the old bare-id pattern
 * and reached BOTH the message and the comment above it late, and every test
 * still passed, because tests checked what the validator ACCEPTS and nothing
 * read what it says when it refuses. A solver author would have been told,
 * authoritatively, that a form the code accepts is not valid.
 *
 * Each entry is a full CAIP-19 asset type, "<chain-namespace>:<chain-
 * reference>/<asset-namespace>:<asset-reference>" — the corridor is now
 * bundled into the id itself (see the `Corridor` doc comment in types.ts), so
 * there is no longer a bare, corridor-free id form. `<chain-reference>` for
 * `arkade`/`bolt11`/`bitcoin` is one of {@link NETWORKS} — the same Arkade
 * network the asset settles on, whichever rail it takes; for `eip155` it is
 * the numeric EIP-155 chain id, unconstrained (any chain id is well-formed —
 * adding a chain is not a schema edit the way a per-chain corridor enum
 * required). Lowercase throughout, not EIP-55 mixed case: this is a grouping
 * key (see marketLegKey), and a checksum that changes the bytes would split
 * one market into two.
 *
 * EXPORTED, and `src/index.ts` re-exports this module with `export *`, so this
 * is public API of a published package — changing an entry's shape or wording
 * is a breaking change for consumers, not an internal edit. Deliberate: a
 * client rendering its own "asset id must be…" message wants the same list the
 * validator refuses against, and copying it is how the message drifted from the
 * pattern in the first place. Nothing pins the export surface, so no test will
 * tell you; treat this list as versioned.
 */
const NETWORK_REF = `(?:${NETWORKS.join("|")})`;
// arkade/bolt11/bitcoin are BTC-only rails, so their slip44 reference isn't
// an open coin-type space the way eip155's is: it's exactly the SLIP-44
// "Bitcoin" code (0) on the mainnet network, or SLIP-44's "Testnet (all
// coins)" code (1) on every other network — never 0 on a testnet or 1 on
// mainnet, and never any other coin type. "bitcoin:bitcoin/slip44:60" (an
// EVM-native coin type on an onchain-BTC rail) would clear a coin-type-only
// pattern; this one refuses it as loudly as a bare "btc" would.
const BTC_SLIP44_REF = `(?:bitcoin/slip44:0|(?:${NETWORKS.filter((n) => n !== "bitcoin").join("|")})/slip44:1)`;
export const ASSET_ID_FORMS = [
    {
        pattern: `arkade:${BTC_SLIP44_REF}`,
        describedAs:
            'an Arkade-corridor BTC id, e.g. "arkade:bitcoin/slip44:0" (mainnet) or "arkade:mutinynet/slip44:1" (testnet)',
    },
    {
        pattern: `arkade:${NETWORK_REF}/asset:[0-9a-f]{68}`,
        describedAs: 'an Arkade-issued asset id, e.g. "arkade:bitcoin/asset:<68-hex>"',
    },
    {
        pattern: `bolt11:${BTC_SLIP44_REF}`,
        describedAs:
            'a bolt11-corridor BTC id, e.g. "bolt11:bitcoin/slip44:0" (mainnet) or "bolt11:mutinynet/slip44:1" (testnet)',
    },
    // An Arkade-issued asset moving over a non-arkade rail is a real market
    // (e.g. a stablecoin submarine-swapped over Lightning), not a
    // contradiction — the asset-namespace half of the id names WHAT settles,
    // the chain-namespace half names WHICH RAIL it settles on, and the two are
    // orthogonal. Keep this bolt11/bitcoin pairing even though today's fixtures
    // only exercise arkade:.../asset:…: the pre-bundling schema deliberately
    // allowed any asset-id form on any corridor for exactly this reason (see
    // validate.test.ts), and narrowing it here would be a quiet regression of
    // that decision, not a natural consequence of bundling.
    {
        pattern: `bolt11:${NETWORK_REF}/asset:[0-9a-f]{68}`,
        describedAs:
            'an Arkade-issued asset moved over the bolt11 corridor, e.g. "bolt11:bitcoin/asset:<68-hex>"',
    },
    {
        pattern: `bitcoin:${BTC_SLIP44_REF}`,
        describedAs:
            'a bitcoin-corridor (onchain) BTC id, e.g. "bitcoin:bitcoin/slip44:0" (mainnet) or "bitcoin:mutinynet/slip44:1" (testnet)',
    },
    {
        pattern: `bitcoin:${NETWORK_REF}/asset:[0-9a-f]{68}`,
        describedAs:
            'an Arkade-issued asset moved over the bitcoin (onchain) corridor, e.g. "bitcoin:bitcoin/asset:<68-hex>"',
    },
    {
        pattern: "eip155:[1-9][0-9]{0,31}/slip44:(?:0|[1-9][0-9]{0,9})",
        describedAs: 'an eip155 chain\'s native-coin SLIP-44 id, e.g. "eip155:1/slip44:60"',
    },
    {
        pattern: "eip155:[1-9][0-9]{0,31}/erc20:0x[0-9a-f]{40}",
        describedAs: 'an eip155 ERC-20 id, e.g. "eip155:1/erc20:0x…"',
    },
] as const;

const ASSET_ID = new RegExp(`^(${ASSET_ID_FORMS.map((f) => f.pattern).join("|")})$`);

export { LEGACY_ASSET_ID };

/** Resolve a leg to a validator-accepted CAIP-19 id, qualifying legacy ids on the given network. */
export function marketLegAssetId(
    market: MarketLike,
    side: Side,
    network: Network,
): string | undefined {
    const id = assetIdOf(side === "base" ? market.base_asset : market.quote_asset);
    if (id !== undefined && ASSET_ID.test(id)) return id;
    const qualified = qualifyLegacyAssetId(id, marketCorridor(market, side), network);
    return qualified !== undefined && ASSET_ID.test(qualified) ? qualified : undefined;
}

// "a, b, c, or d" — the last form takes the "or", which is why this is not a
// plain join.
const ASSET_ID_MESSAGE = `must be ${ASSET_ID_FORMS.slice(0, -1)
    .map((f) => f.describedAs)
    .join(", ")}, or ${ASSET_ID_FORMS[ASSET_ID_FORMS.length - 1]!.describedAs}`;
const NAME = /^[a-z0-9-]+$/;
const PUBKEY = /^[0-9a-f]{64}$/;
// ponytail: RELAY is looser than the schema's `format: uri`; the operative
// guarantees — ws or wss scheme, no whitespace — are what the checks downstream
// rely on. The registry reducer (registry.ts) applies the full `uri` check to
// everything that merges; tighten here only if a malformed relay ever survives
// to a maker.
const RELAY_PROTOCOL = /^[a-z0-9-]+$/;
const RELAY = /^wss?:\/\/[^\s]+$/;
// Format only: signatures are verified at CI and on transport cards, never on a local pin.
const SIG = /^[0-9a-f]{128}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const JSON_POINTER = /^(?:\/(?:[^~/]|~0|~1)*)*$/;
const LEGACY_PAIR_SIDE = "(?:(?:lightning|onchain):)?[A-Za-z0-9._-]{1,16}";
const LEGACY_PAIR = new RegExp(`^${LEGACY_PAIR_SIDE}/${LEGACY_PAIR_SIDE}$`);
const LEGACY_CORRIDORS = new Set(["arkade", "lightning", "onchain"]);

function isObject(v: unknown): v is Record<string, unknown> {
    return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isInt(v: unknown): v is number {
    return typeof v === "number" && Number.isSafeInteger(v);
}

// Errors accumulate as path-tagged strings in a plain array; these helpers
// cover the repeated field-check shapes so each rule lives in one place.

function add(errors: string[], path: string, message: string): void {
    errors.push(`${path} ${message}`);
}

function checkPattern(
    errors: string[],
    path: string,
    v: unknown,
    re: RegExp,
    message: string,
): void {
    if (typeof v !== "string" || !re.test(v)) add(errors, path, message);
}

function isHttpUrlWithHost(v: string): boolean {
    try {
        const url = new URL(v);
        return (url.protocol === "http:" || url.protocol === "https:") && url.hostname.length > 0;
    } catch {
        return false;
    }
}

function checkIntRange(errors: string[], path: string, v: unknown, min: number, max: number): void {
    if (!isInt(v) || v < min || v > max) add(errors, path, `must be an integer in ${min}..${max}`);
}

function checkStringLength(
    errors: string[],
    path: string,
    v: unknown,
    min: number,
    max: number,
): void {
    if (typeof v !== "string" || v.length < min || v.length > max) {
        add(errors, path, `must be a string of length ${min}..${max}`);
    }
}

function checkAllowedKeys(
    errors: string[],
    path: string,
    obj: Record<string, unknown>,
    allowed: Set<string>,
): void {
    for (const key of Object.keys(obj)) {
        if (!allowed.has(key)) add(errors, `${path}/${key}`, "is not an allowed property");
    }
}

const ASSET_KEY_SET = new Set<string>(ASSET_KEYS);
const PRICE_FEED_SCHEMA_KEYS = new Set(["type", "price_path"]);

function checkAsset(
    errors: string[],
    path: string,
    v: unknown,
    strict: boolean,
    legacy = false,
): void {
    if (!isObject(v)) {
        add(errors, path, "must be an object");
        return;
    }
    if (strict) checkAllowedKeys(errors, path, v, ASSET_KEY_SET);
    if (legacy) {
        checkPattern(
            errors,
            `${path}/id`,
            v.id,
            LEGACY_ASSET_ID,
            'must be "btc" or 68 lowercase hex chars',
        );
    } else if (!strict && v.caip19_id !== undefined) {
        checkPattern(errors, `${path}/caip19_id`, v.caip19_id, ASSET_ID, ASSET_ID_MESSAGE);
        checkPattern(
            errors,
            `${path}/id`,
            v.id,
            LEGACY_ASSET_ID,
            'must be "btc" or 68 lowercase hex chars',
        );
        // A v0 client trades `id` and this one `caip19_id`, so they must name one asset.
        if (
            typeof v.caip19_id === "string" &&
            typeof v.id === "string" &&
            LEGACY_ASSET_ID.test(v.id) &&
            v.id !== legacyAssetId(v.caip19_id)
        ) {
            add(errors, `${path}/id`, "must be the v0 projection of caip19_id");
        }
    } else if (!strict) {
        if (typeof v.id !== "string" || (!LEGACY_ASSET_ID.test(v.id) && !ASSET_ID.test(v.id))) {
            add(
                errors,
                `${path}/id`,
                'must be a canonical CAIP-19 id, "btc", or 68 lowercase hex chars',
            );
        }
    } else {
        checkPattern(errors, `${path}/id`, v.id, ASSET_ID, ASSET_ID_MESSAGE);
    }
    checkStringLength(errors, `${path}/name`, v.name, 1, 64);
    checkStringLength(errors, `${path}/ticker`, v.ticker, 1, 16);
    checkIntRange(errors, `${path}/decimals`, v.decimals, 0, MAX_ASSET_DECIMALS);
}

function checkPriceFeedSchema(errors: string[], path: string, v: unknown, strict: boolean): void {
    if (!isObject(v)) {
        add(errors, path, "must be an object");
        return;
    }
    if (strict) checkAllowedKeys(errors, path, v, PRICE_FEED_SCHEMA_KEYS);
    if (v.type !== "json") add(errors, `${path}/type`, 'must be "json"');
    checkPattern(
        errors,
        `${path}/price_path`,
        v.price_path,
        JSON_POINTER,
        "must be an RFC 6901 JSON Pointer",
    );
}

const MARKET_KEYS = new Set([
    "base_asset",
    "quote_asset",
    "price_feed",
    "price_feed_schema",
    "price_feeds",
    "price_decimals",
    "fee_bps",
    "fee_flat",
    "solver_fee",
    "charges_delivered_carrier",
    "min_base_amount",
    "max_base_amount",
    "min_quote_amount",
    "max_quote_amount",
]);

const LEGACY_MARKET_KEYS = new Set([...MARKET_KEYS, "pair", "base_corridor", "quote_corridor"]);

const LIMIT_SIDES = [LIMIT_KEYS.base, LIMIT_KEYS.quote] as const;

type LimitKey = (typeof LIMIT_SIDES)[number]["min" | "max"];

/** Shared with the reducer: JSON Schema cannot compare sibling fields, so without
 * this the registry would list a card its own client then rejects. */
export function marketSolverFeeErrors(market: {
    solver_fee?: unknown;
    fee_bps?: unknown;
}): string[] {
    const fee = market.solver_fee;
    if (!isObject(fee)) return [];
    const spreads: number[] = [];
    for (const side of ["base", "quote"] as const) {
        const leg = fee[side];
        if (isObject(leg) && typeof leg.bps === "number") spreads.push(leg.bps);
    }
    if (spreads.length === 0) return [];
    const widest = Math.max(...spreads);
    if (market.fee_bps === widest) return [];
    return [
        `fee_bps must equal the widest solver_fee spread (${widest}), for readers that predate solver_fee`,
    ];
}

/**
 * Cross-field size-limit rules, shared with the reducer (`scripts/reduce.ts`
 * imports this) so CI and clients reject the same cards with the same words:
 * per-side min <= max, min >= 1 on an enabled side (max > 0), and at least one
 * side enabled. Bounds compare as exact bigints. Encoding errors are the
 * schema layer's job — sides whose fields are not canonical decimal strings
 * are skipped here.
 */
export function marketLimitErrors(market: { [key in LimitKey]?: unknown }): string[] {
    const errors: string[] = [];
    let checkedSides = 0;
    let enabledSides = 0;
    for (const { min: minKey, max: maxKey } of LIMIT_SIDES) {
        const minRaw = market[minKey];
        const maxRaw = market[maxKey];
        if (!isAmount(minRaw) || !isAmount(maxRaw)) continue;
        checkedSides++;
        const min = BigInt(minRaw);
        const max = BigInt(maxRaw);
        if (min > max) {
            errors.push(`${minKey} (${minRaw}) > ${maxKey} (${maxRaw})`);
        } else if (max > 0n && min < 1n) {
            errors.push(`${minKey} must be >= 1 when ${maxKey} > 0`);
        }
        if (max > 0n) enabledSides++;
    }
    if (checkedSides === LIMIT_SIDES.length && enabledSides === 0) {
        errors.push("must enable size limits for at least one side (max > 0)");
    }
    return errors;
}

const FEED_KEYS = ["price_feed", "price_feed_schema", "price_decimals"] as const;
const DIRECTIONAL_FEED_KEYS = new Set(["price_feed", "price_feed_schema"]);
const FEED_DIRECTIONS = ["base", "quote"] as const;

function checkFeedUrl(errors: string[], path: string, v: unknown): void {
    if (typeof v !== "string" || !isHttpUrlWithHost(v)) {
        add(errors, path, "must be a valid http[s]:// URL with host");
    }
}

function checkDirectionalPriceFeeds(
    errors: string[],
    path: string,
    v: unknown,
    strict: boolean,
): void {
    if (v === undefined) return;
    if (!isObject(v)) {
        add(errors, path, "must be an object");
        return;
    }
    const keys = Object.keys(v);
    if (keys.length === 0) {
        add(errors, path, "must name at least one direction");
        return;
    }
    if (strict) checkAllowedKeys(errors, path, v, new Set(FEED_DIRECTIONS));
    for (const direction of FEED_DIRECTIONS) {
        const feed = v[direction];
        if (feed === undefined) continue;
        const feedPath = `${path}/${direction}`;
        if (!isObject(feed)) {
            add(errors, feedPath, "must be an object");
            continue;
        }
        if (strict) checkAllowedKeys(errors, feedPath, feed, DIRECTIONAL_FEED_KEYS);
        if (feed.price_feed === undefined) {
            add(errors, `${feedPath}/price_feed`, "is required");
        } else {
            checkFeedUrl(errors, `${feedPath}/price_feed`, feed.price_feed);
        }
        if (feed.price_feed_schema === undefined) {
            add(errors, `${feedPath}/price_feed_schema`, "is required");
        } else {
            checkPriceFeedSchema(
                errors,
                `${feedPath}/price_feed_schema`,
                feed.price_feed_schema,
                strict,
            );
        }
    }
}

/** Check the redundant display label carried by a legacy v0 market. */
export function marketPairError(market: {
    pair?: unknown;
    base_asset?: unknown;
    quote_asset?: unknown;
    base_corridor?: unknown;
    quote_corridor?: unknown;
}): string | null {
    const base = (market.base_asset as AssetInfo | undefined)?.ticker;
    const quote = (market.quote_asset as AssetInfo | undefined)?.ticker;
    if (typeof market.pair !== "string" || typeof base !== "string" || typeof quote !== "string")
        return null;
    const expected = `${pairSideLabel(legacyMarketCorridor(market, "base"), base)}/${pairSideLabel(
        legacyMarketCorridor(market, "quote"),
        quote,
    )}`;
    return market.pair === expected
        ? null
        : `pair "${market.pair}" does not match the sides' labels "${expected}"`;
}

/**
 * Corridor cross-field rules, shared with the reducer so CI and clients
 * reject the same cards with the same words. Data-dependent, so they live
 * here rather than in the JSON schemas (draft-07 cannot compare two fields):
 *
 * - the two legs (full CAIP-19 asset ids, corridor and all) must differ — a
 *   market trading a leg against itself is a null trade;
 * - when exactly one side is on the arkade corridor it must be the base
 *   side, so equivalent corridor markets group under one canonical key;
 * - a same-**underlying-asset** market prices identically at 1 regardless of
 *   which rail each side settles on: the feed fields must be absent
 *   (`fee_bps` and `fee_flat` are the whole price; executable terms arrive by
 *   RFQ) — see {@link isSameAssetMarket};
 * - a cross-asset market needs all three feed fields — the schema no longer
 *   requires them unconditionally, so their presence is enforced here.
 *
 * The old per-side "must be one of arkade, lightning, …" corridor check is
 * gone: an unrecognised chain namespace is now just a malformed `asset.id`,
 * caught by {@link checkAsset}'s pattern check instead of a separate field.
 */
export function marketCorridorErrors(
    market: {
        [key in (typeof FEED_KEYS)[number]]?: unknown;
    } & {
        price_feeds?: unknown;
        pair?: unknown;
        base_asset?: unknown;
        quote_asset?: unknown;
        base_corridor?: unknown;
        quote_corridor?: unknown;
    },
): string[] {
    const errors: string[] = [];
    if (market.pair !== undefined) {
        for (const side of ["base", "quote"] as const) {
            const key = `${side}_corridor` as const;
            const raw = market[key];
            if (raw !== undefined && !LEGACY_CORRIDORS.has(raw as string)) {
                errors.push(`${key} must be one of arkade, lightning, onchain`);
            }
        }
    }
    const baseId = assetIdOf(market.base_asset);
    const quoteId = assetIdOf(market.quote_asset);
    if (baseId === undefined || quoteId === undefined) return errors;

    const baseCorridor = marketCorridor(market, "base");
    const quoteCorridor = marketCorridor(market, "quote");
    if (baseId === quoteId && baseCorridor === quoteCorridor) {
        errors.push(
            "market legs must differ: same corridor and asset on both sides is a null trade",
        );
    }
    // ponytail: fires only when EXACTLY one side is arkade — a market with
    // both sides off-rail (e.g. bolt11:BTC / bitcoin:BTC, a classic
    // submarine-swap market) is permitted with no canonical leg order, so its
    // two orientations form two index groups; impose an order here (and in the
    // spec) only if rail-to-rail listings become real and need to aggregate.
    if (quoteCorridor === "arkade" && baseCorridor !== "arkade") {
        errors.push("the arkade-corridor side must be the base side when only one side is arkade");
    }

    const presentFeedKeys = FEED_KEYS.filter((key) => market[key] !== undefined);
    if (isSameAssetMarket(market)) {
        for (const key of presentFeedKeys) {
            errors.push(
                `${key} must be absent on a same-asset market (the price is identically 1; fee_bps is the spread)`,
            );
        }
        if (market.price_feeds !== undefined) {
            errors.push(
                "price_feeds must be absent on a same-asset market (the price is identically 1; fee_bps is the spread)",
            );
        }
    } else {
        for (const key of FEED_KEYS) {
            if (market[key] === undefined) {
                errors.push(`${key} is required when the sides carry different assets`);
            }
        }
    }
    return errors;
}

/**
 * Whether a market's `arkade`/`bolt11`/`bitcoin`-corridor sides name the card's
 * expected network from its registry directory or local pin. Bundling the
 * corridor into the asset id introduced a redundancy the pre-bundling schema
 * didn't have: the id's chain reference for these three corridors is itself
 * an Arkade network, so it can now simply disagree with the path a solver
 * filed the card under. An `eip155` side names an external chain, not an
 * Arkade network, so it is exempt.
 */
export function marketNetworkErrors(
    market: { base_asset?: unknown; quote_asset?: unknown },
    network: string,
    scope: "directory" | "local" | "index" = "directory",
): string[] {
    const errors: string[] = [];
    for (const side of ["base", "quote"] as const) {
        const corridor = marketCorridor(market, side);
        if (!(ARKADE_NETWORK_CORRIDORS as readonly string[]).includes(corridor)) continue;
        const asset = side === "base" ? market.base_asset : market.quote_asset;
        const reference = chainReferenceOf(assetIdOf(asset));
        if (reference !== undefined && reference !== network) {
            errors.push(
                scope === "directory"
                    ? `${side}_asset/id names network "${reference}" but this card lives under the "${network}" directory`
                    : `${side}_asset/id names network "${reference}", expected "${network}" for this ${scope === "local" ? "pin" : "index"}`,
            );
        }
    }
    return errors;
}

const SOLVER_FEE_SIDES = new Set(["base", "quote"]);
const SOLVER_FEE_SIDE_KEYS = new Set(["bps", "flat"]);

/** Shape only; the cross-field `fee_bps` rule lives in `marketSolverFeeErrors`, which the reducer shares. */
function checkSolverFee(errors: string[], path: string, v: unknown, strict: boolean): void {
    if (!isObject(v)) {
        add(errors, path, "must be an object");
        return;
    }
    if (strict) checkAllowedKeys(errors, path, v, SOLVER_FEE_SIDES);
    for (const side of ["base", "quote"] as const) {
        const leg = v[side];
        if (leg === undefined) continue;
        if (!isObject(leg)) {
            add(errors, `${path}/${side}`, "must be an object");
            continue;
        }
        if (strict) checkAllowedKeys(errors, `${path}/${side}`, leg, SOLVER_FEE_SIDE_KEYS);
        if (leg.bps !== undefined) checkIntRange(errors, `${path}/${side}/bps`, leg.bps, 0, 10000);
        if (leg.flat !== undefined) {
            checkPattern(
                errors,
                `${path}/${side}/flat`,
                leg.flat,
                AMOUNT_PATTERN,
                `must be a decimal string of ${side}-asset atomic units`,
            );
        }
    }
}

/**
 * Validate the market fields common to cards and index entries. Unknown keys
 * are rejected only when `strict` is set (cards); index consumers stay
 * forward-compatible with new fields the reducer might add.
 */
function checkMarket(errors: string[], path: string, v: unknown, strict: boolean): void {
    if (!isObject(v)) {
        add(errors, path, "must be an object");
        return;
    }
    const legacy = strict && v.pair !== undefined;
    if (strict) checkAllowedKeys(errors, path, v, legacy ? LEGACY_MARKET_KEYS : MARKET_KEYS);

    if (legacy) {
        checkPattern(
            errors,
            `${path}/pair`,
            v.pair,
            LEGACY_PAIR,
            'must be "<base>/<quote>" where a non-arkade side is corridor-prefixed, e.g. "BTC/lightning:BTC"',
        );
    }

    checkAsset(errors, `${path}/base_asset`, v.base_asset, strict, legacy);
    checkAsset(errors, `${path}/quote_asset`, v.quote_asset, strict, legacy);

    if (legacy) {
        const pairError = marketPairError(v);
        if (pairError) add(errors, path, pairError);
    }

    // Feed fields are format-checked when present; whether they must be
    // present or absent is the corridor rule set's call (marketCorridorErrors,
    // below), since it depends on whether the sides carry the same asset.
    if (
        v.price_feed !== undefined &&
        (typeof v.price_feed !== "string" || !isHttpUrlWithHost(v.price_feed))
    ) {
        add(errors, `${path}/price_feed`, "must be a valid http[s]:// URL with host");
    }
    if (v.price_feed_schema !== undefined) {
        checkPriceFeedSchema(errors, `${path}/price_feed_schema`, v.price_feed_schema, strict);
    }
    checkDirectionalPriceFeeds(errors, `${path}/price_feeds`, v.price_feeds, strict);
    if (v.price_decimals !== undefined) {
        checkIntRange(errors, `${path}/price_decimals`, v.price_decimals, -18, 18);
    }
    checkIntRange(errors, `${path}/fee_bps`, v.fee_bps, 0, 10000);
    // Optional — absent means none. Same canonical form as the size bounds, so a
    // negative or zero-padded value is rejected rather than coerced: a fee that
    // silently reads as 0 understates the price.
    if (v.fee_flat !== undefined) {
        checkPattern(
            errors,
            `${path}/fee_flat`,
            v.fee_flat,
            AMOUNT_PATTERN,
            "must be a decimal string of quote-asset atomic units",
        );
    }
    if (v.solver_fee !== undefined)
        checkSolverFee(errors, `${path}/solver_fee`, v.solver_fee, strict);
    if (
        v.charges_delivered_carrier !== undefined &&
        typeof v.charges_delivered_carrier !== "boolean"
    ) {
        add(errors, `${path}/charges_delivered_carrier`, "must be a boolean");
    }
    for (const message of marketCorridorErrors(v)) add(errors, path, message);
    for (const message of marketSolverFeeErrors(v)) add(errors, path, message);

    // Per-side size bounds, always present as canonical decimal strings; the
    // cross-field rules (min <= max, min >= 1 when enabled, one side enabled)
    // live in marketLimitErrors, shared with the reducer.
    for (const { min, max } of LIMIT_SIDES) {
        for (const key of [min, max]) {
            checkPattern(
                errors,
                `${path}/${key}`,
                v[key],
                AMOUNT_PATTERN,
                'must be a decimal string of atomic units ("0" disables the side)',
            );
        }
    }
    for (const message of marketLimitErrors(v)) add(errors, path, message);
}

/** Whether any of a card's markets has a non-arkade corridor (shape-defensive). */
export function cardHasRfqMarket(card: { markets?: unknown }): boolean {
    return Array.isArray(card.markets) && card.markets.some((m) => isObject(m) && isRfqMarket(m));
}

/**
 * The card-level RFQ rendezvous rule, shared with the reducer: a card whose
 * markets include any non-arkade corridor advertises where makers negotiate,
 * so `discovery_pubkey` and `transports` are required. (For pure spot cards they
 * stay optional — the PR is the authentication and there is nothing to
 * contact.) The registry additionally requires `sig` on such cards — that
 * check lives in the reducer, not here: the signature authenticates the
 * listing, while a user-pinned local card is the user's own trust decision.
 */
export function cardRfqErrors(card: {
    discovery_pubkey?: unknown;
    transports?: unknown;
    markets?: unknown;
}): string[] {
    if (!cardHasRfqMarket(card)) return [];
    const errors: string[] = [];
    for (const key of ["discovery_pubkey", "transports"] as const) {
        if (card[key] === undefined) {
            errors.push(
                `${key} is required when any market has a non-arkade corridor (the RFQ rendezvous must be self-authenticating)`,
            );
        }
    }
    return errors;
}

/**
 * Which corridors on this card were introduced after version 0, if any.
 *
 * Shape-defensive like its neighbours: a market that is not an object, or a
 * corridor field that is not a known corridor, contributes nothing here and is
 * reported by {@link marketCorridorErrors} instead.
 */
function v1CorridorsUsed(card: { markets?: unknown }): string[] {
    if (!Array.isArray(card.markets)) return [];
    const used = new Set<string>();
    for (const market of card.markets) {
        if (!isObject(market)) continue;
        for (const side of ["base", "quote"] as const) {
            const corridor = marketCorridor(market, side);
            if ((V1_CORRIDORS as readonly string[]).includes(corridor)) used.add(corridor);
        }
    }
    return [...used].sort();
}

/**
 * The version rule: a card using a corridor that postdates version 0 must say
 * so in `version`.
 *
 * This is about INTERPRETATION, not encoding. The canonical form and the
 * signature are unchanged by a new rail, so a version-0 consumer would compute
 * a matching digest and conclude the card is authentic — which it is. It would
 * then be holding a market on a rail it has no code to settle.
 *
 * Today such a consumer degrades safely by accident: an unknown corridor fails
 * this package's own `marketCorridorErrors` and the market is dropped. That is
 * a property of the current client, not of the format, and it is per-market
 * rather than per-card. The version makes it the format's promise instead: a
 * consumer that understands only 0 rejects the card whole, without needing to
 * have been written to recognise any particular rail.
 */
export function cardVersionErrors(card: { version?: unknown; markets?: unknown }): string[] {
    const used = v1CorridorsUsed(card);
    if (used.length === 0) return [];
    if (card.version === 1) return [];
    return [
        `version must be 1 when a market uses a corridor introduced after version 0 (found: ${used.join(", ")})`,
    ];
}

function checkTransports(errors: string[], path: string, v: unknown): void {
    if (v === undefined) return;
    if (!isObject(v)) {
        add(errors, path, "must be an object");
        return;
    }
    const protocols = Object.keys(v);
    if (protocols.length === 0) {
        add(errors, path, "must have at least one protocol key");
    }
    if (protocols.length !== 1 || protocols[0] !== "nostr") {
        add(errors, path, 'must contain exactly the "nostr" protocol key');
    }
    for (const protocol of protocols) {
        if (!RELAY_PROTOCOL.test(protocol)) {
            add(errors, `${path}/${protocol}`, 'key must match "^[a-z0-9-]+$"');
        }
        const config = v[protocol];
        if (!isObject(config)) {
            add(errors, `${path}/${protocol}`, "must be an object");
            continue;
        }
        // The config object stays open to future protocol-specific settings
        // alongside `relays` (e.g. per-relay read/write markers) — no
        // additional-keys check here, unlike the protocol-key set above.
        const list = config.relays;
        if (!Array.isArray(list) || list.length < 1 || list.length > MAX_RELAYS) {
            add(
                errors,
                `${path}/${protocol}/relays`,
                `must be an array of 1..${MAX_RELAYS} relay URLs`,
            );
            continue;
        }
        list.forEach((relay, i) => {
            checkPattern(
                errors,
                `${path}/${protocol}/relays/${i}`,
                relay,
                RELAY,
                "must be a ws[s]:// URL",
            );
        });
    }
}

/** An index entry is a market plus reducer-added provenance (`solver`, optional pubkey/transports). */
function checkIndexMarket(errors: string[], path: string, v: unknown, network?: Network): void {
    checkMarket(errors, path, v, false);
    if (!isObject(v)) return;
    if (network)
        for (const message of marketNetworkErrors(v, network, "index")) add(errors, path, message);
    checkPattern(errors, `${path}/solver`, v.solver, NAME, 'must match "^[a-z0-9-]+$"');
    if (v.discovery_pubkey !== undefined) {
        checkPattern(
            errors,
            `${path}/discovery_pubkey`,
            v.discovery_pubkey,
            PUBKEY,
            "must be 64 lowercase hex chars",
        );
    }
    checkTransports(errors, `${path}/transports`, v.transports);
}

const CARD_KEYS = new Set(["version", "name", "discovery_pubkey", "sig", "transports", "markets"]);

/**
 * Validate a solver card (e.g. a user-pinned local card). Strict: mirrors
 * `schema/card.schema.json` including rejection of unknown properties.
 *
 * Registry listing requires strictly more than this: the reducer additionally
 * demands a valid `sig` on any card with a corridor market. This validator
 * deliberately omits that check — pinning a local card is the user's own
 * trust decision — so a corridor card can be `ok: true` here and still be rejected by
 * registry CI until it is signed.
 */
export function validateCard(input: unknown): ValidationResult<Card> {
    if (!isObject(input)) {
        return { ok: false, errors: ["/ must be an object"] };
    }
    const errors: string[] = [];
    checkAllowedKeys(errors, "", input, CARD_KEYS);
    // 0 or 1 — which one is not free: `cardVersionErrors` below requires 1 when a
    // market uses a post-v0 rail, and nothing requires 1 otherwise, so a spot card
    // that gratuitously declared 1 would shut out v0 consumers for no reason.
    if (input.version !== 0 && input.version !== 1) add(errors, "/version", "must be 0 or 1");
    for (const message of cardVersionErrors(input)) add(errors, "/version", message);
    checkPattern(errors, "/name", input.name, NAME, 'must match "^[a-z0-9-]+$"');
    if (input.discovery_pubkey !== undefined) {
        checkPattern(
            errors,
            "/discovery_pubkey",
            input.discovery_pubkey,
            PUBKEY,
            "must be 64 lowercase hex chars",
        );
    }
    if (input.sig !== undefined) {
        checkPattern(errors, "/sig", input.sig, SIG, "must be 128 lowercase hex chars");
        if (input.discovery_pubkey === undefined) {
            add(errors, "/", "sig requires discovery_pubkey");
        }
    }
    checkTransports(errors, "/transports", input.transports);
    if (input.markets === undefined) {
        for (const key of ["discovery_pubkey", "transports", "sig"] as const) {
            if (input[key] === undefined)
                add(errors, "/", `${key} is required when markets is absent (a pointer card)`);
        }
    } else if (!Array.isArray(input.markets) || input.markets.length < 1) {
        add(errors, "/markets", "must be a non-empty array");
    } else {
        input.markets.forEach((m, i) => checkMarket(errors, `/markets/${i}`, m, true));
    }
    for (const message of cardRfqErrors(input)) add(errors, "/", message);

    return errors.length === 0
        ? { ok: true, errors: [], value: input as unknown as Card }
        : { ok: false, errors };
}

/** Every listing rule bar filename, duplicate-name and signature: one function for CI and transport cards. */
export function cardErrors(card: unknown, network: string): string[] {
    const { errors } = validateCard(card);
    if (!isObject(card)) return errors;
    if (Array.isArray(card.markets)) {
        card.markets.forEach((m, i) => {
            for (const message of marketNetworkErrors(isObject(m) ? m : {}, network))
                add(errors, `/markets/${i}`, message);
        });
    }
    if (cardHasRfqMarket(card) && card.sig === undefined) {
        add(
            errors,
            "/",
            "sig is required when any market has a non-arkade corridor (the RFQ rendezvous must be self-authenticating)",
        );
    }
    return errors;
}

function checkIndexSolver(errors: string[], path: string, v: unknown): void {
    if (!isObject(v)) {
        add(errors, path, "must be an object");
        return;
    }
    checkPattern(errors, `${path}/name`, v.name, NAME, 'must match "^[a-z0-9-]+$"');
    checkPattern(
        errors,
        `${path}/discovery_pubkey`,
        v.discovery_pubkey,
        PUBKEY,
        "must be 64 lowercase hex chars",
    );
    checkTransports(errors, `${path}/transports`, v.transports);
}

/**
 * Validate a per-network index fetched from a registry. Forward-compatible:
 * unknown extra properties are tolerated, but `version`, `network`, and every
 * consumed market field are checked. `expectedNetwork`, when given, must match.
 */
export function validateIndex(
    input: unknown,
    expectedNetwork?: string,
): ValidationResult<NetworkIndex> {
    if (!isObject(input)) {
        return { ok: false, errors: ["/ must be an object"] };
    }
    const errors: string[] = [];
    if (input.version !== 0) add(errors, "/version", "must be 0 (unknown index version)");
    if (!isNetwork(input.network)) {
        add(errors, "/network", "must be one of bitcoin, signet, mutinynet, regtest");
    } else if (expectedNetwork !== undefined && input.network !== expectedNetwork) {
        add(errors, "/network", `is "${input.network}" but expected "${expectedNetwork}"`);
    }
    if (!isInt(input.generated_at) || input.generated_at < 0) {
        add(errors, "/generated_at", "must be a non-negative integer (unix seconds)");
    }
    checkPattern(errors, "/commit", input.commit, COMMIT, "must be a 40-char hex commit sha");
    if (!Array.isArray(input.markets)) {
        add(errors, "/markets", "must be an array");
    } else {
        const network = isNetwork(input.network) ? input.network : undefined;
        input.markets.forEach((m, i) => checkIndexMarket(errors, `/markets/${i}`, m, network));
    }
    if (input.solvers !== undefined) {
        if (!Array.isArray(input.solvers)) add(errors, "/solvers", "must be an array");
        else {
            // Transport refresh replaces a listing's markets by solver name.
            const names = new Set<unknown>();
            input.solvers.forEach((s, i) => {
                checkIndexSolver(errors, `/solvers/${i}`, s);
                if (!isObject(s)) return;
                if (names.has(s.name))
                    add(errors, `/solvers/${i}/name`, "duplicates an earlier entry");
                names.add(s.name);
            });
        }
    }

    return errors.length === 0
        ? { ok: true, errors: [], value: input as unknown as NetworkIndex }
        : { ok: false, errors };
}
