# @arkade-os/template-engine

The Executor's template engine (the Go module `github.com/arkade-os/executor/pkg/template`, at the version [`go/go.mod`](go/go.mod) pins) compiled to WebAssembly. No runtime dependencies. Not published to npm yet.

It reads a `template/v1` document and, from keys and variables, derives the contract to fund (`instantiate`) and builds the unsigned transaction that spends it (`build`). `compile` checks a document and returns its ids. It loads nothing, signs nothing and broadcasts nothing.

## Example

```ts
import { build, instantiate } from "@arkade-os/template-engine";

const bound = {
    template, // the document's JSON text, exactly as received
    artifacts, // artifact id -> JSON text
    keys: { operator, emulator, batchCosigner },
    variables, // name -> hex
};

// Before any coin exists: the script of each input, to fund.
// offlineRefusal says why the services cannot spend it while the wallet is offline.
const { inputs, offlineRefusal } = await instantiate(bound);

// Once funded: the unsigned PSBT that spends the coins.
const { psbt, fee } = await build({
    ...bound,
    sources: [{ txid, vout, tx: fundingTxHex, amount: 100_000n }],
    fee: { dust: 330n, onchainSatPerVbyte: 2n },
});
```

The fields of each request and result are documented in [`src/index.ts`](src/index.ts). Bytes are hex strings and satoshis `bigint`. A template the engine refuses rejects with `TemplateError`, which carries the engine's `stage`, `code` and `path`; a malformed request (bad hex, a fractional expiry) rejects with `EngineError`.

## Building

`pnpm run build` needs Go (the version in `go/go.mod`, fetched on demand). `pnpm test` runs the tests against the build, with the vectors read from the pinned Go module. To embed another engine release, change its version in `go/go.mod` and run `go mod tidy` in `go/`.

The wasm is loaded as [`@arkade-os/vm`](../vm/README.md#loading) loads its own, from `template-engine.wasm` next to `index.js`.

Size of `template-engine.wasm`: 29 MB raw, 6.1 MB gzipped.
