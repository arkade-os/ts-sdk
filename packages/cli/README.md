# @arkade-os/cli

The `arkade` command line: build, test, deploy and spend Arkade Script contracts, from an empty folder to an exit on chain. Node 22.18 or later; the local stack needs Docker.

```bash
npx @arkade-os/cli init my-app --kind stateless   # or: npm i -g @arkade-os/cli
cd my-app && npm install
npx arkade test            # isolated tests, no network
npx arkade test --e2e      # end-to-end on the local regtest stack
npx arkade deploy          # runs scripts/deploy.ts
```

`init` makes one of three kinds of project: `stateless` (an `Escrow` app), `stateful` (a `Counter` whose state is carried from one spend to the next) or `lib` (Arkade Language code for other projects to import). The project pins the SDK, compiler, template builder and CLI it was made with, so run its own copy: `npx arkade`, `pnpm arkade` or `yarn arkade`.

## Project layout

```
arkade.config.ts            per-network URLs
contracts/<Name>.ark        compiled by `arkade build` into artifacts/<Name>.json (committed)
templates/<Name>/<fn>.json  one template/v1 document per function
scripts/deploy.ts           what `arkade deploy` runs
deployments/<network>/      the records deploy writes (committed)
test/, test/e2e/            isolated tests, and tests against the local stack
docker-compose.yml          the local stack `arkade node` drives
AGENTS.md, CLAUDE.md        guidance for coding agents
```

A library has `lib/*.ark` and fixture contracts under `test/fixtures/` instead of contracts, templates and deployments.

## Commands

| Command | |
|---|---|
| `init <name> [--kind stateless\|stateful\|lib]` | Create a project in `./<name>` |
| `build [--check]` | Compile contracts; `--check` fails on drift (CI) |
| `test [--e2e [--executor]] [-- vitest args]` | Run the isolated or end-to-end tests |
| `node up [--executor]\|down\|reset\|mine [n]\|fund <address> <sats>` | The local regtest stack |
| `deploy`, `run <script.ts>` | Run a script against a network and account |
| `call <Contract> <fn> [--var k=v]... [--args f.json\|-] [--sign-only] [-o spend.json]` | Spend a deployed contract through its template |
| `sign <spend.json>`, `submit <spend.json>` | Add signatures to a spend bundle, then submit it |
| `unroll <Contract>`, `inspect <Contract>` | Put a contract's coin on chain; show a deployment and its exit paths |
| `account new\|import\|list\|balance\|key` | Encrypted keystore accounts in `~/.arkade` |
| `builtins` | The installed compiler's built-in reference, as JSON |

Global flags: `--network <name>` (default `regtest`), `--account <source:name>`, and `--yes`, which skips the confirmation every broadcast on `--network bitcoin` asks for. `regtest` and `bitcoin` have built-in URLs; any other network needs `operatorUrl` in `arkade.config.ts`:

```ts
import { defineConfig } from "@arkade-os/cli";

export default defineConfig({
    networks: { mutinynet: { operatorUrl: "https://operator.example" } },
});
```

The generated [`AGENTS.md`](starters/common/AGENTS.md) holds the rules for contracts that hold funds and how the local stack behaves; each starter's README ([Escrow](starters/stateless/README.md), [Counter](starters/stateful/README.md), [library](starters/lib/README.md)) covers its contract's terms and trust assumptions.
