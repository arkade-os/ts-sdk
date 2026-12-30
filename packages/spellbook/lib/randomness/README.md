# Randomness

Spells that verify a round of [drand](https://drand.love), so a contract can commit to a future round and settle on its signature.

| Spell | Import path | drand chain | Proof |
| --- | --- | --- | --- |
| `Quicknet` | `@arkade-os/spellbook/lib/randomness/quicknet.ark` | Quicknet, BLS12-381 | 48 bytes |
| `Evmnet` | `@arkade-os/spellbook/lib/randomness/evmnet.ark` | EVMnet, BN254, test funds only | 64 bytes |

## Quicknet

- `Quicknet.verify(round, proof)` fails the spend unless `proof` is Quicknet's signature over `round`.
- `Quicknet.timeOfRound(round)` is the Unix time in seconds at which drand signs `round`.
- `Quicknet.requireFuture(round)` makes the signer refuse to approve the spend once its clock reaches that time, and refuse an intent proof at any time. It says nothing about when an approved spend becomes final.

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

Fix the round, and everything else the outcome depends on, in a spend that calls `requireFuture(round - 10)`, and settle by verifying `round`. The ten rounds leave 30 seconds of margin for a signer clock that runs slow. The signature is public once the round is due, so whoever can still choose the round, the chain or a nonce after that chooses the outcome.

A committer could have intent proofs for several choices approved before the round and register the one that wins, so `requireFuture` refuses them and a coin cannot commit by joining a batch. An onchain spend can be approved early and broadcast late in the same way, so the spent coin must be a VTXO.

A committer can also withhold the last step of an approved spend and back out after a loss. Treat a commitment as made only once it is final, and only if that is before the round is due.

Every contract that settles on a round sees the same signature. If their draws must differ, hash in a value that is unique to each and fixed in its commitment, such as a constructor parameter: `sha256(proof + gameId)`. The coin's outpoint does not work, as renewing the coin changes it.

A coin that waits for a round cannot settle without its signature. Give it another way out, such as a refund after a deadline, and never a second round to draw from. Set the deadline well past `timeOfRound(round)`: the winner must settle before it, or the loser can take the refund.

`Quicknet.verify` and `Quicknet.timeOfRound` run in TypeScript too, so an application can check a signature before it spends with it:

```ts
import { Quicknet } from "@arkade-os/spellbook";

if (!Quicknet.verify(round, proof)) throw new Error(`Not the signature of round ${round}`);
```

Fetching the signature is up to the application. Pass its bytes, not its hex.

It needs compiler 0.3. Its spends need a signer running Arkade Script VM 0.2.2 or later, the first that checks BLS12-381 signatures. The VM's default limits allow two verifications per input, for `Evmnet` too.

## EVMnet

`Evmnet` has the same functions over drand's EVMnet. It runs on VM 0.2.0.

BN254 is no longer secure: see the [Ethereum Foundation's warning](https://blog.ethereum.org/en/2026/12/06/bn254-security-warning). Use `Evmnet` with test funds only, to exercise a contract where the signer cannot check Quicknet yet.

The library is adapted from the [Arkade Heroes beacon](https://github.com/Kukks/Arkade-Heroes/tree/2085b0491125616b007b511ddabd83534e138f88/packages/beacon).
