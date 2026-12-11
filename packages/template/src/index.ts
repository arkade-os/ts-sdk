import { readFile } from "node:fs/promises";

export interface TemplateSource {
    txid: string;
    vout: number;
    /** Raw hex of the transaction that created the output. */
    tx: string;
    amount: bigint;
    assets?: { id: string; amount: bigint }[];
    expiry?: number;
    createdAt?: number;
    confirms?: number;
    swept?: boolean;
}

export interface BuildInput {
    document: string;
    artifacts: string[];
    /** `exitDelay` is the operator's unilateral exit delay: blocks below 512, else seconds. */
    keys: { server: string; emulator?: string; cosigner?: string; exitDelay?: bigint };
    /** Variable values as hex. */
    variables: Record<string, string>;
    sources: TemplateSource[];
    fee: { onchainFeeRate?: number; dust: bigint };
}

export interface BuildResult {
    /** Base64 PSBT. */
    psbt: string;
    /** Output index of the extension, -1 without. */
    extension: number;
    fee: bigint;
    onchain: number[];
}

export class TemplateError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "TemplateError";
    }
}

type Op = (request: string) => string;
type Api = Record<"templateId" | "artifactId" | "version" | "build", Op>;

let api: Promise<Api> | undefined;

function load(): Promise<Api> {
    api ??= init().catch((e) => {
        api = undefined;
        throw e;
    });
    return api;
}

async function init(): Promise<Api> {
    // wasm_exec.js is a plain script that defines globalThis.Go.
    const execPath = "./wasm_exec.js";
    await import(execPath);
    const Go = (globalThis as unknown as { Go: new () => GoRuntime }).Go;
    const go = new Go();
    // wasm_exec.js rejects a large environment.
    go.env = {};
    const bytes = await readFile(new URL("./template.wasm", import.meta.url));
    const instance = await WebAssembly.instantiate(
        await WebAssembly.compile(bytes as Uint8Array<ArrayBuffer>),
        go.importObject,
    );
    // The Go program registers its ops and then blocks, so run() is not awaited.
    void go.run(instance);
    const registered = (globalThis as unknown as { arkadeTemplate?: Api }).arkadeTemplate;
    if (!registered) throw new TemplateError("template wasm did not register");
    return registered;
}

interface GoRuntime {
    env: Record<string, string>;
    importObject: WebAssembly.Imports;
    run(instance: WebAssembly.Instance): Promise<void>;
}

async function call(op: keyof Api, request: string): Promise<Record<string, unknown>> {
    const out = JSON.parse((await load())[op](request)) as Record<string, unknown>;
    if (typeof out.error === "string") throw new TemplateError(out.error);
    return out;
}

export async function build(input: BuildInput): Promise<BuildResult> {
    const request = {
        ...input,
        keys: { ...input.keys, exitDelay: input.keys.exitDelay?.toString() },
        sources: input.sources.map((s) => ({
            ...s,
            amount: s.amount.toString(),
            assets: s.assets?.map((a) => ({ id: a.id, amount: a.amount.toString() })),
        })),
        fee: { ...input.fee, dust: input.fee.dust.toString() },
    };
    const out = await call("build", JSON.stringify(request));
    return {
        psbt: out.psbt as string,
        extension: out.extension as number,
        fee: BigInt(out.fee as string),
        onchain: out.onchain as number[],
    };
}

export async function templateId(document: string): Promise<string> {
    return (await call("templateId", document)).id as string;
}

export async function artifactId(artifact: string): Promise<string> {
    return (await call("artifactId", artifact)).id as string;
}

export async function version(): Promise<string> {
    return (await call("version", "")).version as string;
}
