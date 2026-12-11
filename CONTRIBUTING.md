# Contributing

## Integration testing (regtest stack)

Integration tests live in `test/e2e/` within each package and require the Docker regtest stack.

`test:integration` uses `packages/<pkg>/.env.regtest`. Every package but `sdk` runs one full
cycle (reset + up + setup + test) via `scripts/regtest.sh <pkg> cycle`; `sdk` runs
`scripts/regtest.sh sdk groups`, which walks the CI groups with a **fresh stack per group**.

That difference is deliberate: the sdk e2e files are not safe to run in one process against one
long-lived arkd. Server state a test mutates outlives it — the rotation suites change arkd's signer
set (and with it the `/v1/info` digest every client caches), so a whole-suite run fails other files
with `DIGEST_MISMATCH`. `scripts/regtest.sh sdk cycle` still does the single-stack pass when you
want a quick one.

```bash
pnpm run test:integration              # Every package, end-to-end
pnpm run test:integration:sdk          # sdk only
pnpm run test:integration:sdk-executor  # sdk executor e2e, on its own stack
pnpm run test:integration:swap         # swap only
pnpm run test:integration:swap-rfq     # swap's RFQ corridor only
pnpm run test:integration:spellbook    # spellbook only
pnpm run test:integration:cli          # the built `arkade`, on its own stack
```

`test:integration:cli` needs `pnpm run build` first. It drives `arkade` from `init` to an exit on chain on the stack `arkade node up` runs (compose project `arkade`, reset at the start), which shares ports with the regtest stack, so `test:integration` runs it first; a failed run leaves that stack up for `docker compose -p arkade logs`.

Each package's stack is configured by its own env file — `packages/<pkg>/.env.regtest` — except
`swap-rfq`, which is a second profile of the `swap` package configured by
`packages/swap/.env.regtest.rfq`. The two swap corridors need opposite arkd timelock *types* —
block-typed for offers, seconds-typed for RFQ — and one arkd cannot serve both, so each profile gets
its own stack. They share ports, so only one can be up at a time locally; CI runs them as separate
matrix jobs.

### Per-package stack control

Replace `:sdk` with `:swap`, `:swap-rfq` or `:spellbook` for the other packages.

```bash
pnpm run regtest:up:sdk
pnpm run regtest:setup:sdk
pnpm run regtest:test:sdk                          # whole e2e suite
pnpm run regtest:test:sdk test/e2e/asset.test.ts   # or selected files only
pnpm run regtest:down:sdk
pnpm run regtest:reset:sdk
```

CI fans the sdk e2e suite out across parallel groups by passing each group's file list to
`regtest:test` (see the `integration` matrix in `.github/workflows/ci.yml`). That matrix is the only
definition of the groups: `scripts/e2e-groups.mjs` reads it so the local `groups` run matches CI, and
`--check` (wired into `pnpm lint`) fails when an e2e file belongs to no group or to two.

### Executor e2e

`packages/sdk/test/e2e/executor.test.ts` runs on its own stack, `sdk-executor`: arkade-regtest's
`executor` profile (the executor daemon on :7280) with seconds-typed arkd timelocks, set in
`packages/sdk/.env.regtest.executor`. It skips with a message when no executor answers.

```bash
pnpm run regtest:up:sdk-executor
pnpm run regtest:test:sdk-executor test/e2e/executor.test.ts
```

`EXECUTOR_URL` (default `http://localhost:7280`) and `ESPLORA_URL` adjust it.

### The stack itself

`regtest/` is a git submodule pointing to
[arkade-regtest](https://github.com/ArkLabsHQ/arkade-regtest). It manages a Docker Compose stack
(Bitcoin Core, Fulcrum, mempool, NBXplorer, arkd, and supporting services) driven by the in-house
Node CLI `regtest.mjs`. Use `node regtest/regtest.mjs start` / `stop` / `clean`, or the
`scripts/regtest.sh` controller.

The submodule ships more tiers than this repo needs — including a Boltz/LND/Fulmine stack no suite
here touches. A package's `.env.regtest` narrows them with `REGTEST_PROFILES`; starting every tier
is contention that widens timing windows on a 2-core CI runner.

Run `git submodule update --init` after cloning.

## Releasing

The release script accepts `sdk`, `swap`, `solver-discovery`, `template`, `cli`, and `all`. The `all` target releases SDK, Swap and the CLI. Release solver discovery and the template builder separately; publishing the template builds its WebAssembly module, so Go must be installed. Swap installs `@arkade-os/solver-discovery` from npm, not from the workspace: release discovery first, then bump Swap's exact pin in a separate change.

```bash
pnpm run release -- swap patch                # Swap bugfix only
pnpm run release -- sdk patch                 # SDK + dependent swap and cli patch
pnpm run release -- sdk prepatch --preid beta # Mirrors prerelease into the dependents
pnpm run release -- all patch                 # SDK, Swap and CLI
pnpm run release -- solver-discovery patch    # Discovery client only
pnpm run release -- template patch            # Template builder only
pnpm run release -- cli patch                 # CLI only
pnpm run release:dry-run -- sdk patch         # Preview without changes
pnpm run release:cleanup                      # Auto-detect dirty release artifacts
```

Tags are `<package-name>/<version>` — e.g. `@arkade-os/sdk/0.4.57` (no `v<version>`).

Bumps accept `patch | minor | major | prepatch | preminor | premajor | prerelease` or a literal
semver such as `0.5.0-beta.0`. Prerelease bumps require `--preid alpha|beta|rc|next`, and publish
under a matching npm dist-tag — never `latest`.

Releasing SDK implies a dependent release of every package that depends on it via `workspace:*`
(`swap`, `cli`), because pnpm rewrites `workspace:*` to an exact version on publish, so a dependent left
unreleased stays pinned to the previous SDK. Override an individual dependent's bump with
`--swap-bump` or `--cli-bump <bump-or-version>`.

The CLI also depends on `@arkade-os/template` via `workspace:*`. Before anything is tagged or published, the script refuses a package whose `workspace:` dependency would pin a version that is neither in the same release nor on npm, naming it: release the template first.

The script runs tests, builds, commits, tags, publishes to npm (requires local npm credentials),
and pushes commit + tags to `origin`.

`release:cleanup` restores the selected package manifests and deletes the matching **local** tags —
nothing else. It never deletes remote tags and never resets commits, so if the release commit was
already created, inspect `git log` and undo it yourself (e.g. `git reset --hard HEAD~1`) before
retrying. With no target it auto-detects from release state or dirty manifests; pass one to narrow
it (`pnpm run release:cleanup -- sdk`).

Stable versions must be released from `master`; prereleases may come from any branch.
`--allow-any-branch` is the escape hatch for a stable release off a feature branch — the release
commit and tag land on that branch, so reach for it only when the branch really is the intended
source of the release.
