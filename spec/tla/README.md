# Solver quote failover

`SolverFailover.tla` checks one quote request over two candidates with two concurrent accept callers. Requests and delayed responses are separate events; timeout/refusal closes an attempt, and only preparation may advance. Returning a quote fixes its solver before acceptance. Acceptance reads storage, persists a record, then submits funding. An error before submission or a lost response afterwards leaves acceptance bound to that record. Duplicate acceptance reuses the record under serialization.

```mermaid
stateDiagram-v2
    [*] --> Preparing
    Preparing --> Pending: start isolated attempt
    Pending --> Preparing: candidate failure; close; next exists
    Pending --> Exhausted: candidate failure; no next
    Pending --> Quoted: current live response; close attempt
    Preparing --> Preparing: ignore stale response
    Quoted --> Returned: return pinned quote
    Returned --> Accepting: accept pinned preparation
    Accepting --> Persisted: serialized read then durable write
    Persisted --> Funded: submit using durable identity
    Persisted --> Uncertain: pre-submit error
    Funded --> Uncertain: lost acknowledgement
    Funded --> Done: acknowledgement
    Uncertain --> Accepting: same quote and durable record
    Accepting --> Done: duplicate reuses durable record
    Preparing --> Disposed: cancel; close; never advance
    Pending --> Disposed: cancel; close; ignore late response
    Quoted --> Disposed: dispose
    Returned --> Disposed: dispose before acceptance
```

Invariants: `NoDoubleFunding`, `AcceptedSolverPinned`, `StaleResponseCannotWin`, `NoFailoverAfterAccept`, `DisposalClosesAttempts`, and `TypeOK`. Four separate configurations remove preparation pinning, stale-response filtering, the post-accept retry fence, or accept serialization. Each must violate its named invariant. `_Sim.cfg` expands to four candidates.

Using the `tla-model` skill CLI (set `JAVA` to a Java 11+ executable when needed):

```text
node <skill>/scripts/tla.mjs check spec/tla/SolverFailover --coverage --workers 1
node <skill>/scripts/tla.mjs sweep spec/tla
node <skill>/scripts/tla.mjs sim spec/tla/SolverFailover --cfg SolverFailover_Sim.cfg --num 20000 --depth 100 --seed 20261109
node <skill>/scripts/tla.mjs trace spec/tla/SolverFailover --cfg SolverFailover_Stale.cfg
```

The model abstracts prices, amounts, signatures, chain finality, storage implementation, cross-process coordination, TTLs, and transport internals. `wire` permits delayed responses and models a lost response by omitting delivery. `FailAttempt` represents only candidate-local failures; invalid caller input and policy/storage errors must terminate instead. Disposal represents cancellation before acceptance. Terminal states may stutter; no liveness property is claimed.

`Reuse` abstracts reconciliation/recovery within an existing durable identity; it does not prove that backend submission itself is idempotent. Record IDs represent independently created acceptance executions for the same quote ID, making the missing-serialization mutant detect two funded executions. Production concurrency beyond the existing per-quote serialization remains outside this model. Header anchors identify the code guards that tests must exercise.

# Vault composition and claims

`VaultTransitions` follows two workers through one spend each. Control 0 is the treasury. Workers can spend a slot alone, move capital between the treasury and one slot, or retire every control. Each control denotes a verified asset and its script. A worker ID stands for a distinct transaction ID. `chain` tracks actual spends and `head` tracks the last complete view published by the indexer adapter. The modeled retirement policy consumes all controls. `composeVaultTransitions` requires an explicit retirement set and leaves permission to the caller's policy.

```mermaid
stateDiagram-v2
    [*] --> Read
    Read --> Reserved: available and current
    Read --> Refused: stale or conflicting
    Reserved --> Refused: cancel
    Reserved --> Submitted: persist before broadcast
    Submitted --> Unknown: lost acknowledgement
    Submitted --> Confirmed: complete indexed spend
    Unknown --> Confirmed: complete indexed spend
    Submitted --> Refused: definitive rejection
    Unknown --> Refused: definitive rejection
```

A stale read or overlapping reservation cannot spend an input twice. An unrelated reserved spend can still submit while a result is unknown. A transaction that moves two controls becomes visible only after both are accounted for. The model assumes callers persist reservations, pass independently decoded participants and reconcile the exact submission. The functions of [`@arkade-os/vault`](../../packages/vault/) do not supply storage, chain evidence or a cross-process lock. Duplicate receipts and incomplete reads stutter. Weak fairness assumes each worker eventually gets service and definitive evidence. Withholding that evidence in `VaultTransitions_Offline.cfg` breaks eventual finality.

`VaultClaims` checks a single request against 40 starting scenarios with ten outstanding units. It checks floor division and ceiling fees using integer inequalities. The models separate transition ordering from claims arithmetic.

```mermaid
stateDiagram-v2
    [*] --> Pending
    Pending --> Pending: renew with original deadline
    Pending --> Pending: slot settles or window opens
    Pending --> Filled: current terms and signed minimum
    Pending --> Refunded: unfilled order expires
    Pending --> Refused: invalid immediate quote
```

| Policy | What TLC checks |
| --- | --- |
| Deposits and burns against a balance that is partly locked | A locked slot can stay locked indefinitely. Only an explicit partial cash-only burn can fill then. Normal orders wait for idle equity or refund at expiry. A final burn takes the idle balance without a fee. |
| Frozen recovery with senior claims | Senior claims are capped by pro rata backing. Capital receives the positive residual and can recover zero. The model starts after refunds with a single normalized unit of account. |
| Redemption window at an issuer's price | An open window and enough reserve cash are both necessary. The issuer's NAV determines the price. A positive burn that would pay zero is refused. |

Fair service includes time advancing and a refund being submitted when due. It does not imply a fill, an available oracle or independent recovery during an operator outage. These bounded models omit proof and signature verification, mixed-asset rounding, issuer price correctness, funding limits, actual storage and transport.

## Fee-free redemption queue

`VaultRedemptions` models one pass of `planVaultRedemptions` over two distinct orders with verified total NAV, liquid cash and funded shares within supply. It reprices each fill against the previous projected balances. A full burn takes priority when its rounded payout fits. Otherwise a consenting holder may redeem up to `floor(cash × supply / NAV)` shares at the full portfolio price. From that limit the planner computes the gross whole-sat payment, then burns the fewest units that produce it. The `Overburn` variant catches a planner that takes additional shares for the same payment. The prorated minimum rounds up. All unburned shares go straight back to their owner. Selling those shares again requires another order.

```mermaid
stateDiagram-v2
    [*] --> Inspect
    Inspect --> Refund: expired
    Inspect --> Wait: no acceptable payout
    Inspect --> Fill: positive payout meets minimum
    Refund --> Advance: return all shares
    Wait --> Advance: leave original order unspent
    Fill --> Advance: burn matched shares and return change
    Advance --> Inspect: next order
    Advance --> [*]: queue scanned
```

Weak fairness of the scan ensures that a blocked first order cannot stop an eligible second order. The model checks one decision per order, cash, NAV and supply conservation, holder consent and owner share balances. It assumes the adapter binds each unique order ID to the correct outpoint and owner. Duplicate delivery stutters. A planner decision still needs an authenticated atomic spend. The cash-only burn in `VaultClaims` instead prices the entire requested burn against liquid cash.

## Running the checks

Run with TLC 1.7.4 from the repository root using the same CLI as above. Each negative configuration selects one missing check and names its expected failure. The simulation configurations use four workers, four orders or a longer deadline.

```text
node <skill>/scripts/tla.mjs check spec/tla/VaultTransitions --workers 2 --coverage
node <skill>/scripts/tla.mjs check spec/tla/VaultClaims --workers 2 --coverage
node <skill>/scripts/tla.mjs check spec/tla/VaultRedemptions --workers 2 --coverage
node <skill>/scripts/tla.mjs sweep spec/tla
node <skill>/scripts/tla.mjs sim spec/tla/VaultTransitions --cfg VaultTransitions_Sim.cfg --num 20000 --depth 100 --seed 20261217
node <skill>/scripts/tla.mjs sim spec/tla/VaultClaims --cfg VaultClaims_Sim.cfg --num 20000 --depth 100 --seed 20261217
node <skill>/scripts/tla.mjs sim spec/tla/VaultRedemptions --cfg VaultRedemptions_Sim.cfg --num 20000 --depth 100 --seed 20261217
```

With a standalone JAR, change to `spec/tla` and run `java -cp /path/to/tla2tools.jar tlc2.TLC -workers 2 -coverage 1 VaultTransitions`. Substitute `VaultClaims` or `VaultRedemptions` for the other models. Add `-config VaultTransitions_Partial.cfg` before `VaultTransitions` to reproduce an incomplete replay.
