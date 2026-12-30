# @arkade-os/spellbook

Reusable Arkade Language spells to import into your own contracts live under `lib/<topic>/`. Each spell exports a `files` map with every spell's source keyed by package path (`@arkade-os/spellbook/lib/oracles/dia.ark`). Pass the map to the compiler alongside your own source. See the TSDoc on the package entry for examples.

## Use a spell

Write `import { DIA } from "@arkade-os/spellbook/lib/oracles/dia.ark";` in your contract and compile with `...DIA.files` in `files`. With the command line compiler, resolve the same import line from disk: `arkadec --include-path node_modules my.ark`.

## Spells

Each topic folder's README documents its spells; a new spell's docs go there.

| Spell | Import path | What it does | Docs |
| --- | --- | --- | --- |
| `DIA` | `@arkade-os/spellbook/lib/oracles/dia.ark` | Verifies DIA OracleUpdate intents. | [lib/oracles/README.md#dia](lib/oracles/README.md#dia) |
| `OCR2` | `@arkade-os/spellbook/lib/oracles/ocr2.ark` | Verifies Chainlink OCR2 median reports. | [lib/oracles/README.md#chainlink-ocr2-median-reports](lib/oracles/README.md#chainlink-ocr2-median-reports) |
| `Renewable` | `@arkade-os/spellbook/lib/lifecycle/renewable.ark` | Lets a coin renew itself near its batch's expiry. | [lib/lifecycle/README.md#renewable](lib/lifecycle/README.md#renewable) |
| `Quicknet` | `@arkade-os/spellbook/lib/randomness/quicknet.ark` | Verifies drand Quicknet rounds. | [lib/randomness/README.md#quicknet](lib/randomness/README.md#quicknet) |
| `Evmnet` | `@arkade-os/spellbook/lib/randomness/evmnet.ark` | Verifies drand EVMnet rounds, for test funds only. | [lib/randomness/README.md#evmnet](lib/randomness/README.md#evmnet) |
| `VaultControl` | `@arkade-os/spellbook/lib/vaults/vault_control.ark` | Checks where the control asset enters and leaves a spend. | [lib/vaults/README.md#vaultcontrol](lib/vaults/README.md#vaultcontrol) |
| `Vault` | `@arkade-os/spellbook/lib/vaults/vault.ark` | Keeps the control with its script and splits the balance between claims. | [lib/vaults/README.md#vault](lib/vaults/README.md#vault) |

## Commit your artifacts

Libraries are compiled into your contract. Spellbook versions follow semver for a library's functions and their meaning, never for the script they compile to. Compile your contracts once, commit the artifacts (with the child artifacts `compile()` returns in `contracts` for each `new`), and load them at runtime with `programFromArtifact`. Don't call `compile()` at runtime for contracts that hold funds.

In CI, compare the recompiled `codeHash` with the committed one to catch artifact drift. The artifact file also carries an `updatedAt` timestamp. To verify address stability, pin the signing mode and compare the derived `pkScript` against a known fixture using the same constructor inputs and keys.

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
