# Oracles

Spells for external oracles: report verifiers and an Arkade beacon.

## DIA

`DIA.verify(signer, symbol, price, timestamp, nonce, expiry, sig)` fails the spend unless `signer` signed DIA's OracleUpdate intent for `symbol` with these fields. It rebuilds the intent's EIP-712 digest the way DIA's intent registry (`0x5612599CF48032d7428399d5Fcb99eDcc75c06A7` on DIA's chain 1050) hashes it, and checks the ECDSA signature.

```solidity
import { DIA } from "@arkade-os/spellbook/lib/oracles/dia.ark";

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

Use `@arkade-os/spellbook/lib/oracles/ocr2.ark` for positive prices from the [OCR2 median plugin](https://github.com/smartcontractkit/libocr/blob/master/contract2/OCR2Aggregator.sol) configured with `f = 3` (four signatures). Pin the feed's chain, aggregator, decimals and configuration before funding. Take the digest and concatenated 20-byte **signer** addresses together from the same authenticated `ConfigSet` event. Transmitter addresses serve a different role.

Fetch the transaction input for a transmission, unwrap any forwarder and pass the inner `transmit` calldata including its selector. An RPC relayer needs no signing key. The [AAPL/USD fixture](../../test/fixtures/aapl-ocr2.json) includes the Arbitrum One report and configuration transaction IDs.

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

## OracleBeacon

`OracleBeacon` is an abstract contract extending [`Renewable`](../lifecycle/README.md#renewable) for a singleton Arkade oracle beacon with permissionless `read`, template-method `update`, delayed admin key rotation (`stageKeyUpdate`, `cancelKeyUpdate`, `finalizeKeyUpdate`), and final packet-preserving `renew`. Write `import { OracleBeacon } from "@arkade-os/spellbook/lib/oracles/beacon.ark";` and `is OracleBeacon(beacon_id, admin, key_update_delay, message_packet_type, key_packet_type, renewal_window)`, then implement `override private function verifyAttestation(bytes oracleKey, bytes prevMessage, bytes nextMessage, bytes proof)`.

```solidity
import { OracleBeacon } from "@arkade-os/spellbook/lib/oracles/beacon.ark";

contract SchnorrBeacon(
  AssetId beacon_id,
  pubkey admin,
  int key_update_delay,
  int message_packet_type,
  int key_packet_type,
  int renewal_window
) is OracleBeacon(beacon_id, admin, key_update_delay, message_packet_type, key_packet_type, renewal_window) {
  override private function verifyAttestation(
    bytes oracleKey,
    bytes prevMessage,
    bytes nextMessage,
    bytes proof
  ) {
    require(size(prevMessage) >= 8 && size(nextMessage) >= 8, "invalid message");
    let timestamp = bytes2uint(substr(nextMessage, 0, 8));
    require(timestamp > bytes2uint(substr(prevMessage, 0, 8)), "stale message");
    require(checkTime(timestamp), "future timestamp");
    require(size(oracleKey) == 32, "invalid oracle key");
    let digest = sha256("OracleBeacon" + beacon_id.txid + int2bytes(beacon_id.gidx, 4) + sha256(nextMessage));
    require(checkSigFromStack(signature(proof), oracleKey, digest), "invalid attestation");
  }
}
```

A consumer contract co-spends the beacon via `read` (or alongside `update`), authenticates the singleton asset on the beacon input, and reads the message packet directly from the transaction. Include an L1 fallback or timeout exit leaf so funds are never stranded if the beacon expires or the operator goes offline.

```solidity
contract PriceFloor(AssetId beacon_id, int message_packet_type, int floor, int max_age, pubkey beneficiary, pubkey owner) {
  function settle(int beaconVin, signature beneficiarySig) {
    require(tx.inputs[beaconVin].assets.lookup(beacon_id) == 1, "missing beacon");
    let msg = tx.packet(message_packet_type);
    require(size(msg) == 16, "invalid message");
    let timestamp = bytes2uint(substr(msg, 0, 8));
    let price = bytes2uint(substr(msg, 8, 8));
    require(!checkTime(timestamp + max_age), "stale price");
    require(price >= floor, "below floor");
    require(checkSig(beneficiarySig, beneficiary), "beneficiary");
  }

  function exit(signature ownerSig) tapscript {
    require(older(operatorExitDelay));
    require(checkSig(ownerSig, owner));
  }
}
```

### Packets and key-state codec

The beacon uses two distinct constructor-configured extension packet types, both in `2..255`. All mutable beacon packet state must live inside `message_packet_type` and `key_packet_type`, because `read`, `renew` (which is final), and key-rotation paths pin only those two packets. `message_packet_type` carries the latest opaque oracle payload (up to 520 bytes), whose layout, freshness, and monotonicity rules belong to `verifyAttestation`. `key_packet_type` carries the canonical v1 key-state packet (up to 519 bytes): byte `0` version `0x01`, uint16 LE `activeKeyLen` (`1..253`), `activeKey`, uint16 LE `pendingKeyLen` (`0` iff idle, `1..253` iff staged), `pendingKey`, and uint64 LE `effectiveAt` Unix seconds (`<= 0x7fffffffffffffff`, `0` iff idle, `> 0` iff staged), with no trailing bytes. Each key is capped at 253 bytes so any active key can always stage any next key within the 520-byte packet limit (`13 + 253 + 253 = 519`); larger verifier configs (such as OCR2 rosters or 12-key DIA keyrings) store a 32-byte `sha256` commitment. Verifiers whose witness exceeds 520 bytes (such as OCR2) may read extra transient transaction packets inside `verifyAttestation`. Use `OracleBeacon.encodeKeyState` and `OracleBeacon.decodeKeyState` in TypeScript to build and inspect the key-state packet.

```ts
import { OracleBeacon } from "@arkade-os/spellbook";

const initialKeyPacket = OracleBeacon.encodeKeyState({ activeKey: oraclePubkey });
const stagedKeyPacket = OracleBeacon.encodeKeyState({
    activeKey: oraclePubkey,
    pendingKey: nextOraclePubkey,
    effectiveAt: BigInt(Math.floor(Date.now() / 1000) + keyUpdateDelay + 60),
});
const state = OracleBeacon.decodeKeyState(stagedKeyPacket);
```

### Deployment and security requirements

- **Two-step genesis:** Mint `beacon_id` (supply `1`, no control asset) to a holding address first, derive the beacon address using that mint txid (in internal byte order, reversed from display hex), then transfer `beacon_id` to the beacon address in a transaction attaching the initial `message_packet_type` and `key_packet_type` packets. Direct minting to the beacon address is impossible because the script commits to `beacon_id.txid`.
- **Packet types:** Both `message_packet_type` and `key_packet_type` must be in `2..255` and distinct.
- **Off-chain identity scope and no L1 exit:** `tx.inputs[beaconVin].assets.lookup(beacon_id) == 1` holds off-chain under Arkade covenant rules; L1 Bitcoin consensus does not enforce Arkade asset packets. Do not add a unilateral L1 exit leaf to a concrete beacon: extracting `beacon_id` breaks the identity guarantee that consumers rely on, and any custom spend path added by a concrete subclass must likewise preserve `beacon_id` and both beacon packets.
- **Key rotation semantics:** Instantiate `admin` with a 32-byte x-only pubkey (every Arkade Script path also enforces `size(admin) == 32`), and choose a positive `key_update_delay` matching the notice window consumers expect before a staged key can activate. `stageKeyUpdate` requires strictly more than `key_update_delay` seconds before `effectiveAt` (`effectiveAt > operator_now + key_update_delay`); once `effectiveAt` is reached the old oracle key can no longer sign `update` (forcing `finalizeKeyUpdate` or `cancelKeyUpdate`), and `cancelKeyUpdate` has no time bound.
- **Attestation verification:** Concrete beacons must implement `override private function verifyAttestation(bytes oracleKey, bytes prevMessage, bytes nextMessage, bytes proof)` (omitting it is a compile error), verifying the attestation against `oracleKey` with domain separation and enforcing timestamp/round monotonicity and freshness (including `checkTime(timestamp)` against future-dated attestations). Subclasses needing additional update checks may also `override function update(int outputIndex, bytes proof)` and call `super.update(outputIndex, proof)`; overriding `update` without `super.update(...)` drops the beacon covenant.
- **Multi-beacon reads vs renewal:** Two beacons with distinct `(message_packet_type, key_packet_type)` pairs can be read together in one off-chain transaction, but `renew()` (which is final) requires `this.activeInputIndex == 1`, so each beacon renews in its own batch-registration proof as the first proof input (preventing an extension output before vout `0` from shifting batch-leaf vouts). Non-renew beacon paths reject batch-registration proofs (`!tx.proof.has("type")`).
- **Operator trust and consumer fallback:** Because `read`, `update`, `finalizeKeyUpdate`, and `renew` use operator-only leaves and the beacon has no L1 exit leaf, `OracleBeacon` carries the same operator trust model as `Renewable`, and consumer contracts must include their own timeout or fallback path in case the beacon expires or the operator goes offline.
- **Outpoint churn and expiry drag:** Permissionless `read` spends churn the beacon's outpoint (which can race consumer settlements and invalidate in-flight `admin`-signed `stageKeyUpdate` or `cancelKeyUpdate` transactions under contention), and co-spending `read` with a near-expiry VTXO drags the beacon's expiry down to the minimum input expiry; swept beacons can still renew, so run a renewal bot.
- **No script migration:** Every spend path tunnels back to the same script, so there is no built-in migration path if operator keys rotate or `admin` is lost.
