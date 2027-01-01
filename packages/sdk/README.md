# Arkade TypeScript SDK

The Arkade SDK is a TypeScript library for building Bitcoin wallets using Arkade.

Guides, concepts, and API examples live at [docs.arkadeos.com](https://docs.arkadeos.com). AI coding agents can install the [Arkade skills](https://github.com/arkade-os/skills) with `npx skills add arkade-os/skills`, or search the docs through the [docs MCP server](https://docs.arkadeos.com/learn/ai-agents#docs-mcp-server) at `https://docs.arkadeos.com/mcp`.

[![TypeDoc](https://img.shields.io/badge/TypeScript-Documentation-blue?style=flat-square)](https://arkade-os.github.io/ts-sdk/)
[![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/arkade-os/ts-sdk)

## Installation

```bash
npm install @arkade-os/sdk @scure/bip39
```

`@scure/bip39` generates the wallet's mnemonic.

## Usage

### Creating a Wallet

The wallet's keys come from a 12-word mnemonic. Generate it once, in your project folder:

```bash
node --input-type=module -e "import { generateMnemonic } from '@scure/bip39'; import { wordlist } from '@scure/bip39/wordlists/english.js'; console.log(generateMnemonic(wordlist))"
```

Store the mnemonic securely: anyone who has it can spend the funds. The example below reads it from the `ARKADE_MNEMONIC` environment variable. It runs as a Node.js script: save it as `wallet.mjs` and run `node wallet.mjs`.

```typescript
import {
  InMemoryContractRepository,
  InMemoryWalletRepository,
  MnemonicIdentity,
  Wallet,
} from '@arkade-os/sdk'

// Load the mnemonic you stored. Don't generate a new one on each run.
const mnemonic = process.env.ARKADE_MNEMONIC
if (!mnemonic) throw new Error('Set ARKADE_MNEMONIC to the mnemonic you stored')
const identity = MnemonicIdentity.fromMnemonic(mnemonic)

const wallet = await Wallet.create({
  identity, // defaults to mainnet
  // Node.js has no IndexedDB, the default storage. In-memory storage works
  // everywhere and forgets the wallet's data when the process exits.
  storage: {
    walletRepository: new InMemoryWalletRepository(),
    contractRepository: new InMemoryContractRepository(),
  },
})

console.log('Address:', await wallet.getAddress())
console.log('Balance:', await wallet.getBalance())

// Stop the wallet's background tasks, so the script can exit
await wallet.dispose()
```

To test without real funds, connect to Mutinynet: pass `{ isMainnet: false }` to
`MnemonicIdentity.fromMnemonic` and `service: { operatorUrl: 'https://mutinynet.arkade.sh' }`
to `Wallet.create`. For storage that persists, use [SQLite](#sqlite-repository-nodejs--react-native)
in Node.js, or leave out `storage` in a browser to use IndexedDB.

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
| `EsploraProvider` | REST/HTTP (mempool.space-compatible) | Public mempool deployments, simple integrations, short-lived Node scripts. Both atomic 1P1C package broadcast and outspends are first-class. |
| `ElectrumOnchainProvider` | WebSocket (Electrum protocol) | Default. Self-hosted nodes (Fulcrum, electrs), low-latency subscriptions, environments where you control the backend. Required if you need to talk to an Electrum server directly. |

If you don't pass a provider explicitly, `OnchainWallet` and `Wallet.create({ ... })` both default to `defaultOnchainProvider(networkName)`: an `ElectrumOnchainProvider` at `ELECTRUM_WS_URL[networkName]`, or on testnet, whose listed Electrum server takes no WebSocket connections, an `EsploraProvider` at `ESPLORA_URL.testnet`. [`defaultOnchainProvider`'s TSDoc](./src/providers/electrum.ts) covers the connection's lifetime and read timeout. A Node script that relies on the Electrum default does not exit on its own; call `process.exit()` when done, or pass an `EsploraProvider`.

> **Note:** the interface requires `getRawTransaction(txid): Promise<Uint8Array>`, the raw wire bytes of a transaction. Emulator v0.0.7+ demands the previous transaction of every input a covenant spend or intent proof carries, and a boarding or commitment parent has no off-chain source. Both shipped providers implement it; a custom `OnchainProvider` has to add it.

#### Default URLs

The SDK ships with reachable defaults for each network — bitcoin, signet, and mutinynet point at Ark Labs–operated deployments; testnet falls back to mempool.space; regtest assumes a local [arkade-regtest](https://github.com/ArkLabsHQ/arkade-regtest) stack (Electrum WebSocket on `ws://localhost:50003`, esplora API on `http://localhost:3000/api`).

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

#### Using Esplora

```typescript
import { EsploraProvider, ESPLORA_URL, OnchainWallet } from '@arkade-os/sdk'

// Use the default URL for the network
const provider = new EsploraProvider(ESPLORA_URL.bitcoin)

// Pass it explicitly: passing nothing uses Electrum
const wallet = await OnchainWallet.create(identity, 'bitcoin', provider)

// Or override with your own mempool/esplora instance
const customProvider = new EsploraProvider('https://my-esplora.example/api')
```

#### Using Electrum (WebSocket, default)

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

Boarding outputs, and unrolled outputs the operator supports, can be spent at once with the operator's cosignature, without waiting for the exit timelock or joining a batch. [Onchain cosigning](https://github.com/arkade-os/ts-sdk/blob/master/packages/sdk/ADVANCED.md#onchain-cosigning) covers the calls, contracts and unified HTLCs.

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
| `reserved` | Held by [`reserveVtxos`](https://github.com/arkade-os/ts-sdk/blob/master/packages/sdk/ADVANCED.md#holding-vtxos-for-your-own-use) until released. |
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
  A Bitcoin lockup with `payoutPkScript` requires
  [`UNIFIED_ONCHAIN_CLAIM_V2_TEMPLATE_ID`](https://github.com/arkade-os/ts-sdk/blob/4d48015c0f290d4c01cfd62dfe91370607814b94/packages/sdk/src/script/executor/executorTemplate.ts#L113-L115).
- The executor can open the preimage as soon as the delegation is registered. One colluding with
  the solver could settle the invoice without the lockup being funded, the same trust covclaimd
  had. It also learns the amount, the payout program and the timing.

### Delegation

> **Deprecated**: use the [executor](#executor) instead. [Delegation](https://github.com/arkade-os/ts-sdk/blob/master/packages/sdk/ADVANCED.md#delegation) documents the legacy delegate API.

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

By default the wallet runs one spend at a time. [Concurrent Spending & Coin Reservations](https://github.com/arkade-os/ts-sdk/blob/master/packages/sdk/ADVANCED.md#concurrent-spending--coin-reservations) shows how to let spends overlap on disjoint outputs, and how to hold outputs for your own use with `reserveVtxos`.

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

`UnilateralExit` pre-signs every transaction an exit needs, so the wallet doesn't have to stay online until the exit completes. See [exit packages](https://github.com/arkade-os/ts-sdk/blob/master/packages/sdk/ADVANCED.md#unilateral-exit-packages-pre-signed).

### Exit data available offline

A `virtualTxRepository` with `exitDataCapture: { mode: 'full' }` stores each received output's pre-signed exit transactions, so an exit still works if the indexer later goes down. The default `lite` mode stores only the chain structure, and its exits still fetch PSBTs from the indexer. See [Exit data available offline](https://github.com/arkade-os/ts-sdk/blob/master/packages/sdk/ADVANCED.md#exit-data-available-offline).

### Running the wallet in a service worker

`ServiceWorkerWallet` runs the wallet inside a service worker and reaches it through a message bus. See the [Service Worker guide](https://docs.arkadeos.com/wallets/advanced/service-worker) and [Running the wallet in a service worker](https://github.com/arkade-os/ts-sdk/blob/master/packages/sdk/ADVANCED.md#running-the-wallet-in-a-service-worker).

### Faster startup without changing existing reads

With `lazyInitialization: true`, `getStoredVtxos()` and `getStoredBalance()` return cached data for a first display while the wallet syncs in the background. See [Faster startup](https://github.com/arkade-os/ts-sdk/blob/master/packages/sdk/ADVANCED.md#faster-startup-without-changing-existing-reads).

### Worker Architecture

The SDK's background work runs in a service worker in browsers, and in tasks that Expo runs on a timer and on background wakes. See [Worker Architecture](https://github.com/arkade-os/ts-sdk/blob/master/packages/sdk/ADVANCED.md#worker-architecture).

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

Node.js has no IndexedDB, the default storage, so pass a `storage` option to `Wallet.create`.
In-memory repositories suit short-lived scripts. For data that persists, use the
[SQLite repository](#sqlite-repository-nodejs--react-native) with the built-in `node:sqlite`.

The SDK opens server-sent event streams with `fetch`, so Node.js needs no `EventSource`
package. To use another implementation, set it for every provider with
`configureEventSource((url) => new EventSource(url))`, or for one provider with
`new RestIndexerProvider(url, { eventSource })`. The SDK tries the provider's option first,
then `configureEventSource`, then `fetch`, then a global `EventSource`. Where none of them can
open a stream, settlement fails with a typed `EventSourceUnavailableError`. Contract watching
warns once and stops listening: the wallet's own contracts update only when the wallet syncs,
on a read or a `refreshVtxos()` call, and watch-only scripts are still polled.

Call `await wallet.dispose()` when the script is done. It stops the wallet's background tasks,
so the process can exit.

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

`Wallet` and `ServiceWorkerWallet` watch the wallet's address, and every contract you register, through a `ContractManager`, which `notifyIncomingFunds()` and `waitForIncomingFunds()` use. It reconnects on its own. Its failsafe poll replays what the wallet's syncs stored, and asks the indexer only about watch-only scripts. [Contract Management](https://github.com/arkade-os/ts-sdk/blob/master/packages/sdk/ADVANCED.md#contract-management) also covers compiler artifacts, compiling source, the HD look-ahead window and restoring plugin state.

### Repository Pattern

Most apps never touch repositories directly. [Repository Pattern](https://github.com/arkade-os/ts-sdk/blob/master/packages/sdk/ADVANCED.md#repository-pattern) documents them for custom storage backends, offline-first apps and inspecting stored data.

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
