# @arkade-os/bankroll

The contracts behind CoinFlip's bankroll on Arkade, and the arithmetic that has to agree with them. Shareholders fund a pool, the pool takes wagers in batches, and a [drand](https://drand.love) round settles each batch.

The contracts fix CoinFlip's limits, packet types, four game slots and signature tags. For another application, start from the Spellbook's [`VaultControl` and `Vault`](https://github.com/arkade-os/ts-sdk/tree/master/packages/spellbook/lib/vaults).

There is no wallet, server or drand client in here. The functions compute with what you pass in, so verify transactions, balances and drand signatures first. A quote never authorizes a spend.

## Contracts

| File | Contract |
| --- | --- |
| `lib/token_vault.ark` | `TokenVault`, an abstract pool that issues and redeems shares and keeps the fees |
| `lib/beacon_batch.ark` | `BeaconBatch`, a `TokenVault` with checks for a contract that funds, settles and renews batches, also abstract |
| `contracts/beacon_member.ark` | `BeaconMember`, sats or shares that enter a `TokenVault` when their owner signs |
| `contracts/beacon_order.ark` | `BeaconOrder`, a wager that waits for a batch |
| `lib/beacon_elastic_bank.ark` | `BeaconElasticBank`, a treasury that issues the shares and moves equity in and out of four game slots |
| `lib/beacon_elastic_liquidity.ark` | `BeaconElasticLiquidity`, a deposit or withdrawal that waits for that treasury |
| `lib/beacon_elastic_partial_bank.ark`<br>`lib/beacon_elastic_partial_liquidity.ark` | The same two, with withdrawals at full value while games are running |

Import them from `@arkade-os/bankroll/` and compile with Arkade 0.3:

```sh
arkadec --include-path node_modules game.ark
```

The games are your own contracts. The treasury only checks that a slot holds its control asset, keeps its script and has no open batch when equity moves. Admission, settlement and renewal are up to the slot's contract. With the partial pair, it also has to compare its record in packet 47 with its own ticket and round.

`ELASTIC_VAULT_LIMITS` has the treasury's limits. A `TokenVault` holds at most 1,000,000 sats.

Another compiler version can produce another script, and with it another address. Commit the artifact of every contract you fund, and keep using it for that coin.

### Packets

| Packet | Content |
| --- | --- |
| 32 | Supply of shares |
| 33 | Number of slots with equity in a treasury, otherwise 0 |
| 34 | 1 if packet 47 has the open games, otherwise 0 |
| 35 | 1 with a funded batch, otherwise 0 |
| 36, 37 | The batch's tickets, and its drand round |
| 42, 43 | A member's key, and their payout address |
| 44 | A 58-byte wager ticket. `encodeBeaconTicket` writes the expiry as four little-endian bytes at offsets 37–40 and leaves byte 41 zero so the contract reads a positive five-byte integer. |
| 46 | A deposit or withdrawal, see `encodeLiquidityOrder` |
| 47 | The game builds four 62-byte records in slot order. Each holds a 58-byte ticket followed by a four-byte little-endian round. A slot without an open game gets 62 zero bytes. |

A renewal has to carry over the packets of its coin. [`@arkade-os/renewal`](https://github.com/arkade-os/ts-sdk/tree/master/packages/renewal) registers such renewals with an Executor.

## Take wagers

```ts
import { quoteFixedOdds, selectWagerBatch } from "@arkade-os/bankroll";

const queue = [700, 1200, 800, 900].map((stakeSats, index) => {
    const odds = { outcomes: index === 1 ? 8 : 2, wins: 1, edgeBps: 100 };
    return { id: String(index), stakeSats, ...quoteFixedOdds(stakeSats, odds) };
});
const selected = selectWagerBatch(queue, { maxOrders: 3, capacitySats: 3000, exposureSats: 9500 });
console.log(selected.map((order) => order.id)); // [ "0", "2", "3" ]
```

`exposureSats` is what the pool reserves for a wager, the larger of the stake and the net win. The batch starts with the oldest order that fits. Order 1 would need most of the reserve, so it stays in the queue.

`selectWagerBatchFromPages` does the same for a queue that you load page by page. `summarizeWagerBatch` returns the stakes of a batch and what it pays if everyone wins.

To offer only wagers that the pool can cover, use `maxFixedOddsStake` for the largest stake, `minFixedOddsWins` for the longest odds, and `fixedOddsEquityRange` for the equity that a wager needs.

## Settle a batch

```ts
import {
    decodeBeaconBatch,
    decodeBeaconTicket,
    deriveDraw,
    planBeaconSettlement,
} from "@arkade-os/bankroll";

const slots = decodeBeaconBatch(batch, 6).map((ticket, slot) => {
    const draw = deriveDraw(signature, domain, ticket, slot);
    return { ticket, payoutSats: payoutOf(decodeBeaconTicket(ticket), draw) };
});
const outputs = planBeaconSettlement({ script: vaultScript, amount: vaultSats }, slots, 6);
```

- `batch` is packet 36.
- `signature` is the drand signature for the round in packet 37. Verify it first, for example with [`@arkade-os/drand`](https://github.com/arkade-os/ts-sdk/tree/master/packages/drand).
- `domain` is the tag that your game contract hashes in front of it, such as `coinflip/evmnet/v1`.
- `payoutOf` is the rule of your game.

The first output continues the vault. Each winner gets an output of their own, in the order of the tickets. `assertBeaconSettlement` compares the outputs of an indexed transaction with that plan.

`planBeaconSettlement` subtracts payouts from the funded amount, so an exact payout leaves zero. Protect the control asset's 330 sats when admitting wagers. Limit total exposure to the NAV before stakes arrive. Then even if every ticket wins, the payouts fit within the stakes plus NAV and leave at least 330 sats in the first output.

Two tickets can be identical, so `identifyBeaconAdmission` finds a wager's place in its batch by the coin it spent. `orderTiming` tells how long each step of a wager took.

## Run the elastic treasury

```ts
import { planElasticVault, quoteElasticScale } from "@arkade-os/bankroll";

const treasury = { phase: "idle", navSats: 100_000n, supply: 100_000n, activeCount: 0 };
const games = Array.from({ length: 4 }, () => ({ phase: "idle", navSats: 0n, ready: true }));

const plan = planElasticVault(treasury, games, [true, true, true, true]);
if (plan.action === "scale") {
    const next = quoteElasticScale(treasury, games[plan.lane], plan.amount);
    console.log(next.bankNav, next.slotNav); // 80000n 20000n
}
```

Pass the current heads in the order of their control assets. Use `undefined` for a slot that you could not read, and `ready: false` for one that cannot be spent right now. The third argument says which slots should hold equity.

The plan is one transaction. When it is confirmed, read the heads again and plan the next one.

Funded deposits and withdrawals go into the fourth argument. A holder chooses between three ways to withdraw:

| Withdrawal | Price | When |
| --- | --- | --- |
| Plain | Full value | When all slots are parked |
| `cashOnly: true` | A share of the treasury's cash only. The holder gives up their part of the slots. | Any time, not with the partial pair |
| `partialFill: true` | Full value, for as many shares as the cash covers. The others go back to the holder. | Any time, only with the partial pair |

Set `partialFill: 1` in the fee policy of the partial pair, so that orders its contracts would refuse are skipped.

Full value means book value. A published drand round can already show a win or a loss that is not settled yet, and the holders who stay carry that difference.

With equity in any slot, `quoteElasticPartialFill` keeps the gross payout strictly below treasury cash. Burning every share would pay the entire NAV, which exceeds cash, so even a request for the full supply leaves shares outstanding. Merge the remaining slots before the final burn.

The last withdrawal burns the control assets of the treasury and of all slots, so no new head appears. Check that transaction itself before you record the pool as closed.

[BankrollRefills](../../spec/tla/BankrollRefills.tla) checks one order that needs two merges. Two keepers can read the same treasury before either spends it. A restart can clear their plans, and any subset of the four slots can stay locked. The model assumes a fixed NAV, enough time to submit the merges and eventual expiry if no fill is possible. It checks that locked games survive, the payout meets the signed minimum and the order either fills when two slots are available or expires with all shares intact.

## Read the history

```ts
import { assertVaultActivityTotals, summarizeVaultActivity } from "@arkade-os/bankroll";

const activity = summarizeVaultActivity(states, { depositFeeBps: 50, withdrawalFeeBps: 75 });
assertVaultActivityTotals(activity, currentNavSats);
```

`states` has every verified position of one vault, starting with its first output. The net asset value (NAV) leaves out the 330 sats that carry the control asset, and the stakes of an open batch. A settlement that pays out more than its stakes has a negative `amountSats`.

For the elastic treasury, `orderElasticMoves` merges the histories of the treasury and its slots into one order, and `elasticEquity` adds up their NAV. Pass it a fresh read of the unspent outpoints as well. It then returns `undefined` if one of the heads is out of date, instead of a wrong total.

## Refunds

After the deadline in its packet, anyone can refund a `BeaconOrder` or a `BeaconElasticLiquidity` to its owner. A `BeaconMember` can be refunded at any time with its owner's signature.

Before you sign a funding transaction, let `assertRefundableFunding` check its asset packet. It accepts a coin without shares only if the transaction has no asset packet at all. That is stricter than the contracts here, because CoinFlip has funded others that cannot refund a plain coin next to one with assets.
