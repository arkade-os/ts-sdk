import { bls12_381 } from "@noble/curves/bls12-381.js";
import { bytesToHex, equalBytes, hexToBytes, isBytes } from "@noble/curves/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";

export const QUICKNET = Object.freeze({
    publicKey:
        "83cf0f2896adee7eb8b5f01fcad3912212c437e0073e911fb90022d3e760183c8c4b450b6a0a6c3ac6a5776a2d1064510d1fec758c921cc22b0e17e63aaf4bcb5ed66304de9cf809bd274ca73bab4af5a6e9c76a4bc09e76eae8991ef5ece45a",
    chainHash: "52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971",
    scheme: "bls-unchained-g1-rfc9380",
    genesis: 1692803367,
    period: 3,
});

export const QUICKNET_RELAYS = Object.freeze([
    "https://api.drand.sh",
    "https://api2.drand.sh",
    "https://api3.drand.sh",
    "https://drand.cloudflare.com",
]);

const signatureLength = 48;
const domain = "BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_";
const groupKey = bls12_381.G2.Point.fromBytes(hexToBytes(QUICKNET.publicKey));

export interface QuicknetBeacon {
    round: number;
    signature: string;
    randomness: string;
}

export class QuicknetProofUnavailableError extends Error {
    constructor(
        readonly round: number,
        cause: unknown,
    ) {
        super(`No verified Quicknet proof for round ${round}`, { cause });
        this.name = "QuicknetProofUnavailableError";
    }
}

export interface QuicknetFetchOptions {
    relays?: readonly string[];
    fetch?: typeof globalThis.fetch;
    timeoutMs?: number;
    signal?: AbortSignal;
    /** Retry HTTP 404 during publication, within the original timeout. */
    retryNotFound?: boolean;
}

function isRound(round: number): boolean {
    return Number.isSafeInteger(round) && round >= 1;
}

export function timeOfRound(round: number): number {
    const unixSeconds = QUICKNET.genesis + (round - 1) * QUICKNET.period;
    if (!isRound(round) || !Number.isSafeInteger(unixSeconds))
        throw new RangeError("Invalid Quicknet round");
    return unixSeconds;
}

/**
 * Describe one Quicknet order from verified indexer observations, in whole Unix seconds.
 * Use original order and admission times even if the funded outputs were renewed.
 * The scheduled draw does not establish when the proof first became available.
 * A missing timestamp does not determine the order's settlement status.
 */
export function quicknetOrderTiming(
    round: number,
    indexed: { order?: Date | null; admission?: Date | null; settlement?: Date | null },
) {
    const seconds = (value: Date | null | undefined) => {
        if (!(value instanceof Date)) return null;
        const timestamp = value.getTime() / 1000;
        return Number.isSafeInteger(timestamp) && timestamp > 0 ? timestamp : null;
    };
    const elapsed = (a: number | null, b: number | null) =>
        a !== null && b !== null && b >= a ? b - a : null;
    const orderedAt = seconds(indexed.order);
    const admittedAt = seconds(indexed.admission);
    const drawAt = timeOfRound(round);
    const settledAt = seconds(indexed.settlement);
    return {
        orderedAt,
        admittedAt,
        drawAt,
        settledAt,
        orderToAdmissionSec: elapsed(orderedAt, admittedAt),
        admissionToDrawSec: elapsed(admittedAt, drawAt),
        drawToSettlementSec: elapsed(drawAt, settledAt),
        orderToSettlementSec: elapsed(orderedAt, settledAt),
    };
}

export function roundAt(unixSeconds: number): number {
    if (!Number.isSafeInteger(unixSeconds) || unixSeconds < 0)
        throw new RangeError("Invalid Unix time");
    return Math.max(0, Math.floor((unixSeconds - QUICKNET.genesis) / QUICKNET.period) + 1);
}

export function futureRound(unixSeconds: number, leadSeconds: number): number {
    if (!Number.isSafeInteger(leadSeconds) || leadSeconds < 0)
        throw new RangeError("Invalid Quicknet lead time");
    roundAt(unixSeconds);
    const round = roundAt(unixSeconds + leadSeconds) + 1;
    timeOfRound(round);
    return round;
}

function signatureBytes(signature: string | Uint8Array): Uint8Array {
    if (typeof signature === "string" && signature.length !== signatureLength * 2) {
        throw new RangeError("Quicknet signature must be 48 bytes");
    }
    const proof = typeof signature === "string" ? hexToBytes(signature) : signature;
    if (proof.length !== signatureLength)
        throw new RangeError("Quicknet signature must be 48 bytes");
    return proof;
}

export function quicknetRandomness(signature: string | Uint8Array): Uint8Array {
    return sha256(signatureBytes(signature));
}

/** Hash a previously verified proof with a fixed protocol tag, committed ticket and batch slot. */
export function deriveQuicknetDraw(
    proof: string | Uint8Array,
    domain: Uint8Array,
    ticket: Uint8Array,
    slot: number,
): Uint8Array {
    if (!Number.isInteger(slot) || slot < 0 || slot > 255) {
        throw new RangeError("Quicknet draw slot must be an unsigned byte");
    }
    if (domain.length === 0) throw new RangeError("Quicknet draw domain is required");
    return sha256
        .create()
        .update(domain)
        .update(signatureBytes(proof))
        .update(ticket)
        .update(Uint8Array.of(slot))
        .digest();
}

export function verifyQuicknet(round: number, signature: string | Uint8Array): boolean {
    if (!isRound(round)) return false;
    try {
        const proof = signatureBytes(signature);
        const point = bls12_381.G1.Point.fromBytes(proof);
        if (point.is0() || !equalBytes(point.toBytes(true), proof)) return false;
        const message = new Uint8Array(8);
        new DataView(message.buffer).setBigUint64(0, BigInt(round));
        const bls = bls12_381.shortSignatures;
        return bls.verify(point, bls.hash(sha256(message), domain), groupKey);
    } catch {
        return false;
    }
}

export interface QuicknetVerifier {
    verify: typeof verifyQuicknet;
    fetchRound: typeof fetchRound;
}

/** Reuse successful BLS checks for the same pinned round and proof within this instance. */
export function createQuicknetVerifier(capacity = 32): QuicknetVerifier {
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 256)
        throw new RangeError("Quicknet verifier capacity must be between 1 and 256");

    const recent = new Map<number, Uint8Array>();
    const verify: typeof verifyQuicknet = (round, signature) => {
        if (!isRound(round)) return false;
        try {
            if (typeof signature !== "string" && !isBytes(signature)) return false;
            // A Buffer slice can alias the caller's memory. Verify and retain the same private copy.
            const proof = new Uint8Array(signatureBytes(signature));
            const known = recent.get(round);
            if (!known || !equalBytes(known, proof)) {
                if (!verifyQuicknet(round, proof)) return false;
            }
            recent.delete(round);
            recent.set(round, proof);
            if (recent.size > capacity) recent.delete(recent.keys().next().value!);
            return true;
        } catch {
            return false;
        }
    };
    return {
        verify,
        fetchRound: (round, options = {}) => fetchVerifiedRound(round, options, verify),
    };
}

export function fetchRound(
    round: number,
    options: QuicknetFetchOptions = {},
): Promise<QuicknetBeacon> {
    return fetchVerifiedRound(round, options, verifyQuicknet);
}

/** Wait for the committed round's scheduled time, then fetch its verified proof. */
export async function waitForQuicknetRound(
    round: number,
    options: QuicknetFetchOptions & { maxWaitMs?: number } = {},
): Promise<QuicknetBeacon> {
    const { maxWaitMs = 30_000, retryNotFound = true, ...fetchOptions } = options;
    const delay = timeOfRound(round) * 1000 - Date.now();
    if (!Number.isInteger(maxWaitMs) || maxWaitMs < 0 || maxWaitMs > 0x7fff_ffff) {
        throw new RangeError("Quicknet maxWaitMs must be between 0 and 2147483647");
    }
    fetchOptions.signal?.throwIfAborted();
    if (delay > maxWaitMs) throw new RangeError("Quicknet round exceeds the wait limit");
    if (delay > 0) await waitForPublication(delay, fetchOptions.signal);
    return fetchRound(round, { ...fetchOptions, retryNotFound });
}

function waitForPublication(ms: number, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", cancel);
            resolve();
        }, ms);
        function cancel() {
            clearTimeout(timer);
            reject(signal?.reason);
        }
        signal?.addEventListener("abort", cancel, { once: true });
    });
}

async function fetchVerifiedRound(
    round: number,
    options: QuicknetFetchOptions,
    verify: typeof verifyQuicknet,
): Promise<QuicknetBeacon> {
    timeOfRound(round);
    const relays = options.relays ?? QUICKNET_RELAYS;
    if (relays.length === 0) throw new RangeError("At least one Quicknet relay is required");
    const request = options.fetch ?? globalThis.fetch;
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 2500);
    const cancel = new AbortController();
    const signal = AbortSignal.any(
        options.signal ? [timeout, cancel.signal, options.signal] : [timeout, cancel.signal],
    );
    signal.throwIfAborted();
    try {
        const beacon = await Promise.any(
            relays.map(async (relay) => {
                const url = `${relay.replace(/\/+$/, "")}/${QUICKNET.chainHash}/public/${round}`;
                let reply = await request(url, { signal });
                if (options.retryNotFound) {
                    for (const delay of [200, 400, 800]) {
                        if (reply.status !== 404) break;
                        void reply.body?.cancel().catch(() => {});
                        await waitForPublication(delay, signal);
                        signal.throwIfAborted();
                        reply = await request(url, { signal, cache: "no-store" });
                    }
                }
                if (!reply.ok) throw new Error(`${relay} returned HTTP ${reply.status}`);
                const body = (await reply.json()) as Partial<QuicknetBeacon> | null;
                signal.throwIfAborted();
                if (
                    body?.round !== round ||
                    typeof body.signature !== "string" ||
                    !verify(round, body.signature)
                ) {
                    throw new Error(
                        `${relay} returned an invalid Quicknet proof for round ${round}`,
                    );
                }
                const signature = body.signature.toLowerCase();
                return { round, signature, randomness: bytesToHex(quicknetRandomness(signature)) };
            }),
        );
        options.signal?.throwIfAborted();
        return beacon;
    } catch (cause) {
        options.signal?.throwIfAborted();
        throw new QuicknetProofUnavailableError(round, cause);
    } finally {
        cancel.abort();
    }
}
