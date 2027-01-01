# @arkade-os/swap

The swap client for [Arkade Intents](https://arkade.money). You state a route — what to give,
what to take, and where the value ends up — and the client resolves the market, picks the
contract, decodes the destination, seals the secret, funds with the right packet, persists before
it watches, claims, and refunds. Framework-free TypeScript over `@arkade-os/sdk`: no DOM and no
Node-specific APIs in the core, so it runs in Node, the browser and React Native alike.

```ts
import { createSwapClient, IndexedDbAssetSwapRepository } from "@arkade-os/swap";

const client = createSwapClient({ wallet, repository: new IndexedDbAssetSwapRepository() });
```

Construction is synchronous and inert: no network, no wallet read, no repository open. The first
call that needs one does it.

## Compare open RFQ offers

`openRfq` is an explicit public search: it broadcasts the asset pair and atomic size.
It never publishes an invoice, payout address or wallet identity. Replies carry signed
solver cards and sealed indicative amounts; a discovered card stays local to this auction.
Open RFQ uses one version-1 wire shape with exact atomic amounts and signed-card bids.
Open offers require a usable directed Nostr rendezvous; feed-only routing remains separate.

```ts
import { generateSecretKey } from "nostr-tools";

const auction = await client.openRfq(
    { give, take, amount: 25_000n, amountOn: "give" },
    { secretKey: generateSecretKey(), relays, signal },
);
// Present auction.bids and let the user choose an offer.
const quote = await client.quoteBid(auction, auction.bids[selectedIndex]);
// Present the verified terms before funding.
const swap = await client.accept(quote);
```

The application supplies a fresh conversation key for each search. A selected offer is
verified through the normal directed quote path. Paused solvers and registry restrictions
still apply. Expired or worsened terms require a fresh selection; selection never fails
over. Tokens trade on Arkade; external Lightning and Bitcoin routes exchange native BTC only. An EVM
pair is refused before publication until that settlement corridor exists in the client.
See [`OpenRfqOptions`](src/client/openRfq.ts) for progress, relay and timing controls.

## Solver priority and failover

Opt in with `policy: { solverRouting: {} }`. The
[`SolverRoutingPolicy` API contract](src/client/solverRouting.ts) documents the defaults,
quote-only failover boundary and explicit-selection precedence.

```ts
import { completedSolverUsage, createSolverHealth, createSwapClient } from "@arkade-os/swap";

const client = createSwapClient({
    wallet,
    repository,
    policy: {
        solverRouting: {
            health: createSolverHealth({ storage: healthStorage }),
            preferences: async ({ network, direction }) => ({
                mode: "usage", // "manual" | "usage" | "cost"
                priority: savedPriorities[direction] ?? [],
                preferFirst: preferredSolverIds[direction],
                disabled: disabledSolverIds[direction] ?? [],
                usage: completedSolverUsage(await client.swaps(), network, direction),
            }),
        },
    },
});
const candidates = await client.candidates({ to: invoice });
const quote = await client.quote({ to: invoice });
await client.accept(quote);
```

Market discovery needs no configuration either: the client defaults to the reference solver
registry's index for the wallet's network (`REGISTRY_URL[network]`, exported). Follow your own
registry with `discovery: { registryUrl }`. A configured `discovery: { snapshot }` resolves
against a fixed market list offline.

## Discover solvers over Nostr

Set `discovery.nostr.relays` to find operators that publish fresh, signed solver cards
on those relays for your wallet's network. The default registry also participates.
Add `registryUrl: null` for relay-only discovery. Choose relays whose write policy
you trust, since open publishing can crowd out cards in the bounded discovery window.

```ts
const client = createSwapClient({
    wallet,
    repository,
    discovery: { nostr: { relays: ["wss://nostr.arkade.sh"] } },
});
const markets = await client.markets();
const quote = await client.quote({ to: invoice });
```

Relay-discovered markets carry `sourceType: "transport"` and `source: "nostr:<pubkey>"`.
Signatures identify the publishing key. The quote is addressed to that key using
the configured relays that the card also advertises. The default route choice
prefers live registry and pinned markets. Applications can use `policy.selectMarket`
to choose among candidates. An existing
`policy.allowedRegistries` still requires an exact source match. The client keeps
these cards in memory and rechecks them on refresh.

Arkade asset swaps use a price feed to verify quoted fees. Add the exact feed URLs
you trust to `discovery.nostr.allowedPriceFeeds` to enable those markets from relay
discovery. Use the canonical asset ID from `markets()` for a token listed only on
relays. These feed requests reject redirects. Lightning and Bitcoin corridor markets
need no price feed.

## The four routes

Each is one `quote` → `accept` chain. `quote` returns binding, verified terms and touches nothing
durable; `accept` writes the record, then funds.

```ts
const BTC = btcOn("arkade", "bitcoin"); // arkade:bitcoin/slip44:0 (slip44:1 on test networks)
const USDT = "arkade:bitcoin/asset:…";

// arkade -> lightning: pay an invoice. The amount is the invoice's.
await client.accept(await client.quote({ give: BTC, to: bolt11 }));

// arkade -> arkade: swap one asset for another.
await client.accept(
    await client.quote({ give: BTC, take: USDT, amount: 1_000_000n, amountOn: "give" }),
);

// arkade -> onchain: withdraw to a bitcoin address.
await client.accept(
    await client.quote({ give: BTC, to: "bc1p…", amount: 100_000n, amountOn: "take" }),
);

// lightning -> arkade: receive. The artifact is the invoice the solver minted.
const r = await client.receive({ via: "lightning", amount: 50_000n });
showToPayer(r.artifact.bolt11);
```

The receive is the one route that is not a two-step, and the asymmetry is deliberate. Its
artifact is an invoice whose claim secret has to be durable before a payer can act on it, so
`receive` returns only after `accept` has persisted. Reaching for `quote` and reading the invoice
off it would show a payer an invoice this client could not yet claim; the verb removes the
ordering from the caller.

Lightning quotes require `unified-htlc-v1`. Bitcoin withdrawals negotiate v1 or v2. Both need an operator
whose signer runs Arkade Script. A solver that doesn't offer the version refuses the quote
(`contract_version_unsupported`); one that predates contract versions answers with an unversioned
quote, which the client rejects. Either way nothing is funded. The client claims incoming
Lightning swaps using their stored preimage, so it must run before `refund_locktime`, unless an
Executor holds the claim.

```ts
import { RestExecutorProvider } from "@arkade-os/sdk";

const client = createSwapClient({
    wallet,
    repository,
    corridors: {
        lightning: { executor: { provider: new RestExecutorProvider(executorUrl) } },
    },
});
const r = await client.receive({ via: "lightning", amount: 50_000n });
r.offlineClaim; // "executor": this receive completes even if the client goes offline
```

A receive the Executor could not take has no `offlineClaim` and is claimed online. The Executor
can open the preimage once registered; see
[Offline claims of a unified HTLC](../sdk/README.md#offline-claims-of-a-unified-htlc) for what
that trusts it with, and for the claim template it must have registered.

`corridors.onchain.executor` does the same for a withdrawal's Bitcoin HTLC, after the lockup is
funded. The Executor claims after one confirmation, so only a quote asking for one is delegated.

The client needs a Bitcoin chain source to verify a v2 payout even when the Executor claims.
`createSwapClient` uses the network's default provider. Setting `corridors.onchain.chain` to
`null` disables the route and stops the client from monitoring restored withdrawals.
If the swap manager reports a missing `ChainSource`, check the Bitcoin transaction before
sending again. The recipient may already have been paid.

Bitcoin withdrawals support P2WPKH, P2WSH, P2TR, P2SH and P2PKH. See
[`RfqAuctionPolicy.onchainHtlcVersion`](https://github.com/arkade-os/ts-sdk/blob/1202a0d01181912885a9fc1953ffed367799b2be/packages/swap/src/client/policy.ts#L25-L27)
for the version defaults. V1 delegation may pay more than the minimum when the Executor
spends less than the fee budget. For v2, the Executor administrator must
[register the artifact and the `htlc_onchain_v2` template](https://github.com/arkade-os/executor/blob/5e67b1f93350f799c74d284ee103b247a36f33ef/README.md#register-an-exact-bitcoin-claim)
during deployment, before accepting delegations. If delegation is unavailable, keep the
client online to claim.

If every attempted solver refuses the contract version, `router.route()` can quote an exit.
Check `railId` and `minAmount` before sending. A collaborative exit can pay less than `amount`.

For an exact bridge deposit, call `client.quote()` directly or select the `onchain-swap`
option from `router.options()`. Set `policy.rfq.onchainHtlcVersion` to `"unified-htlc-v2"`
even for Taproot and request the deposit in sats with `amountOn: "take"`. Use a fresh address
on the correct network and a quote that allows enough time for funding, confirmation and claim.
The built-in claim pays one destination. Routes that require a separate memo output, an asset
transfer or an additional payment need a different transaction. Check the operator's boarding
delay against the wallet's refund window before offering this route.

Quotes bind a claim fee budget in sats. See [`onchainSwapRail`](https://github.com/arkade-os/ts-sdk/blob/1202a0d01181912885a9fc1953ffed367799b2be/packages/swap/src/payment/onchainSwap.ts#L53-L60)
for optional fee and lockup metadata. With a fixed receive amount, the client asks the solver
to lock the payout plus that budget. The default claim uses the full
budget as miner fee and arkd co-signs it once the fill is claimable. The budget is priced from
`corridors.onchain.claimFeeRateSatVb`, or from the L1 source's live estimate plus 50% where that
is higher. The headroom covers fees that rise between quote and claim, and is paid whether or not
they do. With the built-in claim, a quote whose budget is already below the higher of the
configured and live rates is refused before funding, and the claim itself refuses to reveal the
preimage while the budget is below it. `policy.rfq.onchainHtlcMaxNetworkFeeSat` sets the budget
directly. For manual claim mode, set the rate to `null` and supply an explicit budget.
A custom `corridors.onchain.claim` builder takes precedence over the built-in claim.

For a manual v2 claim, including a unilateral claim after `claimDelay`, pay exactly
`minClaimSat` to `payoutPkScript` at the same output index as the input spending the HTLC.
If the amount, script or index differs, the SDK cannot mark the withdrawal settled even
after confirmation. Inspect the transaction spending the HTLC and reconcile the payment manually.

### One call instead of two

`pay`, `receive` and `exchange` are `quote` → fee ceiling → `accept`, and add no capability the
client did not already have. What they add is the ceiling; what they subtract is vocabulary — a
product integrating payments never types the words route, corridor, market or quote.

```ts
await client.pay(destination, { amount: 50_000n, maxFee: { amount: 500n, asset: BTC } });
await client.receive({ via: "lightning", amount: 50_000n });
await client.exchange({ give: BTC, take: USDT, amount: 1_000_000n, amountOn: "give" });
```

`pay` takes any of the four destination forms — a bolt11 invoice, a bitcoin address, an Arkade
address, or a BIP21 URI carrying one of them — and exactly one corridor claims each. A plain
Arkade address is not a swap and does not become one: same asset, same rail, rate 1. It returns a
txid and no swap id, which is why `PayResult` has two arms.

Omit `amount` exactly when the destination pins it. An amount-bearing invoice does; passing one
beside it is `AmountMismatch` rather than a silent preference.

## Asset ids and amounts

Asset ids are CAIP-19 with the rail as the CAIP-2 namespace, `<rail>:<network>/<namespace>:<ref>`.
`arkade`, `bolt11` and `bitcoin` are the implemented rails, and BTC has one id per rail. Use
`btcOn(rail, network)` and `arkadeAsset(network, id)` rather than writing the strings, and
`canonicalAssetId` when the input is human:

```ts
const asset = canonicalAssetId("BTC", {
    network: "regtest",
    assets: [{ ticker: "BTC", id: "arkade:regtest/slip44:1" }],
});
```

Ticker matching is case-insensitive, scoped to the wallet's network, and refuses a collision
instead of guessing.

Amounts are `bigint` atomic units everywhere inside the client. Decimal strings exist at two
boundaries and mean different things at each: display decimals (`"0.001"`) belong to the UI, atomic
decimals (`"100000"`) belong to records and RFQ payloads. `Amount.parse` and `Amount.format` cross
the first; the client crosses the second itself.

### Asset swap contract preference

Asset RFQs list `asset-swap-directed-nonce-v2` after the existing directed versions. A solver
selects the first version from the client list that it serves, so promoting nonce-v2 requires
changing the order in a future client release after a funded fill and cancel have been verified
on an operator that runs Arkade Script in its signer. Funded offers continue to use their deposit
script to select the contract for settlement and recovery.

## Watching, history and cancelling

There is no required `start()`. The client reads its repository once — `await client.ready` is
that read — and arms the drive when it finds live work, or on the first `accept` when it does
not. `start()` and `stop()` exist for manual control; `stop()` is a pause, not a cancellation, and
disposal is terminal cleanup that leaves every durable record and wallet registration recoverable.

```ts
const off = client.onUpdate(({ swap, outcome, detail }) => render(swap.id, outcome, detail));

const live = await client.swaps({ outcome: "funded" });
const { outcome } = await client.cancel(swapId);
const result = await client.recover(swapId);
```

`onUpdate` replays the current outcome of every swap it knows, then streams transitions, keyed on
the derived outcome so a legal backslide is delivered once. `Outcome` is one trader-centric
vocabulary across both families: `refunded` always means the value came back and a receive-leg
solver reclaim is `lapsed`, never the same word. The protocol's own state string is on `detail`
for logs.

`cancel` is typed to asset swaps, because that is where a cancel right exists. Corridor swaps
decompose into quote expiry, a timelocked refund and a lapse instead. A cancel that loses the race
to a fill reports the fill rather than throwing.

## Errors

Sixteen classes, each a condition noun, all reachable from the root; `SWAP_ERROR_NAMES` is the
complete list. `SwapRefusal` is the solver declining — a decision, not a fault — and it is the one
member the protocol layer owns. Everything else names what the client refused and why:
`UnsupportedRoute`, `AmbiguousDestination`, `AmountMismatch`, `QuoteExpired`, `MaxFeeExceeded`,
`InsufficientFunds`, `QuoteVerificationFailed`, `NotCancellable`, `ClientDisposed`,
`MissingCorridorDep` and the rest.

## Storage backends

| Backend                        | Import from                           | For                                             |
| ------------------------------ | ------------------------------------- | ----------------------------------------------- |
| `InMemoryAssetSwapRepository`  | `@arkade-os/swap`                     | tests, one-shot scripts — nothing survives exit |
| `IndexedDbAssetSwapRepository` | `@arkade-os/swap`                     | the browser (or a polyfilled IndexedDB)         |
| `SQLiteAssetSwapRepository`    | `@arkade-os/swap/repositories/sqlite` | React Native, over your SQLite driver           |
| `RealmAssetSwapRepository`     | `@arkade-os/swap/repositories/realm`  | React Native, over your Realm instance          |
| `nodeSwapRepository()`         | `@arkade-os/swap/node`                | Node — file-backed SQLite, opened for you       |

There is no implicit default and never an in-memory fallback: accepting a swap with nowhere to
write it is the silent loss the rule exists to forbid, so `accept` refuses with
`MissingCorridorDep("arkade", "repository")` instead. In-memory is available, explicitly, which is
the only way ephemeral storage is on the table.

Neither React Native subpath adds a dependency — they take the SDK's structural `SQLExecutor` and
`RealmLike` handles, so you pass the database you already opened. `@arkade-os/swap/node` is the
exception and the only entry point that imports `node:` builtins, which is why it is a subpath
rather than something the main entry falls back to. It opens the database under the platform
config directory at `arkade/swaps/swaps-<network>.sqlite`, and it is the one backend whose
disposal closes a connection, because it is the one that opened it:

```ts
import { nodeSwapRepository } from "@arkade-os/swap/node";

await using swaps = nodeSwapRepository({ network: "bitcoin" }); // or { path } to choose the file
```

Records are stored whole. The SQLite and Realm backends serialize each record to JSON with only
the queryable columns mapped out, so a field they do not know about survives — which is what a
consumer's cast-extended record relies on. JSON is narrower than IndexedDB's structured clone,
though: a `Date` in a field you added comes back an ISO string, a `Set` or `Map` comes back empty,
and a `bigint` throws on save. The package's own records are JSON-safe by design; keep yours that
way too.

For bounded reads, all four backends provide `getAssetSwapsPage`,
`getRfqSwapsPage`, and `getSwapRecordsPage`. Pass `{ limit, after? }` with a
limit of 1–500, then use each result's `nextCursor` for the following page.
Asset swaps and swap records sort by ID. RFQ swaps sort by `(updatedAt, rfqId)`
and accept `{ state?, since? }`; `since` is inclusive Unix seconds. Keep the
filter fixed while paging. Repository collection reads use pages directly;
internal recovery and lifecycle paths consume every page before acting.
SDK transaction-history page `since` values use Unix milliseconds instead.
SQLite RFQ pages use a row-value comparison, so they need SQLite 3.15.0 or
newer.

### Restore an imported wallet

Run the core wallet's `restore()` first (addresses, contracts, history), **then** create the client:

```ts
await wallet.restore();
const client = createSwapClient({ wallet, repository: new IndexedDbAssetSwapRepository() });
await client.ready;
```

`client.ready` rebuilds a record for every offer deposit in that history, with
`market: { kind: "restored" }`. A client created before `restore()` finishes rebuilds only what
history held at that moment, until its next construction. Corridor swaps a `0.0.x` client stored
are adopted the same way, with `backend: "rfq"`.

## Runtime requirements

The one global the core requires is `crypto.getRandomValues`. Node and browsers have it; React
Native does not, so install `react-native-get-random-values` (or `expo-crypto`) and import it
before this package. `crypto.subtle` is unused. `EventSource` and `WebSocket` are needed only by
the watch and relay transports, each of which takes an injected implementation, and `WebSocket` by
the onchain corridor's default Electrum reads (see below). `structuredClone`
is needed only by `accept()` with `selectedVtxos`; React Native without it needs a polyfill.

The client takes no operator URL. Operator info, Arkade chain reads and broadcast are all derived
from the wallet, which is the single place that knows which operator it speaks to. The onchain
corridor is the exception: `IWallet` carries no L1 provider, so it reads bitcoin through the SDK's
shared provider for the network, `defaultOnchainProvider(network)`: Electrum, or Esplora on testnet.
Pick your own Esplora
with `corridors: { onchain: { chain: { esploraUrl } } }`, or pass `{ provider }` to read through
your own `OnchainProvider`: the wallet then watches and claims the HTLC over its own backend.

## Subpaths

| Subpath                            | What it is                                                        |
| ---------------------------------- | ----------------------------------------------------------------- |
| `@arkade-os/swap`                  | the client, the verbs, the vocabulary, the error taxonomy          |
| `@arkade-os/swap/advanced`         | the orchestration below the verbs: the drive, corridors, RFQ wire  |
| `@arkade-os/swap/node`             | the Node storage default                                          |
| `@arkade-os/swap/repositories/*`   | the React Native backends                                         |
| `@arkade-os/swap/nostr`            | the Nostr RFQ transport, for hand-building one                     |
| `@arkade-os/swap/protocol`         | the v1 building blocks, deprecated                                 |

The root is a curated surface — if a name the client's modules define is not on it, it is on
`./advanced` (manual driving with `createSwapDrive`, destination claiming with `corridorSet`,
custom quote flows with `acceptQuote`/`quoteViaRfq`, record reading with `recordLeg`/`swapOf`).
"Advanced" is a deliberate deep subpath, not a second compatibility promise: those names move
with the client's internals across minor versions; the root is what stays put.

`./nostr` is a floor and not a deprecation: the client opens the card's rendezvous itself, and the
subpath is what keeps that an escape hatch rather than a wall. `nostr-tools` is a regular
dependency, since the root declarations name its pool type, but the client imports it only once
Nostr is used.

`./protocol` is the other kind of subpath, and it is a floor rather than a staging area. Every
name on it was the integration surface before this client — requests, covenants, records, the RFQ
manager, the restore scan — and each carries an `@deprecated` pointer naming what replaces it.
None of them is on the root: this release breaks against `0.1.0-rc.1` regardless, so a period of
re-exports would have split one migration into two and left 200 v1 names on a root whose claim is
to be the v2 surface. Nothing on the subpath is scheduled to be removed, and the tags mean "the
client does this for you now" rather than "this goes away next release". `MIGRATION.md` has the
table, including the names that have no floor and why.

## Further reading

- [MIGRATION.md](./MIGRATION.md) — every rename, every removal, and where each v1 name went.
- [V2_API.md](./V2_API.md) — the developer UX note on the client surface.
