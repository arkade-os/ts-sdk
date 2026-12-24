# @arkade-os/spellbook

Reusable Arkade Language spells to import into your own contracts. Each spell is one exported object; its `files` hold every spell's source, keyed by package path (`@arkade-os/spellbook/lib/dia.ark`), and drop into a compile input with whatever the spell imports. See the TSDoc on the package entry for examples.

## Use a spell

Write `import { DIA } from "@arkade-os/spellbook/lib/dia.ark";` in your contract and compile with `...DIA.files` in `files`. With the command line compiler, resolve the same import line from disk: `arkadec --include-path node_modules my.ark`.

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

## drand rounds

`Quicknet` and `Evmnet` verify a drand round's signature, so a contract can commit to a future round and settle on it. See [lib/randomness/README.md](lib/randomness/README.md).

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
