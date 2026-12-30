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
```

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

Package-scoped release orchestrator. Target is any package key, or `all`:

`sdk` · `swap` · `wallet-providers` · `sats-connect` · `sats-connect-react` · `snap` · `solver-discovery` · `vm` · `all`

The `all` target excludes solver discovery and the VM; release those separately. Swap installs
`@arkade-os/solver-discovery` from npm, not from the workspace: release discovery first, then bump
Swap's exact pin in a separate change.

```bash
pnpm run release -- swap patch                # Swap bugfix only
pnpm run release -- sdk patch                 # SDK + dependent swap patch
pnpm run release -- sdk prepatch --preid beta # Mirrors prerelease into the dependents
pnpm run release -- wallet-providers patch    # Web package on its own cadence
pnpm run release -- all patch                 # SDK, Swap and web packages
pnpm run release -- solver-discovery patch    # Discovery client only
pnpm run release -- vm patch                  # VM only
pnpm run release:dry-run -- sdk patch         # Preview without changes
pnpm run release:cleanup                      # Auto-detect dirty release artifacts
```

Tags are `<package-name>/<version>` — e.g. `@arkade-os/sdk/0.4.57` (no `v<version>`).

Bumps accept `patch | minor | major | prepatch | preminor | premajor | prerelease` or a literal
semver such as `0.5.0-beta.0`. Prerelease bumps require `--preid alpha|beta|rc|next`, and publish
under a matching npm dist-tag — never `latest`.

### Only the workspace:* dependents fan out from the SDK

Releasing SDK implies a dependent release of every package that depends on it via `workspace:*`
(`swap`), because pnpm rewrites `workspace:*` to an exact version on publish, so a dependent left
unreleased stays pinned to the previous SDK. Override an individual dependent's bump with
`--swap-bump <bump-or-version>`.

The four web packages are deliberately **not** fan-out dependents. They depend on the SDK through
peer ranges or `workspace:^`, both of which publish as caret ranges and stay satisfied across an SDK
patch or minor. An SDK release does not bump them — release them individually as needed.

### Releasing the snap

`@arkade-os/snap` is not an ordinary npm package. `snap.manifest.json` carries its own `version`,
which MetaMask requires to match the published package version, and a `source.shasum` that MetaMask
validates at install time. A mismatch in either breaks installation for every existing user.

The release script handles this automatically: it mirrors the version into the manifest, lets
`mm-snap build` regenerate the shasum, then verifies the result and **aborts before any commit, tag
or publish** if the built bundle and manifest disagree. The shasum is a composite hash over all snap
source files — never recompute it by hand; always let `mm-snap` do it.

Snap releases must always move forward. The version published as `@arkade-os/snap@0.1.2` predates
this monorepo and no longer matches this source tree, so it can never be republished.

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
