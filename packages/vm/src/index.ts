export interface Prevout {
    /** Satoshis. */
    amount: bigint;
    /** Hex scriptPubKey of the coin being spent. */
    script: string;
    /** Hex serialized previous ark transaction. */
    arkTx?: string;
}

export interface ExecuteRequest {
    /** Hex script to run. */
    script: string;
    /** Hex initial stack, bottom first (a witness). */
    stack?: string[];
    /** Hex serialized wire transaction; may hold no outputs. */
    tx: string;
    /** The input whose context the script runs in. */
    inputIndex: number;
    /** One per tx input, in input order. */
    prevouts: Prevout[];
    /** Unix seconds: the coin's expiry. */
    expiry?: number;
    /** Hex serialized asset packet of the assets the inputs hold. */
    assetPacket?: string;
    /** Record each step. */
    trace?: boolean;
}

export interface ExecuteResult {
    /** Hex final stack, bottom first; also set when the run fails. */
    stack: string[];
    /** The VM's error; absent when every step succeeded. */
    error?: string;
    /** No error and the final-state check passes. */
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
    env: Record<string, string>;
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
    if (typeof process !== "undefined" && process.versions?.node) {
        // The specifier is not a literal so bundlers leave it alone.
        const fs = "node:fs/promises";
        const { readFile } = (await import(fs)) as typeof import("node:fs/promises");
        const bytes = await readFile(url);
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
    // wasm_exec.js is a plain script that defines globalThis.Go.
    const execPath = "./wasm_exec.js";
    await import(execPath);
    const Go = (globalThis as unknown as { Go: new () => GoRuntime }).Go;
    const go = new Go();
    // wasm_exec.js rejects a large environment.
    go.env = {};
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

/** The version the wasm was built at. */
export async function version(): Promise<string> {
    return (await call("version", "")).version as string;
}
