# @arkade-os/drand

Client for contracts that settle on a round of [drand](https://drand.love): pick a round, fetch its signature from drand's relays, verify it, and keep it in memory and in your own store.

It has no signature check of its own. You pass in the `verify` of the library your contract uses, such as the Spellbook's [`Quicknet`](https://github.com/arkade-os/ts-sdk/tree/master/packages/spellbook/lib/randomness), so every proof the client returns is one your contract accepts. It does not build, sign or send transactions.

## Settle on a round

```ts
import { createDrandClient, futureRound, QUICKNET } from "@arkade-os/drand";
import { Quicknet } from "@arkade-os/spellbook";

const drand = createDrandClient(QUICKNET, Quicknet.verify);

const round = futureRound(QUICKNET, Math.floor(Date.now() / 1000), 6);
// ...commit the contract to `round`, then get what it settles on
const { signature } = await drand.waitForRound(round);
```

The proof is hex, and the contract takes its bytes.

Leave enough lead for the commitment to reach the operator before the round is due. The signature is public from then on, so the contract has to refuse a later commitment. `drandFundingWindow` and `drandAdmissionWindow` do this arithmetic in milliseconds, for an application that funds a coin first and admits orders against it later.

## Keep proofs in a store

`readRound` looks in memory, then in your store, then asks the relays.

```ts
import type { DrandProofStore } from "@arkade-os/drand";

const proofStore: DrandProofStore = {
    load: async (round) => JSON.parse((await db.get(`quicknet:${round}`)) ?? "null"),
    save: (record) => db.put(`quicknet:${record.round}`, JSON.stringify(record)),
};
const proof = await drand.readRound(round, { proofStore });
```

A stored record is verified again before it is used, so neither the store nor whoever sent you a record has to be trusted. `waitForRound(round, { proofRecord })` takes one from another party and falls back to the relays when it does not verify.

## When no relay has the proof

Relays can be late or down. The client then throws a `DrandProofUnavailableError` that names the round. Ask again for the same round, and never settle on another one: whoever can give up on a round chooses between two outcomes. A coin that waits for a round needs another way out in its contract, such as a refund after a deadline.

## Which chain

Use `QUICKNET`. `EVMNET` signs on BN254, which is no longer secure: see the [Ethereum Foundation's warning](https://blog.ethereum.org/en/2026/12/06/bn254-security-warning). Use it with test funds only, to exercise a contract where the signer cannot check Quicknet yet.
