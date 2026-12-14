# @arkade-os/vm

The Arkade script VM (the Go module `github.com/arkade-os/emulator/pkg/arkade`, at the version [`go/go.mod`](go/go.mod) pins) compiled to WebAssembly. No runtime dependencies.

Two uses:

- Evaluating a binding expression of a template, as the executor's template builder does.
- Running a leaf script with a witness against a transaction in a contract test.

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

`ExecuteRequest`:

- `script`: hex script to run.
- `stack`: hex initial stack, bottom first.
- `tx`: hex serialized wire transaction, which may hold no outputs.
- `inputIndex`: the input whose context the script runs in.
- `prevouts`: one per tx input, in input order: `amount` (`bigint` satoshis), `script` (hex scriptPubKey), and `arkTx` (hex previous ark transaction, for the opcodes that read it).
- `expiry`: unix seconds, read by `OP_PUSHEXPIRY`.
- `assetPacket`: hex serialized asset packet of the assets the inputs hold, read by the asset opcodes. Absent means an empty packet.
- `trace`: record each step.

`ExecuteResult`:

- `stack`: hex final stack, bottom first, also set when the run fails.
- `error`: the VM's error, absent when every step succeeded.
- `valid`: no error and the final stack is exactly one true item.
- `steps`: with `trace`, the disassembly of each opcode before it runs and the stack after it.

A script that fails is a result with `error` set. A malformed request (bad hex, `inputIndex` out of range, a number of prevouts that differs from the number of inputs) rejects with `VmError`. The VM's default limits apply.

## Loading

The module loads `vm.wasm` and `wasm_exec.js` from next to `index.js` on the first call and shares one instance afterwards. Node 22 or later reads the file with `readFile`. A browser uses `fetch` and `WebAssembly.instantiateStreaming`, falling back to `instantiate` when the server does not send `application/wasm`. The bundler or server must emit `vm.wasm` and `wasm_exec.js` beside `index.js`.

Size of `vm.wasm`: 10.6 MB raw, 3.1 MB gzipped.

## Building

`pnpm run build` needs Go (the version in `go/go.mod`, fetched on demand). `pnpm test` runs the Go tests, then the Node tests against the build. To embed another VM release, change its version in `go/go.mod` and run `go mod tidy` in `go/`.
