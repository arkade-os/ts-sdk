# @arkade-os/vault

The accounting around a vault contract on Arkade: what a share is worth, which redemptions the vault can pay, which transactions may move its control asset, and which indexed outputs belong to it.

The contract enforces its own rules, for example with the [Spellbook](https://github.com/arkade-os/ts-sdk/tree/master/packages/spellbook)'s `VaultControl` and `Vault`. This package is for the application in front of it, which has to arrive at the same numbers.

It has no wallet, price feed, storage or dependencies. The functions compute with what you pass in, so verify balances, supplies and outputs first. A quote never authorizes a spend.

## Price shares

```ts
import { quoteVaultDeposit, quoteVaultPosition } from "@arkade-os/vault";

// 600,000 sats and 600,000,000,000 units, with fees of 50 and 75 basis points
const first = quoteVaultDeposit(600_000n, 600_000_000_000n, 20_000n, 50);
const second = quoteVaultDeposit(first.nextNavSats, first.nextSupply, 10_000n, 50);
const position = quoteVaultPosition(
    second.nextNavSats,
    second.nextSupply,
    [
        { shares: first.mintedShares, costSats: 20_000n },
        { shares: second.mintedShares, costSats: 10_000n },
    ],
    75,
);
console.log(position.payoutSats, position.pnlSats); // 29632n -368n
```

The net asset value (NAV) is what all shares are worth together. Leave out the sats of the coin that carries the control asset, and stakes that are not settled yet. [`shares.ts`](https://github.com/arkade-os/ts-sdk/blob/master/packages/vault/src/shares.ts) says how each quote rounds, where the fees go and what the last burn pays.

These quotes need a positive NAV and supply. If a lender or another senior claim comes before the shareholders, split the balance first. That also works when nothing is left for the shares:

```ts
import { vaultBalance, vaultProRata } from "@arkade-os/vault";

const { residual } = vaultBalance(12_000n, 2_000n);
const payment = vaultProRata(residual, 1n, 3n); // 3333n
```

## Redeem from a reserve

A vault can hold less cash than its shares are worth, because the rest is lent out or invested.

- `quoteReserveRedemption` prices one burn at the NAV you give it, such as one that an issuer attests. It throws if the redemption window is closed or the reserve cannot pay in full.
- `planVaultRedemptions` goes through a queue of requests and decides for each one whether to pay it, in full or in part, to refund it or to let it wait.

```ts
import { planVaultRedemptions } from "@arkade-os/vault";

const now = Math.floor(Date.now() / 1000);
const { decisions, next } = planVaultRedemptions(
    { navSats: 100_000n, cashSats: 6_000n, supply: 100_000n },
    [{ id: "a", shares: 10_000n, minimumSats: 10_000n, partial: true, expiresAt: now + 3600 }],
    now,
);
// burns 6,000 shares for 6,000 sats and returns 4,000 shares to their owner
```

The contract has to enforce the price, the minimum, the deadline and the returned shares itself.

## Move the control assets

A control asset with a supply of one marks a vault's coin. An application can have several, such as a treasury and its slots. `composeVaultTransitions` checks a set of transactions against the current head of each control and returns the next heads.

```ts
import { composeVaultTransitions } from "@arkade-os/vault";

const next = composeVaultTransitions(heads, [merge, payout], [
    (step) => !step.retire?.length,
    (step) => paysCommittedAmounts(step),
]);
```

It throws if two transactions spend the same control, if one spends an old head, or if a control comes back under another script or does not come back at all without being listed in `retire`. Your own rules go into the last argument.

Sending can also end without an answer. `advanceVaultSubmission` has the states for that. Read [its documentation](https://github.com/arkade-os/ts-sdk/blob/master/packages/vault/src/control.ts) before you send, since it says what to store first and what may free the spent coins again.

## Read the history

```ts
import { createTxidBatchReader, pinVaultLineage, traceVaultLineage } from "@arkade-os/vault";

const lineage = traceVaultLineage(controlOutputs, openingTxid, headTxid);
const pin = pinVaultLineage(lineage);

const read = createTxidBatchReader(fetchTransactions, (tx) => tx.id, 12);
const transactions = await read.requireAll(lineage.map((output) => output.txid));
```

`traceVaultLineage` throws if a link is missing or ambiguous. `pin.matchesPrefix` tells you later whether a fresh lineage still begins with the one you have verified.

`createTxidBatchReader` joins single lookups into a few requests to your indexer. If you can already guess some of the transactions that a check will ask for, `withTxidPrefetch` loads them while the check runs.

## Models

The [TLA+ models](https://github.com/arkade-os/ts-sdk/tree/master/spec/tla#vault-composition-and-claims) check these rules with parallel workers, lost replies and an incomplete index.
