# @arkade-os/vm

The Arkade script VM (the Go module `github.com/arkade-os/emulator/pkg/arkade`, at the version [`go/go.mod`](go/go.mod) pins) compiled to WebAssembly. No runtime dependencies.

Two uses:

- Evaluating a binding expression of a template, as the executor's template builder does.
- Running a leaf script with a witness against a transaction in a contract test, if it checks no signature (see below).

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

A leaf script with its witness, as a spend: `valid` is true when no step failed and exactly one true item is left.

```ts
const { valid, error, stack } = await execute({
    script: leafScriptHex,
    stack: [witnessItemHex], // bottom first
    tx: spendingTxHex,
    inputIndex: 0,
    prevouts: [{ amount: 100_000n, script: prevoutScriptHex, arkTx: previousArkTxHex }],
    assetPacket: packetHex,
    trace: true,
});
```

## API

```ts
execute(request: ExecuteRequest): Promise<ExecuteResult>
version(): Promise<string> // the VM module's version, as go/go.mod pins it
```

The fields of `ExecuteRequest` and `ExecuteResult` are documented in [`src/index.ts`](src/index.ts).

A script that fails is a result with `error` set. A malformed request (bad hex, `inputIndex` out of range, a number of prevouts that differs from the number of inputs, two inputs spending one outpoint) rejects with `VmError`. The script, stack and element size limits apply. The VM has no tapscript context, which the Go module grants only to a leaf read from a PSBT: the signature opcodes (`OP_CHECKSIG`, `OP_CHECKSIGVERIFY`, `OP_CHECKSIGADD`, `OP_CODESEPARATOR`, `OP_SIGHASH`) fail, and the emulator's per-input compute limits do not apply.

## Loading

The module imports `wasm_exec.js` and loads `vm.wasm` from next to `index.js` on the first call, and shares one instance afterwards. A `file:` URL is read with `readFile` (Node 22.3 or later); any other is fetched and compiled with `WebAssembly.instantiateStreaming`, or with `instantiate` when the server does not send `application/wasm`. A bundler that understands `new URL("./vm.wasm", import.meta.url)`, such as Vite, emits `vm.wasm` itself; with any other, serve `vm.wasm` beside the bundle. Vite's dev server needs `optimizeDeps: { exclude: ["@arkade-os/vm"] }`: its prebundled copy looks for `vm.wasm` in its own cache directory.

Size of `vm.wasm`: 10.6 MB raw, 3.1 MB gzipped.

## Building

`pnpm run build` needs Go (the version in `go/go.mod`, fetched on demand). `pnpm test` runs the tests against the build. To embed another VM release, change its version in `go/go.mod` and run `go mod tidy` in `go/`.
