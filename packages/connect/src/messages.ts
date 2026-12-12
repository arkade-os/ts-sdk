import { schnorr } from "@noble/curves/secp256k1.js";
import { numberToBytesLE } from "@noble/curves/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { utf8ToBytes } from "@noble/hashes/utils.js";
import { hex } from "@scure/base";

export interface Field {
    name: string;
    type: "uint" | "bytes";
    size: number;
    value: string;
    display?: {
        format: "int" | "sats" | "time" | "bytes" | "key" | "program";
        label?: string;
        pin?: boolean;
    };
}

export interface MessageParams {
    fields: Field[];
    label?: string;
}

const sighashDomains = ["TapSighash", "ArkadeTapSighash"].map((tag) =>
    hex.encode(sha256(utf8ToBytes(tag))).repeat(2),
);

/** Pass the wallet's own domains and every other app's reservations for this signing key. */
export function checkPrefix(prefix: string, reserved: readonly string[] = []): void {
    if (typeof prefix !== "string" || !/^[ -~]{4,64}$/.test(prefix)) {
        throw new Error("Expected a 4–64 byte printable ASCII prefix");
    }
    const bytes = hex.encode(utf8ToBytes(prefix));
    if (
        sighashDomains.some((tag) => tag.startsWith(bytes)) ||
        reserved.some((other) => prefix.startsWith(other) || other.startsWith(prefix))
    )
        throw new Error("Reserved signing prefix");
}

function record(input: unknown, allowed: string[]): Record<string, unknown> {
    if (
        !input ||
        typeof input !== "object" ||
        Object.getPrototypeOf(input) !== Object.prototype ||
        Object.keys(input).some((key) => !allowed.includes(key))
    ) {
        throw new Error("Unexpected message properties");
    }
    return input as Record<string, unknown>;
}

function labelOf(value: unknown): { label?: string } {
    if (value === undefined) return {};
    if (typeof value !== "string" || !/^[ -~]{1,120}$/.test(value)) {
        throw new Error("Invalid message label");
    }
    return { label: value };
}

function displayOf(value: unknown, type: Field["type"], size: number): Field["display"] {
    const { format, label, pin } = record(value, ["format", "label", "pin"]);
    if (
        (pin === undefined || typeof pin === "boolean") &&
        ((type === "uint" && (format === "int" || format === "sats" || format === "time")) ||
            (type === "bytes" &&
                (format === "bytes" ||
                    (size === 32 && (format === "key" || format === "program")))))
    ) {
        return { format, ...labelOf(label), ...(pin === undefined ? {} : { pin }) };
    }
    throw new Error("Unsupported display hint for this field");
}

/**
 * Use the granted prefix. Names, field boundaries and display hints are app claims.
 * For contract compatibility only the prefix and encoded values enter the digest.
 * The local review includes the exact SHA-256 input as lowercase hex.
 */
export function reviewMessage(
    prefix: string,
    params: unknown,
): MessageParams & { preimage: string; digest: string } {
    checkPrefix(prefix);
    const input = record(params, ["fields", "label"]);
    if (!Array.isArray(input.fields) || !input.fields.length || input.fields.length > 64) {
        throw new Error("Expected 1–64 fields");
    }
    const preimage = new Uint8Array(520);
    preimage.set(utf8ToBytes(prefix));
    let offset = prefix.length;
    const fields: Field[] = [];
    const names = new Set<string>();
    for (const raw of input.fields) {
        const { name, type, size, value, display } = record(raw, [
            "name",
            "type",
            "size",
            "value",
            "display",
        ]);
        if (
            typeof name !== "string" ||
            !/^[A-Za-z][A-Za-z0-9._-]{0,63}$/.test(name) ||
            Object.hasOwn(Object.prototype, name) ||
            name === "prototype" ||
            names.has(name)
        ) {
            throw new Error("Invalid or duplicate field name");
        }
        names.add(name);
        if (
            typeof size !== "number" ||
            !Number.isInteger(size) ||
            size < 1 ||
            offset + size > preimage.length ||
            typeof value !== "string"
        ) {
            throw new Error("Invalid field or message exceeds 520 bytes");
        }
        if (type === "uint" && value.length <= size * 3 && /^(0|[1-9][0-9]*)$/.test(value)) {
            preimage.set(numberToBytesLE(BigInt(value), size), offset);
        } else if (type === "bytes" && value.length === size * 2 && /^[0-9a-f]+$/.test(value)) {
            preimage.set(hex.decode(value), offset);
        } else {
            throw new Error("Expected a canonical decimal uint or exact-width lowercase hex bytes");
        }
        offset += size;
        const field: Field = { name, type, size, value };
        if (display !== undefined) field.display = displayOf(display, type, size);
        fields.push(field);
    }
    const bytes = preimage.subarray(0, offset);
    return {
        fields,
        ...labelOf(input.label),
        preimage: hex.encode(bytes),
        digest: hex.encode(sha256(bytes)),
    };
}

/** Verify against the locally computed digest and the approved connection's x-only key. */
export function verifySignature(key: string, digest: string, signature: string): boolean {
    try {
        return (
            /^[0-9a-f]{64}$/.test(key) &&
            /^[0-9a-f]{64}$/.test(digest) &&
            /^[0-9a-f]{128}$/.test(signature) &&
            schnorr.verify(hex.decode(signature), hex.decode(digest), hex.decode(key))
        );
    } catch {
        return false;
    }
}

/** Experimental. Wallets must authenticate the origin and check for 31-bit index collisions. */
export function appKeyPath(origin: string, isMainnet: boolean): string {
    const app = new URL(origin);
    if (app.protocol !== "https:" || app.origin !== origin || typeof isMainnet !== "boolean") {
        throw new Error("Expected a canonical HTTPS app origin and a network selection");
    }
    const hash = schnorr.utils.taggedHash("ArkadeConnect/app", utf8ToBytes(origin));
    const index = new DataView(hash.buffer, hash.byteOffset).getUint32(0) & 0x7fffffff;
    return `m/8228'/${isMainnet ? 0 : 1}'/${index}'`;
}
