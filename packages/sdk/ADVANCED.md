# Arkade TypeScript SDK: Advanced Topics

These sections cover the SDK beyond everyday wallet use. Start with the [README](README.md) for installation and the basics, and with [docs.arkadeos.com](https://docs.arkadeos.com) for guides.

- [Spending and exits](#spending-and-exits): [Onchain cosigning](#onchain-cosigning), [Concurrent Spending & Coin Reservations](#concurrent-spending--coin-reservations), [Unilateral Exit Packages (pre-signed)](#unilateral-exit-packages-pre-signed), [Exit data available offline](#exit-data-available-offline)
- [Startup and background work](#startup-and-background-work): [Running the wallet in a service worker](#running-the-wallet-in-a-service-worker), [Faster startup without changing existing reads](#faster-startup-without-changing-existing-reads), [Worker Architecture](#worker-architecture)
- [Contracts and repositories](#contracts-and-repositories): [Contract Management](#contract-management), [Repository Pattern](#repository-pattern)
- [Deprecated APIs](#deprecated-apis): [Delegation](#delegation)

## Spending and exits

### Onchain cosigning

Boarding outputs, and unrolled virtual outputs the operator supports, can be spent immediately with the operator's cosignature, without waiting for the exit timelock or joining a batch. This needs an operator that exposes onchain cosigning (`POST /v1/tx/onchain/cosign`) and accepts the selected coin type; automatic flows fall back to the previous paths on an unsupported endpoint or a definite rejection from the operator.

```typescript
// Pay onchain from boarding / unrolled coins
const txid = await wallet.sendOnchain({
  outputs: [{ address: 'bc1q...', amount: 50_000 }]
})

// Sweep every cosignable onchain coin (inputs minus fee) to one address
await wallet.sendOnchain({ outputs: [], sweepTo: 'bc1q...' })

// Cosign a PSBT built elsewhere; returns the broadcast txid
await wallet.cosignOnchainTx(psbt) // base64 string or Transaction
```

For `cosignOnchainTx`, foreign inputs must already be signed but not finalized: the wallet signs only its own inputs, and arkd refuses a finalized input and finalizes the transaction itself.

Preflight: a confirmed wallet input must be more than `onchainCosignMarginBlocks` (wallet config, default 6) blocks from exit maturity; an unconfirmed one is accepted, since its exit cannot have matured. arkd cosigns at most 64 inputs, so a sweep takes the 64 largest coins and leaves the rest for the next one. Failures surface as `OnchainCosignPreflightError` (nothing was submitted), `OnchainCosignRejectedError` (server refused; `arkErrorName` holds its error code) or `OnchainCosignUnsupportedError` (the provider, or an older service worker, cannot cosign). Use `isCosignFallback(e)` to decide whether paying another way is safe; the automatic paths below do exactly that:

```typescript
import { isCosignFallback, OnchainCosignAmbiguousError } from '@arkade-os/sdk'

try {
  await wallet.sendOnchain({ outputs: [{ address, amount }] })
} catch (e) {
  if (!isCosignFallback(e)) throw e // includes OnchainCosignAmbiguousError
  await payThroughABatch()
}
```

`OnchainCosignAmbiguousError` means the transaction may have been broadcast (a transport failure, or a server error after submission, an unstructured 404 included): do not retry with other coins. The inputs stay pending until the chain resolves.

For `sendOnchain` and `cosignOnchainTx` that check is enough. `Ramps.offboardExact` is stricter, because `isCosignFallback(e)` only says arkd did not sign. The wallet already did, and an operator that kept the signed transaction can complete it later, so it rethrows every `OnchainCosignRejectedError` after signing instead of paying through a batch. Paying from other coins could pay twice, and a batch offboard cannot be made to conflict with the kept transaction: arkd refuses an intent that has onchain (boarding) inputs and onchain outputs (`INVALID_INTENT_PROOF`). The caller picks the strategy:

- Wait for the held inputs to resolve and retry. The hold ends when an onchain sync sees the coins spent, or releases them once the chain tip is 6 blocks (`ONCHAIN_PENDING_RELEASE_BLOCKS`, fixed, not `onchainCosignMarginBlocks`) past the tip at signing. There is no event for it: track the block height and retry after that. The sync may show that the original payment went through, so before retrying check that it did not complete (the coins are spent, or the recipient has the funds), and retry only if it did not.
- Settle the boarding coins into VTXOs first (no onchain output), then offboard from those. That spends the coins, so the kept transaction can no longer confirm, but it joins a batch before the coins expire, which costs the user a fee and a fresh VTXO lifetime.
- Accept the risk and pay again, if the operator is trusted not to complete the transaction.

Contracts carry a `scope`: `"offchain"`, `"onchain"` or `"both"`. It controls whether the contract's onchain coins are watched and spent through cosigning; boarding contracts default to `"onchain"`.

Automatic behaviour:

- `VtxoManager` renews boarding coins that are near expiry via cosign, falling back to the CSV path. It never sweeps unrolled outputs (that would undo the exit); spend those with `sendOnchain` or `cosignOnchainTx`.
- `Ramps.offboardExact` and the payment router's onchain rail spend onchain coins directly when they alone cover the amount; otherwise they use the batch path. `Ramps.offboard` always uses the batch path.

#### Arkade contracts

Arkade contracts can spend their own onchain UTXOs. Pass an `emulator` (cosigner for covenant leaves) and an `onchain` provider to `connect`:

```typescript
import { arkade } from '@arkade-os/sdk'

const ark = await arkade.Arkade.connect({ arkade: arkProvider, emulator, onchain })
const contract = ark.contract(program)

const txid = await contract.functions
  .claim(/* args */)
  .from(utxo)
  .to(destinationScript, 40_000n)
  .onchainFee(500n)       // must not exceed the surplus; without change() it must equal it
  .change(changeScript)
  .sendOnchain()          // or .buildOnchain() for the unsigned Transaction
```

An onchain spend with Arkade Script must go through a function without the operator key; the emulator's onchain endpoint refuses one that contains it.

#### Unified HTLC

`UnifiedHTLC.script(options)` derives one nine-leaf Taproot tree for either an Arkade VTXO or a Bitcoin UTXO. The `rail` option selects timing validation. Arkade opens the solo claim before the solo refund and uses a zero claim fee cap. Bitcoin opens the solo refund first, at or after the operator's boarding exit delay, and opens its joint refund at or after the solo refund.

```mermaid
flowchart LR
  funder["Funder"] --> lockup["V1 HTLC output"]
  lockup --> claim["Preimage + tweaked operator"]
  lockup --> refund["Receiver + tweaked operator, or tweaked operator after CLTV"]
  claim --> receiver["Pinned receiver program<br/>at least max(minClaimSat, input − claimFeeCapSat)"]
  refund --> sender["Pinned sender program<br/>at least the full input value"]
```

For Bitcoin, see [`payoutPkScript`](src/script/contracts/unifiedHtlc.ts#L36-L41) for version selection and [`UnifiedHTLC.programFor`](src/script/contracts/unifiedHtlc.ts#L52-L57) for the v2 funding rule. To [reconstruct a v2 lockup](test/unified-htlc.test.ts#L58-L77), set `receiverScript` to [`UnifiedHTLC.payoutProgram(payoutPkScript)`](src/script/contracts/unifiedHtlc.ts#L77-L79). Pass the same options to `UnifiedHTLC.programFor` and `UnifiedHTLC.args`.

### Concurrent Spending & Coin Reservations

By default the wallet runs one spend at a time: a `send` issued while a settle or a collaborative
exit waits for its batch swap queues until that batch swap finalizes, and an exit with an amount
spends every spendable VTXO. Opt in to let spends overlap on disjoint VTXOs:

```typescript
const wallet = await Wallet.create({ identity, operatorProvider, concurrentSpending: true })
```

With `concurrentSpending`:

- `send`, `settle` and asset operations hold the wallet lock only while they pick and reserve their
  inputs; submitting the Arkade transaction and waiting for the batch swap run unlocked.
- `Ramps.offboard(address, fees, amount)` and `offboardExact` spend only the VTXOs that cover the
  amount (soonest expiry first, as `send` picks), so the rest of the balance stays spendable. A
  full exit, and an exit that names its `vtxos`, behave as before.
- Naming a VTXO that another operation is spending (`send({ selectedVtxos })`,
  `settle({ inputs })`) throws `VtxoReservedError` before anything is submitted (both do so
  without the option too). Exits that pick their own VTXOs retry the pick.
- Boarding UTXOs a settle is spending stay in `getBoardingUtxos()` and the boarding balance, but
  a bare `settle()`, `Ramps.onboard` without explicit UTXOs and the boarding poll skip them until
  that settle finishes, and naming one elsewhere throws `VtxoReservedError`.

Concurrency only helps when the balance sits in more than one VTXO: a wallet holding a single VTXO
still has one operation at a time. Renewal and a bare `settle()` merge the VTXOs they spend into
one output.

#### Holding VTXOs for your own use

`Wallet.reserveVtxos` keeps VTXOs out of every pick the SDK makes for you — `send`, `settle()`, exits,
renewal, payment-router rails and swap funding — until you release them. You can still spend them
by naming them. It works with or without `concurrentSpending`.

```typescript
const hold = wallet.reserveVtxos(coinsForThisOrder)
try {
    await wallet.send({ recipients, selectedVtxos: coinsForThisOrder })
} finally {
    hold.release()
}
```

Held VTXOs stay in `getVtxos()` and in `getBalance().total`, and move from `available` to
[`reserved`](README.md#checking-balance). Holding a VTXO that is held or being spent throws `VtxoReservedError`. If the SDK had
already picked a VTXO when you hold it, that spend throws `VtxoReservedError` (`holder: "held"`)
instead of spending it; exits and renewal pick again or retry on their own.

For `ServiceWorkerWallet`, use `await workerWallet.reserveVtxos(coins, operationId)` after saving
that operation id durably in your application. The worker persists the hold under its identity
and operator URL before acknowledging it, and restores holds before automatic spending starts.
Retry the same id and inputs after a lost reply or restart. These holds also block explicitly
selected SDK sends and settlements; they are for transactions the application builds externally.
Await `hold.release()` only after proving settlement or non-submission. An ambiguous submission
must keep its hold. Acquire and release require a worker supporting scoped reservations; a retained
handle cannot release a different identity/operator/network's hold after worker reinitialization.

Direct wallet limits:

- Reservations are in memory, per `Wallet` instance. Two processes or two `Wallet` instances on one
  seed do not see each other's reservations; the operator refuses whichever spend loses.
- Deprecated-signer migration and recovery name the VTXOs they move, so they can spend a held VTXO.
- Renewal skips a held VTXO even once it is inside the renewal threshold, since renewing would
  change the outpoint you are holding. It logs a warning naming each such VTXO; spend or release a
  long-lived hold before the VTXO expires, or the operator sweeps it and it comes back only through
  recovery.
- `toReadonly()` views and the service worker's balance reads do not see reservations.
- Expo wallets accept `concurrentSpending` but do not expose holds yet.

If your app keeps its own reserved-outpoint set, call `reserveVtxos` where you add to it and
`release()` where you remove, then let the SDK pick: plain `send`, router payments without
`selectedVtxos`, and exits without `vtxos` all skip what you hold.

### Unilateral Exit Packages (pre-signed)

`Unroll.sessionFor` (and the `Unroll.Session` it builds) requires the wallet — keys plus
indexer access — to stay online for the whole multi-day exit. `UnilateralExit` removes that
requirement: it pre-signs **every** transaction needed to unroll a VTXO's offchain
transaction chain onchain **and** sweep each matured output
to an address you solely control, then emits a versioned JSON package that anything with an
Esplora-compatible endpoint can execute — no keys, no Arkade infrastructure.

> **Note:** Unilateral exit handles **BTC value only** and does not represent any assets a
> VTXO carries — do not pass asset-bearing VTXOs (those with a non-empty `assets` field).

The flow is **quote → fund → prepare → execute**:

```typescript
import { UnilateralExit, OnchainWallet, serializeExitPackage } from '@arkade-os/sdk'

const onchainWallet = await OnchainWallet.create(identity, 'bitcoin')

// 1. Quote: how many txs, how many sats (no funds needed, nothing signed)
const quote = await UnilateralExit.estimate({
  wallet,
  onchainWallet,
  sweepAddress: 'bc1p...',      // where the exited funds land
  // feeRate: 2,                // sat/vB — defaults to the provider estimate
})
console.log(quote.totals.txCount, quote.totals.fundingRequiredSats, quote.shortfallSats)

// 2. Deposit quote.shortfallSats to quote.fundingAddress, wait for confirmation

// 3. Prepare: signs everything and broadcasts the fee-funding splitter,
//    reserving the fee budget onchain
const pkg = await UnilateralExit.prepare({ wallet, onchainWallet, sweepAddress: 'bc1p...' })
const json = serializeExitPackage(pkg) // hand this to any executor

// 4. Execute anywhere — here, or on a machine that has only an Esplora URL
const executor = new UnilateralExit.Executor(pkg, wallet.onchainProvider)
for await (const event of executor) {
  console.log(event.stepIndex, event.kind, event.status)
}
```

Where the executing machine does hold the `Wallet`, `UnilateralExit.execute(wallet, pkg, opts?)`
returns the same executor with the exit observer already wired, so the repository re-reads each
branch as it confirms and again as its sweep does — picking the exit up as it lands, indexer lag
permitting. The same prompt-not-guarantee caveat as [`Unroll.sessionFor`](README.md#step-1-unrolling-virtual-outputs) applies, with the
sweep-confirm re-read as its own retry.

Every exit terminates in a **sweep**. Unrolling only lands a VTXO back onchain still encumbered
by its Arkade script; the funds become yours unilaterally only once a sweep spends that output
through the CSV-timelocked exit path to `sweepAddress`. So the package always pairs each exited
VTXO with a pre-signed sweep, and `totals.recoveredSats` is what arrives at `sweepAddress` after
the timelocks mature. A VTXO whose sweep cannot be signed — e.g. a contract path that needs
another party — is dropped from the package rather than left half-exited onchain.

Key properties:

- **Contract-aware**: exit paths are resolved through the contract handler registry, so
  contract VTXOs are pre-signable
  too — paths needing other parties' signatures are skipped with a reason.
- **Shared ancestors are paid once**: VTXOs under the same commitment share tree
  transactions; the package contains one step (and one fee) per unique transaction.
- **Idempotent execution**: the executor re-checks the chain before every action, so it can
  be killed, moved, and re-run at any point; already-confirmed steps are skipped.
- **Per-VTXO isolation**: one sweep per VTXO plus fan-out fee funding means one failed
  branch never blocks the others.
- **Confidentiality**: packages contain no key material, but sweeps of condition paths embed
  the condition witness — treat the file as confidential until
  broadcast.
- `validUntil` carries the earliest batch expiry: execute before it, or the operator may
  sweep the expired batch first.

### Exit data available offline

The exit above resolves a VTXO's transaction chain from the Arkade **indexer** at
exit time. To make a unilateral exit work even when the indexer is unreachable,
configure a `virtualTxRepository` (SQLite / Realm / IndexedDB / InMemory): the
wallet then captures each received VTXO's exit branch locally and prunes it on
spend, and `estimate` / `prepare` read that data **local-first**, falling back to
the indexer only on a miss.

```typescript
import { Wallet, InMemoryVirtualTxRepository } from '@arkade-os/sdk'

const wallet = await Wallet.create({
  identity,
  storage: {
    walletRepository,
    contractRepository,
    virtualTxRepository: new InMemoryVirtualTxRepository(),
    // Optional. `mode` defaults to "lite" (structure only, cheap — most VTXOs
    // never exit). Use "full" to also store the pre-signed PSBTs, so an exit
    // needs no Arkade indexer (only an Esplora endpoint to broadcast).
    exitDataCapture: { mode: 'full' },
  },
})
```

- **Lite (default)** stores only the chain structure; an exit still fetches PSBTs
  from the indexer. **Full** stores the PSBTs too, so the exit is fully
  indexer-independent. `minExitWorthSats` (default 1000) skips dust VTXOs.
- Capture and prune are best-effort — a persistence failure never blocks sync or
  the exit. Pruning is ref-counted, so tree ancestors shared by other VTXOs survive.
- **Provider tier:** pass extra sources via `exitDataCapture.sources` to resolve
  exit data from your own service before the indexer — implement the
  `ExitDataSource` interface (`getVtxoChain` / `getVirtualTxs`).

## Startup and background work

### Running the wallet in a service worker

The SDK provides a `MessageBus` orchestrator that runs inside a service worker
and routes messages to pluggable `MessageHandler`s. The built-in
`WalletMessageHandler` exposes all wallet operations over this message bus, and
`ServiceWorkerWallet` is a client-side proxy that communicates with it
transparently.

#### Service worker file

```javascript
// service-worker.js
import {
  MessageBus,
  WalletMessageHandler,
  IndexedDBWalletRepository,
  IndexedDBContractRepository,
  IndexedDBBatchRegistrationRepository,
} from '@arkade-os/sdk'

const walletRepo = new IndexedDBWalletRepository()
const contractRepo = new IndexedDBContractRepository()

const bus = new MessageBus(walletRepo, contractRepo, {
  messageHandlers: [new WalletMessageHandler()],
  tickIntervalMs: 10_000, // default 10s
  // Optional, same opt-in as `storage.intentRepository` on a main-thread
  // wallet. Omit it and the worker persists no batch registration, reconciles
  // none on restart, and counts registration-locked virtual outputs as available
  // (`pendingSettlement` stays 0).
  intentRepository: new IndexedDBBatchRegistrationRepository(),
})

bus.start()
```

#### Client-side usage

```typescript
// app.ts
import { ServiceWorkerWallet, MnemonicIdentity } from '@arkade-os/sdk'

// One-liner: registers the SW, initializes the MessageBus, and creates the wallet
const wallet = await ServiceWorkerWallet.setup({
  serviceWorkerPath: '/service-worker.js',
  identity: MnemonicIdentity.fromMnemonic('abandon abandon...'),
})

// Use like any other wallet — calls are proxied to the service worker
const address = await wallet.getAddress()
const balance = await wallet.getBalance()
```

For watch-only wallets, use `ServiceWorkerReadonlyWallet` with a
`ReadonlySingleKey` identity instead.

Deploy the page and worker from the same SDK version. Each proxy stays bound to its original
identity, operator URL and network, including reads used to prepare transactions. If another tab
reinitializes the worker for a different wallet, the old proxy rejects requests. Pass
`expectedNetwork: 'regtest'` (or your configured network) to `setup` or `create` to verify it during
bootstrap. Mixed protocol versions reject requests and require a worker update.

Use `wallet.onWalletUpdate(update => { ... })` to subscribe to contract and coin updates, and call
its returned function to unsubscribe. It filters `CONTRACT_EVENT`, `VTXO_UPDATE` and `UTXO_UPDATE`
by the same captured wallet binding; raw service-worker message listeners do not provide that check.

### Faster startup without changing existing reads

Existing `Wallet` and `ReadonlyWallet` reads (`getVtxos`, `getBalance`, and
`getTransactionHistory`) still synchronize before answering. Retryable provider
failures retain the existing offline fallback; terminal errors still reject.
Contract initialization still awaits synchronization and watcher startup by default.

For a returning wallet with persisted contracts, opt into `lazyInitialization: true`
and use `getStoredVtxos()` or `getStoredBalance()` (same [fields](README.md#checking-balance) as `getBalance()`) for the initial display. These
methods return cached data and request background synchronization. They can return
empty or stale data, so inspect `(await wallet.getContractManager()).getSyncState()`:
an absent `lastSyncedAt` means no successful sync this session, `syncing` means work
is in flight, and `degraded` means refresh failed. Await `manager.whenBooted()` and
inspect that state again before treating initialization as successful. Refresh the
display after completion; cached reads do not guarantee a change event.

`getStoredBalance().boarding.loaded` is false until this wallet instance has fetched
boarding inputs. Call `getBoardingUtxos()` to refresh them. Stored methods are for
display, not transaction inputs; use the normal reads and spending APIs for actions.
New contract registration, identity setup, and operator info validation can still
require provider calls even with lazy initialization enabled.

Service-worker factories expose the same `lazyInitialization` option and a separate
`lazyBoarding: true` option. Lazy boarding defers the explorer-backed boarding and
history refresh, reports `boarding.loaded: false`, and broadcasts `UTXO_UPDATE`
when boarding loading completes. Both options default to false and survive worker
reinitialization. Existing `GET_BOARDING_UTXOS` requests remain live reads.

Boarding addresses are fetched concurrently in both modes, so wallets with rotated
addresses benefit without opting into changed initialization timing.

### Worker Architecture

The _worker_ captures the background processing infrastructure for the SDK.
Two platform-specific implementations share common patterns (pluggable
handlers, periodic scheduling, repository/provider dependency injection) but
differ in orchestration and communication.

| Platform | Directory                                    | Orchestrator | Communication |
|----------|----------------------------------------------|-------------|---------------|
| **Browser** | [`browser/`](./src/worker/browser/README.md) | `MessageBus` inside a Service Worker | `postMessage` between SW and window clients |
| **Expo/React Native** | [`expo/`](./src/worker/expo/README.md)       | `runTasks()` called from foreground interval and OS background wake | `AsyncStorageTaskQueue` inbox/outbox |

See the platform READMEs for architecture details, runtime flow, and usage
examples.

## Contracts and repositories

### Contract Management

Both `Wallet` and `ServiceWorkerWallet` use a `ContractManager` internally to watch for virtual outputs and persist them into repositories. This provides resilient connection handling with automatic reconnection and failsafe polling - for your wallet's default address and any external contracts you register (Boltz swaps, HTLCs, etc.).

When you call `wallet.notifyIncomingFunds()` or use `waitForIncomingFunds()`, it uses the ContractManager under the hood, giving you automatic reconnection and repository-backed event replay for free - no code changes needed.

`watcherConfig.failsafePollIntervalMs` (default `20_000`) controls how often the watcher replays repository changes into contract events; it does not fetch fresh VTXOs from the indexer.

To watch transactions at scripts you don't know in advance (extension packets at someone else's offer, say), `indexerProvider.getFilteredSubscription(filter, signal)` streams what a server-side CEL filter matches. It yields `SubscriptionEvent | SubscriptionHeartbeat`, so check `type === "event"` before reading `tx`. A custom `IndexerProvider` must implement it.

#### Compiler artifacts

Read compiler format v1 JSON with `arkade.programFromArtifact`, which returns a normalized Program at version 1. `arkade.parseProgram` reads normalized Program JSON and defaults omitted versions to 1. Only version 1 is supported, with typed `{ name, type }` declarations for every constructor parameter and call argument. Explicit version 0 programs, including persisted contracts, are rejected; there is no automatic migration. Older SDKs reject version 1 programs rather than silently reconstructing a different script. A function with Arkade Script and the `tapscript` function of the same name are one call, such as `contract.functions.claim(...)`. Any other `tapscript` function is its own call, such as `contract.functions.unilateral()`. The order of `leaves` in the artifact still determines the Taproot tree. This example assumes a `digest: bytes32` constructor and a `claim` function with one `preimage: bytes32` covenant argument; wallet, artifact JSON and matching digest/preimage values are already available.

Declarations retain the compiler's native scalar names: `pubkey`, `signature`, `bytes`, `bytes20`, `bytes32`, `asset`, `int`, `bool` and `AssetGroup`. There are no `hash` or `sig` type aliases. Byte types take `Uint8Array`; `int`, `bool` and `AssetGroup` take `bigint | number`, with `bool` restricted to `0` or `1`. Fixed widths follow the type itself, without extra width or boolean flags. The SDK requires every `pubkey` to be a 32-byte x-only key, although the language treats it as a bytes alias. Structs and arrays retain the compiler's flattened scalar field names and ordering in the normalized Program, but deployments and calls take them whole: an object for a struct, an array for a fixed array, nested to any depth.

The normalized Program remains an SDK representation: compiler `constructorInputs` become `params`, spend groups and their `leaves` become named `functions`, and covenant `arkade` becomes `arkadeScript`. `parseProgram` and `stringifyProgram` read and write that normalized representation, and `programFromArtifact` reads the compiler format. Their old names, `parseArtifact` and `stringifyArtifact`, remain as deprecated aliases. Existing deployment and call methods use the same syntax for imported and hand-written programs.

Set `singleOperatorKey` when calling `arkade.programFromArtifact()` or `compile()` from `@arkade-os/sdk/compiler`; the [option's documentation](./src/arkade/artifact.ts) says which value to pick. SDK contract rows already store their normalized Program and keys for recovery.

Omitting the option still uses `false` and is deprecated. A later breaking release will require an explicit boolean and reject omission at runtime for JavaScript callers. Add `singleOperatorKey` to existing options such as `{ contracts }` or `{ debug }`. For a bare debug file, replace `arkade.programFromArtifact(artifact, debug)` with `arkade.programFromArtifact(artifact, { singleOperatorKey: false, debug })` to preserve the original derivation.

Before upgrading a wallet with persisted v0 contracts, back up its contract rows and retain a compatible SDK. After the upgrade, `manager.getUnsupportedContracts()` lists the v0 rows the wallet still holds: they stay stored, but their VTXOs are not synced and they cannot be spent or exited. To recover a contract in v1, reconstruct its program with typed declarations while preserving the stored constructor values, signer keys, leaf order and emulator position. Compile with the stored keys and compare the resulting `pkScript` with the original; reconnecting to a server with new keys or defaults can change the address. Only after the scripts match, register the reconstructed contract: over a v0 row with the same script, `register()` (like `manager.createContract`) replaces the row's params in place, then syncs its VTXOs. The row keeps its history, and its label and metadata unless you pass new ones. It leaves any other existing row unchanged. If the scripts differ, continue managing the contract with the compatible SDK. Changing the version number alone is not a migration.

```typescript
import { arkade, Arkade, ArkAddress } from '@arkade-os/sdk'

const program = arkade.programFromArtifact(artifactJson, { singleOperatorKey: true })
const client = await Arkade.connect({
  service: { network: 'bitcoin' }, // operator, indexer and Electrum
  identity: wallet.identity,
  contractManager: await wallet.getContractManager(),
})
const contract = client.contract(program, { digest })
await contract.register({ label: 'Hashlock' })

const funded = await contract.on('vtxo_received', async () => {
  funded.off()
  const { txid } = await contract.functions.claim({ arkadeScript: [preimage] })
    .to(ArkAddress.decode(recipientAddress).pkScript, 10_000n)
    .send()
})
await wallet.send({ address: contract.address, amount: 10_000 })
```

`service` takes `{ network }` for Arkade's hosted operator on that network (see `OPERATOR_URL`) or `{ operatorUrl, emulatorUrl? }` for a custom one (see `OperatorConfig` for when `emulatorUrl` is needed); passing the `arkade`/`emulator`/`indexer` providers yourself still works. Without a wallet, pass `storage: { contractRepository }` instead of `contractManager`: the client then owns a session-scoped manager, which `client.dispose()` stops.

`contract.on('vtxo_received' | 'vtxo_spent' | 'connection_reset', cb)` reports activity from subscription on and returns a handle with `off()`. Coins that predate it are not replayed and a reconnect re-syncs silently, so read `contract.getVtxos()` (every stored VTXO, spent ones included) after subscribing and on each `connection_reset`.

The connected operator supplies the operator placeholders, which [`programFromArtifact`](./src/arkade/artifact.ts) reads as the reserved `operatorKey` and `OPERATOR_EXIT_DELAY` parameters and the emulator key. Args may also pass them as `server` and `SERVER_EXIT_DELAY`, their names in SDK 0.5.15 and earlier. Compiler 0.1.0 accepts constructor parameters named `operatorKey`, `server` or `SERVER_EXIT_DELAY`, but the SDK refuses them, so rename them in the source. Conflicting overrides fail, and time-based delays that are not multiples of 512 seconds fail rather than changing the advertised delay. Resolved bindings are persisted, so restoring the contract keeps its script through operator key or policy changes. When `Arkade.contract()` rewrites an emulator-backed program for an emulator key owned by the operator, it replaces the plain operator key and the emulator signature with the tweaked operator key. With `singleOperatorKey: true`, a leaf naming both the plain operator key and its tweak keeps both in place. A restored contract keeps its stored program. A declared constructor named `user` defaults to the connected identity; other constructor keys remain caller-provided. Pass a struct or array param whole by its source name, such as `{ owners: [{ key }, { key }] }`; the flattened names it binds, such as `owners.0.key`, are also accepted, and a missing, extra or duplicated field fails with its full name. Function parameters used as script operands cannot produce a fixed address and are rejected; raw CSV operands must be canonical BIP68 encodings.

A contract that instantiates another, as in `tx.outputs[0].script == new SingleSig(receiver)`, compiles to a `<CONTRACT:SingleSig(<receiver>)>` placeholder for the child's witness program. Pass the artifact of every contract it instantiates, directly or through another, as one flat list: `arkade.programFromArtifact(htlc, { singleOperatorKey: true, contracts: [singleSig] })`. Each must have the code hash the parent pins in its `contracts` field; the SDK recomputes that hash from the child's own fields in the order arkadec wrote them, so a missing, edited or re-serialized child is refused, and so is a parent artifact without `contracts` pins, which needs recompiling. Building the contract, with `client.contract()` or `new ArkadeContract(...)`, then compiles each child with the same keys as the contract and the connected exit delay, from only the values the parent passes, and binds its witness program to a `bytes32` param such as `contract_SingleSig_receiver`; a value passed for it by hand must match. Only that key is persisted, so restoring the contract needs no child artifacts. `compile()` from `@arkade-os/sdk/compiler` links the children the compiler returns, or else those passed in its `contracts` option.

Call arguments are grouped by the script whose witness they fill: `arkadeScript` holds the arguments of the Arkade Script, which go into the emulator packet, and `tapscript` holds the Tapscript's non-signature arguments, which go into its `ConditionWitness`, as in `contract.functions.claim({ arkadeScript: [preimage, flag], tapscript: [leafPreimage] })`. Each list follows declaration order with one argument per source parameter, so a struct or array parameter is passed whole, as in `contract.functions.spend({ arkadeScript: [request, oracles] })`. Omit the key of a segment without parameters, and call a function without parameters with no arguments. Same-named parameters in the two scopes stay independent. Hand-written programs declare parameters on the segment whose `witness` names them (`tapscript.inputs`, `arkadeScript.inputs`). Signatures in a function's Tapscript are PSBT signatures, not condition arguments: `send()` supports the connected identity and infrastructure signers. Additional identities need explicit PSBT signing via `build()`, and so do keys tweaked by an Arkade Script, except the operator key tweaked that way. Signature arguments for Arkade Script remain caller-provided; transaction-bound `checkSig` signatures in Arkade Script require a digest helper of their own, which is deferred. Functions with a CSV delay require aged onchain outputs and cannot use this offchain builder. Typed call validation and these spending limits apply to every normalized Program. The public `SignerRef` union is unchanged; version 1 programs store emulator signer placement in optional `emulatorIndex` metadata.

#### Compiling Arkade source

`@arkade-os/sdk/compiler` compiles Arkade source into the same Program, without a separate compile step. It needs the optional peer `@arkade-os/compiler`, which you install and pin yourself: `npm install --save-exact @arkade-os/compiler`. The root SDK never loads it. `files` maps `.ark` paths to their source. Imports resolve next to the importing file, and one not starting with `./` or `../` falls back to a key of `files`, so sources keyed as `@scope/pkg/lib/x.ark` import as `import "@scope/pkg/lib/x.ark";` from any file.

```typescript
import { compile, CompileError } from '@arkade-os/sdk/compiler'

try {
  const { program, diagnostics } = await compile({
    entry: 'contracts/vault.ark',
    files: { 'contracts/vault.ark': vaultSource, 'shared/limits.ark': limitsSource },
  }, { singleOperatorKey: true })
  for (const d of diagnostics) console.warn(`${d.file}:${d.start?.line} ${d.message}`)
  const contract = client.contract(program, { owner, minimum: 1_000n })
} catch (e) {
  if (e instanceof CompileError) for (const d of e.diagnostics) console.error(d.message)
  else throw e
}
```

Warnings come back in `diagnostics`, and source errors reject with `CompileError`. The result's `artifact` is the compiler's raw output, with the source bundle, compiler version and fingerprint, and `contracts` holds the artifact of each contract it instantiates, which `arkade.programFromArtifact(artifact, { singleOperatorKey, contracts })` needs. Use the same `singleOperatorKey` value you passed to `compile()`. CommonJS callers can `require('@arkade-os/sdk/compiler')`, which loads the ESM-only compiler through `import()` on the first call. In a browser, the bundler must emit the compiler's WASM asset; see the `@arkade-os/compiler` README.

By default the result also carries `debug`, the compiler's debug file, and each covenant in `program` carries its `sourceMap`: the `asm` range of each statement, its line and column in the entry file, and its `require()` message when it has one. Pass `debug: false` alongside `singleOperatorKey` to leave both out. Attach a file written by `arkadec --debug` through `arkade.programFromArtifact(artifact, { singleOperatorKey: true, debug })`, which refuses a file whose fingerprint does not match the artifact's. Source maps live in memory only: `stringifyProgram` does not write them, so a restored contract has none.

#### HD look-ahead window

HD wallets (`walletMode: 'hd'`, or an explicit HD `DescriptorProvider`) also watch a band of *unused* offchain receive scripts around their allocation watermark, so a payment to an address that some other party issued from the same seed — a merchant backend such as BTCPay Server, or the .NET SDK driving the same wallet — arrives without the user calling `restore()`. `lookAheadWindow` (default `20`) is the per-side width of that band: the wallet watches `[watermark - N, watermark + N]`. Speculative entries are subscription-only; they become contract rows, and enter balances, only once funded.

The issuer, not the wallet, picks the contract shape, so each index is watched at *every* variant the wallet could own there: `default` and `delegate`, crossed with the unilateral-exit timelock matrix and the operator's active plus retired signers. That is the candidate set `restore()` probes too, so watching and restoring cover identical scripts.

```typescript
const wallet = await Wallet.create({
  identity,
  walletMode: 'hd',
  lookAheadWindow: 50,  // issuer hands out long runs of unpaid invoices
})

// Same option on the service-worker wallet; it is forwarded to the worker's inner wallet.
const swWallet = await ServiceWorkerWallet.setup({
  serviceWorkerPath: '/service-worker.js',
  identity,
  walletMode: 'hd',
  lookAheadWindow: 50,
})
```

Raise it when the external issuer is expected to burn more than `N` consecutive addresses without any of them being paid — every index in such a run is a miss, and the funded one sits past the band. When that happens the funds are invisible until a `restore()` whose `gapLimit` is large enough to cross the run (`wallet.restore({ gapLimit: 200 })`); a default restore closes its gap window before reaching the funded index. Keep the value modest: the band adds up to `2N + 1` indices × the candidate matrix (typically 1-4 scripts each) to the wallet's subscription.

#### Restoring plugin state

`wallet.restore()` is the explicit imported-wallet recovery boundary. It first restores the
wallet's own addresses, contracts, history, and balances, then runs every restore hook registered
for that wallet instance. `Wallet` and `ServiceWorkerWallet` both follow this ordering, and
concurrent calls coalesce until the hooks finish.

```typescript
import { registerWalletRestoreHook } from '@arkade-os/sdk'

const unregister = registerWalletRestoreHook(wallet, {
  id: 'my-plugin',
  restore: async (restoredWallet) => {
    await rebuildPluginState(await restoredWallet.getTransactionHistory())
  },
})

await wallet.restore()
```

Registering the same `id` again replaces that hook without changing its position. A run uses a
stable snapshot, attempts every hook in registration order, and throws an `AggregateError` after
all failures have been collected. If core recovery fails, hooks do not run. The returned function
removes only that exact registration and is safe to call more than once.

Hooks do not run during `Wallet.create()`, `ServiceWorkerWallet.setup()`, or ordinary startup. A
plugin should register before an application calls `restore()` and keep its normal incremental
reconciliation for state that arrives later.

A create flow passes `birthday: new Date()` for a seed it generated just now, which cuts the watch
set several-fold on Arkade's operator by skipping receive scripts under keys Arkade retired before
then. The option never narrows `restore()`. See `birthday` on `ReadonlyWalletConfig` for what it
can hide.

For advanced use cases, you can access the ContractManager directly to register external contracts:

```typescript
// Get the contract manager (wallet's default address is already registered)
const manager = await wallet.getContractManager()

// Register an external contract (e.g., a swap's Arkade program)
const contract = await manager.createContract({
  type: 'arkade',
  params: ArkadeContractHandler.serializeParams(programParams),
  script: swapScript,
  address: swapAddress,
})

// Listen for all contracts events (wallet address + external contracts)
const unsubscribe = manager.onContractEvent((event) => {
  switch (event.type) {
    case 'vtxo_received':
      console.log(`Received ${event.vtxos.length} virtual outputs to ${event.contractScript}`)
      break
    case 'vtxo_spent':
      console.log(`Spent virtual outputs from ${event.contractScript}`)
      break
  }
})

// Check spendable paths (requires a specific virtual output)
const [withVtxos] = await manager.getContractsWithVtxos({ script: contract.script })
const vtxo = withVtxos.vtxos[0]
const paths = await manager.getSpendablePaths({
  contractScript: contract.script,
  vtxo,
  collaborative: true,
  walletDescriptor: myDescriptor,
})
if (paths.length > 0) {
  console.log('Contract is spendable via:', paths[0].leaf)
}

// Or list all possible paths for the current context (no spendability checks)
const allPaths = await manager.getAllSpendingPaths({
  contractScript: contract.script,
  collaborative: true,
  walletDescriptor: myDescriptor,
})

// Fetch contracts together with their current virtual outputs
const contractsWithVtxos = await manager.getContractsWithVtxos()

// Force an indexer refresh of the watched contracts when needed
await manager.refreshVtxos()

// Stop watching
unsubscribe()
```

Contract freshness behavior:
- **Automatic reconnection** with exponential backoff (1s → 5s max)
- **Immediate sync** on manager initialization, subscription reconnect, and contract events
- **Failsafe polling** every 20 seconds by default to catch missed events, configurable via `watcherConfig.failsafePollIntervalMs`
- **Manual refresh** through `manager.refreshVtxos()`; pass `{ includeInactive: true }` to sweep every repository contract

Which contracts get that coverage is `contract.watch`, and it is independent of
`contract.state` (which only governs receive-address selection — a retired
receive address stays watched, because it can still be paid):

```typescript
// Watch a one-shot destination only until it is funded; the manager
// demotes it to `retained` itself once a VTXO lands.
await manager.createContract({ ...params, watch: 'awaiting-funds' })

// A finished contract — a settled swap lockup, say. The row stays for
// history, annotation and restore; it just leaves the subscription and
// the poll. Unlike `deleteContract`, nothing is lost.
await manager.setContractWatchState(script, 'retained')
```

A row with no `watch` value is `watched`, so contracts written by earlier SDK
versions keep the coverage they have today.

### Repository Pattern

Most users don't need to touch repositories directly — `Wallet` reads through them and `ContractManager` owns VTXO/contract synchronization into them. They are documented here for advanced integrations (custom storage backends, offline-first apps, repository inspection).

```typescript
import { collectContracts, collectTransactionHistory, collectUtxos, collectVtxos } from '@arkade-os/sdk'

// Wallet repository — VTXOs, UTXOs, transaction history, settings
const addr = await wallet.getAddress()
const vtxos = await collectVtxos(wallet.walletRepository, addr)
const utxos = await collectUtxos(wallet.walletRepository, addr)
const history = await collectTransactionHistory(wallet.walletRepository, addr)

// Contract repository — script-keyed contracts (default address, Arkade programs, etc.)
const contracts = await collectContracts(wallet.contractRepository, { type: 'arkade' })
await wallet.contractRepository.saveContract(myContract)
await wallet.contractRepository.deleteContract(myContract.script)
```

_For complete API documentation, visit our [TypeDoc documentation](https://arkade-os.github.io/ts-sdk/)._

## Deprecated APIs

### Delegation

> **Deprecated**: the delegator is retired; use the [executor](README.md#executor).

Delegation allows users to outsource virtual output renewal to a third-party delegation service.

Instead of the delegating user renewing virtual outputs by themselves, their delegate will automatically settle them before they expire, sending the funds back to the user's wallet address (minus a service fee).

This is useful for wallets that cannot be online 24/7.

When a `delegateProvider` is configured, the wallet address includes an extra tapscript path that authorizes the delegate to cosign renewals alongside the operator.

To run a delegation service, you'll need to set up a [Fulmine server](https://github.com/ArkLabsHQ/fulmine) with the [Delegation API](https://github.com/ArkLabsHQ/fulmine?tab=readme-ov-file#-delegate-api) enabled.

#### Setting Up a Wallet with Delegation

```typescript
import { Wallet, MnemonicIdentity, RestDelegateProvider } from '@arkade-os/sdk'

const wallet = await Wallet.create({
  identity: MnemonicIdentity.fromMnemonic('abandon abandon...'),
  delegateProvider: new RestDelegateProvider('http://localhost:7001'),
})
```

> **Note:** Adding a `delegateProvider` changes your wallet address because the offchain tapscript includes an additional delegation path. Funds sent to an address without delegation cannot be delegated, and vice versa.

#### Delegating Virtual Outputs

Once the wallet is configured with a delegate, use `wallet.getDelegateManager()` to delegate your virtual outputs:

```typescript
// Get spendable virtual outputs (including recoverable)
const vtxos = await wallet.getVtxos({ withRecoverable: true })

// Delegate all virtual outputs — the delegate will renew them before expiry
const arkadeAddress = await wallet.getAddress()
const delegateManager = await wallet.getDelegateManager();
const delegationResult = await delegateManager.delegate(vtxos, arkadeAddress)

console.log('Delegated:', delegationResult.delegated.length)
console.log('Failed:', delegationResult.failed.length)
```

The `delegate` method groups virtual outputs by expiry date and submits them to the delegation service.

By default, delegation is scheduled three operator sessions before the earliest expiry in each group. This is best effort: a delegator outage near expiry can miss it, leaving the virtual output recoverable.

You can override this with an explicit date:

```typescript
// Delegate with a specific renewal time
const delegateAt = new Date(Date.now() + 12 * 60 * 60 * 1000) // 12 hours from now
await delegateManager.delegate(vtxos, arkadeAddress, delegateAt)
```

#### Service Worker Integration

When using a service worker wallet, pass the `delegateUrl` option. The service worker will automatically delegate virtual outputs after each update:

```typescript
import { ServiceWorkerWallet, MnemonicIdentity } from '@arkade-os/sdk'

const wallet = await ServiceWorkerWallet.setup({
  serviceWorkerPath: '/service-worker.js',
  identity: MnemonicIdentity.fromMnemonic('abandon abandon...'),
  delegateUrl: 'http://localhost:7001',
})
```

#### Querying Delegate Info

You can query the delegation service directly to inspect its public key, fee, and payment address:

```typescript
import { RestDelegateProvider } from '@arkade-os/sdk'

const provider = new RestDelegateProvider('https://delegate.example.com')
const info = await provider.getDelegateInfo()

console.log('Delegate public key:', info.pubkey)
console.log('Service fee (sats):', info.fee)
console.log('Fee address:', info.delegateAddress)
```
