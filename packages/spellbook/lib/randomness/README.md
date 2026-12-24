# Randomness

Spells that verify a round of [drand](https://drand.love), so a contract can commit to a future round and settle on its signature.

| Spell | Import path | drand chain | Proof |
| --- | --- | --- | --- |
| `Quicknet` | `@arkade-os/spellbook/lib/randomness/quicknet.ark` | Quicknet, BLS12-381 | 48 bytes |
| `Evmnet` | `@arkade-os/spellbook/lib/randomness/evmnet.ark` | EVMnet, BN254, test funds only | 64 bytes |

## Quicknet

- `Quicknet.verify(round, proof)` fails the spend unless `proof` is Quicknet's signature over `round`.
- `Quicknet.timeOfRound(round)` is the Unix time in seconds at which drand signs `round`.
- `Quicknet.requireFuture(round)` fails the spend once the operator's clock reaches that time.

Rounds are three seconds apart and run from 1 to 2147483647.

```solidity
import { Quicknet } from "@arkade-os/spellbook/lib/randomness/quicknet.ark";

contract Draw(int round, ScriptPubKey even, ScriptPubKey odd) {
  function settle(bytes proof) {
    Quicknet.verify(round, proof);
    int ticket = bytes2uint(sha256(proof));
    let winner = even;
    if (ticket % 2 == 1) { winner = odd; }
    require(tx.numInputs == 1 && tx.outputs[0].value == tx.inputs[0].value);
    require(tx.outputs[0].script == winner);
    // ...and pin the other outputs
  }
}
```

Fix the round, and everything else the outcome depends on, in a spend that calls `requireFuture(round)`. Settle by verifying that same round. The signature is public once the round is due, so whoever can still choose the round, the chain or a nonce after that chooses the outcome.

A coin that waits for a round cannot settle without its signature. Give it another way out, such as a refund after a deadline, and never a second round to draw from.

`Quicknet.verify` and `Quicknet.timeOfRound` run in TypeScript too, so an application can check a signature before it spends with it:

```ts
import { Quicknet } from "@arkade-os/spellbook";

if (!Quicknet.verify(round, proof)) throw new Error(`Not the signature of round ${round}`);
```

Fetching the signature is up to the application. Pass its bytes, not its hex.

The library compiles with compilers 0.2 and 0.3. Its spends need a signer running Arkade Script VM 0.2.2 or later, the first that checks BLS12-381 signatures.

## EVMnet

`Evmnet` has the same functions over drand's EVMnet. It needs compiler 0.3 and runs on VM 0.2.0.

BN254 is no longer secure: see the [Ethereum Foundation's warning](https://blog.ethereum.org/en/2026/12/06/bn254-security-warning). Use `Evmnet` with test funds only, to exercise a contract where the signer cannot check Quicknet yet.

The library is adapted from the [Arkade Heroes beacon](https://github.com/Kukks/Arkade-Heroes/tree/2085b0491125616b007b511ddabd83534e138f88/packages/beacon).
