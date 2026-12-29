/** The service keys a contract is resolved under: hex compressed public keys. */
export interface Keys {
    operator?: string;
    emulator?: string;
    batchCosigner?: string;
    /** The operator's unilateral exit delay, for `<OPERATOR_EXIT_DELAY>`. */
    exitDelay?: { value: bigint; type: "seconds" | "blocks" };
}

export interface CompileRequest {
    /**
     * The template document's JSON text, exactly as received: the engine refuses duplicate keys
     * and hashes the document, and re-serializing it would hide such faults.
     */
    template: string;
    /** The artifacts the template names: artifact id to JSON text. */
    artifacts?: Record<string, string>;
}

export interface CompileResult {
    /** The template's content id. */
    id: string;
    /** The id of the document without its delegation. */
    spendId: string;
    /** Hex canonical document, the bytes `id` hashes. */
    canonical: string;
    /** The variables a service receives encrypted, sorted. */
    sealed: string[];
}

export interface BindRequest extends CompileRequest {
    keys: Keys;
    /** Variable name to hex value. */
    variables: Record<string, string>;
    /**
     * Hex ciphertext to hex plaintext. With it the sealed variables are ciphertexts, and one that
     * is missing here fails; absent, they are plaintexts.
     */
    decryption?: Record<string, string>;
}

export interface InstantiateRequest extends BindRequest {
    /** Asks `offlineSpend` about a spend broadcast onchain rather than settled by the operator. */
    directOnchain?: boolean;
}

export interface InstantiateResult {
    /** The contract of each input, in template order. */
    inputs: {
        /** Hex scriptPubKey to fund. */
        pkScript: string;
        /** Hex tapscript leaves. */
        tapscripts: string[];
    }[];
    /**
     * Whether the services alone can sign the spend while the wallet is offline, or why not. A
     * refusal leaves the scripts valid.
     */
    offlineSpend: true | TemplateError;
}

export interface Source {
    /** The outpoint's txid, as displayed. */
    txid: string;
    vout: number;
    /** Hex serialized transaction that created the outpoint. */
    tx: string;
    /** Satoshis. */
    amount: bigint;
    assets?: { id: string; amount: bigint }[];
    /** Unix seconds: when the virtual output expires. */
    expiry?: number;
    /** Unix seconds. */
    createdAt?: number;
    /** Swept by the operator, hence recoverable. */
    swept?: boolean;
}

export interface Fee {
    /** Minimum output amount, in satoshis. */
    dust: bigint;
    /** The fee rate of an onchain transaction. */
    onchainSatPerVbyte?: bigint;
    /** The operator's intent fee programs; an absent one charges nothing. */
    intent?: {
        offchainInput?: string;
        onchainInput?: string;
        offchainOutput?: string;
        onchainOutput?: string;
    };
}

export interface BuildRequest extends BindRequest {
    /** The outputs to spend: the coins of each input in turn. */
    sources: Source[];
    /**
     * The number of coins per input, absent for one each. Only an input whose trigger rule sets
     * `all_outputs` holds several.
     */
    coins?: number[];
    fee: Fee;
}

export interface BuildResult {
    /** Hex unsigned PSBT. */
    psbt: string;
    /** Hex unsigned transaction. */
    tx: string;
    /** Satoshis. */
    fee: bigint;
    /** Output index of the ARK extension, -1 without one. */
    extension: number;
    /** Output indexes of a proof's onchain outputs. */
    onchain: number[];
}

/** The engine refused the template or what was bound to it. */
export class TemplateError extends Error {
    /** `decode`, `compile`, `bind`, `instantiate`, `build` or `spend`. */
    readonly stage: string;
    /** A stable category, such as `invalid_template` or `ineligible`. */
    readonly code: string;
    /** JSON Pointer to the field at fault, empty when the engine names none. */
    readonly path: string;

    constructor(error: { stage: string; code: string; path: string; message: string }) {
        super(error.message);
        this.name = "TemplateError";
        this.stage = error.stage;
        this.code = error.code;
        this.path = error.path;
    }
}

/** A malformed request (bad hex, a fractional expiry) or a panic, not a refused template. */
export class EngineError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "EngineError";
    }
}

type Op = (request: string) => string;
type Api = Record<"compile" | "instantiate" | "build", Op>;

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

async function instantiateWasm(imports: WebAssembly.Imports): Promise<WebAssembly.Instance> {
    const url = new URL("./template-engine.wasm", import.meta.url);
    if (url.protocol === "file:") {
        const bytes = await process.getBuiltinModule("node:fs/promises").readFile(url);
        return (await WebAssembly.instantiate(bytes as Uint8Array<ArrayBuffer>, imports)).instance;
    }
    const response = await fetch(url);
    if (!response.ok) {
        throw new Error(`template-engine.wasm: ${response.status} ${response.statusText}`);
    }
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
    const instance = await instantiateWasm(go.importObject);
    // The Go program registers its ops and then blocks, so run() is not awaited. If it exits,
    // the next call loads a fresh instance.
    const running = go.run(instance);
    const reset = () => {
        api = undefined;
    };
    running.then(reset, reset);
    const registered = (globalThis as unknown as { arkadeTemplateEngine?: Api })
        .arkadeTemplateEngine;
    if (!registered) throw new Error("template engine wasm did not register");
    return registered;
}

/** Amounts cross as decimal strings. */
function encode(request: object): string {
    return JSON.stringify(request, (key, value) => {
        // A lone surrogate would reach Go as U+FFFD.
        if ([key, value].some((s) => typeof s === "string" && /\p{Surrogate}/u.test(s))) {
            throw new EngineError(`lone surrogate in ${JSON.stringify(key)}`);
        }
        // As a string, so that Go refuses it: JSON has no NaN, and would send an absent value.
        if (typeof value === "number" && !Number.isSafeInteger(value)) return String(value);
        return typeof value === "bigint" ? value.toString() : value;
    });
}

interface Refusal {
    stage: string;
    code: string;
    path: string;
    message: string;
}

async function call<T>(op: keyof Api, request: string): Promise<T> {
    const out = JSON.parse((await load())[op](request)) as T & {
        fault?: string;
        error?: Refusal;
    };
    if (out.fault !== undefined) throw new EngineError(out.fault);
    if (out.error) throw new TemplateError(out.error);
    return out;
}

// Each operation encodes its request before the first await, so a caller may change it right after.

/** Checks a template against its artifacts and identifies it. */
export async function compile(request: CompileRequest): Promise<CompileResult> {
    return call("compile", encode(request));
}

/** Derives the contract of each input before any coin exists. */
export async function instantiate(request: InstantiateRequest): Promise<InstantiateResult> {
    const out = await call<
        Omit<InstantiateResult, "offlineSpend"> & { offlineSpend: true | Refusal }
    >("instantiate", encode(request));
    const { inputs, offlineSpend } = out;
    return {
        inputs,
        offlineSpend: offlineSpend === true ? true : new TemplateError(offlineSpend),
    };
}

/** Builds the unsigned transaction that spends `sources`. */
export async function build(request: BuildRequest): Promise<BuildResult> {
    const out = await call<Omit<BuildResult, "fee"> & { fee: string }>("build", encode(request));
    return { ...out, fee: BigInt(out.fee) };
}
