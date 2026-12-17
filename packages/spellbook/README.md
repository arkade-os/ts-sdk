# @arkade-os/spellbook

Reusable Arkade Language spells to import into your own contracts. Each spell is one exported object; its `files` hold every spell's source, keyed by package path (`@arkade-os/spellbook/lib/dia.ark`), and drop into a compile input with whatever the spell imports. See the TSDoc on the package entry for examples.

## Use a spell

Write `import { DIA } from "@arkade-os/spellbook/lib/dia.ark";` in your contract and compile with `...DIA.files` in `files`. With the command line compiler, resolve the same import line from disk: `arkadec --include-path node_modules my.ark`.

## Choosing and verifying a drand round

Commit the chain, future round and application inputs in the funding transaction. The contract checks `requireFuture(round)` at admission, then `verify(round, proof)` against the same round at settlement. Each spell pins its own group key. A failed relay or an invalid signature leaves that round unresolved. Never switch chains or redraw on failure.

| Chain | Spell | Proof | Compiler | Example |
|---|---|---|---|---|
| Quicknet | `Quicknet` | 48 bytes, BLS12-381 | Arkade 0.2 or 0.3 | [Fixed recipient](test/fixtures/quicknet.ark) |
| EVMnet | `Evmnet` | 64 bytes, BN254 | Arkade 0.3 | [Timed release](test/fixtures/evmnet.ark) |

Use EVMnet for compatibility testing with test funds only. See the [BN254 security warning](https://blog.ethereum.org/en/2026/12/06/bn254-security-warning). The EVMnet spell follows the [Arkade Heroes beacon](https://github.com/Kukks/Arkade-Heroes/tree/2085b0491125616b007b511ddabd83534e138f88/packages/beacon).

```ts
import { drandFundingWindow, drandAdmissionWindow } from "@arkade-os/spellbook/drand-clock";

const chain = "quicknet";
const { round, minExpiryMs } = drandFundingWindow(chain, Date.now(), {
    leadMs: 3000,
    minLifetimeSeconds: 7200,
});
const admission = drandAdmissionWindow(chain, round, Date.now(), {
    minLeadMs: 1000,
    maxLeadMs: 9000,
});
```

Check the input expiry against `minExpiryMs` and recheck `admission.open` before signing. Times ending in `Ms` use Unix milliseconds. The opening time is inclusive and the cutoff is exclusive. Both chains accept rounds 1 through 2,147,483,647. Import `drand-clock`, `quicknet-clock` or `evmnet-clock` for scheduling without pairing code.

After the scheduled draw, read the chain and round from the accepted transaction. The verifier checks the signature and derives the randomness locally from its SHA-256 digest. It does not authenticate the transaction or verify a payout.

```ts
import { createDrandVerifier } from "@arkade-os/spellbook/drand";

const verifier = createDrandVerifier(chain);
const proof = await verifier.readRound(round, { retryNotFound: true, timeoutMs: 8500 });
console.log(proof.randomness);
```

Each relay must return a streaming response of at most 4,096 bytes after decompression. Larger replies are discarded before JSON parsing. Another relay can still supply the same round.

Use a single verifier across retries to reuse verified signatures. It caches 32 rounds by default. For recovery after restart, pass a `proofStore` to `readRound` and give each chain its own storage keys. Each asynchronous store operation has a 250 ms budget. A write may still finish later. `parseDrandProofRecord` checks the transport format. Use `verifyStoredDrandProof(chain, round, record)` to check a saved signature.

For an application-specific draw, `verifier.deriveDraw` hashes the fixed domain, verified signature, exact committed ticket bytes and one unsigned byte for the slot. Keep boundaries unambiguous. Match the contract's outcome mapping exactly.

### Publication and cancellation

The `quicknet` and `evmnet` subpaths also expose `waitForQuicknetRound` and `waitForEvmnetRound` respectively. They wait up to `maxWaitMs` (30 seconds by default) for the scheduled time before checking an optional saved `proofRecord` and reaching out to relays.

Relay requests share a separate `timeoutMs` budget (2,500 ms by default). With publication retries enabled, HTTP 404 waits 200, 400 and 800 ms. HTTP 425 waits 800, 1,600 and 3,200 ms. Set a longer budget if all three retries must fit. Pass a caller `signal` to cancel. A custom `fetch` must honor the signal to release its own resources.

### Check proof settlement on regtest

Use a disposable regtest stack. From the repository root, build the SDK and Spellbook, then prepare the EVMnet fixture with the same compiler as CI.

```sh
pnpm -C packages/sdk build
pnpm -C packages/spellbook build
cargo install --locked --git https://github.com/arkade-os/compiler.git --rev e8a463b13e907c86359873f19dd9a1ebb0b1df5e --debug arkade-compiler
node packages/spellbook/scripts/check-arkadec.mjs --write-fixture
pnpm test:integration:spellbook
```

The last command resets the Spellbook stack. The funded test replays a recorded relay response through the client and spends to the committed recipient. The stock signer supports EVMnet. To also exercise Quicknet, use a signer with BLS12-381 support and run `SPELLBOOK_TEST_QUICKNET=1 pnpm regtest:test:spellbook` on that configured stack. A successful compile alone cannot establish signer support.

## DIA

`DIA.verify(signer, symbol, price, timestamp, nonce, expiry, sig)` fails the spend unless `signer` signed DIA's OracleUpdate intent for `symbol` with these fields. It rebuilds the intent's EIP-712 digest the way DIA's intent registry (`0x5612599CF48032d7428399d5Fcb99eDcc75c06A7` on DIA's chain 1050) hashes it, and checks the ECDSA signature.

```solidity
import { DIA } from "@arkade-os/spellbook/lib/dia.ark";

contract PriceFloor(bytes signer, int floor) {
  function spend(int price, int timestamp, int nonce, int expiry, signature sig) {
    DIA.verify(signer, "BTC/USD", price, timestamp, nonce, expiry, sig);
    require(!checkTime(timestamp + 900), "stale price");
    require(price >= floor);
    // ...and pin where the coin goes
  }
}
```

Pass the intent as the registry stores it: `price` is the 18-decimal integer, `timestamp`, `nonce` and `expiry` are the signed values, and `sig` is the first 64 bytes (r || s) of the 65-byte signature, without `v`. DIA signs with a low s, which the VM requires.

`signer` is the 33-byte compressed key (prefix 02 or 03) of a signer the registry authorizes, as `bytes`: the SDK takes a `pubkey` only as a 32-byte x-only key. Recover it from an intent you fetch from the registry yourself, and check that it hashes to that signer's address. Pin it and `symbol` in a constructor parameter or a constant, never in a witness: a spender who picks the key signs their own price, and one who picks the symbol uses another asset's, since one DIA key signs every symbol.

A pinned key stays trusted for the contract's life: DIA revoking it, or a leak, never reaches your contract. DIA also changes which signer publishes a symbol, and a new DIA registry changes the domain this library pins; either stops a contract verifying new prices. Keep contracts short-lived, and give them a way out that does not skip the price, such as a path both parties sign: a one-party exit lets that party walk away instead of settling.

`verify` checks only the signature, so your contract:

- bounds `timestamp`, as an intent verifies forever: against the clock with `!checkTime(timestamp + maxAge)`, or within a window around a time of its own, either longer than DIA's interval between prices for the symbol, or no intent lands in it;
- requires a strictly newer `timestamp` when it stores a price, so no spender rolls it back;
- lets the spender pick, among the intents that pass its checks, the one that suits them best, so keep that set small;
- checks `expiry` if it matters: DIA sets it an hour after signing, and only the registry enforces it.

### Several DIA publishers

DIA may alternate between authorized publishers for the same symbol. Look up `getLatestIntentByType("OracleUpdate", symbol)` on the registry above. Preserve the exact signed symbol, e.g. `AAPL`. Check the publishers against independently authenticated registry state before funding. Use `DIA.keyring` to pin up to 12 compressed keys, each followed by its start and end as little-endian uint32 Unix seconds.

```ts
const keyring = DIA.keyring([
    { key: first, from: start, until: retirement },
    { key: second, from: activation, until: end },
]);
```

In the contract, pin `keyring`, the symbol and `maxAge`. The witness can choose only an index into those entries.

```solidity
DIA.verifyWithKeyring(keyring, index, "BTC/USD", maxAge, price, timestamp, nonce, expiry, sig);
```

Both the observation and the Arkade signer clock must fall in the selected key's `[from, until)` window. Overlap allows concurrent publishers. A retired key cannot backdate an observation. Future, expired and stale reports fail, including at the age limit. Clock checks use the operator's time. Newly authorized keys and early revocations require an agreed update or migration. Keep a recovery path for an unplanned change. A report alone gives no authority to enroll its signer.

## Chainlink OCR2 median reports

Use `@arkade-os/spellbook/lib/ocr2.ark` for positive prices from the [OCR2 median plugin](https://github.com/smartcontractkit/libocr/blob/master/contract2/OCR2Aggregator.sol) configured with `f = 3` (four signatures). Pin the feed's chain, aggregator, decimals and configuration before funding. Take the digest and concatenated 20-byte **signer** addresses together from the same authenticated `ConfigSet` event. Transmitter addresses serve a different role.

Fetch the transaction input for a transmission, unwrap any forwarder and pass the inner `transmit` calldata including its selector. An RPC relayer needs no signing key. The [AAPL/USD fixture](test/fixtures/aapl-ocr2.json) includes the Arbitrum One report and configuration transaction IDs.

```ts
const { contextTail, report, votes, timestamp, price } =
    OCR2.median4Witness(calldata, configDigest, roster);
```

```solidity
require(timestamp >= start && timestamp < end && checkTime(timestamp), "wrong observation time");
OCR2.verifyMedian4(configDigest, roster, contextTail, report, votes, timestamp, price);
```

Arkade Script rebuilds the signed digest, checks four distinct ECDSA signers and binds the timestamp and middle observation at index `floor(count / 2)`. The plugin supplies ordered observations. Each vote carries a one-byte roster index, 64-byte uncompressed point (X and Y) and compact signature. The 520-byte element limit allows 10–26 roster entries and 4–11 observations in this format.

This proves what the pinned quorum signed. It cannot prove inclusion, finality, current authorization or that a report is the latest. Pin the observation window before accepting an order, enforce price bounds and advance a stored clock for recurring updates. Plan for missed windows and configuration changes. Other plugins and Data Streams use different report formats.

## Commit your artifacts

Libraries are compiled into your contract. Spellbook versions follow semver for a library's functions and their meaning, never for the script they compile to. Compile your contracts once, commit the artifacts (with the child artifacts `compile()` returns in `contracts` for each `new`), and load them at runtime with `programFromArtifact`. Don't call `compile()` at runtime for contracts that hold funds.

In CI, compare the recompiled `codeHash` with the committed one to catch artifact drift. The artifact file also carries an `updatedAt` timestamp. To verify address stability, pin the signing mode and compare the derived `pkScript` against a known fixture using the same constructor inputs and keys.

```ts
import { compile } from "@arkade-os/sdk/compiler";
import { DIA } from "@arkade-os/spellbook";

const { artifact } = await compile(
    { entry, files: { [entry]: source, ...DIA.files } },
    { singleOperatorKey: true },
);
if (artifact.codeHash !== committed.codeHash) throw new Error(`${entry}: its artifact changed`);
```

## Regenerate artifacts

Commit the compiled artifacts to preserve their spend scripts across compiler updates. After changing a `.ark` file, run `pnpm -C packages/spellbook compile`. A unit test checks that each committed artifact matches its source.
