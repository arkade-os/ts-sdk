# @arkade-os/spellbook

Reusable Arkade Language spells to import into your own contracts. Each spell is one exported object; its `files` hold every spell's source, keyed by package path (`@arkade-os/spellbook/lib/dia.ark`), and drop into a compile input with whatever the spell imports. See the TSDoc on the package entry for examples.

## Use a spell

Write `import { DIA } from "@arkade-os/spellbook/lib/dia.ark";` in your contract and compile with `...DIA.files` in `files`. With the command line compiler, resolve the same import line from disk: `arkadec --include-path node_modules my.ark`.

## Composing a vault

The `Vault` spell supplies Arkade 0.2 contract checks. The `@arkade-os/spellbook/vault` subpath provides matching TypeScript accounting and transaction planning without loading a wallet, compiler or curve library. The application owns the keys, source of prices, durable journal and spending rules.

| Component | What the application supplies | What the component checks |
| --- | --- | --- |
| `Vault.continueControl` | Immutable control asset ID, input and successor indices | One local unit returns to the same script. Verify the issuing transaction and global singleton supply separately. |
| `Vault.pairedDelta` | Distinct claim and counter IDs and a signed change | Both transaction groups have the requested delta. The contract still pins the counter destination. |
| `Vault.residual`, `Vault.proRata` | Comparable integer units, senior liabilities, balance and supply | Zero residual after a shortfall, then one floor division. Bound operands to the product's arithmetic limits before calling. |
| `assertVaultControl`, `assertVaultSupply` | Authenticated issuer, control and holding information | Singleton supply and holding, exact accounting for locked counters, or a ceiling for transferable claims whose holders can burn independently. |
| `composeVaultTransitions` | Current verified heads and transaction-derived participation, scripts and predecessor references | Atomic multi-control updates and disjoint parallel actions. Missing participants, stale heads, aliased outputs, silent retirement and conflicting inputs fail. |
| `advanceVaultSubmission` | Current persisted state and a reconciled observation for the same transaction | A timeout keeps the request pending. Only definitive rejection or indexed acceptance resolves an uncertain send. |

```ts
import { composeVaultTransitions, vaultBalance, vaultProRata } from "@arkade-os/spellbook/vault";

const position = vaultBalance(12_000n, 2_000n);
const payment = vaultProRata(position.residual, 1n, 3n); // 3,333

// Each independently verified step can spend multiple controls together.
const next = composeVaultTransitions(heads, [merge, independentSpend], [
    step => !step.retire?.length,
    step => checkCommittedPayouts(step),
]);
```

Decode each step's `participants` from the spending transaction independently of the indexer's returned history. Each head tracks one control asset and one distinct outpoint. Use one canonical asset ID and script encoding throughout. A script address can receive stray coins. Check genesis, the control relationship, original terms, and each spend's conservation and authorization before trusting a head. Run synchronous policy predicates that return true only on success. A child spending a new output needs a subsequent call against the new snapshot. Only an explicit, authorized `retire` list can omit a successor.

Reserve every input together in durable storage. Persist the transaction ID, signed request and `submit` transition before broadcasting. A missing reply or empty index query leaves those inputs reserved. Reconcile the exact spend, including all its controls, before committing an `indexed` or definitive `rejected` observation. Other disjoint jobs can continue. Check renewals against the same commitments and deadlines. These pure functions have no storage or locking side effects.

### Choosing a redemption policy

Use `quoteVaultDeposit` and `quoteVaultWithdrawal` for positive NAV and supply. Genesis issuance and restart after a full burn belong to the contract. For a senior claim and residual capital, use `vaultBalance` and `vaultProRata` in the same integer unit, even when residual value reaches zero. For an issuer-attested NAV with a separate reserve, `quoteReserveRedemption` enforces an open window, sufficient cash, a positive payment and the requested minimum.

`planVaultRedemptions` is for fee-free programs that support partial fills at verified total NAV. Order IDs must identify distinct funded outputs. Each payment burns only the paid units and returns the unburned shares to their owner. An expired request refunds in full. An unfillable request can wait while later requests fill. A 10,000-share request at 100,000 sats NAV and 100,000 supply with only 6,000 liquid sats can burn 6,000 shares for 6,000 sats and return 4,000 shares if authorized. A new request requires fresh authorization. On-chain checks must enforce the same pricing, signed terms, holder outputs, change and deadline. This planning API cannot change the existing Elastic cash-only covenant.

The [bounded models](https://github.com/arkade-os/ts-sdk/tree/feat/coinflip-spellbook/spec/tla) exercise concurrent transitions, claims and fault cases. See `test/fixtures/vault-payout.ark` for an executable composed payout.

## Quicknet

The `Quicknet` spell pins the drand Quicknet group key. Fix a future round and an ordered set of tickets in a prior spend. Use `Quicknet.requireFuture(round)` at admission, then `Quicknet.verify(round, proof)` at settlement with that same committed round. The contract checks a compressed 48-byte G1 proof. The operator clock and the beacon's publication and threshold assumptions remain part of the application.

```ts
import { deriveQuicknetDraw, futureRound, waitForQuicknetRound } from "@arkade-os/spellbook/quicknet";
import { encodeBeaconTicket } from "@arkade-os/spellbook/beacon-order";

const round = futureRound(Math.floor(Date.now() / 1000), 4);
const ticket = encodeBeaconTicket(payoutScript, 1000, 3, deadline, ticketId);
// Submit the commitment and wait until the committed round is published.
const { signature } = await waitForQuicknetRound(round);
const domain = new TextEncoder().encode("raffle/v1");
const digest = deriveQuicknetDraw(signature, domain, ticket, 0);
```

`waitForQuicknetRound` waits for the scheduled round and uses `fetchRound` with publication retries enabled when it needs a relay. The pre-publication wait is cancellable and capped by `maxWaitMs`, which defaults to 30 seconds. Set `timeoutMs` to bound the relay requests after the wait. Past rounds skip the wait. A round beyond the wait limit raises `RangeError` before contacting a relay.

When a read-only service sends a versioned `QuicknetProofRecord` alongside a ticket, pass it as `proofRecord`. Supply the round separately from the original commitment. After the scheduled time, Spellbook checks the record version, chain, round and BLS signature and derives the randomness locally. A valid record works without network access. A missing, damaged or unrelated record falls back to the configured relays. Verification of a draw alone says nothing about payment.

```ts
const proof = await waitForQuicknetRound(committedRound, {
    proofRecord: response.drawProof,
    signal: controller.signal,
});
```

`fetchRound` verifies the signature and derives the randomness locally. For an offline proof call `verifyQuicknet` before deriving a draw. Hash input is the fixed domain, proof, ticket and one byte for the zero-based slot. Keep field boundaries unambiguous. Choose a uniform mapping for your outcome count.

For a retrying consumer, keep one `createQuicknetVerifier()` instance. Its `readRound(round, options)` returns a new copy of a proof already verified by that instance or fetches and verifies the exact round on a miss. The same bounded cache holds successful online and offline checks. The default capacity is 32 rounds. A caller's abort signal still applies on a hit. Relay settings apply only to misses. Use `fetchRound` when you need a fresh observation of relay availability.

```ts
import { createQuicknetVerifier } from "@arkade-os/spellbook/quicknet";

const verifier = createQuicknetVerifier(8);
const proof = await verifier.readRound(round, { retryNotFound: true });
// A later retry can recover the same verified proof during a relay outage.
const retry = await verifier.readRound(round);
```

At publication time, a relay can return HTTP 404 while it waits for the proof. Set `retryNotFound: true` to retry that same round on that relay after delays of 200, 400 and 800 ms. HTTP 425 means the relay still considers this a future round. It uses longer delays of 800, 1,600 and 3,200 ms within the same request limit. The first verified reply cancels the other requests and timers. All attempts share the original timeout (2,500 ms by default) and caller signal. Other HTTP errors and invalid proofs receive no retry. Without this option, each relay receives one request.

Pages that display the schedule or relay links can import `QUICKNET`, `QUICKNET_RELAYS`, `timeOfRound`, `roundAt`, `futureRound` and `quicknetOrderTiming` from `@arkade-os/spellbook/quicknet-clock`. This entry has no cryptography dependencies and performs no network requests. Import `@arkade-os/spellbook/quicknet` when you need to verify a proof.

For an indexed ticket, pass `quicknetOrderTiming(round, { order, admission, settlement })` the original output creation dates from the indexer. Use the first admission even after renewal and include the settlement date only after checking its transaction. The helper returns whole Unix seconds, the scheduled draw time and elapsed intervals. Missing or invalid dates and negative intervals produce `null`. A proof fetched later cannot establish the first relay publication time. Check settlement status independently of these dates.

If no relay supplies a verified proof, both `fetchRound` and the verifier's `fetchRound` reject with `QuicknetProofUnavailableError`. Its `round` identifies the requested draw and its `cause` contains the relay failures. Caller cancellation rejects with the original abort reason.

For a batch or a receipt history, share a verifier within one consumer. The optional capacity is the number of recently verified rounds to retain in memory. It defaults to 32 and accepts integers from 1 to 256.

```ts
import { createQuicknetVerifier } from "@arkade-os/spellbook/quicknet";

const verifier = createQuicknetVerifier(16);
const proof = await verifier.fetchRound(committedRound);
if (!verifier.verify(committedRound, proof.signature)) throw new Error("Invalid proof");
```

The verifier reuses the BLS check only when the round and all 48 proof bytes match a successful check. It copies byte inputs, evicts the least recently used entry and never stores failures. Every `fetchRound` call still contacts the selected relays and honors cancellation. A verified proof authenticates the published round. Check each application's committed round, ticket, draw, payout and settlement separately. Use the standalone `verifyQuicknet` for a fresh BLS check on every call.

### Retain an outstanding round across restarts

`readRound` accepts a caller-owned `QuicknetProofStore`. Store a public signature alongside its chain hash, schema version and round. A new verifier checks the record against the requested round and pinned Quicknet key, then derives randomness from the signature. A missing, corrupt or incompatible record falls back to the configured relays. To check a record directly without fetching, use `verifyStoredQuicknetProof(committedRound, record)`. It returns a verified beacon or `undefined`.

```ts
import { createQuicknetVerifier, type QuicknetProofStore } from "@arkade-os/spellbook/quicknet";

const proofStore: QuicknetProofStore = {
    async load(round) {
        const value = localStorage.getItem("quicknet/v1/" + round);
        return value === null ? undefined : JSON.parse(value);
    },
    async save(record) {
        localStorage.setItem("quicknet/v1/" + record.round, JSON.stringify(record));
    },
};

const proof = await createQuicknetVerifier().readRound(committedRound, { proofStore });
```

Choose a retention policy for the application's outstanding rounds. A single outstanding draw can use one row per pool. Stores should handle repeated and out-of-order writes. A local read or write failure does not invalidate a good proof. The verifier waits up to 250 ms for each asynchronous store operation, independently of relay timeouts. A timed-out write may still finish later. Keep the underlying storage fast and check durability separately when it matters. The proof does not establish that a payment succeeded.

## EVMnet

Use this verifier for compatibility testing with test funds only. The [Ethereum Foundation warns that BN254 should be treated as insecure](https://blog.ethereum.org/en/2026/12/06/bn254-security-warning). The live drand evmnet chain uses that curve.

`Evmnet.verify(round, proof)` checks drand's BN254 signature against the pinned EVMnet group key. Add `...Evmnet.files` from the package root to your compile input, or import `Evmnet` from `@arkade-os/spellbook/lib/evmnet.ark` with the Arkade 0.3 compiler. Use `Evmnet.requireFuture(round)` when committing the round.

In TypeScript, `@arkade-os/spellbook/evmnet` provides `verifyEvmnet`, `createEvmnetVerifier`, `fetchRound` and `waitForEvmnetRound`. It checks the 64-byte signature for the exact round and derives the randomness as SHA-256 of that signature. Use `@arkade-os/spellbook/evmnet-clock` for schedule calculations without loading cryptography. A persisted `EvmnetProofRecord` carries the chain hash and round. Give EVMnet and Quicknet separate storage keys.

The verifier uses the drand construction implemented in the [Arkade Heroes beacon](https://github.com/Kukks/Arkade-Heroes/tree/2085b0491125616b007b511ddabd83534e138f88/packages/beacon).

## Choosing and verifying a drand round

Select the chain from the contract policy. Commit its round before the draw. Keep the chain, round and application inputs fixed through retries and restarts. A failure to fetch or verify a proof leaves that draw unresolved.

```ts
import { drandFundingWindow, drandAdmissionWindow } from "@arkade-os/spellbook/drand-clock";
import { createDrandVerifier } from "@arkade-os/spellbook/drand";

const chain = "quicknet";
const now = Date.now();
const { round, minExpiryMs } = drandFundingWindow(chain, now, {
    leadMs: 3000, minLifetimeSeconds: 7200,
});
const window = drandAdmissionWindow(chain, round, now, { minLeadMs: 1000, maxLeadMs: 9000 });
// Check input expiry against minExpiryMs and recheck window.open at admission.
// After publication, use the round from the accepted transaction.
const verifier = createDrandVerifier(chain);
const proof = await verifier.readRound(round);
console.log(proof.randomness);
```

`drand-clock` has no pairing dependencies. Its timestamps ending in `Ms` are Unix milliseconds. The draw time `expires` is in Unix seconds. Admission includes the opening instant and excludes the cutoff. `parseDrandProofRecord` checks the transport format only. Use `verifyStoredDrandProof(chain, round, record)` on persisted data and require a verified result. A verified signature determines the randomness. If the contract mixes in a domain, ticket and index, pass those exact bytes and the verified signature to `verifier.deriveDraw`. Never switch chains on failure. The EVMnet restrictions above still apply.

## Elastic vaults with a shared LP token

Use the `ElasticBank` and `ElasticLiquidity` source bundles from the package root with an **Arkade 0.3** compiler. Their entries are `lib/beacon_elastic_bank.ark` and `lib/beacon_elastic_liquidity.ark`. Compile the bank with the sibling liquidity source. The npm 0.2 compiler used by the package's older fixtures cannot compile these sources. Pin the resulting artifacts, constructor parameters and signing mode at funding.

One treasury tracks the share supply and the number of funded slots. Its constructor binds the treasury control, share asset, reserve recipient, fees, recovery margin and **four** independent slot control IDs. Each slot needs its own application contract enforcing activation, allocation authorization, local work, settlement, renewal, return and retirement. Check the original control issuance and slot scripts before trusting a deployment. The bank does not define the application's settlement rules.

```ts
import { planElasticVault, quoteElasticScale } from "@arkade-os/spellbook/elastic-vault";

const treasury = { phase: "idle", navSats: 100_000n, supply: 100_000n, activeCount: 0 };
const slots = Array.from({ length: 4 }, () => ({ phase: "idle", navSats: 0n, ready: true }));
const plan = planElasticVault(treasury, slots, [true, true, true, true]);
if (plan.action === "scale") {
    const next = quoteElasticScale(treasury, slots[plan.lane]!, plan.amount);
    // First split leaves 80,000 sats in the treasury and 20,000 in slot zero.
    console.log(next.bankNav, next.slotNav, next.activeCount);
}
```

Give the planner independently verified heads in control order. Use `undefined` for missing slots and `ready: false` for unspendable heads. Supply the desired capacity as a boolean per slot. Each step spends the bank and at most one slot for scaling. Read fresh heads after confirmation and plan again. Work inside funded slots proceeds independently. The planner never signs or submits a transaction.

| Operation | Rule |
| --- | --- |
| Split or merge | Open a parked slot with 2,500 to 1,000,000 sats, at most half the treasury cash. Leave room to merge every slot at its cap. Merge returns an idle slot's full equity. Supply stays constant. |
| Deposit | Park all slots first. Mint at the current price after the retained deposit fee. Resulting treasury equity cannot exceed 1,000,000 sats on deposit. |
| Ordinary withdrawal | Park all slots first. Burn at full equity, up to 5,000,000 sats. The last burn waives the fee and requires all four parked controls. The five 330-sat carriers go to the configured reserve recipient. |
| Partial cash-only withdrawal | Requires explicit consent in the order. Burn against treasury cash after available merges, subject to the signed minimum. The exiting shares give up their claim on the remaining slots. |

`encodeLiquidityOrder` and `decodeLiquidityOrder` handle the 66 bytes of packet 46. To prioritize funded requests, pass `{ fees, orders, member }` as a fourth argument to `planElasticVault`. Each request carries an `order`. The member callback checks the request and returns its input value and shares, or undefined if ineligible. The planner quotes requests in order against projected cash after available merges. It skips a final redemption until it can collect all four controls. Check funding, destination, deadlines and signed terms again against the actual inputs on fill. An expired request can refund its original sats and shares.

Use `orderElasticMoves(histories, coinFor, participantsFor)` to replay verified histories from a common activation. Decode the participating lane indices from each spending transaction in `participantsFor(txid, entry)`. A missing side of a shared move aborts replay. Before using `elasticEquity(treasuryHead, slotHeads, 4)`, verify the full history and reread the unspent tips as a coherent snapshot. Counts alone cannot detect two stale reads with offsetting changes. Exclude carriers and pending stakes from each head's NAV.

### Withdraw against live game equity

`ElasticPartialBank` and `ElasticPartialLiquidity` require four compatible game contracts. Activate a fresh series with these scripts. A kind 4 withdrawal authorizes a partial fill. `quoteElasticPartialFill(fees, bank, games, order, member)` expects the four verified game positions in control order. Pass `partialFill: 1` alongside the fees when quoting the new series so that cash-only orders are rejected. The planner tries the current heads first, then checks each eligible idle refill. For a parked pool, use the ordinary liquidity quote. If the requested gross would exhaust cash, the bank chooses the largest affordable whole-sat gross that leaves one sat in treasury and burns the fewest units needed for that gross.

The transaction spends the bank, LP order and four current game controls. Output 0 retains treasury cash and at least one sat of equity. Output 1 returns the carrier, payout and every unburned share to the holder. Outputs 2 through 5 preserve each game's value, control, script and pending ticket. Game contracts must bind each 62-byte record in packet 47 to the input's ticket and round or to the empty record. Packet 34 marks this layout. A renewal must preserve both packets.

Pricing uses treasury cash plus all four game balances, excluding control carriers and player stakes. Gains and losses enter NAV on settlement. A published draw may already reveal a pending gain or loss. The quote is book value at the spend, with outstanding exposure staying with the remaining LPs. Anyone changing a game head invalidates the snapshot. Re-read all five heads and quote again. Respect the signed minimum for the fraction burned and keep the original deadline. Unfilled shares return to the wallet and need a new request to redeem later.

A final burn produces no successor entries. If the last tips are spent, fetch the terminal transaction separately. Verify that it consumes the treasury and all four parked controls, burns the entire outstanding supply and pays the committed destinations before recording closure. Keep the pool unavailable for quotes while the final spend is unknown.

Before signing a member, wager order or liquidity request call `assertRefundableFunding(Extension.fromTx(built.arkTx).getAssetPacket(), vout, shares)` from `@arkade-os/spellbook/funding`. Use `undefined` for plain sats and the expected asset ID and amount for shares. The refund leaves inspect packet 0 for the entire funding transaction. Even an unrelated sibling asset output makes a plain refund ineligible. Use dedicated plain funding transactions.

## Token vault and batches

| Import | Purpose |
| --- | --- |
| `lib/token_vault.ark` | `TokenVault` is an abstract vault with owner-authorized subscriptions and redemptions. It retains both fees for shareholders. |
| `lib/beacon_batch.ark` | `BeaconBatch` extends the vault with helpers for control-asset continuity, zero-value tails and pending packet preservation. |
| `contracts/beacon_member.ark` | `BeaconMember` stages a wallet contribution or share lot. A signed digest authorizes the transition or refund. |
| `contracts/beacon_order.ark` | `BeaconOrder` stages a deadline-bound order. The control input must accept the identical ticket or the committed recipient can receive a refund after expiry. |

Prefix these imports with `@arkade-os/spellbook/`. The Quicknet library and the two concrete contracts compile with Arkade 0.2 and 0.3. Inheritance requires **Arkade 0.3**. Compile the two base classes through a concrete application contract with a compatible compiler. A derived vault must constrain every asset and output of each additional transition. Use `requireRenewal` before `preserveBatch(this.activeInputIndex)`. Pin the operator signing mode and original artifact set for every funded address.

Packet 32 holds outstanding integer share units. Packets 33 and 34 are reserved. Packet 35 is idle (00) or funded (01). Funded vaults preserve ordered tickets and round in packets 36 and 37. Member packets 42 and 43 bind the owner key and payout. Order packet 44 has 32 Taproot program bytes, four stake bytes, one application code, five expiry bytes and 16 identifier bytes. Numbers are little-endian. The member signature tags retain the original `coinflip/fresh-input/` protocol namespace for byte compatibility. The vault enforces a 330-sat carrier, NAV up to 1,000,000 sats, supply up to 1,000,000,000,000 units, and a 1,000-basis-point ceiling on each fee.

## Off-chain helpers

Each helper is available as an independent ES module or CommonJS import. These modules do not import the wallet, casino server, or UI.

```ts
import { quoteVaultDeposit, quoteVaultWithdrawal } from "@arkade-os/spellbook/token-vault";
import { quoteFixedOdds, maxFixedOddsStake } from "@arkade-os/spellbook/odds";
import { selectFunding } from "@arkade-os/spellbook/funding";

const deposit = quoteVaultDeposit(100_000n, 100_000_000_000n, 10_000n, 50);
const exit = quoteVaultWithdrawal(deposit.nextNavSats, deposit.nextSupply, deposit.mintedShares, 75);
const odds = { outcomes: 8, wins: 1, edgeBps: 100 };
const payout = quoteFixedOdds(500, odds);
const limit = maxFixedOddsStake(odds, 20_000, 900_000);
const inputs = selectFunding([{ value: 1000 }], 500, { maxInputs: 8, minChange: 330 });
```

### Estimating a share position

Pass `quoteVaultPosition` the settled vault NAV, excluding pending stakes and the control carrier. It returns ownership in parts per million and the gross value at the current share price. It also estimates fees and proceeds by redeeming each lot in the given order, applying integer rounding each time and waiving the fee on the last share burn. The estimate assumes no intervening activity and covers pool fees only. Callers check transaction fees, spendability and maturity separately.

```ts
import { quoteVaultDeposit, quoteVaultPosition } from "@arkade-os/spellbook/token-vault";

const first = quoteVaultDeposit(600_000n, 600_000_000_000n, 20_000n, 50);
const second = quoteVaultDeposit(first.nextNavSats, first.nextSupply, 10_000n, 50);
const position = quoteVaultPosition(second.nextNavSats, second.nextSupply, [
    { shares: second.mintedShares, costSats: 10_000n },
    { shares: first.mintedShares, costSats: 20_000n },
], 75);
// position.payoutSats === 29_632n and position.pnlSats === -368n
```

Omit `costSats` for any lot with unknown acquisition cost, such as a transfer with missing purchase history. The total cost and profit or loss remain undefined in that case. If any lot rounds down to zero proceeds, the fee and payout estimates for the full position remain undefined.

### Reading vault activity

Use `traceVaultLineage(coins, seed, head)` to order indexed control outputs from the bootstrap transaction through a requested head. Pre-filter to the vault's control output, with one output per transaction. Offchain links use `arkTxId`, while renewal links use the predecessor's `settledBy` commitment and the same output value. Verify each transaction and continuation separately, and check independently that the requested head is current when freshness matters.

After verifying the transactions and checkpoints, use `const pin = pinVaultLineage(chain)` to retain the version 1 identity of the verified prefix in memory. On each new read, trace the latest index response first. `pin.matchesPrefix(nextChain)` checks the same transaction IDs, amounts and incoming spends or renewal commitments. The previous tip can acquire a new successor. A match permits reuse of previously verified states only under the same network, provider, script and policy. Always verify new transactions, check expiry and unspent state again and reconcile the displayed report. A pin alone cannot prove transaction validity or freshness.

Pass `summarizeVaultActivity(states, fees)` from `@arkade-os/spellbook/token-vault` a complete sequence of verified consecutive vault positions, starting with the idle bootstrap. Each position has bigint `navSats`, `supply` and `lockedStakeSats`. NAV excludes the control carrier and stakes in a funded batch. Use zero locked stake for idle positions.

The summary reports initial capital, gross deposits, net withdrawals, fees retained in the vault, and realized game profit or loss. The stake and payout totals count settled batches. Fees already enter NAV through gross deposits and net withdrawals, so add only game profit or loss when reconciling those flows to current equity. An identical consecutive state records a renewal. The helper validates the arithmetic and assumes callers have already verified transaction identity, ancestry, and contract rules for each position.

For a remote summary, first match its transaction ID to the active vault output. Convert each decimal amount to bigint and call `assertVaultActivityTotals(totals, navSats)` from the same entry point. It checks the signed game result against settled stakes and payouts, then reconciles equity without adding fees or pending stakes twice. These aggregate checks cannot establish transaction ancestry, the individual fees or the locked amount.

Use `vaultSharePerformance(opening, current, unitsPerShare)` from the same entry point to display share values and their change. Pass verified NAV and supply from the opening and active vault outputs, and the number of base units in one displayed share. The relative change follows equity per share, so a proportional deposit leaves it unchanged. It measures the vault share's performance from opening and does not account for an individual holder's entry price or redemption fee.

### Finding feasible odds and equity

Use `fixedOddsEquityRange` to find the inclusive equity bounds for a ticket. The lower bound covers the ticket's reserve at the given exposure rate in basis points. The upper bound leaves room for the incoming stake below the maximum equity. Use `minFixedOddsWins` to pick the highest-paying odds that fit a fixed stake, reserve budget and remaining capacity. Both return `undefined` when no safe whole-sat payout exceeds the stake under those constraints.

```ts
import { fixedOddsEquityRange, minFixedOddsWins } from "@arkade-os/spellbook/odds";

const terms = { outcomes: 37, edgeBps: 100 };
const range = fixedOddsEquityRange(500, { ...terms, wins: 1 }, 2000, 100_000);
// { minEquitySats: 89_075, maxEquitySats: 99_500 }
const wins = minFixedOddsWins(500, terms, 10_000, 50_000);
// 2
```

### Selecting a batch

Pass `selectWagerBatch` a queue in priority order, with a unique funding ID, the amount deposited by each order and the full liability calculated from its terms. Filter invalid, stale or unfunded entries first. The helper keeps the oldest individually eligible order, returns original objects in queue order and enforces both limits in whole sats.

```ts
import { quoteFixedOdds, selectWagerBatch } from "@arkade-os/spellbook/odds";

const queue = [700, 1200, 800, 900].map((stakeSats, index) => {
    const terms = { outcomes: index === 1 ? 8 : 2, wins: 1, edgeBps: 100 };
    return { id: String(index), stakeSats, ...quoteFixedOdds(stakeSats, terms) };
});
const selected = selectWagerBatch(queue, {
    maxOrders: 3, capacitySats: 3000, exposureSats: 9500,
});
// IDs 0, 2 and 3. Keep order 1 queued for the next turn.
```

A full queue-order pass returns immediately if it fills the slots. Otherwise the helper searches up to the first 16 individually eligible entries for the largest feasible batch containing the oldest. Equal-size choices favor earlier positions. It fills any gaps from the remaining queue and keeps the original queue-order pass if that pass admits at least as many orders. This bounds search work for long queues without guaranteeing a global optimum beyond the first 16. The application must recheck the selected amounts, funding and deadlines at admission.

For a long queue, supply lazy pages from the same globally ordered snapshot. The paged selector returns the same objects as the array selector for a valid queue. It validates each page it consumes, tracks the IDs it has seen, and closes the iterator once the simple queue-order pass fills every slot. A full optimized group alone cannot stop the scan. A later order might let an earlier, higher-priority offer join a full group.

```ts
import { selectWagerBatchFromPages } from "@arkade-os/spellbook/odds";

async function* pages() {
    yield queue.slice(0, 2);
    yield queue.slice(2);
}
const chosen = await selectWagerBatchFromPages(pages(), {
    maxOrders: 3, capacitySats: 3000, exposureSats: 9500,
});
```

Only fetched pages are checked for invalid or duplicate offers. Recheck deadlines and spendability before submitting a transaction. If an order expired during a slow scan, refresh the queue.

Use `summarizeWagerBatch(selected, limits)` with trusted gross payout quotes to report the stake total and payout if every ticket wins. Maximum pool loss is that payout minus the stakes. The admission reserve sums the greater of each ticket's stake or its net win. The helper checks the slot, stake and reserve limits. Applications still need to verify admission and settlement proofs.

### Order and renewal helpers

Use `encodeBeaconBatch` and `decodeBeaconBatch` with the application's maximum number of tickets. The application supplies valid selections, spendable inputs, minimum amounts, capacities and risk limits. The quotes do not authorize a spend.

Use `identifyBeaconAdmission` to locate an indexed order in a funded batch before settlement.

```ts
import { decodeBeaconBatch, identifyBeaconAdmission } from "@arkade-os/spellbook/beacon-order";

const committedTickets = decodeBeaconBatch(batchBytes, 6);
const { slot, stakeSats, code } = identifyBeaconAdmission(
    committedTickets, orderTicketBytes, orderTxidBytes, orderScript, checkpointsInSlotOrder,
);
```

Verify the indexed admission and match each checkpoint transaction ID to its admission input before passing those checkpoints in slot order. Use the same transaction ID byte order as the parsed checkpoint inputs. The helper checks each checkpoint's order outpoint, script and stake, and matches the original ticket to the slot that spent its outpoint. It throws for missing, ambiguous or inconsistent evidence. Proof and payout verification remain separate.

Use the same committed slot order and verified payouts to build a settlement or check indexed outputs.

```ts
import { assertBeaconSettlement, planBeaconSettlement } from "@arkade-os/spellbook/beacon-order";

const funded = { script: vaultScript, amount: fundedSats };
const slots = committedTickets.map((ticket, i) => ({ ticket, payoutSats: verifiedPayouts[i] }));
const planned = planBeaconSettlement(funded, slots, 6);
assertBeaconSettlement(funded, slots, 6, indexedValueOutputs);
```

Amounts are bigint satoshis. The first output retains the funded script and the funded amount after payouts. Each positive payout has its own output to the script committed in the ticket. The assertion checks the exact count, script, amount and position of those outputs. Verify the proof, application rules, transaction inputs and any trailing metadata separately. Pass only the continuation and payout outputs to the assertion.

Use `createTxidBatchReader` for vault history, receipts or other transaction lookups against one network and provider. The standalone `txid-reader` export requires no game or wallet code.

```ts
import { createTxidBatchReader } from "@arkade-os/spellbook/txid-reader";

const read = createTxidBatchReader(fetchIndexedTransactions, (tx) => tx.id, 12, 4);
const transactions = await Promise.all(orderIds.map(read));
const [genesis, activation] = await read.requireAll([genesisId, activationId]);
```

Lookups queued before the next microtask share requests of up to the supplied batch size, which must be between 1 and 100. The fourth argument limits simultaneous provider calls across all lookups through this reader. It defaults to four and accepts integers from 1 to 16. Queued IDs are served in arrival order as earlier requests finish. A slow request occupies one slot. Failed requests release their slots and leave other batches independent. Pass lowercase 64-character hex IDs. Results are matched by ID. Missing rows yield `undefined`. A duplicate or unrequested row rejects the affected batch. Concurrent lookups of the same ID share a read. Calling the reader again after it completes fetches fresh data, including after a missing result or an error. Verify transaction inclusion and spent state in your receipt logic.

For proofs that require every transaction, use `read.requireAll(ids)`. It snapshots and validates the entire list before requesting anything. IDs must be distinct. Rows come back in the requested order, even when the provider reverses them. Each window contains up to the batch size times the concurrency limit. A missing row or failed request rejects the operation before it queues the next window. No partial result is returned. A second call reads fresh data once outstanding requests have completed.

For one read-only verification, `withTxidPrefetch` can start required lookups alongside independent work. The callback starts immediately. Its lookup reuses the selected rows across awaits and sends other IDs through the same reader. Up to 100 distinct IDs are allowed. A failed or missing required row rejects the whole check, even if the callback did not use that row. Keep side effects outside the callback.

```ts
import { withTxidPrefetch } from "@arkade-os/spellbook/txid-reader";

const result = await withTxidPrefetch(read, [orderId, headId], async (lookup) => {
    const order = await lookup(orderId);
    const admissionId = await findIndexedSpend(order);
    return verifyAdmission(order, await lookup(admissionId));
});
```

Derive the spend from the index. The head ID is only a prediction of which transaction that spend will name. The lookup shares the head row only if the IDs match. Start a new check for each provider, authorization context and observation of mutable state. A transaction ID alone cannot establish the latest spent status or authenticate PSBT metadata. The retained set is cleared on exit.

The `renewal` subpath provides `buildExecutorRenewalTemplate` for a zero-fee `renew` leaf that preserves the script, assets, amount and specified packets. Use a packet guard for state-dependent packet sets and verify both operator identity and the returned registration before relying on an Executor. A template alone provides no uptime guarantee.

Use `renewalSchedule({ expiresAt, expiresAtHeight, beforeExpirySeconds, fallbackDelaySeconds })` with the expiry of a specific indexed output. For time-based expiry, it returns `expiresAt`, `opensAt` and `fallbackAt` in Unix milliseconds. Pass the renewal lead time and the delay from opening to fallback in whole seconds. A height-based expiry returns only the height. Missing, invalid or conflicting expiry values produce `kind: "unknown"`. Invalid policy values throw a `RangeError`. A schedule describes when renewal is eligible and when fallback can begin. Confirm actual renewal through the indexed successor.

An operator can register a set of watches through the SDK providers. Each network request, including the operator identity check, has a ten-second deadline. Pass `signal: AbortSignal.timeout(45_000)` in the first argument of `registerExecutorRenewals` to limit the entire attempt to 45 seconds. A timeout ends the caller's wait and prevents subsequent writes. Earlier requests may already have reached the server. Retry the full idempotent set and only report registration after checking every returned delegation. Bind the contract locally and use the network and x-only key from the Arkade connection you already trust.

```ts
import { RestExecutorProvider } from "@arkade-os/sdk";
import { registerExecutorRenewals } from "@arkade-os/spellbook/renewal";

const network = client.network.name;
if (!network) throw new Error("Cannot register renewal watches on an unidentified network");
const watches = await registerExecutorRenewals(
    {
        network,
        operatorKey: client.operatorKey,
        registry: new RestExecutorProvider(adminUrl),
        executor: new RestExecutorProvider(publicUrl),
    },
    {
        subscription: {
            artifact: subscriptionArtifact,
            contract: subscription,
            beforeExpirySeconds: 7200,
            packetTypes: [40, 41],
        },
    },
);
console.log(watches.subscription.id);
```

Use the same provider instance for a combined endpoint. Both endpoints must report the expected network and operator before any uploads. Reusing the same artifact object for multiple watches uploads it once per call. Each returned watch matches a single input, script, address and active template. Registration requests a permanent delegation. It can partially succeed, so retry the entire set on failure and monitor actual renewed outputs separately. Keep registry access on the server.

Use `traceRenewalChain(original, history, verifyContinuation)` to find the current output of a staged contract. Supply the complete indexed history for its script and a callback that checks each output and its application packets against the original commitment. The helper filters by settlement batch, script, amount and assets, rejects ambiguous chains and cycles, and stops on an ordinary spend. If it returns `undefined`, keep the journal and refresh the index. Never infer a refund or spendable balance from a missing continuation.

When indexing a settled contract from its latest output, call `traceRenewalOrigin(latest, history, isRenewal, verifyPredecessor)`. It returns the original action before any proof renewals. Supply a function that identifies proof inputs from the decoded transaction and a verifier for the predecessor's committed state. A batch commitment alone cannot establish that the transaction was a renewal. The helper accepts an original preconfirmed action, ignores ordinary Ark spends as predecessors, and preserves the same missing, ambiguous and cyclic history behavior as forward traversal.

```ts
import { traceRenewalChain, traceRenewalOrigin } from "@arkade-os/spellbook/renewal";

// The app derives verifiedParent from a proof binding this specific output
// to the spent outpoint. Leave it absent if that binding is unavailable.
const continues = (next: StagedCoin, prev: StagedCoin) =>
    next.verifiedParent?.txid === prev.txid &&
    next.verifiedParent.vout === prev.vout &&
    next.packetHex === prev.packetHex;
const latest = await traceRenewalChain(staged, history, continues);
if (latest) {
    const original = await traceRenewalOrigin(
        latest, history, coin => coin.hasProofInput, (prev, next) => continues(next, prev),
    );
    if (original) console.log(original.txid, original.vout);
}
```

Both functions index the supplied snapshot once by settlement commitment. Two outputs can have the same script, value, assets and packet in one batch. Even a single visible match can be unrelated if the index is incomplete. Require proof of the specific link in both directions. Reuse an already verified origin when replaying a receipt from the original action.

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

In CI, compare the recompiled `codeHash` with the committed one to catch artifact drift. The compiler includes an `updatedAt` timestamp, which Spellbook removes before committing its artifacts. To verify address stability, pin the signing mode and compare the derived `pkScript` against a known fixture using the same constructor inputs and keys.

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
