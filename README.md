# Arkade Monorepo

TypeScript packages for the Arkade Bitcoin wallet ecosystem: onchain and offchain wallets via Arkade, and Arkade Intents asset swaps.

## Packages

| Package | Description |
|---------|-------------|
| [`@arkade-os/sdk`](packages/sdk/) | Bitcoin wallet SDK with Taproot and Arkade support |
| [`@arkade-os/swap`](packages/swap/) | Client-side Arkade Intents asset swaps: state a route, get an outcome — pay, receive, exchange |
| [`@arkade-os/vault`](packages/vault/) | Share prices, redemptions and history for a vault contract |
| [`@arkade-os/solver-discovery`](packages/solver-discovery/) | Solver-card discovery from registries, pinned cards, and Nostr |
| [`@arkade-os/vm`](packages/vm/) | The Arkade script VM compiled to WebAssembly |
| [`@arkade-os/spellbook`](packages/spellbook/) | Reusable Arkade Language spells to import into your own contracts |
| [`@arkade-os/bankroll`](packages/bankroll/) | CoinFlip's bankroll contracts and the arithmetic that has to agree with them |

The [`regtest/`](regtest/) directory is a shared regtest environment, vendored as the
[arkade-regtest](https://github.com/ArkLabsHQ/arkade-regtest) git submodule.

## Prerequisites

- Node.js >= 24.22.1 < 27 (LTS; see `.nvmrc`)
- pnpm >= 10.25.0 < 11
- Go >= 1.21, to build `@arkade-os/vm` (it fetches the version `packages/vm/go/go.mod` names)

```bash
corepack enable
git submodule update --init
pnpm install
```

## Commands

```bash
pnpm run build            # Build all packages (sdk first, then the plugins)
pnpm test                 # Run all unit and integration tests
pnpm run test:unit        # Run unit tests across packages
pnpm run test:integration # Run integration tests across packages against regtest
pnpm run lint             # Check formatting (biome)
```

### Running a single test

```bash
# Single file
pnpm -C packages/sdk vitest run test/wallet.test.ts

# Single test by name
pnpm -C packages/sdk vitest run -t "test name pattern"
```

### Integration tests

Integration tests run against the shared regtest stack; `pnpm run test:integration` cycles every
package's suite (sdk, swap, the swap RFQ profile, spellbook and bankroll) end-to-end. See
[CONTRIBUTING.md](CONTRIBUTING.md) for per-package stack control, running selected test files, and
how CI fans the sdk e2e suite out across parallel groups.

### Documentation

TypeDoc-generated API docs for `@arkade-os/sdk` are written to the repo-root `docs/` directory (the source for [arkade-os.github.io/ts-sdk](https://arkade-os.github.io/ts-sdk/)).

```bash
pnpm -C packages/sdk run docs:build   # Build into ./docs at the repo root
pnpm -C packages/sdk run docs:open    # Open ./docs/index.html (macOS `open`)
```

After regenerating, sanity-check that source links in the generated HTML point to monorepo-style paths (e.g. `packages/sdk/src/...`) before publishing.

## Releasing

Releases run from the repository root. Releasing `sdk` also bumps its dependent
`swap` package. The `solver-discovery` and `vm` targets release independently; `vm` needs Go.

```bash
pnpm run release -- sdk patch           # SDK + dependent swap patch
pnpm run release -- solver-discovery patch
pnpm run release:dry-run -- sdk patch   # Preview the plan without changing files
pnpm run release:cleanup                # Restore manifests, delete local tags
```

`workspace:*` dependencies are replaced with the workspace package's exact version when a package
is published. If a dependent starts using a newly released SDK API, release the SDK first and the
dependent second; otherwise the dependent can be published with an older, incompatible SDK pin.

See [CONTRIBUTING.md](CONTRIBUTING.md) for all targets, bump types, prerelease flags, and cleanup
behavior.

## More

- [CHANGELOG.md](CHANGELOG.md) — release history
- [CONTRIBUTING.md](CONTRIBUTING.md) — integration testing and releasing in detail
- [SECURITY.md](SECURITY.md) — security policy

## License

MIT
