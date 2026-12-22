# @arkade-os/vault

The accounting around a vault contract on Arkade: what a share is worth, which redemptions the vault can pay, which transactions may move its control asset, and which indexed outputs belong to it.

The contract enforces its own rules, for example with the Spellbook's [`VaultControl` and `Vault`](https://github.com/arkade-os/ts-sdk/tree/master/packages/spellbook/lib/vaults). This package is for the application in front of it, which has to arrive at the same numbers.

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

The net asset value (NAV) is what all shares are worth together. Leave out the sats of the coin that carries the control asset, and stakes that are not settled yet.

Rounding favors the vault, and fees stay in it for the remaining holders. The last burn pays the whole NAV without a fee.

These quotes need a positive NAV and supply. If a lender or another senior claim comes before the shareholders, split the balance first. That also works when nothing is left for the shares:

```ts
import { vaultBalance, vaultProRata } from "@arkade-os/vault";

const { residual } = vaultBalance(12_000n, 2_000n);
const payment = vaultProRata(residual, 1n, 3n); // 3333n
```

## Redeem from a reserve

A vault can hold less cash than its shares are worth, because the rest is lent out or invested.

- `quoteReserveRedemption` prices one burn at the NAV you give it, such as one that an issuer attests. It throws if the redemption window is closed or the reserve cannot pay in full.
- `planVaultRedemptions` goes through a queue without fees, and prices each request at what the previous ones leave. If the cash runs short, it fills a request in part when the holder allowed that.

```ts
import { planVaultRedemptions } from "@arkade-os/vault";

const { decisions, next } = planVaultRedemptions(
    { navSats: 100_000n, cashSats: 6_000n, supply: 100_000n },
    [{ id: "a", shares: 10_000n, minimumSats: 10_000n, partial: true, expiresAt }],
    Math.floor(Date.now() / 1000),
);
// burns 6,000 shares for 6,000 sats and returns 4,000 shares to their owner
```

Both take a `floorSats` that stays in the reserve, such as the dust limit of the coin that continues it. The contract has to enforce the price, the minimum, the deadline and the returned shares itself.

## Move the control assets

A control asset with a supply of one marks a vault's coin. An application can have several, such as a treasury and its slots. `composeVaultTransitions` checks a set of transactions against the current head of each control and returns the next heads.

```ts
import { composeVaultTransitions } from "@arkade-os/vault";

const next = composeVaultTransitions(heads, [merge, payout], [
    (step) => !step.retire?.length,
    (step) => paysCommittedAmounts(step),
]);
```

One transaction may move several controls, and transactions that share none can run in parallel. It throws if two of them spend the same control, if one spends an old head, or if a control comes back under another script or does not come back at all without being listed in `retire`. Your own rules go into the last argument.

All transactions start from the same heads, so one that spends another's output needs a second call.

Sending can also end without an answer. `advanceVaultSubmission` has the states for that. Store the state, the transaction ID and the spent outpoints before you send. After a timeout they stay reserved until the index has the transaction or it was definitely rejected. An index that does not know it yet is not a rejection.

## Read the history

```ts
import { createTxidBatchReader, pinVaultLineage, traceVaultLineage } from "@arkade-os/vault";

const lineage = traceVaultLineage(controlOutputs, openingTxid, headTxid);
const pin = pinVaultLineage(lineage);

const read = createTxidBatchReader(fetchTransactions, (tx) => tx.id, 12);
const transactions = await read.requireAll(lineage.map((output) => output.txid));
```

`traceVaultLineage` orders the vault's outputs from the first to the head, through spends and renewals. It throws if a link is missing or ambiguous. `pin.matchesPrefix` tells you later whether a fresh lineage still begins with the one you have verified.

`createTxidBatchReader` joins single lookups into a few requests to your indexer. `read(txid)` gives one row or `undefined`, and `requireAll` gives every row or fails. If you can already guess some of the transactions that a check will ask for, `withTxidPrefetch` loads them while the check runs.

## Models

The [TLA+ models](https://github.com/arkade-os/ts-sdk/tree/master/spec/tla#vault-composition-and-claims) check these rules with parallel workers, lost replies and an incomplete index.
