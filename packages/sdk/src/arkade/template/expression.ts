import { secp256k1 } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";
import { ScriptNum } from "@scure/btc-signer";
import { concatBytes, equalBytes } from "@scure/btc-signer/utils.js";
import type { Transaction } from "../../utils/transaction.js";
import { optionalPeerError } from "../../utils/optionalPeer.js";
import { OPCODE_VALUES } from "../opcodes.js";
import { ARKADE_OPS, ArkadeScript } from "../script.js";
import { DECIMAL, HEX, opcodeValue, PLACEHOLDER } from "./definition.js";
import { NAME, type ScalarType } from "./document.js";
import { fail } from "./types.js";

/** One piece of a byte template; `program` is the position of an output in the template's outputs. */
export type Piece =
    | { hex: Uint8Array }
    | { name: string }
    | { expr: string[] }
    | { program: number };
/** A bound value: its pieces concatenated once the names and expressions resolve. */
export type ByteTemplate = Piece[];

/** A resolved scalar; an `int` pushes as a Script number. */
export interface Value {
    type: string;
    raw: Uint8Array;
}

const SPLICE = /^<!([^<>!]+)>$/;
export const MAX_SCRIPT_NUM = 2 ** 53 - 1;
const MAX_PUSH = 520;
const MAX_SCRIPT = 10_000;
const INT = ScriptNum(8, true);

const bad = (message: string): never => fail("compile", "invalid_template", message);
const ineligible = (message: string): never => fail("build", "ineligible", message);

const isHex = (c: string) => (c >= "0" && c <= "9") || (c >= "a" && c <= "f");
const tokenName = (token: string) => token.slice(1, -1).replace(/^!/, "");

const opcodes = (match: (name: string) => boolean): ReadonlySet<number> =>
    new Set(
        Object.entries(OPCODE_VALUES)
            .filter(([name]) => name.startsWith("OP_") && match(name))
            .map(([, value]) => value),
    );

/** Opcodes that read the transaction being built, or sign: never in a binding expression. */
export const FORBIDDEN = opcodes(
    (name) =>
        [
            "OP_INSPECTOUTPUT",
            "OP_INSPECTOUTASSET",
            "OP_INSPECTASSETGROUP",
            "OP_INSPECTINPUTARKADE",
        ].some((prefix) => name.startsWith(prefix)) ||
        [
            "OP_INSPECTNUMOUTPUTS",
            "OP_TUNNEL",
            "OP_INSPECTPACKET",
            "OP_INSPECTNUMASSETGROUPS",
            "OP_FINDASSETGROUPBYASSETID",
            "OP_INSPECTINTENTMESSAGE",
            "OP_TXID",
            "OP_TXWEIGHT",
            "OP_SIGHASH",
            "OP_CHECKSIG",
            "OP_CHECKSIGVERIFY",
            "OP_CHECKSIGADD",
        ].includes(name),
);

/** Opcodes that read a coin, the transaction's own fields, an expiry or the clock. */
export const CONTEXT = opcodes(
    (name) =>
        name.startsWith("OP_INSPECTINPUT") ||
        name.startsWith("OP_INSPECTINASSET") ||
        [
            "OP_PUSHCURRENTINPUTINDEX",
            "OP_PUSHEXPIRY",
            "OP_CHECKTIME",
            "OP_INSPECTVERSION",
            "OP_INSPECTLOCKTIME",
            "OP_INSPECTNUMINPUTS",
            "OP_CHECKLOCKTIMEVERIFY",
            "OP_CHECKSEQUENCEVERIFY",
        ].includes(name),
);

/** Lowercase hex, `<name>` and `$(tokens)` pieces; an expression's tokens are one space apart. */
export function parseByteTemplate(text: string): ByteTemplate {
    const out: ByteTemplate = [];
    for (let i = 0; i < text.length; ) {
        if (text[i] === "<") {
            const end = text.indexOf(">", i);
            const name = text.slice(i + 1, end);
            if (end < 0 || !NAME.test(name)) bad(`bad placeholder at ${i}`);
            out.push({ name });
            i = end + 1;
        } else if (text.startsWith("$(", i)) {
            const end = text.indexOf(")", i);
            if (end < 0) bad(`unclosed expression at ${i}`);
            const body = text.slice(i + 2, end);
            if (body === "" || /[$(]|^ | $| {2}/.test(body)) bad(`bad expression at ${i}`);
            const expr = body.split(" ");
            for (const token of expr) {
                if (
                    token.startsWith("<") &&
                    (!token.endsWith(">") || !NAME.test(tokenName(token)))
                ) {
                    bad(`bad placeholder "${token}"`);
                }
            }
            out.push({ expr });
            i = end + 1;
        } else if (isHex(text[i])) {
            let j = i;
            while (j < text.length && isHex(text[j])) j++;
            if ((j - i) % 2 !== 0) bad(`odd number of hex digits at ${i}`);
            out.push({ hex: hex.decode(text.slice(i, j)) });
            i = j;
        } else {
            bad(`unexpected "${text[i]}" at ${i}`);
        }
    }
    return out;
}

/** The variables a template names, in expressions too, once each in order of appearance. */
export function templateNames(b: ByteTemplate): string[] {
    const names = new Set<string>();
    for (const piece of b) {
        if ("name" in piece) names.add(piece.name);
        if ("expr" in piece) {
            for (const token of piece.expr) if (token.startsWith("<")) names.add(tokenName(token));
        }
    }
    return [...names];
}

/**
 * Refuses a splice of a variable that is not `bytes`, an unknown or push opcode, and an opcode
 * that reads the transaction being built. Compute limits are the VM's to enforce when the expression runs.
 */
export function checkExpression(tokens: string[], variables: Record<string, ScalarType>): void {
    for (const token of tokens) {
        const splice = SPLICE.exec(token)?.[1];
        if (splice !== undefined) {
            if (variables[splice] !== "bytes") bad(`spliced variable "${splice}" is not bytes`);
            continue;
        }
        if (DECIMAL.test(token) || HEX.test(token) || PLACEHOLDER.test(token)) continue;
        const op = opcodeValue(token);
        if (op === undefined) return bad(`expression: unknown opcode "${token}"`);
        if (op >= 0x01 && op <= 0x4e) bad(`expression: push opcode "${token}"`);
        if (FORBIDDEN.has(op)) bad(`expression: forbidden opcode ${token}`);
    }
}

/** Whether tokens read neither the transaction, a coin, an expiry nor the clock. */
export function isContextFree(tokens: string[]): boolean {
    return !tokens.some((token) => {
        const op = opcodeValue(token);
        return op !== undefined && (FORBIDDEN.has(op) || CONTEXT.has(op));
    });
}

/** A minimal Script number of at most 8 bytes and magnitude up to 2^53-1. */
export function readInt(raw: Uint8Array): number | undefined {
    try {
        const n = Number(INT.decode(raw));
        return Math.abs(n) <= MAX_SCRIPT_NUM ? n : undefined;
    } catch {
        return undefined;
    }
}

export const encodeInt = (n: number): Uint8Array => INT.encode(BigInt(n));

function isPoint(raw: Uint8Array): boolean {
    try {
        secp256k1.Point.fromBytes(raw);
        return true;
    } catch {
        return false;
    }
}

/** Why `raw` is not a canonical value of `type`, or undefined when it is. */
export function valueError(type: string, raw: Uint8Array): string | undefined {
    switch (type) {
        case "pubkey":
            return raw.length === 33 && isPoint(raw)
                ? undefined
                : "pubkey must be a valid 33-byte key";
        case "signature":
            return raw.length === 0 || raw.length === 64
                ? undefined
                : "signature must be 64 bytes or empty";
        case "bytes":
            return undefined;
        case "bytes20":
            return raw.length === 20 ? undefined : "bytes20 must be 20 bytes";
        case "bytes32":
            return raw.length === 32 ? undefined : "bytes32 must be 32 bytes";
        case "asset":
            return raw.length === 34 ? undefined : "asset must be 34 bytes";
        case "int":
            return readInt(raw) === undefined ? `bad number of ${raw.length} bytes` : undefined;
        case "bool":
            return raw.length === 0 || (raw.length === 1 && raw[0] === 1)
                ? undefined
                : "bool must be empty or 01";
    }
    return `unknown type "${type}"`;
}

export const errorText = (error: unknown) =>
    error instanceof Error ? error.message : String(error);

function pushData(token: string, raw: Uint8Array): Uint8Array {
    if (raw.length > MAX_PUSH) {
        throw new Error(`${token}: push of ${raw.length} bytes exceeds ${MAX_PUSH}`);
    }
    return ArkadeScript.encode([raw]);
}

/**
 * Assembles opcodes, decimals, `0x` pushes, `<name>` pushes and `<!name>` splices into a script of
 * at most 10,000 bytes, as the Executor's assembler does. Throws a plain Error naming the token
 * that fails.
 */
export function assemble(tokens: string[], lookup: (name: string) => Value): Uint8Array {
    const resolve = (token: string, name: string): Value => {
        try {
            return lookup(name);
        } catch (error) {
            throw new Error(`${token}: ${errorText(error)}`);
        }
    };
    const encode = (token: string): Uint8Array => {
        if (token.startsWith("OP_")) {
            const op = opcodeValue(token);
            if (op === undefined) throw new Error(`unknown opcode "${token}"`);
            if (op >= 0x01 && op <= 0x4e) throw new Error(`push opcode "${token}"`);
            return Uint8Array.of(op);
        }
        if (DECIMAL.test(token)) {
            const n = BigInt(token);
            if (n > MAX_SCRIPT_NUM || n < -MAX_SCRIPT_NUM) {
                throw new Error(`number "${token}" out of range`);
            }
            return ArkadeScript.encode([n]);
        }
        if (HEX.test(token)) return pushData(token, hex.decode(token.slice(2)));
        const splice = SPLICE.exec(token)?.[1];
        if (splice !== undefined) return resolve(token, splice).raw;
        const name = PLACEHOLDER.exec(token)?.[1];
        if (name === undefined) throw new Error(`unsupported token "${token}"`);
        const value = resolve(token, name);
        if (value.type !== "int") return pushData(token, value.raw);
        const n = readInt(value.raw);
        if (n === undefined) throw new Error(`${token}: bad number of ${value.raw.length} bytes`);
        return ArkadeScript.encode([BigInt(n)]);
    };
    let size = 0;
    return concatBytes(
        ...tokens.map((token) => {
            const part = encode(token);
            size += part.length;
            if (size > MAX_SCRIPT) {
                throw new Error(
                    `${token}: adding ${part.length} bytes would exceed the maximum allowed canonical script length of ${MAX_SCRIPT}`,
                );
            }
            return part;
        }),
    );
}

/**
 * Refuses a script that is not what `assemble` writes (known opcodes, minimal pushes) or holds an
 * opcode that reads the transaction being built.
 */
export function checkScript(script: Uint8Array): void {
    let ops: ReturnType<typeof ArkadeScript.decode>;
    try {
        ops = ArkadeScript.decode(script);
        if (!equalBytes(ArkadeScript.encode(ops), script)) throw new Error("non-minimal push");
    } catch (error) {
        return ineligible(`expression: ${errorText(error)}`);
    }
    for (const op of ops) {
        if (typeof op === "string" && FORBIDDEN.has(ARKADE_OPS[op])) {
            ineligible(`expression: forbidden opcode OP_${op.replace(/^OP_/, "")}`);
        }
    }
}

/** What a script reads: the draft, its coins, and the input's expiry and held assets. */
export interface EvalContext {
    tx: Transaction;
    inputIndex: number;
    /** One per draft input. */
    prevouts: { amount: bigint; script: Uint8Array; arkTx?: Uint8Array }[];
    expiry?: number;
    /** Serialized asset packet of the assets the inputs hold. */
    assetPacket?: Uint8Array;
}

interface Vm {
    execute(request: {
        script: string;
        tx: string;
        inputIndex: number;
        prevouts: { amount: bigint; script: string; arkTx?: string }[];
        expiry?: number;
        assetPacket?: string;
    }): Promise<{ stack: string[]; error?: string }>;
}

const VM_PEER = "@arkade-os/vm";
// ponytail: the package's own types replace this once it is a devDependency.
let vm: Promise<Vm> | undefined;

function loadVm(): Promise<Vm> {
    vm ??= import(/* @vite-ignore */ VM_PEER).catch((error: unknown) => {
        vm = undefined;
        throw optionalPeerError(error, VM_PEER, "template");
    });
    return vm;
}

/** The script of `tokens`, checked: what runs in the VM, or the build/ineligible refusal. */
export function prepare(tokens: string[], lookup: (name: string) => Value): Uint8Array {
    let script: Uint8Array;
    try {
        script = assemble(tokens, lookup);
    } catch (error) {
        return ineligible(`expression: ${errorText(error)}`);
    }
    checkScript(script);
    return script;
}

/**
 * Assembles `tokens`, checks the script and runs it in the arkade VM against `context`; the
 * script must leave exactly one item, which is returned.
 */
export async function evaluate(
    tokens: string[],
    lookup: (name: string) => Value,
    context: EvalContext,
): Promise<Uint8Array> {
    const script = prepare(tokens, lookup);
    const { tx, inputIndex, prevouts, expiry, assetPacket } = context;
    const result = await (await loadVm()).execute({
        script: hex.encode(script),
        tx: hex.encode(tx.toBytes(true)),
        inputIndex,
        prevouts: prevouts.map((p) => ({
            amount: p.amount,
            script: hex.encode(p.script),
            ...(p.arkTx && { arkTx: hex.encode(p.arkTx) }),
        })),
        ...(expiry !== undefined && { expiry }),
        ...(assetPacket && { assetPacket: hex.encode(assetPacket) }),
    });
    if (result.error) return ineligible(`expression: ${result.error}`);
    if (result.stack.length !== 1) {
        return ineligible(`expression: stack holds ${result.stack.length} elements`);
    }
    return hex.decode(result.stack[0]);
}
