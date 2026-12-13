# {{name}}

An Arkade Language library, made by `arkade init`. Contracts import its `.ark` files; nothing here holds funds on its own.

## Payout

`Payout.pays(i, program, value)` fails the spend unless output `i` pays at least `value` sats to the taproot output whose 32-byte witness program is `program`, the script `5120<program>`. It checks sats only: a contract whose coins carry assets also checks where they go. Call it from an Arkade Script function, and pair that function with a `tapscript` of the same name that checks the parties' signatures, as `test/fixtures/PayoutFixture.ark` does:

```solidity
import { Payout } from "{{name}}/lib/payout.ark";

contract Transfer(pubkey owner, bytes32 receiver) {
  function pay() {
    Payout.pays(this.activeInputIndex, receiver, tx.input.current.value);
  }

  function pay(signature ownerSig, signature operatorSig) tapscript {
    require(checkMultisig([owner, tweak(operator, pay)], [ownerSig, operatorSig]));
  }

  function exit(signature ownerSig) tapscript {
    require(older(operatorExitDelay));
    require(checkSig(ownerSig, owner));
  }
}
```

Index the output by `this.activeInputIndex`, so two coins of the contract spent together cannot both count one output.

## Use it

Install the package and write the import above. `arkade build` reads the library from `node_modules`. To compile in code, spread the package's `files` into the compile input:

```ts
import { compile } from "@arkade-os/sdk/compiler";
import { files } from "{{name}}";

const { artifact } = await compile(
    { entry, files: { [entry]: source, ...files } },
    { singleOperatorKey: true },
);
```

Compile once and commit the artifact; load it at runtime with `programFromArtifact`. Versions follow semver for a function's meaning, never for the script it compiles to: any change to the library can change a contract's script, and so its address.

## Develop it

- `npx arkade build` compiles the fixtures in `test/fixtures/` into `test/fixtures/artifacts/`; commit them. `npx arkade build --check` fails when one is out of date.
- `npx arkade test` checks that every `lib/*.ark` file is in `files` and that each fixture still compiles, with no diagnostics, to its committed artifact.
- `npx arkade test --e2e` funds the fixture on the local regtest stack (Docker) with keys from the `dev:dev1` account and spends each function: a payout elsewhere, or short of the full value, is refused, and the full payout to the receiver goes through; then a second coin is unrolled, the owner's exit is refused before the delay and confirms on chain after it.
- `npm run build` writes `dist/` (the `files` export); `npm publish` builds first and publishes `dist/` and `lib/`.

A new library file goes in `lib/`, in `files` in `src/index.ts`, and in a fixture that imports it by its package path.
