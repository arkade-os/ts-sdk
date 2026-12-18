# @arkade-os/solver-discovery

A tiny, portable **ESM** client for the consumer (maker) side of the
[Arkade Market Discovery Protocol](https://github.com/arkade-os/solver-registry/blob/master/docs/arkade-discovery-spec.md): discover
the price feeds solvers advertise, rank markets, convert amounts, and compute the
`wantAmount` for an offer.

- **Runs everywhere** — browser, Node, and Expo / React Native. Registry
  queries use global `fetch` by default, with an injectable override. Nostr
  discovery loads its relay reader only when configured.
- **No `eval` / `new Function`** — validation is hand-rolled, so it works under a
  strict CSP and on Hermes (React Native), where JSON-Schema engines like Ajv
  fail.
- **Exact math** — prices are `BigInt` rationals and amounts are `BigInt`, so no
  float error ever touches an amount.

## Install

```sh
npm install @arkade-os/solver-discovery
```

## Quick start

```ts
import { discover, listMarkets, bestMarket, quoteOffer } from "@arkade-os/solver-discovery";

// 1. Fetch + merge the registries you follow (plus any pinned local cards).
//    With no `registries`, discover() follows the published index for `network`
//    (default "bitcoin") — the default lives in this library, so its URLs can
//    change in a release without you shipping a client-side table. Pass `[]` to
//    opt out, or your own URLs to override the default rather than merge it.
const { markets, warnings } = await discover({});
if (warnings.length) console.warn(warnings);

// 2. List pairs for UI selection, then pick the best market for one pair.
//    `solvable` counts how many markets can pay out each side — don't offer a
//    direction whose receive side is at 0.
console.log(listMarkets(markets).map((p) => `${p.base_asset.ticker}/${p.quote_asset.ticker} base:${p.solvable.base} quote:${p.solvable.quote}`));
const market = bestMarket(markets, {
  baseId: "arkade:bitcoin/slip44:0",
  quoteId: "arkade:bitcoin/asset:47004bf4a5fbdb2221f708030528de68ea28f5980044e546b7bb5a352457d1f30000",
  wantSide: "quote", // we give base and receive quote; skips markets that can't pay out quote
});
if (!market) throw new Error("no market solves this side of the pair");

// 3. Quote an offer — fetches the advertised feed and returns a ready plan.
const plan = await quoteOffer(market, { give: "base", giveAmount: "0.01" }); // 0.01 BTC
console.log(`${plan.deposit.display} ${plan.deposit.asset.ticker}`
  + ` -> ${plan.receive.display} ${plan.receive.asset.ticker}`);
// plan.receive.atomic is the wantAmount to request; then createOffer(...) as usual.
if (!plan.limits.withinLimits) console.warn("amount is outside the market's size limits");
```

## Solver routing preferences

Use `orderSolverMarkets` for synchronous manual or successful-usage ordering,
and `rankSolverMarkets` for amount-aware cost estimates:

```ts
import { rankSolverMarkets, solverDirectionKey, solverId } from "@arkade-os/solver-discovery";

const network = "bitcoin";
const candidates = markets.map((card) => ({ card, give: "base" as const }));
const ranked = await rankSolverMarkets(candidates, {
  network,
  preferences: {
    mode: "cost", // "manual" (default), "usage", or "cost"
    priority: savedSolverIds,
    preferFirst: preferredSolverId,
    usage: successfulSwapCounts,
    disabled: pausedSolverIds,
  },
  amount: { on: "give", value: 100_000n }, // atomic units; "take" fixes the received amount
  carrierSats: 330n, // the connected Service's dust, when applicable
});
const selected = ranked[0];
if (selected) {
  const id = solverId(selected.card, network);
  const direction = solverDirectionKey(selected.card, selected.give, network);
  // Persist the ID in the priority list or successful-swap counts for this direction.
}
```

`solverId` scopes preference bookkeeping to the network, source type, source,
solver label and claimed discovery key. A source, label or key change creates
a new priority and usage scope; refreshed market terms keep the same ID. An
open transport market is the exception: its ID is the network and its signed
`discovery_pubkey`, so a relabel or another relay keeps it.
A claimed key is not proof of authentication. Quote responder authentication
and source validation remain independent of preference IDs. `solverDirectionKey` includes
network and ordered asset/rail identities, normalizing legacy BTC and asset IDs
to their canonical equivalents without changing `marketLegKey`.

Manual ordering follows `priority` IDs, then discovery order; duplicate and
unknown IDs are harmless. Usage ordering takes successful-swap counts keyed by
solver ID, descending, with manual ordering for ties. Counts must be nonnegative
safe integers; invalid counts are zero. The caller records successful swaps and
keeps per-direction preferences; these helpers never persist or increment them.

`disabled` excludes solver IDs before ordering or fetching cost estimates, without
changing saved priorities. Callers can combine card-wide pauses with the current
direction's disabled IDs; an empty result means no enabled candidate remains.

`preferFirst` places the matching enabled solver identity ahead of the others, which keep
their manual, usage or cost ordering. An absent or disabled preferred solver falls
back to normal ordering. Cost ranking keeps this preference within its direction
group without changing the order of the groups. Saved priorities remain unchanged.

`deprioritized` moves temporarily unreliable solver IDs behind healthy candidates,
before applying `preferFirst` or the selected ordering mode. Those solvers remain
last-resort fallbacks; cost ranking skips their estimate feeds. The caller owns
failure observations, cooldown expiry and recovery, and keeps saved preferences intact.

Cost ordering requires a positive atomic `bigint` amount. Without an amount,
both helpers retain manual ordering. An exact give amount maximizes estimated
receive; an exact take amount minimizes estimated deposit. Estimates use
`quoteOffer` with zero safety padding, published feeds, directional spreads and
flat fees, legacy fee supersession, and the supplied carrier amount. Missing or
failed feeds and plans outside payout limits rank last; ties use manual order.
Only candidates in the same direction are compared, and direction groups retain
their first occurrence order, except that a direction whose candidates are all
deprioritized moves behind the others. Input arrays and preferences are never
mutated.

These are advertised-price estimates, not execution guarantees. No RFQs are
sent; same-asset corridor estimates use the published fees without a feed.
Binding amounts still come from the solver's quote. `fetchImpl` can override
feed transport using the package's `FetchLike` adapter type or global `fetch`.
`timeoutMs` bounds the wait for response headers, not the response body. A
timeout or cancellation also aborts the request through the `signal` passed to
`fetchImpl`. Pass `signal` for overall ranking cancellation, including a pending
response body; cancellation rejects instead of returning a fallback. Header
timeouts remain unavailable estimates; an `AbortError` rejects the ranking.

## Corridor markets

A market side may settle on another rail — Lightning (`bolt11`) or an L1
output (`bitcoin`), besides the `arkade` default — and that corridor is named
as part of the side's `id`, a CAIP-19-shaped asset id (`arkade:bitcoin/
slip44:0`, `bolt11:bitcoin/slip44:0`, …), not a separate field. Market
identity is simply `base_asset.id` + `quote_asset.id`, so a Lightning BTC
market and an onchain BTC market never collapse into one group. Selection
takes the whole id, corridor included:

> **Upgrading from 0.1.x:** corridor entries have no feed fields, and 0.1.x
> `quoteOffer` throws on them (`price_feed` was assumed present; its type is
> now `string | undefined`). Upgrade before following any registry that lists
> corridor markets — a registry should not merge its first corridor card until
> its clients have.
>
> **Upgrading from a pre-bundling client (before this rewrite):** `pair`,
> `base_corridor`, and `quote_corridor` are gone from **solver cards**, and
> `SelectOptions.baseCorridor`/`quoteCorridor` are removed along with them.
> Pass the fully-qualified id (e.g. `"bolt11:bitcoin/slip44:0"`, not
> `"btc"` + `quoteCorridor: "lightning"`) to `baseId`/`quoteId` instead.
>
> **Published indexes still carry all three for one release**, so a v0 client
> keeps working across the cutover. For the same reason an index's `id` is
> down-projected to the v0 grammar (`"btc"` or a 68-hex AssetId) and the
> CAIP-19 identity travels in `caip19_id` beside it — read it via `assetIdOf`,
> and pass CAIP-19 to `baseId`/`quoteId` as above, which matches either
> spelling. Every one of these fields disappears when the window closes; none
> of them exists on a card.

```ts
const lnMarket = bestMarket(markets, {
  baseId: "arkade:bitcoin/slip44:0",
  quoteId: "bolt11:bitcoin/slip44:0", // the corridor is part of the id; omit it and you select the arkade leg
  wantSide: "quote",
});
```

A same-asset corridor market carries no feed — its price is identically 1 and
`fee_bps` plus `fee_flat` are the whole price. `quoteOffer` / `planOffer` handle
that transparently (nothing is fetched), but the plan is a pre-quote estimate: the
binding amounts come from the solver's RFQ quote, requested via the market's
`discovery_pubkey` over its `transports` (both present on every corridor entry).
Use `quotesOverRfq(market)` to identify corridor markets and cross-asset spot
markets that advertise a Nostr rendezvous. The caller handles the RFQ exchange.

`marketLegAssetId(market, side, network)` resolves one leg to a canonical
CAIP-19 ID, including legacy BTC and issuance IDs. It returns `undefined` for
unsupported or malformed IDs.

## Amount conversion (Arkade Assets)

Each asset carries a `decimals` field (8 for BTC and most Arkade assets).
Conversion between human and atomic units is exact:

```ts
import { toAtomic, fromAtomic } from "@arkade-os/solver-discovery";

toAtomic("1.5", 8);          // => 150000000n
fromAtomic(150000000n, 8);   // => "1.5"
toAtomic("1.123456789", 8);  // throws: more precision than 8 decimals allow
```

Pricing math always stays in atomic units; `quoteOffer()` does the human⇄atomic
conversion for you using each side's `decimals`.

## Price feed responses

Every market declares both the feed URL and how to read its response:

```json
{
  "price_feed": "https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd",
  "price_feed_schema": { "type": "json", "price_path": "/bitcoin/usd" }
}
```

`price_path` is an RFC 6901 JSON Pointer to a JSON number or numeric string.
Common examples: Binance ticker price uses `/price`; a bare JSON number uses the
empty pointer `""`. The client does not scan unknown response shapes.

The card's author chooses `price_feed`, and `quoteOffer`, `rankSolverMarkets`
and `useOfferQuote` request it. Validation only requires an `http(s)` URL with
a host, since a host name cannot show where DNS or a redirect sends the
request. A server-side caller should pass a `fetchImpl` that enforces its
outbound policy, for example by refusing private, loopback and link-local
addresses.

A market with different prices per direction can keep the shared fields as
its default and override either side by what the maker gives:

```json
{
  "price_feed": "https://prices.example.com/btc",
  "price_feed_schema": { "type": "json", "price_path": "/mid" },
  "price_feeds": {
    "base": {
      "price_feed": "https://prices.example.com/btc/sell",
      "price_feed_schema": { "type": "json", "price_path": "/bid" }
    },
    "quote": {
      "price_feed": "https://prices.example.com/btc/buy",
      "price_feed_schema": { "type": "json", "price_path": "/ask" }
    }
  }
}
```

`base` is used when the maker gives base; `quote` when the maker gives quote.
Both point to a quote-per-base price, so `quoteOffer`, `useOfferQuote`, and
solver ranking pick the effective feed from `give`. This is an additive
property on the existing card and index schemas; their version numbers do not
change.

## Pin a local card

Users can pin a solver card directly (a raw card, validated against the card
schema), participating in the merge like any registry entry. Omit `registries`
to also get the published index for the network, or pass `registries: []` to
pin only and follow no registry at all:

```ts
const { markets } = await discover({
  localCards: [{ card: pastedCardJson }],
});

const pinnedOnly = await discover({
  registries: [],
  localCards: [{ card: pastedCardJson }],
});
```

Pinned markets with a canonical ID for another network are skipped with a warning.
For supported local markets, `assetIdOf` reads the canonical ID regardless of
whether the market has a legacy short ID.

## Transport-delivered cards

### Discovering unlisted authors over Nostr

Pass the relays you want to query. This uses the default Bitcoin registry
alongside Nostr.

```ts
import { discover, nostrCardTransport } from "@arkade-os/solver-discovery";

const { markets } = await discover({
  cardTransports: [nostrCardTransport({ relays: ["wss://nostr.arkade.sh"] })],
});
```

Add `registries: []` for relay-only discovery. Set `network` to select another
Arkade network.

The built-in reader queries kind `SOLVER_CARD_KIND` using the selected
network's `d` tag, verifies the event signatures, and returns the latest
authenticated publication per key. It skips an event over its size or tag
limits, so a newer card that exceeds them leaves the older card in place. It
also reads at most 1,024 events across its relays and keeps at most 256 keys:
a newer card that arrives after the event cap leaves the older card in place,
and a key first seen after the 256th is missed. It
uses the platform WebSocket or Node's `ws` fallback, waits up to `timeoutMs`
(5 seconds by default), and closes the connections it owns. Pass `pool` to
share an existing Nostr pool.

A custom `fetch` can replace the reader. It must authenticate the event kind,
network tag, author, and signed `created_at`, then return the latest event per
key as `{ pubkey, createdAt, card }`. Set `card` to `null` if the latest event's
content cannot be parsed, so an older publication cannot stand in for it.
Reject when the query fails. The built-in reader discovers cards over the
configured relays. To refresh cards under their registry or pin provenance,
pass a `resolve` callback as described below.

`discover()` checks that the full card is valid on the selected network, that
its signature verifies under the event author's key, and that the event is
within `MAX_CARD_AGE_SECONDS` of the current time. An author self-attests its
name and market terms. An open card, including a spot card, must advertise a
relay that the client queried. The available RFQ relays are limited to the
intersection of the card's signed relay list and your configured discovery
relays. A usable registry or pinned market for the same key takes precedence.
An open market has `sourceType: "transport"`, `source: "nostr:<pubkey>"` with the
Nostr adapter, and `expiresAt` in Unix seconds.

The `nostr` source report distinguishes an empty successful query from a failed
query. A query fails only when no relay completed it and no authenticated card
arrived, so a relay that sends cards and then closes early counts as an answer.
Discovery fetches no pricing feeds.
Applications can rank same-asset candidates by their advertised fees without a feed.
`rankSolverMarkets` skips cross-asset estimates for open markets and keeps
those candidates available for quoting. Applications that explicitly price
relay-discovered markets should apply their outbound URL policy to the card's
self-advertised feed.

### Writing a card transport

Pass adapters in `cardTransports` to load signed cards. An adapter has a `name`
for source reports and can implement either or both methods. Both receive a
context with `network`, `now` in Unix seconds, and `signal`.

- `resolve(context, solvers)` fetches cards for identities supplied by registry
  indexes and pinned cards. A valid card updates a listing and keeps its provenance.
- `discover(context)` finds authors without a prior listing. It returns `cards`
  and `quoteRelays`, the client-approved Nostr relay URLs for RFQ in v0.

Adapters handle transport I/O and message authentication. Discovery verifies
and validates the signed cards, then merges and ranks the markets. The card's
`transports` field describes its RFQ rendezvous. Relay connections open only
when a configured adapter queries them.

For each author in a discovery or refresh query, the newest authenticated
publication wins. Equal publication times use the configured adapter order.
If the same open publication reaches multiple adapters, the first usable
relay scope is selected.

A registry pointer supplies the identity for `resolve`:

```ts
const { markets } = await discover({
  cardTransports: [{
    name: "listed-cards",
    resolve: ({ network, signal }, solvers) => myRelayQuery(solvers, network, signal),
  }],
});
```

Existing `transportCards: { fetch(solvers, network) }` configurations continue
to resolve listed solvers.

A card counts only from a listed key, under the listing's name, passing every
rule for its network, with a valid `sig` (`verifyCardSig`), and dated within
`MAX_CARD_AGE_SECONDS` of now either way. A failed refresh leaves the existing
listing available subject to its age.

A registry index older than `DEFAULT_MAX_AGE_SECONDS` (7 days) is stale. Its own
markets are held out with a warning, but the solvers it lists still resolve over
their transports, so a pointer-listed solver with a fresh card keeps trading.
Past `STALE_LISTING_TRUST_FACTOR` (4) max-ages the index vouches for no one and
its solvers stop resolving too, so a registry's removal of a solver eventually
wins over its listing. Open Nostr discovery, when configured, can still return
that solver's own fresh card as a transport market. Local pins are unaffected.

## Expo / React Native

Works out of the box — Hermes ships `fetch`, `AbortController`, and `BigInt`. If
you target an older runtime without global `fetch`, inject one:

```ts
import { discover } from "@arkade-os/solver-discovery";
await discover({ registries, fetchImpl: myFetch });
```

## React

The optional React entrypoint keeps a two-input quote form synchronized. It
fetches the market feed and recalculates the other field whenever the user edits
the given or wanted amount:

```tsx
import { useOfferQuote } from "@arkade-os/solver-discovery/react";

function QuoteForm({ market }) {
  const quote = useOfferQuote(market, { give: "base" });

  if (quote.solvable === false) return <p>This market cannot pay out the side you want.</p>;
  return (
    <>
      <input value={quote.giveAmount} onChange={(e) => quote.setGiveAmount(e.target.value)} />
      <input value={quote.wantAmount} onChange={(e) => quote.setWantAmount(e.target.value)} />
      <button disabled={quote.status !== "success" || !quote.plan?.limits.withinLimits}>
        Create offer
      </button>
    </>
  );
}
```

`useOfferQuote(market, opts)` returns the active input, both display amounts,
the latest `OfferPlan`, loading/error state, and the give/want setters. While a
new quote loads, `plan` keeps the last completed one and `status` is
`"loading"` from the first render after an edit, so gate actions on
`status === "success"` as above. Aborting `opts.signal` ends a pending quote
with `status: "error"`. Pass `opts.carrierSats`, the connected Service's dust,
for a market that sets `charges_delivered_carrier`; every quote on such a
market fails without it. With `give: "base"` the give field is the
base amount and the want field the quote amount; swap them for
`give: "quote"`. `quote.solvable` says whether the market declares limits for
— can pay out — the side received under `give` (null while no market is
selected), and `quote.plan?.receive.atomic` is the `wantAmount` to request.

The package does not install React for you: importing
`@arkade-os/solver-discovery/react` requires React in the app, while the root
package entrypoint does not import React.

## Core API

| Export | Purpose |
|---|---|
| `discover(opts)` | Fetch, merge, dedupe, and rank markets from registries, pinned cards, and `cardTransports`. Defaults to `network: "bitcoin"`. Omit `registries` to follow the network's published index. Pass `[]` for no indexes or a list of URLs to override the default. |
| `nostrCardTransport({ relays })` | Create a card transport for open Nostr discovery with an authenticated reader. Optional `timeoutMs`, `pool`, and `fetch` customize the read. An optional `resolve` refreshes listed cards. |
| `verifyCardSig(card)` | Whether the card's `sig` is its `discovery_pubkey`'s BIP340 signature over the canonical JSON. |
| `defaultRegistryUrls(network)` / `registryIndexUrl(network)` / `REGISTRY_INDEX_URLS` | The published index URL(s) for a network — the default `discover()` reads, exported so callers can surface or override it instead of hand-copying it. |
| `fetchIndex(url, opts)` | Fetch + validate a single per-network index (never throws). Defaults to `network: "bitcoin"`. |
| `listMarkets(markets)` | List available id pairs, how many solver candidates each pair has, and how many can pay out each side (`solvable.base` / `solvable.quote`). |
| `selectMarkets(markets, {baseId, quoteId, wantSide?, wantAmount?})` / `bestMarket(..., {cursor?})` | Filter to one id pair — and optionally to markets that can pay out `wantSide`, sized by `wantAmount` on that side — keeping the ranking. `cursor: 1` selects the second-ranked market. |
| `sideLimits(market, side)` | The side's `{ min, max }` bounds as exact bigints, or `null` when the solver cannot pay that side out — disabled (`max = "0"`) or carrying malformed/validation-rejected bounds. The single per-side solvability + size-bound primitive. |
| `quoteOffer(market, {give, giveAmount \| wantAmount, safetyBps?, carrierSats?})` | Fetch the feed and build a full `OfferPlan` (human in/out). |
| `planOffer({market, give, giveAmount \| wantAmount, feedValue, safetyBps?, carrierSats?})` | Same, from an already-fetched feed value (pure/sync). |
| `fetchFeedValue(url, schema, opts?)` | Fetch a raw feed and extract the numeric price using the market's `price_feed_schema`. |
| `deriveAtomicPrice` / `computeWantAmount` | Pure pricing primitives (exact rationals / BigInt). |
| `toAtomic` / `fromAtomic` / `displayPriceString` | Decimals-aware conversion. |
| `validateCard` / `validateIndex` | Dependency-free, `eval`-free schema validation. |

`give: "base"` deposits the base asset and receives the quote; `give: "quote"`
is the reverse (priced with `1/P`). Pass exactly one of `giveAmount` or
`wantAmount`: `giveAmount` fixes the deposit and computes the requested
receive amount, while `wantAmount` fixes the requested receive amount and
computes the minimum deposit. Either takes a display string/number, or a
`bigint` to stay in atomic units. `safetyBps` defaults to `50` — the cushion
that absorbs feed movement between funding and fill.

`carrierSats` is the connected Service's dust, in sats. A market that sets
`charges_delivered_carrier` needs it, and charges it only to a deposit that
settles in sats; planning another deposit on that market throws. An asset
deposit's carrier comes back on a payout that settles in sats, and a want that
the carrier alone covers costs one atomic unit of deposit.

Markets carry size limits for both sides (`min|max_base_amount`,
`min|max_quote_amount`) as decimal strings of atomic units — exact past 2^53,
where JSON numbers silently round — and `max = "0"` disables a side: the solver
cannot pay it out, so a market with zeroed base bounds only serves
`give: "base"`. Plans check the received side: `plan.limits.min === null` means
the market cannot pay that side at all, and `plan.limits.withinLimits` says
whether the received amount sits inside `[min, max]`.

## Roadmap

**Chained (multi-hop) offers** — not yet supported: `bestMarket`/`quoteOffer` match
direct `(baseId, quoteId)` pairs only. Planned: treat markets as directed edges
over canonical asset ids and route through intermediates (BTC → USDT → USDC)
via `findRoutes` / `planRoute` / `quoteRoute`, ranking routes by the compounded
net multiplier `∏(1 − (fee_bps + safety_bps)/10000)` and checking size limits
per hop at plan time. Note the protocol caveat: each hop executes as a separate
Arkade offer, so a chained route is **not atomic** — plans are indicative and
routing will be opt-in, never a silent fallback inside `quoteOffer()`. Full spec and
API design: [#1](https://github.com/arkade-os/solver-registry/issues/1).

## Registry reducer

The `solver-registry` bin validates a registry's `solvers/<network>/*.json` cards and
writes one `<network>.json` index per network. Run it from the registry root:

```sh
npx -p @arkade-os/solver-discovery solver-registry --check     # validate only
npx -p @arkade-os/solver-discovery solver-registry --out=dist  # write dist/<network>.json
```

`--commit=<sha>` and `--generated-at=<unix seconds>` pin the index metadata. By default
they come from `GITHUB_SHA` (else `git rev-parse HEAD`) and the clock. Any invalid card
or unknown network directory exits 1. The card and index JSON Schemas are in
[`schema/`](./schema/).

## Develop

From the SDK workspace root:

```sh
pnpm install --frozen-lockfile
pnpm -C packages/solver-discovery test:unit
pnpm -C packages/solver-discovery typecheck
pnpm -C packages/solver-discovery build
```

## Release

Preview or publish an independent discovery release from the SDK workspace root:

```sh
pnpm run release:dry-run -- solver-discovery patch
pnpm run release -- solver-discovery patch
```

Run stable releases from a clean `master` checkout with npm publish rights for
the `@arkade-os` scope. New releases use the SDK repository tag format
`@arkade-os/solver-discovery/X.Y.Z`. Tags through
[`solver-discovery-v0.5.0`](https://github.com/arkade-os/solver-registry/tree/solver-discovery-v0.5.0)
are in the registry repository.
