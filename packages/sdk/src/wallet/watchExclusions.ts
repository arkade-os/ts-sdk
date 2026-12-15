import { hex } from "@scure/base";
import { toXOnlySignerHex } from "./signerRotation";

/** `WalletState.settings` key holding the birth record. */
export const WATCH_EXCLUSIONS_KEY = "watchExclusions";

/** Keys a wallet created after their retirement does not watch; x-only hex. */
export type WatchExclusions = {
    deprecatedSigners: Set<string>;
    retiredDelegates: Set<string>;
};

function parseKeys(value: unknown): Set<string> | undefined {
    if (!Array.isArray(value)) return undefined;
    const keys = new Set<string>();
    for (const key of value) {
        if (typeof key !== "string") return undefined;
        try {
            keys.add(toXOnlySignerHex(key));
        } catch {
            return undefined;
        }
    }
    return keys;
}

/** Lenient: missing, wrong `v`, non-array or malformed key → undefined (fail open). */
export function parseWatchExclusions(value: unknown): WatchExclusions | undefined {
    if (typeof value !== "object" || value === null) return undefined;
    const record = value as Record<string, unknown>;
    if (record.v !== 1) return undefined;
    const deprecatedSigners = parseKeys(record.deprecatedSigners);
    const retiredDelegates = parseKeys(record.retiredDelegates);
    if (!deprecatedSigners || !retiredDelegates) return undefined;
    return { deprecatedSigners, retiredDelegates };
}

export function serializeWatchExclusions(x: WatchExclusions): {
    v: 1;
    deprecatedSigners: string[];
    retiredDelegates: string[];
} {
    return {
        v: 1,
        deprecatedSigners: [...x.deprecatedSigners].map(toXOnlySignerHex),
        retiredDelegates: [...x.retiredDelegates].map(toXOnlySignerHex),
    };
}

/** Keys not in `excluded`; all of them when `excluded` is undefined. */
export function withoutExcluded<T extends string | Uint8Array>(
    keys: T[],
    excluded?: Set<string>,
): T[] {
    if (!excluded || excluded.size === 0) return keys;
    return keys.filter(
        (key) => !excluded.has(toXOnlySignerHex(typeof key === "string" ? key : hex.encode(key))),
    );
}
