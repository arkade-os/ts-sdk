import { readFile } from "node:fs/promises";
import { arkade } from "@arkade-os/sdk";
import { UserError } from "./cli";

export type ScalarType =
    | "pubkey"
    | "signature"
    | "bytes"
    | "bytes20"
    | "bytes32"
    | "asset"
    | "int"
    | "bool";

const FIXED_BYTES: Partial<Record<ScalarType, number>> = {
    pubkey: 33,
    signature: 64,
    bytes20: 20,
    bytes32: 32,
    asset: 34,
};

/** A number as its minimal script number in hex; zero is empty. */
export const scriptNumHex = (n: bigint | number | boolean): string =>
    Buffer.from(arkade.BigNum.encode(BigInt(n))).toString("hex");

function canonical(name: string, type: ScalarType, value: unknown): string {
    const bad = () =>
        new UserError(`variable ${name}: expected ${type}, got ${JSON.stringify(value)}`);
    if (type === "int") {
        if (typeof value === "number" && Number.isSafeInteger(value)) return scriptNumHex(value);
        if (typeof value === "string" && /^-?\d+$/.test(value)) return scriptNumHex(BigInt(value));
        throw bad();
    }
    if (type === "bool") {
        const b = value === "true" ? true : value === "false" ? false : value;
        if (typeof b !== "boolean") throw bad();
        return scriptNumHex(b);
    }
    if (typeof value !== "string" || !/^([0-9a-f]{2})*$/i.test(value)) throw bad();
    const hex = value.toLowerCase();
    const size = FIXED_BYTES[type];
    if (type === "signature" && hex === "") return hex;
    if (size !== undefined && hex.length !== size * 2) throw bad();
    return hex;
}

function flatten(prefix: string, value: unknown, out: Record<string, unknown>) {
    if (Array.isArray(value)) {
        value.forEach((v, i) => flatten(`${prefix}_${i}`, v, out));
    } else if (value !== null && typeof value === "object") {
        for (const [k, v] of Object.entries(value)) flatten(`${prefix}_${k}`, v, out);
    } else {
        out[prefix] = value;
    }
}

/**
 * The template's variables as canonical hex. Precedence: `base` (the deployment's values), then the
 * JSON, then `--var name=value`.
 */
export function parseVariables(
    declared: Record<string, ScalarType>,
    base: Record<string, string>,
    json: unknown | undefined,
    vars: string[],
): Record<string, string> {
    const given: Record<string, unknown> = {};
    if (json !== undefined) {
        if (json === null || typeof json !== "object" || Array.isArray(json)) {
            throw new UserError("--args: expected a JSON object of variables");
        }
        for (const [k, v] of Object.entries(json)) flatten(k, v, given);
    }
    for (const v of vars) {
        const eq = v.indexOf("=");
        if (eq < 1) throw new UserError(`--var ${v}: expected name=value`);
        given[v.slice(0, eq)] = v.slice(eq + 1);
    }
    for (const name of Object.keys(given)) {
        if (!Object.hasOwn(declared, name)) throw new UserError(`unknown variable ${name}`);
    }
    const out: Record<string, string> = {};
    for (const [name, type] of Object.entries(declared)) {
        if (Object.hasOwn(given, name)) out[name] = canonical(name, type, given[name]);
        else if (Object.hasOwn(base, name)) out[name] = base[name];
        else throw new UserError(`missing variable ${name} (${type})`);
    }
    return out;
}

/** The JSON in a file, or on stdin for `-`. */
export async function readArgsFile(pathOrDash: string): Promise<unknown> {
    let text: string;
    if (pathOrDash === "-") {
        const chunks: Buffer[] = [];
        for await (const c of process.stdin) chunks.push(Buffer.from(c));
        text = Buffer.concat(chunks).toString("utf8");
    } else {
        try {
            text = await readFile(pathOrDash, "utf8");
        } catch (e) {
            throw new UserError(`--args ${pathOrDash}: ${(e as Error).message}`);
        }
    }
    try {
        return JSON.parse(text);
    } catch {
        throw new UserError(`--args ${pathOrDash}: not valid JSON`);
    }
}
