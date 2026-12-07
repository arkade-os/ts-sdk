# @arkade-os/spellbook

Reusable Arkade Language spells: libraries and contracts you can import, use as is, or instantiate with `new` from your own contract. Each spell is one exported object; its `files` hold every spell's source, keyed by package path (`@arkade-os/spellbook/lib/outputs.ark`), and drop into a compile input with whatever the spell imports. See the TSDoc on the package entry for examples.

## Use a spell

- **Library.** Write `import { Outputs } from "@arkade-os/spellbook/lib/outputs.ark";` in your contract and compile with `...Outputs.files` in `files`.
- **Contract as is.** `Forward.artifact` is the committed compiler artifact and `Forward.program` its SDK program.
- **`new` from your contract.** Write `import "@arkade-os/spellbook/contracts/forward.ark";`, compile with `...Forward.files`, and the SDK's `compile()` links the shipped artifact.

With the command line compiler, resolve the same import line from disk: `arkadec --include-path node_modules my.ark`.

## Commit your artifacts

Libraries are compiled into your contract. Spellbook versions follow semver for a library's functions and their meaning, never for the script they compile to. Compile your contracts once, commit the artifacts (with the child artifacts `compile()` returns in `contracts` for each `new`), and load them at runtime with `programFromArtifact`. Don't call `compile()` at runtime for contracts that hold funds.

In CI, recompile and compare each `codeHash` with the committed one, so a spellbook or compiler update that would move your addresses fails the build instead of stranding coins. Compare the `codeHash`, not the file: the artifact carries an `updatedAt` timestamp.

```ts
import { compile } from "@arkade-os/sdk/compiler";
import { Outputs } from "@arkade-os/spellbook";

const { artifact } = await compile({ entry, files: { [entry]: source, ...Outputs.files } });
if (artifact.codeHash !== committed.codeHash) throw new Error(`${entry}: its address would change`);
```

## Regenerate artifacts

Contract artifacts are committed, as a contract's address depends on its `codeHash` and must not drift with a compiler bump. After changing a `.ark` file, run `pnpm -C packages/spellbook compile`; a unit test fails when an artifact no longer matches its source.
