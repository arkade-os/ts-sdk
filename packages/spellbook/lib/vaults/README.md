# Vaults

Spells for a vault: one coin that holds a balance for many claims. A control asset with a supply of one marks the vault's coin, so another coin at the same address cannot pass for it.

| Spell | Import path | What it does |
| --- | --- | --- |
| `VaultControl` | `@arkade-os/spellbook/lib/vaults/vault_control.ark` | Checks where the control asset enters and leaves a spend |
| `Vault` | `@arkade-os/spellbook/lib/vaults/vault.ark` | Keeps the control with its script, and splits the balance between claims |

## VaultControl

- `localInput(id, vin)` fails the spend unless its only unit of `id` comes from input `vin`.
- `singleOutput(id, vout)` fails the spend unless its only unit of `id` goes to output `vout`.
- `soleInput(id, vin)` and `soleOutput(id, vout)` also fail if that coin holds any other asset.
- `retired(id)` fails the spend unless `id` goes to no output, which burns it.

Pair an input check with an output check or with `retired`.

## Vault

- `continueControl(id, vin, vout)` moves the control from input `vin` to output `vout`, and fails the spend unless both have the same script.
- `pairedDelta(claim, counter, change)` fails the spend unless it changes the supply of both assets by `change`, which is negative for a burn.
- `residual(backing, senior)` is what `backing` leaves after `senior`, and 0 when it does not cover it.
- `proRata(total, units, supply)` is `total * units / supply` rounded down. It fails the spend if `units` exceeds `supply`.

```solidity
import { Vault } from "@arkade-os/spellbook/lib/vaults/vault.ark";

contract ClaimVault(AssetId controlId, AssetId claimId, AssetId counterId, int senior) {
  // Burns `units` claims for their share of what is left after the lender.
  @allow(output-script-unchecked, "continueControl pins the vault's script")
  function redeem(int units) {
    require(this.activeInputIndex == 0, "vault first");
    int total = tx.inputs[0].value;
    int supply = tx.inputs[0].assets.lookup(counterId);
    int payment = Vault.proRata(Vault.residual(total, senior), units, supply);
    Vault.continueControl(controlId, 0, 0);
    Vault.pairedDelta(claimId, counterId, -units);
    require(tx.outputs[0].value == total - payment, "payment");
    require(tx.outputs[0].assets.lookup(counterId) == supply - units, "counter stays");
  }
  // ...and a way to redeem the last claim, pay the lender and close
}
```

[claim-vault.ark](https://github.com/arkade-os/ts-sdk/blob/master/packages/spellbook/test/fixtures/claim-vault.ark) is the whole contract, and the integration test runs it.

## What your contract still checks

- **Its own input.** Require `this.activeInputIndex` to be the vault's. Without that, a second coin at the vault's address can be spent along with it and satisfied by the same outputs.
- **The next coin.** `continueControl` compares scripts only. Pin the value, and every other asset the vault has to keep.
- **Where the counter goes.** `pairedDelta` compares amounts, so pin the counter to the vault's coin.

No spend can show how many units of an asset exist. Before you fund a vault, check that the control asset was issued as one unit and has no control asset of its own that could issue more.
