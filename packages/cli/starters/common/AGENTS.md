# AGENTS.md

Guidance for coding agents working in this project. It is an Arkade project made by `arkade init`: contracts in the Arkade Language (`.ark`), compiled into committed artifacts, tested with vitest and run against a local regtest stack in Docker. The `arkade` skill (`.claude/skills/arkade/SKILL.md`) covers writing contracts and their tests.

## Commands

Run the project's own CLI, `@arkade-os/cli`, so its version matches the SDK in `package.json`: `npx arkade <command>`, or `pnpm arkade` / `yarn arkade`.

| Command | What it does |
|---|---|
| `arkade build` | Compiles `contracts/*.ark` (a library: `test/fixtures/*.ark`) into artifacts, and points `templates/` at the new artifact ids |
| `arkade build --check` | Fails when an artifact or template is out of date; run it in CI |
| `arkade test` | The isolated tests, with no network |
| `arkade test --e2e` | The tests in `test/e2e/` against the local stack, which it starts when it is down |
| `arkade test --e2e --executor` | The tests in `test/e2e/executor/`, on the executor profile of the stack |
| `arkade node up [--executor]`, `down`, `reset`, `mine [n]`, `fund <address> <sats>` | The local regtest stack (Docker) |
| `arkade deploy` | Runs `scripts/deploy.ts`, which writes `deployments/<network>/<Contract>.json` |
| `arkade run <script.ts>` | Runs a script with `--network` and `--account` resolved |
| `arkade call <Contract> <fn> [--var k=v] [--args f.json] [--sign-only -o spend.json]` | Spends a deployed contract through `templates/<Contract>/<fn>.json` |
| `arkade sign <spend.json>`, `arkade submit <spend.json>` | Adds an account's signatures to a spend another party started, and submits it once complete |
| `arkade unroll <Contract>` | Puts the contract's coin on chain, the first step of a unilateral exit |
| `arkade inspect <Contract>` | Shows a deployment: address, params, live coin and exit paths |
| `arkade account new`, `import`, `list`, `balance`, `key` | Encrypted keystore accounts in `~/.arkade` |
| `arkade builtins` | The installed compiler's reference of built-in functions and `tx`/`this` members, as JSON |

Global flags: `--network <name>` (default `regtest`), `--account <source:name>` (`dev:dev0` to `dev:dev9` are funded regtest accounts), and `--yes`, which skips the confirmation every broadcast on `--network bitcoin` asks for. A library has no deployments, so only `build`, `test`, `node` and `builtins` apply to it.

## Layout

- `contracts/<Name>.ark`, compiled into `artifacts/<Name>.json`; a library has `lib/*.ark` instead, with fixture contracts in `test/fixtures/` compiled into `test/fixtures/artifacts/`.
- `templates/<Name>/<fn>.json`: one `template/v1` document per function, which `arkade call` and an executor both build the spend from.
- `scripts/deploy.ts` and `deployments/<network>/`: what `arkade deploy` runs and records. Commit the records: they are how a counterparty finds the deployment.
- `test/*.test.ts` isolated, `test/e2e/` against the local stack.
- `arkade.config.ts`: per-network URLs. `regtest` and `bitcoin` have defaults; any other network needs `operatorUrl`.
- `docker-compose.yml`, `.env.regtest`, `.env.regtest.executor`: the local stack `arkade node` drives.

## Rules

- **Give every party a unilateral exit where the design allows one.** Each path that needs the operator has, for each party it serves, a `tapscript` function with no operator key and `older(...)` of at least the operator's exit delay (`operatorExitDelay`), so the party can leave if the operator stops co-signing. Where the design cannot give one, as in a pool whose members share a coin, write the trust assumption down explicitly in the contract: who can block or take the funds, and how a member gets out. `arkade inspect` lists the exit paths it finds; it informs, it does not refuse.
- **Commit artifacts, and never compile at runtime for contracts that hold funds.** Load the committed artifact with `programFromArtifact`: the compiler version, its settings and the import paths all go into it, and a recompile can change the script and so the address. Run `arkade build` after changing a `.ark` file and commit `artifacts/` and `templates/` with it.
- **Decode PSBTs only through the SDK's `Transaction`** (`import { Transaction } from "@arkade-os/sdk"`), never through `@scure/btc-signer`'s `Transaction.fromPSBT`: it drops the Arkade PSBT fields (taptree, condition witness, cosigner keys).
- **Keys come from the wallet.** A contract's key params come from `wallet.getNextSigningDescriptor()` (in a script, `(await account("dev:dev1")).nextKey()`), and the key signs through `wallet.signerForDescriptor(descriptor)`. Never mint a key with `randomSecretKey()` or a random private key for anything that signs, refunds or claims.
- **No warnings.** A contract compiles with no diagnostics, and no `@allow(...)` silences one: a covenant path that pays out also checks the signatures of the parties it serves. `arkade build` prints each warning with its file, line and lint but still writes the artifact, so read its output. One exception, until compiler 0.3: compiler 0.2.0 reports `unsigned-spend-path` on a delegated `renew` leaf, which only the operator signs so that an executor can renew the coin while nobody is online. That warning is expected, so don't "fix" it; compiler 0.3 drops the lint.
- **Amounts are `bigint`** in TypeScript and decimal strings in JSON files.
- **Account for VTXO expiry.** A coin off chain expires when its batch does. A timelock that outlives the expiry only works if the coin is renewed first, which a delegation (`proof`) template lets an executor do.

## The local stack

`arkade node up` starts bitcoind, arkd and an explorer, and funds `dev0` to `dev9` with 1,000,000 sats off chain and 100,000 sats on chain. Mining is manual: `arkade node mine <n>` gets past a block delay at once. `arkade node up --executor` runs the executor and emulator instead, with timelocks in seconds; switching profiles resets the stack.

On the default profile a coin lives about 8.5 minutes: arkd's indexer reports its block-typed tree expiry of 511 as seconds after creation, and the SDK treats the coin as expired from then on, as do the faucet and the dev accounts. Fund each test fresh, and run `arkade node reset` to refresh the stack when funding fails.
