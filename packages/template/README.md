# @arkade-os/template

The executor's `template/v1` builder (`github.com/arkade-os/executor/pkg/template`) compiled to WebAssembly. Node 22.12 or later.

```ts
import { build, templateId } from "@arkade-os/template";

const id = await templateId(documentJson);
const { psbt, fee, extension, onchain } = await build({
    document: documentJson,
    artifacts: [artifactJson],
    keys: { server: serverPubkeyHex, emulator: emulatorPubkeyHex },
    variables: { owner: ownerPubkeyHex },
    sources: [{ txid, vout, tx: rawTxHex, amount: 100_000n }],
    fee: { onchainFeeRate: 5, dust: 330n },
});
```

Amounts are `bigint`, keys and variables are hex, `psbt` is base64. A rejected template, variable or source throws `TemplateError`. The WebAssembly module loads on first use and is shared by every call.

## Building

`pnpm run build` needs Go: the Go version in `go/go.mod` is fetched on demand. It writes `dist/template.wasm`, Go's `wasm_exec.js` and the compiled TypeScript. `go test ./...` in `go/` runs the Go tests, `pnpm run test:unit` the Node ones.
