export interface Prevout {
    /** Satoshis. */
    amount: bigint;
    /**
     * Hex scriptPubKey of the output the input spends, which signatures commit to; in an Ark tx,
     * that output is a checkpoint's.
     */
    script: string;
    /**
     * In an Ark tx, hex scriptPubKey of the vtxo behind the checkpoint, which introspection
     * reads; absent means `script`.
     */
    vtxoScript?: string;
    /**
     * Hex serialized tx that created the coin, for the opcodes that read it; in an Ark tx, the
     * coin is the vtxo behind the checkpoint.
     */
    arkTx?: string;
}

export interface ExecuteRequest {
    /** Hex script to run. */
    script: string;
    /** Hex initial stack, bottom first (a witness); an item over 520 bytes fails the run. */
    stack?: string[];
    /**
     * Hex serialized wire transaction; may hold no outputs. The emulator packet is read from its
     * ARK extension output; one that does not parse fails the run.
     */
    tx: string;
    /** The input whose context the script runs in. */
    inputIndex: number;
    /** One per tx input, in input order. */
    prevouts: Prevout[];
    /** Unix seconds: the coin's expiry, read by `OP_PUSHEXPIRY`. */
    expiry?: number;
    /**
     * When `tx` is an intent proof, the JSON message it commits to, read by
     * `OP_INSPECTINTENTMESSAGE`. Absent, the opcode finds no field, as in an Ark tx.
     */
    intentMessage?: string;
    /** Hex serialized asset packet of the assets the inputs hold; absent means an empty one. */
    assetPacket?: string;
    /**
     * Hex tapscript of the leaf the input spends through, which must be a closure the operator
     * spends. With it the run is the operator's: the signature opcodes verify against that leaf's
     * arkade sighash, the VM's default per-input compute limits apply, the asset packet is the
     * tx's own (so `assetPacket` is refused), and a false final stack sets `error`. Without it the
     * signature opcodes fail as reserved.
     */
    leaf?: string;
    /** Record each step. */
    trace?: boolean;
}

export interface ExecuteResult {
    /** Hex final stack, bottom first; also set when the run fails. */
    stack: string[];
    /** The VM's error; absent when every step succeeded. */
    error?: string;
    /** No error and the final stack is exactly one true item. */
    valid: boolean;
    /** With trace: the opcode before each step and the stack after it. */
    steps?: { opcode: string; stack: string[] }[];
}

/** A malformed request (bad hex, index out of range), not a failing script. */
export class VmError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "VmError";
    }
}

type Op = (request: string) => string;
type Api = Record<"execute" | "version", Op>;

interface GoRuntime {
    importObject: WebAssembly.Imports;
    run(instance: WebAssembly.Instance): Promise<void>;
}

let api: Promise<Api> | undefined;

function load(): Promise<Api> {
    api ??= init().catch((e) => {
        api = undefined;
        throw e;
    });
    return api;
}

async function instantiate(imports: WebAssembly.Imports): Promise<WebAssembly.Instance> {
    const url = new URL("./vm.wasm", import.meta.url);
    if (url.protocol === "file:") {
        const bytes = await process.getBuiltinModule("node:fs/promises").readFile(url);
        return (await WebAssembly.instantiate(bytes as Uint8Array<ArrayBuffer>, imports)).instance;
    }
    const response = await fetch(url);
    if (!response.ok) throw new Error(`vm.wasm: ${response.status} ${response.statusText}`);
    // instantiateStreaming needs the application/wasm content type.
    if (response.headers.get("content-type")?.startsWith("application/wasm")) {
        return (await WebAssembly.instantiateStreaming(response, imports)).instance;
    }
    return (await WebAssembly.instantiate(await response.arrayBuffer(), imports)).instance;
}

async function init(): Promise<Api> {
    // @ts-expect-error build.mjs copies wasm_exec.js, which defines globalThis.Go, into dist.
    await import("./wasm_exec.js");
    const Go = (globalThis as unknown as { Go: new () => GoRuntime }).Go;
    const go = new Go();
    const instance = await instantiate(go.importObject);
    // The Go program registers its ops and then blocks, so run() is not awaited. If it exits,
    // the next call loads a fresh instance.
    const running = go.run(instance);
    const reset = () => {
        api = undefined;
    };
    running.then(reset, reset);
    const registered = (globalThis as unknown as { arkadeVm?: Api }).arkadeVm;
    if (!registered) throw new Error("vm wasm did not register");
    return registered;
}

async function call(op: keyof Api, request: string): Promise<Record<string, unknown>> {
    const out = JSON.parse((await load())[op](request)) as Record<string, unknown>;
    if (typeof out.fault === "string") throw new VmError(out.fault);
    return out;
}

export async function execute(request: ExecuteRequest): Promise<ExecuteResult> {
    const out = await call(
        "execute",
        JSON.stringify({
            ...request,
            prevouts: request.prevouts.map((p) => ({ ...p, amount: p.amount.toString() })),
        }),
    );
    return out as unknown as ExecuteResult;
}

/** The version of the VM's Go module, as `go/go.mod` pins it. */
export async function version(): Promise<string> {
    return (await call("version", "")).version as string;
}
