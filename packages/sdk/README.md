# Arkade TypeScript SDK

The Arkade SDK is a TypeScript library for building Bitcoin wallets using Arkade.

Guides, concepts, and API examples live at [docs.arkadeos.com](https://docs.arkadeos.com). AI coding agents can install the [Arkade skills](https://github.com/arkade-os/skills) with `npx skills add arkade-os/skills`, or search the docs through the [docs MCP server](https://docs.arkadeos.com/learn/ai-agents#docs-mcp-server) at `https://docs.arkadeos.com/mcp`.

[![TypeDoc](https://img.shields.io/badge/TypeScript-Documentation-blue?style=flat-square)](https://arkade-os.github.io/ts-sdk/)
[![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/arkade-os/ts-sdk)

## Installation

```bash
npm install @arkade-os/sdk
```

## Usage

### Creating a Wallet

```typescript
import {
  MnemonicIdentity,
  Wallet,
} from '@arkade-os/sdk'
import { generateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'

// Generate a new mnemonic or use an existing one
const mnemonic = generateMnemonic(wordlist)
const identity = MnemonicIdentity.fromMnemonic(mnemonic)

// Create a wallet with Arkade support
const wallet = await Wallet.create({ identity })  // defaults to mainnet
```

`Wallet.create` also accepts short spellings: `service` in place of the
`operatorProvider`/`indexerProvider`/`onchainProvider` trio, `mode` for `walletMode` and
`settlement` for `settlementConfig`. Setting both spellings of one field throws.

### Read-Only Wallets (Watch-Only)

The SDK supports read-only wallets that allow you to query wallet state without exposing private keys. This is useful for:

- **Watch-only wallets**: Monitor addresses and balances without transaction capabilities
- **Public interfaces**: Display wallet information safely in public-facing applications
- **Separate concerns**: Keep signing operations isolated from query operations

#### Creating a Read-Only Wallet

```typescript
import { SingleKey, ReadonlySingleKey, ReadonlyWallet } from '@arkade-os/sdk'

// Create a read-only identity from a public key
const identity = SingleKey.fromHex('e09ca...56609')
const publicKey = await identity.compressedPublicKey()
const readonlyIdentity = ReadonlySingleKey.fromPublicKey(publicKey)

// Create a read-only wallet
const readonlyWallet = await ReadonlyWallet.create({
  identity: readonlyIdentity,
})

// Query operations work normally
const address = await readonlyWallet.getAddress()
const balance = await readonlyWallet.getBalance()
const vtxos = await readonlyWallet.getVtxos()
const history = await readonlyWallet.getTransactionHistory()

// Transaction methods are not available (TypeScript will prevent this)
// await readonlyWallet.send(...) // ❌ Type error!
```

#### Converting Wallets to Read-Only

```typescript
import { Wallet, MnemonicIdentity } from '@arkade-os/sdk'

// Create a full wallet
const identity = MnemonicIdentity.fromMnemonic('abandon abandon...')
const wallet = await Wallet.create({ identity })

// Convert to read-only wallet (safe to share)
const readonlyWallet = await wallet.toReadonly()

// The read-only wallet can query but not transact
const balance = await readonlyWallet.getBalance()
```

#### Converting Identity to Read-Only

```typescript
import { MnemonicIdentity } from '@arkade-os/sdk'

// Full identity
const identity = MnemonicIdentity.fromMnemonic('abandon abandon...')

// Convert to read-only (no signing capability)
const readonlyIdentity = await identity.toReadonly()

// Use in read-only wallet
const readonlyWallet = await ReadonlyWallet.create({
  identity: readonlyIdentity,
})
```

### Seed & Mnemonic Identity (Recommended)

The SDK supports key derivation from BIP39 mnemonic phrases or raw seeds using BIP86 (Taproot) output descriptors. This is the recommended identity type for new integrations — it uses standard derivation paths that are interoperable with other wallets and HD-ready for future multi-address support.

> **Note:** Prefer `MnemonicIdentity` or `SeedIdentity` over `SingleKey` for new applications. `SingleKey` exists for backward compatibility with raw private keys.

#### Creating from Mnemonic

```typescript
import { MnemonicIdentity, Wallet } from '@arkade-os/sdk'
import { generateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'

// Generate a new 12-word mnemonic
const mnemonic = generateMnemonic(wordlist)

// Create identity from a 12 or 24 word mnemonic
const identity = MnemonicIdentity.fromMnemonic(mnemonic)

// With optional passphrase for additional security
const identityWithPassphrase = MnemonicIdentity.fromMnemonic(mnemonic, {
  passphrase: 'my secret passphrase'
})

// Create wallet as usual
const wallet = await Wallet.create({
  identity: identityWithPassphrase,
})
```

#### Creating from Raw Seed

```typescript
import { SeedIdentity } from '@arkade-os/sdk'
import { mnemonicToSeedSync } from '@scure/bip39'

// If you already have a 64-byte seed
const seed = mnemonicToSeedSync(mnemonic)
const identity = SeedIdentity.fromSeed(seed)

// Or with a custom account-descriptor template (must end in "/*)")
const identityWithDescriptor = SeedIdentity.fromSeed(seed, { descriptor: template })

// Or with a custom template and passphrase (MnemonicIdentity)
const identityWithDescriptorAndPassphrase = MnemonicIdentity.fromMnemonic(mnemonic, {
  descriptor: template,
  passphrase: 'my secret passphrase'
})
```

#### aezeed Phrases (Opt-In)

See `AezeedIdentity` for the format and its birthday.

```typescript
import { AezeedIdentity, isAezeedMnemonic } from '@arkade-os/sdk'

const { identity, mnemonic } = await AezeedIdentity.generate({ passphrase: 'optional' })
const restored = await AezeedIdentity.fromMnemonic(mnemonic, { passphrase: 'optional' })

// Both formats use the BIP39 wordlist; tell them apart before choosing a parser
isAezeedMnemonic(mnemonic) // true
```

#### Watch-Only with ReadonlyDescriptorIdentity

Create watch-only wallets from an account-descriptor template:

```typescript
import { MnemonicIdentity, ReadonlyDescriptorIdentity, ReadonlyWallet } from '@arkade-os/sdk'
import { generateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'

// From a full identity
const mnemonic = generateMnemonic(wordlist)
const identity = MnemonicIdentity.fromMnemonic(mnemonic)
const readonly = await identity.toReadonly()

// Or directly from a wildcard template (e.g., exported from another wallet)
const template = "tr([12345678/86'/0'/0']xpub.../0/*)"
const readonlyFromTemplate = ReadonlyDescriptorIdentity.fromDescriptor(template)

// Use in a watch-only wallet
const readonlyWallet = await ReadonlyWallet.create({
  identity: readonly,
})

// Can query but not sign
const balance = await readonlyWallet.getBalance()
```

**Derivation Path:** `m/86'/{coinType}'/0'/0/*`
- BIP86 (Taproot) purpose
- Coin type 0 for mainnet, 1 for testnet
- Account 0, external chain, wildcard index — `identity.descriptor` is the wildcard template that drives HD rotation; consumers materialize a concrete descriptor at a specific index when they need one.

For custom `Identity` implementations, see [`TreeSignerSession`](./src/tree/signingSession.ts).

### Batch Signing for Browser Wallets

Arkade send transactions require N+1 PSBT signatures (N checkpoints + 1 main tx). With local identities like `SingleKey` or `SeedIdentity` this is invisible, but browser wallet extensions (Xverse, UniSat, OKX, etc.) show a confirmation popup per signature. The `BatchSignableIdentity` interface lets wallet providers reduce N+1 popups to a single batch confirmation.

```typescript
import {
  BatchSignableIdentity,
  SignRequest,
  isBatchSignable,
  Transaction,
  Wallet
} from '@arkade-os/sdk'

// Implement the interface in your wallet provider
class MyBrowserWallet implements BatchSignableIdentity {
  // ... implement Identity methods (sign, signMessage, xOnlyPublicKey, etc.)

  async signMultiple(requests: SignRequest[]): Promise<Transaction[]> {
    // Convert all PSBTs to your wallet's batch signing API format
    const psbts = requests.map(r => r.tx.toPSBT())
    // Single wallet popup for all signatures
    const signedPsbts = await myWalletExtension.signAllPSBTs(psbts)
    return signedPsbts.map(psbt => Transaction.fromPSBT(psbt))
  }
}

// The SDK automatically detects batch-capable identities
const identity = new MyBrowserWallet()
console.log(isBatchSignable(identity)) // true

// Wallet.send() uses one popup instead of N+1
const wallet = await Wallet.create({ identity })
await wallet.send({ address: 'ark1q...', amount: 1000 })
```

Identities without `signMultiple` continue to work unchanged — each checkpoint is signed individually via `sign()`.

### Operator Provider Caching

`RestOperatorProvider.getInfo()` fetches current operator parameters on every call. Wrap it
with `CachingOperatorProvider` when you reuse that response for fee, signer, or limit lookups:

```typescript
import { CachingOperatorProvider, RestOperatorProvider, Wallet } from '@arkade-os/sdk'

const operatorProvider = new CachingOperatorProvider(
  new RestOperatorProvider('https://arkade.computer'),
  60_000, // optional TTL in milliseconds; defaults to 60 seconds
)

const wallet = await Wallet.create({ identity, operatorProvider })
```

Only `getInfo()` is cached; all other provider methods pass through. The cache expires
after the TTL and updates when the inner provider reports operator info changes, including
signer rotation. Wrapping `RestOperatorProvider` preserves its `serverUrl`, so `Wallet.create`
can still derive the default indexer URL. Expired refresh failures propagate;
wallet boot fallback lives in the persisted ArkInfo snapshot. Call `dispose()` if the
inner provider outlives the wrapper, to drop its operator info subscription.

### Onchain Providers

Wallets read onchain state (UTXOs, transactions, fee rates, chain tip) through an `OnchainProvider`. The SDK ships with two implementations and a single transport-agnostic interface so you can swap them without touching wallet code.

| Provider | Transport | When to use |
|---|---|---|
| `EsploraProvider` | REST/HTTP (mempool.space-compatible) | Default for browser wallets, public mempool deployments, simple integrations. Both atomic 1P1C package broadcast and outspends are first-class. |
| `ElectrumOnchainProvider` | WebSocket (Electrum protocol) | Self-hosted nodes (Fulcrum, electrs), low-latency subscriptions, environments where you control the backend. Required if you need to talk to an Electrum server directly. |

If you don't pass a provider explicitly, `OnchainWallet` and `Wallet.create({ ... })` both default to `EsploraProvider` pointing at the URL in `ESPLORA_URL[networkName]`.

> **Note:** the interface requires `getRawTransaction(txid): Promise<Uint8Array>`, the raw wire bytes of a transaction. Emulator v0.0.7+ demands the previous transaction of every input a covenant spend or intent proof carries, and a boarding or commitment parent has no off-chain source. Both shipped providers implement it; a custom `OnchainProvider` has to add it.

#### Default URLs

The SDK ships with reachable defaults for each network — bitcoin, signet, and mutinynet point at Ark Labs–operated deployments; testnet falls back to mempool.space; regtest assumes a local [arkade-regtest](https://github.com/ArkLabsHQ/arkade-regtest) stack (esplora API on `http://localhost:3000/api`).

```typescript
import {
  ESPLORA_URL,           // Record<NetworkName, string>
  ELECTRUM_WS_URL,       // Record<NetworkName, string>
  ELECTRUM_TCP_ENDPOINT, // Record<NetworkName, ElectrumTcpEndpoint | null>
} from '@arkade-os/sdk'

ESPLORA_URL.bitcoin       // "https://mempool.arkade.sh/api"
ESPLORA_URL.signet        // "https://mempool.signet.arkade.sh/api"
ESPLORA_URL.mutinynet     // "https://mempool.mutinynet.arkade.sh/api"

ELECTRUM_WS_URL.bitcoin   // "wss://electrum.arkade.sh"
ELECTRUM_WS_URL.signet    // "wss://electrum.signet.arkade.sh"
ELECTRUM_WS_URL.mutinynet // "wss://electrum.mutinynet.arkade.sh"

ELECTRUM_TCP_ENDPOINT.bitcoin // { host: "tcp.electrum.arkade.sh", port: 443, tls: true }
```

For native Electrum clients, use the host, port, and TLS setting in
`ELECTRUM_TCP_ENDPOINT[network]`. Use `ELECTRUM_WS_URL` with the SDK's WebSocket
client.

#### Using Esplora (default)

```typescript
import { EsploraProvider, ESPLORA_URL, OnchainWallet } from '@arkade-os/sdk'

// Use the default URL for the network
const provider = new EsploraProvider(ESPLORA_URL.bitcoin)

// Or pass nothing — OnchainWallet picks the default for you
const wallet = await OnchainWallet.create(identity, 'bitcoin')

// Or override with your own mempool/esplora instance
const customProvider = new EsploraProvider('https://my-esplora.example/api')
```

#### Using Electrum (WebSocket)

```typescript
import { ElectrumWS } from 'ws-electrumx-client'
import {
  ElectrumOnchainProvider,
  ELECTRUM_WS_URL,
  OnchainWallet,
  networks,
} from '@arkade-os/sdk'

const ws = new ElectrumWS(ELECTRUM_WS_URL.bitcoin)
const provider = new ElectrumOnchainProvider(ws, networks.bitcoin)

const wallet = await OnchainWallet.create(identity, 'bitcoin', provider)

// Remember to close the connection when you're done
await provider.close()
```

Where the network is only known at runtime (`Wallet.create`, or a service worker's `MessageBus`), pass a factory instead: `onchainProvider: (network) => new ElectrumOnchainProvider(new ElectrumWS(ELECTRUM_WS_URL[network]), networks[network])`. A `MessageBus` calls it on every init and never closes what it returns, so a worker should hand back one instance per network rather than a new connection each time.

#### Atomic 1P1C package broadcast (TRUC / BIP 431)

Both providers expose `broadcastTransaction(...txs)` that accepts either a single tx or a 1P1C package (parent first, child last). The package path is **atomic** — the parent doesn't have to independently meet mempool minfee, which is the point of TRUC relay.

The Electrum provider implements this via `blockchain.transaction.broadcast_package` (Fulcrum ≥ 1.10 backed by bitcoind ≥ v28). **There is no fallback to sequential broadcast**: if the server doesn't support `broadcast_package`, the call surfaces a clear error so you can route through a different provider rather than have TRUC packages silently fail at the parent step. Ark Labs Fulcrum deployments at `electrum.arkade.sh` (and the `*.signet` / `*.mutinynet` variants) all support it.

#### Server compatibility notes

`ElectrumOnchainProvider` is built around methods supported by both **Fulcrum** and **electrs** (the two main Electrum server implementations):

- ✅ `blockchain.scripthash.{listunspent, get_history, subscribe}`
- ✅ `blockchain.transaction.{get, get_merkle, broadcast}`
- ✅ `blockchain.block.header`, `blockchain.headers.subscribe`
- ✅ `blockchain.estimatefee`, `blockchain.relayfee`
- ⚠️ `blockchain.transaction.broadcast_package` — **Fulcrum-only**. Required for atomic 1P1C; the provider throws a descriptive error against electrs.
- ❌ The provider does **not** call `blockchain.transaction.get` with `verbose=true` (Fulcrum-only and rejected by electrs); confirmation status is derived from `transaction.get_merkle` + raw block headers instead.

Output amounts are derived from parsed raw transaction bytes (exact bigints), never from floating-point `value` fields — protocol-level money handling shouldn't depend on `Math.round(value * 1e8)`.

### Receiving Bitcoin

```typescript
import { waitForIncomingFunds } from '@arkade-os/sdk'

// Get wallet addresses
const arkadeAddress = await wallet.getAddress()
const boardingAddress = await wallet.getBoardingAddress()
console.log('Arkade Address:', arkadeAddress)
console.log('Boarding (onchain) Address:', boardingAddress)

const incomingFunds = await waitForIncomingFunds(wallet)
if (incomingFunds.type === "vtxo") {
  // Virtual outputs received 
  console.log("VTXOs: ", incomingFunds.newVtxos)
} else if (incomingFunds.type === "utxo") {
  // Boarding inputs received
  console.log("UTXOs: ", incomingFunds.coins)
}
```

#### Cancelling a wait

`waitForIncomingFunds` is **a live subscription, not a one-shot query**. It opens an onchain address watcher plus an indexer stream and holds them until it settles. Cancel it whenever you might not await it to completion — pass a `timeoutMs`, or an `AbortSignal`:

```typescript
const controller = new AbortController()

try {
  const funds = await waitForIncomingFunds(wallet, { signal: controller.signal })
} catch (error) {
  if ((error as Error).name !== "AbortError") throw error
  // cancelled — watchers already released
}

// or bound the wait directly
await waitForIncomingFunds(wallet, { timeoutMs: 30_000 })
```

Do **not** `Promise.race` an uncancelled call against a timer:

```typescript
// WRONG: race abandons the loser without stopping it. Repeat this on a
// polling loop and the subscriptions stack until the process exits.
await Promise.race([sleep(15_000), waitForIncomingFunds(wallet)])

// Right: the signal tears the watcher down when the timer wins.
await waitForIncomingFunds(wallet, { timeoutMs: 15_000 }).catch(() => null)
```

If you want a plain polling loop, use your own timer plus `wallet.getBalance()` — it observes new funds on the next cycle. If you want to keep a watcher across many iterations, call `wallet.notifyIncomingFunds(cb)` **once** and hold its `stop()` function, rather than resubscribing per tick.

Concurrent watchers over the same address set share a single Esplora subscription, so a duplicated or leaked watcher no longer multiplies explorer traffic. That is a safety net, not a licence to skip `stop()`.

### Onboarding

Onboarding allows you to swap onchain funds into virtual outputs:

```typescript
import { Ramps } from '@arkade-os/sdk'

const boardingTxId = await new Ramps(wallet).onboard();
```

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
  funder["Funder"] --> lockup["HTLC output"]
  lockup --> claim["Preimage + tweaked operator"]
  lockup --> refund["Receiver + tweaked operator, or tweaked operator after CLTV"]
  claim --> receiver["Pinned receiver program<br/>at least max(minClaimSat, input − claimFeeCapSat)"]
  refund --> sender["Pinned sender program<br/>at least the full input value"]
```

The covenant payouts carry the input's assets. The `asset` option, a minimum asset quantity for a claim, is refused until the asset-group rule is settled upstream ([compiler#322](https://github.com/arkade-os/compiler/pull/322)).

### Checking Balance

```typescript
const balance = await wallet.getBalance()
```

| Field | What it holds |
| --- | --- |
| `boarding.confirmed` | Confirmed onchain [boarding](#onboarding) funds, ready to settle into virtual outputs. |
| `boarding.unconfirmed` | Boarding funds still waiting for an onchain confirmation. |
| `boarding.total` | `confirmed + unconfirmed`. |
| `boarding.loaded` | Set on cached and service-worker balances: `false` until this instance has fetched boarding inputs, so a zero may only mean "not loaded" ([Faster startup](#faster-startup-without-changing-existing-reads)). |
| `settled` | Finalized offchain funds the wallet owns, spendable or not. |
| `preconfirmed` | Owned offchain funds not yet finalized in a batch. |
| `available` | What `send` and every other automatic coin selection can spend now. |
| `contractLocked` | Held by a contract that generic spending refuses (chiefly swap escrow); only that contract can spend it ([Contract Management](#contract-management)). |
| `pendingSettlement` | Committed to an in-flight batch registration; back in `available` when the registration ends. Always `0` without `storage.intentRepository`. |
| `reserved` | Held by [`reserveVtxos`](#holding-vtxos-for-your-own-use) until released. |
| `recoverable` | Swept or subdust virtual outputs that [`recoverVtxos`](#recovery-reclaim-swept-vtxos) can reclaim; `getRecoverableBalance()` gives what a batch would return today. |
| `deprecatedSignerLocked` | Under an operator signer past its cutoff, which the operator no longer cosigns; recovers once swept and re-settled. |
| `unrolled` | Already [unilaterally exited](#unilateral-exit): onchain behind its CSV timelock, movable only by `Unroll.completeUnroll`. |
| `total` | Everything the wallet owns: `boarding.total + settled + preconfirmed + recoverable + deprecatedSignerLocked + unrolled`. |
| `assets` | Every [asset](#assets-issue-reissue-burn-send) balance the wallet owns. |
| `availableAssets` | The subset of `assets` generic spending can move: the asset counterpart of `available`. |

Older code can read `gated`, `intentLocked`, and `pendingRecovery`. These deprecated aliases
hold the same values as `contractLocked`, `pendingSettlement`, and `deprecatedSignerLocked`,
so new code should use those names.

`available` is what remains of the owned offchain funds once everything held for a
cause is taken out:

```text
settled + preconfirmed === available + contractLocked + pendingSettlement + reserved
```

plus one dust carrier when the wallet holds available assets, since an asset moves
only with the output that carries it.

To show "your money, minus what is tied up", subtract from `settled + preconfirmed`
— **not from `total`**, which also contains `boarding.total`, `recoverable`,
`deprecatedSignerLocked` and `unrolled`. Those are still your funds, so subtracting a bucket
from `total` silently drops them from the figure.

```typescript
// Every virtual output the wallet tracks, spendable or not
const vtxos = await wallet.getVtxos()

// Only those automatic coin selection may pick
const spendable = await wallet.getSpendableVtxos()

// Get boarding inputs
const boardingInputs = await wallet.getBoardingUtxos()
```

### Sending Bitcoin

```typescript
// Send bitcoin instantly offchain
const txid = await wallet.send({
  address: 'ark1q...',  // arkade address
  amount: 50_000,       // in satoshis
})
```

### Activity history

Group the wallet's transaction history into labelled, logical activities. Register an
`ActivityResolver` object; its optional `prepare()` can refresh correlation data, and
its synchronous `resolve(tx)` returns memberships. `getActivityHistory()` buckets
the transactions into `Activity` rows. The `boarding` built-in is pre-registered,
and a transaction can belong to multiple groups (e.g. a batched settlement).

```typescript
// Tag your app's transactions (correlate by txid however you track them)
wallet.activity.use({
  id: 'my-app',
  resolve: (tx) => {
    const action = myActions.get(tx.key.arkTxid)
    return action ? [{ groupId: action.id, label: action.label, kind: 'app' }] : undefined
  },
})

// Built-ins (boarding) + your resolver; txs grouped oldest-first per activity
const activities = await wallet.getActivityHistory()
// amount is signed sats: positive received, negative sent; same-key change rows are excluded
// each Activity: { id, intent?, txs, amount, createdAt, settled }
```

### Assets (Issue, Reissue, Burn, Send)

The wallet's `assetManager` lets you create and manage assets on Arkade. The `send` method supports sending assets.

```typescript
// Issue a new asset (non-reissuable by default)
const { assetId: controlAssetId } = await wallet.assetManager.issue({
  amount: 1n,
  metadata: {
    ticker: 'ctrl-MTK'
  }
})

// Issue a new asset referencing the control asset
const { assetId } = await wallet.assetManager.issue({
  amount: 500n,
  controlAssetId,
  metadata: {
    ticker: 'MTK'
  }
})

// Reissue more supply of the asset (requires ownership of the control asset)
const reissuanceTxId = await wallet.assetManager.reissue({
  assetId,
  amount: 500n,
})

// Burn some of the asset
const burnTxId = await wallet.assetManager.burn({
  assetId,
  amount: 200n,
})

// Send asset to another Arkade address
const sendTxId = await wallet.send({
  address: 'ark1q...',
  assets: [{ assetId, amount: 100n }],
})

// Check remaining balance
const { assets } = await wallet.getBalance()
const assetBalance = assets.find(asset => asset.assetId === assetId)?.amount
```

### Batch Settlement

The `settle` method can be used to move preconfirmed balances into finalized balances and to manually convert onchain funds to virtual outputs.

```typescript
// Fetch offchain preconfirmed outputs and onchain boarding inputs
const [vtxos, boardingInputs] = await Promise.all([
  wallet.getVtxos(),
  wallet.getBoardingUtxos()
])

// For settling transactions
const settlementTxId = await wallet.settle({
  inputs: [...vtxos, ...boardingInputs],
  // Optional: specify an onchain output
  outputs: [{
    address: "bc1p...",
    amount: 100_000n
  }]
})
```

### Virtual Output Management (Renewal & Recovery)

Virtual outputs have an expiration time (batch expiry).

The SDK provides the `VtxoManager` class to handle:

- **Renewal**: Renew virtual outputs before they expire to maintain unilateral control of the funds.
- **Recovery**: Reclaim swept or expired virtual outputs back to the wallet in case renewal window was missed.
- **Boarding Input Sweep**: Sweep expired boarding inputs back to a fresh boarding address to restart the timelock.

#### Settlement Configuration

The recommended way to configure `VtxoManager` is via `settlementConfig` on the wallet.
If you omit `settlementConfig`, settlement is enabled with the default behavior:
Virtual output renewal at 3 days and boarding input sweep enabled.

```typescript
const wallet = await Wallet.create({
  identity,
  // Enable settlement with defaults explicitly:
  settlementConfig: {
    // Seconds before virtual output expiry to trigger renewal
    vtxoThreshold: 60 * 60 * 24 * 3, // 3 days
    // Whether to sweep expired boarding inputs back to a fresh boarding address
    boardingUtxoSweep: true,
    // Polling interval in milliseconds for checking boarding inputs
    pollIntervalMs: 60_000 // 1 minute
  },
})
```

```typescript
// Enable both virtual output renewal and boarding input sweep
const wallet = await Wallet.create({
  identity,
  settlementConfig: {
    vtxoThreshold: 60 * 60 * 24,  // renew when 24 hours remain (in seconds)
    boardingUtxoSweep: true,      // sweep expired boarding inputs
  },
})
```

```typescript
// Explicitly disable all settlement
const wallet = await Wallet.create({
  identity,
  settlementConfig: false,
})
```

Access the `VtxoManager` from the wallet after configuring `settlementConfig`:

```typescript
const manager = await wallet.getVtxoManager()
```


#### Renewal: Prevent Expiration

Renew virtual outputs before they expire to retain unilateral control of funds.
This settles expiring and recoverable virtual outputs back to your wallet, refreshing their expiration time.

```typescript
// Renew all virtual outputs to prevent expiration
const txid = await manager.renewVtxos()
// Check which virtual outputs are expiring soon
const expiringVtxos = await manager.getExpiringVtxos()
// Override thresholdMs (e.g., get virtual outputs expiring in the next 60 seconds)
const urgentlyExpiring = await manager.getExpiringVtxos(60_000)
```

A virtual output whose unilateral exit already happened is never offered for renewal, and the
exported `isVtxoExpiringSoon` answers `false` for it regardless of its batch expiry: "expiring
soon" is a renewal signal, and no batch can take an output that already lives onchain. Its remedy
is `Unroll.completeUnroll`, and its value shows up in [`balance.unrolled`](#checking-balance).

#### Boarding Input Sweep

When a boarding input's CSV timelock expires, it can no longer be onboarded into Arkade cooperatively. The sweep feature detects these expired UTXOs and builds a raw onchain transaction that spends them via the unilateral exit path back to a fresh boarding address, restarting the timelock.

- Multiple expired UTXOs are batched into a single transaction (many inputs, one output)
- A dust check ensures the sweep is skipped if fees would consume the entire value

```typescript
// Check for expired boarding inputs
const expired = await manager.getExpiredBoardingUtxos()
console.log(`${expired.length} expired boarding inputs`)

// Sweep them back to a fresh boarding address (requires boardingUtxoSweep: true)
try {
  const txid = await manager.sweepExpiredBoardingUtxos()
  console.log('Swept expired boarding inputs:', txid)
} catch (e) {
  // "No expired boarding inputs to sweep" or "Sweep not economical"
}
```

#### Recovery: Reclaim Swept VTXOs

Recover virtual outputs that have been swept by the operator or consolidate small amounts (subdust).

```typescript
// Recover swept virtual outputs and preconfirmed subdust
const txid = await manager.recoverVtxos((event) => {
  console.log('Settlement event:', event.type)
})
console.log('Recovered:', txid)
// Check what's recoverable
const balance = await manager.getRecoverableBalance()
```


### Executor

An executor renews the wallet's virtual outputs and boards its deposits while the wallet is
offline. It is opt-in: without one the wallet behaves as before.

```typescript
import { Wallet, RestExecutorProvider } from '@arkade-os/sdk'

const wallet = await Wallet.create({
  identity,
  executorProvider: new RestExecutorProvider('https://executor.arkade.sh'),
})
// ServiceWorkerWallet.setup takes `executorUrl` instead

const executor = await wallet.getExecutorManager()
const params = { renewalWindow: 30 * 60, maxFee: 1_000 } // seconds, sats
await executor?.registerBoarding(params)
await executor?.registerRenewal(params)
```

Call both at every startup: they are idempotent, and the executor expires a watch that never
held a coin. See `registerBoarding` and `registerRenewal` for the details.

#### Receiving

- After `registerRenewal`, `getAddress()` answers the receive key's renewal contract, its
  delegated twin, while that watch is live, and the wallet's own address otherwise. It can
  change without a payment (a watch registers or ends, the operator signer rotates). See
  `getAddress()` for keeping a service that holds it, such as an LNURL handle, bound to it.
- `getBoardingAddress()` answers the delegated boarding address; the executor boards a deposit
  there into the renewal contract.
- Not delegated: look-ahead addresses and `getNewAddresses`. What lands there is renewed by the
  wallet itself.

#### Trust and privacy

- The executor can delay a renewal or a board, not spend: it spends only through functions with
  operator-enforced conditions, which pay the wallet. The wallet keeps its own functions and
  renews a coin itself once half the `renewalWindow` is left.
- It sees the amount and time of every payment to a twin, and can link an HD wallet's twins to
  one wallet.

#### Offline claims of a unified HTLC

An executor can claim a `UnifiedHTLC` while the receiver is offline: an Arkade-rail lockup, such as
the one a Lightning receive is paid into, or a Bitcoin-rail HTLC, such as a withdrawal's.

```typescript
import { assertClaimDelegation, RestExecutorProvider, unifiedClaimDelegation } from '@arkade-os/sdk'

const provider = new RestExecutorProvider('https://executor.arkade.sh')
// throws UnifiedClaimDelegationError when this executor cannot claim the lockup
const claim = unifiedClaimDelegation(lockup, preimage, await provider.getInfo())
const delegation = await provider.registerDelegation(claim.templateId, claim.variables)
assertClaimDelegation(delegation, claim.script, claim.templateId)
```

- The claim template, `UNIFIED_CLAIM_TEMPLATE_ID`, is the executor's default `htlc`, registered
  at startup since executor 0.0.7: `listTemplates()` shows the id as `active`. An older executor
  does not list it. A Bitcoin-rail lockup uses `UNIFIED_ONCHAIN_CLAIM_TEMPLATE_ID`, its default
  `htlc_onchain`, which claims after one confirmation for at most `claimFeeCapSat`.
- The executor can open the preimage as soon as the delegation is registered. One colluding with
  the solver could settle the invoice without the lockup being funded, the same trust covclaimd
  had. It also learns the amount, the payout program and the timing.

#### Spending from a template (experimental)

`buildTemplateSpend` turns a `template/v1` document, its artifacts, keys, variables and sources into an unsigned virtual or onchain spend, and `submitTemplateSpend` sends it once signed: to the operator, or through the emulator when an input runs a covenant. Only a template with binding expressions needs the optional peer `@arkade-os/vm`; the rest builds without WebAssembly. The `@arkade-os/sdk/template` API is unstable and may change in any release.

```typescript
import { buildTemplateSpend, submitTemplateSpend, templateSources } from '@arkade-os/sdk/template'
import { hex } from "@scure/base"

const spend = await buildTemplateSpend({
  document, artifacts, variables,
  keys: { server: hex.decode(info.signerPubkey) },
  sources: await templateSources(indexer, [{ txid, vout }]),
  checkpointTapscript: hex.decode(info.checkpointTapscript),
})
// sign spend.arkTx and spend.checkpoints with the parties' identities, then:
const txid = await submitTemplateSpend(spend, { operator })
```

See the TSDoc of the exports for the rest.

### Delegation

> **Deprecated**: the delegator is retired; use the [executor](#executor).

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

### BIP-322 Message Signing

Sign and verify messages using [BIP-322](https://github.com/bitcoin/bips/blob/master/bip-0322.mediawiki). Supports P2TR (Taproot) signing, and verification for P2TR, P2WPKH, and legacy P2PKH addresses.

```typescript
import { BIP322, MnemonicIdentity } from '@arkade-os/sdk'

const identity = MnemonicIdentity.fromMnemonic('abandon abandon...')

// Sign a message (P2TR key-spend)
const signature = await BIP322.sign('Hello Bitcoin!', identity)

// Verify against a P2TR address
const valid = BIP322.verify('Hello Bitcoin!', signature, 'bc1p...')

// Also works with P2WPKH and legacy P2PKH addresses
BIP322.verify('Hello Bitcoin!', sig, 'bc1q...')  // P2WPKH
BIP322.verify('Hello Bitcoin!', sig, '1A1zP1...')  // legacy P2PKH
```

### Transaction History

```typescript
// Get transaction history
const history = await wallet.getTransactionHistory()
/*
{
    key: {
        boardingTxid: string;
        commitmentTxid: string;
        arkTxid: string;
    };
    type: "SENT" | "RECEIVED";
    amount: number;       // BTC amount in satoshis
    settled: boolean;
    createdAt: number;
    assets?: Array<{
        assetId: string,
        amount: bigint    // asset amount in base units
    }>
}
*/
```

### Offboarding

Collaborative exit or "offboarding" allows you to withdraw your virtual funds to an onchain address:

```typescript
import { Wallet, MnemonicIdentity, Ramps } from '@arkade-os/sdk'

const wallet = await Wallet.create({
  identity: MnemonicIdentity.fromMnemonic('abandon abandon...'),
})

// Get fee information from the operator
const { fees: feeInfo } = await wallet.getOperatorInfo();

const exitTxid = await new Ramps(wallet).offboard(
  'bc1p...',
  feeInfo
);
```

`getOperatorInfo()` is part of the `IReadonlyWallet` interface, so the same call works on the
service-worker and Expo wallets too. It answers with the operator's live `OperatorInfo`, falling back
to the snapshot persisted at wallet construction when the operator is unreachable.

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
  `settle({ inputs })`) throws `VtxoReservedError` before anything is submitted. Exits that pick
  their own VTXOs retry the pick.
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
[`reserved`](#checking-balance). Holding a VTXO that is held or being spent throws `VtxoReservedError`. If the SDK had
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

### Talking to the operator through the wallet

`getOperatorInfo()` is one of three seams that let a plugin work from a wallet alone, never an
operator URL of its own:

| Seam | Interface | For |
| --- | --- | --- |
| `getOperatorInfo()` | `IReadonlyWallet` | Network, signer key, delays, dust, fees, limits |
| `getOutputIndexer()` | `IReadonlyWallet` | Chain reads for scripts the wallet does not own |
| `getSubmitProvider()` | `IWallet` | `submitTx` / `finalizeTx` |

```typescript
const reader = await wallet.getOutputIndexer();
const { vtxos } = await reader.getVtxos({ scripts: [covenantScriptHex], spendableOnly: true });
const { txs } = await reader.getVirtualTxs([spendTxid]);
```

`getVtxos()` here queries the operator for an arbitrary script — distinct from
`wallet.getVtxos()`, which answers the wallet's own outputs from local repositories. Everything
it returns is normalized, so each VTXO carries its canonical facts.

Broadcasting sits on `IWallet` rather than `IReadonlyWallet` on purpose: a readonly wallet must
not submit, and a service-worker wallet in readonly mode refuses the message outright.

All three are proxied to the worker on a service-worker wallet, so a plugin shares the wallet's
connection instead of opening a second one outside its rate gate and caches.

### Unilateral Exit

Unilateral exit lets you move your funds from virtual outputs to onchain outputs without cooperation from the operator. This process involves two main steps:

1. **Unrolling**: Broadcasting the transaction chain from offchain back to onchain
2. **Completing the exit**: Spending the unrolled virtual outputs after the timelock expires

#### Step 1: Unrolling Virtual Outputs

```typescript
import { MnemonicIdentity, OnchainWallet, Unroll } from '@arkade-os/sdk'

// Create an identity for the onchain wallet
const onchainIdentity = MnemonicIdentity.fromMnemonic('abandon abandon...')

// Create an onchain wallet to pay for P2A outputs in virtual output branches
// OnchainWallet implements the AnchorBumper interface
const onchainWallet = await OnchainWallet.create(onchainIdentity, 'regtest');

// Unroll a specific virtual output
const vtxo = { txid: 'your_vtxo_txid', vout: 0 };
const session = await Unroll.sessionFor(wallet, vtxo, onchainWallet);

// Iterate through the unrolling steps
for await (const step of session) {
  switch (step.type) {
    case Unroll.StepType.WAIT:
      console.log(`Waiting for transaction ${step.txid} to be confirmed`);
      break;
    case Unroll.StepType.UNROLL:
      console.log(`Transaction ${step.tx.id} unrolled`);
      break;
    case Unroll.StepType.DONE:
      console.log(`Unrolling complete for virtual output ${step.vtxoTxid}`);
      break;
  }
}
```

`Unroll.sessionFor` is `Session.create` with the wallet's explorer, indexer and
virtual-tx cache filled in, plus the exit observer wired: at `StepType.DONE` it re-reads
the outpoint from the indexer, so the value moves into the `unrolled` balance bucket
without waiting for a sync that would never bring it. Nothing else would tell the wallet
— delta sync filters on creation time, so it never sees a status change on an older
virtual output.

That re-read is a prompt rather than a guarantee: `StepType.DONE` means your Esplora
endpoint saw the exit confirm, and the Arkade indexer may not have marked the output
`isUnrolled` yet. The session fires once, so a re-read that lands early simply leaves the
wallet where it would have been anyway, and the next thing to refresh that outpoint picks
the exit up. `UnilateralExit` fires twice per virtual output — branch-confirmed and
sweep-confirmed — and by the sweep the exit has been onchain for at least the CSV delay.

If you hold no `Wallet` — driving an exit from providers alone — build the session with
the lower-level `Unroll.Session.create(vtxo, bumper, explorer, indexer,
virtualTxRepository?, onExitObserved?)`, whose last two parameters are optional.

The unrolling process works by:

- Traversing the transaction chain from the root (most recent) to the leaf (oldest)
- Broadcasting each transaction that isn't already onchain
- Waiting for confirmations between steps
- Using P2A (Pay-to-Anchor) transactions to pay for fees

Optionally, you can use `session.next()` to control the broadcasting process manually.

```typescript
const step = await session.next();
switch (step.type) {
  case Unroll.StepType.WAIT:
    await step.do(); // wait for the transaction to be confirmed
    break;
  case Unroll.StepType.UNROLL:
    const [parent, child] = step.pkg;
    console.log(`Parent: ${parent}`)
    console.log(`Child: ${child}`)
    await step.do(); // broadcast the 1P1C package
    break;
  case Unroll.StepType.DONE:
    console.log(`Unrolling complete for VTXO ${step.vtxoTxid}`);
    break;
  }
```

#### Step 2: Completing the Exit

Once virtual outputs are fully unrolled and the unilateral exit timelock has expired, you can complete the exit:

```typescript
// Complete the exit for specific virtual outputs
await Unroll.completeUnroll(
  wallet,
  [vtxo.txid], // Array of virtual output transaction IDs to complete
  onchainWallet.address // Address to receive the exit amount
);
```

**Important Notes:**

- Each virtual output may require multiple unroll steps depending on the transaction chain length
- Each unroll step must be confirmed before proceeding to the next
- The `completeUnroll` method can only be called after all virtual outputs are fully unrolled and the timelock has expired
- You need sufficient onchain funds in the `OnchainWallet` to pay for P2A transaction fees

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
permitting. The same prompt-not-guarantee caveat as `Unroll.sessionFor` above applies, with the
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
and use `getStoredVtxos()` or `getStoredBalance()` (same [fields](#checking-balance) as `getBalance()`) for the initial display. These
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

### Repositories (Storage)

Use repository implementations via `StorageConfig`. If you omit `storage`, the
SDK uses IndexedDB repositories with the default database name.

#### Paged repository reads

Collection repositories expose `getVtxosPage`, `getVtxosForScriptPage`, `getUtxosPage`,
`getTransactionHistoryPage`, `getContractsPage`, and `getBatchRegistrationsPage`.
Each accepts `{ limit, after? }` and returns
`{ items, nextCursor? }`; pass `nextCursor` as `after` until it is absent.
Limits must be 1–500. History pages are ordered by `(createdAt, transaction key)`;
`since` is inclusive Unix milliseconds. Contract and intent pages are ordered
by their script and intent transaction ID. Filters must stay the same across
pages. Repository collection reads use pages directly; `collectVtxos`,
`collectScriptVtxos`, `collectUtxos`, `collectTransactionHistory`, `collectContracts`, and
`collectBatchRegistrations` traverse all pages when a complete snapshot is required.
Wallet spending paths consume every VTXO or UTXO page before coin selection.
In `@arkade-os/swap`, RFQ page `since` values use Unix seconds instead.

```ts
let after;
do {
  const page = await walletRepo.getTransactionHistoryPage(
    { address, since: Date.now() - 86_400_000 },
    { limit: 100, after },
  );
  for (const transaction of page.items) handle(transaction);
  after = page.nextCursor;
} while (after);
```

#### Repository Versioning

`WalletRepository`, `ContractRepository`, `BatchRegistrationRepository`,
`VirtualTxRepository`, and `AssetSwapRepository` (in `@arkade-os/swap`) each
declare a `readonly version` field with a literal type. All built-in
implementations set this to the current version. If you maintain a custom
repository implementation, TypeScript will produce a compile error when the
version is bumped, signaling that a semantic update is required:

```typescript
import { WalletRepository } from '@arkade-os/sdk'

class MyWalletRepository implements WalletRepository {
  readonly version = 2 // must match the interface's literal type
  // ...
}
```

#### SQLite Repository (Node.js / React Native)

For Node.js or React Native environments, use the SQLite repository with any
SQLite driver. The SDK accepts a `SQLExecutor` interface — you provide the
driver, the SDK handles the schema.
Paged wallet reads require SQLite 3.15.0 or newer because they use
[row-value comparisons](https://sqlite.org/rowvalue.html#backwards_compatibility).

See [examples/node/multiple-wallets.ts](examples/node/multiple-wallets.ts) for
a full working example using `node:sqlite`.

```typescript
import { MnemonicIdentity, Wallet } from '@arkade-os/sdk'
import { SQLiteWalletRepository, SQLiteContractRepository, SQLExecutor } from '@arkade-os/sdk/repositories/sqlite'
import { DatabaseSync } from 'node:sqlite'

const db = new DatabaseSync('my-wallet.sqlite')
db.exec('PRAGMA journal_mode = WAL')

const executor: SQLExecutor = {
  run: async (sql, params) => { db.prepare(sql).run(...(params ?? [])) },
  get: async (sql, params) => db.prepare(sql).get(...(params ?? [])) as any,
  all: async (sql, params) => db.prepare(sql).all(...(params ?? [])) as any,
}

const wallet = await Wallet.create({
  identity: MnemonicIdentity.fromMnemonic('abandon abandon...'),
  storage: {
    walletRepository: new SQLiteWalletRepository(executor),
    contractRepository: new SQLiteContractRepository(executor),
  },
})
```

#### Realm Repository (React Native)

For React Native apps using Realm, pass your Realm instance directly:

```typescript
import {
  RealmWalletRepository,
  RealmContractRepository,
  ArkRealmSchemas,
  ARK_REALM_SCHEMA_VERSION,
  runArkRealmMigrations,
} from '@arkade-os/sdk/repositories/realm'

const realm = await Realm.open({
  schema: [...ArkRealmSchemas, ...yourSchemas],
  schemaVersion: Math.max(ARK_REALM_SCHEMA_VERSION, yourSchemaVersion),
  onMigration: (oldRealm, newRealm) => {
    runArkRealmMigrations(oldRealm, newRealm)
    // your own migrations
  },
})
const wallet = await Wallet.create({
  identity,
  storage: {
    walletRepository: new RealmWalletRepository(realm),
    contractRepository: new RealmContractRepository(realm),
  },
})
```

#### IndexedDB Repository (Browser)

In the browser, the SDK defaults to IndexedDB repositories when no `storage`
is provided:

```typescript
import { MnemonicIdentity, Wallet } from '@arkade-os/sdk'

const wallet = await Wallet.create({
  identity: MnemonicIdentity.fromMnemonic('abandon abandon...'),
  // Uses IndexedDB by default in the browser
})
```

If you want a custom database name or a different repository implementation,
pass `storage` explicitly.

For ephemeral storage (no persistence), pass the in-memory repositories:

```typescript
import {
  MnemonicIdentity,
  Wallet,
  InMemoryWalletRepository,
  InMemoryContractRepository
} from '@arkade-os/sdk'

const wallet = await Wallet.create({
  identity: MnemonicIdentity.fromMnemonic('abandon abandon...'),
  storage: {
    walletRepository: new InMemoryWalletRepository(),
    contractRepository: new InMemoryContractRepository()
  }
})
```

### Using with Node.js

Node.js does not provide a global `EventSource` implementation (24.x has one behind `--experimental-eventsource`). The SDK relies on `EventSource` for Server-Sent Events during settlement (onboarding/offboarding) and contract watching, so tell it which one to use:

```bash
npm install eventsource
```

```typescript
import { EventSource } from "eventsource";
import { configureEventSource, Wallet } from "@arkade-os/sdk";

configureEventSource((url) => new EventSource(url));
```

Order does not matter: the factory is resolved when a stream opens, not when the SDK is imported, so no dynamic-import dance is needed. A single provider can override it — `new RestIndexerProvider(url, { eventSource })` — for a process that needs different transports per connection.

Assigning `globalThis.EventSource` still works and is still the last resort in the resolution order (per-provider option → `configureEventSource` → global).

If you also need IndexedDB persistence (e.g. for `WalletRepository`), set up the shim before any SDK import:

```typescript
// Must define `self` BEFORE calling setGlobalVars
if (typeof self === "undefined") {
    (globalThis as any).self = globalThis;
}
import setGlobalVars from "indexeddbshim/src/node-UnicodeIdentifiers";
(globalThis as any).window = globalThis;
setGlobalVars(null, { checkOrigin: false });
```

> **Note:** `eventsource` and `indexeddbshim` are optional peer dependencies.
> With no `EventSource` available, settlement fails with a typed
> `EventSourceUnavailableError` naming the remedy, and contract watching warns
> once and falls back to its failsafe polling — it does not retry a missing
> global, and it does not go quiet either.

See [`examples/node/multiple-wallets.ts`](examples/node/multiple-wallets.ts) for a complete working example.

### Using with Expo/React Native

For React Native and Expo applications where standard EventSource and fetch streaming may not work properly, use the Expo-compatible providers:

```typescript
import { Wallet, MnemonicIdentity } from '@arkade-os/sdk'
import { ExpoOperatorProvider, ExpoIndexerProvider } from '@arkade-os/sdk/adapters/expo'

const identity = MnemonicIdentity.fromMnemonic('abandon abandon...')

const wallet = await Wallet.create({
  identity: identity,
  operatorProvider: new ExpoOperatorProvider('https://arkade.computer'), // For settlement events and transactions streaming
  indexerProvider: new ExpoIndexerProvider('https://arkade.computer'), // For address subscriptions and virtual output state updates
})

// use expo/fetch for streaming support (SSE)
// All other wallet functionality remains the same
const balance = await wallet.getBalance()
const address = await wallet.getAddress()
```

Both ExpoOperatorProvider and ExpoIndexerProvider are available as adapters following the SDK's modular architecture pattern. This keeps the main SDK bundle clean while providing opt-in functionality for specific environments:

- **ExpoOperatorProvider**: Handles settlement events and transaction streaming using expo/fetch for Server-Sent Events
- **ExpoIndexerProvider**: Handles address subscriptions and virtual output state updates using expo/fetch for JSON streaming

For persistence in Expo/React Native, use the SQLite repository with `expo-sqlite`:

```typescript
import { SQLiteWalletRepository, SQLiteContractRepository } from '@arkade-os/sdk/repositories/sqlite'
import * as SQLite from 'expo-sqlite'

const db = SQLite.openDatabaseSync('my-wallet.db')
const executor = {
  run: (sql, params) => db.runAsync(sql, params ?? []),
  get: (sql, params) => db.getFirstAsync(sql, params ?? []),
  all: (sql, params) => db.getAllAsync(sql, params ?? []),
}

const wallet = await Wallet.create({
  identity,
  operatorProvider: new ExpoOperatorProvider('https://arkade.computer'),
  indexerProvider: new ExpoIndexerProvider('https://arkade.computer'),
  storage: {
    walletRepository: new SQLiteWalletRepository(executor),
    contractRepository: new SQLiteContractRepository(executor),
  },
})
```

#### Crypto Polyfill Requirement

Install `expo-crypto` and polyfill `crypto.getRandomValues()` at the top of your app entry point:

```bash
npx expo install expo-crypto
```

```typescript
// App.tsx or index.js - MUST be first import
import * as Crypto from 'expo-crypto';
if (!global.crypto) global.crypto = {} as any;
global.crypto.getRandomValues = Crypto.getRandomValues;

// Now import the SDK
import { Wallet, MnemonicIdentity } from '@arkade-os/sdk';
import { ExpoOperatorProvider, ExpoIndexerProvider } from '@arkade-os/sdk/adapters/expo';
```

This is required for MuSig2 settlements and cryptographic operations.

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
  service: { network: 'bitcoin' }, // operator, indexer and esplora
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

`service` takes `{ network }` for the reference deployment or `{ operatorUrl, emulatorUrl? }` for a custom one (see `OperatorConfig` for when `emulatorUrl` is needed); passing the `arkade`/`emulator`/`indexer` providers yourself still works. Without a wallet, pass `storage: { contractRepository }` instead of `contractManager`: the client then owns a session-scoped manager, which `client.dispose()` stops.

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

## Development

This package is developed inside the [arkade-os/ts-sdk](../..) monorepo. See the [root README](../../README.md) for repo-wide setup (`pnpm install`, submodule init, lint) and the integration test workflow against the shared regtest stack.

Common package-local commands (run from the repo root):

```bash
pnpm -C packages/sdk run typecheck    # Type-check the SDK
pnpm -C packages/sdk test:unit        # Unit tests, excluding e2e
pnpm -C packages/sdk test:watch       # Vitest watch mode
pnpm -C packages/sdk test:coverage    # Coverage report
pnpm -C packages/sdk docs:build       # Build TypeDoc API docs
pnpm -C packages/sdk docs:open        # Open API docs in the browser
```

For integration tests, use the root commands (`pnpm run test:integration:sdk` and the `regtest:*:sdk` family) — see [CONTRIBUTING.md](../../CONTRIBUTING.md).

### Releasing

Package-local releases are disabled. Releases run from the monorepo root and are package-scoped: `pnpm run release -- sdk patch` bumps `@arkade-os/sdk`, creates a `@arkade-os/sdk/<version>` tag, and also bumps `@arkade-os/swap` (which depends on SDK via `workspace:*`). See the [root README](../../README.md#releasing) for full flags and `pnpm run release -- --help`.

## License

MIT
