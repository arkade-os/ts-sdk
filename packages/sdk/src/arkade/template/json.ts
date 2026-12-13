import { sha256 } from "@noble/hashes/sha2.js";
import { hex } from "@scure/base";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

const MAX_DEPTH = 64;
const INTEGER = /-?(?:0|[1-9][0-9]*)/y;
const STRING = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
const SPACE = /[ \t\n\r]*/y;

// ES2024 `String.prototype.isWellFormed`, beyond the build's lib.
const wellFormed = (text: string) =>
    (text as unknown as { isWellFormed(): boolean }).isWellFormed();

const own = (object: object, key: string) => Object.hasOwn(object, key);

function safeInteger(n: number): number {
    if (!Number.isSafeInteger(n) || Object.is(n, -0)) throw new Error(`unsupported number ${n}`);
    return n;
}

/**
 * Parses one JSON value, refusing duplicate keys, trailing data, lone surrogates, nesting beyond
 * 64 and any number that is not a safe integer. Objects have no prototype.
 */
export function parseJson(text: string): Json {
    if (!wellFormed(text)) throw new Error("invalid utf-8");
    let at = 0;

    const match = (re: RegExp) => {
        re.lastIndex = at;
        const m = re.exec(text);
        if (m) at = re.lastIndex;
        return m?.[0];
    };
    const space = () => match(SPACE);
    const expect = (char: string) => {
        if (text[at] !== char) throw new Error(`expected '${char}' at ${at}`);
        at++;
    };
    const string = (): string => {
        const token = match(STRING);
        if (token === undefined) throw new Error(`invalid string at ${at}`);
        const value = JSON.parse(token) as string;
        if (!wellFormed(value)) throw new Error("lone surrogate escape");
        return value;
    };
    const list = (depth: number, close: string, item: () => void) => {
        if (depth > MAX_DEPTH) throw new Error(`nesting deeper than ${MAX_DEPTH}`);
        space();
        if (text[at] === close) {
            at++;
            return;
        }
        for (;;) {
            item();
            space();
            if (text[at] === close) {
                at++;
                return;
            }
            expect(",");
            space();
        }
    };
    const value = (depth: number): Json => {
        space();
        const char = text[at];
        if (char === "[") {
            at++;
            const array: Json[] = [];
            list(depth + 1, "]", () => array.push(value(depth + 1)));
            return array;
        }
        if (char === "{") {
            at++;
            const object: { [key: string]: Json } = Object.create(null);
            list(depth + 1, "}", () => {
                const key = string();
                if (own(object, key)) throw new Error(`duplicate key "${key}"`);
                space();
                expect(":");
                object[key] = value(depth + 1);
            });
            return object;
        }
        if (char === '"') return string();
        for (const [word, literal] of [
            ["true", true],
            ["false", false],
            ["null", null],
        ] as const) {
            if (text.startsWith(word, at)) {
                at += word.length;
                return literal;
            }
        }
        const number = match(INTEGER);
        if (number === undefined) throw new Error(`unexpected character at ${at}`);
        if (/[.eE]/.test(text[at] ?? "")) throw new Error(`unsupported number near ${at}`);
        return safeInteger(Number(number));
    };

    const result = value(0);
    space();
    if (at < text.length) throw new Error("trailing data");
    return result;
}

/**
 * The strict JSON value of `value`: plain objects, arrays, strings, booleans, `null` and safe
 * integers only. Objects have no prototype in the result.
 */
export function toJson(value: unknown): Json {
    const stack = new Set<object>();
    const walk = (v: unknown, depth: number): Json => {
        if (v === null || typeof v === "boolean") return v;
        if (typeof v === "string") {
            if (!wellFormed(v)) throw new Error("lone surrogate in string");
            return v;
        }
        if (typeof v === "number") return safeInteger(v);
        if (typeof v !== "object") throw new Error(`unsupported ${typeof v} value`);
        if (depth >= MAX_DEPTH) throw new Error(`nesting deeper than ${MAX_DEPTH}`);
        if (stack.has(v)) throw new Error("cyclic value");
        stack.add(v);
        try {
            if (Array.isArray(v)) return Array.from(v, (item) => walk(item, depth + 1));
            const prototype = Object.getPrototypeOf(v);
            if (prototype !== Object.prototype && prototype !== null) {
                throw new Error("not a plain object");
            }
            const object: { [key: string]: Json } = Object.create(null);
            for (const key of Object.keys(v)) {
                if (!wellFormed(key)) throw new Error("lone surrogate in key");
                object[key] = walk((v as Record<string, unknown>)[key], depth + 1);
            }
            return object;
        } finally {
            stack.delete(v);
        }
    };
    return walk(value, 0);
}

/** RFC 8785 text of `value`; keys sort by UTF-16 code units. */
export function canonicalJson(value: Json): string {
    if (value === null || typeof value !== "object") return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

/** Hex SHA-256 of `text`. */
export const textId = (text: string): string => hex.encode(sha256(new TextEncoder().encode(text)));

/** Hex SHA-256 of the canonical text. */
export const jsonId = (value: Json): string => textId(canonicalJson(value));
