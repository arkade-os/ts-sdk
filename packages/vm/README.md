# @arkade-os/vm

The Arkade script VM (the Go module `github.com/arkade-os/emulator/pkg/arkade`, at the version [`go/go.mod`](go/go.mod) pins) compiled to WebAssembly. No runtime dependencies.

Two uses:

- Evaluating a binding expression of a `template/v1` document.
- Running a contract's script with a witness against a spend in a contract test, as the operator runs it, signatures included.

## Examples

A template expression: a script with no witness, whose final stack is the value.

```ts
import { execute } from "@arkade-os/vm";

const { stack, error } = await execute({
    script: "5152" + "93", // OP_1 OP_2 OP_ADD
    tx: rawTxHex,
    inputIndex: 0,
    prevouts: [{ amount: 100_000n, script: prevoutScriptHex }],
    expiry: 1_700_000_000,
});
// stack: ["03"]
```

A contract's script with its witness, as the operator runs a spend through `leaf`: `valid` is true when no step failed and exactly one true item is left.

```ts
const { valid, error, stack } = await execute({
    script: arkadeScriptHex,
    stack: [signatureHex], // bottom first
    tx: spendingTxHex,
    inputIndex: 0,
    prevouts: [
        // An Ark tx spends the vtxo through a checkpoint.
        { amount: 100_000n, script: checkpointScriptHex, vtxoScript: vtxoScriptHex, arkTx: previousArkTxHex },
    ],
    leaf: tapscriptHex, // the closure the input spends through
    trace: true,
});
```

## API

```ts
execute(request: ExecuteRequest): Promise<ExecuteResult>
version(): Promise<string> // the VM module's version, as go/go.mod pins it
```

The fields of `ExecuteRequest` and `ExecuteResult` are documented in [`src/index.ts`](src/index.ts).

The VM in this package can be newer than the one the operator runs. A script can then pass here and be refused by the operator: one that uses BLS12-381, for example, needs `pkg/arkade` v0.2.2. `version()` returns this package's `pkg/arkade` version. The operator's `GetInfo` reports only its own release, so before funding a contract check which `pkg/arkade` that release uses: arkd names it in `pkg/arkd-signer/go.mod`, while the emulator builds the `pkg/arkade` folder of its own repository at that release, whatever version its `go.mod` names.

Check `valid`, not only `error`: a script that fails sets `error`, but without `leaf` one that ends on a false stack is just `valid: false`. A malformed request (bad hex, `inputIndex` out of range, a number of prevouts that differs from the number of inputs, two inputs spending one outpoint) rejects with `VmError`. The script, stack and element size limits apply. Without `leaf` the script runs with no tapscript context, so the signature opcodes (`OP_CHECKSIG`, `OP_CHECKSIGVERIFY`, `OP_CHECKSIGADD`, `OP_CODESEPARATOR`, `OP_SIGHASH`) fail; with it the run is the operator's spend through that leaf, as `leaf` in `src/index.ts` says.

`valid: true` means the script accepts the spend, not that the operator signs it. The operator takes the script and its witness from the tx's emulator packet, and checks, for example, that the leaf belongs to the coin being spent and holds the operator's key tweaked by the script's hash. This package runs what it is given and makes none of those checks. The operator also limits the compute of all the tx's scripts together, to four times the per-input limits, and can be configured with other limits than the defaults this package applies. `OP_CHECKTIME` reads the clock of the machine that runs the script, so a test that needs another time has to fake `Date`.

## Loading

The module imports `wasm_exec.js` and loads `vm.wasm` from next to `index.js` on the first call, and shares one instance afterwards. A `file:` URL is read with `readFile` (Node 22.3 or later); any other is fetched and compiled with `WebAssembly.instantiateStreaming`, or with `instantiate` when the server does not send `application/wasm`. A bundler that understands `new URL("./vm.wasm", import.meta.url)`, such as Vite, emits `vm.wasm` itself; with any other, serve `vm.wasm` beside the bundle. Vite's dev server needs `optimizeDeps: { exclude: ["@arkade-os/vm"] }`: its prebundled copy looks for `vm.wasm` in its own cache directory.

The package is ESM only. CommonJS, such as a NestJS server, can `require` it from Node 22.12. Jest needs `NODE_OPTIONS=--experimental-vm-modules` and a `transformIgnorePatterns` that leaves `@arkade-os/vm` untransformed.

Size of `vm.wasm`: 10.6 MB raw, 3.1 MB gzipped.

## Building

`pnpm run build` needs Go (the version in `go/go.mod`, fetched on demand). `pnpm test` runs the tests against the build. To embed another VM release, change its version in `go/go.mod` and run `go mod tidy` in `go/`.
