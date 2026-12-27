# @arkade-os/renewal

Renews a contract's coin on Arkade before its batch expires. Register the contract with an [Executor](https://github.com/arkade-os/executor), find out when to renew the coin yourself instead, and follow it from batch to batch.

It is for contracts that anyone may renew, such as one that extends the Spellbook's [`Renewable`](https://github.com/arkade-os/ts-sdk/tree/master/packages/spellbook/lib/lifecycle). For a wallet's own coins, use the SDK's `registerRenewal`.

It does not compile contracts, sign or store anything, or run an Executor.

## Register a contract

```ts
import { RestExecutorProvider } from "@arkade-os/sdk";
import { registerExecutorRenewals } from "@arkade-os/renewal";

const watches = await registerExecutorRenewals(
    {
        network: "mutinynet",
        operatorKey: arkade.operatorKey,
        registry: new RestExecutorProvider(adminUrl),
        executor: new RestExecutorProvider(publicUrl),
    },
    {
        subscription: {
            artifact,
            contract: arkade.contract(program, args),
            beforeExpirySeconds: 7200,
            packetTypes: [40, 41],
        },
    },
);
console.log(watches.subscription.id);
```

Take the network and the operator key from the connection you already trust, not from the Executor. Both endpoints have to report the same ones before anything is uploaded.

The artifact needs a `renew` function with a `renew` leaf that keeps the coin's script, value and assets. `beforeExpirySeconds` must not be longer than the window in which that function allows a renewal. The Executor watches the contract's one address, so the same contract with other arguments is another entry in the set.

An Executor leaves an existing watch's end date in place. The helper finishes the other entries, then throws `ExecutorRenewalConflict`. Its `registered` map holds the permanent watches by name. Its `expiring` map holds the other watches with their IDs and end dates. Monitor those coins and renew them yourself until you have permanent coverage. Retrying the same request cannot extend an existing watch.

Other errors stop registration immediately. If the Executor already returned a dated watch, the helper throws `ExecutorRenewalConflict` with that error in `cause`. The two maps contain only confirmed registrations. Treat any missing entries as unconfirmed. Without a dated watch the original error passes through. After a transient failure you can retry the whole set because the Executor registers each watch idempotently. Uploads usually need the Executor's admin port, so run this on your server.

## Keep the contract's state

A renewal carries over the packets you list and no others, so name every packet type that holds state in `packetTypes`.

If a coin may only be renewed in some states, `packetGuards: [{ type: 40, value: Uint8Array.of(1) }]` makes the Executor skip coins in any other. That only selects coins. The contract itself has to require that a renewal keeps its packets, since anyone may renew.

If the state is an asset, pass `requiredAssets: [{ assetId, amount: 1n }]`. Anyone can send another coin to the contract's address. Without this the Executor tries to renew that coin as well, and after enough failures in a row it disables the template, also for the coin you care about.

## Know when to step in

A registration does not prove that a renewal happens. Watch the coin, and renew it yourself when it is late.

```ts
import { renewalSchedule } from "@arkade-os/renewal";

const schedule = renewalSchedule({
    expiresAt: coin.expiresAt?.getTime() ?? null,
    expiresAtHeight: coin.expiresAtHeight,
    beforeExpirySeconds: 7200,
    fallbackDelaySeconds: 1800,
});
```

- `time`: the Executor can renew the coin from `opensAt`. If the coin is still there at `fallbackAt`, renew it yourself.
- `height`: the batch expires at a block height. Compare it with the chain's tip.
- `unknown`: the coin has no usable expiry. That does not mean that it never expires.

## Follow a coin

Every renewal gives the coin a new outpoint. `traceRenewalChain` finds the latest one, and `traceRenewalOrigin` goes back to the coin that was not a renewal. Both take every coin that the indexer has for the contract's script, spent ones included and each of them once, and your check that one coin renews another.

```ts
import { traceRenewalChain, traceRenewalOrigin } from "@arkade-os/renewal";

// `parent` is the outpoint that you have proved this coin to renew, if any.
const renews = (next: StateCoin, prev: StateCoin) =>
    next.parent?.txid === prev.txid && next.parent.vout === prev.vout;

const latest = await traceRenewalChain(funded, history, renews);
const origin = await traceRenewalOrigin(
    renewed,
    history,
    (coin) => coin.parent !== undefined,
    (prev, next) => renews(next, prev),
);
```

The check has to prove that specific link. Two coins of one batch can have the same script, value, assets and packets, and while the index is incomplete, a single match can still be the wrong one. An asset with a supply of one settles it, since only one coin can hold it.

`undefined` means that a link is missing or did not pass your check. Keep your record of the coin and look again later: a missing link is neither a refund nor a spendable balance. A coin that `traceRenewalChain` does return can already be spent, since it stops at an ordinary spend.
