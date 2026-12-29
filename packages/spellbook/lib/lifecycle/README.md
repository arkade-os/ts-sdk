# Lifecycle

Spells that give a contract a lifecycle path, such as renewing its coin before its batch expires.

## Renewable

`Renewable` is an abstract contract: write `import { Renewable } from "@arkade-os/spellbook/lib/lifecycle/renewable.ark";` and `is Renewable(renewal_window)` on your contract, with `renewal_window` the seconds before its batch's expiry from which it may be renewed (the path stays open past the expiry). It compiles to the same `codeHash` as writing the `renew` path out by hand.

```solidity
import { Renewable } from "@arkade-os/spellbook/lib/lifecycle/renewable.ark";

contract Box(pubkey owner, int exit_delay, int renewal_window) is Renewable(renewal_window) {
  function exit(signature ownerSig) tapscript {
    require(older(exit_delay));
    require(checkSig(ownerSig, owner));
  }
}
```

`renew` calls `requireRenewal`: the spend must fall within the window, register for a batch with no onchain output, and pay a paired output that keeps the coin's address, its full value and its assets. It does not check packets, the outpoint or other coins, so a contract with packet state that does not override `checkRenewal()` lets whoever renews drop or rewrite that state: anyone may renew, and the operator carries the renewal's packets to the new coin. See `requireRenewal` and `this.tunnel` in the compiler's [builtins](https://github.com/arkade-os/compiler/blob/master/docs/language/builtins.md).

`renew` needs no party's signature, so that an executor can renew the coin while nobody is online: the operator signs it alone, or with the emulator where the network has one, and only once `requireRenewal` passes. But they hold that leaf's key, so a dishonest operator (with its emulator) could spend the coin through it anywhere, off chain or after an unroll, where the leaf waits for nothing. A contract that cannot accept that does not extend `Renewable`.

### Contracts that need more, or less

`renew` cannot be overridden, so no contract extending `Renewable` can drop `requireRenewal`.

- State in extension packets, or any other check on the renewal: override `checkRenewal()`, which `renew` calls after `requireRenewal`. The SDK's `renewProgramContractOutputs` puts no state packets in a renewal, so it cannot renew a contract that requires one.
- A renewal fee paid from the coin's value, or an asset the renewal may drop: do not use `Renewable`, as `renew` requires the full value and every asset. Write `renew` in your contract instead, calling `requireRenewal(renewal_window, policy, exceptions)` with the policy it needs and bounding the fee. Without `requireRenewal` the leaf has no covenant, and anyone can move the coin anywhere.
- A coin identified by its outpoint, or state spread over coins that must move together: do not use `Renewable`, as every renewal changes the outpoint and `renew` moves each coin on its own.

In this example `COUNT` is the state's packet type.

```solidity
override private function checkRenewal() {
  require(tx.packet(COUNT) == tx.inputs[this.activeInputIndex].packet(COUNT), "same count");
}
```

The executor's delegation template is not part of the spellbook.
