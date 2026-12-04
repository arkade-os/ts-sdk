# @arkade-os/spellbook

Reusable Arkade Language spells: libraries and contracts you can import, use as is, or instantiate with `new` from your own contract. Each spell is one exported object; its `files` are keyed by package path (`@arkade-os/spellbook/lib/outputs.ark`) and drop into a compile input. See the TSDoc on the package entry for examples.

## Use a spell

- **Library.** Write `import { Outputs } from "@arkade-os/spellbook/lib/outputs.ark";` in your contract and compile with `...Outputs.files` in `files`.
- **Contract as is.** `Forward.artifact` is the committed compiler artifact and `Forward.program` its SDK program.
- **`new` from your contract.** Write `import "@arkade-os/spellbook/contracts/forward.ark";`, compile with `...Forward.files`, and the SDK's `compile()` links the shipped artifact.

With the command line compiler, resolve the same import line from disk: `arkadec --include-path node_modules my.ark`.

## Regenerate artifacts

Contract artifacts are committed, as a contract's address depends on its `codeHash` and must not drift with a compiler bump. After changing a `.ark` file, run `pnpm -C packages/spellbook compile`; a unit test fails when an artifact no longer matches its source.
