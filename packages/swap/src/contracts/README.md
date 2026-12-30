# Swap contracts

`unified-htlc.ark` is the swap HTLC for new lockups: `receiverScript` and `senderScript` commit to a full `ScriptPubKey`, `nonInteractive*` leaves come first, `unilateral*` leaves come last, and a non-interactive claim or refund that carries an Arkade asset packet must use one non-fresh group with zero supply delta. Collaborative and unilateral leaves do not run that check. `unified_claim.json` and `unified_onchain_claim.json` are the matching Executor claim templates. The Taproot-only `unified-htlc-v1` artifact stays in `@arkade-os/sdk`. Recompile with `@arkade-os/compiler` 0.3.1:

```sh
arkadec --deny warnings unified-htlc.ark -o unified-htlc.json
```

`asset-swap-directed-nonce.ark` and `sats-swap-directed-nonce.ark` are the directed asset swaps:
only `taker`, the key of the solver that quoted the swap, can complete a funded deposit through
`fulfill`. Each declares a `fulfill` tapscript that replaces the leaf the compiler would otherwise
synthesize for `fulfill`, and binds a 32-byte RFQ commitment into it. With optimized `arkadec`
0.1.1, its self-comparison compiles to a nonce push and drop. Distinct RFQs get distinct addresses
even when they pay the same amount to the same receiver.

Contract version `asset-swap-directed-nonce-v2` reads both artifacts with
`{ singleOperatorKey: true }`. Its `fulfill` takes `takerSig` and a single co-signature from arkd
on the operator key tweaked by `fulfill`; `cancel` takes `userSig` and the operator key. No
emulator key enters either leaf, so the address does not depend on one. The removed
`asset-swap-directed-nonce` read the same artifacts with an emulator key in `fulfill`, so its
deposits sit at different addresses.

Regenerate the artifacts from this directory with `arkadec` 0.1.1, built from compiler
commit `bec2d5a79157d6af4e0041a35b89880a1d683240`.

```sh
arkadec --deny warnings asset-swap-directed-nonce.ark -o asset-swap-directed-nonce.json
arkadec --deny warnings sats-swap-directed-nonce.ark -o sats-swap-directed-nonce.json
```

## 1. The coin the person sends

```mermaid
flowchart LR
  user["user<br/>the maker"] --> fund["fund<br/>a send to the directed address"]
  fund --> deposit["deposit at the quoted address<br/>carrier 330<br/>pot above it<br/>SatsSwap: plus the asset sold"]
```

The deposit is the coin the swap tracks. `fulfill` never inspects it.

## 2. The direct send

```mermaid
flowchart LR
  sender["anyone"] --> sent["direct send<br/>to the same directed address"]
  sent --> second["second coin<br/>same address<br/>not the deposit"]
  deposit["the deposit"] --> spend["fulfill or cancel"]
  spend --> position["the deposit is spent<br/>the swap moves"]
```

A direct send creates a second coin beside the deposit. Only a spend of the deposit moves the swap.

## 3. The rejected transaction

```mermaid
flowchart TB
  subgraph accepted["accepted: the taker fills"]
    direction LR
    d1["input 0: deposit"] --> f1["fulfill<br/>takerSig, operatorSig"]
    t1["inputs 1..n: taker's coins"] --> f1
    f1 --> r1["output 0: receiver<br/>AssetSwap: asset ≥ amount<br/>SatsSwap: value ≥ amount"]
    f1 --> c1["taker's change<br/>unconstrained"]
  end
  subgraph rejected["rejected: a stranger fills"]
    direction LR
    d2["input 0: deposit"] --> f2["fulfill: REJECTED<br/>checkMultisig([taker, tweak(operator, fulfill)], …)<br/>no takerSig"]
    s2["inputs 1..n: stranger's coins"] --> f2
    f2 --> r2["output 0: receiver<br/>the same payment"]
    f2 --> c2["stranger's change<br/>unconstrained"]
  end
  accepted ~~~ rejected
```

The stranger pays the receiver exactly as the taker does, so the covenant passes. The spend fails
only on the leaf's missing `takerSig`.

## 4. Who signs

```mermaid
flowchart LR
  subgraph signs["who signs"]
    fk["fulfill<br/>taker + operator:fulfill"]
    ck["cancel<br/>user + operator"]
  end
  subgraph builds["who can build"]
    fb["fulfill<br/>only the taker starts it;<br/>arkd co-signs"]
    cb["cancel<br/>only the user starts it;<br/>arkd co-signs (2-of-2)"]
  end
  signs ~~~ builds
```

A `require` is not authorization: it checks the transaction, not who may move the coins.

**Enforced:** output *i*, at the deposit's input index, pays the v1 program `receiver` at least
`amount` (units of `assetTxid`/`assetGroupIndex`, or sats); `fulfill` needs `taker` and the
operator key tweaked by `fulfill`; `cancel` needs `user` and the operator.

**Not claimed:** the quote's price, the solver's liveness (`cancel`, and the `exit` leaf that
`withExitClosure` appends, return the deposit without it), any output other than *i*, and partial
fills, which are unspecified for the directed versions.
