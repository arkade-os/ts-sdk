# Changelog

All notable changes to the packages released from this repository
(`@arkade-os/sdk`, `@arkade-os/swap`, `@arkade-os/solver-discovery`, `@arkade-os/vm`) are
documented here. Entries land under `## [Unreleased]` in the same commit as
the change, grouped in this order (omit empty sections): `### Breaking Changes`,
`### Features`, `### Bug Fixes`, `### Performance`, `### Internal`. An entry
for a package other than the SDK names that package. An SDK release is titled
`## [X.Y.Z]`; a release of another package on its own names the package, e.g.
`## [@arkade-os/solver-discovery X.Y.Z]`. See
[`AGENTS.md`](AGENTS.md#changelog) for the mechanism.

This file covers the SDK's **0.4.x** line. Pre-0.4 release history (0.3.x and
earlier) lives in `git log` — those entries were not written in this
style and have not been backfilled.

## [Unreleased]

### Breaking Changes

- **`@arkade-os/snap`: the snap reads the operator itself, and its sign prompt lists every
  output.** `arkade_getAddress` used the `signerPubkey` and `unilateralExitDelay` that the
  calling page passed, so a hostile page could get an address bound to a server key of its
  choosing. The snap ignores both now. It takes `{ network, operatorUrl? }` and reads the key
  and delay from the operator's `/v1/info`, refusing an operator that reports another network.
  `bitcoin` uses `https://arkade.computer` and `mutinynet` `https://mutinynet.arkade.sh` by
  default; any other operator must use https (or loopback http), and the user approves it once
  per site and operator key. `arkade_signPsbt` needs the same `network`/`operatorUrl`, and its
  prompt now shows each output's amount and destination, marks change, checkpoints, the fee
  anchor and OP_RETURN data, and totals what leaves the wallet. Only a checkpoint built from an
  input at the snap's own address counts as staying in the wallet; one built from any other
  input counts as leaving. The snap uses its cached operator info only when the operator
  cannot be reached. Release as `snap minor` (0.2.0).

- **Legacy swap contracts are removed. `@arkade-os/sdk` 0.5.21 and `@arkade-os/swap` 0.1.23 are the last releases that drive them.** New swaps already lock up in `unified-htlc-v1` (Lightning and Bitcoin) or `asset-swap-directed-nonce-v2` (directed asset swaps). A wallet that holds an older swap still opens, and nothing rewrites its records or contract rows. A live one lists as `needs_recovery` with `blockedReason` `LEGACY_SWAP_CONTRACT`, `recover()` refuses it with `"legacy-contract"`, and `cancel()` throws `NotCancellable` on a legacy offer; a finished one stays in history. Settle or refund such swaps before upgrading, or run the script on the never-merged recovery branch ([#1358](https://github.com/arkade-os/ts-sdk/pull/1358)). `LEGACY_SWAP_CONTRACT` is on the root and `/advanced`, and `isCurrentContractVersion` on `/advanced`.

- **`@arkade-os/sdk` drops VHTLC v1 and v2.** `VHTLC`, `VHTLCContractHandler`, `VHTLCV2ContractHandler`, `VHTLCContractParams` and `VHTLCV2ContractParams` are removed with the `vhtlc` and `vhtlc-v2` handlers. A stored row whose type has no registered handler now loads as unsupported: `getUnsupportedContracts()` lists it, sync skips it without degrading `getSyncState()`, its coins are never spent or exited, and a handler registered later picks it up. A legacy VHTLC coin can no longer be exited unilaterally through this SDK.

- **`@arkade-os/swap` drops the v1 request paths, covclaimd claim packets, the legacy Bitcoin HTLC and the retired directed asset swap versions.** See `packages/swap/MIGRATION.md` for every removed export. `corridors.lightning.covclaimd`, deprecated and already ignored, is removed. `lightningSendRequest`, `lightningReceiveRequest` and `onchainSendRequest` no longer take `emulatorPubkey`, which a solver refuses on a `unified-htlc-v1` request. An RFQ asset swap advertises and accepts only `asset-swap-directed-nonce-v2`, names no emulator key, and refuses a configured co-signer other than the operator before anything is disclosed.

- **The default onchain provider is Electrum over WebSocket, not Esplora.** `Wallet.create`, `ReadonlyWallet.create`, `OnchainWallet.create`, `resolveOperator` and `Arkade.connect` read the chain from `ELECTRUM_WS_URL[network]` when no `onchainProvider` is passed, as do a service worker's `MessageBus` without an `onchainProvider` factory and `@arkade-os/swap`'s onchain corridor without a `chain`: one connection per network, returned by the new `defaultOnchainProvider(network)`, opened on first use and never closed: its `close()` does nothing, since every wallet in the realm shares it. It dials again, with a backoff of 1 to 32 seconds, after any failed dial or outage, and sends its subscriptions to the new socket, as `ws-electrumx-client` on its own stops for good at the first dial that fails. A dial whose handshake has not completed after `READ_TIMEOUT_MS` is abandoned for a new one. A subscription the new socket refuses is sent again on its own, with the same backoff, and the socket and its other subscriptions stay up. A Node script that relies on the default no longer exits on its own: call `process.exit()` when done, or pass `new EsploraProvider(ESPLORA_URL[network])` (for the corridor, `chain: { esploraUrl }`) to keep the old behavior. A default read the server never answers, including one waiting on a server it cannot reach, rejects after `READ_TIMEOUT_MS` (30 seconds), as an Esplora read does. `getChainTip()` on any `ElectrumOnchainProvider` now also rejects when no block header arrives in that time, where it waited indefinitely. `testnet`, whose listed Electrum server takes no WebSocket connections, keeps Esplora, at `ESPLORA_URL.testnet`. A network with no default Electrum URL, which read mainnet Esplora before, now throws `No default onchain provider for network '<name>': pass one explicitly`.

- **`Arkade.operatorCosigns(key)` is renamed `isOperatorKey(key)`.** It says whether a key is one of the operator's signer keys, current or deprecated, which decides whether the operator runs a contract's Arkade Script itself. The operator cosigns every spend, so the old name read as always true. Code written against 0.5.18 to 0.5.20 must call the new name: no alias keeps the old one.

- **`ArkadeCashUnclaimedReason` drops `"subdust"`.** `claimCash` now imports a subdust voucher for recovery (see Features), so it never reports one as unclaimed. A `switch` or comparison on `"subdust"` no longer compiles; remove that case.

- **`getOwnAddress()` and the `arkAddress` getter are removed: `getAddress()` is the only receive address.** Once an app registers renewal, `getAddress()` answers the Executor's renewal contract for the receive key, and the wallet's own address otherwise. Bind `getAddress()` wherever a service holds the wallet's address, such as an LNURL handle, and bind it again when it changes: no event reports one, so read it again, as `@arkade-os/lnurl-client`'s `owned({ refresh: true })` does. A payment to the renewal contract is renewed while the wallet is offline; one to the own address is not until the wallet has renewed it once. `IReadonlyWallet` drops the optional `getOwnAddress`; `ReadonlyWallet`, `Wallet`, `ServiceWorkerReadonlyWallet`, `ServiceWorkerWallet` and `ExpoWallet` drop the method, and the worker drops `GET_OWN_ADDRESS`. A page from 0.5.15 to 0.5.20 that calls `getOwnAddress()` against an updated worker gets `getAddress()`, as it does against a worker older than 0.5.15: until the page reloads, the worker logs each `GET_OWN_ADDRESS` as an unknown message, and the page asks again with `GET_ADDRESS`. `DelegatedWallet` no longer includes `getOwnAddress`: the Executor manager reads its address prefix and operator key from `getAddress()`, once per call. `offchainTapscript` and `defaultContractScript` still describe the wallet's own script.

- **`RfqSwapManagerCallbacks.ensureOfflineClaim` takes a withdrawal too.** Its parameter is `LightningReceiveSwap | OnchainSendSwap`, so a callback typed for `LightningReceiveSwap` alone no longer compiles: widen it, and check `swap.kind`.

- **`@arkade-os/swap`: `fillOffer` and `buildOfferFillPlan` take no operator URL.** Both now use the wallet's own connection to the operator, as `cancelOffer` does, so drop the second argument: call `fillOffer(wallet, offer, opts)` and `buildOfferFillPlan(wallet, offer, opts)`. The `emulator` option of `fillOffer` takes an `EmulatorProvider`, such as `new RestEmulatorProvider(url)`, instead of a URL. A `Wallet` that still has to finalize an interrupted send now refuses a fill, as it refuses its own sends.

- **Swap market provenance includes open transport discovery.** Handle `"transport"` in exhaustive switches on `CardMarketRef.sourceType` and `"nostr"` in switches on `SnapshotRef.source`. Registry and pinned market values still work.

- **The Executor's default templates call the owner + operator function `collabSpend`, so `DEFAULT_TEMPLATE_IDS` changes.** [executor#36](https://github.com/arkade-os/executor/pull/36) renames `forfeit` in `DelegatedVtxo` and `DelegatedBoarding`, a name a batch's forfeit transaction also has, and the SDK bundles its documents: the renewal template is now `c5ddd38b…` and the boarding template `da76a915…`. Scripts and addresses do not change, so stored watches and their coins are unaffected, and a lapsed watch registered again gets a delegation under the new template. `registerBoarding` and `registerRenewal` throw against an Executor that does not list the new templates, so upgrade the Executor to 0.0.9 or later, which includes executor#36, before this one. An Executor upgraded in place keeps the earlier templates beside the new ones, so SDK 0.5.19 to 0.5.22 still register there; a fresh one lists only the new ones. The bundled artifacts are now `arkadec` 0.2.0 builds: `DELEGATED_BOARDING_ARTIFACT.codeHash` changes, and `DELEGATED_BOARDING_PROGRAM`, exported since 0.5.22, names its functions `board`, `collabSpend` and `exit`: read `functions.collabSpend` where code read `functions.forfeit`.

- **A new Executor watch names the operator's key alone.** `registerBoarding` and `registerRenewal` now register the Executor's default templates compiled from `.ark` sources, which executor 0.0.7 ships: the function with Arkade Script is signed by the operator's key tweaked by that script, with no emulator key beside it, so arkd's signer runs the covenant. They throw against an Executor that does not list those templates. An HD wallet's rotation registers the same way: where it throws, the new key shows the wallet's own address, with a warning, and is not delegated. The delegated boarding and receive addresses change once, at the first registration after the upgrade. `DEFAULT_TEMPLATE_IDS` holds the new ids. A watch registered before keeps its contract, under the standalone emulator's templates: its row keeps its `emulatorPubKey`, its coins and deposits are still found, spent, renewed and boarded, and a lapsed one is registered again under its own key for as long as the Executor runs that emulator. Nothing moves its coins: they stay at the earlier contract until they are spent, or until the watch ends and the wallet renews them to its current address. A wallet restored from its seed registers the new contracts, so `restore()` also probes, at every key, the contract of the same params under each emulator key the network pins or has retired. It learns the params from the watches the wallet holds: an app that restores before it registers finds none of those coins, and calls `restore()` again once it has registered. For a contract registered under an app's own emulator key, call `watchExecutorContracts` with that key before `restore()`. Only a contract with history is found: an earlier address shown but not yet paid when the wallet is restored is not watched until a later `restore()`. `RegistrationOptions.emulatorPubkey` no longer stands for the network's pinned key when it is left out: passing a key registers the emulator's contract under it, and an HD wallet's new keys drop a stored key that the network pins or has retired. `emulatorPubkey` is optional in `ExecutorContractKeys` and `ExecutorInfo`, as `emulatorPubKey` is in `ExecutorContractParams`, and `getInfo` accepts an Executor that runs no emulator. SDK 0.5.18 and earlier throw on a row without `emulatorPubKey`, so a page and its service worker must update together, and an app that stored a new watch cannot roll back to them.

- **`createSwapClient` no longer sends covclaimd claim packets for Lightning receives.** `corridors.lightning.covclaimd` is removed. A receive is claimed only while the client runs: if the client stays offline past `refund_locktime`, the receive lapses and the payer is refunded.

- **`createSwapClient` needs a solver serving `unified-htlc-v1` for Lightning sends and receives and for Arkade-to-Bitcoin withdrawals.** A solver that doesn't offer the version refuses the quote (`contract_version_unsupported`), and the client rejects the unversioned quote of a solver that predates contract versions, both before anything is funded. [intent-solver#441](https://github.com/arkade-os/intent-solver/pull/441) serves it for Lightning. No released solver serves unified Bitcoin quotes yet, so withdrawals through the client are refused until one ships. Deploy order: an arkd whose signer runs Arkade Script, with seconds-based exit delays, then a solver serving `unified-htlc-v1`, then this release.

- **Bitcoin withdrawal destinations must be Taproot (P2TR).** The unified HTLC's covenant pins a v1 program, so bc1q (P2WPKH) and every other non-P2TR address is refused before quoting (`payout_not_taproot`).

- **Manual Bitcoin claim fees require a quote budget.** When `claimFeeRateSatVb` is `null`, set `policy.rfq.onchainHtlcMaxNetworkFeeSat` before requesting a new Arkade-to-Bitcoin quote. The unified HTLC commits to this budget in its claim payout.

- **Custom RFQ onchain claim callbacks receive only the covenant HTLC.** `OnchainSendSwap.htlc` is a `CovenantOnchainHtlc`, so code that reads the legacy `leaves` or `controlBlocks` no longer compiles.

- **New contracts use the operator's signer key for Arkade Script.** `Arkade.connect` uses the operator's current `signerPubkey` unless an `emulatorPubkey` override is supplied, even without an emulator provider. `Arkade.emulatorKey` is always set. Spends route per function to the operator when it holds the emulator key, or to the standalone emulator otherwise; mixed transactions and renewals are refused. Stored contracts retain their original key. Against an operator without Arkade Script support, pass an explicit emulator key. The standalone emulator URLs and pinned keys remain available.

- **`@arkade-os/swap` names the emulator key on every RFQ request that builds a contract with Arkade Script.** The request carries `profile.emulator_pubkey`, and the solver's address is verified against it. Deploy a solver that accepts `profile.emulator_pubkey` and confirm it serves asset quotes for the requested signer before publishing swap. `requestArkadeSwap` reads operator info live so the quote and its locally derived offer use the current signer. `fillOffer` no longer requires an emulator. An asset swap request names no emulator key: see the removal of the earlier directed versions above.

- **`programFromArtifact` refuses a constructor parameter named `operatorKey`.** The SDK now declares the operator key under that name (see Features), so a parameter of that name would collide with it. Compiler 0.1.0 accepts the name, and [compiler#327](https://github.com/arkade-os/compiler/issues/327) proposes reserving it. Rename the parameter in the source and recompile. Saved contracts are not affected, because a stored row holds its program and never reads the artifact again.
- **`ProgramKeys`, `ArkadeContractParams` and the `Arkade` client name the operator key `operatorKey`, not `serverKey`.** The client's `serverExitDelay` becomes `operatorExitDelay` too. Code that reads the key from the `keys` of an `ArkadeContract` or `ArkadeProgramScript`, or from what `deserializeArkadeContractParams` returns, must read `operatorKey`. Elsewhere the old names still work: the `ArkadeContract` and `ArkadeProgramScript` constructors and `serializeArkadeContractParams` accept keys under `serverKey`, and `Arkade.serverKey` and `Arkade.serverExitDelay` stay as deprecated aliases. Stored rows don't change: they keep the key under `serverKey`, so SDK 0.5.15 and earlier still load rows this release writes. `renewProgramContractOutputs` now refuses a function that needs another key with `needs a signature besides the operator's`, where it said `besides the server's`.
- **`@arkade-os/swap`: `OfferBinding` names the operator key `operatorPublicKey`, not `serverPublicKey`.** The name now matches `userPublicKey` and `emulatorPublicKey` beside it. Code that reads the key from an `OfferBinding`, such as one `bindingFromOffer` or `offerBindingOf` returns, must read `operatorPublicKey`. A binding you pass in can still name it `serverPublicKey`, the deprecated name: every function that takes an `OfferBinding` accepts either, and the exported `LegacyOfferBinding` types that shape. An `OfferRecoverySource` may return either shape too, so code that calls `discover` itself and reads `found[].binding.operatorPublicKey` must handle a binding that names it `serverPublicKey`. A `RecordedOfferBinding` keeps `serverPublicKey`, so stored records load in this release and in earlier ones.

- **`IndexerUtxosUnsupportedError` is removed.** `getUtxos` threw it on a 404 and then on every later call without asking the server. A failed response, a 404 included, now throws `Failed to fetch utxos: …`, and the next call asks again. Code that caught `IndexerUtxosUnsupportedError` must handle that error instead. The onchain watcher still falls back to the explorer when the lookup fails, and now logs a warning when it does.

- **The REST provider's `cosignOnchainTx` always posts the transaction.** It threw `OnchainCosignUnsupportedError` without posting when the operator's reported version predated the endpoint, and after an unstructured 404 or 501 until the server info digest changed. An unstructured 404 or 501 is now `OnchainCosignAmbiguousError`, like any other unstructured failure, so `isCosignFallback` no longer lets the automatic paths pay another way after one. `OnchainCosignUnsupportedError` still marks a provider without `cosignOnchainTx` and a service worker older than the page.

- **`getVirtualTxs` and the Executor registrations no longer adapt to the operator's release.** `getVirtualTxs` no longer falls back to `GET /v1/indexer/virtualTx/{txids}`: a 404 from `/v1/indexer/virtualTxs` now throws `Failed to fetch virtual txs: …`. `registerBoarding` and `registerRenewal` no longer read the operator's version, which they refused when it predated the signer that runs the default templates.

- **`IExecutorManager` gains three required methods: `supportsCollabExit()`, `registerCollabExit()` and `collabExitStatus()`.** The `collab-exit` rail calls them (see Features). Code that implements the interface must add them; code that calls `wallet.getExecutorManager()` is not affected.

### Features

- **`@arkade-os/spellbook` ships `Renewable`**, the abstract contract a contract extends with `is Renewable(renewal_window)` to get the delegated `renew` path and its operator-only leaf, compiling to the same `codeHash` as the path written by hand. `renew` is final, so an extender cannot drop its covenant; it adds its own checks, such as carrying packet state, by overriding `checkRenewal()`.

- **`@arkade-os/sdk` accepts `@arkade-os/compiler` 0.3.x as its optional peer.** Contracts recompiled with it get new addresses, while the artifacts the SDK ships stay as compiled.

- **`indexerPages` is exported: one paging loop for the indexer reads `getAllNormalizedVtxos` does not cover.** `getAllNormalizedVtxos` pages a read by scripts. `getVtxos` pages itself when no page is named. Other reads, such as virtual txs and chains, are paged when the caller names a page, and had no exported pager, so a caller that wanted bounded pages wrote its own loop over `page`. The loop the SDK already runs under its own reads is now on the root. It follows the page the server reports, ends on a cursor that does not move, and throws past 1000 pages instead of returning a truncated read.

- **`RouteQuote.minAmount`: the least the recipient can get.** The `collab-exit` rail sets it, since the Executor takes its actual fee out of the payout, up to a cap the rail computes. An app that warned about it had to copy that formula. The most a payout can fall short is `quote.amount - (quote.minAmount ?? quote.amount)`. The other rails leave it unset.

- **`birthday` option: a new wallet no longer watches the operator signers and Arkade delegators retired before it existed.** Every wallet watched every deprecated signer and, with an executor, Arkade's retired delegators. On Arkade's mainnet operator that is 6 scripts per HD index where 1 is needed: about 120 speculative look-ahead scripts instead of 20, and 6 receive baseline rows instead of 1. The aezeed birthday's pruning could not help: only aezeed identities carry one, it compares against the cutoff and not the deprecation date, and a signer with `cutoffDate = 0` is never pruned. `Wallet.create` and `ReadonlyWallet.create` (and the service worker and Expo wallets through them) take `birthday: new Date()` from a create flow, never from an import or an unlock unless the date is known. It is stored in `settings.birthdays` under the identity's public key, so wallets sharing a database each keep their own, and the earliest one passed wins, so a later create cannot move it forward. A key is skipped when its retirement date is before the birthday, in the look-ahead band and the receive baseline rows. Boarding addresses are not pruned: `restore()` looks for a boarding deposit under the current signer only, so every deprecated signer stays watched at index 0, 2 more addresses on mainnet. The dates are pinned for Arkade's operator: its deprecated signers and its retired delegator stopped minting at 2026-12-21 10:00 CET, with no margin, and the operator's advertised `cutoffDate` still applies with its 30-day margin. The aezeed birthday shares the mechanism, the earlier of the two applying, so an aezeed wallet now prunes the retired delegators too. A key with no known date is always watched, such as a signer the operator deprecates later or any signer of another operator. `restore()` ignores the stored birthday and probes every signer and delegator, for coins at an address that a party sharing the seed minted under a retired key; only an aezeed birthday prunes it, which `restore({ ignoreBirthday: true })` lifts. A date later than the real one hides coins under keys retired in between: `Wallet.restore()` finds those already paid, and creating the wallet again with an earlier date (`new Date(0)` prunes nothing) watches them for good. An invalid `Date` throws. The configured delegator is never pruned, even when it is the retired one.

- **`@arkade-os/vm` runs the Arkade script VM in Node 22.3 or later and in browsers.** It is the emulator's VM (the Go module `github.com/arkade-os/emulator/pkg/arkade`, pinned in `packages/vm/go/go.mod`) compiled to WebAssembly behind a TypeScript wrapper with no runtime dependencies, to evaluate `template/v1` binding expressions and for contract tests to run a contract's script with a witness against a spend. `execute(request)` takes the script, the initial stack, the transaction, the input index, one prevout per input (`amount`, `script`, `vtxoScript`, `arkTx`), an `expiry`, an `intentMessage`, an `assetPacket`, a `leaf` and `trace`, and resolves to the final `stack`, the VM's `error`, `valid` (no error and exactly one true item left) and, with `trace`, the `steps`. A failing script, or a witness item over 520 bytes, is a result with `error` set; a malformed request rejects with `VmError`. With `leaf`, the tapscript the input spends through, the run is the operator's own (`ArkadeScript.Execute`): signatures verify against that leaf's arkade sighash, the VM's default per-input compute limits apply, the asset packet is read from the transaction (so `assetPacket` is refused) and a false final stack sets `error`. Without it the script runs with no tapscript context, which a template expression needs, so the signature opcodes fail. Both read the emulator packet from the transaction. `version()` names the VM module's version. One instance is loaded lazily from `vm.wasm` beside `index.js` and shared, and a fresh one is loaded if the Go program exits. A bundler that resolves `new URL("./vm.wasm", import.meta.url)`, such as Vite, emits `vm.wasm` and bundles `wasm_exec.js`. `vm.wasm` is 10.6 MB raw, 3.1 MB gzipped. Building the package needs Go.

- **`@arkade-os/swap`: an onchain send the solver cannot take falls back to the Executor's non-interactive collaborative exit.** `createSwapPaymentRouter` registers the new core `collab-exit` rail and ranks it after `onchain-swap` and ahead of `onchain`: `SWAP_ROUTER_PRIORITY` is `["ark", "lightning", "onchain-swap", "collab-exit", "onchain"]`. The rail registers the Executor's `collab_exit` template for the destination, then pays the amount plus the estimated intent fee offchain to the delegated contract, and the Executor exits it in its next batch, so the wallet need not stay online for the batch as `onchain` requires. The fee is priced on the contract's own coin, which expires with the earliest input funding it (the named `selectedVtxos`, else the wallet's earliest-expiring spendable coin), so a fee program that reads `expiry` prices it. The contract lets the Executor charge up to twice the quoted fee, or the quote plus 500 sats when that is more, but never so much that the payout falls under the operator's minimum: a fee schedule change before the batch comes out of the payout rather than stranding the coin. The rail also drops itself for an amount under `max(546, utxoMinAmount)`, over `utxoMaxAmount`, or whose funding (amount plus fee) exceeds `vtxoMaxAmount`, since the operator would refuse that exit; `quote()` throws on the same conditions. The rail reads the operator's limits and fee schedule from one `getOperatorInfo` call, so `collabExitRail` takes only an `executor` source. The `RouteQuote` documentation names `collab-exit` as the one rail where `amount` holds only at the quoted fee. Sends to one destination at one fee share a contract, whose coins the Executor exits one at a time. The handle reports `sent` with the funding txid and the contract's address (`RouteResult.contractAddress`, new and optional) once the offchain payment is in, then waits for the outcome: it ends at `settled` when the Executor has exited the coin, so the recipient was paid, and at `failed` with a `CollabExitReturnedError` (carrying the return txid) when the wallet took the coin back, so the money is in the wallet, unless a manual `settle({ inputs, outputs })` sent it elsewhere. That makes `settled()` wait for the batch, or over an hour when the exit fails: an app that awaits it without `timeoutMs` to unblock its UI must use the `sent` update instead. The handle subscribes to the contract's events, reads again on `connection_reset`, and reads once a minute for three hours whatever the events say, then drops the subscription (so a payment still in doubt stays pending and `collabExitStatus` follows it), since a wallet without an event stream has none and a batch spend's event can come before its txid is recorded; a wallet disposed first, even while the payment is still funding, stops the reads before one can start a new contract manager, and leaves the payment pending (contract managers report it as the new optional `IContractManager.isDisposed`). The interactive offboard still takes what the Executor cannot: a wallet without one, an Executor that does not list the template, a non-segwit address or an amount under 546 sats. It also takes an exit that the coins `send` can spend offchain (the named `selectedVtxos`, else the spendable balance) do not cover, fee included, such as one only swept coins can fund. In core, `IExecutorManager` gains `supportsCollabExit()`, which asks for at most 5 seconds and keeps a yes for 5 minutes, or until a `registerCollabExit` fails (so a send that fails against a dead Executor routes the next payment to `onchain`), and `collabExitStatus(address, fundingTxid)`, which tells an app after a restart, from that txid and address, what became of a payment whose handle it lost (`pending`, `exited` or `returned`, with the batch or return txid), read from the coin and then the contract row, so a record written before the coin's spend is never missed: `returned` for a coin spent offchain or by a batch the contract row records as the wallet's recovery, `exited` for a batch spend with no such record, and `pending` when the record is incomplete or another coin's, since a wrong `returned` invites paying twice, and `registerCollabExit(destination, { maxFee })`, which persists the contract as an `arkade` row that coin selection does not spend, so a coin the Executor never exits stays visible. The wallet sends such a coin back to its own address: at startup and on every poll, a coin a collab-exit contract still holds an hour after it was funded is spent to `getAddress()` through the contract's owner + operator leaf. `Wallet.settle` records any batch spend of a collab-exit coin on the contract row as `collabExitRecovery: { [outpoint]: commitmentTxid }`. Before registering, and once the intent is stored, each settle lists its own entry (`{ [attemptId]: proofTxId }`) in place of the txid, and takes off only that one when it fails before a batch can have spent the coin, a batch that took the intent and failed included, so settles of one coin do not erase each other's record (a settle failing after a dispose takes its entry off without starting a new contract manager); the writers share a lock, so a batch spend of the coin tells the wallet's own, a manual `settle({ inputs })`, from the Executor's exit. The operator signs one spend of a coin, so it exits or comes back, never both. `ExecutorProvider.listTemplates` takes an optional `{ signal }`. `collabExitRail`, `COLLAB_EXIT_RAIL`, `CollabExitReturnedError`, `COLLAB_EXIT_TEMPLATE_ID`, `CollabExitRegistration`, `CollabExitStatus` and `CollabExitOutcome` are exported.

- **`createDefaultPaymentRouter` sends an onchain payment through the Executor's non-interactive collaborative exit.** It registers the `collab-exit` rail ahead of `onchain`: the default priority is `["ark", "ark-asset", "collab-exit", "onchain"]`. Only a wallet with an Executor that lists the `collab_exit` template is routed differently, and only for a segwit address, an amount of 546 sats or more (or the operator's higher onchain minimum, and no more than its maximum) and coins that `send` can spend offchain for the amount plus the fee: the interactive offboard still takes the rest, so a wallet without an Executor sees no change. Where the rail takes the payment, its handle reports `sent` once the contract is funded and `settled` only when the Executor has exited the coin (or `failed` when the wallet took it back), so `settled()` waits for the batch, or over an hour: use the `sent` update, or `timeoutMs`, to unblock a UI. The address receives less than the amount when the Executor's fee rose since the quote, by up to the quoted fee or 500 sats if that is more. An app that needs the exact amount calls `remove(COLLAB_EXIT_RAIL)` on the router. Onchain coins still pay first: `onchain` sends from the wallet's cosignable onchain coins at once, with no batch, when they cover the payment, so the rail drops itself in that case, unless `selectedVtxos` names the coins to spend, and `Wallet`, `ServiceWorkerWallet` and `ExpoWallet` gain an `@internal` `canSendOnchain(params)` that runs the preflight of `sendOnchain` and answers whether it builds, signing and submitting nothing (it answers false with no stored onchain coin, before any sync). `ServiceWorkerWallet` asks the worker with a new `CAN_SEND_ONCHAIN` message, never `SEND_ONCHAIN` with a flag. A wallet without the method, or one whose answer fails, keeps `collab-exit` too. `createSwapPaymentRouter` behaves the same after `onchain-swap`. The operator can still refuse to cosign after the check, and `onchain` then joins a batch, as before. With an Executor, an onchain send can have two rails, so `tieBreak: "require-choice"` throws `AmbiguousRouteError` naming `collab-exit` and `onchain`, as the swap router has always done with `onchain-swap` and `onchain`: the two differ in what `settled` waits for, whether the app must stay open and the fee guarantee. Choose through `options()`, or call `remove(COLLAB_EXIT_RAIL)`; the default `"first"` is not affected.

- **Executor identity checks support cancellation.** Pass an optional `AbortSignal` to `RestExecutorProvider.getInfo` or `IExecutorManager.getInfo` to stop waiting for a queued request, an in-flight response or a stalled response body.

- **`OperatorConfig` takes `{ network }` for mutinynet and signet, not only mainnet.** `{ network: "mutinynet" }` and `{ network: "signet" }` connect to Arkade's hosted operator on that network, listed in the new `OPERATOR_URL`; mutinynet also gets its emulator, and signet has none. A network with no hosted operator, such as `regtest`, does not compile and throws before any request. `arkade.resolveOperatorUrl` is now exported, so an app that stores an operator URL can derive it from a network.

- **Repository helpers are exported for custom backends.** A custom `WalletRepository` or `ContractRepository` can now share the SDK's ordering, filter and default rules instead of copying them, including the synchronous-updater rule of the optional `atomicWalletState`. The root exports `compareOutpoints`, `compareHistoryCursors`, `assertHistoryPageFilter`, `utxoEntries`, `applyWalletStateUpdate`, `contractFilterMatchesNothing`, `watchStateOf`, `scopeOf` and the types `WalletState` and `ContractWatchState`. A backend that keeps rows in memory answers each paged read with one call to `pageOutpoints`, `pageTransactionHistory` or `pageContracts`; the in-memory repositories now call the same functions. `assertHistoryPageFilter` accepts any object with a `since`.

- **`createArkadeBatchHandler` boards with no signer when the operator runs the Arkade Script.** With no emulator, a boarding input with an Arkade script whose leaf the signer's key is not in (every one, with no signer) goes to arkd unsigned, and arkd's signer signs it, as on the DelegatedBoarding `board()` path. A service can board a deposit it holds no key for, and in the same batch the coins it does hold a key for. The handler does not read the leaf's keys: arkd signs only a leaf whose keys are the operator's, so a leaf that also names a key nobody signs for reaches arkd unsigned, the round times out, and arkd can convict the deposit's script and ban it. Such an input must spend the leaf its proof spends, control block included, or the handler throws before confirming the registration: arkd refuses any other leaf. With an emulator, boarding inputs still need a signer. Pass `DELEGATED_BOARDING_PROGRAM` to `ArkadeProgramScript` to build an operator-signed deposit. `DELEGATED_BOARDING_ARTIFACT` exposes a read-only copy of the raw artifact and its `codeHash` for callers that pin the contract.

- **Opt-in aezeed recovery phrases.** `AezeedIdentity.generate()` mints, and
  `AezeedIdentity.fromMnemonic()` opens, lnd-format 24-word aezeed phrases. Unlike BIP39,
  the words carry the day the wallet was created and a version. The identity exposes them
  as `birthday` and `aezeedVersion`, and keeps them through `toReadonly()` and
  service-worker serialization. `ReadonlyDescriptorIdentity.fromDescriptor()` refuses a
  `birthday` without an `aezeedVersion`. A wrong passphrase is rejected instead of opening
  an empty wallet. A phrase whose internal version is newer than the SDK is refused, so a later
  release can retire address variants by bumping the version. As in lnd, the 16-byte
  entropy is the BIP32 root, followed by the usual BIP86 template.
  `isAezeedMnemonic()` tells the two formats apart without the passphrase, since both use
  the BIP39 English wordlist. It checks the cipher version byte as well as the 32-bit
  checksum, so a BIP39 phrase is misread as aezeed about once in 2^40. Opening a phrase
  under an unknown cipher version names the version. `MnemonicIdentity` remains the default.
  The AEZ cipher is a self-contained port with no `Buffer` dependency, checked against the
  AEZ reference vectors and lnd's own output.
  A service worker from an older SDK cannot hydrate the new `aezeed` envelope and throws,
  so ship page and worker together.
- **Restore skips deprecated signers retired before an aezeed wallet existed.** For an
  `AezeedIdentity` or its watch-only copy, three places no longer probe a deprecated
  signer retired before the wallet's birthday: restore, the boot-time receive baseline and
  the look-ahead band. A signer counts as retired when its advertised cutoff passed more
  than 30 days before the birthday, or when the date the SDK pins for it (see `birthday`
  above) is earlier, with no margin and whatever its cutoff. Arkade's retired delegators are
  skipped in the same places, and boarding rows still cover every signer. On Arkade's
  operator today, a wallet born after the pinned date probes and watches receive scripts
  under the current signer alone. A signer with neither a cutoff nor a pinned date is always
  probed, and so is every signer while the birthday lies in the future (a phrase minted
  under a fast clock). Once that date passes, a phrase minted on a fast clock can skip a
  signer the wallet used: more than 30 days fast for a cutoff, or enough to date it past a
  pinned date. arkd enforces cutoffs only on spends, so an issuer sharing the xpub with
  stale operator info could still mint under a retired signer.
  `restore({ ignoreBirthday: true })` probes every signer and retired delegator in that one
  scan, also through service-worker wallets, and runs after a restore already in flight
  instead of joining it. The boot baseline and look-ahead stay pruned.
- **ArkadeCash below dust can be minted and claimed.** `createCash` accepted only amounts at or above dust, because a smaller voucher sits at an OP_RETURN output that no sweep can spend, and `claimCash` could only report one. `createCash` now takes any positive whole number of sats. `claimCash` imports a subdust voucher for recovery, like one the operator swept, and lists it in `recovering` with `kind: "subdust"` (each entry there now carries `kind: "swept" | "subdust"`). The recovery pass settles it with some of the claiming wallet's own coins in the same intent, picking the smallest coin that clears dust; the top-up comes back in the same output. Transaction history shows the claim as a batch receive of what the wallet gained after fees, and the voucher's recovery record stores the same amount. While the wallet cannot clear dust, the voucher's contract and key are kept and the pass retries. An asset-bearing subdust voucher is still reported, now as `has-assets`. `readArkadeCash` counts subdust vouchers, which it reported as `unissued`, and reads an unspent one as `available`.

- **New package `@arkade-os/spellbook`.** Reusable Arkade Language spells, each an object whose `files` hold every spell's source keyed by package path, imported by package path and grouped into topic folders under `lib/`. It ships the `DIA` library, whose `verify` fails the spend unless a given signer signed DIA's EIP-712 OracleUpdate intent for a symbol, price, timestamp, nonce and expiry. It has no runtime dependencies. Its libraries need `@arkade-os/compiler` 0.3.0 (`pragma arkade ^0.3.0`).

- **`@arkade-os/spellbook` checks vaults.** `VaultControl` checks that a vault's control asset, issued as one unit, enters and leaves a spend where the contract says, or is burned. `Vault.continueControl` keeps it with its script, `Vault.pairedDelta` changes claims and their counter by the same amount, and `Vault.residual` and `Vault.proRata` split what a senior claim leaves.

- **`@arkade-os/spellbook` verifies published oracle reports in Arkade Script.** `OCR2.median4Witness` converts Chainlink OCR2 median calldata into inputs for `OCR2.verifyMedian4`, which checks four distinct signers and the signed price and timestamp. `DIA.keyring` and `DIA.verifyWithKeyring` support overlapping publisher lifetimes and enforce freshness and expiry. The existing `DIA.verify` remains available.

- **`@arkade-os/swap` discovers solvers directly from configured Nostr relays.** Set `discovery.nostr.relays` to include signed solver cards published by unlisted solvers. Set `discovery.registryUrl: null` for relay-only discovery. Directed quotes use the card's authenticated key and the relays shared by the card and the client configuration. Open card scans use the discovery package's built-in reader on the shared swap relay pool, also exported as `nostrDiscoveryFetcher` from `@arkade-os/swap/nostr`. Invalid `discovery.nostr` relays or `timeoutMs` throw when discovery starts. While a registry is down, its cached feed-priced markets stay beside the relay ones unless the same solver's relay card replaces them, and a failed relay scan keeps the relay markets already held until their cards expire. Default route selection prefers live registry and pinned markets.

- **Sealing for Executor template secrets.** `sealTemplateSecret(recipientPubkey, plaintext, templateId)` encrypts a value to an Executor's `sealingPubkey`, bound to one template id.

- **A bundled Executor template for offline unified HTLC claims.** `UNIFIED_CLAIM_TEMPLATE_ID` names the Executor's default `htlc` template, which an Executor registers at startup. The Executor claims only a lockup holding at least `minClaimSat`, the least the contract's claim pays out. Needs executor 0.0.7, the first release to ship the template. The id is frozen with this release.

- **`unifiedClaimDelegation`** builds an Executor delegation that claims a unified HTLC with the sealed preimage, checked locally against the lockup before it is sent. `assertClaimDelegation` checks that the registered delegation is an active claim watching the lockup; both throw `UnifiedClaimDelegationError`.

- **`unifiedClaimDelegation` claims a Bitcoin-rail `UnifiedHTLC` too.** It returns `UNIFIED_ONCHAIN_CLAIM_TEMPLATE_ID`, the Executor's default `htlc_onchain` template, which claims after one confirmation for at most `claimFeeCapSat`, and refuses a Bitcoin-rail lockup that carries an asset. `assertClaimDelegation` takes the template id the delegation must run, the Arkade claim's by default.

- **`@arkade-os/swap` claims Lightning receives through an Executor while the client is offline.** Opt in with `corridors.lightning.executor`. `accept` seals the swap's preimage to the Executor and registers the unified claim, the running client resends a registration that did not get through (for 60 s after one gets no answer, `accept` leaves registering to that resend rather than wait), asks the Executor for its info again after a claim it could not build or was refused, and `Swap.offlineClaim` reads `"executor"` once the Executor holds it. A receive never fails over the Executor: it is then claimed only while the client runs, as without one. The Executor can open the preimage once registered. `RfqSwapManagerCallbacks` gains an optional `ensureOfflineClaim`.

- **`@arkade-os/swap` claims a withdrawal's Bitcoin HTLC through an Executor while the client is offline.** Opt in with `corridors.onchain.executor`. `accept` funds the lockup, then registers the claim of the solver's HTLC with the same sealing, resend and `Swap.offlineClaim` as a receive. The Executor claims after one confirmation, so a quote asking for more is not delegated: the claim would reveal the preimage before the depth the solver promised. Such a withdrawal, or one the Executor cannot take, is claimed online. A client that comes back after the Executor claimed finds the claim in the HTLC's address history and settles, even if the fill it last saw, or its own claim of it, has since been replaced or was a decoy. `ensureOfflineClaim` is called for withdrawals too.

- **`ChainSource` gains an optional `getScriptFundings`, every output that ever paid a script, spent or not.** `chainSourceFrom` and the client's default source implement it. A custom source without it cannot settle a withdrawal whose fill it never saw.

- **A wallet's spend of a delegated coin reveals the Arkade Script hash of its Executor function.** The operator recognizes its tweaked key in that function only by the hash, so sends, settles and the wallet's own boarding of a delegated deposit carry it in `OperatorKeyTweak`, through the owner + operator function only. Contracts with an emulator key name the operator's plain key and reveal nothing, as before. `DefaultVtxo.Script` takes `leadingLeaves`, the leaves that sit before its own two.

- **Timed onchain co-signing.** `Wallet.cosignOnchainTx` accepts an exclusive `validUntil` checked immediately before the first provider submission, including through Expo and service-worker wallets.

- **Unified HTLC for Arkade and Bitcoin.** `UnifiedHTLC` derives both lockups from one nine-leaf artifact, with rail-specific exit delays, capped covenant claims and full covenant refunds. It rejects `asset` until the asset-group rule is settled upstream ([compiler#322](https://github.com/arkade-os/compiler/pull/322)); adopting that rule will change every unified lockup's address, Bitcoin-only ones included. Batch proof payouts require offchain registration with the HTLC as the first spent input. The swap client requires `unified-htlc-v1` for new Lightning and Arkade-to-Bitcoin HTLC quotes. It rejects an unavailable version before funding and verifies the derived addresses and refund windows. Bitcoin quotes price the claim budget from the configured fee rate, or from the live estimate plus 50% headroom where that is higher; the claim spends the whole budget as miner fee. `onchainHtlcMaxNetworkFeeSat` optionally overrides that claim budget. Unless a custom claim or manual mode is set, a quote whose budget is already below the higher of the configured and live rates, whether from an open RFQ or the override, is refused before funding. The built-in claim checks the L1 refund margin again just before co-signing. An open RFQ drops a Bitcoin bid whose payout after the claim budget is under the dust floor. A covenant claim is recorded before it is submitted, so one whose co-sign response is lost is re-published at its committed fee rather than refused. If that record cannot be saved, the claim is not submitted and the record is rolled back. A custom `claimOnchain` receives a `beforeSubmit` hook to await for this. Existing VHTLC and two-leaf Bitcoin lockups retain their original derivations and recovery paths. `RfqAuctionPolicy.windowMs` is optional and defaults to 3,000 ms on open RFQs.

- **New contracts name the operator key only tweaked when it is the emulator key.** `Arkade.contract()` replaces a function's plain operator signer and emulator splice with the operator key tweaked by that function's Arkade Script. Linked child artifacts receive the same rewrite. Stored programs, swap offers, `new ArkadeContract`, and `ArkadeProgramScript` compile as before. Applications re-deriving a contract through `contract()` must upgrade all sides together because its address changes.

- **`programFromArtifact` reads arkd's single co-signer key on request.** With `{ singleOperatorKey: true }`, a compiled `<OPERATOR_KEY:f>` reads as `{ tweak: "$operatorKey", fn: f }` alone, the program `Arkade.contract()`'s rewrite gives for a leaf that does not also name the plain `<OPERATOR_KEY>`, so `new ArkadeContract(...)` derives it too, whatever the client's emulator key. A leaf that names both keeps each where it stands, where the rewrite puts the tweaked key in the plain one's place. A leaf with both `<OPERATOR_KEY:f>` and `<EMULATOR_KEY:f>` is refused as a duplicate emulator signer, as the default read refuses it. Without the option every artifact reads as before.

- **Choose the signing mode when loading or compiling Arkade artifacts.** `@arkade-os/sdk/compiler` now accepts `singleOperatorKey`, and both `compile()` and `programFromArtifact()` deprecate omitting it. Omission still uses `false`. Pin `false` for existing calls that omitted the option and keep the original mode when re-deriving an issued address. Use `true` for new contracts that rely on the operator to run Arkade Script. A later breaking release will require an explicit mode, including in JavaScript. [SDK migration examples](packages/sdk/ADVANCED.md#compiler-artifacts)

- **`@arkade-os/swap` adds contract version `asset-swap-directed-nonce-v2`.** It is the nonce covenant on arkd's single co-signer: `fulfill` needs `taker` and the operator key tweaked by `fulfill`, with no emulator key, so its address does not depend on the emulator key. `ASSET_SWAP_DIRECTED_NONCE_V2` names it in `@arkade-os/swap/rfq-contract` and `/protocol`. RFQ requests now list only this directed version, and a deposit under an earlier one loads as legacy (see Breaking Changes). A binding records which version it is. A spend of a v2 deposit through another operator-co-signed leaf carries the `fulfill` script hash in `OperatorKeyTweak`.

- **Spends reveal the Arkade Script hashes of a contract's other functions.** When a collaborative function names only a tweaked operator key, the `OperatorKeyTweak` PSBT input field carries the hashes the operator needs to recognize the other functions, up to 16. Contract builders, renewals and wallet spends attach it; exit paths and contracts whose functions all name the plain operator key do not. Wallet coins re-derive the hashes rather than persisting them, and `send` or an explicit `settle({ inputs })` re-derives them for a coin that arrives without them, such as one read through the service worker, on any collaborative leaf the wallet may spend through (`DerivedContractTapscripts.operatorKeyTweaksByLeaf`); a custom `IContractManager` opts in with `withOperatorKeyTweaks`. `Arkade.contract()` rejects programs that exceed the disclosure limit, whether in their own functions or in those of a contract they instantiate.

- **`parseArtifact` is renamed `parseProgram`, and `stringifyArtifact` is renamed `stringifyProgram`.** "Artifact" now means only the JSON `arkadec` writes, which `programFromArtifact` reads. These two functions read and write the SDK's own Program JSON instead, the format a saved contract stores. The compiler artifact's type and check follow: `ContractArtifact` is renamed `CompilerArtifact`, the name `@arkade-os/compiler` uses, and `isContractArtifact` is renamed `isCompilerArtifact`. Every old name stays as a deprecated alias, so existing code keeps working. Errors from `parseProgram` now start with `parseProgram:`.
- **`ReadonlyWallet` and `Wallet` name the operator's signer key `operatorPubkey`.** The `arkServerPublicKey` getter stays as a deprecated alias. A subclass reads the protected field as `_operatorPubkey`, and the internal `setArkServerPublicKeyForRotation` is now `setOperatorPubkeyForRotation`.
- **`ServiceWorkerWallet` takes `operatorUrl`.** The `arkServer` option stays as a deprecated alias, and passing both throws. The worker's init config names the URL `operatorUrl` too. A worker still accepts `arkServer` from an older page, but a new page needs an updated worker. `ExpoWallet.setup` saves the background config under `operatorUrl`, and the background task still reads one that an older SDK saved under `arkServerUrl`. A saved config with neither key fails the task instead of polling the mainnet operator. The `INIT_WALLET` message drops `arkServerUrl` and `arkServerPublicKey`, which no worker has read since 0.5.9.
- **Programs name the operator key `operatorKey` and the exit delay `OPERATOR_EXIT_DELAY`.** The SDK declared them as `server` and `SERVER_EXIT_DELAY`, while the compiler's placeholders are `<OPERATOR_KEY>` and `<OPERATOR_EXIT_DELAY>`. `programFromArtifact` now declares the new names. The old ones still work: args may pass either name, whichever the program declares, and passing both throws. A stored program keeps its declared names and address. A new row stores the names its program declares, and the serialized key remains `serverKey`. A hand-written program that declares `operatorKey` and not `server` now has it bound to the operator key, as `server` is. In SDK 0.5.15 and earlier, `ArkadeContract.fromContract` cannot load a row stored by this release whose program instantiates other contracts.
- **`OperatorConfig`, `ResolvedOperator` and `resolveOperator` replace `ArkadeService`, `ResolvedArkadeService` and `resolveArkadeService`.** They name the operator that `Arkade.connect` and `Wallet.create` connect to. The old names stay as deprecated aliases. The resolver's two errors now name the operator too: `Operator network mismatch: …` and `No default Esplora URL for the operator's network …`.
- **`programFromArtifact` links the contracts that artifacts from arkadec 0.2.0 instantiate.** arkadec 0.2.0 pins each instantiated contract by a `codeHash` of a name-free canonical copy of its artifact, so renaming a child no longer breaks its parent's pin. The SDK now matches a supplied artifact by that hash as well as by the hash 0.1.0 and 0.1.1 write, so a child links whatever its `contractName`, and a parent may share its name with a contract it instantiates, which used to be refused as an instantiation loop. A child matches a 0.2.0 pin only if every name the copy renames is an identifier, as arkadec writes them, and no constructor input is named `OPERATOR_KEY` or `OPERATOR_EXIT_DELAY`. The layouts of all of `contracts` share one budget of 262,144 name characters, charged in list order, and an artifact whose layout does not fit what is left matches only a 0.1.0 or 0.1.1 pin. When no supplied artifact has the pinned hash, the error names each artifact that got no 0.2.0 hash and why, instead of guessing from `contractName`.
- **`getOutputIndexer` and `getSubmitProvider` replace `getArkadeReader` and `getArkadeBroadcaster`.** They return an `OutputIndexer` and a `SubmitProvider`, which were `ArkadeReader` and `ArkadeBroadcaster`. `ArkadeServerProvider`, what `Arkade` needs from the operator, is now `PartialOperatorProvider`. The old names stay as deprecated aliases. A custom `IReadonlyWallet` must add `getOutputIndexer`, and a custom `IWallet` must add `getSubmitProvider`. `@arkade-os/swap` calls the new methods, so a wallet passed to it must come from this SDK release or a later one. The worker messages are unchanged.

- **`compile()` links the contracts a source instantiates.** With `@arkade-os/compiler` 0.2.0, a parent that uses `new Child(...)` compiles in one call, and the result's new `contracts` field holds its children's artifacts.

- **`@arkade-os/solver-discovery` ships the registry reducer as a `solver-registry` bin.** Run from a registry root, `solver-registry --check` validates the `solvers/<network>/*.json` cards and `solver-registry --out=<dir>` also writes one index per network, so a registry no longer carries its own reducer script. Each card must pass `cardErrors`, the card schema's URL rules (`format: "uri"` on relays and price feeds, and a case-sensitive `^https?://` on price feeds), the filename and duplicate-name checks, and its signature. A network fails instead of publishing an index that `validateIndex` refuses, or a derived v0 `pair` that `index.schema.json` refuses. The card and index JSON Schemas move into the package's `schema/` directory.

### Bug Fixes

- **SDK imports work in environments without `structuredClone`.** The bundled boarding artifact is
  JSON, so its independent copy no longer needs `structuredClone` during module initialization.

- **`send` and `settle` refuse an input another operation is already spending, with `concurrentSpending` off too.** They checked the wallet's in-memory reservations only with it on. Otherwise they relied on the wallet lock, which an asset operation takes only after it has reserved its inputs, so a `send({ selectedVtxos })` or `settle({ inputs })` naming one of them still went to the operator. They now throw `VtxoReservedError`. A collab-exit recovery waiting for its batch reserves its coin the same way. The `concurrentSpending` documentation says so.
- **A collab-exit coin is sent back with `settlementConfig: false` too.** The wallet looked for a coin the Executor had not exited at startup and on the `VtxoManager` poll, which does not run with that setting, so such a wallet took nothing back while it ran. The reclaim now has its own timer: a pass at startup and one every 10 minutes, for every wallet with an Executor, run by one context per origin. A coin still in a watched contract an hour after funding is back 60 to 70 minutes after the payment with the wallet open; one already that old when the wallet starts is sent back then. A coin held by `reserveVtxos` when the pass reaches it is now skipped.
- **An expired or swept collab-exit coin comes back through a batch.** The reclaim sends a coin back offchain, which an expired or swept one cannot do, so it stayed in its contract until a manual `settle`. The wallet now settles it alone to `getAddress()` (`VtxoManager.recoverCollabExitCoin`, which takes the `settle` to run), net of the intent and output fees and skipped under dust, and `collabExitStatus` reads it as `returned`. With `settlementConfig: false` it only warns, once per coin, naming `settle({ inputs })`. A recovery lets go of the wallet lock once its coin is reserved, so its batch holds up neither a send nor `dispose()`. With `storage.intentRepository` it also lets go of its Web Lock once its intent is stored, so a second tab that releases that intent recovers the coin itself, several stuck coins can share a batch, and a coin that expires while a batch is pending is recovered by the next pass. One that has not registered when `dispose()` begins registers nothing; one already registered still finishes its batch and records the coin as settled. Unlike the other recoveries, it does not first move the wallet off a deprecated operator signer; the server-info change and the signer migration do that.
- **The `collab-exit` rail funds only with coins that outlive the reclaim.** A coin funding the contract could expire before the wallet took it back. The coins must now expire at least 75 minutes after the send (60 until the reclaim, 10 for the loop, 5 of margin), passed to `send` as `inputExpiryFloor` with a `validUntil` 5 minutes out, both counted from the send rather than the quote. A wallet without enough such coins, or an operator whose coins expire by block height, falls through to `onchain`. A quote whose coins no longer meet the floor fails before it registers a contract, and a funding send not submitted within those 5 minutes, such as one left waiting for the wallet, fails with `SendDeadlineExceededError`.
- **The bookkeeping of a `settle` that outlives `dispose()` no longer starts the contract manager again.** Once its batch committed, it asked the wallet for a contract manager, and a disposed wallet answered with a new one, with its indexer subscriptions and timers. It now goes through the manager the settle already holds.
- **`restore()` finds a collab-exit coin the Executor has not exited.** The contract the `collab-exit` rail funds derives from the destination and a fee cap, which the seed does not hold, so a wallet restored while the exit was pending did not list the coin in its balance, and never took it back if the Executor failed to exit it. `restore()` now looks up the unspent outputs of the wallet's own sends at the Executor, and stores the contract again when the wallet's own key derives its address: the coin counts in `total`, `collabExitStatus()` reports it, and it is sent back after an hour like any other. Older coins of a restored contract that a batch already spent read `pending`, past exits included: what told an exit from the wallet taking the coin back was lost with the contract. The lookup tells the Executor the addresses of those outputs, other recipients' included (the docs of `restore()` now say so), and only an Executor that lists the collab-exit template is told, disabled or not. It needs an `executorProvider` and is best-effort: a lookup that fails is logged and the others go on, up to 30 seconds in all, newest outputs first. When the Executor cannot be reached, `restore()` logs a warning and still succeeds, and the next call looks again.

- **`renewProgramContractOutputs` renews a coin whose covenant accepts only a `register` proof, as `requireRenewal` does.** It signed the `register` and `delete` proofs together and failed on either, but a co-signer runs the covenant on both, so on the emulator route the refused `delete` proof stopped the renewal before it registered. The `delete` proof is now best-effort; a refused `register` proof still registers nothing. Such an intent still cannot be withdrawn, on either route: after a failed or aborted renewal a warning says so, and retries fail until arkd drops it.
- **`@arkade-os/swap`: `validatePlan` no longer limits the deposit.** A card's limits bound only what the solver pays out, but the deposit was also checked against the limits of its own side. A solver that lists each direction as its own market zeroes the side that market never pays out, so every swap there was refused as `side-disabled`. An ordinary market refused a deposit outside that side's limits as `below-min` or `above-max` even when the payout was within its own. The cross-asset payment rail skipped such markets too. Balance, payout limits and dust are checked as before.
- **`@arkade-os/swap`: `onchain-swap` drops itself for a destination that is not P2TR.** The rail's `available()` accepted any address on a routable market, so a `tb1q…` or `bc1q…` send quoted the rail, which refused it with `payout_not_taproot` after the wallet had priced it, logging the same error on each pricing and quote pass before `collab-exit` or `onchain` took the payment. It now answers `false` at `available()`, as its own documentation says, without asking the client.
- **Boarding discovery finds a `default` row an equal-delay boarding script coalesced onto, whatever its delay or key.** `getBoardingTapscripts` skipped every current-signer `default` row, so after the operator changed `boardingExitDelay` the old boarding address (widened to scope `both`, and the live offchain default at the time) was never queried and a deposit there stayed invisible. It now reads any `both` default row, at its stored delay, for any key, and balance and history show its coins. A plain offchain default row is still skipped. A coin on an address whose delay is below the operator's current one is left out of `settle()`, the periodic settle and `Ramps.onboard`, since arkd refuses such an input and it would fail the whole settle; the expired-boarding sweep recovers it. The service-worker and Expo wallets now expose the selectable read, so their `Ramps.onboard` also leaves out what a settle is spending, an intent locks or the executor watches. A coin a unilateral exit leaves at such an address is no longer read as a boarding deposit: the balance and history leave it out, and the sweep does not take it back. The delay is measured against the operator's `boardingExitDelay`, not a longer `boardingTimelock` override. A wallet whose delay changed before it first ran 0.5.5 has no `both` row, and its old address is still not found. Closes [#1197](https://github.com/arkade-os/ts-sdk/issues/1197).
- **The spendability log no longer repeats the same lines every scan.** `getSpendableVtxos` runs on every periodic settle poll, and each run logged a debug line for every coin under a contract that is not generically spendable and for every unrolled coin, though both answers never change. It now names only coins that will come back: one pending recovery, held by `reserveVtxos`, or locked by an in-flight settlement intent. `logUngatedInputs` still reports a gated input once per explicit-input spend, and `gateExclusion` is unchanged.
- **A function input of type `signature` accepts an empty value.** A compiled contract with a signature check that may fail needs an empty witness item for each key that does not sign, but the SDK required 64 bytes, so those paths could not be spent. Pass `new Uint8Array(0)`. Constructor parameters still require 64 bytes.
- **`@arkade-os/swap`: `cancelOffer` and `fillOffer` accept a class-based submit provider.** They spread the wallet's `getSubmitProvider()` result into the Arkade client, which drops methods a class defines on its prototype, so a custom `IWallet` returning one failed with "broadcasting requires an `arkade` provider" before signing. The built-in wallets return plain objects and were not affected.
- **Message signing no longer needs `crypto.subtle`.** `SingleKey` and `SeedIdentity` signed messages with `@noble/secp256k1`, whose async signers hash through `crypto.subtle`. On Hermes, which has none, `signMessage`, `signDescriptorMessage` and the deterministic Schnorr signers threw `crypto.subtle must be defined`, so a swap could not derive its preimage. They now sign with `@noble/curves`, which hashes in JS, so `crypto.getRandomValues` is again the only global the SDK needs. Signatures are byte-identical, so preimages derived from earlier ones still match. `@noble/secp256k1` is no longer a dependency.

- **`@arkade-os/swap` adopts a v1 RFQ row locked in the unified HTLC.** Adoption looked the lockup up without its contract version, so the row failed with "Arkade lockup contract version mismatch" and stayed in the v1 store, driven in place.

- **A swept coin under a contract row with no handler no longer breaks recovery.** It reached `recoverVtxos`' batch, and `settle` threw `UnannotatableInputError` for every other coin in it. Such coins are now refused before the batch.

- **Electrum watches on the same address no longer cancel each other.** `ws-electrumx-client` keeps one callback per scripthash on a connection, so a second `watchAddresses` on an address replaced the first watch's callback, and stopping either watch unsubscribed the address for both. The wallet's boarding watch and the contract watcher replace a watch by starting the new one before stopping the old, so with `ElectrumOnchainProvider` every address kept across a replacement stopped reporting activity. Watches on an address now share one subscription, dropped when the last of them stops. `WsElectrumChainSource.unsubscribeScriptStatus` takes the listener to remove; without one it drops every listener, as before. `waitForAddressReceivesTx` now drops its subscription once the address has a status, where it held it for the life of the connection. `unsubscribeScriptStatus` resolves once the script is dropped locally, without waiting for the server, so a watch that fails while the socket is disconnected rejects instead of hanging. A script passed to `subscribeScriptStatus` while the socket is down, after its last listener was removed, stays subscribed once the socket reconnects: `ws-electrumx-client` re-subscribed it and then sent the held unsubscribe, which left it silent.

- **ArkadeCash recovery leaves asset-bearing outputs where they are.** `claimCash` reports one as unclaimed with `has-assets`, but it imports the voucher's whole script whenever another output there is recoverable, and the recovery pass then settled every swept output at that script, assets included. The assets moved to the claiming wallet after `claimCash` had reported them left behind. The recovery pass now skips asset-bearing outputs.
- **Asset RFQ requests co-signed by the operator ask for `asset-swap-directed-nonce-v2` first.** `requestArkadeSwap` and `createSwapClient` name the operator's signer key in `profile.emulator_pubkey` by default, which a solver accepts only for `asset-swap-directed-nonce-v2`. Listed last, that version was never reached: the solver picked `asset-swap-directed-nonce`, refused the key with `unsupported_emulator_pubkey`, and the client did not retry, so every default asset swap failed wherever the pinned emulator key differs from the operator's, as on mainnet and mutinynet. A request co-signed by the operator now lists it first, and one naming another emulator key keeps the previous order. A solver without `asset-swap-directed-nonce-v2` still refuses the operator's key.

- **Unified HTLC refund timing.** Lightning receive quotes bind and validate the solo refund delay before the client accepts an invoice. A Bitcoin claim that fails before its first submission clears the newly saved submission marker. Claims that may already have reached the provider remain eligible for rebroadcast at the committed fee.

- **Native Electrum connection settings include the public TLS port.** Use `ELECTRUM_TCP_ENDPOINT` for the host, port, and TLS setting. The hostname-only `ELECTRUM_TCP_HOST` export is deprecated.

- **Covenant spends route by the selected function's signing keys.** Renewals validate the function before routing, and onchain spends recognize the operator key tweaked by that function even when its plain key is also present. The operator route enforces its input limit and requires other cosigners' PSBT signatures. Linked children are rewritten consistently, and exit paths do not disclose operator key tweaks. A leaf that names the operator's tweaked key beside an emulator key the operator does not hold needs both co-signers, and no submit path collects both: `Arkade.contract()` refuses such a program, linked children included, before it is funded, and `send`, onchain spends and renewals of a stored one throw before submitting. `Arkade.cosignRoute` names the co-signer a function's spend goes to.
- **Signer classification accepts operator info without deprecated signers.** Providers omitting the list advertise only the active signer.
- **Onchain cosign replaces malformed Ark PSBT fields on owned inputs.** Taptree, condition witness and `arkadetweak` fields are replaced by key even if their previous values are malformed.

- **`getVirtualTxs` answers an empty txid list with no txs.** It sent the request anyway, and arkd refuses one without txids, so the call threw. `readLockupFate` asks with an empty list when every output of a receiver's lockup is swept or spent by an unnamed tx, and threw where it should answer `open` or `unknown`. The provider now returns `{ txs: [] }` without a request.
- **A renewal pays the Executor renewal contract only if the Executor can renew every output.** The check used the amount before the output fee and before a `split` plan, so a small piece could land where the Executor cannot renew it, and the wallet renewed it again at its next pass. `renewVtxos` and the periodic settle now plan the outputs, judge the destination on the smallest, and plan again if that moves the renewal to the wallet's own address. A settle has one destination, so every piece follows the smallest.
- **`restore()` no longer misses an Executor deposit boarded during the scan.** An index counted as used only while its boarding deposit was unspent or its boarded coin was already indexed, so a restore that read between the two skipped it. It now counts any transaction at the delegated boarding address.
- **A rotated boarding address is shown as soon as its Executor watch exists.** The rotation also waited for the renewal watch paired with it, a second request of up to 30 seconds, while the address just paid stayed displayed. The pairing now runs after the swap, queued behind the other rotations, and `dispose()` waits for it. `getNewBoardingAddress()` resolves before the renewal watch exists; a failed pairing only logs a warning, as before. `registerBoarding` still pairs before it returns.
- **An HD wallet separates its receive and boarding keys as soon as it registers renewal, not at the next poll.** `registerRenewal` registers the displayed boarding key, which on a fresh HD wallet is also the receive key, and `getAddress()` showed that key's renewal contract until the next poll (about a minute) rotated boarding. A payment in that window was still delegated and lost nothing, but spent the boarding rotation through the board path. `registerRenewal` now tells the wallet once it succeeds (`DelegatedWallet.onRenewalRegistered`, optional), and the wallet queues the same receive-delegation sync the poll runs. A static wallet does nothing, and a failure there never fails `registerRenewal`.
- **The executor refuses a `renewalWindow` under 180 seconds.** Only an upper bound existed, so `registerBoarding` and `registerRenewal` accepted `0`, a negative or a tiny window. The wallet steps in for a coin at a live renewal contract only at half the window, so such a window left it no time to act before the coin was swept, and the coin was recovered only afterwards. Half of 180 s covers one 60 s settlement poll and a batch round. Both calls now throw `renewalWindow Ns must be at least 180s`, as for a window not shorter than the operator's VTXO expiry. A stored watch with such a window is no longer refreshed: `registerRenewal` skips it with a warning and the wallet renews its coins itself. `ExecutorWatchRegistration.address` is documented as the delegated address, onchain for boarding and an Arkade address for renewal.
- **An HD wallet no longer carries a retired emulator key onto new keys.** A rotated boarding key or a new receive twin copied the emulator key of the watch it extended, as if the app had trusted it explicitly, so after a network pin rotation new deposits landed under the retired key for as long as the Executor kept it. New keys now register under the current pin unless the stored key was the app's own override. A watch registered again at its own address keeps its key. No pin has rotated yet.
- **`Transaction.fromPSBT` decodes a PSBT carrying a witness script on a taproot input.** rust-sdk copied the spent tapleaf into `PSBT_IN_WITNESS_SCRIPT` until [rust-sdk#305](https://github.com/arkade-os/rust-sdk/pull/305). That field only applies to P2WSH, so scure ≥ 2.4 refuses such a PSBT on decode ("witnessScript without P2WSH"), while arkd accepted those transactions and indexers still serve them. The decoder now drops the field from an input whose witness UTXO is a P2TR script and decodes again, as it already does for a legacy output tap tree, and repairs a PSBT that needs both. The txid and every signature are unchanged, and `toPSBT()` no longer carries the field. A wrong witness script on any other input still fails to decode.
- **A failed lockup retirement no longer reports a settled RFQ swap as failed.** `RfqSwapManager` retires a lockup after `finalize` has told `onSwapCompleted` the swap is done, and it reported a retirement failure through `onSwapFailed`, so one swap ended as both completed and failed. Retirement now syncs the lockup first (see Performance), which fails whenever the indexer is unreachable, so this would have become routine on a flaky connection. The failure is logged as a warning and the lockup stays watched.
- **`@arkade-os/swap` no longer counts an asset buy's carrier as fee.** Every Arkade asset output holds a carrier of a few sats, 330 on mainnet. A solver that prices the carrier takes it out of a BTC deposit and converts the rest, and the buyer receives it under the asset. `quote.fee` measured the spread against the whole deposit, so it counted the carrier too, valued in the asset. On a 3,000-sat buy with a 1.4% spread, the fee read about 12%. The fee is now measured against the deposit less the carrier. A feed-priced quote reads the carrier from the card's `charges_delivered_carrier`, and a negotiated one from the solver's `carrier_sats`, but only on a card that charges it; a published zero is none. A buy quote whose `carrier_sats` is malformed or above the operator's dust is now refused, as a sell quote already was. Sells, and buys from a solver that doesn't charge the carrier, keep the fee they had. (#1356)
- **`@arkade-os/solver-discovery` aborts a feed or index request once it stops waiting for it.** `fetchText` raced the request against `timeoutMs` and the caller's `signal` without giving `fetchImpl` a signal, so a timed-out or cancelled request kept its connection open. It now passes one and aborts it on every exit, including an HTTP error. The caller's `signal` also cancels a pending response body, which could hang `discover()`, and an already-aborted `signal` sends no request. `timeoutMs` still bounds only the wait for headers.
- **`@arkade-os/solver-discovery` charges and returns the delivered carrier only in sats.** On a market with `charges_delivered_carrier`, `planOffer` and `quoteOffer` added the carrier to any deposit, and returned it on any payout that was not an Arkade asset, so an ERC-20 or ETH leg was charged or paid the carrier's sats as its own atomic units. A carrier charge on a deposit that does not settle in sats now throws, and only a payout in sats gets the carrier back. A market that names its asset by a v0 issuance id now charges the carrier, where it under-deposited. A zero deposit receives nothing, a want that the carrier alone covers needs a deposit of one atomic unit, and a negative `bigint` amount throws.
- **`@arkade-os/solver-discovery`'s `useOfferQuote` takes `carrierSats` and reports aborts and pending edits.** Without the option, a market that charges the delivered carrier always ended in `error`. Aborting `opts.signal` left `status` at `loading`; it is now `error` with an `AbortError`. The render after an edit reported `success` with the previous amount's plan; `status` is now `loading` from that render until the new plan lands, and the old plan stays readable. An amount the user types into the field the hook last filled is kept when the market changes, where it was cleared as a computed value.
- **One malformed source no longer fails `discover()` in `@arkade-os/solver-discovery`.** An index fetch that rejected with something other than an `Error`, or a card or index nested deeply enough to overflow the stack, threw out of `discover()` and lost every other source. The first is now that source's `fetch failed` report, and the second is read without recursion. `verifyCardSig` returns `false` for a missing card instead of throwing, and a feed's JSON pointer no longer reads an array's `length` or a leading-zero index.
- **`@arkade-os/solver-discovery` keeps every market a pinned card lists when Nostr refreshes it.** The refresh rebuilt the listing from the card's transport projection, which drops a market only the canonical form can express, such as an EVM leg. A pinned listing now takes its markets from the card itself, as the first read of the pin does.
- **`@arkade-os/solver-discovery`'s `validateIndex` refuses three contradictions.** An index leg whose v0 `id` names another asset than its `caip19_id`, a market whose asset names another network than the index, and a solver entry that repeats an earlier entry's name are now errors. A v0 client trades `id` and this one `caip19_id`, so the first let the two trade different assets. The indexes the registry publishes pass all three.
- **`@arkade-os/solver-discovery` declares `react` as an optional peer dependency.** The `/react` entry imports it, so a package manager can now check the app's version against `>=16.8.0`, and an app that skips the entry still needs no React.

### Performance

- **Concurrent asset lookups share one indexer request.** When several views ask the same `RestIndexerProvider` for the same asset at once, `getAssetDetails` now shares the pending read and decodes fresh metadata for each caller. Once it succeeds or fails, the next lookup fetches current supply again.

- **Unfiltered contract reads no longer sync `retained` contracts (#787, #870).** `getContractsWithVtxos()` and `getStoredContractsWithVtxos()` queried the indexer for every row ever written, although `retained` is documented as not polled, so retiring a contract never cut the request count. The wallet's `getBalance`, `getVtxos`, `getStoredBalance` and `getStoredVtxos` read through them. They now sync only the watched rows and still return every row with its stored VTXOs, so balance and history don't change, and a retained row no longer holds `vtxoSyncMaxAgeMs` unsatisfied. Any filter field means exactly those rows: pass `watch`, `script`, `type`, `state` or `scope` to refresh a retained row. The spend path filters by `script`, so it still syncs generically spendable retained rows.

  `setContractWatchState(script, "retained")` now syncs the script once first, while it is still watched, so a spend no read recorded yet is persisted before reads stop refreshing the row. If that sync fails it throws and the row stays watched, and so it does for a row this build cannot annotate (no handler for its type, invalid params, or an unsupported program version), whose VTXOs a sync would drop without failing. Retiring needs the indexer now, so a caller that fires and forgets it, as `RfqSwapManager` did, needs a `catch`. The signature is unchanged. Setting `retained` again, moving away from it, and the demotion of a funded `awaiting-funds` row sync nothing extra. That demotion also skips a row this build cannot annotate, which stays `awaiting-funds`.

### Internal

- **Solver discovery moves into the SDK workspace.** Maintain and release `@arkade-os/solver-discovery` here alongside the SDK and Swap. The registry continues to validate and publish solver cards and network indexes. CI type-checks its tests and verifies its publish shape.

- **Swap uses the published solver discovery client.** The exact `@arkade-os/solver-discovery@0.5.0` dependency replaces the temporary Nostr discovery tarball.

- **The npm page links the docs.** `@arkade-os/sdk` had no `homepage`, so npm linked the GitHub readme, and the README never named docs.arkadeos.com. `homepage` is now https://docs.arkadeos.com, and the README's opening lines link the docs, the Arkade skills and the docs MCP server. No code changes.

- **`unified-htlc.ark` says why a registration proof must spend the HTLC at input 1.** The artifact was recompiled for the embedded source; its `codeHash` is unchanged. `UnifiedHTLC` and the swap client also drop two deprecated names (`ContractArtifact`, the `serverKey` program key).

- **The nonce swap pair compiles with `arkadec` 0.1.1.** `fulfill` names `taker` and the operator key tweaked by `fulfill`, `cancel` names `user` and the operator key, and the asset lookup takes an `AssetId`. The default read of these artifacts is the program the 0.1.0-rc.1 ones gave, so no deposit moves; a test pins both addresses.

- **`getVirtualTxs` calls `GET /v1/indexer/virtualTxs?txids=…`.** It called the comma-joined `GET /v1/indexer/virtualTx/{txids}` path, which arkd is phasing out. (#1211)
- **`VtxoManager` tests a wallet for `renewalAddress` through a type guard.** It checked the method inline, where it checks every other optional wallet capability with a named guard such as `isMigrationCapable`. `isRenewalAddressCapable` names the check, next to `RenewalAddressWallet`. Behaviour is unchanged: the wallet still decides where a renewal pays, and a wallet without `renewalAddress` is paid at `getAddress()`.
- **The delegator's wallet options are marked `@deprecated`.** `delegateProvider`, `getDelegateManager()`, `IDelegateManager`, `DelegateManagerImpl` and the service worker's `delegateUrl` configure the retired delegator; `executorProvider`, `getExecutorManager()` and `executorUrl` replace them. Nothing is removed.
- **Messages write "executor" in lowercase.** Error and log messages said
  "Executor", as in `Invalid Executor info`. They now say "executor", as the
  docs do. `ExecutorContractHandler`'s script check now says the contract
  `is not the owner's default script plus a function with Arkade Script`, where
  it said `is not forfeit, exit and an emulator-enforced leaf`. Code that
  matches these messages case-sensitively must match the new text.
- **`@arkade-os/swap`: the operator's info comes from `getOperatorInfo`.** Swap still called the deprecated `getArkadeInfo` alias, and the SDK's own code still used the old names in three files. `IReadonlyWallet` has required `getOperatorInfo` since 0.5.13, so only an untyped test double that stubs `getArkadeInfo` alone must add it. Both old names stay as deprecated aliases.

- **Messages say "the operator" where they said "Arkade server".** The changed messages are the onchain cosigning errors, the digest mismatch, the wallet's network check and swap's operator info error. For example, `Arkade server does not support onchain cosigning` now reads `The operator does not support onchain cosigning`. An onchain spend through a function with the operator key fails only when the emulator must cosign, with `Emulator-cosigned onchain spends require a function without the operator key as a plain signer`. Code that matches these messages must match the new text. A service worker rebuilds the onchain cosigning errors from their prefixes, so a page and its worker must come from the same release, as they already must since 0.5.13. The internal `DEFAULT_ARKADE_SERVER_URL` is now `DEFAULT_OPERATOR_URL`, and the regtest helper `waitForArkServer` is now `waitForOperator`.
- **Messages and key labels say "operator" where they said "server" or "ark".** A malformed operator key now fails as `operator signer key is not a compressed or x-only public key`, where the label was `ark signer key` or `server key`. The Arkade client's exit delay errors, its refusal of an input that only the operator signs, `renewProgramContractOutputs`'s provider and fee errors, and swap's missing exit delay error say "the operator". `renewProgramContractOutputs` also names the provider the client lacks, an emulator or an indexer, instead of asking for both. Code that matches these messages must match the new text.

- **`@arkade-os/spellbook` passes the signing mode to `compile()`, and its docs stop implying `codeHash` guards addresses.** Its README example, the `@example` in `src/index.ts` and both test files called the deprecated signature, so they would not survive the release that requires the mode. The hash covers the artifact, not the mode, so the README now says it catches artifact drift and that address stability needs a pinned mode and a `pkScript` fixture. `programFromArtifact`'s TSDoc says the legacy derivation applies when `singleOperatorKey` is `false`, where it said "unless set", and the SDK README links the option's TSDoc instead of restating which value to pick.

- **`@arkade-os/swap`: `readLockupFate` reads `P` from the checkpoint alone.** It also read the ark tx of a claim whose checkpoint arkd had stored without the condition witness. arkd now stores the witness on the checkpoint at submit. A legacy VHTLC claim stored that way reads `unknown`, never `returned`.

## [0.5.15] - 2026-11-26

### Breaking Changes

- **The Executor's keys use the daemon's new names.** The Executor renamed its pubkeys: the batch cosigner pubkey is the key it cosigns batch trees with, the operator pubkey is the operator's, and template secrets are sealed to the sealing pubkey. `ExecutorInfo` and `ExecutorContractKeys` now carry `batchCosignerPubkey`, `operatorPubkey` and `sealingPubkey` in place of `cosignerPubkey`, `serverPubkey` and `encryptionPubkey`, and `getInfo()` reads those fields from `/v1/info`, so it refuses an Executor that still reports the old ones. The bundled default templates and artifacts, and their ids, are unchanged. `ExecutorContractParams` carries `batchCosignerPubKey` and `operatorPubKey` in place of `cosignerPubKey` and `serverPubKey`. A stored `executor` contract row holds `batchCosignerPubKey` in place of `cosignerPubKey`, and a row stored under the old name still reads. Rows keep `serverPubKey`, the name every contract type stores the operator pubkey under.

- **`@arkade-os/sdk/compiler` uses `@arkade-os/compiler` 0.1.0.** `compile()` takes 0.1.0 source, and recompiling a contract can change its address; stored contracts and rc.1 artifacts, `@arkade-os/swap`'s included, read as before. `programFromArtifact` reads 0.1.0's `<OPERATOR_KEY>` as the server key and `<OPERATOR_EXIT_DELAY>` as `SERVER_EXIT_DELAY`. rc.1's `<SERVER_KEY>` still reads as the server key, except in a contract that declares a constructor input named `SERVER_KEY`, which 0.1.0 no longer reserves: there it is that input, where it used to be silently replaced by the server key. A constructor input named `server` or `SERVER_EXIT_DELAY`, which 0.1.0 also no longer reserves, is refused as reserved by the SDK; it used to fail as a duplicate program parameter. Until arkd and the emulator move to a single operator key, `<OPERATOR_KEY:f>` is temporarily read as rc.1's server key plus `f`-tweaked emulator key (the emulator key alone in CSV leaves). Opcode `0xb3` decodes as `MERKLEBRANCHROOT`; `MERKLEBRANCHVERIFY` still encodes to it.

- **`programFromArtifact` derives the key of each contract an artifact instantiates.** `new SingleSig(receiver)` compiles to a `<CONTRACT:SingleSig(<receiver>)>` placeholder that the caller had to fill with the child's key by hand, unchecked, so a wrong key made the covenant pay someone else. Pass the child artifacts instead, as `programFromArtifact(htlc, { contracts: [singleSig] })` or the same option to `compile()`: each must match the code hash its parent pins, and building the contract derives the child's key. An artifact with a placeholder now throws when a child is missing, does not match or is not pinned. To migrate, recompile the parent with arkadec 0.1.0 or later, pass its children in `contracts`, and stop passing the key. Saved contracts store only the resolved key and restore without the children.

- **`@arkade-os/swap/protocol`'s `requestArkadeSwap` refuses two-asset quotes it used to accept.** With both `offerAsset` and `wantAsset` set, it requests only `asset-swap-directed-nonce`, so a solver answering `asset-swap-directed` is refused. The quote must also publish `carrier_sats` equal to the operator's minimum output, the larger of `dust` and `vtxoMinAmount`; a missing or `0` carrier no longer falls back to 330 sats, and any other value is refused as `carrier_malformed`. Asset-to-BTC and BTC-to-asset requests are unchanged.

### Features

- **`getAddress()` shows the Executor's renewal contract for the receive key, so what lands there is renewed while the wallet is offline.** Registering renewal (`registerRenewal`) is the opt-in: once the displayed receive key has a live renewal watch under the current operator, `getAddress()` answers that contract, the key's delegated twin, and the wallet's own address otherwise: with no live watch, a watch that expired or is under another signer, or when the rows cannot be read. A payment to the address the wallet shows used to be covered only after the wallet's own first renewal moved it into a renewal contract, which needs the wallet online; a wallet that went offline first lost the coin to the sweep. Everything that follows `getAddress()` now lands delegated: `settle()` outputs, offboard and onboard change, asset issuance, a send's change when no input sits at a renewal contract (change still follows its inputs first), the wallet's own renewals, an arkade-cash sweep, and the payout and refund addresses `@arkade-os/swap` puts in offers and RFQs. A renewal still pays the wallet's own address for `maxFee + dust` or less, and when it spends a coin at a live renewal contract (the Executor missed that coin, and paying it back repeats the miss); a renewal of a coin that carries assets is the exception to both, since `settle()` places assets only at `getAddress()`, so it always pays `getAddress()`. The own address is `getOwnAddress()` (see below). **Behaviour change** for apps that already call `registerRenewal`: their address changes once, the first time a twin is live; an app that stores the output of `getAddress()` must not keep it, as it also changes when a watch ends and when the operator signer rotates (a warning says so, since delegations stay under the old signer until `registerRenewal` runs again). The wallet reads the rows on every call, so a watch registered from a page is followed by the service worker at once; a watch restored without a status shows the own address, with a one-time warning, until `registerRenewal` confirms it.

  An HD wallet registers one twin per receive key. A receipt at the displayed twin, or at its own address, rotates the receive key: the new twin is registered before the address is shown, and if the Executor fails the own address is shown instead, the rotation still happens, and the poll registers the twin later, waiting ten minutes after a failed attempt. The poll also registers a new twin when the app registers renewal with other params, so the address shown follows them. The previous twins stay live. The displayed receive key is never the displayed boarding key, since a coin at the boarding key's renewal contract rotates the boarding address: the first time an HD wallet has a live renewal watch while both are its identity key, it rotates boarding once. The daily refresh also revives the displayed receive twin, and any older renewal watch whose contract holds an unspent coin, for instance after the Executor lost its state; an older twin that lapsed with no coin ends. Look-ahead addresses and `getNewAddresses` are not delegated; a payment there is covered from the wallet's own first renewal, as before. The Executor sees the amount and time of every receipt at a twin, and for an HD wallet it can link the addresses of one wallet; it can delay a renewal, not spend. An HD wallet's twins are found by `restore()` like its boarding keys', after `watchExecutorContracts` has restored the app's params.

- **`getOwnAddress()` answers the wallet's own Arkade address on every wallet.** Once the Executor watches the receive key, `getAddress()` answers its delegated twin, and only `Wallet` and `ReadonlyWallet` exposed the own address (`arkAddress`): a service-worker or Expo wallet could not read it. `getOwnAddress()` is optional on `IReadonlyWallet` and every SDK wallet implements it. Use it for an address bound to the wallet, such as an LNURL handle's; on an HD wallet it still rotates with the receive key. Against a service worker built before it, the call answers `getAddress()`, which there is still the own address. The Executor manager now reads the operator key from it, so a registration through a service-worker wallet no longer reads the contract rows it is about to write.

- **`@arkade-os/swap` negotiates swaps between two Arkade assets.** `quote()`, `exchange()` and open RFQ bids use a configured pair and require the solver to support `asset-swap-directed-nonce`. The quote must publish the operator's minimum output value for the deposit's sats carrier. The quoted spread is reported in the receive asset's units.

- **Two-asset RFQ swaps can pay a specified recipient.** Set `assetPayment.receiveAddress` on a directed quote or an exact-payout open RFQ. Explicit carrier modes require a BTC deposit.

- **`programFromArtifact` reads 0.1.0 nested arrays and asset group records.** It refused them as `invalid array type 'int[2][3]'` and `unknown type 'AssetGroupOutput'`. A nested array, as a constructor or Arkade Script input or a struct field, flattens outer index first (`grid.1.2`) and binds whole (`{ grid: [[1n, 2n, 3n], [4n, 5n, 6n]] }`) or by those names; `AssetGroupInput` and `AssetGroupOutput` flatten to `type`, `index` and `amount`.

### Bug Fixes

- **Tapscript signature checks refuse encodings that BIP-341 rejects.**
  `verifyTapscriptSignatures`, which checks the server's signatures on
  checkpoint and ark transactions, accepted a 65-byte signature ending in
  `0x00`. It also accepted any signature longer than 65 bytes, verifying only
  its first 64. Consensus rejects both: BIP-341 allows 64 bytes, or 65 ending
  in a sighash type other than default. A transaction carrying either could
  not be broadcast, so the SDK now refuses both.

- **The Executor script cache is capped.** It held one script per contract row, for every wallet in the process and past `dispose()`, and an HD wallet adds a row per receipt. It now keeps the 512 most recently built, first in first out. The set of restored watches already warned about is capped the same way.

### Internal

- **The legacy delegator provider is marked `@deprecated`.** `DelegateProvider`, `RestDelegateProvider`, `DelegateInfo` and `DelegateOptions` talk to the retired delegator; `ExecutorProvider` and `RestExecutorProvider` replace them. Nothing is removed.

## [0.5.14] - 2026-11-25

### Breaking Changes

- **`@arkade-os/swap`: `AssetSwapRepository` is version 6, and a quote is funded at most once.** Version 6 adds the required `createSwapRecordIfAbsent(record)`: it inserts only when no record has that quote id, atomically across every client sharing the store, and resolves `true` only once committed. `accept()` creates the record through it and funds only when it returns `true`, so two runtimes sharing one store can no longer both fund a quote. It also adds `claimSwapFunding(id)`, which atomically flips a record's new `fundingSend` from `"unsent"` to `"claimed"` and resolves `true` only for the caller that flipped it. A second `accept()` of a stored record without a funding txid no longer sends again once its send may have started, because an empty indexer read does not prove the first attempt failed: it adopts a deposit found at the covenant, or returns the swap still `accepted`, and no longer throws `QuoteExpired` for it. A record whose failure provably came before the send started stays `"unsent"`, so a second `accept()` funds it, only after one runtime claims it. The funding constraints and deadline an interrupted acceptance recorded apply to that retry, and a record whose send may have started keeps them without sending again. The drive's startup restore no longer stamps a found deposit onto an unsent record, since that deposit belongs to another swap. An unsent record past its expiry is retired by `accept()` or the drive as cancelled with `{ reason: "send_not_started" }`; when another runtime holds the claim, both answer with the stored record, so the drive stops retrying the claim every poll, and a record written before `fundingSend` existed is never resent. The four built-in repositories implement both methods without a data migration. A custom repository fails to compile until it adds both methods; an untyped one throws before anything is funded. `SwapRecordCommon.fundingNotSubmitted` gains two proofs, `{ reason: "send_refused" }` (see Bug Fixes) and `{ reason: "send_not_started" }`, so narrow on `reason` before reading `validUntil`.

- **Reservation repositories require atomic release.** Version 2 adds required
  `deleteReservationIfMatches(id, expected)`, which must compare and delete in one
  transaction and acknowledge commit. Unsupported JavaScript backends retain
  restored holds but reject acquisition and release before writes. IndexedDB's
  stored schema is unchanged.

### Features

- **`@arkade-os/swap`: a quote says what an asset deposit funds as its carrier.** `Quote.depositCarrierSats` is the sats funded beside an asset give leg: the solver's verified carrier on a negotiated quote, the operator's dust on a feed-priced one. Subtract it from a BTC take for the net proceeds; it is absent when BTC is given.

- **`@arkade-os/swap`: exact BTC payouts and constrained funding.** An asset RFQ can pin the BTC it delivers with `amountOn: "take"`, and an asset deposit quote exposes its verified BTC carrier as `depositCarrierSats`. A wallet-funded `accept()` can name the VTXOs to spend and cap the BTC change fee. An interrupted acceptance keeps these constraints and the earliest recorded funding deadline. Constrained funding always submits with a deadline, the quote's expiry when none is given; a first attempt that misses it cancels the swap.

- **`ExecutorProvider` can register and read the Executor's templates and
  artifacts.** The SDK's Executor client covered only delegations, so a caller
  delegating its own template needed a second client to upload it.
  `RestExecutorProvider` adds `registerArtifact`, `getArtifact`,
  `registerTemplate` and `getTemplate`, optional on the `ExecutorProvider`
  interface so existing implementations still conform. A 404 from these calls
  counts as the Executor's only when its body is the gRPC NOT_FOUND status.
  `ExecutorInfo` reports the service's `encryptionPubkey` when it advertises
  one, validated as a compressed key, so `getInfo()` now refuses a malformed
  one. Executor v0.0.5 takes uploads on its admin port only, and its public
  port answers 403 unless it runs with `EXECUTOR_PUBLIC_REGISTRY=true`.

- **Worker wallets can dispose without clearing ownership records.**
  `ServiceWorkerReadonlyWallet.dispose()` and `ServiceWorkerWallet.dispose()`
  revoke the scoped worker and local proxy while preserving wallet, contract,
  intent and reservation stores. The worker is left as a freshly started one:
  every handler stops, and another page still using the wallet re-initializes
  it on its next request. Disposed proxies cannot automatically reinitialize;
  `clear()` remains the explicit destructive reset. `dispose()` resolves when
  the worker already runs no wallet, and can be called again after a failure.
  A `MessageHandler`'s channel gains `release()`.

### Bug Fixes

- **Published type declarations compile without `skipLibCheck`.** The
  declaration bundler emitted `arkade`'s type-only exports as values once they
  were split across chunks, so twenty of them, `arkade.Program` among them,
  failed a strict consumer; local type aliases at the barrel keep them types. The
  Electrum providers also referenced `ElectrumWS`, whose declarations need
  `ws` types that the SDK does not ship. They now take an `ElectrumSocket`, the
  four methods they call, which `ElectrumWS` still satisfies. Repositories are
  `AsyncDisposable`, so a consumer needs `esnext.disposable` in `lib` (or
  `@types/node`). The dist smoke test now type-checks ESM and CJS consumers
  without `skipLibCheck`.

- **`Ramps.offboardExact` documents what a cosign that failed after signing leaves open.** The error is rethrown and the boarding coins stay held, but an operator that kept the signed transaction can still complete it. A batch offboard cannot spend those coins to conflict with it: arkd refuses an intent with onchain inputs and onchain outputs (`INVALID_INTENT_PROOF`). The README and the method's doc now describe the options, so the caller picks the strategy. The hold's 6-block release is named, and `isCosignFallback`'s doc says `offboardExact` rethrows regardless.

- **`send` refuses an asset recipient below dust instead of burning the asset.** A recipient amount below the wallet's pinned dust is routed to the subdust (`OP_RETURN`) script, which for an asset recipient destroys the asset. `validateRecipients` now throws `Asset recipient amount N is below dust D` before coin selection. A recipient with no amount still defaults to dust, and a BTC-only recipient still takes the subdust script. `arkAssetRail` defaults its carrier to 330 sats, so against an operator whose dust is higher it now refuses where it used to burn the asset; defaulting to the wallet's dust is left for a follow-up.

- **`@arkade-os/swap`: a funding refused as below dust cancels the swap.** The new SDK refusal counts as a refusal before submission, so the swap ends `cancelled` with `send_refused` and its contract retired. If the operator lowered its dust after the wallet was created, a feed quote that gives an asset is refused at funding until the wallet is recreated.

- **`@arkade-os/swap`: a funding refused before submission cancels the swap instead of leaving it pending.** With one funding attempt per quote, a record whose only send was refused would stay `accepted` with no txid for good: `accept()` no longer retries it, and the drive retired only an expired send deadline. When `send` refuses during coin selection (`Insufficient funds`, `Insufficient asset balance`, `Cannot form minimum change`, also as the service-worker client's `Send failed: Error: …`) or with `VtxoReservedError`, the offer is `cancelled` or the corridor swap `failed`, with `fundingNotSubmitted: { reason: "send_refused" }`, and its contract stops being watched, as an expired send deadline already did. Any other funding error still leaves the swap pending.

- **`@arkade-os/swap`: quoted funding never pays change as a fee.** Funding passes `maxChangeFee: 0`, so change below the operator's VTXO minimum that the wallet cannot return is refused before submission, and the swap cancelled as above, instead of being paid as an offchain fee on top of the quote.

- **`@arkade-os/swap`: a feed-priced asset deposit funds the carrier it was priced with.** A feed quote priced the deposit's carrier at 330 sats while funding sent the wallet's dust, so the two disagreed whenever the operator's dust was not 330. The quote now reads the operator's dust live, prices and records it, and funding sends that amount even if the operator's dust changes before `accept()`. An operator reporting a dust of 0, which is how a missing one reads, is refused at `quote()` with an error naming the operator.

- **`@arkade-os/swap`: a feed-priced BTC deposit is priced at the operator's dust where the card charges for the delivered carrier.** A card that sets `charges_delivered_carrier` asks a BTC deposit for the carrier the solver delivers, which is the operator's dust, but the quote priced it at 330 sats because only an asset deposit read the dust. At a dust of 546 the covenant asked for more asset than the solver computes, so the solver never filled and the deposit sat until cancelled; below 330 the trader was overcharged. The quote now reads the operator's dust live for such a card, which makes `quote()` throw `OperatorUnreachable` when the operator is down; a BTC deposit on any other card still reads nothing. The read also now follows the amount check, so a missing amount is reported as that, not as an unreachable operator.

- **`@arkade-os/swap`: a second `accept()` no longer adopts a deposit stamped on another swap.** Identical offers derive one covenant address, and the reconcile that recovers a lost funding txid took the first VTXO at the address whose amount matched. A swap whose send failed ambiguously could therefore adopt the deposit of an identical swap that was already funded and stamped, leaving both records claiming one deposit, so cancelling one spent the other's. The reconcile now skips a txid already stamped on another record at the same address. Two identical records that are both unstamped can still race for one deposit.

- **`@arkade-os/swap`: a feed-priced quote on a CAIP-19 card can be accepted.** `accept()` built the covenant from the card's raw asset ids, which a current registry spells in CAIP-19, and failed with `invalid asset id format, must be hex` before recording anything. It now uses the quote's own legs.

- **`@arkade-os/swap`: `validatePlan` checks dust on a BTC side spelled in CAIP-19.** It recognised BTC only as `btc`, so a plan from a current card, which spells BTC `arkade:bitcoin/slip44:0` or `arkade:mutinynet/slip44:1`, skipped the dust check and passed a BTC side below dust, on the cross-asset payment rail as well.

- **`@arkade-os/swap`: `nostr-tools` is a regular dependency, no longer an optional peer.** The root declarations import its `SimplePool` type for `createNostrTransportFactory(pool?)`, so a consumer type-checking them without having installed the peer could not resolve it. The client still imports `nostr-tools` only once Nostr is used. A consumer pinning a different version now gets the swap package's own copy beside theirs.

- **`@arkade-os/swap`: a resumed `accept()` no longer outlives its stored quote.** The retry checked expiry against the caller's quote object only, which no conflict check covers, so a quote carrying a later `expiresAt` could fund a stored, unfunded record past its expiry. The earlier of the stored and given expiries now applies.

- **A full Executor store no longer pauses every request to that Executor.**
  An Executor at its delegation cap answers `registerDelegation` with gRPC
  `RESOURCE_EXHAUSTED`, which its gateway serves as a 429 without
  `Retry-After`. `RestExecutorProvider` reported that to the shared rate gate
  as a rate limit, so every request to that Executor then waited out the
  default cooldown. A 429 carrying that status is now only an error, and any
  other 429 still pauses the origin.

- **Cached browser wallets open during an operator outage even after an interrupted send.**
  The service worker defers pending-transaction recovery to its background tick.
  Once the operator responds, recovery checks current indexer state and can use
  spent or swept outputs as proof inputs; subdust and exited outputs are left out,
  as neither can carry an ownership proof. New Arkade submissions are refused only
  until one recovery pass has reached the operator — not until every pending
  transaction finalizes, and not when no output could be found to prove ownership
  with. Whatever a pass leaves unfinalized stays flagged for the next startup to
  retry. Until a pass does reach the operator — while it is unreachable, reports
  another network, or answers unusably — sends stay refused and the tick keeps
  retrying, so recovery self-heals once the operator is fixed.
  Recovery is also deferred when the operator becomes unreachable between boot and
  wallet initialization. A recovery that clears the pending flag also lifts the
  block, whichever path ran it.

- **Stale reservation handles cannot delete a restarted wallet's newer hold.**
  Durable release compares the expected outpoints and deletes the matching row
  atomically, then updates memory only after commit.

## [0.5.13] - 2026-11-23

### Breaking Changes

- **An on-chain cosign that reached arkd is no longer followed by a batch settlement.** `Ramps.offboardExact` rethrows an arkd rejection of the signed transaction instead of settling the same amount through a batch, and a 404 or 501 from the cosign endpoint after the signed transaction was posted is reported as `OnchainCosignAmbiguousError`. Operators reporting a version older than v0.9.22 are never sent the signed transaction. With an operator whose version cannot be read and that lacks the endpoint, the first `offboardExact` in a process, and the first after each change of the operator's info (a fee change counts), now fails once and holds its coins until the spend is seen or 6 blocks pass; later calls settle as before.

- **`@arkade-os/swap`: a fee ceiling on a cross-asset swap is refused.** The fee of a cross-asset swap is measured against the solver's own price feed, so `maxFee` or `policy.maxFee` cannot bound it. Setting either on such a swap now throws before anything is funded; same-asset ceilings are unchanged. `policy.maxFee` applies to every call, so a client that sets one for `pay` or `receive` can no longer `exchange` across assets.

- **Inert open-RFQ placeholders are removed.** `SwapPolicy.selectBid`, `RfqAuctionPolicy.freshTransportKey` and `AuctionMarketRef` (a `MarketRef` member) were exported since 0.1.0 but never read or populated. Remove references to them; `openRfq()` and `quoteBid()` replace the auction they reserved, and an auction-closed quote keeps a card `MarketRef` with its `quote.auction` provenance.

- **`@arkade-os/swap`: `asset-swap-v3` is removed.** It never saw use:
  mutinynet had two v3 quotes, both lapsed unfilled, and mainnet none. This
  build no longer derives, cancels or restores a v3 deposit, and reads
  `asset-swap-v3` as an unknown contract version wherever it meets one
  (`createOffer`, `deriveOffer`, `assetSwapContractVersion`, a recorded
  binding). A stored v3 record still lists, and its cancel fails as
  `OfferCovenantMismatchError` before anything is broadcast. `ASSET_SWAP_V3` is
  no longer exported, `ASSET_SWAP_DERIVABLE_VERSIONS` is
  `[asset-swap-directed, asset-swap-v2]`, and `contracts/asset-swap.ark`,
  `contracts/sats-swap.ark` and their artifacts are deleted. The deprecated
  `swapPrograms` export of `@arkade-os/swap/protocol` holds the `asset-swap-v2`
  programs again, as it did before 0.1.8; code that compiled it with v3's
  constructor args now throws (`makerWP` is not bound) rather than deriving
  another address. v3's input-paired `fulfill`, paying `receiver` on the output
  at the spending input's index, survives in the directed covenant,
  `asset-swap-directed`. A newly derived offer stays on `asset-swap-v2`, an
  offer that carries a `swapPkScript` compiles the tree its taker selects, and
  v0 offer rows migrate onto `asset-swap-v2`.

- **`@arkade-os/swap`: the directed covenant is renamed `asset-swap-directed`.**
  0.1.10 shipped it as `asset-swap-v4`. Its contract version id is now
  `asset-swap-directed`, `ASSET_SWAP_V4` is now `ASSET_SWAP_DIRECTED`, and
  `contracts/asset-swap-v4` and `contracts/sats-swap-v4` (`.ark` and `.json`)
  are now `asset-swap-directed` and `sats-swap-directed`. The id is a wire
  value, so a 0.1.10 client negotiating `asset-swap-v4` and a solver on
  `asset-swap-directed` refuse each other. A binding a 0.1.10 client recorded
  under `asset-swap-v4` reads as an unknown contract version: the swap still
  lists, but its cancel fails before anything is broadcast and the record stays
  `pending`, and the restore scan skips its deposit. Deposit addresses are
  unchanged: only names move, and the covenant compiles byte for byte as it did
  in 0.1.10.

- **`@arkade-os/swap`: asset RFQ negotiates only the directed covenant,
  `asset-swap-directed`.** `ASSET_SWAP_CONTRACT_VERSIONS`, what every asset RFQ
  advertises, is now `[asset-swap-directed]`, and
  `SwapPolicy.assetSwapContractVersions` is removed. Before, an asset RFQ
  advertised `asset-swap-v3` then `asset-swap-v2` and fell back to the v2
  baseline. Now a solver that does not negotiate `asset-swap-directed` is
  refused before anything is derived or funded: a quote echoing v3 or v2, or
  naming no `contract_version`, fails, and a bare `unsupported_payload` refusal
  is no longer retried without the list. The deprecated `requestArkadeSwap`
  also advertises the directed covenant alone and loses `contractVersions`. It
  binds the transport's attested responder as the taker, and refuses a
  transport that attests nobody as the `responder` check
  (`QuoteVerificationFailed`) before it creates the offer. It now takes an
  `AttestingRfqTransport` (exported, with `attesting()`, from
  `@arkade-os/swap/advanced`); a plain `RfqTransport` still type-checks but
  attests nobody, so its quotes are refused. v2 deposits stay readable,
  cancellable and restorable, `ASSET_SWAP_V2` stays exported, and public
  (non-RFQ) offers are unchanged on the v2 baseline.

- **`@arkade-os/swap`: `offerHex` is optional on `AssetSwap` and `OfferSwapRecord`.**
  A directed swap keeps its covenant in the new `binding` field instead, as
  hex and decimal strings so the record stays JSON. Code that reads `offerHex`
  as always present must handle a record that has only `binding`. v2 records
  still carry `offerHex`, and nothing rewrites them. The cross-asset
  rail's `RouteResult.swapId`, and the key it documents for `persist`, are now
  the covenant's `swapPkScript` hex rather than its `offerHex`.

- **Service-worker pages and workers must use the same wallet request protocol.** Every wallet operation now carries its captured identity/operator/network binding, including reads used to construct quotes and transactions. Older page/worker combinations fail before wallet access; update both together. `ServiceWorkerWallet` and its readonly variant accept `expectedNetwork` to verify the configured network during bootstrap.
- **A worker `clear()` can be refused.** `ServiceWorkerWallet.clear()` rejects while a settlement or another long-running request from a page is in flight. It also fails without wiping anything if the remaining requests take over 5s to drain; the page then reinitializes before retrying. A logout that clears unconditionally must handle the rejection.

- **Arkade contracts take struct and array params whole.** Constructor bindings now accept nested values by source name; `functions` and `unlock` take one positional argument per source parameter instead of per flattened field. Same-named covenant and leaf inputs remain independent. Flat dotted constructor keys still work, compiled scripts and persisted programs are unchanged, and `ArkadeContract.args` is a flattened, null-prototype copy (as restored contracts already were), so use `Object.hasOwn` rather than `args.hasOwnProperty`. `ArkadeNestedValue` accepts struct interfaces, class instances and arrays, with runtime validation of missing, extra or duplicated fields; empty containers, sparse arrays, cycles and keyless objects such as a `Promise` or `ArrayBuffer` are rejected with the offending argument path.
- **Arkade contract calls group their arguments by witness.** `contract.functions.<name>({ arkadeScript: [...], tapscript: [...] })` replaces the positional call, and programs declare inputs on the segment that uses them (`arkadeScript.inputs`, `tapscript.inputs`) instead of on the function. Widened programs are typed the same way, so a positional call no longer type-checks, and any call other than one such object (or none) is rejected at runtime. `ArkadeUnlocker.args` holds one map per segment. Compiled scripts are unchanged: a stored contract with function-level `inputs` still syncs, but its functions that take arguments fail until the program is re-created with those inputs moved onto its segments.
- **`intentTapLeafScript` is renamed `proofTapLeafScript`.** SDK coins,
  `ArkNote` and `DerivedContractTapscripts` now carry the new key. Code that
  writes the old key keeps working: a coin that sets `intentTapLeafScript` signs
  proofs with that leaf, and a handler that returns it has it moved to the new
  key. A coin literal typed as `ExtendedCoin` and a handler typed as
  `TapscriptDeriving` must add `proofTapLeafScript`.
  Code that reads `intentTapLeafScript` from an SDK coin must move, because the
  key is now `undefined` there. `ArkNote` keeps a deprecated getter. Stored coins
  keep the old key on disk.

- **The checkpoint exit delay floor is the BIP-68 minimum on every network.**
  The per-network floors (24h default, 86016s signet, 4096s mutinynet, 1200s
  regtest) were a second source of truth for a value the operator already
  advertises: `ArkadeInfo.checkpointTapscript` is decoded and its timelock
  used as-is, so the floor only needs to reject a degenerate script. It is now
  512s (the smallest seconds-typed CSV) everywhere; block-typed delays stay
  regtest-only. `DEFAULT_`, `REGTEST_`, `SIGNET_` and
  `MUTINYNET_MIN_CHECKPOINT_EXIT_DELAY_SECONDS` are removed, and so is
  `WalletConfig.minCheckpointExitDelaySeconds` (with its service-worker
  mirror): nothing an operator can encode falls below the new floor, so the
  override had nothing left to lower. With no overrides left, the policy
  object went too: `defaultCheckpointExitDelayPolicy`,
  `resolveCheckpointExitDelayPolicy` and `CheckpointExitDelayPolicy` are
  removed, and `assertValidServerUnrollScript(checkpointTapscript, network,
  advertisedForfeitPubkey?)` takes the pinned network and forfeit key directly.
- **`WalletBalance.intentLocked` is renamed `pendingSettlement`.** The bucket
  holds funds committed to an in-flight intent, which return to `available`
  when it terminates; the new name says what the user is waiting for rather
  than how the wallet enforces it. Same value, same semantics, no alias (see
  `WalletBalance.available` for how the buckets add up). The service-worker
  `GET_BALANCE` payload carries the new key too.
- **`ArkIntent` is renamed `BatchRegistration`, and its fields follow.**
  `IntentFilter` and `IntentPageFilter` take the matching names, and the three
  old type names stay as deprecated aliases. On the record, `intentTxId` is
  `proofTxId`, `intentId` is `registrationId`, and `intentVtxos` is
  `proofInputs`. Filters use `proofTxIds` and `registrationIds`. These fields
  have no alias, so a custom repository must update. Stored data does not
  change, and no migration runs: backends keep their column and key names on
  disk and map them at the repository boundary.

- **`WalletBalance.gated` is renamed `contractLocked`, and `pendingRecovery`
  is renamed `deprecatedSignerLocked`.** Each name now says what holds the
  funds: a contract that generic spending refuses, or a server signer past
  its cutoff. The old names stay as deprecated aliases with the same values,
  and `intentLocked` returns as a deprecated alias of `pendingSettlement`.
  Code that reads a balance keeps working. Code that builds a `WalletBalance`
  itself, such as a test mock, must set the new fields and the aliases. The
  service-worker `GET_BALANCE` payload carries both names. The `"gated"`
  transaction history tag is unchanged.
- **`@arkade-os/swap`: `JSON.stringify` on a `Market` now throws.** The new
  `legs[].limits` hold `bigint`s, as atomic amounts do elsewhere in the client.
  `Quote.market` is unchanged, since a `CardMarketRef` goes into durable records,
  which forbid `bigint`. `Market` is also no longer an alias of `CardMarketRef`
  but a superset: a `Market` can still be used as a ref, but a ref no longer
  assigns to `Market`, and a listed market no longer deep-equals `quote.market`.
- **Custom onchain providers need `getMedianTimePast` to settle seconds-locked
  boarding coins.** Seconds-based boarding expiry is judged on consensus
  median-time-past, not the local clock, and a coin whose expiry cannot be
  established is neither settled nor swept rather than guessed. On a provider
  without the optional `OnchainProvider.getMedianTimePast`, such coins stay
  where they are until it is implemented; block-locked coins and VTXO renewal
  are unaffected. The built-in Esplora and Electrum providers implement it.
- **`hasBoardingTxExpired` judges seconds-based delays on median-time-past.**
  It takes two new optional arguments, `chainTipMedianTime` and
  `confirmationParentMedianTime`, and with a seconds-based timelock returns
  `false` unless both are given; it no longer compares `block_time` with the
  local clock. Block-based delays need only the coin's `block_height` and
  `chainTipHeight`, no longer a `block_time`. Callers on the three-argument
  form must pass the median times, from `OnchainProvider.getMedianTimePast`
  at the confirmation height minus one and at the tip, or seconds-locked
  coins never read as expired.

- **`@arkade-os/swap` drops the `onchain -> arkade` corridor.** The solver no
  longer quotes `onchain:BTC->arkade:BTC`; non-interactive boarding replaces
  it. `client.receive({ via: "onchain" })` and `client.quote()` on that route
  now throw `UnsupportedRoute` once market data loads (with `registryUrl: null`
  and no snapshot they throw `DiscoverySnapshotUnavailable` first), as does
  `quoteViaRfq` called with that route, and a stored `onchain_receive` record no
  longer restores. `@arkade-os/swap/protocol` no longer exports `requestOnchainReceive`,
  `deriveOnchainReceive`, `onchainReceiveRequest`, `ONCHAIN_RECEIVE_PAIR`,
  `onchainReceiveProfile`, `OnchainReceiveProfile`, `OnchainReceiveSwap`,
  `ReceiveLockupSwap` (use `LightningReceiveSwap`), `nextOnchainReceiveAction`,
  `OnchainReceiveAction` or `OnchainReceiveNeedsChainSource`. The manager's
  `refundOnchain` callback and action, the three L1-refund
  `RFQ_CONFIGURATION_REFUSAL` reasons, and the `corridors.onchain.refund`
  override are gone. `assertFundable`'s `onchain.direction` is removed: the
  timelock-order gate always applies.

- **`ContractRepository` moves to v4 and the Realm schema to v6, for contract
  `scope`.** A custom `ContractRepository` must persist and round-trip
  `Contract.scope`, filter on it in `getContractsPage`, and read a row without
  one as its handler's default; the version bump makes a missing
  implementation a compile error rather than a silent gap. The bundled
  repositories do this: SQLite adds a nullable `scope` column on open, and a
  Realm consumer must open at a `schemaVersion` of at least
  `ARK_REALM_SCHEMA_VERSION` (6). Existing rows need no migration.

### Features

- **The web packages move into this repository.** `@arkade-os/wallet-providers`,
  `@arkade-os/sats-connect`, `@arkade-os/sats-connect-react` and `@arkade-os/snap`
  are ported from `arkade-os/packages` and release from here. They take the SDK as
  a peer range or `workspace:^`, so an SDK release does not bump them.
  `@arkade-os/sats-connect` now builds its wallet from `RestOperatorProvider`,
  `RestIndexerProvider` and `EsploraProvider` and pays with `send`, which raises its
  SDK peer floor to 0.5.4. `sendBitcoin` refuses an amount that is not a positive whole
  number of sats. `sendBitcoinAdvanced` is gone: it built and submitted the transaction
  by hand, outside the SDK's coin holds, pending-transaction record and recipient
  operator check. Use `sendBitcoin`, or the SDK's `send({ recipients })` for several
  outputs. `reset()` disposes the SDK wallet, and so does a second `connect()` for the
  wallet it replaces. A `reset()` or `updateConfig()` during the connect prompt makes that
  `connect()` reject instead of publishing a wallet. `SatsConnectIdentity` signs a batch
  one transaction at a time through its `satsConnectRequest` unless constructed with
  `batchSigning`; `ArkadeWallet` sets that only for the default transport with no
  `providerId`. `@arkade-os/checkout` stays
  in `arkade-os/packages`: its server needs durable swap storage, and no mainnet
  solver serves Lightning yet.

- **`@arkade-os/sats-connect-react`: Lightning goes through `@arkade-os/swap`.**
  `payLightningInvoice` and `createLightningInvoice` use the swap client's `pay` and
  `receive({ via: "lightning" })` over an IndexedDB swap store, replacing
  `@arkade-os/boltz-swap`, which this repository no longer ships; the peer
  dependencies trade it for `@arkade-os/swap` and `nostr-tools`. Lightning needs a
  solver listed for the wallet's network in the solver registry: mutinynet lists one,
  mainnet none yet. A received invoice asks the payer for the amount plus the
  solver's fee, `createLightningInvoice`'s `description` and `NetworkConfig.boltzUrl`
  are ignored, and the payment is claimed while the provider stays mounted; a later
  connect resumes the claim before the refund time. A swap store that cannot open sets
  `error`, and a claim that ends after a disconnect no longer reports into the next session.
  The balance takes every figure from one SDK reading, so boarding funds count once and
  `settled`, `preconfirmed` and `recoverable` keep the SDK's meaning. History shows
  outgoing transactions as sends, keeps the SDK's millisecond timestamps and puts
  boarding and exit rows onchain. A send, a paid invoice or an onboarding resolves with
  its result even if the balance refresh after it fails. A paid invoice resolves with an
  empty preimage when the swap record cannot be read back. A disconnect, a network switch
  or an unmount cancels a connect still in progress, even one started in the same tick,
  and ends a pending payment, including one still being funded, as "stopped following"
  rather than failed; the swap stays stored. History read for a connection that has since
  been replaced is dropped. A declined auto-connect is not retried until the provider
  mounts again.

- **Non-interactive boarding through the Executor.** `executorProvider` on
  `Wallet.create` and `ReadonlyWallet.create` (`executorUrl` on the service
  worker and its `INIT_WALLET`, or a `RestExecutorProvider`) makes the wallet
  follow Executor watches. A `Wallet`, and the service-worker wallet, also get a
  `getExecutorManager()`; a `ReadonlyWallet` has none and only follows the
  watches a `Wallet` registered. Everything about the Executor is opt-in: a
  wallet without one behaves as before. `registerBoarding({ renewalWindow, maxFee })`
  registers the wallet's key under the Executor's `boarding` template, exit
  delays defaulting to the operator's; the manager refuses an Executor on
  another network or operator, or one whose single onchain input derives a
  different address, compared without regard to case (it needs Executor
  `v0.0.4` or later), and a
  `renewalWindow` as long as the operator's VTXO expiry, under which every
  renewed coin would be due again at once and pay `maxFee` each batch. It also
  refuses an emulator key other than the network's pinned one, as
  `Arkade.connect` does: with an emulator key of its own, the Executor could
  sign the covenant leaf itself and move the coins with the operator alone. A
  private emulator, or a network with none pinned, is trusted by passing
  `emulatorPubkey` in the registration options. While the watch is active,
  `getBoardingAddress()` answers the delegated boarding address: the Executor
  boards every deposit there into the wallet's renewal contract while the wallet
  is offline. A boarded coin is the wallet's own: it counts, spends and renews
  like any other, migrates off a deprecated operator signer, and incoming-funds
  subscribers hear of it. The VtxoManager leaves its coins to the Executor
  while the renewal watch is live (see the next entry). A restored wallet finds
  it by registering again with
  the same parameters, which returns the existing watch, but only while the
  operator's exit delays and the Executor's keys are unchanged: the address
  derives from them. The registration returns its resolved `params`, which with
  its `keys` restore the watch through `watchExecutorContracts` regardless.
  `getAddress()` does not change. A watch registered without `expiresAt` has no
  deadline of its own, but the Executor (`v0.0.4`) expires one that never
  receives a coin 168 hours after its creation, without reporting it, and
  registering again does not extend an active one. The wallet therefore asks the
  Executor about its live watches at most once a day, reloads included: every
  wallet with an Executor when it starts, and one whose VtxoManager polls also
  while it runs. With `settlementConfig: false` a session that stays open
  refreshes only at its next start. A wallet with no live watch asks neither
  the Executor nor the operator, and a refresh the Executor could not answer is
  retried on the next start. A watch is lost when the Executor answers
  NOT_FOUND, whatever its message; a 404 from a proxy in front of it fails the
  refresh and leaves the watch live. It registers an expired one again, which revives
  the same address, and stops showing one it cannot revive, so it boards those
  deposits itself. Only the keys still in use are revived: the displayed one,
  and the most recently registered other key, whose renewal contract the
  wallet's renewals pay into. An older rotated key's watch that lapses, never
  having held a coin, ends instead, so the refresh does not grow with every
  rotation; the wallet boards a late deposit there itself. A revived watch
  keeps its registration time, so reviving an older one does not move the
  boarding address back to its params. The refresh asks the Executor outside
  the queue that orders boarding rotations, and under a Web Lock of its own
  rather than the boarding poll's: `getNewBoardingAddress()` waits for one
  write at most, not for the whole refresh, and other tabs' polls do not wait
  for it. `dispose()` stops it between watches. A wallet offline for longer
  than that after its last rotation can still show an address nobody watches
  until it is back online. A subscription
  started before
  the registration watches the delegated address too:
  `ContractManagerConfig.onOnchainContractCreated` fires when a new
  onchain-scoped contract is saved, and the wallet re-subscribes on it. A
  callback that throws is logged and does not fail `createContract`. A new
  Executor boarding watch's deposits are stored, and its address watched, as
  soon as `createContract` or `createContracts` returns, best-effort like the
  indexer hydration, rather than at the next `syncOnchain`.

- **Executor renewal delegation: `registerRenewal`, and a VtxoManager that
  defers to a live watch.** The manager gains `registerRenewal({ renewalWindow,
  maxFee })`. Params can change between registrations, for it and for
  `registerBoarding`: new params register a new watch beside the old one, which
  stays live and keeps covering the coins already at its contract. Each watch
  row records when it was last registered (`delegationRegisteredAt`), and the
  boarding address follows the most recent, so an app that rolls back a release
  gets its earlier address back. A boarding watch pays into the renewal contract
  of its own params, so while the wallet has any live renewal watch under the
  current operator, `registerBoarding` registers renewal under the new params
  too, as a rotation does for the new key. That is best-effort: a failure is
  logged and never undoes the boarding watch, and `registerRenewal` retries it.
  `registerRenewal` registers the displayed boarding
  key under the params it is given, first, and throws at once if that fails. It
  then registers each live boarding watch under the current operator, under
  that watch's own params, so the deposits an HD wallet boarded at earlier
  rotated keys, and at earlier params, are covered too. A watch under another
  emulator key than the Executor's, or with a window no longer shorter than the
  operator's VTXO expiry, cannot be registered: it is skipped with a warning,
  and the wallet renews its coins itself. Like boarding it is idempotent, so
  apps call it at startup. A call the stored watches already cover (each key's
  newest live watch, under the same params) asks the Executor nothing, and its
  result has no `delegation`; otherwise each key costs one Executor call. It tries all of
  the others before throwing and names the keys that failed, so a retry covers
  the rest. A boarding rotation extends the new key with both watches while a
  live renewal watch exists. While a renewal watch is live, the VtxoManager
  leaves the coins at its renewal contract to the Executor, which renews them in
  place while the wallet is offline. It renews them itself again — the fallback — inside half the
  `renewalWindow` before expiry, and always for a recoverable, subdust or
  `maxFee + dust`-or-less coin, which the Executor cannot renew. `renewVtxos()`
  skips the delegated coins too, including a manual call; `settle()` still moves
  them when the user asks. A send's change returns to the live renewal contract
  of its first delegated input, so it stays covered. The wallet's own renewals,
  from `renewVtxos()` and the periodic settle (with the deposits that settle
  boards), pay into the newest live renewal contract under the current
  operator: a coin received at `getAddress()` is covered from its first renewal
  on, and until then the wallet renews it itself. On an HD wallet a contract
  the displayed boarding key does not own comes first, since a coin at that
  key's contract rotates the boarding address. Both stay at the wallet's own
  address for `maxFee + dust` or less, when a renewed coin carries assets, and
  when the watches cannot be read. A renewal that spends a coin at a live
  renewal contract also pays to the wallet's own address, the fallback
  included: the Executor missed that coin, and paying it back there would only
  repeat the miss. Under an Executor that keeps failing, a coin therefore
  alternates: one fallback renewal out, one ordinary renewal back in, so half
  its renewals are late where every one would have been. A wallet with no
  Executor watches pays one repository read for all this, in a send and in a
  renewal pass, and makes no operator or identity-key lookup. A watch's script
  is built once per process, so these reads stay cheap as an HD wallet keeps
  rotating keys.

- **Deposits waiting for the Executor are the wallet's boarding coins.** A
  deposit at a delegated boarding address shows in `getBoardingUtxos`,
  `getStoredBoardingUtxos`, `getBoardingAddresses` and the live and stored
  boarding balances before the Executor boards it: the boarding contract is
  `onchain`-scoped, so the onchain sync stores its coins. While its watch is
  active and unexpired, `settle()`, the periodic settle and `sendOnchain`
  without named inputs leave it to the Executor; once the watch ends, the wallet
  boards or cosigns it itself through the owner's forfeit leaf. Either way, one
  still unboarded near its cosign cut-off is renewed by the automatic cosign
  sweep, and the boarding sweep exits it after its CSV; both send to the
  wallet's own boarding address, never back to the delegated one.

- **An HD wallet gives each boarding key its own Executor watch.** A watch
  derives from its owner key, so one registered under the identity key would
  have kept one delegated boarding address for every deposit, linking them
  all onchain. `registerBoarding` now registers the key of the displayed
  boarding address. When the address rotates, through `getNewBoardingAddress()`,
  a settle that boards a deposit, or a coin the Executor boards into the
  displayed key's renewal contract, the wallet registers the newest live
  watch's parameters again for the new key. After a settle that happens in the
  background, so the settle never waits on the Executor or holds the
  transaction lock for it; until the new watch is registered the old delegated
  address stays displayed, still watched, so a deposit there is still boarded.
  `getNewBoardingAddress()` waits for the registration, so it now depends on
  the network. A `RestExecutorProvider` registration request, and a refresh's
  status read, stop after 30 seconds where the runtime has `AbortSignal`; a
  custom provider must honor the `signal` it is passed
  (`ExecutorProvider.registerDelegation` and `getDelegation` take it as an
  optional argument). Repeating a registration is safe, as the service returns
  the existing watch. A coin already there when the wallet starts, boarded
  while it was offline, raises no event, and a lazy start writes it only
  during its background boot, so
  once that boot has finished the wallet looks for one, spent or not, and
  rotates too. If a registration fails or times out, `getBoardingAddress()` and
  `getNewBoardingAddress()` show the new key's own address, which the wallet
  boards once online, rather than reuse the old one. Rows of a rotated key
  carry its `signingDescriptor`, and the signer router routes `executor` inputs
  by it. `restore()` scans HD indices for the delegations of the persisted
  Executor contracts, as far as its `gapLimit` of consecutive unused indices
  reaches, so calling `watchExecutorContracts` before it also finds the watches
  of rotated keys. A static wallet keeps its one watch.
  `getNewAddresses({ types: ["boarding"] })` registers no watch: its side
  address is the wallet's own, and a deposit there waits for the wallet's own
  settle.

- **The Executor's delegated contracts are a built-in contract type.**
  `ExecutorContractHandler` (`type: "executor"`) derives the renewal and
  boarding contracts of the Executor's default templates from the owner key, the
  `DelegationParams` and the Executor's keys, so a restored wallet finds its
  delegated coins without the service. It offers the owner's forfeit and exit
  paths, never the emulator-enforced leaf the Executor spends with, and counts
  as generic spending: coins the Executor boards are the wallet's own. The
  onchain cosign preflight reads its exit delay, so an unrolled delegated coin
  spends through `sendOnchain` and `cosignOnchainTx`. The bundled templates and
  their artifacts live under `script/executor/`, in the `template/v1` format the
  Executor ships from its template/v1 release on: a `proof` type with the
  schedule under `delegation`. An Executor still on the earlier documents lists
  other template ids, and `defaultTemplates()` refuses it. `DefaultVtxo.Script`
  takes extra leaves after forfeit and exit.

- **`@arkade-os/swap`: Open offers for directed asset payments.** `openRfq()` supports receiver-exact BTC-to-asset payments. The public request carries the pair and amount. Only the selected bidder receives the recipient in the directed quote request.

- **`@arkade-os/swap`: select a solver for one quote.** Pass a `solverId` from
  `client.candidates()` to `client.quote(input, { solverId })`. An unavailable
  or paused solver is refused before negotiation, and a selected solver's
  failure returns to the caller without contacting another solver. Automatic
  routing preferences still apply to subsequent quotes.

- **`@arkade-os/swap`: opt-in solver priority and quote failover.** With
  `policy.solverRouting`, a direction's solvers are ordered by saved priority,
  completed usage (`completedSolverUsage`) or amount-aware advertised cost, after
  an optional `preferFirst` solver; paused solvers are left out.
  `client.candidates()` returns that order without negotiating. When a solver
  fails for a reason local to it (no reply, relay outage, invalid or expired
  quote, unavailable feed, unsupported amount), `quote()` tries the next one and
  throws `SolverRoutesUnavailable` once all have failed. Two consecutive
  failures move a solver behind healthy ones for a minute, doubling up to
  fifteen; a verified quote or thirty quiet minutes reset it
  (`createSolverHealth`, in memory unless storage is passed). Failover ends at
  the quote: issued quotes and accepted swaps keep their solver, and an explicit
  `selectMarket` turns it off. Without `solverRouting` the client behaves as
  before, except that nostr transport failures now throw `SolverUnavailable`
  (`RelayUnavailable` extends it) and mismatched replies `SolverResponseInvalid`.

- **Open RFQ discovers signed solver offers before selection.** The swap client broadcasts only canonical pair and atomic size, collects sealed exact-amount bids on the current version-1 wire, then verifies a chosen bidder through the existing directed quote and acceptance path. Routing pauses and registry policies still apply; selection never fails over or silently accepts worse terms. An onchain send with a fixed take amount broadcasts the claim-fee-inclusive amount its directed quote asks, and its offers report what the recipient nets. Auction funding dispatch deadlines survive reloads, while funded-swap reconciliation and recovery remain available after expiry. Collection keeps the best 64 bids within a fixed budget of 256 authenticated-reply decryptions. Returned offers are rechecked for expiry, and a received bid proves a relay carried the request even when its acknowledgement stalls or fails. Existing directed requests are unchanged. Open pairs join their two CAIP-19 legs with `->`, the separator directed pairs use.

- **`@arkade-os/swap`: the drive cancels a directed deposit its quote let lapse.**
  Only the quoting solver can fill an `asset-swap-directed` deposit, and it fills
  nothing past `valid_until`, so once 60 seconds beyond it have passed with the
  deposit unspent, a running drive cancels it through the usual `cancelling` to
  `cancelled` path, retrying on each pass until it lands. A cancel that loses to
  a late fill resolves as `filled`. A `readonly` drive, or a `manual` one before
  `start()`, does nothing; v2 deposits, and records rebuilt from the chain
  (whose deadline is not known), are left for the user to cancel.

- **`@arkade-os/swap`: the restore scan takes its deposits from pluggable sources.**
  `restoreAssetSwaps` accepts `sources`, each an `OfferRecoverySource` that answers
  candidate funding txids with bindings, and marks the ones it rules out. The
  default is `[packetRecoverySource(indexer)]`, the funding tx's own `0x03`
  packet, so a restore with no sources passed finds what it found before. Answers
  merge by funding txid, first source first, and a source that throws is skipped.
  A source's binding is proven by the deposit at its script, and nothing else it
  sends is trusted: packet bytes are kept only if they encode exactly that
  covenant, an answer whose packet or binding does not hold up is dropped for
  the next source or a later scan, and a binding sent without bytes has them
  derived from it.
  One case now scans differently: a funding whose `0x03` packet is present but
  does not decode is left unscanned, so a later build gets a second look, rather
  than marked answered for good. A funding with no packet, or another packet
  type, is still marked scanned.

- **`@arkade-os/swap`: `accept(quote, { attachOfferPacket: false })` funds an offer
  without its packet.** The funding then shows only a payment to a taproot
  output, and the terms stay off-chain until the deposit is spent. The packet
  is also how a wallet restored from its seed alone finds an unfilled deposit,
  so the default stays `true`, and a record funded without it is not found by a
  seed-only restore. The choice is written on the record before funding, so a
  resumed funding makes the same one. Unset, the funding is unchanged.

- **`@arkade-os/swap`: asset quotes fund the directed covenant,
  `asset-swap-directed`.** An asset quote advertises it alone (see Breaking
  Changes). The client derives the covenant with the quote's `solver_pubkey`
  as the taker, after checking that key is the responder the transport
  attested; a mismatch is refused as the `responder` check, before anything is
  derived. Accepting a quote records the covenant as its binding, with no
  `offerHex`.

- **`@arkade-os/swap`: a swap record can hold its covenant as a binding.** Every
  reader takes either form: the store and the drive list a record with either,
  legacy adoption accepts either, and cancel with its fill-race reconciliation,
  the spend watcher, coverage restore and the restore scan's reopen all rebuild
  from the binding when one is there. The drive re-reads a funded record's
  deposit through its binding, so a deposit funded with no packet still learns
  of a fill or cancel that landed while no client ran. A resumed funding
  attaches the packet the binding encodes. The restore scan records a directed
  deposit's packet as a binding. `deriveOffer` takes a `taker` and returns the
  covenant as
  `offerBinding`. A build with this change can read, cancel and restore a
  directed deposit.

- **`@arkade-os/swap`: offers rebuild from a structured binding, no TLV needed.**
  `OfferBinding` holds everything that compiles an offer covenant, its version
  included, so nothing is trial-compiled. `bindingProgram`, `bindingFromOffer`
  and `offerFromBinding` convert between it and an `Offer`; on a v2 offer both
  directions reproduce the pinned scripts byte for byte. `cancelOffer`,
  `prepareOfferCancel`, `fillOffer`, `buildOfferFillPlan`, `classifySpend` and
  `classifyDepositSpend` take a binding where they took the offer hex or a
  decoded `Offer`; the result is the same spend either way. A binding pins its
  own operator key, and `swapAddress`, when passed beside one, must be the
  address it compiles to.

- **`@arkade-os/swap`: offer TLV record `0x04` carries the taker.** `Offer.taker`
  is the x-only solver key a directed offer binds, emitted after the maker key
  (`0x07`) and before the emulator key (`0x08`); `encodeOffer` and
  `decodeOffer` refuse any other width than 32 bytes. A taker selects the
  `asset-swap-directed` tree and nothing else: an offer without one never
  compiles it, an offer with one never compiles v2, and a funded script neither
  reproduces still fails with the existing mismatch diagnosis. Decoders from
  before this release refuse the record (`unknown TLV type: 0x4`), as the strict
  codec intends, so an older taker reads a directed funding as no swap at all.

- **`@arkade-os/swap`: the directed asset-swap covenant, `asset-swap-directed`.**
  Its `fulfill` leaf adds the quoting solver's `taker` key to the server and
  emulator, so only that solver can complete a funded deposit; `cancel` and
  `exit` need no solver. `ASSET_SWAP_DIRECTED` names it, and
  `contracts/asset-swap-directed.ark` and `contracts/sats-swap-directed.ark` hold
  its source. `ASSET_SWAP_DERIVABLE_VERSIONS` lists every version this build
  derives (`asset-swap-directed`, `asset-swap-v2`);
  `ASSET_SWAP_CONTRACT_VERSIONS`, what an asset RFQ advertises, is the directed
  covenant alone. It refuses to compile without a taker, and v2 refuses one.

- **`@arkade-os/swap/rfq-contract` exports shared RFQ wire constants.** Solvers
  can import the negotiation field names, refusal code, and asset contract IDs
  without loading the client or contract builders. Existing `/protocol` exports
  keep their names and values.

- **The indexer can tell SDK callers apart.** `RestIndexerProvider` and
  `ExpoIndexerProvider` send `X-SDK-VERSION` on REST calls and subscriptions
  from runtimes with no page or worker origin, such as Node and React Native.
  Browsers and workers send nothing new: a custom header there needs a CORS
  preflight an indexer on its own origin may refuse. `X-Build-Version` stays
  arkd-only.

- **`@arkade-os/swap`: asset RFQ negotiates the contract version.**
  `requestArkadeSwap` and the `SwapClient` asset quote send `contract_versions`
  (`ASSET_SWAP_CONTRACT_VERSIONS`); the quote's `contract_version` picks the
  tree the offer is derived on. A choice outside the advertised list, a quote
  naming none, or a version this build cannot derive, is refused before funding.

- **Arkade Cash status, claim correlation, and activity through service-worker wallets.** Add public voucher issue/status records, expose create, inspect, and claim operations alongside existing wallet primitives, and resolve their funding and sweep transactions into arkade-cash activities without exposing bearer tokens. Records and status reports list `issues` and `claims` as `{ txid, amount }` (`ArkadeCashTx`), so a voucher's share of a shared funding transaction or a multi-sweep claim is exact. `ArkadeCashClaimResult.claims` has the same shape and includes sweeps finalized from previously pending claims. `addArkadeCashRecord` merges into an existing record through the exported `mergeArkadeCashRecord` (transactions unioned by txid, a claim outranks an issue), so a worker's recovery record no longer overwrites the page's record for the same voucher. Recording a recovered voucher's settlement runs inside the serialized wallet-state update, so concurrent recoveries keep each other's records and a failed state read can no longer wipe them. Issuing and reclaiming one voucher resolve to two activities (`arkade-cash:<id>:issued` and `:claimed`) instead of collapsing into one. An issue correlates only with a sent row and a claim only with a received row, so the same txid in a history of the other direction (a claimer's received funding row, an issuer's sent fee row) is never labelled. A claim recorded under a batch commitment, as a recovery settlement is, correlates only with the received row of exactly its amount, and boarding rows never correlate, so the other rows of that round are neither counted into the claim nor labelled "Cash claimed". Status reports list a coin spent by a batch settlement as a claim under the settlement's commitment txid, so an issuer sees the claim of a recovered voucher too; the amount is the coin's value before intent fees. Through a service worker, `create` and `claim` run with no message deadline on either side, so a slow multi-sweep claim or funded create still returns its result instead of a timeout. A funded-but-failed `create` rejects on the page with a real `ArkadeCashCreateError` whose `.cash` holds the recovery token, exactly as an in-process `Wallet.createCash` does.

- **Export the SDK's boarding expiry classification.** `classifyBoardingExpiry`, `decodeBoardingExit` and `BoardingExpiry` let backend integrations reuse the existing median-time-aware classification instead of copying it.

- **Worker reservations survive a closed tab and a restarted worker.** `ServiceWorkerWallet.reserveVtxos(outpoints, reservationId)` commits an external hold before acknowledging it, and restores every hold before automatic spending starts. Reusing the operation id resumes the same inputs; the owning application releases it only after establishing settlement or non-submission. A handle releases its id only while the id still names the handle's inputs, so a stale handle from an earlier resume leaves a newer hold under the same id alone, and editing a handle's returned `outpoints` cannot stop its release. Acquiring and releasing a hold never waits for an in-progress settlement, and a hold refuses inputs an SDK spend is already submitting, `buildAndSubmitOffchainTx` included. SDK sends and settlements refuse persistently held inputs, including explicit selections, so recovery and deprecated-signer migration leave held VTXOs out instead of failing. The direct wallet's synchronous `reserveVtxos(outpoints)` stays local and keeps its holder bypass; passing a reservation id makes the hold durable when `StorageConfig.vtxoReservationRepository` is configured, so a plugin gets the same guarantee from either wallet. The worker uses an IndexedDB store scoped to wallet identity and operator URL. Clearing the wallet drops its durable holds, and stored holds that overlap restore with a warning instead of failing startup: an outpoint they share stays held until every hold naming it is released. `ContractManager.reconcilePendingBatchRegistrations()` retries recovery through the wallet's active-settlement guard.

- **Export `TreeSignerSession` for custom identities.** External `Identity`
  implementations can use the existing session without an internal SDK import.
  Class and factory TSDoc cover key isolation and nonce/session lifetime.

- **`waitForIncomingFunds` takes a `NotifiesIncomingFunds` capability instead
  of the `Wallet` class.** The new exported interface declares only
  `notifyIncomingFunds`, so a readonly wallet or a test double satisfies the
  helper. Type-level only, non-breaking.

- **`PrfUnavailable` says why.** Its new `reason` is `"unsupported"` when PRF
  was reported off (`enabled: false`) as the passkey was made, or there is no
  WebAuthn; `"unknown"` when the browser returned no PRF output at all, so
  another browser may still get a secret from it; `"no-secret"` when a use
  returned no PRF secret,
  `"secret-changed"` when the next use gave another one, `"malformed"` when the
  secret was not 32 usable bytes, and `"unconfirmed"` on `PasskeyUnconfirmed`.
  Only `"unsupported"` means the passkey never gives a key. An app that falls
  back to another scheme for a passkey with a `credentialId` should do so only
  for that reason: after the others the same passkey may still derive words
  elsewhere, and a passkey login there would open a different wallet. The type
  is exported as `PrfUnavailableReason`; a `PrfUnavailable` built without one
  has no `reason`. Non-breaking.

### Bug Fixes

- **A batch tree must spend the commitment's batch output.** Before the wallet signs the tree, a forfeit or a boarding input, `validateVtxoTxGraph` now requires output 0 of the commitment transaction to pay the tree root's aggregated cosigner key, every internal output to pay its child's key as a taproot output, and the root to name its cosigners.

- **Boarding inputs in a commitment transaction are signed with the default sighash**, whatever sighash type the operator's PSBT declares, as forfeits already were.

- **`arkServerPublicKey` and `ServiceWorkerWallet`'s `arkServer.publicKey` are marked deprecated.** Neither has been read since the signer key moved to the operator's info, which may rotate it.

- **A negative or non-integer relative timelock is rejected** instead of encoding a different or unspendable CSV. `Wallet.create` now fails against an operator that advertises one as its exit delay.

- **`OnchainWallet.bumpP2A` funds the fee child from confirmed coins first**, falling back to unconfirmed ones only when confirmed coins cannot cover the fee, as a TRUC child relays only on confirmed fee inputs. Coin selection for both P2A bumps now prices the fee at the number of inputs it selects and keeps the change above dust, and refuses a child over TRUC's 1000 vB limit instead of building one that cannot relay. A child refused at that limit is not retried on unconfirmed coins.

- **ArkadeCash claims check the operator's signatures.** `claimCash` verifies the operator's signatures on the sweep, as sends do, so a sweep the operator did not co-sign is reported as failed.

- **`@arkade-os/swap`: a solver's asset carrier is capped at the operator's dust.** A quote whose `carrier_sats` exceeds the operator's dust (at least 330 sats) is refused before anything is registered or funded, and a carrier the payout does not return now counts as fee.

- **`@arkade-os/swap`: Preserve the deadline for plain asset payments.** A directed quote without carrier terms is usable until the solver's deadline. Quotes with carrier terms still reserve their settlement window.

- **`@arkade-os/swap`: open-RFQ bids survive clock skew.** `collectOpenRfqBids`
  subscribed from the client's clock and dropped any bid stamped before the
  open, so a client a second or two ahead of the solver received no bids at
  all. Bid stamps are now trusted within 30 seconds either way; the bid's `e`
  tag still binds it to this open.

- **`@arkade-os/swap`: an offer swap record names its covenant.** `OfferSwapRecord`
  now requires `offerHex`, `binding`, or both (the new `OfferCovenant` type), so
  code that builds a record with neither no longer compiles. The restore scan
  refuses to build one. A stored record with neither is still read, and it fails
  on its own when something needs its covenant, never the whole collection.

- **`@arkade-os/swap` depends on the published `@arkade-os/solver-discovery`
  0.4.0.** Its want amount rounds in the solver's favour at both steps: the
  conversion floors to a whole atomic unit, then the conceded bps share rounds
  up. One combined division could land a unit above what the solver pays, and
  the solver refused it. A feed-priced amount can now be one atomic unit lower.

- **Indexer reads return every page.** arkd serves at most 100 rows per page whatever size is requested, while the readers asked for 500 and treated any shorter page as the last one. Wallet syncs, exit-data collection, HD script discovery and the Expo contract poll therefore kept only the first 100 matches per query. Every indexer page walk now follows the server's `next` cursor, ends when the cursor stops advancing, and throws after 1000 pages.

- **Esplora address history includes older transactions.** `getTransactions` read only `/address/:address/txs`, which holds the newest page. It now follows `/txs/chain/:last_seen` for the rest, and keeps the first page when an explorer has no such route. `getRawTransaction` bytes must hash to the requested txid, and `getCoins` validates amounts and output indices.

- **Pending-transaction recovery and `Arkade.connect` validate the operator's checkpoint script**, as wallet creation and signer rotation already do. `Arkade.connect` also checks the script's key against the forfeit key when the operator advertises one.

- **Pending-transaction recovery co-signs a checkpoint only for a fully signed ark tx.** Before signing, `finalizePendingTxs` requires the operator's `finalArkTx` to hash to the pending txid, to spend exactly the locally rebuilt checkpoints, and to carry a valid signature from every key of each checkpoint's leaf. arkd only accepts fully signed ark txs, so honest pending entries pass; an entry that fails is skipped and retried on the next start.

- **Server signatures on submitted transactions are verified against the wallet's own prevouts**, not the copies in the server's response. Emulator submissions must also return the checkpoints that were submitted, and a tree signer session can no longer be initialized twice.

- **Untrusted encodings are parsed within bounds.** A batch tree that reaches a transaction twice is rejected before it is expanded, and its roots are found in one pass. CLTV leaves refuse a locktime that does not fit in 32 bits. Artifact layouts have a size budget. Asset metadata lists over 1000 entries and varints over 64 bits are rejected, as arkd rejects them.

- **BIP21 ignores an `address` query parameter**; the destination is the URI path.

- **Provider fee rates are capped at 1000 sat/vB** for on-chain sends, boarding and on-chain sweeps, unilateral exits and their fee bumps, and floored at 1 sat/vB everywhere. An explicit `feeRate` argument is used as given.

- **Delegation refuses a negative delegate fee or one above 10% of the delegated amount.**

- **`ElectrumOnchainProvider` fixes.** An unknown txid now reads as not found rather than unconfirmed, so unilateral exit broadcasts instead of waiting forever. Chain time fails when the median-time-past headers cannot be read instead of falling back to the tip's own timestamp, and a confirmation whose header is not yet indexed reads as unconfirmed. Fetched transactions must hash to the requested txid. `listunspent` amounts and indices are validated. Every history candidate, a lone one included, must spend the output before it is reported as its spender, whatever its version or the scripts its outputs pay. Status notifications for the same script are coalesced, and a known transaction whose confirmation height changes is reported again.

- **`@arkade-os/swap`: amount and HTLC checks.** Quotes, claims and stored receive swaps with a non-positive amount are refused before the preimage is published. On-chain HTLC tracking reads the spend of the recorded funding outpoint even when other outputs sit at the script, and a claim of an RBF-replaced funding re-records the outpoint it spends. A confirmed output is claimed ahead of a larger unconfirmed one, so a solver cannot stall the claim past its refund locktime by paying the script an output that never confirms. Refund locktimes must fit in 32 bits.

- **`@arkade-os/swap`: a directed RFQ reply must be signed by the solver it was
  addressed to.** The Nostr transport now drops any reply whose author is not
  the solver's key, or whose event signature does not verify, whichever pool
  delivered it. Before, it relied on the default pool's own checks, so a caller
  passing a pool that verifies nothing could have the client's echoed request
  accepted as the solver's answer.

- **`@arkade-os/swap`: an asset RFQ quote prices a carrier-charging card in
  either direction.** A market declaring `charges_delivered_carrier` refuses to
  plan without `carrierSats`, but the negotiated asset path passed it only when
  the client gave the asset — so every BTC-to-asset quote on such a card threw
  "this market charges for the delivered carrier" out of the reference plan,
  after the RFQ had already gone out. The plan is now always given a carrier
  (`ASSET_CARRIER_SATS` where the solver publishes none of its own, as the
  feed-priced path already did). What the trader funds is unchanged: the quote's
  fee and the swap record still carry a carrier only for an asset deposit, so a
  BTC deposit is still funded as plain sats.

- **Retained service-worker proxies cannot read or spend a replacement wallet.** Wallet requests and contract-event subscriptions retain their original wallet binding. Requests capture their wallet, providers and repository before awaiting, and disposal drains admitted operations for up to 5s before closing their storage; settlements and other long-running operations are not waited for, so a re-init during a batch round is not blocked. Initialization separately drains its finite writes and finalization while pending subscription setup remains revocable; clearing revokes callbacks before draining. Reservation requests also verify the original network without changing durable hold namespaces, and timeout settings and settlement events still follow the original operation.

- **Worker reservations stay bound to their wallet after reinitialization.** Acquire and release requests carry the original identity/operator namespace and use scoped request names, so a retained handle cannot release another wallet's operation with the same id and older workers reject the request before mutation. Callers must persist a stable reservation id before acquiring, allowing reply loss to recover through that id after restart. Public batch-registration reconciliation is also drained by `ContractManager.dispose()`, so its pending repository writes finish before a replacement wallet starts.

- **Settlement refuses registration when its initial recovery proof cannot be saved.** With an intent repository configured, the first journal write is required before contacting the operator. A retry of an ambiguous proof retains its existing lock, while a previously terminal proof starts a fresh locked lifecycle. Later persistence errors still cannot cancel a completed batch.

- **Spending stops when intent locks cannot be read.** Coin selection, explicit sends, settlements and durable reservation acquisition propagate a configured intent repository's read failure instead of treating it as an empty lock set. Explicit spending also refuses inputs held by another pending registration. Balance display retains its best-effort fallback.

- **`ContractWatcher` no longer reconnects hard enough to hold a client over a
  rate limit.** Against a server or CDN refusing the subscription stream, the
  watcher retried every 5 seconds forever, with no jitter, and reset its ladder
  on every accepted connection — so a server that accepted and immediately
  dropped kept it at the 1-second base delay, and every client dropped by one
  restart came back in the same instant. Each attempt also emits
  `connection_reset`, which wallets read as "resync now", so the retries
  multiplied into app-wide syncs. The delay is now jittered (equal jitter) and
  capped at 60 seconds, the attempt counter resets only once a connection has
  stayed up for 30 seconds (or the cap, if lower) and was not a refused open, and a `429`/`503` that carries `Retry-After` is
  waited out (clamped to the rate gate's own 60-second ceiling), then spread
  over half that again so the refused clients don't return together. Recovery after
  a brief restart is unchanged in practice: the first retries are still
  sub-second, and the 20-second failsafe poll, not the ladder, is what bounds
  it. `maxReconnectAttempts` keeps counting consecutive failures, and every
  config override still applies.

- **Esplora failures carry their HTTP status and `Retry-After`.** Every non-2xx
  response from `EsploraProvider` threw a bare `Error` built from
  `response.statusText`, which HTTP/2 leaves empty — so a caller got
  "Failed to fetch UTXOs: " and could not tell a `429` from a `500`, let alone
  back off for as long as the server asked. These now throw the new exported
  `HttpResponseError`, carrying `status` and the parsed `retryAfterMs`, with the
  status added to the message and the existing prefix kept so string matching
  still works. `getTxStatus`'s first request previously threw the bare
  `statusText` with no prefix at all; it now reads
  `Failed to get transaction <txid>: …`. A refused SSE stream carries its status
  the same way, through the `error` event to the `EventSourceError` the watcher
  backs off on; on `ExpoIndexerProvider` the stream throws the `HttpResponseError`
  itself, now reading `Unexpected status when fetching SSE stream: … (<status>)`.
  A body that fails to cancel no longer masks the error in `getFeeRate`.

- **Wallets restored without a delegator now find coins held at Arkade's retired delegator contracts.** A `delegate` contract commits to the delegator's key, and discovery derived those scripts only from a configured, reachable `delegateProvider`, so once the Executor replaced the delegator, a restore or a new device missed every coin still sitting at one. The SDK now pins Arkade's delegator keys per network (bitcoin, mutinynet) and adds them to the boot baseline, the `restore()` scan and the HD look-ahead band whenever the wallet's operator is Arkade's (its current or a deprecated signer matches) and the wallet has an Executor (`executorProvider` or `executorUrl`). Discovery only: no receive address is ever minted on a retired key, and wallets on any other operator, or without an Executor, see no change. The coins spend through their forfeit leaf, so no delegator is needed to send or renew them. Apps passing Arkade's `delegateUrl` only to keep these coins visible can drop it once they configure the Executor.

- **A malformed explorer history no longer leaves the address watch's baseline as an unhandled rejection.** The baseline guarded the history fetch but not the loop that keys its entries, so an entry without `status` threw `Cannot read properties of undefined (reading 'block_time')` out of a floating promise. Seeding now sits inside the same failure handling as the fetch, so a bad response takes the existing "first poll pass establishes the baseline" fallback.

- **An onchain send keeps bumping its L1 claim past other outputs at the HTLC
  address.** `classifyOnchainHtlc` judged the phase by the largest output at
  the script, so an output paid there after the claim (even an unconfirmed
  one) hid the spent fill: the claim was never fee-bumped or re-published, and
  a claim stuck past `htlcLocktime` could be replaced by the solver's refund
  after `P` was public. It now reads the recorded funding's spend first, and
  `RfqSwapManager` pins `funding` to the outpoint its claim spent rather than
  the first output it saw, which a replaced fill left stale. A claim re-published
  after its fill vanished moves to another output only if that output pays the
  agreed amount. An outspend lookup refused for a funding the backend no longer
  knows reads as unspent; when the history check behind that also fails, the
  outspend's own error is reported.

- **`waitForIncomingFunds` no longer hangs when the subscription
  breaks.** The helper calls the unsubscribe function that the caller's
  `notifyIncomingFunds` returns. When that function threw after the funds
  arrived, the promise was left pending forever, past its timeout and with its
  abort listener already removed. Teardown now runs inside a guard, so the
  promise still settles with the funds. A `notifyIncomingFunds` that throws
  synchronously, before it returns its promise, is routed through the same
  cancel path, so the timeout timer and the abort listener are cleared instead
  of leaking. No breaking change.

- **`@arkade-os/swap`: a claim arkd accepted but never finalized is finalized
  before the swap settles.** On the two-step path (`oneShotSubmit: false`, or an
  operator without one-shot), a claim whose finalize was lost has still
  published `P`: the solver can settle the payer with it, while the trader's
  sats do not exist until the claim is finalized, and only the trader can
  finalize it. A Lightning receive leg read that `P` as `settled` and never
  retried the finalize. `createSwapClient` now finalizes its own pending claim
  whenever the lockup holds one (the lockup's `pendingOnly` outputs, checkpoints
  rebuilt from the claim leaf under the operator's current or a deprecated key,
  the server's signatures carried over from the indexer's copy); a failed
  finalize ends the pass and is retried, so no deadline closes the swap first.
  The claim is recorded as the swap's `claimTxid` before the finalize is sent,
  so a lost response cannot put the rest of the lockup back behind
  the value gate. A pending spend that is not ours is left to its submitter, and
  counts as `P` being public only if it reveals `P`. `onchain_receive` is left as it was: its
  trader also holds the L1 refund, which finalizing could double.
  `RfqSwapManagerCallbacks` gains optional `pendingClaims` (keyless) and
  `finalizeClaim`; without both the manager settles as before.
  `readLockupFate` also reads `P` off the ark tx: arkd up to v0.9.23 stores a
  two-step claim's checkpoint without the condition witness until finalize, so
  a funder saw `unknown` for a claim whose `P` was already public. No breaking
  change.

- **`@arkade-os/swap`: a Lightning receive no longer forgets that `P` is public
  after a crash.** The value gate was dropped only when the swap's `claimTxid`
  was set, and that field reached storage only at the end of a pass. A crash
  between a claim landing and that save (a `claimLockup`, or a finalize of a
  pending claim), or a two-step claim whose finalize response was lost,
  restarted with the rest of a partly claimed lockup behind the gate. The
  trader then left that rest to the solver's reclaim and the swap still read
  `settled`. `readLockupFate` now reports a hash-verified `P` on a lockup that
  still has live outputs (`open` gains an optional `preimage`, read only for the
  receiver), and a Lightning receive drops the gate on it. A spend that does not
  reveal `P` still counts for nothing, and `onchain_receive` is unchanged. No
  breaking change.

### Added

- **`@arkade-os/sdk/compiler` compiles Arkade source into a `Program`.** Contracts written in Arkade had to be compiled separately and their artifact JSON read with `programFromArtifact`. `compile({ entry, files }, { optimize?, debug? })` runs the installed `@arkade-os/compiler` over an in-memory project with relative imports and resolves to `{ program, artifact, debug, diagnostics }`: the `program` goes straight to `client.contract(program, args)`, the raw `artifact` keeps the source bundle, compiler version and fingerprint, `debug` is the compiler's debug file, and `diagnostics` carries the warnings. Each covenant segment of `program` carries its `sourceMap`, so a failing opcode can be traced back to its statement and `require()` message; `{ debug: false }` leaves the file and the maps out. `programFromArtifact(artifact, debug?)` attaches an `arkadec --debug` file the same way and refuses one whose fingerprint does not match the artifact's. Source errors reject with `CompileError`, whose `diagnostics` list every located error. The compiler is an optional peer (`^0.1.0-rc.1`) loaded on the first call, so the root SDK and every other subpath load without it; calling `compile` without it rejects with the install command, while initialization and compilation errors pass through unchanged. The subpath ships ESM and CJS builds; the CJS build loads the ESM-only compiler through `import()`.

- **Identities from a passkey.** `MnemonicIdentity.createPasskey({ rp, userName })`
  creates a passkey and derives twelve BIP39 words from its WebAuthn PRF secret;
  `MnemonicIdentity.fromPasskey({ rpId })` derives the same words again on any device
  the passkey syncs to. Both return the identity, the words (for the app to offer as a
  backup) and the credential id. The derivation follows Breez's seedless-restore
  implementation: a `label` (default `DEFAULT_PASSKEY_LABEL`, `"Default"`) is the PRF
  salt as its UTF-8 bytes, unnormalized, and the first 16 bytes of the PRF output are
  the BIP39 entropy for 12 words, as Breez's SDK derives them, so the same passkey and
  label give the same words as a Breez wallet; each label is a separate wallet.
  `words: 24` instead takes all 32 bytes, as the spec text's `BIP39(root_key)` reads.
  Without `credentialIds`, the passkey the user picks decides the wallet. A passkey is
  used once right after creation and refused (`PasskeyUnconfirmed`) if that use fails
  for any reason, with the underlying error as `cause`, and refused (`PrfUnavailable`)
  if it gives no 32-byte secret or one different from the secret it returned at
  creation (an authenticator that returns none at creation has nothing to compare
  against); both carry the new passkey's `credentialId`, so an app can fall back to
  that passkey. The
  primitives (`createPrfPasskey`, `evaluatePrf`, `mnemonicFromPrf`, `prfSupport`) are
  exported; every call that prompts takes a `client` in place of
  `navigator.credentials`, and `mnemonicFromPrf` refuses a secret that is not 32 bytes.

- **Onchain coin spends come from the arkd indexer first.** arkd v0.9.22
  records the onchain coins whose spend it signed or watched (boarding inputs
  of a batch, inputs of a cosigned onchain tx, spent unrolled VTXOs), and the
  optional `IndexerProvider.getUtxos` reads them as `IndexerUtxo`; a server
  without the route throws `IndexerUtxosUnsupportedError` and is not asked
  again. `syncOnchain` names a vanished coin's spender without an `outspends`
  call, and only asks about coins whose state can change. arkd's word holds a
  coin the explorer still lists only for the spend this wallet recorded and
  only within the six-block pending window: an unbounded hold would let an
  operator hide a boarding coin from its CSV exit. `syncOnchain` also takes
  the coins a caller already fetched, so `getBoardingUtxos` fetches each
  boarding address once.

- **Onchain coins can be spent at once through arkd's cosigner.** Boarding
  UTXOs, unrolled VTXOs and Arkade covenant UTXOs could only move by joining a
  batch or after their exit timelock. arkd v0.9.22's `POST
  /v1/tx/onchain/cosign` cosigns their collaborative leaf instead:
  `wallet.sendOnchain({ outputs, inputs?, sweepTo? })` pays from the wallet's
  onchain coins, `wallet.cosignOnchainTx(psbt)` signs the owned inputs of a
  caller-built PSBT, and `ArkadeTransactionBuilder.buildOnchain()` and
  `sendOnchain()` spend covenant leaves the emulator cosigns. The service worker
  and Expo wallets expose both wallet methods. `Ramps.offboardExact` without
  named inputs tries an onchain spend before the batch path, and boarding
  renewal near expiry tries a cosign first. The batch fallback runs only when
  nothing can have been broadcast (unsupported endpoint, failed preflight, or a
  rejection arkd raises before signing); any other outcome throws
  `OnchainCosignAmbiguousError` and keeps the inputs pending until the spend is
  seen or six blocks pass. Contracts gain `scope` (`offchain`, `onchain`,
  `both`), and onchain coins are stored as VTXO rows that offchain balance and
  history leave out. Legacy boarding UTXOs are copied in once at boot and the
  legacy table is kept, so an earlier SDK still reads them.
  `OperatorProvider.cosignOnchainTx` is optional, and an arkd older than
  v0.9.22 reads as unsupported, so both keep the batch path.

- **Offchain sends finalize in one call on arkd v0.9.22+.** Checkpoints are
  submitted already signed, so arkd finalizes the transaction within
  `submitTx`; an older arkd drops the signatures and the SDK falls back to
  `finalizeTx` as before. Both flows carry each checkpoint's condition witness
  (a swap claim's preimage) onto the copy arkd rebuilt. Covers wallet sends,
  ArkadeCash sweeps, `signAndSubmitOffchainTx`, Arkade contract spends, and swap
  claims, refunds and offer cancels. Set `WalletConfig.oneShotSubmit: false` to
  keep the two-step flow. Swaps read it from the new `IWallet.oneShotSubmit`; an
  `Arkade` client takes `ArkadeConnectOptions.oneShotSubmit` and the helpers
  `oneShot: false`.
  `RestArkProvider.submitTx` now rejects a response without `finalArkTx`.

- **Wallet-state updates can use an optional backend transaction.** Repository
  implementations expose `atomicWalletState`, which `updateWalletState` uses
  instead of a separate read and save, without changing storage schemas or
  required repository versions. SQLite enables it with
  `walletStateTransactions: true`, only on a dedicated connection or one
  coordinated through `getSerializedExecutor`/`runInTransaction`. Persistence
  assertions remain explicit caller options. Custom repositories without the
  capability keep their existing update path.

- **`@arkade-os/swap`: a claim packet can bind the amount the lockup must
  carry.** An unbound packet lets covclaimd claim whatever the solver funds,
  so a solver can fund the lockup with dust and learn `P` from that claim.
  `sealClaimPacket` takes `minAmount`, written as TLV `0x04` and into the
  AEAD's additional data so the courier cannot strip it, and
  `RevealParams.minAmount` sends it as `packet.min_amount` for a ciphertext
  sealed with one. Only covclaimd with `min_amount` support opens a bound
  packet. The package's own receives keep sealing unbound until it deploys;
  after that, only an exact-out receive is guaranteed a claim packet, so an
  exact-in one may carry none and leave the claim to the trader.

- **`Arkade.connect` takes a `service` and can own its contract manager.**
  `Arkade.connect({ service: { network: "bitcoin" }, identity, storage: {
  contractRepository } })` resolves the mainnet operator, its cosigner that
  emulates Arkade Script (new `DEFAULT_ARKADE_EMULATOR_URL`), indexer and esplora; `{ operatorUrl,
  emulatorUrl? }` names a custom deployment, whose covenant paths stay disabled
  without `emulatorUrl`. A `{ network }` service whose operator reports another
  network throws. `storage` builds a session-scoped manager (in-memory VTXO
  store, chain tip from esplora) that the new `arkade.dispose()` stops; a
  caller-passed `contractManager` is never disposed. `service` and the provider
  fields (`arkade`/`emulator`/`indexer`) are exclusive at the type level. The
  resolver is exported as `arkade.resolveArkadeService`, and `Arkade` itself is
  now exported from the package root as well as from the `arkade` namespace.

- **`ArkadeContract.on` and `getVtxos`.** `await contract.on("vtxo_received" |
  "vtxo_spent" | "connection_reset", cb)` registers the contract and reports its
  activity from subscription on, returning a handle with `off()`. Coins that
  predate it are not replayed and a reconnect re-syncs silently, so recover by
  reading `getVtxos()` — every stored VTXO including spent ones, which
  `getUtxos()` hides — after subscribing and on each `connection_reset`.
  Handlers may be async: a throw or rejection is logged without reaching the
  other handlers. `on()` after `arkade.dispose()` throws.

- **`Wallet.create` short spellings.** `service` replaces `arkProvider`/
  `indexerProvider`/`onchainProvider` (also on `ReadonlyWallet.create`), `mode`
  aliases `walletMode` and `settlement` aliases `settlementConfig`. Setting both
  spellings of one field throws. `service` reuses the server info the wallet
  already fetched (or its cached snapshot), so `getInfo` is called once.

- **`IndexerProvider.getFilteredSubscription` streams the transactions a CEL
  filter matches.** `subscribeForScripts` needs the scripts in advance, so a
  reader of extension packets at someone else's script — an offer, a sealed
  claim — had to take arkd's whole transaction stream, or speak gRPC to reach
  the filtered one. arkd has served that filter over SSE at
  `GET /v1/indexer/subscription` since v0.9.6; both `RestIndexerProvider` and
  `ExpoIndexerProvider` now open it. A custom `IndexerProvider` implementation
  must add the method. The stream yields `SubscriptionEvent | SubscriptionHeartbeat`:
  arkd heartbeats a quiet stream, and passing those through is what lets a
  caller tell a half-open connection from a filter that matches nothing.
  Callers on rc.26–28 must check `type === "event"` before reading `tx`.
  `getSubscription` still skips heartbeats.
  
- **`toOffchainInputFeeParams` is exported.** It maps a VTXO to the
  `OffchainInput` fields `Estimator.evalOffchainInput` reads: amount, the
  `vtxo`/`recoverable` type, birth and expiry. Every fee-aware settle in the
  SDK prices its inputs with it. An app building its own settle intents had
  to copy it. The wallet's collaborative exit did not price inputs at all,
  and arkd rejected it with `INTENT_INSUFFICIENT_FEE` once mutinynet charged
  young coins.

- **`ArkadeTransactionBuilder.withPacket` carries a caller's extension packet.**
  A covenant can read state the transaction carries — `tx.packet(type)` in the
  spend itself, `tx.inputs[i].packet(type)` when the output is spent later —
  but the builder only ever wrote the asset and emulator packets, so a
  contract keeping its terms in a packet had to rebuild the extension output
  by hand after `build()`. The caller's packet now joins those two in the one
  extension output; a type either of them already uses is refused at build.

- **`ArkadeTransactionBuilder.from` spends several coins, through one function
  or several.** `.from(coins)` spends a list of coins, and `.from(coins,
  other.unlock.fn(...args))` spends them through another function or contract
  on the same client. The builder used to write one emulator entry, for input
  0, so a covenant spend could use only one coin and anything more had to be
  built by hand. Each input now gets its own leaf, `PrevArkTx`, condition
  witness and emulator entry (#1116). `ark.transaction()` starts a spend with
  no function of its own, so every input names its function in `.from()`.

- **Compiler format v1 artifacts construct matching Taproot trees.** The artifact adapter handles fixed-width hashlocks, all native scalar/struct layouts and recursive struct arrays, preserves emulator signer order and signature metadata, and keeps covenant and leaf call inputs separate. Constructor and call declarations retain native Arkade scalar names and their byte-width and numeric-boolean constraints; server roles bind from the connected server and persist with the contract. Time-based server exit delays must be exact multiples of 512 seconds.

- **`getOperatorInfo` replaces `getArkadeInfo`.** Wallets expose the new method,
  and `GetArkadeInfoOptions` becomes `GetOperatorInfoOptions`. The old names stay
  as deprecated aliases. A custom `IReadonlyWallet` must add the new method.
  The worker message is now `GET_OPERATOR_INFO`, with an `OPERATOR_INFO` reply.
  A worker still accepts `GET_ARKADE_INFO`, and a `messageTimeouts` entry under
  that name still applies. A new page needs an updated worker.
  Comments in the changed files now say the operator instead of the server.

- **`claimCash` recovers server-swept ArkadeCash.** A swept VTXO at the
  note's key is imported into the wallet and recovered through the next
  settlement, net of intent fees; the claim result reports it under the new
  `recovering` field. The imported key is held in a keyring
  (`KeyringDescriptorProvider`, now exported) until the recovery settles,
  then purged. Re-running the claim on the same note resumes an interrupted
  import.

- **`@arkade-os/swap/protocol` exports the RFQ claim-window and refund-retry floors.**
  Solvers and refund callers can import `MIN_CLAIM_WINDOW_SECONDS` and
  `REFUND_MTP_LAG_SECONDS` instead of duplicating the timing values.

- **Arkade scripts support `OP_PUT` (`0xbb`).** Opcode lookup, script assembly,
  decoding, and compiler artifact import recognize the emulator's variable
  assignment opcode.

- **`OperatorInfo` replaces `ArkadeInfo`.** `networkFromArkadeInfo` becomes
  `networkFromOperatorInfo`, and `liveArkadeInfo` in `@arkade-os/swap/advanced`
  becomes `liveOperatorInfo`. The old names stay as deprecated aliases.
  `ArkadeInfo` is now a type alias, so code that adds fields to it with
  `declare module` must add them to `OperatorInfo` instead. Comments in the
  changed files now say the operator instead of the server.

- **`renewVtxos` can settle into several outputs.** `RenewVtxosOptions.split`
  takes a plan that returns piece amounts against the already-priced subtotal,
  per-piece output fee, per-output ceiling and dust floor. A plan that claims
  too much, breaks the ceiling, leaves dust or more unclaimed, or splits
  asset-bearing inputs is refused rather than reshaped. Automatic renewal still
  settles into one output, and `split` is refused on the service-worker wallet.
- **`@arkade-os/swap/nostr` shares one Nostr pool by default.** `nostrRfqTransport()` and `nostrCardFetcher()` now multiplex over a process-wide `SimplePool` (one socket per relay) instead of opening a pool per transport or fetch, and `close()` ends only the caller's subscription. Concurrent quotes and card fetches no longer race relay teardown, and `createNostrTransportFactory(pool)` plus `nostrCardFetcher({ pool })` let an app lend one pool across discovery, quotes, and its own readers. New exports: `sharedNostrPool`, `createNostrPool`, `closeSharedNostrPool`, `createNostrTransportFactory`, and `NostrPool`. nostr-tools' idle close trusts a per-relay count that every subscription close decrements, a repeated one included, so on a shared socket one double close (a relay `CLOSED` followed by ours) would kill every other live quote. The pool turns that close off and counts its own users instead, closing a relay's socket 30s after its last subscription or publish, and pings to drop a half-open one. A relay that never acknowledges a publish is evicted at once, so the next quote reconnects instead of timing out on the same dead socket until the ping notices. A destroyed pool refuses to reconnect, so a transport that outlives `closeSharedNostrPool()` fails instead of opening a socket nothing can close, and concurrent card fetches are only merged when they ask the same relays.

- **The cached operator info moves to a new key.** The snapshot in wallet settings
  is now `operatorInfoSnapshot`. The SDK still reads `arkInfoSnapshot` until the next
  live boot saves the new key, and the old key stays in place. Comments in this
  file now say the operator instead of the server.

- **`getStoredContractsWithVtxos()` is reachable through the service
  worker.** It answers from the repository without waiting on the indexer and
  keeps spent VTXOs, so a caller can tell whether, and by which transaction, a
  contract's coin was spent without a server round trip:
  `getContractsWithVtxos` keeps spent rows but syncs first, while `getVtxos`
  reads locally but drops them. Without `lazyInitialization`, a read that
  races the worker's `INIT_WALLET` still waits for the contract manager's
  boot sync. (#953)

- **`submitViaEmulator` submits emulator-cosigned offchain transactions.**
  Covenant spends had no shared submit path, so every caller hand-rolled it.
  The helper signs the caller's own ark-tx inputs and, up front, their
  checkpoints, which the emulator verifies before its own arkd handshake. It
  then submits through the emulator and rejects a reply whose ark tx has
  another txid with a `ServerResponseMismatchError`.
  `ArkadeTransactionBuilder.send()` now spends covenants through it, so it no
  longer reports a txid it did not submit.

- **`renewProgramContractOutputs` renews covenant VTXOs without an owner
  key.** A covenant coin whose owner is offline was swept at batch expiry unless the
  app hand-rolled the intent, the emulator packet and a batch handler that
  still demanded a signer. The helper registers one intent for any number of
  coins, each through a covenant function that lets proof input k+1 through
  to output k (`renew` by default) with its assets, has the emulator sign the
  proof, and joins the batch. `createArkadeBatchHandler` takes `undefined` as
  its signer for this: forfeits go to the emulator unsigned, and boarding
  inputs and inputs without an Arkade script, whose forfeits need a key, are
  refused when the handler is built. A function whose leaf names any key but
  the server's is refused before anything is registered, since no owner signs
  a renewal, and so are a coin its contract does not lock and a server
  provider lacking a method the renewal or its batch calls. The caller's `signal` ends the wait for a batch; one aborted
  before registration registers nothing. A renewal that fails or is aborted
  after registering deletes its intent with a delete proof the emulator signs
  up front alongside the registration, as `Wallet.settle` does; a left intent
  held the coins until arkd dropped it, failing retries with "duplicated
  input". `EmulatorProvider.submitIntent` accepts a delete message for this.
  Once the forfeits are being sent the signal is ignored and the intent kept,
  and the renewal waits for the batch's outcome: arkd can commit it by then,
  and an abort would report spent coins as unrenewed and lose the commitment
  txid. It subscribes to batch events before
  registering, as `Wallet.settle` does, so a batch that starts while the
  intent is being registered is not missed; the new `Batch.prime` does the
  subscribing for both. A renewal the server would charge an intent fee for
  is refused before anything is signed: the covenant keeps each output equal
  to its input, so no fee can be paid and arkd would reject the intent. A
  renew leaf's condition witness goes on the proof and on the forfeits, where
  arkd evaluates it. A leaf whose witness names a call input, which a renewal
  cannot supply, or that has a CSV timelock, which arkd refuses as a forfeit
  path, is refused before anything is signed. The renewal's asset packet is
  built by `createAssetPacket`, as a wallet send's is.

### Changed

- **`ArkadeTransactionBuilder.from` adds coins instead of replacing them.**
  `.from(a).from(b)` spends both; it used to spend only `b`.

- **Doc comments and two error messages describe the emulator as part of the operator.**
  The SDK no longer presents it as a separate cosigner. `MissingCorridorDep` on an
  unpinned network now names the key of the operator's cosigner that emulates Arkade
  Script, and the VHTLC v2 error for two different emulator pubkeys rewords its second
  clause. Code that matches either message must update.

- **`Intent` is renamed `Proof`, because "intent" now names only Arkade Intents.**
  A proof is a signed BIP322-style PSBT carrying a message. Its inputs are Bitcoin
  outputs, its signature proves the user controls them, and its message says what
  to do with them. `Proof` is both a namespace and a type, so
  `const proof: Proof = Proof.create(...)` compiles. `IntentCoin` is now
  `ProofInput`, `SignedIntent` is `SignedProof`, `AssetInputType.Intent` is
  `AssetInputType.Proof`, and `AssetInput.createIntent` is
  `AssetInput.createProof`. Every old name stays as a `@deprecated` alias. The
  `ark-intent-proof-message` tag does not change, because the operator verifies it.

- **The provider source uses `Proof` and `SignedProof`.** `OperatorProvider`,
  `CachingOperatorProvider` and the batch registration reconciliation no
  longer name the deprecated `Intent` and `SignedIntent`. The types are the
  same, so nothing changes for callers.

- **Delegation is scheduled three operator sessions before expiry.** The
  default `delegateAt` left 10% of the remaining lifetime before expiry, floored
  at one session, so a 30-day coin renewed with 3 days to spare. It now leaves
  three sessions, giving about 10% fewer renewals per coin and a lower fee on
  programs that decay towards expiry. Delegation close to expiry is best effort:
  three sessions don't guarantee three batches, and a delegator outage longer
  than the window can miss expiry and leave the coin recoverable. A coin already
  inside the window is delegated two seconds from now; with no future expiry,
  such as only recoverable outputs, delegation stays one minute from now.

- **`IntentRepository` is renamed `BatchRegistrationRepository`.** `ArkIntentState`
  and the InMemory, IndexedDB, SQLite and Realm classes take the matching
  `BatchRegistration` names, and so do `collectIntents`, `isTerminalIntentState`
  and `INTENT_TERMINAL_STATES`. Every old name stays as a deprecated alias, and
  stored data does not change.

- **`@arkade-os/swap` pins nostr-tools to 2.24.1.** The optional peer moves from `^2.12.0` to exactly `2.24.1`, the only release the shared pool is tested on. The old floor never worked: 2.12's `subscribeMany` takes `Filter[]`, so every Nostr subscription failed with `filters.map is not a function`. Its neighbours differ in ways the pool depends on: 2.24.0's `relay.close()` leaves a still-connecting socket to open outside the pool, and 2.25 rejects a failed publish that 2.24 resolves.

- **`IntentRepository` methods are named after batch registrations.**
  `saveIntent` becomes `saveBatchRegistration`, and `getIntentsPage` becomes
  `getBatchRegistrationsPage`. The SDK calls the new names, so a custom
  repository must add them, and creating a wallet with a repository that lacks
  them now throws. The old names stay on the interface and on the InMemory,
  IndexedDB, SQLite and Realm classes as deprecated methods.
  `collectIntents` now reads through `getBatchRegistrationsPage`, so a plain
  object passed to it must have that method.

- **The SDK uses the batch registration names in its own code.** Internal code
  no longer refers to `ArkIntent`, `IntentRepository`, `collectIntents` or the
  other deprecated batch registration names. `collectBatchRegistrations` now
  holds the implementation, and `collectIntents` is its alias. Every deprecated
  name stays exported and behaves as before.

- **Millisecond configuration shares duration validation.** Sync budgets, cache TTLs,
  cooldowns, worker timeout overrides, and Expo foreground polling reject negative,
  fractional, non-finite, and unsafe-integer durations while retaining zero behavior.
  Timer-backed settings additionally reject delays above 2,147,483,647 milliseconds
  (the portable timer limit). Zero still disables optional timers or schedules an
  immediate timeout/poll, depending on the existing API; reconnect caps still clamp
  the base delay rather than requiring a particular ordering. A `messageTimeouts` key
  set to `undefined` now falls back to its default instead of reaching the worker,
  where it armed a timer of `undefined` and timed every such message out at once; the
  message bus rejects such keys outright.

- **Worker `GET_VTXOS` matches the wallet's filter defaults.** Omitted
  `withRecoverable` now includes swept and expired outputs, and raw VTXO reads
  no longer hide subdust outputs. Explicit filter flags, spent-output
  exclusions, and the separate spendability-gated accessor are unchanged.

- **`ArkProvider` is renamed `OperatorProvider`.** `RestArkProvider`,
  `CachingArkProvider` and `ExpoArkProvider` take the matching names, and
  `Wallet.create` takes `operatorProvider`. Every old name stays as a deprecated
  alias. Passing both `operatorProvider` and `arkProvider` throws.

- **The SDK uses `OperatorInfo` in its own code.** Internal code and the
  published `.d.ts` name `OperatorInfo`, `GetOperatorInfoOptions` and
  `networkFromOperatorInfo` instead of their deprecated aliases. The types are
  the same, so nothing changes for callers.

- **Worker `GET_BOARDING_UTXOS` rejects before `INIT_WALLET`.** It answered
  `[]` with no wallet, which a caller could not tell from a wallet with no
  boarding coins; it now throws `WalletNotInitializedError`, like
  `GET_VTXOS`. (#943)

- **Ark SSE streams send the SDK version headers.** `getEventStream` and
  `getTransactionsStream` now send `X-Build-Version` and `X-SDK-VERSION`, like
  every other Ark server call. A browser `EventSource` cannot set request
  headers, so these streams reached arkd without them: arkd could not tie an
  open stream to an SDK version, and its build-version guard did not apply.
  With no factory configured, streams now open over `fetch`; the global
  `EventSource` is used only where `fetch` cannot stream, and a factory from
  `configureEventSource` or the `eventSource` option still wins.
  `EventSourceFactory` takes the headers as an optional second argument; a
  factory that ignores it keeps working but sends no headers. Indexer
  subscriptions send none, because the indexer can be another origin. Like
  the native `EventSource`, the `fetch` transport accepts LF, CR and CRLF line
  endings, reads fields line by line as the spec does, and fails a response
  that is not a 200 `text/event-stream`. It does not reconnect by itself, as
  the callers already do.
  In Node, streams no longer need the `eventsource` package or
  `--experimental-eventsource`.

### Bug Fixes

- **Transaction history leaves out recovery-only coins, as the balance does.** `ReadonlyWallet.getTransactionHistory` and the service worker's history both counted the coins of a claimed, server-swept Arkade Cash voucher as the wallet's own while their recovery contract was held. Each swept coin showed as a received row under the voucher's funding txid before any sats arrived, and the recovery settlement, which spends one of those coins and pays the wallet in the same commitment, netted to a refresh: no row when fee-free, a sent "exit" row of the fee otherwise. When the contract was purged the rows rewrote themselves. Both paths now skip recovery-only contracts, so nothing shows while recovery is pending and the recovered output then appears as one received batch row. The worker's `includeRecoveryOnly` option, which only the history read used, is removed.

- **`createArkadeBatchHandler` writes an input's condition witness on its
  forfeit.** arkd evaluates a condition leaf against the forfeit's
  ConditionWitness field when it verifies the forfeit's signatures. The proof
  carried it but the forfeit never did, so a batch spending a coin through a
  condition leaf failed with `INVALID_FORFEIT_TXS`. An input's `extraWitness`
  now goes on its forfeit too.

- **Expired boarding UTXOs held under a deprecated signer are now swept.**
  After the operator rotated its signer, deposits made to a boarding address on
  the old key showed in history but were never recovered: the sweep fetched
  boarding coins for the current signer only, found nothing, and its "no
  expired boarding UTXOs" result is silenced by the poll loop, so they sat
  unswept with no error. A boarding exit leaf is the user's key plus a CSV, so
  a unilateral sweep needs no operator and works for any signer. The poll now
  fetches every address history shows (current and deprecated signers) once,
  sweeps all of it, and still settles only current-signer coins, which the
  server would reject otherwise. A failed lookup at a deprecated-signer address
  is bounded, skipped for that poll and retried on the next, both in boarding
  discovery and in the deprecated-signer migration pass, so it cannot block
  current-signer work; a current-signer failure still fails it, as before.
  Discovery also includes index-zero baseline addresses for deprecated signers,
  including when their persisted row coalesced onto `default`. If the signer
  rotates during discovery, the poll rediscovers before selecting settlement
  inputs and checks again immediately before intent registration; an abort
  there does not count as a settle failure, so it does not lengthen the
  backoff. Expiry is now
  read from each coin's own CSV
  exit leaf rather than the wallet's current boarding delay, in the sweep, the
  periodic settle and `Wallet.settle` alike, so a rotation that changed the
  delay can no longer leave a coin that settle skips and the sweep ignores, or
  the reverse. Block-based expiry no longer requires a block timestamp;
  seconds-based expiry uses the confirmation parent's and current tip's
  consensus median-time-past values, not the local clock. A coin whose expiry
  cannot be established (no block height, a failed chain-tip or median-time
  lookup) is left out of settlement and the sweep, while the other coins and
  VTXO renewal go ahead.

- **The automatic cosign sweep takes boarding coins only.** `needsOnchainSweep`
  selected coins by scope, so any contract registered with `scope: "onchain"`
  or `"both"` had its onchain coins swept into the wallet's boarding address
  near CSV maturity, and settled into Arkade by a later poll. It now takes only
  `boarding` contracts and the `default` row an equal-delay boarding script
  coalesced onto, recognized by its CSV matching the boarding CSV rather than
  by its `both` scope, which any caller may set. Onchain sync and balances
  still cover every onchain-scoped contract.

- **Explorer transaction output values are numeric satoshis across providers.**
  `ExplorerTransaction.vout.value` was typed as a string even though Esplora
  REST responses and the WebSocket validator use numbers. The type and Electrum
  adapter now match that contract; Bitcoin's full satoshi supply fits exactly
  in a JavaScript number. Custom providers must return numbers rather than
  strings, and Electrum consumers no longer receive string amounts.

- **Expo SSE streams stop on arkd's `failure` event.** The Expo reader read
  SSE line by line and skipped `event:` lines, so `ExpoOperatorProvider`'s
  `getEventStream` and `getTransactionsStream` took a refused stream's status
  for an unknown message, and reconnected at once into the same refusal when
  arkd closed the stream. Expo streams now read frames through the same SSE
  reader as the `fetch` transport: a `failure` event throws the stream failure
  on every Expo stream, as on the other transports, and `ExpoIndexerProvider`
  no longer detects it from the data. Other named events are ignored, a
  frame's `data:` lines form one message, and CR line endings are accepted.

- **A failed contract-manager start-up no longer leaves its watcher running.**
  `getContractManager()` dropped a manager whose baseline registration, or the
  identity key read before it, rejected after `ContractManager.create()` had
  started its watcher. Nothing held the manager any more, so its event stream
  and failsafe polling outlived the failure. The start-up now disposes it
  before the rejection reaches the caller, which can retry as before.

- **IndexedDB wallet-state read failures no longer look like an empty wallet.**
  Read errors propagate before updates can replace persisted pending-submit, cursor
  or unrelated settings. Genuine absence still returns null.

- **Service-worker balances normalize renamed buckets from older workers.**
  When a worker response omits `contractLocked` or `deprecatedSignerLocked`,
  the client now reads the corresponding deprecated `gated` or
  `pendingRecovery` value without changing the other payload fields.

- **Failed settlement cleanup retains persisted intent locks.** With an
  `IntentRepository`, failed deletion no longer marks an unresolved intent as
  cancelled. Reconciliation retries its stored delete proof, including when a
  lost registration response left the row `waiting_to_submit`. SDK picks also skip
  boarding UTXOs those intents still lock. Existing terminal states, expiry and
  precise no-match handling remain unchanged.

- **Lazy boarding no longer blocks worker startup on an onchain subscription.**
  With `lazyBoarding: true`, cached initialization and VTXO background work can
  finish while subscription setup is pending. Registration and stale cleanup
  serialize per provider across reinitialization, so a stale registration
  finishing late cannot unsubscribe the live one, without blocking a different
  provider. Default eager startup still waits for registration, and delayed
  setup cannot recreate a disposed wallet's contract manager. A reinitialization
  that fails before registering leaves the existing subscription delivering.

- **Coin selection and `.from()` skip swept and expired coins.** `getUtxos()`
  can return a coin that is swept or past its batch expiry; a registered
  contract keeps them so they can be recovered. arkd rejects a spend that
  includes one (`VTXO_RECOVERABLE`). Selection without `.from()` now skips
  them, and `.from()` refuses a coin with `isSwept: true` or an `expiresAt`
  that has been reached, instead of failing at arkd. A coin without expiry
  fields, such as an onchain one, is never refused for expiry. An `expiresAt`
  restored from JSON as a string is read as a date.

- **`ArkadeTransactionBuilder` refuses an asset coin with no asset route.** arkd
  refuses an input whose assets the transaction does not route
  (`ASSET_VALIDATION_FAILED`), so `.from(await contract.getUtxos())` with one
  asset-carrying coin sank the whole spend. `send()` now refuses a coin whose
  `assets` neither a `.withAsset()` input nor a caller's asset packet
  (`.withPacket()`) routes, naming the coin and input; `build()` leaves routing
  to the caller. Selection without `.from()` skips asset coins when the spend
  routes no assets from input 0, so it picks a plain coin that can pay.

- **A tapscript-only `send()` through a hashlock leaf finalizes.** arkd
  returns checkpoints without the condition witness, so finalizing failed with
  `INVALID_SIGNATURE`. The builder now adds it back after signing.

- **`send()` refuses a server-only leaf without a covenant, before signing.**
  arkd rejects an input that only the server signs (`missing tapscript spend
  sig`); a covenant leaf is fine, since the emulator adds its key. `send()` now
  says so up front, naming the function, whichever route the spend takes.

- **SQLite statements no longer run inside another repository's
  transaction.** Repositories sharing an executor sent reads and
  single-statement writes straight to the connection, so one issued between a
  neighbour's `BEGIN IMMEDIATE` and `COMMIT` joined that transaction and was
  rolled back with it. Every SDK SQLite repository now routes its statements
  through one queue per executor, for every user, not only
  `walletStateTransactions` opt-ins: a statement waits for an in-flight
  transaction instead of joining it. A repository or serialized-executor call
  made inside a `runInTransaction` callback therefore deadlocks; after 10s the
  SDK warns with that call's stack.

- **Swap SQLite repositories accept the SDK's serialized executor.** Transaction
  callbacks use the supplied raw executor instead of enqueueing statements behind
  their own transaction. Initialization, record writes, scan tracking and clearing
  therefore complete when consumers pass `getSerializedExecutor(db)`.

- **`@arkade-os/swap` no longer ends a settled Lightning send as `refunded`
  on a misread.** A `returned` lockup read before `refundLocktime` was final,
  so an indexer read missing the solver's preimage ended a paid send as
  `refunded` for good (#1105). Before the locktime the only refund the solver
  can push alone is `nonInteractiveRefund`, so any other pre-locktime
  `returned` read is not final and the swap stays monitored. The same holds for
  an onchain send, whose L1 claim would otherwise stop being driven. A
  `refunded` Lightning send stored without a refund txid can now be re-read with
  `RfqSwapManager.recheckRefundedSends()`, which `createSwapClient` runs in
  the background after `ready`, without holding up new swaps or `dispose()`.
  It moves the send to `settled` if the lockup
  now reads claimed; any other read leaves it as is. A correction drops the
  refund spend the record named, even when the claim read names no ark
  transaction. A correction a sink refuses stays monitored until the poll lands
  the write.

- **Over Electrum, spend checks on a deposit or an HTLC funding no longer read
  the payer's other outputs.** Electrum has no spend index, so
  `ElectrumOnchainProvider.getTxOutspends` reads every output script's history,
  and `getBoardingTxs` and both `@arkade-os/swap` chain sources call it on
  transactions someone else built, whose other outputs are the payer's change
  and any service fee address. Fulcrum answers a history past `max_history`
  with an empty list (read as unspent), electrs refuses one past 500 entries by
  default (failing the call), and a large one can exceed Fulcrum's per-client
  buffer, which drops the connection. The new optional
  `OnchainProvider.getTxOutspend(txid, vout)` answers one output from its own
  script; those three callers use it when the provider has it.

- **`@arkade-os/swap` declares a lockup's assets when claiming or refunding
  it.** Anyone can send an asset vtxo to a swap lockup's address, and arkd
  refuses to spend an asset-carrying input unless the transaction carries an
  asset packet saying where the asset goes. `pushClaim` and
  `pushRefundWithoutReceiver` built one sats output and no packet, so a single
  such vtxo failed every claim or refund of that lockup with
  `ASSET_VALIDATION_FAILED`. `LockupVtxo` gains an optional `assets` field,
  which `findLockupVtxos` fills from the contract manager's rows, and both
  spends now declare every input's assets onto their one aggregate output.

- **Docs: stale API comments.** The `OnchainWallet` and `nodeSwapRepository`
  examples passed `'mainnet'`, which is not a `NetworkName` (`'bitcoin'` is),
  and `StorageConfig.virtualTxRepository` was still described as inert although
  the wallet captures exit branches into it and prunes them on spend.
  `WalletBalance.boarding.unconfirmed` said "mainnet" for onchain, and
  `boarding.loaded` had no doc.

- **`@arkade-os/swap` builds an onchain send's lockup with the quoted solo
  refund delay.** `deriveOnchainSend` always used the base ladder's
  `unilateralRefundWithoutReceiverDelay`, so a solver that stretches that
  delay (needed where a short exit delay would let the solo refund open before
  the solver's last Arkade claim) quoted a lockup the client could not derive,
  and the client refused to fund. It now reads
  `profile.refund_without_receiver_delay` when the quote carries one, validates
  it as `deriveLightningSend` does, and checks it against the refund-window
  policy. A quote without the field still derives the base ladder.

- **`@arkade-os/swap` migrates Program v0 offer rows.** A wallet upgraded from
  a swap release before 0.1.0-rc.31 kept its offer rows as unsupported Program
  v0 unless a live swap record rebuilt them, so settled offers and offers
  without a usable record were never synced again. The drive's restore now
  rewrites any offer row matching one of the two bundled programs to Program v1
  in place, from the row alone, after checking the script is unchanged. It runs
  in the background, so `ready` never waits on the indexer to hydrate the rows.

- **`@arkade-os/swap` restores offers funded before a signer rotation.**
  `restoreOfferCoverage` rebuilt every live offer with the current signer, so
  an offer funded under a rotated-out key failed its script check and was
  skipped, its deposit left unwatched. It now takes the operator key from the
  offer's stored row, which stays readable even for a Program v0 row, and the
  rebuild replaces such a row in place from the swap record.

- **A stream arkd refuses fails with arkd's reason.** arkd sends the status
  of a refused stream — a filter that does not compile, say — as a named SSE
  `failure` event, which nothing listened for: the EventSource providers
  surfaced only a bare `EventSource error`, and `ExpoIndexerProvider` skipped
  the payload and reconnected straight into the same refusal, in a tight loop.
  Both now throw an `EventSourceError` carrying arkd's message.

- **`claimCash` refuses another operator's ArkadeCash.** The token's script
  commits to its issuer's signer, but the claim never checked it against the
  connected operator, so a wallet on the wrong operator queried an indexer
  that could not know the note and failed with a misleading "No VTXOs found".
  It now throws `ArkadeCashOperatorMismatchError` before any query. A signer
  the operator lists as deprecated is accepted, cutoff or not: it is the same
  operator after a rotation, and refusing it would lock the bearer out of
  cash minted before the rotation, including swept cash that still recovers
  through settlement. (#1045)

- **Contract subscription recovery clears stale poll state.** Recovery now
  uses the same connection-reset path as stream reconnection, so a successful
  manager reconciliation re-enables failsafe polling for contracts whose
  earlier event handling failed. Subscription request timeouts are validated
  as portable timer delays and must be greater than zero; accepting zero
  caused immediate timeouts and endless retries.

- **Two-step swap claims pass arkd v0.9.24's submit check.** arkd now refuses a
  checkpoint whose condition witness differs from that of the ark tx input
  spending it. `claimWithPreimageIdentity` attaches the preimage only while
  signing, so the unsigned checkpoints the two-step flow submits carried none.
  `submitOffchainTx` now copies each ark tx input's witness onto its checkpoint
  before submitting, in both flows.

### Performance

- **Electrum `getCoins` avoids per-height block-header lookups.**
  `listunspent` already supplies confirmation status and height, so balance and
  coin-selection reads no longer fetch a header for every distinct coin height.
  Transaction-history reads still fetch block timestamps where they are needed;
  boarding expiry uses consensus median-time-past.

### Breaking Changes

- Removed the deprecated `receivePkScriptFor` helper from `@arkade-os/swap/protocol`.

- **Public offchain submissions share the wallet transaction lock.**
  `buildAndSubmitOffchainTx` waits behind `send`, `settle`, and other offchain
  submissions. The lock is non-reentrant: do not call it from a settlement
  callback while that settlement still holds the lock.

- **`IContractManager.dispose()` returns a promise.** Implementations must
  return `Promise<void>`; callers can await teardown, including in-flight
  event handling and repository writes.

- **`IContractManager.getStoredContractsWithVtxos()` is required.** Custom
  `IContractManager` implementations must add it; `Wallet` no longer falls
  back to the syncing `getContractsWithVtxos` when it is missing. (#953)

- **`@arkade-os/swap/nostr` no longer exports `RFQ_AD_KIND`.** Nothing read
  the ad it named; kind 38859 now carries the signed solver card, exported
  as `SOLVER_CARD_KIND` by `@arkade-os/solver-discovery`.
- **`@arkade-os/swap`: `SnapshotRef.source` gains `"local"`.** It marks a
  snapshot answered by pinned cards alone, while the registry is unreachable
  and nothing is cached; such a snapshot carries no `registry`. Code with an
  exhaustive `switch` on `source` must handle it.
- **`@arkade-os/swap/protocol` no longer exports `refundIfUnresolved`,
  `RefundOutcome`, `claimReceiveLockup` or `awaitLockupFunding`.** The
  deprecated refund loop pushed one capped refund and reported `refunded`
  while outputs past the 16-input cap stayed at the lockup, and its type hid
  the `left` count that would have said so. `claimReceiveLockup` did the same
  to a claim after publishing `P`, so the outputs it left went back to the
  solver at their CLTV; `awaitLockupFunding` was its wait. `client.recover()`
  and the drive finish both; to drive them by hand, call
  `pushRefundWithoutReceiver` or `pushClaim` until it reports nothing `left`.

- **Arkade contracts use typed normalized Program v1 only.** Compiler imports use source function names: an Arkade function and its same-named Taproot leaf share `contract.functions.claim(...)`, while standalone Taproot functions use their own names, such as `contract.functions.unilateral()`. Leaf order is preserved and duplicate callable names are rejected. `InputRef` remains exported as an alias of `InputDef`; constructor parameters and call inputs require `{ name, type }` declarations using native Arkade scalar names. `signature` replaces `sig`; `bytes20`, `bytes32` and `asset` replace the ambiguous `hash` type; `bool` and `AssetGroup` remain distinct from `int`. Width and boolean constraints follow the native type without extra declaration flags. JavaScript argument values are unchanged, and every `pubkey` remains restricted to 32 bytes. Explicit version 0 programs and persisted contracts are rejected without automatic migration, with the new `UnsupportedProgramVersionError`; omitted normalized JSON versions default to 1. A persisted v0 row is kept but no longer synced, and no longer degrades `getSyncState()` or warns on every sync: `IContractManager.getUnsupportedContracts()` lists those rows, and a custom `IContractManager` must add the method. Creating a contract with v1 params for a v0 row's script replaces that row in place, keeping its `createdAt`, `state`, `watch`, its generic-spend gate (a closed one stays closed; an open one stays open unless the caller sets the flag), and its label and metadata unless new ones are passed; exiting or spending a v0 row still fails. Back up v0 contract rows and retain a compatible SDK; manual recovery requires reconstructing the typed program with stored bindings and keys and verifying its `pkScript` matches before updating stored parameters or re-registering (see the SDK README). Server bindings must match the connected server. CSV offchain spending and external or covenant-tweaked leaf signing through `send()` fail explicitly. `SignerRef` remains unchanged, and emulator placement uses optional `emulatorIndex` metadata. Malformed function entries, declaration arrays, signature metadata and emulator positions are rejected during normalized artifact parsing. Tapscript signer validation uses the resolved signer list, including any emulator. The swap package's bundled programs use version 1 with compiler byte-width constraints and unchanged scripts and addresses.

- **`ArkadeCashUnclaimedReason` drops `"swept"` and adds
  `"recovery-failed"`.** Swept cash is no longer left behind: it moves to
  `ArkadeCashClaimResult.recovering`, and only a failed import is reported
  as unclaimed. Code matching on `"swept"` must handle `recovering`
  instead.

- **`ArkadeCash` accepts only the `arkadecash` and `tarkadecash`
  prefixes.** Any other HRP throws on decode and on mint. Notes minted
  by 0.4.48-rc.0 with the `arkcash` prefix can no longer be claimed.

- **Repository collection reads are replaced by bounded pages.** Custom SDK
  contract, intent, or wallet repositories and swap repositories must implement
  the new page methods. Intent pages now sort by `intentTxId` rather than
  `(createdAt, intentTxId)`, so consumers displaying intents in time order
  should sort the collected result explicitly. `IntentFilter.skip` and `take`
  are replaced by `PageRequest` cursors.

- **The shared IndexedDB wallet schema upgrades from v4 to v6.** v5 adds an
  `(address, createdAt)` transaction-history index without rewriting
  history rows or activating the separate experimental intent stores. v6
  adds two contract indexes on watch state and writes the state they key
  on into every stored contract, `watched` for one stored without a state;
  contracts read back unchanged. That rewrites each stored contract once,
  so the first open after updating takes longer the more contracts are
  stored. Both upgrades are one-way: an older SDK, a 0.5.0 release
  candidate at v5 included, cannot reopen the upgraded database and fails
  with `VersionError`.

- **`IndexedDBIntentRepository` and `IndexedDBVirtualTxRepository` move to
  their own database, `arkade-batches`.** They defaulted to the wallet's
  database name while running their own schema version on it, so beside the
  wallet and contract repositories one of the opens failed, or the intent
  stores were never created. Their stores now live only in `arkade-batches`,
  or in the database a custom `dbName` creates. Nothing an earlier SDK
  stored is migrated, under the wallet's name or a custom one: a database
  it created cannot be reopened and fails with `VersionError`.

- **`@arkade-os/boltz-swap` is removed from the repo and will not be
  published on the 0.5 line.** The package's Boltz-routed rails are
  superseded by the `@arkade-os/swap` v2 client (`createSwapClient` on the
  package root). There is no in-tree replacement for `ArkadeSwaps`,
  `BoltzSwapProvider`, or `ArkadeLightning` as drop-in APIs — consumers
  migrate to the v2 corridors. Known pinned consumers that need a coordinated
  migration before or with this release: **BlueWallet**
  (`@arkade-os/boltz-swap@0.3.26`), **arkade-wdk** (`0.3.40`), **coinflip**
  (`0.3.60`), and **checkout** (`@latest`). See the boltz-swap section of
  [`packages/swap/MIGRATION.md`](packages/swap/MIGRATION.md) for the mapping.

- **`@arkade-os/swap`: the root export is the v2 client, and the v1
  building blocks moved to `@arkade-os/swap/protocol`.** `createSwapClient`
  and `SwapClient` on the root are now the v2 declarations, not the facade
  `0.1.0-rc.1` published: the factory takes a `SwapClientConfig`,
  `quote(market, input)` became `quote(input)`, `cancel` takes a swap id
  rather than a funding txid, `onUpdate` delivers `{ swap, outcome, detail }`,
  and `client.manager` is gone. `quote`'s arity change fails loudly;
  `SwapQuoteInput.give: "base" | "quote"` is the quiet one, since `AssetId` is
  a string alias — it still compiles and is refused at runtime with
  `UnsupportedRoute`, so grep for `give: "base"` before upgrading. 192 further
  names — requests, covenants, records, the RFQ manager, the restore scan, the
  v1 solver rails — move to `@arkade-os/swap/protocol`, one specifier edit
  each, under `@deprecated` pointers naming their v2 replacement. Eight v1
  names the v2 surface references stay on the root instead — `InvoiceFacts`,
  `ChainSource`, `AssetSwap`, `LockupSpendIndexer`, `SwapContractRegistry`,
  `LockupRegistrationFailed`, `RfqSwapState`, `isRfqSwapTerminal` — because a
  root-exported declaration its consumer cannot name is unusable without the
  deprecated barrel. There is
  deliberately **no window** in which both spellings work: this release breaks
  regardless, so re-exporting them from the root would split one migration into
  two and leave 200 v1 names on a root whose claim is to be the v2 surface. The
  subpath is a permanent floor and nothing on it is scheduled for removal.
  Removed outright, with no floor: the rest of the facade (`SwapQuoteInput`,
  `UnifiedSwap`, `SwapClientDeps`, `SwapQuote`, `SpotQuote`,
  `LightningSendQuote`, `LightningReceiveQuote`, `OnchainSendQuote`),
  `ARKADE_ASSET`, and seventeen internals the client absorbed. The
  `@arkade-os/swap/client` subpath is gone — it never shipped in a published
  version, only on the release branch, and the client is the root now. Full table, including every name with no floor and why, in
  [`packages/swap/MIGRATION.md`](packages/swap/MIGRATION.md).

- **`@arkade-os/swap`: `AssetSwapRepository.version` is `5`, adding a v2
  swap-record store.** Four methods land beside the existing ones —
  `saveSwapRecord`, `getSwapRecord`, `getAllSwapRecords`,
  `removeSwapRecord` — keyed by the client-minted quote id rather than a
  funding txid, which is what lets a swap record exist *before* its
  money does. An out-of-tree implementor of the interface fails to
  compile until it adds them, which is what the version literal is for.
  The four in-tree backends are updated; the IndexedDB one bumps
  `DB_VERSION` to 3 and the migration is additive, so existing rows come
  through untouched. Realm consumers gain a fifth schema,
  `ArkadeSwapRecord` — spread `AssetSwapRealmSchemas` into your config
  and bump your `schemaVersion`. The v1 readers are unchanged and keep
  reading v1 rows; the two record families are deliberately invisible to
  each other, while the restore-scan cursor and the markets cache stay
  shared.

- **`@arkade-os/swap`: the `arkServerUrl` positional is gone from the
  five covenant-deriving entrypoints.** `createOffer(wallet, params)`,
  and `requestLightningSend` / `requestLightningReceive` /
  `requestOnchainSend` / `requestOnchainReceive` as
  `request*(wallet, transport, params)`. Each reads the server's
  network and signer key — and, for the four `request*` calls, its
  unilateral-exit delay — from `wallet.getArkadeInfo()`
  instead of building a `RestArkProvider` from a URL, so a caller
  holding a wallet holds everything these need and pays no second
  `/v1/info` round-trip per call (each entrypoint still performs its own
  live read — deliberately, see the `requireLive` entry below). Drop the argument at every call site; nothing
  else about these calls changed. (#734)
- **`@arkade-os/swap`: the solver payment rails drop their
  `arkServerUrl` dep.** `SolverLightningRailDeps` and
  `SolverOnchainRailDeps` carried the URL for the one reason above — to
  hand it to `requestLightningSend` / `requestOnchainSend` — so with the
  positional gone the field has no reader. Remove it from the object you
  pass `solverLightningRail` / `solverOnchainRail`; both rails already
  take the wallet from the `RouterContext` they are quoted with. (#734)
- **`@arkade-os/swap`: `cancelOffer` and `watchOfferSwaps` lose their
  server URL too.** `cancelOffer(wallet, offerHex, opts)` and
  `watchOfferSwaps({ wallet, repository })`. These two need more than
  server info — cancel broadcasts and falls back to the indexer for a
  deposit made before contract registration existed, and the watcher
  reads spending transactions — so they now take those from the wallet
  as well, through the two seams below. No *offer* entrypoint takes a
  server URL now. The RFQ restore/refund/claim helpers still take
  provider instances: an `ArkadeReader` satisfies their *indexer*
  parameter structurally, while their ark-provider parameter wants
  `getInfo` plus the broadcast pair — buildable from
  `wallet.getArkadeInfo()` and `wallet.getArkadeBroadcaster()`.
  Converting their callers is follow-up work. (#734)
- **`Arkade.arkProvider` narrowed to `ArkadeServerProvider`.** The
  provider a connected client exposes now types `submitTx`/`finalizeTx`
  as optional, mirroring what `Arkade.connect` accepts. Reaching
  through the field to broadcast — `client.arkProvider.submitTx(...)`
  — no longer compiles. Broadcast through the transaction builder's
  `.send()`, which runs the same submit/finalize behind an explicit
  capability check, or keep your own reference to the provider you
  handed `connect`. Type-only: the field still holds that provider
  untouched, so there is no runtime or on-disk effect. (#734)
- **`@arkade-os/swap`: `MarketRef` gains a `"restored"` member, and
  `withOfferStatus` is now `withDepositFate`.** A record the client rebuilds
  from chain carries `market: { kind: "restored" }`, which has no `.key` —
  reaching through an unnarrowed `MarketRef` to read `swap.market.key` stops
  compiling and wants a `kind` check first. The advanced export
  `withOfferStatus` is replaced by `withDepositFate`, which writes a
  deposit's spend and completion time alongside its status. Type-only in
  both cases: nothing on disk changes, and a record written before the
  upgrade reads back unchanged. (#930)
- **`@arkade-os/swap`: BTC's asset id off mainnet is `slip44:1`, not
  `slip44:0`.** `btcOn(rail, network)` now uses SLIP-44's testnet coin type
  on `testnet`, `signet`, `mutinynet` and `regtest`
  (`arkade:mutinynet/slip44:1`); mainnet keeps `arkade:bitcoin/slip44:0`.
  That is the id solver-discovery validates and cards carry, so a card that
  published a `caip19_id` was unreachable on a test network: a mutinynet
  BTC → USDT quote failed with "no market serves", and the `"BTC"` ticker
  refused as `ambiguous_alias`. A test-network BTC id spelled the old way
  is now refused as `UnsupportedRoute` naming the right one; callers that
  hard-code BTC ids — including a `maxFee` or `policy.maxFee` ceiling, which
  would otherwise refuse as differently denominated — should build them
  with `btcOn`. Swap records written before the upgrade are not rewritten
  and still fund and reconcile as BTC. `BTC_ASSET_PART` is deprecated (it
  is mainnet's part only); use `btcAssetPart(network)`, or `isBtcAsset`
  (and `isBtcAssetLenient` for stored ids) to recognize BTC.
- **`Wallet.create` and `ReadonlyWallet.create` need their class as
  `this`.** Both now build the class they are called on, so a reference
  taken off the class and called on its own, as in
  `const { create } = Wallet`, throws `this is not a constructor`. Call
  `Wallet.create(config)` or `ReadonlyWallet.create(config)` as before.
- **`@arkade-os/swap`: `revealClaimPacket` requires `minAmount`.** Pass the
  sats the lockup must carry, such as the swap record's `expectedAmount`; one
  that is not positive or is past `Number.MAX_SAFE_INTEGER` is refused before
  any call. The packet does not bind it yet: that waits for covclaimd with
  `min_amount` support to deploy, and the call stays the same when it does.

### Features

- **`@arkade-os/swap`: `client.markets()` reports each market's limits per leg.**
  A UI had no way to show a market's min and max, or explain an out-of-range
  amount, without an RFQ that discloses it. `Market` now carries `legs`, each with
  its `asset`, `decimals` and announced `limits` in atomic units, `null` on a side
  the solver will not pay out. They are indicative, and routing and the set of
  markets returned do not change. New export: `MarketLeg`.

- **`onchainProvider` can be a per-network factory, in a service worker
  too.** `WalletConfig.onchainProvider` takes `(network) => OnchainProvider`,
  called once the operator's network is known, live or from the cached
  snapshot, and `MessageBus` takes the same factory for its worker wallet. A
  provider cannot cross `postMessage`, so a worker wallet was pinned to Esplora
  at `ESPLORA_URL[network]`; replacing `buildServices` instead meant
  re-implementing identity hydration the SDK does not export.

- **`@arkade-os/swap`: the onchain corridor reads L1 through a caller's
  provider.** `corridors.onchain.chain` takes `{ provider }` beside
  `{ esploraUrl }`, so a wallet on Electrum watches and claims the HTLC over
  its own backend rather than a second, Esplora-only one.

- **`concurrentSpending` lets spends overlap on disjoint VTXOs, and
  `reserveVtxos` keeps VTXOs out of SDK-chosen spends.** Opt-in
  (`Wallet.create({ concurrentSpending: true })`): the wallet lock covers only
  picking and reserving inputs, so a send no longer waits for another
  operation's batch swap; amount-bearing `Ramps` exits spend only the VTXOs
  they need; naming a VTXO another operation is spending throws
  `VtxoReservedError`. `wallet.reserveVtxos(outpoints)` holds VTXOs out of
  `send`, `settle()`, exits, renewal, router rails and swap funding until
  released; renewal skips a held VTXO even once it is due, and logs a warning
  naming it, so a long-lived hold must be spent or released before the VTXO
  expires. `WalletBalance` gains `reserved`, so
  `settled + preconfirmed === available + gated + intentLocked + reserved`: a
  held VTXO's value moves from `available` to `reserved`, and without holds no
  existing field changes value. Code that builds `WalletBalance` objects
  (custom `IWallet` implementations, test doubles) must add `reserved`. Without
  the setting and without holds, behavior is unchanged except for asset
  operations, listed under Bug Fixes.

- **Concrete `Wallet.settle` exposes synchronous backend phase hooks.** The
  optional third argument reports `preparing` after lock acquisition and
  `registration_attempt` before intent registration, allowing backend callers
  to retain reservations once registration may have been attempted. `IWallet`
  and `ServiceWorkerWallet` retain their two-argument settlement API.

- **Opt-in faster startup with repository-first reads.** Wallet
  construction waited for the look-ahead band, the boot reconcile and the
  watcher start, so a returning wallet showed nothing until the indexer
  answered. `lazyInitialization: true` (on `Wallet`, `ReadonlyWallet` and
  the service-worker factories) runs that boot in the background, and the
  new `getStoredBalance()`, `getStoredVtxos()` and
  `getStoredBoardingUtxos()` answer from the repository at once, requesting
  a sync behind the read. They are for display, never coin selection, and
  can be empty or stale: `ContractSyncState` and `ProviderConnectionState`
  gain `syncing` (a provider sync is in flight), and
  `ContractManager.whenBooted()` settles when the background boot is done,
  which then reports any failure through `getSyncState()`.
  `WalletBalance.boarding.loaded` is false until this wallet instance has
  fetched its boarding inputs. The service-worker factories also take
  `lazyBoarding: true`, which moves the explorer-backed boarding and
  history refresh off `INIT_WALLET` and broadcasts `UTXO_UPDATE` when it
  completes. Both options default to false, and the existing reads
  (`getVtxos`, `getBalance`, `getTransactionHistory`) still sync before
  answering. (#943)

- **`vtxoSyncOverlapMs` sets how far back each delta sync re-reads.**
  Every delta sync re-read the 24 hours before the sync cursor, so a
  sync seconds after a full one still paged a day of VTXO history from
  the indexer. `ContractManagerConfig.vtxoSyncOverlapMs` or the wallet's
  `vtxoSyncOverlapMs` config now sets that overlap, including at boot;
  `setVtxoSyncOverlap` changes it later. The default stays 24 hours.
  The indexer filters on each VTXO's last
  update in arkd's clock while the cursor is this host's, so the overlap
  must cover how far this host's clock can run ahead of arkd's: lower it
  only on an NTP-synced host.

- **`Wallet.create` and `ReadonlyWallet.create` build the class they are
  called on.** A subclass that inherits either factory now gets an instance
  of itself, typed as itself, where it used to get a plain `Wallet` or
  `ReadonlyWallet`; its constructor receives the base constructor's
  arguments. An override of `create` that delegates to `super.create()` now
  constructs the subclass too; one that does not call it is unchanged, and
  so are calls on `Wallet` and `ReadonlyWallet` themselves. The one calling
  pattern that stops working is listed under Breaking Changes.

- **`@arkade-os/swap/node`: the Node storage default.**
  `nodeSwapRepository({ network })` opens a file-backed SQLite database
  under the platform config directory (XDG /
  `~/Library/Application Support` / `%APPDATA%`) at
  `arkade/swaps/swaps-<network>.sqlite`, and is the one backend whose
  `[Symbol.asyncDispose]` closes the connection — because it is the one
  that opened it. `createNodeSqlExecutor(path)` and
  `swapDatabasePath(network)` are exported beside it. A separate subpath
  rather than a conditional import, so the browser bundle never sees
  `node:sqlite`.

- **`assertRecipientArkadeAddress` and `RecipientArkadeAddressContext` are
  root-exported.** The rotation-aware recipient check — hrp, then
  `classifyAgainstSignerSet`, refusing `UNKNOWN_SIGNER` and `EXPIRED`
  distinctly — was reachable only from inside core, while every
  ingredient it needs already was. A plugin classifying a destination
  address had to hand-roll a `serverPubKey ===` comparison, which
  rejects valid addresses mid-rotation. Nothing about the function
  changed.
- **`IReadonlyWallet.getArkadeInfo()`.** The wallet is the single place
  that knows which Arkade server it speaks to, so a plugin needs only
  the wallet, never a server URL of its own. It answers with the live
  `ArkadeInfo` and falls back to the snapshot persisted at wallet
  construction when the server is unreachable, so an offline wallet
  still answers; implemented across the standard, service-worker and
  Expo wallets. Additive for consumers, but **third-party `IWallet` /
  `IReadonlyWallet` implementations must add the method** — a
  compile-time break for external implementers only, with no runtime
  or on-disk effect. (#734)
- **`IReadonlyWallet.getArkadeReader()` and
  `IWallet.getArkadeBroadcaster()`.** Chain reads and broadcast, taken
  from the wallet rather than from a URL a caller carries. `ArkadeReader`
  is `getVtxos` + `getVirtualTxs`; `ArkadeBroadcaster` is
  `submitTx` + `finalizeTx`.
  The split is the readonly/full line: reading is a readonly capability,
  broadcasting is not. On the typed surface a readonly wallet — and
  every `toReadonly()` view — exposes no way to submit (`protected` is
  erased at runtime, so this is a compile-time boundary, not a
  sandbox); the readonly service-worker enforces it at runtime too,
  refusing `SUBMIT_TX`/`FINALIZE_TX` outright.
  `ArkadeReader.getVtxos()` queries the server for arbitrary scripts and
  is distinct from `IReadonlyWallet.getVtxos()`, which answers the
  wallet's own outputs from repositories. It is shaped as
  `getNormalizedVtxos`, so everything leaving the seam carries its
  canonical facts — the guarantee `check-provider-boundary.mjs` enforces
  inside the SDK, now extended to consumers. Deliberately not the whole
  `IndexerProvider`/`ArkProvider`: a caller reaching further would be
  talking to the server behind the wallet's back, which a service-worker
  wallet cannot even express.
  Implemented across the standard, service-worker and Expo wallets; on a
  service-worker wallet both are proxied to the worker, so a plugin
  shares the wallet's connection instead of opening a second one outside
  its rate gate and caches. Additive for consumers, but **third-party
  `IWallet` / `IReadonlyWallet` implementations must add both methods**
  — a compile-time break for external implementers only, with no runtime
  or on-disk effect. (#734)
- **`getArkadeInfo({ requireLive: true })`, and honest freshness.** The
  snapshot fallback is now opt-out for callers that must not derive from
  a cache: with `requireLive` the read throws when the operator is
  unreachable. The five covenant-deriving swap entrypoints and
  `cancelOffer` use it, restoring their pre-#734 fail-closed behaviour —
  a stale snapshot there binds a covenant to a key the operator may no
  longer co-sign for. Every read now also updates
  `getProviderConnectionState()`, so a wallet that booted offline and
  recovered stops reporting `degraded` (and the inverse stops claiming
  `online`). (#803 review)
- **An info read is now a rotation signal, not its suppressor.**
  `RestArkProvider.getInfo()` caches the digest that rides `X-Digest`;
  previously a read after the operator rotated advanced it silently, so
  arkd stopped answering `DIGEST_MISMATCH` and `onServerInfoChanged`
  never fired. `getInfo()` now emits `onServerInfoChanged` when the
  digest *moved* (boot read and the mismatch path's own refresh stay
  silent), so the wallet re-derives instead of spending on a stale
  epoch. The live `/v1/info` fetch also carries a 12s budget where the
  runtime has `AbortSignal.timeout`, keeping the service-worker snapshot
  fallback reachable on a black-holed connection. (#803 review)
- **Typed error names survive the service-worker boundary for real.**
  The structured-clone algorithm normalizes a custom `Error.name`
  (`ProviderUnavailableError`, `ReadonlyWalletError`, …) to `"Error"` —
  the earlier claim that `cause.name` survived was certified by a test
  stub that copied `name` verbatim. The worker now sends the name beside
  the error as plain data (`ResponseEnvelope.errorName`) and the page
  restores it before rejecting, so `cause.name` genuinely is the thing
  a page can branch on. Wire-compatible in both directions; against an
  older worker the page sees the clone-normalized name, as it always
  did. (#803 review)
- **`ArkInfo` renamed to `ArkadeInfo`.** The type name now matches the
  product and the accessor that returns it. `ArkInfo` is kept as a
  deprecated alias (`export type ArkInfo = ArkadeInfo`), both are
  exported from `@arkade-os/sdk`, and every existing import keeps
  resolving — nothing to change today. (#734)
- **`ArkadeConnectOptions.arkade` widened: only `getInfo` is
  required.** `submitTx` / `finalizeTx` are optional now — `getInfo` is
  what resolves the server key and checkpoint closure, which is all a
  client needs to derive, register and inspect contracts. A client
  built without the two broadcast methods throws at `.send()` on the
  pure-tapscript path — the same deferred, explicit failure an absent
  `indexer` gives `getUtxos()` and an absent `emulator` gives a covenant
  spend.
  That lets a caller already holding the server info connect with
  `arkade: { getInfo: async () => info }` and no provider of its own,
  and without a second `/v1/info` round-trip. A widening on the input,
  so every existing `Arkade.connect` call still type-checks; the
  matching narrowing on the `Arkade.arkProvider` field it hands back is
  listed under Breaking Changes above. The shape is exported as
  `ArkadeServerProvider`, so a caller building a derivation-only client
  has a name to import. (#734)
- **`@arkade-os/swap`: markets come from the cards solvers publish.** A
  registry can list a solver by key alone; its markets come from the signed
  card it publishes over Nostr (kind 38859, `d` = network).
  `DiscoveryConfig.transportCards` and `discoverMarkets({ transportCards })`
  default to `nostrCardFetcher` (`@arkade-os/swap/nostr`, optional
  `nostr-tools` peer); `null` opts out. The fetcher fills a missed delivery
  with the newest card it has seen, still subject to the discovery client's
  card-age limit. A listed solver whose card still fails to arrive (a fresh
  process whose relay is slow or dead, or a caller's own fetcher) no longer
  drops out: for up to two hours such an answer leaves the cache alone,
  `discoverMarkets` and `watchMarkets` keep serving the solver's cached
  markets, and the client never mixes cached cards into a live snapshot.
  Both ask the registry again after a minute, not on every call. A missing
  `nostr-tools` peer is not a failed delivery. The markets cache lasts ten
  minutes, not an hour, and `watchMarkets` (`@arkade-os/swap/protocol`)
  keeps a long-lived view current. Needs `@arkade-os/solver-discovery`
  0.3.0.

### Bug Fixes

- **Compiler server exit delays must be positive.** A missing server delay can arrive as zero, which previously compiled into a zero-block CSV leaf. Contract creation rejects zero alongside missing and negative delays before binding `SERVER_EXIT_DELAY`.

- **Restored Arkade contracts sign with the connected identity.** Input selection used the persisted `userKey` even though signing preflight checked the connected identity, so a missing or different stored key could skip required signatures. Both checks now use the connected identity while persisted keys continue to preserve the contract script.

- **`@arkade-os/swap`: a restore scan no longer reopens a cancelled or filled
  offer.** A client starting right after a cancel scans its deposits, and the
  indexer can still report the spent deposit as unspent. The scan wrote that
  `pending` over the stored `cancelled`, so `swaps()` showed the offer `open`
  until a later pass. A spent record now ignores a fate that shows no spend.

- **An asset operation's inputs are no longer picked by a parallel `send`.**
  `issue`, `reissue` and `burn` pick their coins without the wallet lock and
  only queue for it to submit, while `getVtxos()` and every SDK pick still
  showed those coins; a `send` that picked in that window spent the same
  coin, and the operator refused whichever submit came second. The inputs are
  now marked in flight from the moment the operation submits, as a `send`'s
  are, so other picks skip them and `reserveVtxos` refuses them.

- **`@arkade-os/swap`: the Nostr RFQ transport fails fast instead of waiting out its 30s reply
  timeout.** nostr-tools *resolves* a publish to a relay it could not connect to (with
  `"connection failure: …"`), and `send()` counted that as accepted, so with every relay
  unreachable each quote waited 30s for "no solver reply". Those results now count as failures,
  and the error lists each relay's outcome. A transport whose subscription every relay already
  dropped rejects later requests at once with `RelayUnavailable`, and a closed one with
  `TransportClosed`, without publishing. The pending reply is marked handled when it's created:
  if every relay dropped while the publish was in flight, or the publish failed, it used to
  reject with no handler attached, an unhandled rejection that ends a Node process by default.
  A failed publish also clears the reply timer.

- **`settle` no longer warns of a lingering intent the server refused.** A
  settle that fails before commit deletes its intent so the next one doesn't
  hit "duplicated input". When arkd had refused the registration (e.g.
  `INTENT_INSUFFICIENT_FEE`) there was nothing to delete, and its "no
  matching intents" answer was logged as a possibly lingering intent. That
  answer now counts as released, as intent reconciliation already treats it.

- **Swap refunds require a recognized refund spend leaf.** A claim checkpoint can be
  visible before its preimage arrives, while retaining the same transaction id. The
  lockup reader previously treated that missing witness as a refund and stopped
  watching a successful payment. Incomplete claims and unsupported spend data now
  remain unresolved until proof arrives; refund evidence must match every lockup outpoint.

- **The failsafe poll no longer reports a just-spent coin as received
  (#1083).** The stream updates the watcher at once, but the repository only
  once the event's sync lands; a poll in that gap read the stale rows and
  emitted the transaction inverted (the spent coin received, the new one
  spent), then re-emitted both on the next tick. The poll now skips a contract
  while a handler for its events is still running or settled during the read,
  and after a failed sync until a later event or reconnect syncs it.
  `ContractWatcher.startWatching` accepts a callback that returns a promise
  for this, and `ContractManager` returns its handler's.
- **`@arkade-os/swap`: an `arkade -> onchain` send no longer settles on an
  unconfirmed L1 claim.** The swap ended `settled` the moment the solver
  claimed the Arkade lockup, which only proves the solver read `P` off the
  trader's claim — not that the claim was mined. Built at the relay floor on
  every network, that claim can sit in the mempool until the solver's refund
  leaf matures on median-time-past and replaces it, taking both sides of the
  trade from a wallet already reporting success; an eviction loses the same
  money with no solver at fault, since nothing re-broadcast it. The payout now
  waits for the claim to confirm, is re-published when the chain has forgotten
  it, and is replaced at a higher fee while it stays unconfirmed. `ChainSource`
  gains two optional reads for this (`getTxStatus`, `getFeeRate`), both
  implemented by the package's Esplora sources; a chain source without
  `getTxStatus` keeps the old behaviour, and the old exposure.
- **Selected send inputs normalize their expiry before checking a funding floor.**
  JSON date strings and millisecond timestamps now receive the same expiry check
  as `Date` values, and those normalized inputs reach transaction construction.
- **Retry deadlines stay local to the funding attempt.** A tighter deadline on
  a retry no longer overwrites the durable bound of an earlier ambiguous send.
  Failed non-submission proof writes preserve the original authenticated send
  deadline error and leave the contract watched until the proof is durable.
- **Asset-payment comparisons ignore object key order.** Equivalent restored
  terms and recipients no longer conflict with their verified quote. Malformed
  stored payment terms are isolated from healthy swaps during listing and restore.
  A funded offer whose fate changes during restore remains stored and watched;
  its malformed public projection cannot poison readiness or other updates.

- **`wallet.dispose()` waits for contract events still being handled.** It
  stopped the contract watcher but returned while an event handler could still
  be syncing, so that handler could write to storage the caller had already
  closed. `ContractManager.dispose()` now returns a promise that settles once
  in-flight events and any look-ahead drain finish, `ReadonlyWallet.dispose()`
  awaits it, and an event delivered after dispose is dropped. `ContractManager`
  also supports `await using`.
- **`@arkade-os/swap`: one dead relay no longer kills a Node 22 process.**
  nostr-tools 2.25 closes a socket from its `onerror`, and Node 22's
  WebSocket re-fires `error` synchronously from `close()` on a connecting
  socket; the recursion overflowed the stack. Both relay pools now use a
  socket whose `close()` runs once.
- **`@arkade-os/swap`: a pinned card no longer stands in for an unreachable
  registry.** A local card always counts as answering, so a registry outage
  replaced the cached markets with the pins alone. Only a registry answering
  now replaces the cache. With nothing cached, the client still answers from
  the pins, as a `source: "local"` snapshot that asks the registry again
  after a minute rather than standing for the ten-minute TTL. `resolve()`
  answers from them too, without the network, so a payment rail still offers
  a pinned solver; 0.1.0-rc.24 left it out.
- **`@arkade-os/swap`: dust sent to a lockup can no longer block the trader's
  claim or refund.** Anyone can pay a lockup address, and both spends took
  every output there. A few dozen dust outputs pushed the transaction past
  arkd's `maxTxWeight`, so the refund of a send-leg lockup could never be
  built and the funds stayed stuck. `pushClaim` and
  `pushRefundWithoutReceiver` now spend at most `MAX_LOCKUP_SPEND_INPUTS` (16)
  outputs, the largest first. `pushClaim` also leaves swept outputs out
  instead of refusing the whole claim: only the sender's leaf can recover
  them. The value gate weighs every live output, not just the batch the claim
  spends. `pushClaim` returns the outputs it `spent` and how many live
  outputs it `left`, so the swap manager re-claims any remainder on a later
  pass, passing only outputs no claim has taken yet.
  `pushRefundWithoutReceiver` returns how many outputs it `left` and which it
  `spent`, and the manager keeps the swap live until none are left;
  `arkadeRefunder` skips outputs an earlier pass already refunded, which a
  lagging indexer still lists. A receive swap now settles once its claim is
  out even if swept outputs remain: `readLockupFate` takes `receiver: true`
  for that read.
- **`@arkade-os/swap`: a refund that worked is no longer marked `failed`.**
  `arkadeRefunder` remembers the outputs a partial refund spent only in
  memory, so after a restart, or with a second refunder, a read that still
  listed them made the next push name a spent output. The manager reported
  the `VTXO_ALREADY_SPENT` rejection as a failure and, past
  `refundLocktime + REFUND_MTP_LAG_SECONDS`, ended the swap `failed`. It now
  retries on the next pass, as the claim path already did, and step 1
  settles a spend that was the solver's.
- **A partial VTXO filter no longer drops recoverable coins.**
  `getSpendableVtxos` and `getVtxos` defaulted their filter as a whole,
  so any filter object, even one carrying only `maxSyncAgeMs`,
  `watchedOnly`, `genericallySpendableOnly` or `requireSynced`, turned
  `withRecoverable` off and silently left swept-but-unspent VTXOs out.
  Each flag now defaults on its own, `withRecoverable` to `true` and
  `withUnrolled` to `false`, and an explicit `false` still applies.
  `getVtxos({ withUnrolled: true })` now returns recoverable coins too.

- **`BIP21.parse` no longer lowercases the address in a URI, and
  `BIP21.create` no longer lowercases the one it writes.** Base58 is
  case-sensitive, so `bitcoin:mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn` parsed
  as a *different* address — and silently, because `isBtcAddress` admits
  a lowercase base58 string, so the corrupted address passed
  classification and whatever it decoded to is what a rail would have
  funded. Bech32 is unaffected either way: BIP173 forbids a case *mix*,
  not upper case, and every decoder here takes an all-upper address.
- **The `ark=` BIP21 parameter is matched case-insensitively.** Bech32m
  permits an all-upper address and `ArkAddress.decode` accepts one, so a
  case-sensitive prefix test dropped — with a `console.warn` — an
  address that `arkTarget` claims happily when it arrives bare. Same fix
  in `BIP21.create`. One destination classifying differently bare than
  as a parameter was the defect; both forms now agree.

- **Settlement forfeits a VTXO past expiry that the operator has not
  swept.** The forfeit-skip decision read `canRecoverOnchain`, which is
  true for any VTXO past its wall-clock expiry, so renewing one whose
  batch output the operator never swept sent no forfeit and arkd failed
  the batch with `missing forfeit transactions`. Settlement, delegation
  and Arkade batches now decide with `requiresForfeit`, mirroring arkd's
  `Vtxo.RequiresForfeit()`: only swept or unrolled VTXOs skip the
  forfeit, whatever their expiry. Because the delta sync never revisits
  a coin swept after its cursor, `settle` now refreshes the swept state
  of expired inputs before deciding, so an already-swept VTXO is not
  given a forfeit the operator allocated no connector for.

- **`programFromArtifact` reads time-based CSV literals.** A literal
  relative timelock in an `arkadec` artifact is the encoded BIP68
  sequence, but the reader tagged every literal as a block count, so a
  512-second literal such as `4194314` (bit 22 set) failed to build with
  `Expected Number blocks <= 65535`. Literals are now decoded: `4194314`
  reads as 5,120 seconds and builds the artifact's own script bytes. A
  literal that does not round-trip through BIP68, such as `70000`, is
  refused when the artifact is read. (#1012)

- **`programFromArtifact` binds a `$param` CSV operand as a BIP68
  sequence, not a block count.** The compiler emits a bare `<param>`
  placeholder for a CSV operand and both it and the delegatee push the
  parameter's raw value, which is the sequence. The reader tagged such
  an operand `blocks`, so a seconds-domain exit delay could not be
  built at all (`exitDelay = 4194472` threw `Expected Number blocks <=
  65535`), and any delay a third party derived from the same artifact
  pushed different bytes — a different address. An artifact CSV operand
  now carries a new `sequence` kind in the Program format, decoded when
  the parameter is bound with the same canonical check the literal path
  uses; a value with the disable flag set or bits outside the value and
  type fields is refused and names the parameter. A blocks-domain
  sequence equals its block count, so every value that built before
  builds the same bytes. Hand-written `blocks`/`seconds` programs are
  unchanged. `ArtifactWitnessElement` also accepts the `encoding` field
  `arkadec` tags signature witness items with.

- **The missing-`EventSource` warning no longer promises polling.**
  `ContractWatcher` warned it was "falling back to polling", but for the
  wallet's own contracts its failsafe poll replays the wallet repository
  rather than the indexer, so without server-sent events those contracts
  see new and spent VTXOs only when the wallet syncs, on a read or
  `refreshVtxos()`. Watch-only scripts are still polled against the
  indexer. The warning now says both.

- **`vtxoSyncMaxAgeMs` is validated however it is set.** Only the
  per-read `maxSyncAgeMs` was checked; `setVtxoSyncMaxAge` and the
  `ContractManager.create` config accepted any number, and `Infinity`
  silently stopped every read from syncing. Both now reject a value that
  is not a non-negative safe integer, as the per-read option does. The
  manager keeps its own copy of the config, so mutating the object passed
  to `create` no longer reconfigures it, and `setVtxoSyncMaxAge` no longer
  writes into the caller's object.

### Performance

- **Transaction history stops rescanning the VTXO list per VTXO.**
  `buildTransactionHistory` rescanned every VTXO the wallet ever held, spent
  ones included, two to four times per VTXO. Refreshes made it worse, because
  they leave no row to stop the rescan. The cost grew with the square of a
  list that only grows: on Hermes, `getTransactionHistory` blocked the JS
  thread for 3–4 s. The builder now indexes the VTXOs once per call, and a
  9k-VTXO history takes ~30 ms instead of ~3 s. Output is unchanged.

- **A wallet registers its baseline contracts in one batch.**
  `initializeContractManager` created each baseline contract (the default,
  delegate and boarding scripts, per signer and timelock) with its own
  `createContract`, so a new contract repository read the indexer once per
  contract and re-posted the whole subscription after each one: eight
  sequential round trips for four contracts. It now hands the list to
  `createContracts`, which persists the rows in the same order, hydrates them
  with one indexer read and posts the subscription once. Registration order,
  and with it first-wins on a script two kinds share, is unchanged. A wallet
  whose contract repository is not persisted paid this on every start.

- **Wallet construction asks the delegate for its key alongside server
  info.** `getDelegateInfo()` started only after `getInfo()` resolved,
  though neither depends on the other, so every wallet with a delegate paid
  both round trips back to back before it could build its scripts — in a
  service worker, on every page load. Both requests are now in flight
  together. A delegate that fails or is unreachable still leaves the wallet
  on the default script.

- **`setupServiceWorker` no longer waits for the worker update check.** It
  awaited `registration.update()`, a fetch of the worker script, before
  returning the worker that was already active, so every
  `ServiceWorkerWallet.setup()` paid a round trip to the app's own origin
  first, and failed outright whenever that fetch failed, offline included.
  The check still runs and still picks up a newer worker; setup no longer
  waits on it, and a failed check is logged instead of thrown.

- **`getVtxos` and `getBalance` no longer read spent history.** Both
  loaded every stored VTXO row, spent ones included, and dropped the
  spent ones in memory. They now ask the repository for unspent rows
  only, the read `getSpendableVtxos` already uses, which IndexedDB
  serves from the `scriptUnspent` index. Results are unchanged:
  `getVtxos` still reads spent rows when `withUnrolled` is set, because
  an unrolled coin is returned even when spent, and the balance buckets
  already skip every spent coin.

- **The service worker's balance and coin reads skip spent history too.**
  `GET_BALANCE`, and `GET_VTXOS` unless unrolled coins are requested, now
  read unspent rows only. These back `ServiceWorkerWallet.getBalance` and
  `getVtxos`, which do not go through the `Wallet` methods above. Rows
  under one contract script give the same result as before. One legacy
  case changes: a stale copy of an outpoint stored under a different
  script used to be counted or hidden depending on which contract the
  worker read first; it is now counted whenever its own row is unspent,
  as `getSpendableVtxos` already does.

- **`ContractManager` starts from the contracts it watches.** Startup
  read every contract row, `retained` ones included, and seeded the
  watcher from each one's stored VTXOs, so a service that retires its
  finished contracts still paid for its whole history at every start.
  It now reads `watched` and `awaiting-funds` rows only. Retained rows
  stay in the repository, where `getContracts`, `getContractsWithVtxos`,
  annotation and history already read them, and re-watching one with
  `setContractWatchState` registers and subscribes it then. For that,
  `ContractWatcher.updateContract` now registers a watched contract it
  does not hold instead of throwing, and ignores a retained one.

- **Every contract repository answers watch reads from an index.** The
  startup read above, and a watch read narrowed by type such as
  `getContracts({ type, watch })`, now seek their few live rows instead
  of walking every contract, or every contract of that type, page by
  page. SQLite indexes the watch state, and IndexedDB does from schema v6
  (see Breaking Changes). Realm already indexed `watch`, but a typed read
  and every page after the first walked past that index; each live state
  is now queried on its own, which the index serves. A row stored
  without a watch state still counts as `watched`. The in-memory
  repository still filters in memory. The Expo background poll now
  reads only watched and awaiting-funds contracts too, instead of every
  row.

- **Hot paths no longer wait out independent reads.** Boarding history fetched
  each address, then each output's spend status, one after another; exit
  walked each VTXO chain and each confirmation the same way, and a batch of
  received VTXOs captured exit branches one by one. Those reads now run
  together. The first failure is still the one reported, and a duplicate
  outpoint in the service-worker snapshot is still claimed by the earlier
  contract. Spend checks overlap the chain tip with the wallet descriptor.
  Recovery and an expiry read overlap the coin list with the chain tip, and
  deprecated-signer classification overlaps VTXOs with boarding. A quote that
  needs both a claim secret and a refund key, or a refund key and server info,
  starts both at once. Restore does the same with contract-manager setup,
  the static descriptor and server info. Delegate info overlaps server info.
  None of these share a result, and a step that writes what the next step
  reads is unchanged.

- **Boarding history stops asking the explorer for spends it already lists.**
  On every history read, `getBoardingTxs` asked for the spend status of every
  boarding output, although the address's own transaction list already names
  each spender. It now asks only about outputs no listed transaction spends,
  mostly deposits not yet settled. The Electrum provider now returns each
  transaction's inputs (`vin`) from `getTransactions` and `watchAddresses`, so
  it benefits too: a settled output cost three or four sequential Electrum
  round trips, plus a fetch of every other transaction at an address that
  received more than one deposit. Output is unchanged.

### Internal

- **Executor contracts reuse the SDK compiler and spending paths.** The
  Executor's duplicate artifact assembler and forfeit/exit selection could
  drift from the core implementation. Template bindings now feed
  `programFromArtifact` and `ArkadeProgramScript`, and the existing path
  helpers share the Executor CSV lookup with onchain preflight.

- **Dev-tooling dependency overrides raised past every high and critical
  advisory.** `pnpm audit` reported 3 critical and 36 high findings, all in
  development tooling (`vitest`, `tsup`, `typedoc`) or in the `expo` and
  `async-storage` peer installs, never in the SDK's runtime `dependencies`.
  The `pnpm-workspace.yaml` overrides for `@xmldom/xmldom`, `node-forge`,
  `vite`, `brace-expansion`, `shell-quote`, `js-yaml` and `markdown-it` now
  sit at the patched floors, and new ones cover `tinypool` (prototype-pollution
  RCE gadget, pulled in by `vitest`), `image-size`, `browserslist`,
  `compression`, `zod`, `nanoid` and `source-map-js`. `pnpm audit --audit-level high` now
  reports none. Published packages are unchanged.
- **`vitest` and `@vitest/coverage-v8` move to 4.1.12.** Two moderate
  advisories on `vitest` and `@vitest/mocker` (path traversal and code injection
  through an unauthenticated manual mock) are fixed only from 4.1.11 on. The
  move also retires the `tinypool` override, since 4.x no longer depends on
  `tinypool`. One `syncOnchain` test now searches the `console.warn` calls
  instead of reading the first, because a background sync left over from the
  previous test can warn into the same spy, and six test files have type
  annotations adjusted for vitest 4's stricter mock typings. No source change.
- **Overrides cleaned up and an audit gate added to CI.** `markdown-it` is
  capped below 15, because the `>=14.3.3` floor resolved to 15, which
  needs `linkify-it` 6 and crashed `typedoc`. `minimatch` moves to 11 for every
  consumer except `typedoc`, which calls `matchOne`, removed in 11, so it keeps
  10.x. That leaves one moderate advisory on `minimatch` with no fix reachable
  through `typedoc`. `glob` 13 moves to 14. The `zod` override is scoped to
  `@expo/cli`, the one package that asks for zod 3 and is forced to 4 so the
  audit stays clean. The CI `check` job now runs `pnpm audit --audit-level
  high` and fails on any new high or critical advisory.

## [0.1.13] - 2026-11-21

### Bug Fixes

- **`@arkade-os/swap`: repeat asset RFQs derive distinct deposits.** Clients
  prefer `asset-swap-directed-nonce`, which binds a hash of the request ID to
  the covenant through a dedicated compiler artifact in each payout direction.
  Equal terms on separate requests can now settle independently.
  The client still negotiates `asset-swap-directed` with older solvers and can
  recover previously funded deposits.

## [0.4.77] - 2026-09-30

### Breaking Changes

- **The IndexedDB wallet database moves to schema v4.** `DB_VERSION`
  goes from 3 to 4 to add a `scriptUnspent` index on the VTXO store;
  existing rows are backfilled in one paged pass on upgrade, so no
  manual migration is needed. An older SDK cannot reopen a v4
  database, so a downgrade after upgrading fails to open storage.
  `IndexedDBStorageAdapter` no longer defaults its `version` to the
  wallet schema version and opens at the database's current version
  when none is passed. (#991)

### Features

- **`programFromArtifact` reads `arkadec` compiler artifacts into a
  `Program`.** The new reader (with `isContractArtifact` and the
  `ContractArtifact` type, exported from the arkade entry) converts
  the JSON the compiler writes, including constructor pubkeys tweaked
  by a covenant (the new `TweakedSigner` signer form). `parseArtifact`
  now refuses an `arkadec` artifact by name instead of turning its
  spend-group array into functions named `"0"`, `"1"`, ...; byte
  `0xdc` is named `OP_CHECKTIME`. (#958)
- **Scoped and bounded funding reads for `getSpendableVtxos`.** The
  filter is now `GetSpendableVtxosFilter`, which adds opt-in
  `watchedOnly`, `genericallySpendableOnly`, `maxSyncAgeMs` and
  `requireSynced`. Wallet repositories gain an optional
  `getVtxosForScripts` bulk read, implemented by the in-memory,
  IndexedDB, SQLite and Realm backends, and the built-in coin
  selectors are scoped to eligible contracts. `hasTerminalSpend` is
  renamed `isVtxoSpent`; the old name stays as a deprecated alias.
  (#991)

### Bug Fixes

- **`send` no longer creates change below the operator's VTXO
  minimum.** Coin selection now keeps adding coins until a positive
  change output meets `vtxoMinAmount` (and dust when it carries asset
  change), and falls back to an exact BTC-only subset with no change
  when the balance cannot produce valid change. With an explicit
  `selectedVtxos`, change below the minimum is refused with an error
  naming both amounts. (#987)

### Performance

- **Contract VTXOs are grouped in one pass.** `ContractManager` builds
  the per-contract VTXO grouping in a single sweep instead of
  filtering once per contract. (#990)

## [0.4.76] - 2026-09-25

### Features

- **`available` balance reserves one dust carrier while assets are
  held.** An Arkade asset rides on a dust-sized carrier output whose
  sats move only with the asset, so when any available VTXO carries
  assets, `getBalance().available` is reduced by one dust amount on
  both the main-thread and service-worker paths. `getDustAmount` now
  accepts an `IReadonlyWallet` or `undefined` and falls back to the
  default threshold. (#975)

### Bug Fixes

- **`BIP21.create` writes the amount as a plain decimal.** It formatted
  the BTC amount with `String()`, which switches to exponent notation
  below `1e-6`, so any amount under 100 sats came out as `amount=1e-7` —
  outside BIP21's `*digit [ "." *digit ]` grammar, and rejected by the
  SDK's own `BIP21.parse`. Amounts are now written with at most 8
  decimals and no trailing zeros, which also drops float noise
  (`0.30000000000000004` → `0.3`) and rounds sub-satoshi precision to the
  satoshi.

### Performance

- **Contract tapscripts are memoized across syncs.** `ContractManager`
  keeps derived tapscripts for its lifetime, keyed on type, script and
  params and bounded to 1024 entries, instead of re-deriving every
  contract on each bulk sync. A hit is only reused while the handler
  that derived it is still registered. `TapscriptDeriving`
  implementations must now be pure in type and params. (#984)

## [0.4.75] - 2026-09-23

### Features

- **Arkade opcode table gains `PUSHEXPIRY`, `CHECKTIME`, `TUNNEL` and
  the intent opcodes.** The table now covers `0xc3`-`0xf8`, matching
  what the emulator and compiler artifacts already use. (#967)

### Bug Fixes

- **Collaborative exits pay the destination exactly.** New
  `Ramps.offboardExact` prices the output fee on the destination
  amount and sources it on top, replacing `onchainRail`'s fixpoint
  gross-up, which could short-pay the recipient on a non-converging
  fee schedule and charged the fee on the wrong output. Both exits now
  refuse change above `vtxoMaxAmount` with the new
  `OversizedChangeError` before submitting, and the `onchain` quote
  includes the change output's own fee. (#956)
- **HD unilateral-exit sweeps are signed with the right key.** Sweeps
  now route through the wallet's descriptor-aware signer router
  instead of always signing with the identity key, so a VTXO on a
  rotated HD descriptor can be swept. (#959)
- **`Arkade.connect` takes the address network from the server.** A
  contract created without an explicit `network` against a signet,
  regtest or mutinynet server previously got a mainnet (`ark1...`)
  address; it now uses `getInfo().network`. An explicit `network`
  still wins. (#962)
- **A look-ahead failure at startup no longer aborts wallet
  construction.** A transient provider error while probing the HD
  look-ahead band is recorded as an owed refill, retried on the next
  contract event, and reported as a degraded sync instead of throwing.
  (#965)
- **A just-recorded spend survives a stale indexer response.** A
  `send` that left change could have its inputs restored to unspent by
  an indexer sync that had not caught up yet, re-offered to coin
  selection and rejected by the operator. Spends this process recorded
  are now held in memory for 60 seconds against such a sync. (#966)

### Performance

- **Boarding addresses are fetched concurrently.** Boarding UTXO lookup
  on wallet initialization queries all boarding addresses in parallel
  instead of one at a time, and saves UTXOs only once every fetch has
  succeeded. (#964)

## [0.4.74] - 2026-09-19

### Features

- **A payment request can name the VTXOs it spends.**
  `PaymentRequest.selectedVtxos` carries the caller's selection with
  `SendParams.selectedVtxos` semantics (taken whole, a shortfall is an
  error). The `ark` and `onchain` rails honour it; the swap rails drop
  themselves rather than ignore it. `Ramps.offboard` gains a trailing
  `vtxos` parameter for a partial exit, and an explicitly named input
  whose fee exceeds its value is refused. `NormalizedExtendedVirtualCoin`
  is now exported. (#948)
- **`watchScript` and `unwatchScript` accept a set.** Both now take
  `string | string[]`; a set is registered or dropped in one
  subscription update with one batched indexer read. Single-script
  calls are unchanged. (#955)

### Bug Fixes

- **A partial offboard now pays for its change output.**
  `Ramps.offboard` priced its inputs and exit output but not the
  offchain change output, so any partial offboard under a nonzero
  `offchainOutput` fee was rejected by the server. The change fee is
  now solved to a fixpoint, a schedule where it never settles is
  refused, and a fee that outruns the change emits no change output.
  (#950)
- **Expo no longer sends Arkade headers to the indexer origin.**
  `getExpoFetch` added `X-Build-Version` / `X-SDK-VERSION` to every
  request, which fails CORS preflight on an indexer deployed on its
  own origin. Only `ExpoArkProvider` sends them now. (#927)

## [0.4.73] - 2026-09-15

### Bug Fixes

- **Wallet submits verify the operator's cosignature.**
  `submitOffchainTx` had a server-signature check that the wallet
  never enabled, so a txid-matching PSBT the server never signed was
  finalized. The wallet now enables it, checking each signature
  against the key the spent leaf names (the active signer or a
  deprecated one). (#923)
- **Settlements are validated against the intent proof when no
  recipients are passed.** `createArkadeBatchHandler` skipped both
  validation gates without an explicit `recipients` list; it now
  falls back to the outputs signed in the intent proof. Asset
  assignments still need the explicit list. (#922)
- **`settle` fails when the commitment tx omits a boarding input.**
  It previously continued silently and signed the VTXO forfeits,
  leaving the boarding input behind. Arknotes are exempt. (#921)
- **Delegation is scheduled at least one operator session before
  expiry.** The default `delegateAt` is now the later of 10% of
  remaining lifetime and `sessionDuration` before the earliest expiry,
  so a short-lived VTXO is no longer scheduled too late to renew.
  (#912)

### Internal

- **Regtest stacks run on arkd v0.9.16.** (#908)

## [0.4.72] - 2026-09-10

### Features

- **Wallet restore hooks.** `registerWalletRestoreHook(wallet, hook)`
  registers a plugin callback that runs after `restore()` completes,
  on both the main-thread and service-worker wallets; it returns an
  unregister function, and hook failures are collected into an
  `AggregateError`. (#901)
- **`RouteQuote.validUntil`.** A quote can now state how long it is
  good for as a typed optional field instead of only in `meta`;
  absence means the rail has nothing to state, not that the quote
  never expires. (#874)
- **`createContracts` registers a set of contracts in one indexer
  round trip.** Optional on `IContractManager`, so custom
  implementations keep compiling; a part-way failure does not leave
  persisted rows unwatched. (#897)

### Bug Fixes

- **Provider reads have a 30-second deadline.** `baseFetch` now bounds
  GET and HEAD requests with `READ_TIMEOUT_MS`, so a silently dropped
  connection surfaces as a retryable `ProviderUnavailableError`
  instead of hanging the retry ladder and the wallet's spend lock.
  Writes stay unbounded, and a caller-supplied signal always wins.
  The emulator's info read now goes through the same boundary. (#884,
  #887)
- **Transaction history is gated like balance.** Coins at gated
  contracts (such as a swap offer covenant) were counted as the
  wallet's own change, which cancelled out funding, fill and cancel
  rows. History now treats them as an external counterparty and tags
  those rows `"gated"`. (#859)
- **A `vtxo_spent` from the failsafe poll now carries the row that records
  the spend.** `ContractWatcher.pollContracts` reported the difference
  using its *cached* rows, and those were unspent when cached — so a
  poll-derived `vtxo_spent` stated `isSpent: false`, `spentBy: ""` and no
  `arkTxId` on an event whose whole meaning is that the output was spent.
  Anything reading a spend txid off these events saw nothing to bind the
  spend to, including `Wallet`'s own subscription, which forwards them as
  `spentVtxos`. The poll now takes spent rows from the repository query it
  was already making — no extra read — and emits the stored row, falling
  back to the cached one when storage has nothing fresher. **Grep your
  `vtxo_spent` handlers for `spentBy`, `arkTxId` and `isSpent`**: fields
  that were always empty on the poll path are now populated, and a handler
  branching on `!vtxo.isSpent` inside a spend handler now takes the other
  branch. (#864)

### Performance

- **Identical in-flight VTXO reads share one request.**
  `RestIndexerProvider` serves concurrent identical
  `/v1/indexer/vtxos` reads from a single wire request, while each
  caller still gets its own converted coins. (#876)
- **Opt-in staleness budget for the pre-send sync.**
  `ContractManagerConfig.vtxoSyncMaxAgeMs` lets an embedder serve
  `getContractsWithVtxos` from the repository when a full sync ran
  within the budget. The default `0` keeps the old always-sync
  behaviour, and a connection reset clears recorded freshness. (#882)

## [0.4.71] - 2026-09-08

### Breaking Changes

- **`ContractEvent` gains contract-less `vtxo_received` /
  `vtxo_spent` variants.** Code that narrows on `type` and then reads
  `event.contract` no longer compiles; narrow with the new
  `isContractVtxoEvent` first. (#857)

### Features

- **Watch-only scripts on `ContractWatcher`.** `watchScript`,
  `unwatchScript` and `getWatchedScripts` (optional on
  `IContractManager`, implemented by both shipped managers and the
  service-worker wallet) report VTXO activity at a script the wallet
  does not own, without persisting it or counting it in balance,
  recovery or history. Delivery is at-least-once and re-announces on
  restart. `WatchedScript` and `ContractVtxoEvent` are exported. (#857)

## [0.4.70] - 2026-09-08

### Breaking Changes

- **`onchainRail` requires a fee source, and `RouterContext.wallet` is
  `IWallet`.** `onchainRail()` is now `onchainRail({ feeInfo })` and
  throws at construction without one; use the new
  `walletFeeSource(wallet)`. `RouterContext.wallet` is typed `IWallet`
  instead of the concrete `Wallet`, so a custom rail reading
  `Wallet`-only members must take them as constructor dependencies.
  `createDefaultPaymentRouter` callers are unaffected. (#851)

### Features

- **`PaymentRouter` gets an asset dimension.** `PaymentRequest` gains
  optional `assets` and `RouteQuote` an optional `assets`
  (`{ delivered, spent }`) view; the existing sats fields keep their
  meaning. A new `ark-asset` rail (`arkAssetRail`, `ASSET_CARRIER_SATS`)
  pays an Arkade address in an asset and is in the default router, and
  every BTC-only rail now refuses a request carrying an asset instead
  of paying only its carrier sats. (#838)

### Bug Fixes

- **`EsploraProvider.getChainTip` falls back to `/v1/blocks`.**
  Mempool-backend-only explorers return 404 on `/blocks`; the provider
  now retries `/v1/blocks` on a 404 and fails immediately on other
  errors. (#637)

## [0.4.69] - 2026-09-04

### Features

- **`waitForIncomingFunds` is cancellable.** It accepts
  `{ signal, timeoutMs }` (`WaitForIncomingFundsOptions`) and rejects
  with the new `AbortError` on cancellation, tearing down its watchers.
  It also rejects when the underlying subscription fails instead of
  hanging. (#830)

### Bug Fixes

- **Esplora address watchers no longer leak HTTP pollers.** A watcher
  stopped during its async setup kept a 15-second full-history poll
  running forever. Teardown is now tracked across awaits, watchers of
  the same address set share one refcounted transport, polling uses
  capped exponential backoff, and the WebSocket-to-HTTP fallback logs
  a warning. (#830)
- **A late address-watch baseline is anchored on chain height.** When
  the initial history fetch fails, the chain height at watch start is
  recorded so transactions confirmed above it (and unconfirmed ones)
  are still reported as new when the baseline is later adopted.
  `ExplorerTransaction.status` declares the optional `block_height`.
  (#833, #840)
- **Electrum `getChainTip().time` is median-time-past.**
  `ElectrumOnchainProvider` returned the tip header's own `nTime`,
  which can mature a seconds-based timelock early; it now computes the
  11-block MTP, cached per tip hash, matching `EsploraProvider`. (#837)

### Performance

- **The HTTP watcher fallback probes address stats before refetching
  history.** Each poll cycle first reads `/address/{addr}` activity
  counts and fetches full history only when they changed or something
  is pending in the mempool; a backend without the endpoint falls
  through to history. (#834)

## [0.4.68] - 2026-09-03

### Breaking Changes

- **VHTLC covenant leaves are enabled by one `nonInteractiveParameters`
  option.** `VHTLC.Options.nonInteractiveClaim` and
  `nonInteractiveRefund` (including `withoutReceiver` and the `strict`
  claim bound) are removed; `nonInteractiveParameters: {
  emulatorPubkey, receiverPkScript, senderPkScript }` builds all three
  covenant leaves, byte-identical to before. The pre-timelocked-refund
  shape stays expressible via `legacy: "preTimelockedRefund"`.
  `VHTLCV2ContractParams` changes the same way; stored rows read back
  unchanged, but rows written with only one leaf, two different
  emulator keys, or `strict` keys are refused at deserialize. (#818)

### Bug Fixes

- **PSBT signing and tree validation are hardened.** `SingleKey` and
  `SeedIdentity` now refuse to sign an input declaring
  `SIGHASH_NONE` or `SIGHASH_SINGLE` variants (allowed: `DEFAULT`,
  `ALL`, `ALL|ANYONECANPAY`), returned checkpoints are checked the same
  way before signing, and `TxTree` rejects a node with a nonzero
  locktime or non-final sequence. `assertAllowedSighashTypes` is
  exported. (#819)
- **Exited VTXOs are kept out of renewal, recovery and cash-claim
  paths.** `isVtxoExpiringSoon` and `getExpiringAndRecoverableVtxos`
  no longer return unrolled coins, `getSpendableVtxos` logs the exited
  coins it drops, and `ArkadeContract.getUtxos` no longer trusts
  server-side `spendableOnly` on its no-manager path. (#817)

## [0.4.67] - 2026-08-31

### Breaking Changes

- **`OnchainProvider` gains a required `getRawTransaction`.** Both
  shipped providers implement it (Esplora reads `/tx/{txid}/hex`); a
  custom `OnchainProvider` must add it. (#809)
- **Unrolled VTXOs are no longer Arkade-spendable.** A VTXO with
  `isUnrolled: true` was counted in `available` and selectable for
  send, renewal and recovery, all of which fail at the server. It now
  moves to a new `unrolled` bucket on `WalletBalance` /
  `OffchainBalance` (inside `total`), `canSpendOffchain` and
  `canRecoverOnchain` refuse it, the new `canSweepOnchain` claims it,
  and `classifyCashVtxos` reports a new `exited` reason. (#816)

### Features

- **`getNewAddresses` mints fresh receive and boarding addresses.**
  `getNewAddresses({ types, forceNew })` allocates `default` and/or
  `boarding` addresses from a single new HD index, registers them as
  watched contracts without changing the advertised `getAddress()`,
  and returns `{ address, contract, signingDescriptor }` entries.
  `forceNew` throws `WalletCannotAllocateAddressError` on a wallet that
  cannot allocate; an empty `types` list is rejected. Available on
  `ExpoWallet` and `ServiceWorkerWallet`, with
  `isAddressAllocationCapable` for feature detection.
  `getNewBoardingAddress` is deprecated. (#810)
- **`CachingArkProvider` caches `getInfo` with a TTL.** A decorator
  over any `ArkProvider` (default 60s TTL) that is refreshed by
  server-info change events. `RestArkProvider` now also emits
  `onServerInfoChanged` when a routine `getInfo` refresh returns a
  changed digest, not only after `DIGEST_MISMATCH`. (#676)
- **Exit-observed hook.** `OnExitObserved`, `exitObserverFor` and
  `notifyExitObserved` let `Unroll.sessionFor` and
  `UnilateralExit.execute` mark a VTXO unrolled locally when this
  wallet performs the exit. (#816)
- **VHTLC non-interactive refund-without-receiver leaf.** An opt-in
  ninth leaf lets a sender who goes offline be refunded to a
  pre-committed destination after `refundLocktime` with only the
  server and emulator co-signer; the vhtlc-v2 contract handler
  round-trips the flag. Off by default because it changes the
  address. (#812)
- **Prevout transaction resolution for emulator v0.0.7.**
  `resolvePrevTxs`, `attachPrevArkTxs`, `attachPrevoutTxs`,
  `withPrevTxs` and `PrevTxUnavailableError` attach the prevout
  transactions the emulator now requires; covenant spends and intent
  proofs carry them, and arkd-direct paths are unchanged. (#809)

### Bug Fixes

- **A rejected 1P1C package no longer reports success.**
  `/txs/package` answers HTTP 200 even when Bitcoin Core rejects every
  transaction; the provider now inspects `package_msg` and throws with
  the per-transaction errors, so the exit executor stops waiting on a
  refused broadcast. (#807)
- **Graph-mode exits quote enough funding.** `fundingRequiredSats`
  omitted the final change output's dust floor, so depositing exactly
  the quoted amount stranded the last CPFP bump. Estimate and prepare
  now add one dust floor. (#806, #808)
- **Signer-rotation migration reads a settled signer.** The migration
  pass now drains an in-flight `onServerInfoChanged` rotation before
  reading signer-derived state, and `report.rotated` reflects a
  rotation applied by its own refresh. (#804)
- **Service-worker events are pushed immediately.** Contract, VTXO,
  UTXO and settle/renew/recover/migrate progress events no longer wait
  for the next tick (up to `tickIntervalMs`); the bus has a push
  channel, and discarded batches are logged at debug. (#813)

### Internal

- **Formatting moved from Prettier to Biome**, and `noImplicitReturns`
  is enabled. (#786, #814)

## [0.4.66] - 2026-08-24

### Features

- **`toXOnly` key normalizer.** Exported helper that converts a 33-byte
  compressed or 32-byte x-only key to x-only and throws on anything
  else. Every internal site that stripped a prefix inline now uses it,
  so a malformed server, delegate or cosigner key fails loudly instead
  of being truncated into a wrong key. (#780)
- **`sweep_tx` transaction notifications.** `getTransactionsStream`
  now yields a `sweepTx` arm (`SweepTxNotification`, with
  `sweptVtxos` outpoints) instead of dropping the event; frames are
  typed as `TxNotificationEvent`. (#781)
- **`ArkInfo.maxTxWeight` and `maxOpReturnOutputs`.** Both server
  limits are surfaced from `GetInfo` and round-trip through the cached
  info snapshot. A missing or zero value reads as `undefined`
  (unadvertised). (#782)
- **Unpaged `getVtxos` returns every VTXO.** A query with no
  `pageIndex`/`pageSize` is now paged to exhaustion internally (500
  per page, following the server cursor) and returned without a
  `page`, instead of a silent server-chosen prefix. Explicitly paged
  queries are unchanged; `DEFAULT_VTXO_PAGE_SIZE` is exported. (#783)
## [0.4.65] - 2026-08-20

### Features

- **`VHTLC.ScriptV2` can be denominated in an Arkade asset, with an
  opt-in strict claim.** A new optional `asset: { txid, groupIndex }`
  makes the two non-interactive covenant leaves also require the
  output to hold at least the input's amount of that asset (the sat
  covenant is kept alongside it). `nonInteractiveClaim.strict` adds
  quoted-amount bounds on the claim leaf only. An `asset` with neither
  covenant leaf is refused; omitting both options leaves every script
  byte unchanged. The `vhtlc-v2` handler round-trips both fields. (#763)
- **Asset-ID encoding vectors ship as a package export.**
  `asset.ASSET_ID_VECTORS` pins the identity, covenant-push, offer-TLV
  and RFQ pair-leg encodings so other implementations can test against
  the same bytes. (#767)
- **Shared IndexedDB connection helpers are exported.**
  `createManagedConnection` (with `ManagedConnection` and
  `ConnectionDisposedError`) plus `promisifyRequest`,
  `awaitTransaction`, `deleteByIndex` and `getAllByIndexValues`, so
  plugin repositories reuse the SDK's reopen and commit handling. (#765)

### Bug Fixes

- **IndexedDB repositories recover from a closed connection.** Every
  repository cached its `IDBDatabase`, so a `versionchange` or abnormal
  close bricked the store until reload. Wallet, contract, intent and
  virtual-tx repositories now reopen on the next call. (#765)
- **IndexedDB writes report success only once committed.** Most
  `readwrite` transactions in the wallet and contract repositories
  resolved on request success, so a quota or eviction abort could roll
  back a write the caller was told had landed. (#765)
- **A blocked IndexedDB upgrade fails instead of hanging.** An open
  blocked by another connection now rejects with
  `DatabaseUpgradeBlockedError` after `BLOCKED_UPGRADE_TIMEOUT_MS`
  (10s) and can be retried, rather than stalling the first repository
  call indefinitely. (#759)

## [0.4.64] - 2026-08-18

No SDK changes; released alongside `@arkade-os/swap`.

## [0.4.63] - 2026-08-17

### Features

- **Activity resolvers can declare an outcome.** `GroupMembership` and
  `ActivityIntent` gain an optional `outcome` string, an opaque machine
  token (e.g. `"failed"`, `"refunded"`) merged first-writer-wins across
  resolvers sharing a `groupId`, like `label` and `kind`. (#753)
- **`runInTransaction` and `sanitizeTablePrefix` are exported from the
  SQLite subpath.** Lets repositories outside the SDK share the one
  write chain per executor instead of opening a second over the same
  connection. (#758)

### Bug Fixes

- **The spending-gate log names a missing handler.** A VTXO excluded
  because its contract type has no registered handler in this build was
  logged with the same "not generically spendable" text as an ordinary
  refusal; it now gets its own message. Which VTXOs are excluded is
  unchanged. (#754)

## [0.4.62] - 2026-08-13

### Breaking Changes

- **`contractPreimage` takes an options object.** The third parameter
  changed from `stored?: Uint8Array` to
  `{ stored?: Uint8Array; salt?: Uint8Array }`. (#744)

### Features

- **Static wallets derive swap preimages from a public per-swap salt.**
  `provisionClaimSecret` now derives the preimage for single-key wallets
  from a 32-byte salt kept in the clear on the record
  (`ProvisionedClaimSecret.salt`), so only signers that cannot sign
  deterministically still store one. Adds `signSchnorrDeterministic` on
  `SingleKey` and `SeedIdentity`, `ARKADE_SALTED_PREIMAGE_TAG` and
  `buildSaltedPreimageMessage`. (#744)
- **`send` accepts the caller's inputs and a recipient taptree.**
  `IWallet.send` also takes a `SendParams` object whose `selectedVtxos`
  are spent exactly as given (a shortfall is an error, not a top-up),
  with asset packets built correctly. `Recipient.tapTree` publishes
  `PSBT_OUT_TAP_TREE` on that output and is refused unless it derives
  the recipient address. Custom `IWallet` implementations must accept
  the new argument form. (#730)
- **Balance splits the unavailable remainder into `gated` and
  `intentLocked`.** `WalletBalance` reports the two causes as disjoint
  buckets so `settled + preconfirmed === available + gated +
  intentLocked`; no existing field changes value. (#751)

### Bug Fixes

- **Contract preimage edge cases.** `contractPreimage` length-checks a
  stored preimage, including an empty one; the salted arm no longer
  swallows foreign-key and cannot-sign errors into a stored-preimage
  fallback; and the payment-hash guard compares hex case-insensitively.
  (#744)

## [0.4.61] - 2026-08-13

### Breaking Changes

- **`signerForDescriptor` refuses descriptors the wallet cannot sign
  for.** It previously returned the baseline identity for an unknown
  descriptor; it now throws `ForeignDescriptorError`. On static and
  `auto` wallets `getNextSigningDescriptor()` now returns the identity
  key as `tr(pubkey)` instead of `undefined`. Both `Wallet` and
  `ServiceWorkerWallet` go through the shared
  `resolveDescriptorSigner`. (#738)

### Features

- **Contract key provisioning lives in the SDK.**
  `provisionRefundKey`, `provisionClaimSecret`, `contractSigner`,
  `contractPreimage` and `adoptContractDescriptor` give a contract leg
  its key or claim secret without the caller probing wallet shape.
  Provisioning refuses a wallet that cannot actually sign
  (`WalletCannotSignError`) before anything is funded. Also exports
  `identityDescriptor`, `isSigningIdentity` and descriptor parsing
  helpers. (#738)
- **`unspendableNowReasons` on the contract manager.** A predicate form
  of `assertSpendableNow` returning refusals keyed by outpoint, so a
  caller can drop a refused input instead of failing the batch;
  `outpointReasons` feeds per-input reasons to `logExcludedVtxos`.
  (#731)

### Bug Fixes

- **Recovery drops refused inputs instead of failing the batch.**
  `recoverVtxos` and `getRecoverableBalance` read the ungated VTXO
  list, so an immature VHTLC lockup joined the recovery batch and
  failed it, including unrelated funds. Both now exclude refused inputs
  and report every refusal when nothing is left to settle. (#731)
- **`ExpoWallet` forwards the HD descriptor surface.** It forwarded
  none of it, so an Expo wallet in `hd` mode bound every artifact to
  its baseline key. (#738)
- **Arkade scripts encode minimal pushes for single-byte data.** A
  one-byte push of 1..16 or `0x81` is now written as `OP_1`..`OP_16` /
  `OP_1NEGATE`, as the Arkade VM's MINIMALDATA rule requires. Scripts
  containing such pushes encode to different bytes. (#742)

## [0.4.60] - 2026-08-12

### Breaking Changes

- **Registered contracts are no longer generically spendable by
  default.** `ContractHandler.isGenericallySpendable` gates send,
  settle, renewal, asset operations, offboard and the `available`
  balance; a handler without it is closed. `arkade` rows opt in via
  `metadata.genericallySpendable === true`; `vhtlc` and `vhtlc-v2` are
  closed. Explicit-input calls (`settle({ inputs })`,
  `selectedVtxos`) stay open. (#681, #702)
- **`IReadonlyWallet.getSpendableVtxos` and
  `WalletBalance.availableAssets` are required.** The new read applies
  the gate, pending recovery and intent locks from one snapshot;
  `getVtxos` stays the raw read. Custom wallet implementations must add
  both. (#681)
- **`ContractRepository.version` is 2.** Implementations must persist
  the new `Contract.watch` field and treat a missing one as
  `"watched"`. The IndexedDB, in-memory, SQLite and Realm backends are
  updated. (#694)

### Features

- **Retained-but-unwatched contract state.** `Contract.watch`
  (`"watched" | "awaiting-funds" | "retained"`) is separate from
  `state`: `retained` drops the subscription but keeps the row for
  history and restore, and `awaiting-funds` self-demotes once funded.
  `getContracts` accepts a `watch` filter. (#694)
- **`VHTLC.ScriptV2` and non-interactive VHTLC leaves.** `VHTLC.Script`
  gains optional `nonInteractiveClaim` and `nonInteractiveRefund`
  covenant leaves paying a pre-committed P2TR destination (validated by
  content). `ScriptV2` shares the leaf ladder but requires an exact
  32-byte preimage. A new `vhtlc-v2` contract handler
  (`VHTLCV2ContractHandler`) lets such lockups be registered. (#683,
  #690)
- **Consumers can supply the EventSource.** Set it per provider
  (`eventSource` option) or via `configureEventSource()`. With none
  available, streams throw `EventSourceUnavailableError` and the
  watcher stops retrying instead of looping every 5s. (#699)
- **HD allocation surface.** `HDAllocationCapable`
  (`getNextSigningDescriptor`, `advanceSigningDescriptorWatermark`) is
  implemented by `Wallet` and proxied through `ServiceWorkerWallet`;
  `getUsedSigningDescriptors({ lookAhead })` probes past the watermark
  (capped at `MAX_USED_SIGNING_DESCRIPTORS_LOOK_AHEAD`). The watermark
  is bounded at 2^31. (#695, #705)
- **Offchain-tx primitives exported.** `signAndSubmitOffchainTx` and
  `claimWithPreimageIdentity`; `submitOffchainTx` gains opt-in
  `verifyServerSignatures`, off by default. (#719)
- **Explicit VHTLC settle is refused before its refund opens.** The
  optional `assertSpendableNow` hook lets the VHTLC handlers reject
  `settle({ inputs })` naming a lockup before `refundLocktime` with a
  clear error, rather than a server rejection. (#704)
- **The service-worker bus takes an `intentRepository`.** Without it,
  worker mode persisted no intents and counted intent-locked VTXOs as
  available. (#681)

### Bug Fixes

- **`renewVtxos` and `recoverVtxos` pay the intent fee.** Both built
  their output as the gross input sum, so any operator with a non-zero
  intent fee rejected them (`INTENT_INSUFFICIENT_FEE`). Inputs are now
  priced like `settle()`, and `getRecoverableBalance` reports the same
  net figures. Fixes #696. (#701)
- **One broken contract no longer fails every read.** A row whose
  handler is missing, or whose params its handler rejects, failed
  `getVtxos`, `getBalance`, history and `initialize`. Its VTXOs are now
  skipped and reported through `getSyncState`. (#681)
- **VHTLC rows registered through `ContractManager` are visible.**
  Annotation threw `forfeit is not a function`, so VTXOs were never
  synced and sync stayed `degraded`. (#702)
- **Height-typed CLTV paths are reachable.** `PathContext.blockHeight`
  was never populated; `ContractManager` now fills it from a bounded,
  cached `chainTip` that `Wallet` supplies. Seconds-typed timelocks use
  the chain tip's time (`chainTime`) instead of the host clock. (#703,
  #704)
- **The service-worker `getVtxos` honors `withUnrolled`.** Unrolled
  coins were always dropped, so `prepareUnrollTransaction` found
  nothing behind the worker. (#681)

### Internal

- **`typescript` and `tsup` declared as devDependencies** so the
  package builds standalone (e.g. a git subdirectory install). (#683)
## [0.4.59] - 2026-08-12

### Breaking Changes

- **`Arkade.connect` takes the emulator co-signer key from the network,
  not from the emulator.** It no longer calls the emulator's `getInfo`;
  the key comes from a per-network pin (bitcoin, mutinynet, regtest). On
  testnet, signet, or a hand-built `Network` with no `name`, connecting
  with an emulator now throws unless you pass the new
  `emulatorPubkey` option (33-byte compressed hex). (#729)

### Features

- **Per-network emulator co-signer constants.** New exports
  `BITCOIN_EMULATOR_PUBKEY`, `MUTINYNET_EMULATOR_PUBKEY`,
  `REGTEST_EMULATOR_PUBKEY`, `defaultEmulatorPubkey(network)` and
  `resolveEmulatorPubkey(network, override?)`, which rejects a malformed
  override instead of passing it through. `Network` gains an optional
  `name`, set on every entry of the `networks` table. (#729)
- **Checkpoint exit-delay floor defaults to what signet and mutinynet
  advertise.** `Wallet.create` rejected the hosted signet (86016s) and
  mutinynet (4096s) servers under the 86400s default floor. Those two
  networks now default to their advertised values
  (`SIGNET_MIN_CHECKPOINT_EXIT_DELAY_SECONDS`,
  `MUTINYNET_MIN_CHECKPOINT_EXIT_DELAY_SECONDS`); bitcoin and testnet
  keep 86400s. (#721)

### Bug Fixes

- **Timelock-floor rejections name the override that lowers them.** The
  batch-expiry and checkpoint exit-delay errors now name
  `minBatchExpirySeconds` / `minCheckpointExitDelaySeconds` and give the
  value that would accept the server's timelock. (#721)

### Internal

- **`repository` field added to the published `package.json`.** (#707)

## [0.4.58] - 2026-08-10

### Features

- **Service-worker wallets accept the timelock-floor overrides.**
  `ServiceWorkerWalletOptions` now forwards `minBatchExpirySeconds` and
  `minCheckpointExitDelaySeconds` to the worker's wallet. Before this,
  page-side consumers could not set them at all, which blocked mutinynet,
  whose server advertises a checkpoint delay below the default floor.
  (#706)
- **Node 26 allowed.** `engines.node` widened from `>=22.12.0 <25` to
  `>=22.12.0 <27`. (#685)

### Bug Fixes

- **`renewVtxos` and `recoverVtxos` now pay the intent fee.** Both built
  their settlement output as the gross sum of their inputs, so the
  intent paid zero fee and any operator with a non-zero intent fee
  rejected it (`INTENT_INSUFFICIENT_FEE`). This includes the automatic
  renewal the SDK runs on `vtxo_received`. Inputs and outputs are now
  priced through the fee estimator. Inputs whose fee is at least their
  value are dropped before batch capping, and the dust check applies to
  the net output. `getRecoverableBalance` uses the same pricing, so its
  `recoverable`, `subdust` and `vtxoCount` now match what
  `recoverVtxos` would settle. Closes #696. (#698)

## [0.4.57] - 2026-08-07

### Breaking Changes

- **Server-supplied batch expiry and checkpoint exit delay are now
  checked against a floor.** A round's `batchExpiry` and the checkpoint
  script's exit delay were used without any check. Off regtest both must
  now be seconds-typed and at least 24h by default. The checkpoint script's
  pubkey must also be the operator's forfeit key, and `batchExpiry` must
  equal `vtxoTreeExpiry` when the server advertises it. A failing round
  is rejected with `ServerResponseMismatchError` before registration is
  confirmed. A bad checkpoint script fails `Wallet.create` and
  `rotateServerSigner`. Lower the floors with the new
  `WalletConfig.minBatchExpirySeconds` /
  `minCheckpointExitDelaySeconds` (they cannot be disabled). The policy
  helpers (`assertValidBatchExpiry`, `assertValidServerUnrollScript`,
  `default*Policy`, `resolve*Policy` and the floor constants) are
  exported, and `ArkInfo` gains an optional `vtxoTreeExpiry`. (#686,
  #687)

## [0.4.56] - 2026-08-05

### Breaking Changes

- **Recipient Arkade addresses must match the wallet's network and
  operator.** `send`, `sendBitcoin` and `settle` now reject an address
  whose prefix differs from the wallet's, or whose server key is neither
  the current signer nor a deprecated signer still before its rotation
  cutoff. Before, such an address was accepted. (#675)
- **`SignerSet.deprecated` is typed `ReadonlyMap`.** The wallet hands
  out its live deprecated-signer map, which drives coin selection and
  the pending-recovery balance. Code that wrote through it no longer
  compiles. (#675)

### Features

- **`validateBatchRecipients` and `assertFinalCommitmentMatchesValidated`
  exported.** Exported so external batch handlers (the boltz-swap VHTLC
  handler) can run the same recipient check and commitment pinning as
  the wallet. (#674)

## [0.4.55] - 2026-08-04

### Features

- **Server responses are checked against locally derived data before
  co-signing.** `submitTx` responses must return the `arkTxid` (and
  `finalArkTx`, when present) that was submitted, and checkpoints that
  match the ones submitted, by txid. Pending-tx finalization rebuilds
  each checkpoint from its own VTXO. Batch finalization compares the
  commitment tx with the one validated during tree signing. A mismatch
  throws the new `ServerResponseMismatchError` (`retryable = false`); in
  pending-tx finalization the tx is skipped and stays pending.
  `assertSubmittedArkTxid` and `matchServerCheckpoints` are exported.
  (#669)
- **Settlements without offchain outputs now validate their
  recipients.** Such a settle skips tree signing, so the commitment tx
  was never checked against the requested recipients. It is now checked
  at batch finalization, before any input is signed. Missing-output
  errors from batch validation are now `ServerResponseMismatchError`.
  (#670)
- **Descriptor-scoped identity and HD wallet capability.** New
  `DescriptorIdentity` (an `Identity` pinned to one HD descriptor) and
  the `HDWalletCapable` interface with its `isHDWalletCapable` guard.
  `Wallet` implements it with `getCurrentSigningDescriptor`,
  `getUsedSigningDescriptors` and `signerForDescriptor`. Also exports
  `isHDDeterministicSignCapable` and
  `deriveDescriptorLeafCompressedPubKey`. (#662)
- **Collaborative-exit and asset-mint activity resolvers.**
  `createDefaultActivityRegistry()` now registers `collabExitResolver`
  ("Collaborative exit") and `assetMintResolver` ("Asset mint" for the
  issuer, "Asset receive" for a recipient of the genesis tx), so default
  activity groupings can include these new kinds. `ArkTransaction` now
  exposes the history builder's `tag`, typed as the open union `TxTag`.
  (#584)

## [0.4.54] - 2026-07-31

### Features

- **Payment router.** New `PaymentRouter` with pluggable rails, ranked
  by a `priority` preference, plus `options()` / `route()` and
  `AmbiguousRouteError` for `tieBreak: "require-choice"`.
  `createDefaultPaymentRouter(wallet)` registers the `ark` rail
  (`Wallet.send`) and the `onchain` rail (collaborative exit via
  `Ramps.offboard`). Quotes are receiver-exact: `amount` is delivered
  and `fee` is added on top, so the onchain rail grosses up its amount.
  Also exports `PaymentRequest`, the target predicates, and
  `resolveSendAmount` / `tryResolveSendAmount`. `BIP21` is now exported
  from the root and gains `BIP21.amountSats`. (#586)
- **Cancel a running exit `Executor` with an `AbortSignal`.** Pass
  `signal` in the executor options. Iteration then rejects with an
  error whose `name` is `"AbortError"`, including mid-poll.
  Already-broadcast transactions are not recalled. (#663)
- **`verifyTapscriptSignatures` can pin the signed leaf.** A new
  optional `expectedLeafHash` argument rejects signatures over any
  other leaf the input carries. `scriptFromTapLeafScript` is now
  exported. (#653)

### Performance

- **Transaction history fetches tx timestamps in batches.** History
  looked up each spent output's `createdAt` with one indexer call per
  ark txid. These are now batched outpoint queries, 64 outpoints per
  request. A retryable failure falls back to the previous estimate for
  that chunk. (#661)

### Internal

- **MuSig2 helpers no longer sort the caller's key array in place.**
  `aggregateKeys` and session creation sort a copy. An internal
  `partialSigVerify` was added. (#653)
- **Lint guard scripts work with Windows path separators.**

## [0.4.53] - 2026-07-28

### Features

- **Message-bus error classifiers exported.**
  `isMessageBusInitializingError` and `isMessageBusNotInitializedError`
  are exported, so callers can tell a bus that is still initializing
  from one that is not initialized. Test the initializing check first:
  its message also matches the other. (#648)

### Bug Fixes

- **Expo background task ran every ~15 hours instead of every 15
  minutes.** `registerExpoBackgroundTask` multiplied `minimumInterval`
  by 60, but `expo-background-task` already takes minutes. (#647)

## [0.4.52] - 2026-07-27

### Bug Fixes

- **The HD look-ahead window watches every receive variant.** The
  window derived only the wallet's own receive script at each index.
  A delegate wallet therefore missed funds sent to the default-variant
  address issued at that index, which only `restore()` would find.
  Handlers can now implement `Discoverable.candidatesAt`, used by both
  the window and the restore scan. `hasCandidates` and `CandidateDeps`
  are exported. (#645)

## [0.4.51] - 2026-07-24

### Breaking Changes

- **`IContractManager` gains a required `refillLookAhead()` method.**
  Custom implementations of the interface must add it (a no-op is fine
  without a look-ahead config). (#643)

### Features

- **HD look-ahead watch window.** HD wallets now watch unfunded
  offchain receive scripts within `N` indices on either side of the
  last-used index. Funds sent to an address that another party issued
  from the same seed now arrive without a `restore()`. Watched scripts
  are not stored until funded, so they do not show up in balances,
  address lists or history. Set the width with
  `WalletConfig.lookAheadWindow` (default 20, positive integer), also
  forwarded by `ServiceWorkerWalletOptions`. Refilling the window after
  a rotation is best-effort: a refill failure does not fail the rotation.
  (#643)
## [0.4.50] - 2026-07-23

### Bug Fixes

- **Retired contracts stay in background coverage.** An Ark receive
  address can be paid again after the wallet rotates past it, but
  `ContractWatcher.getWatchedContracts()` dropped inactive contracts
  once their VTXOs were spent, removing them from both the
  subscription and the sync scope. The watched set is now every
  registered contract; retirement only affects cadence and address
  selection, and `deleteContract` is what stops watching. (#636)

## [0.4.49] - 2026-07-23

### Features

- **Batched HD restore discovery.** `Discoverable` gains an optional
  `discoverRange(entries, deps)` that answers a whole scan window in
  one call; the scanner prefers it and falls back to per-index
  `discoverAt`. The `default` and `delegate` handlers implement it.
  A batched failure makes the whole range indeterminate, and an
  incomplete result map is treated as a failure. `HandlerError` gains
  an optional `toIndex`. (#635)

### Bug Fixes

- **`getVtxos` queries no longer exceed URL limits.** Scripts ride in
  the query string, so a wallet with a few hundred contracts built a
  ~28 KB URL and got a terminal 414: zero balance, and a failed
  construct on the next boot. Script lists are now chunked at 32 and
  each chunk is paged to exhaustion (`getAllNormalizedVtxos`). (#635)
- **Restore fetches full history for newly discovered contracts.** The
  post-scan `refreshVtxos` inherited the global delta cursor, already
  advanced by the boot-time reconcile, so contracts found by the scan
  were only queried for the last 24h. (#635)
- **Delegate contract params decode through the shared helpers.**
  `DelegateContractHandler.deserializeParams` now applies the same
  descriptor and missing-`csvTimelock` guards as the default handler.
  (#635)

### Performance

- **One subscription update per restore scan.** `addContract`
  re-subscribed eagerly with the whole accumulated script list, so a
  restore discovering N contracts sent N growing POSTs.
  `scanContracts` now defers watcher updates and flushes a single
  subscribe on exit, on both success and error paths. (#635)

## [0.4.48] - 2026-07-21

### Breaking Changes

- **Implementer-facing type changes for custom wallets and contract
  managers.** `IReadonlyWallet.getVtxos` now returns
  `NormalizedExtendedVirtualCoin[]` (#619), and `ScanResult` gains a
  required `highestConfirmedUsedIndex` plus optional `truncatedAt`,
  with `lastIndexUsed` kept as a deprecated alias (#630). Callers are
  unaffected; third-party `IReadonlyWallet` / `IContractManager`
  implementations must return the new shapes.

### Features

- **ArkadeCash bearer instruments.** `wallet.createCash(amount)` sends
  funds to a fresh key and returns an `arkadecash1...` (or
  `tarkadecash1...`) bech32m string; `wallet.claimCash(str)` sweeps
  every spendable VTXO at that key into the wallet, one offchain tx
  each, and reports the rest (swept, subdust, already-spent,
  has-assets, sweep-failed) with per-VTXO reasons. Nothing is
  persisted; re-running a claim drains an interrupted one. Amounts
  must be whole sats at or above dust. If funding fails after submit,
  `ArkadeCashCreateError` carries the token so funds stay
  recoverable. Exports `ArkadeCash`, `ArkadeCashCreateError` and the
  claim-result types. (#621, #633)
- **Canonical VTXO facts on `VirtualCoin`.** New optional fields
  `isSwept`, `isPreconfirmed`, `commitmentTxIds`, `expiresAt` (Date)
  and `expiresAtHeight` replace the lossy `virtualStatus`, which is
  now deprecated but still emitted. Coins returned by the SDK are
  normalized, including those from custom `IndexerProvider` and
  `WalletRepository` backends. New predicates `canSpendOffchain`,
  `canRecoverOnchain`, `hasTerminalSpend`, `isPastExpiry` and
  `isVirtualCoin` plus the `TimeHeight` type are exported;
  `isSpendable`, `isRecoverable` and `isExpired` are deprecated.
  `isSpendable` now also treats a VTXO with `spentBy` or `settledBy`
  as spent. (#619)
- **Origin-scoped rate gate with `Retry-After` backoff.** Indexer,
  `getInfo` and delegate-info GETs share a per-origin cooldown and a
  concurrency cap of 6, wait behind a 429's `Retry-After` (capped at
  60s, jittered), and GET/HEAD indexer requests retry availability
  failures a bounded number of times. Intent and settlement POSTs only
  report 429s and are never delayed or retried. (#630)

### Bug Fixes

- **Expired-but-unswept VTXOs no longer count as `available`.** Balance
  counted them as available while `send` refused them; balance and
  coin selection now read the same predicate, so they move to
  `recoverable`. Renewal and recovery fetch the chain tip once per
  pass, so height-encoded expiry is evaluated instead of ignored.
  Forfeits skip expired inputs, matching arkd. A `batchExpiry` of 0
  no longer reads as height 0. (#619)
- **Restore no longer under-reports balances under rate limiting.** A
  failed `discoverAt` probe counted toward the gap limit, so a
  rate-limited scan closed its window on failed requests. The scan now
  stops at the first indeterminate index, still persists confirmed
  hits above it, and `restore` throws an `AggregateError` naming the
  truncation index; retry is safe. (#630)
- **Deprecated-signer migration skips inputs the send path would
  reject.** One ineligible VTXO aborted the whole migration leg. Such
  inputs are now partitioned out and reported as
  `notSpendableOffchain`, with a new `"not-spendable-only"` skip
  reason when nothing is eligible. (#619)
- **Arkade batch handler distinguishes VTXOs from boarding inputs.**
  `createArkadeBatchHandler` takes `ArkadeBatchInput` (the union of
  `ArkadeExtendedCoin` and the new `ArkadeExtendedVirtualCoin`); an
  unmatched boarding input now throws with its outpoint instead of
  being skipped into an empty forfeit set. (#619)

## [0.4.47] - 2026-07-17

### Features

- **Arkade Script support.** New `arkade` namespace export with Arkade
  opcodes, `ArkadeScript` encoding and ASM conversion, script-key
  tweaks, and a high-level `Arkade` / `ArkadeContract` program API
  that compiles artifacts into contracts. Program contracts plug into
  the contract pipeline via the new `ArkadeContractHandler`
  (`ArkadeContractParams`). Adds `RestEmulatorProvider` and the
  `EmulatorPacket` extension packet for covenant paths, and exports
  the extension module (`Extension.getEmulatorPacket`,
  `getPacketByType`, `getPackets`). (#319)
- **Custom extension packets on sends.** `Recipient.extensions`
  accepts `{ type, payload }` packets that are embedded in the
  transaction's extension output alongside any asset packet. Also
  exports `createAssetPacket`, `selectCoinsWithAsset`,
  `selectVirtualCoins`, `PrevArkTxField` and `PrevoutTxField`. (#319)
- **`TapscriptDeriving` handler capability.** Contract handlers whose
  scripts have no `forfeit()` leaf can implement `deriveTapscripts` to
  supply the forfeit/intent tapscripts used for VTXO annotation.
  (#319)

### Bug Fixes

- **`Extension.create` rejects packet types outside 0-255.** The type
  tag serializes as one byte, so larger values were silently
  truncated on the wire. (#319)
- **Offchain sends validate checkpoint counts against the built set.**
  Both the signer's and the server's checkpoint arrays are now checked
  against the checkpoints actually submitted; previously two equally
  truncated arrays agreed with each other, and one path had no guard,
  so a short server response could finalize silently. A miscounting
  signer now fails before `submitTx`. (#620)

### Internal

- **Offchain submit/finalize core extracted** into `submitOffchainTx`
  with an injected signer; wallet behaviour is unchanged. (#620)

## [0.4.46] - 2026-07-16

### Features

- **arkd 0.9.14 indexer alignment.** `GetVtxosOptions` gains
  `renewableOnly`. `pendingOnly` and `renewableOnly` now join the
  client-side mutual-exclusivity check, so combining any two state
  filters throws. New `ArkErrorName` constants (`DIGEST_MISMATCH`,
  `VTXO_ALREADY_SPENT`, `INVALID_TX_FILTER`,
  `TX_FILTERS_LIMIT_EXCEEDED`, `FORFEIT_CLOSURE_LOCKED`) and an
  `isArkError(err, name?)` guard are exported. (#616, #618)

### Bug Fixes

- **Outputs exactly at the dust limit are accepted.** `sendBitcoin`
  and delegation rejected amounts `<= dust`; they now share
  `isSubdust` and reject only amounts below dust. `isSubdust` also
  accepts a bigint amount. (#614)

## [0.4.45] - 2026-07-11

### Breaking Changes

- **`IContractManager` gains a required `getSyncState()`.** Returns a
  `ContractSyncState` (`online` or `degraded` with a reason). Custom
  `IContractManager` implementations must add it. (#609)

### Features

- **Offline-first wallet boot.** Live server info is snapshotted to
  wallet state; if the operator is unreachable at `create()`, the
  wallet is built from the cached snapshot instead of throwing.
  Indexer and Ark transport failures and bodyless 429/5xx responses
  are typed as `ProviderUnavailableError`, and `ContractManager`
  initialize, reads and hydration fall back to repository data on
  those errors. A 5xx carrying a structured arkd error stays a
  terminal `ArkError`. Exports `isRetryableProviderError`. (#609)
- **Connection-state diagnostics.** `wallet.getProviderConnectionState()`
  reports `online` or `degraded` (source, provider, reason) and
  `getContractSyncState()` reports sync health. Both work across the
  service-worker boundary (new `GET_CONTRACT_SYNC_STATE`, and
  `GET_STATUS` carries the connection state); the Expo foreground
  wallet exposes `getProviderConnectionState()`. (#609)
- **Exit data captured locally for offline unilateral exit.** With a
  `virtualTxRepository` configured, the wallet captures each received
  VTXO's exit branch and prunes it on spend (ref-counted), and
  `UnilateralExit.estimate`/`prepare` read it local-first before the
  indexer. New `StorageConfig.exitDataCapture`: `mode` `"lite"`
  (default, structure only) or `"full"` (also PSBTs, so exits need no
  indexer), `minExitWorthSats` (default 1000), and extra `sources`.
  Exports `createExitChainResolver`, `ExitDataSource`,
  `ExitChainResolver` and `ExitCaptureMode`. (#608)

## [0.4.44] - 2026-07-11

### Features

- **Pre-signed unilateral exit packages.** New `UnilateralExit`
  namespace: `estimate` quotes tx count and funding without touching
  funds, `prepare` pre-signs every unroll tx plus a CSV sweep per VTXO
  to `sweepAddress` and broadcasts a fee-funding splitter, and
  `Executor` drives the package with only an Esplora endpoint, no
  keys. `mode: "graph"` defers fee funding to an executor-side
  `ExitFeeWallet`. Packages are versioned JSON
  (`serializeExitPackage` / `deserializeExitPackage`). Exit paths are
  resolved through contract handlers, so e.g. VHTLC VTXOs are
  supported; asset-bearing VTXOs are not. (#606)
- **`OnchainWallet.bumpAnchor`.** Builds and signs a CPFP child for a
  P2A parent from confirmed coins without broadcasting. `bumpP2A` now
  shares its core, sizes the fee for the actual number of inputs, and
  throws instead of creating a sub-dust change output. (#606)
- **`completeUnroll` resolves the exit path through contract
  handlers.** VTXOs with a contract row use their handler's
  unilateral paths; others fall back to the tap-tree exit paths. The
  shortest-delay path is chosen and must already be mature. (#606)

## [0.4.43] - 2026-07-08

### Features

- **Intent and virtual-tx repositories.** New `IntentRepository` and
  `VirtualTxRepository` interfaces with InMemory, IndexedDB, SQLite
  and Realm backends (SQLite/Realm via their subpaths). Passing
  `storage.intentRepository` makes `settle()` persist intent state,
  reconciles stale intents against the indexer on sync, and subtracts
  intent-locked VTXOs from `getBalance().available` only. Both are
  opt-in; the IndexedDB and Realm schemas stay at v3/v2 and the new
  stores live behind experimental schema versions, so upgrading
  migrates nothing. `virtualTxRepository` is an experimental cache
  `Unroll.Session.create` can read from. Exports `ChainedTxType`.
  (#494)
- **Deprecated-signer migration refreshes the wallet's signer cache.**
  `VtxoManager.migrateDeprecatedSignerVtxos` now calls
  `wallet.refreshDeprecatedSigners` with fresh server info first, so a
  later `settle()` excludes expired deprecated-signer inputs even in
  custom renewal loops. (#603)

### Bug Fixes

- **Typed `FetchError` for transport failures.** `fetch` / `baseFetch`
  rejections (DNS, connection refused, TLS, CORS) are rethrown as an
  exported `FetchError` carrying `url`, `method` and the original
  error as `cause`. Both now also accept a `URL` input. (#601)
- **MetaMask Snap (SES) compatibility.** `@marcbachmann/cel-js` is
  bumped from 7.3.1 to 8.0.0, whose interpreter no longer contains a
  bare `eval(` token that SES rejects. (#602)
- **`settle()` never cancels a committed batch.** If a local step
  fails after `Batch.join` returns, the server intent is no longer
  deleted; the error is still thrown. A synchronous throw from
  `eventCallback` no longer disrupts the settlement stream. (#494)
- **SQLite writes are serialized per shared connection.**
  Repositories sharing one `SQLExecutor` no longer nest
  `BEGIN IMMEDIATE` ("cannot start a transaction within a
  transaction"), and the `vtxos` table migration runs entirely in one
  transaction. (#494)
## [0.4.42] - 2026-07-06

### Bug Fixes

- **`ContractWatcher` recognises arkd's new stale-subscription error.**
  arkd changed its wording from `subscription <uuid> not found` to
  `subscription not found: <uuid>`, so the watcher never cleared a stale
  subscription id and looped on reconnect. The match now accepts both
  phrasings, clears the stale id, and creates a fresh subscription.
  (#600)

## [0.4.41] - 2026-07-01

### Breaking Changes

- **`IReadonlyWallet` gained required members: `clear()`, `activity` and
  `getActivityHistory()`.** All SDK wallets implement them; custom
  implementations of `IReadonlyWallet` / `IWallet` (shims, mocks) must add
  them to keep compiling. `ServiceWorkerReadonlyWallet.clear()` changed
  meaning: it used to delete only the current address's VTXOs on the page
  side and now has the worker wipe the whole wallet and contract
  repositories. (#579, #582)

### Features

- **Activity history: `wallet.getActivityHistory()` and
  `ActivityRegistry`.** Groups the wallet's transaction history into
  logical `Activity` rows with a signed net amount (positive received,
  negative sent; same-key change rows excluded). Apps register an
  `ActivityResolver` via `wallet.activity.use(...)` to tag their own
  transactions; a built-in `boarding` resolver is pre-registered on every
  wallet, and a transaction may belong to several groups. A resolver whose
  `prepare()` throws is isolated rather than failing the whole call.
  Exports `ActivityRegistry`, `boardingResolver`,
  `createDefaultActivityRegistry` and the `Activity`, `ActivityIntent`,
  `GroupMembership`, `ActivityResolver` types. (#582)
- **`wallet.clear()` resets all locally stored wallet data.** `Wallet`
  disposes itself and then clears both the wallet and contract
  repositories. `ExpoWallet.clear()` stops the foreground poll, waits for
  an in-flight poll to finish, wipes, and removes queued contract-poll
  tasks. IndexedDB connections now close on `versionchange`, so a database
  deletion is no longer blocked by the SDK's cached connection. (#579)

### Bug Fixes

- **Settling an unsignable boarding input fails fast with a diagnostic.**
  A boarding UTXO whose script the signer router could not resolve was
  silently left unsigned and only rejected later by arkd as "not a wallet
  script". Settlement now throws before submission, naming the outpoint,
  the unresolved address and the boarding addresses the wallet does
  recognise. It does not make such an input signable. (#567)
- **Wallet creation no longer fails when the delegate service is
  unreachable.** If `getDelegateInfo()` on the configured delegate or
  delegator provider rejects, the wallet now falls back to the plain
  default script instead of throwing from `create()`. (#594)

## [0.4.40] - 2026-06-29

### Breaking Changes

- **`Estimator.eval()` is renamed to `Estimator.evaluate()`.** MetaMask
  Snaps run bundles through SES, whose direct-eval detector rejects any
  bare `eval(` token, so the SDK could not be used inside a snap. The
  per-input helpers (`evalOffchainInput`, `evalOnchainInput`,
  `evalOffchainOutput`, `evalOnchainOutput`) keep their names. (#581)
- **`OnchainProvider.getTxOutspends()` now returns `txid?: string`.**
  Some Esplora deployments (e.g. mempool.arkade.sh) omit the spender
  txid from `/outspends`; the type now says so. Callers reading `.txid`
  must handle `undefined`. `ExplorerTransaction` also gains an optional
  `vin` array. (#587)

### Features

- **Intent proofs set BIP-322's `PSBT_GLOBAL_GENERIC_SIGNED_MESSAGE`
  (0x09).** The intent message is now written into the PSBT's global 0x09
  field, so a co-signer can recompute the `to_spend` commitment from PSBT
  data and tell an ownership proof from a fund-moving spend. (#578)

### Bug Fixes

- **Boarding sweeps no longer show up as phantom receives in transaction
  history.** When `/outspends` omitted the spender txid, `getBoardingTxs()`
  could not match the sweep's commitment, so the swept VTXO was listed on
  top of the boarding deposits and the history double-counted the
  onboarded amount. The commitment txid is now recovered from the
  boarding address's own transactions via their `vin`. (#587)
- **Service-worker init can no longer bind the message bus to a stale
  identity.** `INITIALIZE_MESSAGE_BUS` requests are serialized, wallet
  messages are rejected while an init is pending (new
  `MessageBusInitializingError` / `MESSAGE_BUS_INITIALIZING`, a subclass
  of the not-initialized error), and handlers are not ticked during
  re-init. `ServiceWorkerWallet.create()` / `reinitialize()` check the
  worker reports the expected pubkey before returning. Also, Electrum
  `getTxStatus` now matches not-in-block / missingheight errors whose
  spaces were stripped by the transport. (#571)

## [0.4.39] - 2026-06-19

No SDK changes; released alongside `@arkade-os/boltz-swap`.

## [0.4.38] - 2026-06-19

No SDK changes; released alongside `@arkade-os/boltz-swap`.

## [0.4.37] - 2026-06-18

### Features

- **`buildVersion` and `sdkVersion` are exported.** The values the SDK
  sends to arkd as `X-Build-Version` and `X-SDK-VERSION` are now part of
  the public API. (#569)

### Bug Fixes

- **`MissingSigningDescriptorError` names more causes.** The message now
  also points out that the contract may belong to a different identity
  (e.g. reused storage), and suggests deleting the contract. (#572)

## [0.4.36] - 2026-06-16

No SDK changes; released alongside `@arkade-os/boltz-swap`.

## [0.4.35] - 2026-06-15

### Breaking Changes

- **`WalletBalance` has a new required `pendingRecovery` field.** Funds
  under a deprecated server signer whose cutoff has passed cannot be
  co-signed until the server sweeps them, so they are now excluded from
  `available`, `settled` and `preconfirmed` and from send coin selection,
  but still counted in `total`. Code that builds `WalletBalance` objects
  or sums its fields must account for it. (#554)

### Features

- **Support for arkd signer rotation.** Wallets register and watch
  baseline and boarding contracts under deprecated signers as well as the
  current one. VTXOs under a deprecated signer are migrated to the active
  signer before their cutoff via a new `SettlementConfig`
  `deprecatedSignerMigration` poll pass (on by default) or explicitly via
  `VtxoManager.migrateDeprecatedSignerVtxos()`; `getDeprecatedSignerStatus()`
  reports per-signer state, and migration does not pay intent fees.
  Post-cutoff funds are recovered under the active signer once swept.
  New exports include `classifyContractSigner`,
  `classifyAgainstSignerSet`, `signerSetFromInfo`,
  `isCooperativelyMigratable`, `toXOnlySignerHex`, `BoardingUtxoGroup`
  and the migration report types. (#554)
- **Mid-session signer-change detection via `X-Digest`.**
  `RestArkProvider` sends the cached server-info digest on arkd requests.
  On a `DIGEST_MISMATCH` it refreshes `getInfo()`, notifies
  `onServerInfoChanged` listeners (the wallet uses this to rotate signer)
  and throws the new exported `DigestMismatchError`, so the caller must
  rebuild and retry. `maybeArkError` now also parses errors that carry the
  name only in the top-level message. (#554)
- **arkd requests carry `X-Build-Version` and `X-SDK-VERSION` headers.**
  Ark-server requests (including Expo's streaming fetch) send arkd's
  compatibility version and `ts-sdk/<version>`. Esplora, indexer and
  delegate requests stay header-free so their CORS preflight still
  passes. (#557, #568, #554)

### Bug Fixes

- **Settlement batches respect the server's `vtxoMaxAmount`.** Renewal,
  recovery, periodic and manual settle now also stop adding inputs once
  the output would exceed the server's per-output ceiling, skipping
  oversized inputs so smaller ones still fit; the rest settles next
  cycle. `settle()` also reads the receive address once, so a concurrent
  receive-address rotation can no longer cause a spurious "no output
  matches" error. (#553)
- **`ContractWatcher` recovers faster after a server disruption.**
  Default reconnect backoff is capped at 5s (was 30s) and the failsafe
  poll runs every 20s (was 60s). (#564)
- **Signer-rotation self-transfers no longer appear as zero-amount sends.**
  Transaction history skips a sent entry with zero net amount and no
  assets; zero-amount asset sends (issue/reissue/burn) are kept. (#566)
- **Electrum `getTxStatus` handles `RPCError`-wrapped index-lag errors.**
  Not-in-block / missingheight errors are now matched in the error's
  `.str` field too, so they return `{ confirmed: false }` instead of
  throwing. (#562)

### Internal

- **typedoc bumped and `minimatch` overridden** to fix a Node.js 24 ESM
  crash in the docs build. (#552)

## [0.4.34] - 2026-06-09

### Breaking Changes

- **The regtest default Esplora URL is now `http://localhost:3000/api`**
  (was `http://localhost:3000`), matching the arkade-regtest stack's
  mempool endpoint. Regtest setups on the old nigiri layout must pass
  their Esplora URL explicitly. (#538)

### Features

- **HD boarding-address rotation.** HD wallets now rotate the boarding
  address after a settle spends a boarding UTXO, and expose
  `getNewBoardingAddress()` and `getBoardingAddresses()`. Boarding UTXOs,
  history, sweeps and `notifyIncomingFunds` cover every boarding address,
  current and rotated, and the watcher re-subscribes when the address
  rotates. Rotated boarding inputs are signed with their per-index key,
  and `restore()` finds used boarding indices on-chain. Static wallets
  keep a single boarding address. (#542)
- **`restore()` scans deprecated server signers.** L2 discovery probes
  the server's deprecated signers as well as the current one, from a
  fresh `getInfo()` snapshot, so VTXOs created before a signer rotation
  are restored with the right key. (#545)

### Bug Fixes

- **Taproot script trees now match arkd for every leaf count.**
  `VtxoScript` builds its tree with btcd's algorithm instead of scure's
  Huffman builder, which agreed with arkd only for power-of-two leaf
  counts. For other counts the output key differed and arkd rejected
  spends with `INVALID_PSBT_INPUT`. The builder is exported as
  `assembleBtcdTaprootTree`. (#547)
- **Settlement batches are capped at 50 VTXOs.** Large wallets could
  build intents arkd rejects as `TX_TOO_LARGE`. Renewal and periodic
  settle now take the soonest-expiring VTXOs first, recovery and manual
  settle the highest-value ones; the rest settles next cycle. Recovery
  throws a separate error when the capped batch is below dust. (#549)
- **BIP21 amount validation tightened.** `BIP21.parse` accepts only the
  BIP21 amount grammar (allowing `.5` and `5.`), and both `create` and
  `parse` reject amounts beyond the safe-integer range. (#548)
- **`EsploraProvider` works against mempool-backed Esplora.**
  `getChainTip()` uses the standard `/blocks` route instead of
  `/blocks/tip`, which mempool answers with an empty array. `getFeeRate()`
  returns `undefined` on a 404 so callers fall back to the minimum fee
  rate; other failures still throw. (#538)

### Performance

- **Faster `restore()` scans.** HD indices are probed in batches capped
  by the remaining gap window, handlers run in parallel per index, and
  default/delegate candidates are checked in one indexer query. The
  discovered set is the same as a serial scan. (#545)

### Internal

- **Regtest moved off nigiri** to arkade-regtest's Node CLI stack, with
  arkd v0.9.6. (#538, #544)
## [0.4.33] - 2026-06-04

### Breaking Changes

- **`csvTimelock` is now required on `DefaultVtxo.Options` (and so on
  `DelegateVtxo.Options`).** `DefaultVtxo.Script` and
  `DelegateVtxo.Script` no longer fall back to
  `DefaultVtxo.Script.DEFAULT_TIMELOCK` when the exit timelock is
  omitted, and the wallet reads `offchainTapscript.options.csvTimelock`
  without a fallback. Code constructing these scripts directly must pass
  a `RelativeTimelock`. `DefaultContractHandler.deserializeParams` keeps
  the `DEFAULT_TIMELOCK` fallback for persisted params that carry no
  `csvTimelock`. (#518, #540)

### Features

- **New `boarding` contract type.** `BoardingContractHandler` and
  `BoardingContractParams` are exported and registered in
  `contractHandlers`. The wallet derives its on-chain boarding address
  from this handler and, on contract-manager init, persists an active
  `boarding` contract so the boarding script is watched. When the
  boarding and default scripts coincide, the row is kept as a single
  `default` contract instead of throwing. Code that enumerates contracts
  will now see rows of type `boarding`. (#533)
- **Contract handler authoring helpers exported.** `isCsvSpendable` and
  `isCltvSatisfied` are now part of the root export, so custom
  `ContractHandler`s can implement `selectPath` / `getSpendablePaths`
  without reimplementing BIP-68 / BIP-65 maturity checks. (#541)

### Bug Fixes

- **`BatchSignableIdentity` one-popup signing restored.** The move to
  per-input routing via `InputSignerRouter` (0.4.27) meant the send and
  pending-tx recovery paths signed the ark tx and each checkpoint
  separately, so `signMultiple` was never reached. When the identity is
  batch-signable and every input resolves to the baseline key, the
  wallet again calls `signMultiple` once for the ark tx plus all
  checkpoints; HD-rotated or mixed sends keep the sequential path.
  `combineTapscriptSigs` now throws an input-indexed error on an
  input-count mismatch or a missing `tapScriptSig` on either side,
  instead of appending `undefined` to the witness. (#535)
- **`waitForIncomingFunds` no longer resolves on outgoing activity.**
  `notifyIncomingFunds` also fires for spends (a `vtxo` event with empty
  `newVtxos`, a `utxo` event with empty `coins`), so the helper could
  resolve with an empty result on the spent half of a self-send. It now
  skips fund-less notifications and keeps waiting. (#536)
- **`RestIndexerProvider` reports spent VTXOs as `"spent"`.**
  `virtualStatus.state` never took the value `"spent"`, so spent VTXOs
  were reported as `"settled"` (or `"preconfirmed"` / `"swept"`). The
  spent check now comes first. (#540)

## [0.4.32] - 2026-05-29

### Bug Fixes

- **Swept boarding deposits no longer appear twice in transaction
  history.** A leaf VTXO whose `settledBy` points at an ignored boarding
  commitment was still emitted as a separate batch receive. Such VTXOs
  are now suppressed, and boarding `ArkTransaction` entries carry
  `key.commitmentTxid` (previously always `""`). (#530)
- **Boarding refills no longer produce duplicate receive entries.**
  `buildTransactionHistory` now matches each settled boarding receive
  against at most one batch-received VTXO (by commitment txid, or by
  amount and timestamp) and drops the duplicate batch entry. (#531)

## [0.4.31] - 2026-05-28

### Performance

- **`annotateVtxos` builds each contract's taproot tree once per batch.**
  `createScript()` was called for every VTXO, which dominated
  `getVtxos()` / `getBalance()` latency on long spent/swept histories.
  Tapscripts are now cached per contract for the duration of an
  annotation batch and cloned into each VTXO, so callers mutating one
  VTXO's tap leaves cannot affect another. (#529)

## [0.4.30] - 2026-05-27

### Features

- **Per-call threshold on `renewVtxos`.** `IVtxoManager.renewVtxos`
  accepts an optional second argument `RenewVtxosOptions` with
  `thresholdSeconds`, overriding `SettlementConfig.vtxoThreshold` for
  that call only. Forwarded through the service-worker bus. A
  non-finite or non-positive value throws `TypeError` before any state
  changes. `RenewVtxosOptions` is exported. (#512)

### Bug Fixes

- **`RealmLike.create` accepts a boolean `mode`.** The parameter was
  typed `string` only, rejecting Realm's boolean update flag; it is now
  `boolean | string`. (#527)

## [0.4.29] - 2026-05-26

### Breaking Changes

- **"Delegator" renamed to "delegate" across the API.** New names:
  `DelegateProvider`, `RestDelegateProvider`, `IDelegateManager`,
  `DelegateManagerImpl`, `DelegateNotConfiguredError`, the
  `delegateProvider` wallet config field and `getDelegateManager()`.
  The old `Delegator*` exports, the `delegatorProvider` config field and
  `getDelegatorManager()` remain as deprecated aliases. Not aliased: the
  public `Wallet.delegatorProvider` property is now `delegateProvider`,
  and `IWallet` implementers must add `getDelegateManager()`.
  `DelegateInfo` gains `delegateAddress`; `delegatorAddress` is now an
  optional deprecated alias, and `RestDelegateProvider.getDelegateInfo()`
  accepts either field and always returns a string `delegateAddress`.
  (#519, #520)

### Features

- **`ServiceWorkerWallet.restore()`.** Mirrors `Wallet.restore()` by
  running the gap scan inside the worker on the long-running message
  path, so the bus timeout does not race the scan. An `AggregateError`
  from the worker is rebuilt on the page with its `.errors` intact.
  Read-only worker wallets reject the call. (#501)
- **Mainnet defaults for providers and scripts.** `RestArkProvider`,
  `RestIndexerProvider`, `ExpoArkProvider` and `ExpoIndexerProvider`
  default to `https://arkade.computer`, `EsploraProvider` to the
  bitcoin mainnet Esplora URL, and `VtxoScript.address()` /
  `onchainAddress()` to the bitcoin network. URL string fields in wallet
  config (`arkServerUrl`, `indexerUrl`, `esploraUrl`, and `delegatorUrl`
  on service-worker options) are marked `@deprecated` in favour of
  provider instances; runtime behaviour is unchanged. (#511, #516)
- **`AssetManager` exported.** `AssetManager`, `ReadonlyAssetManager`,
  `IAssetManager` and `IReadonlyAssetManager` are now part of the root
  export. (#517)

### Bug Fixes

- **Partial offboard rejects sub-dust change locally.** A collaborative
  exit that would leave a change VTXO below the wallet's dust amount was
  sent to arkd and failed with a raw server error. `Ramps` now throws an
  exported `DustChangeError` (carrying `change` and `dustAmount`) so the
  caller can offer to exit the full balance instead. (#513)

## [0.4.28] - 2026-05-22

### Breaking Changes

- **Expo background-task helpers moved to
  `@arkade-os/sdk/wallet/expo/background`.** `defineExpoBackgroundTask`,
  `registerExpoBackgroundTask`, `unregisterExpoBackgroundTask` and their
  option types are no longer exported from `@arkade-os/sdk/wallet/expo`.
  The lazy `require()` there was invisible to Metro, so the Expo task
  packages never entered the bundle. `ExpoWallet.setup()` no longer
  registers the OS task and `dispose()` no longer unregisters it:
  `background.taskName` and `background.minimumBackgroundInterval` are
  removed (ignored with a console warning if still passed). Call
  `registerExpoBackgroundTask` / `unregisterExpoBackgroundTask` from the
  new subpath yourself. (#487)
- **Build output layout changed (tsup).** The package now ships a single
  `dist/` tree (`dist/index.js`, `dist/index.cjs`, per-entry `.d.ts` and
  `.d.cts`) instead of `dist/esm`, `dist/cjs` and `dist/types`. Imports
  through the documented `exports` subpaths are unaffected; deep imports
  into `dist/esm/...` or `dist/cjs/...` no longer resolve. (#496)

### Features

- **Explicit wallet restore with gap-limit discovery.**
  `Wallet.restore({ gapLimit? })` (default 20) recovers contracts and
  balance on a fresh repository: HD wallets scan indices until
  `gapLimit` consecutive unused ones, static wallets restore the single
  default key. Concurrent calls share one run, `dispose()` waits for an
  in-flight restore, and per-handler discovery failures are surfaced as
  an `AggregateError` after found funds are recovered. Backed by the new
  `IContractManager.scanContracts` (capped at index 10,000) and an
  optional `Discoverable.discoverAt` capability, implemented by the
  default and delegate handlers. `HDDescriptorProvider` gains
  `materializeDescriptorAt` and `advanceLastIndexUsed`. Exported types:
  `Discoverable`, `DiscoveryDeps`, `DiscoveredContract`,
  `isDiscoverable`, `ScanResult`, `ScanContractsOptions`,
  `HandlerError`. (#492)
- **`getRandomId` exported** from the package root, and `RealmResults`
  now declares `sorted()` and `length`. (#427)

### Bug Fixes

- **Deterministic active receive address after HD rotation.** When two
  wallet-receive contracts share a `createdAt`, the boot lookup now
  prefers the higher HD index from `metadata.signingDescriptor` instead
  of an arbitrary order. (#492)

### Internal

- **Moved to a pnpm monorepo** under `packages/ts-sdk`, built with
  tsup. `engines.node` widened from `>=22.12.0 <23` to
  `>=22.12.0 <25`. (#427, #495, #496)

## [0.4.27] - 2026-05-18

### Features

- **Opt-in HD receive-address rotation via `walletMode`.** New
  `WalletConfig.walletMode`: `'auto'` (default, currently identical to
  `'static'`), `'static'`, `'hd'` (throws at `Wallet.create` if the
  identity is not HD-capable), or a `DescriptorProvider` instance.
  In HD mode each `vtxo_received` on the current receive contract
  allocates the next index, registers a new default/delegate contract
  tagged `metadata.source = 'wallet-receive'`, and marks the previous
  one inactive (still watched while it holds VTXOs). Signing is routed
  per input to the identity or the matching descriptor, so rotated VTXOs
  can be spent. Service workers accept the string modes
  (`ServiceWorkerWalletMode`). New exports: `WalletMode`,
  `ServiceWorkerWalletMode`, `isHDCapableIdentity`,
  `MissingSigningDescriptorError`,
  `DescriptorSigningProviderMissingError`. (#489)
- **`refreshVtxos({ includeInactive: true })`.** Syncs every contract in
  the repository, not just the watcher's active set, to audit for funds
  sent to stale rotated addresses. Does not advance the sync cursor;
  ignored when `scripts` is set. (#489)
- **`ExtendedContractVtxo` type exported** for VTXOs that have been
  annotated with their contract's tapscripts. (#464)
- **Identity descriptor methods deprecated.** `isOurs`,
  `signWithDescriptor` and `signMessageWithDescriptor` on
  `SeedIdentity` and the `HDCapableIdentity` interface are marked
  `@deprecated` in favour of the same methods on a `DescriptorProvider`
  (`HDDescriptorProvider` or `StaticDescriptorProvider`). (#489)

### Bug Fixes

- **Custom `arkProvider` no longer pairs with the public default
  indexer.** When `indexerProvider` and `indexerUrl` are both omitted,
  the indexer URL is now taken from the injected `arkProvider`'s
  `serverUrl`; `Wallet.create` throws if a custom provider exposes no
  `serverUrl`. (#464)
- **`Unroll.completeUnroll` no longer throws on fractional fee rates.**
  `BigInt(feeRate)` threw `RangeError` when the onchain provider
  returned a non-integer sat/vB; the rate is now rounded up first.
  (#489)

## [0.4.26] - 2026-05-08

### Bug Fixes

- **Published `.d.ts` files use ESM-compatible relative imports.**
  Declaration files were emitted with extensionless relative specifiers,
  which TypeScript consumers on `moduleResolution: "node16"` /
  `"nodenext"` could not resolve. The build now adds `.js` extensions to
  relative imports in `dist/types` as well as `dist/esm`, including
  `import()` type references. (#485)

### Internal

- **TypeDoc comments clarified** on `VirtualCoin` fields (`isSpent`,
  `settledBy`, `spentBy`, `arkTxId`) and default constants switched to
  `as const`. (#484)

## [0.4.25] - 2026-05-07

### Features

- **Script-scoped `WalletRepository` methods.** Optional
  `getVtxosForScript`, `saveVtxosForScript` (keyed by the new
  `VtxoRepositoryKey`) and `deleteVtxosForScript` are implemented by the
  bundled IndexedDB, in-memory, SQLite and Realm backends. Contract-scoped
  reads and writes use them when present; custom repositories without
  them fall back to address-based storage filtered and validated by
  script. (#482)
- **`IContractManager.refreshOutpoints(outpoints)`.** Re-fetches the
  given outpoints from the indexer and upserts them under their owning
  contract, without moving the sync cursor. Also available through the
  service worker. Custom `IContractManager` implementations must add it.
  (#477)

### Bug Fixes

- **`VTXO_ALREADY_SPENT` recovery targets the rejected outpoint.** The
  previous recovery was a cursor-bounded `refreshVtxos()`, which can
  never see an old VTXO that was spent recently, so auto-renewal retried
  the same stale VTXO every poll interval. When the server error carries
  `metadata.vtxo_outpoint`, the wallet now refreshes that outpoint
  directly; it still falls back to `refreshVtxos()` otherwise. (#477)
- **Settle inputs are re-checked against the indexer before submit.**
  `VtxoManager` refreshes the candidate outpoints before both renewal and
  periodic settle and drops any now reported spent, avoiding a rejected
  intent round-trip. A failed pre-check falls back to the original
  candidates. (#478)

## [0.4.24] - 2026-05-06

### Features

- **Unroll steps expose the package to broadcast.** `Unroll.UnrollStep`
  now carries `pkg: [parent, child]`; the P2A fee bump runs when the step
  is produced rather than inside `do()`. The tapscript decoder namespaces
  gain `isScriptValid(script): true | Error` for validating a leaf without
  catching exceptions. (#479)

### Bug Fixes

- **VTXOs are gated by owning script on every contract-scoped read and
  write.** Legacy address buckets could hold rows for a different script,
  which leaked into contract VTXO lists, won `txid:vout` dedup, and could
  seed the watcher baseline so it emitted a phantom `vtxo_spent`. Rows
  are now filtered by script; background sync skips mismatches with a
  warning. After a send or settle, spent inputs are persisted under
  their own contract's address, and a failure to persist now rejects the
  `send` / `settle` call instead of being logged and swallowed. An
  undecodable wallet address in cached reads now throws instead of
  returning a zero balance. (#481)
- **`refreshVtxos()` with no options syncs incrementally again.** It
  passed an empty `window` object, which bypassed the cursor-derived
  window, so every call re-downloaded the full VTXO history and never
  advanced the cursor. (#476)
- **`Unroll.completeUnroll` builds the output for the wallet's
  network.** The output address was decoded as mainnet, so regtest and
  testnet addresses failed with `Unknown letter`. (#479)

### Internal

- **BIP-68 helpers centralised** in `src/utils/timelock.ts`;
  `timelockToSequence` / `sequenceToTimelock` keep the same root exports.
  (#412)

## [0.4.23] - 2026-05-04

### Breaking Changes

- **`Asset.amount` and `AssetDetails.supply` are now `bigint` (was
  `number`).** Number-typed asset amounts overflowed silently above
  2^53; switching the type ensures protocol-level money handling
  cannot lose precision. Cascade through providers, transaction-history
  aggregation, `wallet.getBalance`, `wallet.send` change-output
  accounting, the delegator, validation, and asset coin selection.
  `IssuanceParams.amount` / `ReissuanceParams.amount` /
  `BurnParams.amount` are also `bigint` now. Persistence layer
  serializes amounts as strings — `deserializeAsset` accepts legacy
  on-disk numbers, new strings, and runtime bigints, so no data
  migration is required. Callers doing arithmetic on
  `asset.amount` / `assetDetails.supply` get a clear TS error and
  must work in bigint or call `Number(...)` explicitly. (#472)

### Features

- **`HDDescriptorProvider` for HD receive-address rotation.** New
  wallet-layer `DescriptorProvider` backed by `SeedIdentity` that
  owns a single global derivation index and rotates the active
  receive descriptor on demand. State persists under
  `walletRepository.settings.hd` so no schema migration is required.
  The provider is now a pure rotating allocator —
  `getNextSigningDescriptor()` is the only entry point; the read-side
  "current descriptor" surface lives in the contract repository
  instead. Mirrors the dotnet SDK's `IArkadeAddressProvider` shape.
  (#440)
- **HD wallet primitives on `SeedIdentity` / `MnemonicIdentity`.**
  Identities now expose the wildcard descriptor template directly
  via the public `descriptor` field, with `isOurs` matching across
  HD indices and a `signWithDescriptor` API that derives the right
  child key per request. The descriptors-scure library now drives
  template materialization (`expand({ index })`), `isRanged`
  classification, and `canonicalExpression` — replacing hand-rolled
  regex substitution and tolerating checksum-suffixed templates.
  Constructors take `(seed, opts)` directly and validate inputs as
  wildcard templates. `ReadonlyDescriptorIdentity` is HD-aware too,
  so watch-only HD wallets can rotate receive addresses without
  seed access. Secret-bearing state (seed / mnemonic / passphrase)
  is held in module-private `WeakMap`s rather than public fields,
  removing the JS-level enumeration path that TypeScript visibility
  doesn't actually close. (#439)
- **Default to bitcoin mainnet + `https://arkade.computer`.** New
  `getArkadeServerUrl(network)` helper plus mainnet defaults reduce
  the configuration users have to type for production wallets. (#460)
- **`export anchor helpers`.** `TxWeightEstimator`, the `VSize` type,
  and the `timelockToSequence` / `sequenceToTimelock` BIP-68
  conversions are now part of the public API for consumers that
  need to estimate fees or work with relative timelocks. (#468)

### Bug Fixes

- **Electrum: `transaction.get_merkle` `missingheight` was treated as
  a hard error during electrs index lag.** electrs can briefly return
  `missingheight` from `get_merkle` for txs that are confirmed
  enough to appear in `listunspent` but not yet fully indexed. The
  provider now treats this the same as the matching wording on
  `block.header` lookups — confirmation status flips to `false` until
  the next poll, mirroring the old verbose-tx path's
  `blocktime || time || 0` fallback. Genuine errors still propagate.

### Internal

- **arkade-regtest image bumped** for refreshed regtest fixtures.
  (#465)

## [0.4.22] - 2026-04-29

### Bug Fixes

- **`ContractWatcher` `vtxo_received` events stopped delivering all
  required fields.** `ContractVtxo` was missing the inheritance from
  `VirtualCoin`, so consumers downcasting to that shape silently lost
  data. The fix re-establishes the type relation, scopes auto-delegate
  to delegate-typed contracts only (and moves the filter into the
  delegator manager where it belongs), and adds a debug log on the
  watcher path so future drift is observable. (#462)
- **Expo SDK 55 unified versions rejected by peer ranges.** SDK 55
  ships `expo-sqlite` / `expo-background-task` / `expo-task-manager`
  on the unified 55.0.x line. Widened the peer ranges to accept both
  the legacy lines and the new unified majors so installs don't
  emit peer warnings. (#463)

## [0.4.21] - 2026-04-28

### Bug Fixes

- **Two indexer SSE subscriptions opened per wallet — one from
  `notifyIncomingFunds`, one from `ContractManager` — for the same
  scripts.** `notifyIncomingFunds` now piggybacks on the
  `ContractManager` event bus instead of opening its own subscription.
  Adds a cold-start kick in `tryUpdateSubscription` so the listener
  opens promptly when the first contract is added after a zero-script
  `startWatching`. Closes #454. (#457)
- **Server-vs-client `unilateralExitDelay` divergence broke contract
  registration after the mainnet pin.** Wallet now reconciles a
  hardcoded exit delay against the value advertised by `arkd.getInfo`
  and registers contracts under both so existing addresses keep
  resolving while new addresses use the configured value. (#456)
- **`getWalletScripts` / `getScriptMap` silently fell back to the
  default script on fresh wallets.** Both accessors guarded contract-
  manager init via internal flags and on a fresh wallet that hadn't
  yet completed bootstrap they returned only the current default
  script — hiding historical default and delegate VTXOs from
  subscriptions and pending-tx flows. Drop the guards and always go
  through `getContractManager`; let init errors bubble. (#459)
- **SSE iterator could leak the underlying connection on abort.**
  Hardened iterator cleanup so `return()` and the abort signal both
  release the connection, including the path where the caller never
  iterates (see #433). (#453)

## [0.4.20] - 2026-04-27

### Features

- **Mnemonic and seed identities supported in the service-worker
  wallet.** `ServiceWorkerWallet.create()` no longer requires a
  single-private-key identity. Adds a tagged
  `SerializedIdentity` envelope spanning all SDK identity classes
  (single-key, readonly-single-key, seed, mnemonic,
  readonly-descriptor) and routes it through `INITIALIZE_MESSAGE_BUS`.
  Readonly wallets always downgrade signing identities at the
  serialization boundary so signing material cannot cross into the
  worker for read-only flows. The legacy `{ privateKey }` /
  `{ publicKey }` wire shape is still accepted by new workers (with
  a one-time deprecation warning) so an older page build can still
  initialize a newer worker during a rolling upgrade; the reverse
  direction is deliberately not supported. SDK-created service-worker
  wallets denormalize their init config so a lost cache (e.g. a
  service-worker restart) self-heals via a rebuilt envelope rather
  than failing with "missing configuration". The mnemonic / seed
  envelopes carry master-seed material — documented as a deliberate
  trade-off for class-preserving round-trip; threat-model section
  added to `src/worker/browser/README.md`. (#447)
- **Production-ready `ElectrumOnchainProvider`.** WebSocket-based
  onchain provider implementing the same `OnchainProvider` interface
  as `EsploraProvider`. Uses scripthash subscriptions instead of
  polling, derives output amounts from raw tx bytes (exact bigints,
  never `Math.round(value * 1e8)`), caches the chain tip via a single
  headers subscription, batches initial `watchAddresses` setup via
  `Promise.all`, and lifts `getTxOutspends` from
  O(outputs × history × fetch) to O(4 round trips). Atomic 1P1C
  package broadcast (TRUC / BIP 431) via Fulcrum's
  `blockchain.transaction.broadcast_package` — there is no fallback
  to sequential broadcast: when the server doesn't implement it, the
  caller gets a clear error rather than a silent failure at the
  parent step. Compatible with both Fulcrum and electrs for the core
  methods (`scripthash.{listunspent, get_history, subscribe}`,
  `transaction.{get, get_merkle, broadcast}`,
  `block.header`, `headers.subscribe`, `estimatefee`, `relayfee`);
  `broadcast_package` is Fulcrum-only. (#450)
- **Output descriptors as first-class contract params.** Contract
  handlers now accept descriptor strings (`tr(...)`) for
  `pubKey` / `serverPubKey` instead of `Uint8Array`. Adds a
  `DescriptorProvider` interface, a `StaticDescriptorProvider`
  wrapper for legacy `Identity` instances, and per-`SigningRequest`
  descriptors so a single `signWithDescriptor()` call can sign
  multiple inputs at different derivation indices. Pubkey
  comparisons in role resolution are now case-insensitive. (#411)

### Bug Fixes

- **Service-worker `MessageBus` could leave a caller's message id
  silently unanswered.** Six paths could drop responses, hanging the
  client until its own timeout fired: unknown handler tag, handler
  returning `null`/`undefined`, handler completing past the per-
  message timeout, dropped reply due to detached source, and so on.
  Every message now produces exactly one final response — explicit
  ack, error, late-delivery (within a 5-minute grace window), or
  abandoned-after-grace. Adds `messageTimeoutOverrides` so callers
  can set per-message-type / per-handler-tag timeouts (e.g. SETTLE
  needs more than GET_VTXOS), uses `Object.prototype.hasOwnProperty`
  for the override-map lookup so a message named like a prototype
  method doesn't resolve to a non-numeric value, and labels timeout
  errors with the message type so surfaced errors name the operation
  the client actually triggered. (#451)
- **Streaming SETTLE / RECOVER_VTXOS / RENEW_VTXOS hit the
  service-worker timeout during quiet protocol gaps.** Settlement
  surrenders control to the Ark server and peers, so multi-second
  silent intervals are normal and were tripping the page-side 50s
  inactivity timer plus the worker-side 30s wrapper. Both sides now
  exempt those three message types; SW death is still detected
  out-of-band via `PING` / `MESSAGE_BUS_NOT_INITIALIZED` on short
  concurrent requests. (#446)
- **`VtxoManager` crashed handling fees on edge inputs.** Fee
  calculations and types in the manager are now consistent with the
  rest of the wallet path. (#449)

### Performance

- **SSE reconnect spam on transient drops.** `getEventStream`
  reconnect attempts now reject quietly so the wallet's own retry
  logic isn't drowning the console with errors that the SDK
  recovers from on its own. (#452)

### Internal

- **`MessageBus` enforces one-response-per-message at the
  transport boundary.** Adds a bus-owned `Set` of late-delivery
  watchers with per-record `settled` flags so duplicate or
  post-stop deliveries are dropped at the source. Routes the four
  pre-handler response sites (PING ack, INIT ack, not-initialized
  error, invalid-envelope error) through the same `deliverResponse`
  helper so a null `event.source` is logged in debug rather than
  dropped silently. (#451)

## [0.4.19] - 2026-04-23

### Bug Fixes

- **`BatchStarted` race could miss the event without leaking the
  subscription.** Reordered subscription setup so the
  event handler is attached before the first event can fire, and
  ensured the subscription is cleaned up on every error path.
  Closes #443. (#445)
- **`getVtxos` returned VTXOs that were already committed to an
  in-flight `settle()` or `send()`.** Three classes of coin-selection
  race were possible: a concurrent UI call to `getVtxos()`
  reselecting inputs already on their way out; `VtxoManager`
  auto-renewal firing on a `vtxo_received` event during a manual
  `settle()`; and a second auto-renewal slipping past
  `renewalInProgress` and picking the same VTXOs the first one
  already submitted. Outpoints committed to an active spend are now
  tracked in an in-memory `Set<string>` and filtered from
  `getVtxos()`. The set is populated before `safeRegisterIntent` /
  `buildAndSubmitOffchainTx` (no visibility gap), cleared in `finally`
  before the abort signal fires (preserves the SSE cleanup path from
  #433), and is in-memory only — a crash self-heals on the next boot.
  Wired into `_settleImpl`, `_sendImpl`, and `sendBitcoin`'s
  `selectedVtxos` branch. (#444)
- **Stale VTXO cache could survive across `VTXO_ALREADY_SPENT`
  errors.** The server returns `VTXO_ALREADY_SPENT` when the local
  cache is out of date relative to the server. Both the event-driven
  renewal path and the poll-driven `runPeriodicSettle` now trigger a
  full `contractManager.refreshVtxos()` (throttled at 30s) and skip
  the cycle without bumping the consecutive-failure counter, so the
  next cycle retries immediately once the refreshed data lands.
  Combined with the SSE leak fix below, this closes the remaining
  client-side contributors to the 2026-04-18 retry-storm incident.
  (#437)
- **`runPeriodicSettle` and `_settleImpl` tried to settle unconfirmed
  boarding UTXOs.** Ark rejects those with `INVALID_PSBT_INPUT` and
  in the periodic-poll path each rejection bumped the
  exponential-backoff counter — delaying legitimate settle attempts
  and flooding logs until the funding tx confirmed (~10 min). Both
  paths now filter on `utxo.status.confirmed` pre-flight; since the
  failure never happens, the backoff counter is no longer affected.
  Fixes #438. (#442)
- **`RestArkProvider.getEventStream` leaked SSE connections.** The
  provider opened the `EventSource` eagerly outside the async
  generator body. If the caller (e.g. `_settleImpl`) threw after
  creating the stream but before the first iteration — notably when
  `safeRegisterIntent` rejected — the generator body never ran, the
  abort handler was never attached, and the trailing
  `abortController.abort()` became a no-op. Observable as a
  persistent 16-18 SSE listener floor on arkd across quiet hours.
  Move the `EventSource` allocation inside the generator body,
  override `return()` so closing the generator always releases the
  connection, and call `stream.return()` in `_settleImpl`'s
  `finally` to force cleanup even when iteration never started.
  (#433)

## [0.4.18] - 2026-04-22

### Bug Fixes

- **Multi-contract wallets silently corrupted VTXO spending
  metadata.** Every callsite that converted a bare `VirtualCoin`
  into an `ExtendedVirtualCoin` via `extendVirtualCoin(this, vtxo)`
  used the wallet's *default* `offchainTapscript`, regardless of
  which contract actually locked the VTXO. For wallets with only a
  default contract that worked; for wallets with additional contracts
  (delegate, vHTLC, swaps) every non-default VTXO was written back to
  the repository with the default contract's forfeit/intent
  tapscripts. With the indexer now emitting `vtxo.script` and the
  repositories persisting it, VTXOs are attributed to their owning
  contract via a mandatory `extendVirtualCoinForContract` lookup;
  the default-tapscript fallback is gone, and `extendVirtualCoin`
  was deleted entirely so no future code path can re-introduce the
  bug. Service-worker clients now route annotation through
  `ContractManager.annotateVtxos` over RPC instead of a duplicated
  client-side implementation that swallowed errors and re-stamped
  the default tapscript. Single-default wallets observe no
  behaviour change. (#431)
- **`VirtualCoin.script` is now required (was `string | undefined`).**
  Tightens the type so every callsite can trust the field. All three
  storage backends (SQLite, Realm, IndexedDB) gain a migration that
  derives the script from the VTXO's Ark address for legacy rows via
  a shared `scriptFromArkAddress` helper. SQLite uses a transactional
  table rebuild (`BEGIN IMMEDIATE` … `COMMIT`) so a crash mid-rebuild
  rolls back to the original `vtxos` table untouched — eliminating
  a data-loss window where `DROP TABLE` had committed but
  `RENAME tmp → vtxos` hadn't. Realm bumps `ArkVtxo` to schema v2
  and exposes a `runArkRealmMigrations` helper that consumers compose
  into their own `onMigration` callback. IndexedDB bumps to DB v3
  with cursor-based backfill plus a read-time backfill safety net.
  Realm's row-level backfill gate keys on per-row presence rather
  than `oldRealm.schemaVersion < 2` so consumers at higher schema
  versions still get the backfill. (#431)
- **Persistent VTXO cache could rewind under concurrent syncs.**
  `advanceSyncCursor` is now monotonic via `Math.max`, so out-of-order
  commits can't slip the global cursor backwards and force the next
  delta window to re-fetch everything between the two commit points.
  Subset polls intentionally don't advance the cursor so they can't
  hide data other contracts still need to pick up. (#431)
- **Boarding-settle retry treadmill across tabs (2026-04-18
  incident).** Three changes together: (a) boarding-settle cooldown
  in `VtxoManager` arms after every attempt — success or failure —
  with an exponentially-scaled cap of 5 min, so a persistently
  failing input doesn't produce identical RegisterIntent + DeleteIntent
  pairs every 60s poll; (b) `safeRegisterIntent`'s "duplicated input"
  retry proof is now signed over the caller's inputs (boarding UTXOs
  included), not `getVtxos()`, so the stuck intent is actually cleared;
  (c) the poll body is wrapped in `navigator.locks` with
  `ifAvailable: true` so only one same-origin context (tab / SW)
  registers intents per interval (no-op in Node / RN). (#431)
- **`SQLite` and `Realm` repositories silently dropped `vtxo.script`.**
  The IndexedDB and in-memory repositories round-tripped the field;
  SQLite had no column and Realm had no schema property. The two
  explicit-mapping repositories now persist `script` (SQLite via an
  idempotent `ALTER TABLE` plus secondary index, Realm via an
  optional indexed property) so script-based attribution survives
  reload. The "duplicate column" error SQLite raises on re-add is
  caught and ignored. (#431)
- **VTXO renewal cooldown wasn't armed on failed renewals.** Moving
  `lastRenewalTimestamp = Date.now()` into the `finally` block
  guarantees the 30s cooldown applies even when `settle()` throws.
  Without this, a failed renewal left the timestamp unchanged and the
  next `vtxo_received` event re-entered the renewal immediately on
  every subsequent VTXO until one succeeded or the error recurred in
  a tight loop. (#431)
- **`deleteIntent` failures were silently swallowed.** Replaces the
  `.catch(() => {})` in the settle error path with logging plus the
  failing input IDs so a lingering intent — which would surface later
  as an opaque "duplicated input" — can be traced to the settle
  attempt that failed. (#431)
- **Periodic settle ignored expiring VTXOs.** The poll loop only
  settled fresh boarding UTXOs; VTXO renewal fired only off the
  `vtxo_received` event. Wallets with VTXOs drifting toward expiry
  but no recent activity had no periodic renewal path. Renamed the
  loop to `runPeriodicSettle` and now bundles near-expiry VTXOs
  alongside unsettled boarding UTXOs into a single intent, with
  unified cooldown state across both paths. When the event-driven
  renewal is mid-flight, VTXOs are omitted from the poll-path
  intent to avoid double-spending. (#431)
- **Subscription baseline drift after restart.**
  `ContractWatcher.addContract` now pre-populates `lastKnownVtxos`
  from the wallet repository before the first poll runs. Without
  this, every persisted VTXO appeared "new" on the first poll after
  (re)start, triggering redundant per-VTXO delta syncs and firing
  spurious `vtxo_received` events to consumers. On `connection_reset`
  the manager refetches and reconciles the pending frontier for every
  watched contract — active OR holding cached VTXOs — not just active
  ones, so an inactive contract whose state flipped during an outage
  isn't left with stale data. (#431)
- **Expo background poll silently drifted to "always spendable".**
  The Expo contract-poll task fetched with `spendableOnly: true` and
  called `walletRepository.saveVtxos`, which is an upsert with no
  batch delete. A VTXO that became spent between polls was never
  re-observed and stayed marked as spendable in the repository
  forever — producing silently wrong balances the longer an installed
  wallet ran. Now fetches the full set so the upsert overwrites stale
  records with their latest state, matching `ContractManager.syncContracts`.
  (#431)

### Performance

- **`getContractsByScript` no longer loads every contract on every
  call.** Helper now takes an `Iterable<string>` and forwards it to
  the repository's existing script filter. A shared
  `collectVtxoScripts` helper dedupes scripts across
  `newVtxos` / `spentVtxos` / inputs at each callsite. Wallets with
  many historical contracts no longer pay the full fetch on every
  subscription update, every `updateDbAfterOffchainTx`, and every
  `updateDbAfterSettle`. (#431)
- **Default sync scoped to the watched set.** `syncContracts({})`
  used to fall through to `contractRepository.getContracts()` —
  every contract ever persisted, including dormant ones holding no
  cached VTXOs. Switched to `ContractWatcher.getWatchedContracts()`
  so full-scope syncs match what the subscription actually watches
  (active OR `lastKnownVtxos` non-empty). (#431)

### Observability

- **`getContractsByScript` warns on default-tapscript fallback.** A
  bare `catch { return new Map() }` swallowed errors (init failure,
  repository errors) and silently rerouted every VTXO through the
  default-tapscript fallback — exactly the regression this PR was
  preventing. Errors are logged at warn so the degradation is
  visible in production logs. (#431)
- **Subscription drops aggregated at debug level.** When the
  subscription covers multiple scripts and an incoming VTXO carries
  no `script` field or resolves to a script we're not watching, it's
  silently skipped so we don't fan it out into every contract's
  `lastKnownVtxos`. The failsafe poll backfills these, but the drop
  was previously invisible. Emits an aggregate debug log per batch.
  (#431)

### Internal

- **Removed the contract-level expiry concept.** Contract-level
  `expiresAt` and `contract_expired` events layered an expiration
  idea on top of VTXO-level `batchExpiry` that never had a clear
  purpose. Stripped from types, handlers, watcher, manager, poll
  processor, repos, docs, and examples. The underlying SQLite
  `expires_at` and Realm `expiresAt` columns are left in place to
  avoid a schema migration; we simply stop reading/writing them.
  (#431)

## [0.4.17] - 2026-04-21

### Bug Fixes

- **Default address for swept VTXOs.** Wallet now retrieves VTXOs
  via the contract manager (rather than reaching past it), includes
  spent VTXOs in `getContractsWithVtxos()` so swept VTXOs surface,
  and treats every contract as a bootstrap candidate when forced —
  so swept VTXOs landing on the wallet's default address are routed
  correctly. Resets cursors on init and deduplicates indexer calls
  along the way. (#432)
- **`getDefaultAddress` removed.** Callers should resolve addresses
  through the contract manager instead of treating "default" as a
  separate concept. (#421)

### Internal

- **e2e settlement test tolerates `VtxoManager` renew race.** The
  default-on settlement config means `VtxoManager` may dispatch a
  background renewal mid-test; assertions now tolerate the extra
  movement. (#434)
- **Regtest image bumped.** (#429)

## [0.4.16] - 2026-04-17

### Bug Fixes

- **Mainnet unilateral exit delay pinned to `605184` seconds.** Ark
  servers are about to lower the advertised unilateral exit delay
  from ~7 days to ~1 day. Existing mainnet wallets derive addresses
  using the old value; following the server would produce different
  scripts and break address continuity. Hardcoded `605184` on
  mainnet, kept the server value on other networks, and explicit
  `config.exitTimelock` still overrides the mainnet pin. (#426)

### Internal

- **e2e coverage for cross-server-config contract registration.**
  Reload a delegator wallet with a different `unilateralExitDelay`
  and assert both old and new default + delegate contracts coexist,
  the new address matches the new delegate, and VTXOs on both
  addresses stay visible. (#425)

## [0.4.15] - 2026-04-13

### Bug Fixes

- **Proof tx `lockTime` confused BIP-68 relative timelocks with
  BIP-65 absolute nLockTime.** `craftToSignTx` was taking the max of
  per-input `nSequence` values and assigning it to `tx.lockTime`,
  conflating the two encodings. A VTXO with a 605184s CSV timelock
  produced `lockTime = 4195486` on the signed proof. Now matches
  BIP-322 by hardcoding `lockTime = 0`; per-input `nSequence` still
  carries the CSV value on the PSBT input. The proof tx is
  unbroadcastable (its `toSpend` references a zero-hash outpoint per
  BIP-322) and serves only as a sighash commitment, so `nLockTime`
  and `nSequence` have no consensus meaning here — they just need to
  agree between signer and verifier. (#423)
- **Unroll `completeUnroll` derived `nSequence` from the wrong
  source.** The `nSequence` on the completion tx must come from the
  CSV timelock encoded on the VTXO, not from the prior tx's sequence
  field. Now uses the shared `timelockToSequence` helper. (#405)
- **Stale VTXOs not reconciled during delta sync.** The
  `pendingOnly` reconciliation could mark valid preconfirmed VTXOs
  as spent in two scenarios: (a) mixed bootstrap/delta sync where
  the cache scan checked all VTXOs but the indexer fetch only
  covered delta scripts; (b) a paginated `pendingOnly` response
  where a truncated first page made every VTXO outside that page
  look absent. Replaces the multi-step pending/spendable cascade
  with a single full re-fetch over delta scripts and reconciles all
  states (not just preconfirmed). Cursors advance after
  reconciliation rather than before. (#413)
- **VHTLC handler block-height CLTV check.** Block-height locktimes
  (< 500_000_000) on the VHTLC `claimDelay` / `refundDelay` /
  `refundNoReceiverDelay` fields are now correctly compared against
  block heights rather than unix timestamps. (#408)
- **Auto-renewal `VTXO_ALREADY_SPENT` no longer logs as an error.**
  The server returns this when a user-initiated transaction spends
  a VTXO before auto-renewal picks it up. It's harmless — renewal
  retries on the next cycle — and was falling through to
  `console.error`. (#394)

### Features

- **`BatchSignableIdentity` for one-shot batch PSBT signing.** Adds
  a sub-interface that browser wallet providers can implement to
  sign all checkpoint + main tx PSBTs in a single wallet popup
  instead of N+1 individual confirmations. When the identity
  supports `signMultiple`, `buildAndSubmitOffchainTx` pre-signs
  everything upfront and merges the stashed user signatures onto the
  server-signed checkpoints after `submitTx` returns. Identities
  without batch support fall back to the existing sequential signing
  path unchanged. Transactions are cloned before being passed to
  `signMultiple()` to prevent provider mutation; the contract is
  documented as "exactly one result per request, in the same order".
  (#395)
- **Identity creation `opts` is optional.** Default network is
  mainnet (matching the wallet default in #355) so identities can be
  constructed without arguments for the common case. (#393)
- **Number-typed CLTV values are accepted.** `parseCltv` now also
  parses `number` block heights / unix timestamps in addition to
  bigint, simplifying integration with code that hasn't migrated to
  bigint yet. (#404)

### Internal

- **`arkade-regtest` submodule replaces bespoke docker-compose
  stack.** `regtest/server.Dockerfile` and `regtest/wallet.Dockerfile`
  are gone; the shared `arkade-regtest` submodule is the single
  source of truth, pinned to `arkd` v0.9.0 via `.env.regtest`. The
  CI nigiri Action and docker build steps go away with it. (#386)
- **Strict server health check in e2e setup.** Test setup now waits
  for arkd to be ready and skips wallet recreation when an existing
  wallet is detected, reducing flakiness. (#397)

## [0.4.14] - 2026-03-31

### Features

- **Configurable per-message timeouts in the service-worker
  bus.** Page-side callers can now set per-message-type or
  per-handler-tag timeouts via `messageTimeoutOverrides` to
  accommodate operations whose duration legitimately varies (e.g.
  SETTLE vs GET_VTXOS). Sensible defaults applied when no override
  is given. (#371)

### Internal

- **Bumped `@bitcoinerlab/descriptors-scure` to 3.1.7.** (#392)

## [0.4.13] - 2026-03-27

### Internal

- **Replaced `@kukks/bitcoin-descriptors` with
  `@bitcoinerlab/descriptors-scure`.** Ongoing migration to the
  scure-stack descriptor library; aligns noble-curve versions with
  the new dep so a single curve implementation ships in builds.
  (#385)

## [0.4.12] - 2026-03-26

### Bug Fixes

- **Duplicate VTXO bootstrap on first wallet load.** Two related
  causes: (a) `getVtxos()` and `getTransactionHistory()` triggered
  `syncVtxos()` independently when called concurrently during init,
  duplicating the paginated VTXO fetch — on a wallet with ~3500
  VTXOs that doubled ~1.9 MB of network traffic. Added an inflight
  promise guard so concurrent callers share the same in-flight
  sync. (b) `createContract()` fetched all VTXOs for a new contract
  but did not advance the sync cursor, so when the watcher's
  `addContract()` then emitted a `vtxo_received` event,
  `handleContractEvent()` called `deltaSyncContracts()` which found
  no cursor and re-bootstrapped the same script. The cursor now
  advances after the initial fetch so the event-driven delta sync
  sees it and skips the redundant bootstrap. (#387)

## [0.4.11] - 2026-03-26

### Features

- **Persistent transaction history with per-script delta sync.**
  Introduces `WalletState.settings.vtxoSyncCursors` — per-script
  high-water marks — so subsequent VTXO fetches pull only the
  changes since the last sync rather than the full history. Uses a
  bounded sync window with safety lag and overlap margins for
  correctness. `getVtxos()` reads cursors and fetches deltas;
  `getTransactionHistory()` is now cache-first via a shared
  `syncVtxos()` method, eliminating the redundant second indexer
  fetch. After delta sync on init, all pending (not-yet-finalized)
  VTXOs are re-fetched via `pendingOnly` to catch state changes
  outside the delta window. `clearSyncCursors()` is exposed on the
  wallet for debugging and recovery; `ContractManager.refreshVtxos()`
  clears all cursors before doing a full fetch. (#381)

### Performance

- **VTXO indexer page size raised from 200 to 500.** Reduces the
  number of paginated indexer calls for wallets with >1k VTXOs (e.g.
  16 calls → ~6 on a 5000-VTXO wallet). (#379)
- **Multiple wallet network requests deduplicated.** Avoid duplicate
  subscriptions on wallet reload, parallelize `getPendingTxs` batch
  fetches, throttle paged calls by 500ms, fetch `getInfo` and
  `getDelegateInfo` once before parallel delegation, deduplicate
  outspend lookups in `getBoardingTxs`, pre-collect and batch
  uncached txids into a single `getVtxos({ outpoints: [all] })`
  call, only check pending transactions on start, fetch boarding
  UTXOs once and pass them to both `settleBoardingUtxos()` and
  `sweepExpiredBoardingUtxos()`, and chunk the batched outpoints
  lookup. Cumulatively a sizeable reduction in startup network
  pressure. (#379)

### Bug Fixes

- **`dispose()` returned before `pollDone` resolved.** A wallet
  disposal that fired during an in-flight poll could leave the poll
  task running. `dispose()` now awaits `pollDone` and clears the
  disposal timeout when the poll finishes first. (#370)

### Internal

- **Bumped `@kukks/bitcoin-descriptors` to 3.2.3.** Fixes Vite
  browser builds broken by Node-only `createRequire` in 3.2.2: the
  3.2.3 release replaces it with dynamic `import()` for
  browser-compatible lazy loading of the optional miniscript
  dependency. (#383)
- **Bumped `@kukks/bitcoin-descriptors` to 3.2.2.** Makes
  `@bitcoinerlab/miniscript` an optional peer dependency. ts-sdk
  doesn't use miniscript descriptors, so this reduces install
  footprint with no code change required. (#373)

## [0.4.10] - 2026-03-19

### Bug Fixes

- **Service-worker reinit failed after reload.** A reinit-after-
  reload bug on the service-worker wallet path meant the wallet
  could not be re-attached cleanly. Constants now used for error
  descriptions; tests cover the reinit flow end-to-end. (#368)
- **`arkTransaction` rejected the second OP_RETURN output.** Limit
  raised to two OP_RETURN outputs (the protocol's actual upper
  bound), matching server expectations. (#366)
- **Exported `MESSAGE_BUS_NOT_INITIALIZED` error.** Consumers
  catching this state had no exported constant to compare against;
  now exported from the worker barrel. (#369)

## [0.4.9] - 2026-03-18

### Performance

- **Indexer round-trips during wallet bootstrap reduced from ~21 to
  2 (one per contract).** `ContractManager.initialize()` and
  `createContract()` now fetch the full VTXO history (including
  spent/swept) rather than just spendable ones, populating the
  repository so downstream reads (balance, transaction history,
  spendable VTXOs) hit the cache instead of the indexer. The
  service-worker `onWalletInitialized` is restructured so contract
  manager init runs first; subsequent reads (`getVtxosFromRepo()`,
  `buildTransactionHistoryFromCache()`) consume the populated cache.
  GET_VTXOS / GET_BALANCE / GET_TRANSACTION_HISTORY all route through
  repository reads now. `connection_reset` uses `includeSpent: true`
  so the repo keeps full VTXO history after reconnect; `RELOAD_WALLET`
  forces a fresh indexer fetch via `ContractManager.refreshVtxos()`
  instead of being a silent no-op. (#360)
- **N indexer calls collapsed into one when fetching VTXOs for
  multiple contracts.** `ContractManager.fetchContractVtxosBulk()`
  now issues a single batched `getVtxos` call with all contract
  scripts instead of N parallel calls. `VirtualCoin` carries an
  optional `script` field populated by `convertVtxo()` in both
  `RestIndexerProvider` and `ExpoIndexerProvider`, so callers can
  route each returned VTXO back to its contract without a separate
  lookup. Closes #362. (#364)

### Bug Fixes

- **VTXO renewal feedback loop hammered the indexer.** When VTXOs
  are renewed via `settle()`, the server emits new VTXOs that
  trigger `vtxo_received` events. Without guards, this immediately
  triggered another `renewVtxos()` call — an infinite
  settle→receive→settle loop. Two defenses: a re-entrancy guard
  skips `vtxo_received` while a renewal is in flight; a 30s cooldown
  window suppresses `vtxo_received` events shortly after a
  successful renewal, since those VTXOs are our own settlement
  output. The poller's `disposed` flag also blocks new timeouts after
  `dispose()` is called, and `settleBoardingUtxos()` now rethrows
  errors instead of silently returning, so the poll loop's `hadError`
  tracking actually drives backoff. (#358)
- **Infinite reconnect loop when arkd's subscription expired after
  inactivity.** Retry logic now only fires when the subscription
  isn't found; other errors don't trigger the reconnect storm. (#363)
- **Service-worker creation arguments lost across reload.**
  Preserves the original creation arguments so service-worker
  wallets can self-rebuild without "missing configuration". (#365)

## [0.4.8] - 2026-03-17

### Features

- **`settlementConfig` is enabled by default with boarding UTXO
  sweep on.** Replaces `RenewalConfig` with `SettlementConfig`;
  unifies threshold units to seconds; adds `boardingUtxoSweep` so
  expired boarding UTXOs are auto-swept back to a fresh boarding
  address via the unilateral exit path before being re-onboarded.
  Multiple expired UTXOs batch into a single tx with a dust guard.
  Block-based timelocks supported via `chainTipHeight`.
  `RenewalConfig` and `thresholdMs` remain backwards-compatible.
  Wallets created without `settlementConfig` now opt in to settlement
  with default behaviour (3-day VTXO renewal threshold, sweep
  enabled, 60s poll interval); explicit opt-out via
  `settlementConfig: false`. `VtxoManager` is exposed on
  `ServiceWorkerWallet` so SW callers can `getVtxoManager()` /
  `renewVtxos` / `recoverVtxos` / `getRecoverableBalance` /
  `getExpiringVtxos` directly. (#344, #352)
- **Network mismatch guard between identity and Ark server.**
  `isMainnet` defaults to `true` (production-first), and
  `Wallet.create` plus `ReadonlyWallet`'s constructor throw if a
  seed-based identity's network doesn't match the Ark server (e.g. a
  mainnet identity connected to a testnet server). Closes #347.
  (#355)
- **Compilation target moved to ES2022.** Lets us use modern syntax
  (`Array#at`, top-level `await`, nullish coalescing assignment) in
  the source. Existing consumers on Node 22+ / modern browsers are
  unaffected. (#354)

### Bug Fixes

- **Boarding UTXO poller caused rate limiting.** Three changes to
  reduce API pressure: (a) `setInterval` replaced with `setTimeout`
  chaining so a slow poll can't stack up behind the fixed timer; (b)
  exponential backoff on consecutive failures (base interval doubles
  per failure, capped at 5 min, resets on success); (c) eliminate
  duplicate `getBoardingUtxos()` call in `settleBoardingUtxos()` by
  filtering the already-fetched list in-place instead of calling
  `getExpiredBoardingUtxos()` (which re-fetched). (#353)
- **Concurrent operations registering VTXOs with the Ark server.**
  Operations that register VTXOs (settle, send, recover, renew) are
  now serialized so two flows can't both try to spend the same
  inputs and cause server-side rejection storms. (#357)

### Performance

- **Read-only request deduplication and SW health check.** The
  message bus dedups read-only requests, performs a healthcheck
  before sending, and uses robust `Error` types for serialization
  consistency between worker and page. (#356)

## [0.4.7] - 2026-03-16

### Internal

- **Quieted VTXO renewal log noise on no-op cycles.** Don't log
  errors when there's nothing to renew or when the only renewable
  VTXOs are below dust. (#350)

## [0.4.6] - 2026-03-13

(No user-visible changes — release commit only.)

## [0.4.5] - 2026-03-13

(No user-visible changes — release commit only.)

## [0.4.4] - 2026-03-12

### Bug Fixes

- **Asset packet referenced the wrong output index in `settle()`.**
  Used a "first offchain output" heuristic to decide which output
  receives the asset packet. When the settlement had outputs in a
  different order than expected (e.g. an onchain recipient before
  the wallet's own offchain output), the asset packet referenced
  the wrong index and arkd reported `asset output not found in
  asset group <id> at index 0`. Now matches by destination script
  via the same `findDestinationOutputIndex` helper introduced for
  the delegator path in #345. (#348)

### Internal

- **Force-built regtest from arkd 0.9.0** to align integration tests
  with the upcoming server release. (#349)

## [0.4.3] - 2026-03-11

### Bug Fixes

- **Asset packet attached to the wrong output in delegate intents.**
  Asset packet is now attached to the wallet's own destination
  output (matched by script) rather than the last output in the
  list. Adds `findDestinationOutputIndex` as an exported helper plus
  unit tests covering matches at various positions, no match, empty
  outputs, undefined scripts, and duplicate scripts. (#345)

## [0.4.2] - 2026-03-11

### Bug Fixes

- **Service-worker event listeners were never removed.** Each
  `.bind()` call created a new function reference, so the
  `removeEventListener` call inside `stop()` couldn't find the
  registered handler and the listener leaked. Now uses
  `event.waitUntil` to signal the browser that async work is in
  flight, and stores the bound reference for clean removal on stop.
  (#341)

## [0.4.1] - 2026-03-11

### Features

- **Asset packet on delegate intents.** Asset packets are appended
  to delegate intents so delegators can renew asset-bearing VTXOs.
  (#343)
- **`createTaskDependencies` factory for custom schedulers.** New
  factory in `worker/expo` builds the `TaskDependencies` object
  needed by `contractPollProcessor`, extracting the
  `extendVtxo` construction logic that was previously inlined in
  `defineExpoBackgroundTask`. Consumers running custom task
  schedulers (e.g. bare React Native with
  `react-native-background-fetch`) can now use the task processors
  without depending on Expo. Also exports `extendVirtualCoin`,
  `extendVtxoFromContract`, and `extendCoin`. (#336)

## [0.4.0] - 2026-03-06

Baseline of the `0.4.x` line. Released from the `0.4.0-next` branch
(see the `v0.4.0-next.0` … `v0.4.0-next.8` pre-release tags in `git
tag` for the staged work that landed in this version).

Pre-0.4 release history (0.3.x and earlier) is in `git log`.
