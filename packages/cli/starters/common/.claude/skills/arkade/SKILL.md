---
name: arkade
description: Write and test Arkade Language (.ark) contracts and libraries in this project. Use when adding or changing a contract, a library, a template or their tests, or when you need the language's built-in functions.
---

# Writing Arkade contracts

## Read the reference, don't recall it

`npx arkade builtins` prints the installed compiler's reference as JSON: every built-in function with its parameters, result and whether it is tapscript only, and every `tx`/`this` member (outputs, inputs, assets, packets, proof fields). The language changes between compiler versions; check a function there before you use it. Then compile: `npx arkade build` stops on an error, and prints each warning as `<file>:<line>:<column>: warning <lint> <message>` but still writes the artifact, so read its output.

## The shape of a contract

```solidity
pragma arkade ^0.2.0;

// The owner may move the coin only to payee, in full, or leave alone on chain after the exit delay.
contract PinnedPayout(pubkey owner, bytes32 payee) {
  // Arkade Script: the operator runs it and co-signs only when it passes.
  function pay() {
    int i = this.activeInputIndex;
    let paid = tx.outputs[i].script;
    require(paid.version == 1, "taproot output");
    require(paid.program == payee, "payee");
    require(tx.outputs[i].value >= tx.input.current.value, "full value");
  }

  // Its leaf: the owner signs, and the operator signs with its key tweaked by pay's Arkade Script.
  function pay(signature ownerSig, signature operatorSig) tapscript {
    require(checkMultisig([owner, tweak(operator, pay)], [ownerSig, operatorSig]));
  }

  // The unilateral exit: no operator key, and at least the operator's exit delay.
  function exit(signature ownerSig) tapscript {
    require(older(operatorExitDelay));
    require(checkSig(ownerSig, owner));
  }
}
```

- A function without a modifier is Arkade Script: it can introspect the spending transaction (`tx.outputs[i].script`, `.value`, `.assets`, `tx.input.current`, packets), and the operator, or the emulator where the network has one, runs it before it co-signs.
- A `tapscript` function is a plain Bitcoin Script leaf. An Arkade Script function and the tapscript of the same name form one spend group: the leaf decides who signs, and `tweak(operator, fn)` makes the operator's signature depend on `fn`'s Arkade Script passing. Without such a leaf the compiler adds one that only the operator signs, so nothing but the Arkade Script guards the path: write the leaf.
- `operator` is the operator's key and `operatorExitDelay` its unilateral exit delay; the SDK fills both in when it derives the address, so they are not constructor params.
- `private function name(...) type { ... }` is a helper that inlines into its callers. `library Name { function f(...) { ... } }` in `lib/` is imported with `import { Name } from "<package>/lib/<file>.ark";` and called as `Name.f(...)`.
- Every parameter must be read, and every path must `require` something.

## Rules for contracts that hold funds

- Every path that needs the operator has a unilateral exit for each party it serves: a `tapscript` function with `older(...)` of at least `operatorExitDelay` and no operator key. Where the design cannot give one (a pool's shared coin), the contract says so in a comment: who can block or take the funds, and how a member gets out.
- A covenant pins both the output's script (`.version` and `.program`) and its value, and its assets when the coin carries any. Index the output by `this.activeInputIndex`, so two coins of the contract spent together cannot share one output.
- Time: in Arkade Script use `checkTime(t)`, the operator's clock; the operator rebuilds off-chain spends with nLockTime 0, so `tx.locktime` means nothing there and the compiler refuses it (the `offchain-locktime` lint, an error). In a `tapscript` use `after(...)` (absolute) and `older(...)` (relative), with `blocks(n)` or `seconds(n)` to state the unit.
- A coin off chain expires with its batch. A timelock longer than that works only if the coin is renewed in time, by its owner or by an executor through a delegation (`proof`) template.
- State carried in a packet, as the stateful starter's `Counter` carries its count, must survive a renewal too: the renew covenant requires `tx.packet(T) == tx.inputs[this.activeInputIndex].packet(T)`, and its `proof` template copies the packet (`{"type": T, "action": "copy", "from": "<input>"}`). The state then reaches the new coin only because arkd (v0.9.27) copies a renewal's packets into the batch transaction that makes it; on an operator that does not, the new coin has no packet, and only a path that reads none, such as the unilateral exit, can spend it.
- No `@allow(...)` to silence a warning about security: fix the contract. It compiles with no diagnostics. One exception, until compiler 0.3: compiler 0.2.0 reports `unsigned-spend-path` on a delegated `renew` leaf, which only the operator signs so that an executor can renew the coin while nobody is online. That warning is expected, so don't "fix" it; compiler 0.3 drops the lint.

## Artifacts and templates

`npx arkade build` writes the artifacts; commit them, and load them at runtime with `programFromArtifact`, never `compile()`. In an app, `templates/<Contract>/<fn>.json` holds one `template/v1` document per function: `virtual` for an off-chain spend, `onchain` for an exit spent after `arkade unroll`, `proof` for the renewal an executor runs. Each names its contract as `{"artifact": "<id>"}`, which `arkade build` keeps up to date.

## Tests

- Isolated (`npx arkade test`, no network): compile each contract and compare its `codeHash` with the committed artifact; derive addresses from the artifact with `programFromArtifact`; build spends from a fixture coin with `@arkade-os/sdk/template`.
- End to end (`npx arkade test --e2e`, the local stack): exercise every function, unilateral exits included: `arkade unroll`, `mine(n)` past the delay, then spend the exit. `fund(address, sats)` and `mine(n)` from `@arkade-os/cli` drive the stack; an app's tests run `arkade deploy`, `call`, `sign` and `submit` as a user would. A refused spend rejects with `name: "INVALID_ARK_PSBT"`.
- An unroll puts every off-chain transaction between the coin and its batch on chain, and with them every other coin those transactions paid. On the local stack, pay a coin you will unroll straight out of a batch (`wallet.settle` with the contract's address as an output, as the library starter's e2e test does); one paid from the faucet or a dev account's coins takes the faucet and the other accounts down with it until `npx arkade node reset`.
- Keys come from a wallet (`getNextSigningDescriptor()`, `signerForDescriptor()`), or from the regtest accounts `dev:dev0` to `dev:dev9`. Never a random private key.
- On the default regtest profile a coin lives about 8.5 minutes: fund each test fresh, and `npx arkade node reset` when funding fails.
