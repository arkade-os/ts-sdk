import { bls12_381 } from "@noble/curves/bls12-381.js";
import { bytesToHex, equalBytes, hexToBytes, isBytes } from "@noble/curves/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";

import { QUICKNET, QUICKNET_RELAYS, timeOfRound } from "./quicknet-clock";
import { isRound } from "./quicknet-round";

export {
    QUICKNET,
    QUICKNET_RELAYS,
    futureRound,
    quicknetOrderTiming,
    roundAt,
    timeOfRound,
} from "./quicknet-clock";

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

/** Versioned public proof for an untrusted, caller-owned store. */
export interface QuicknetProofRecord {
    version: 1;
    chainHash: string;
    round: number;
    signature: string;
}

export interface QuicknetProofStore {
    load(round: number): Promise<unknown>;
    save(record: QuicknetProofRecord): Promise<void>;
}

export interface QuicknetReadOptions extends QuicknetFetchOptions {
    /** Optional local persistence. Each asynchronous operation has a 250 ms budget. */
    proofStore?: QuicknetProofStore;
}

function readRecord(
    round: number,
    stored: unknown,
    verify: typeof verifyQuicknet,
): QuicknetBeacon | undefined {
    if (!stored || typeof stored !== "object") return;
    try {
        const {
            version,
            chainHash,
            round: recorded,
            signature,
        } = stored as Partial<QuicknetProofRecord>;
        if (
            version !== 1 ||
            chainHash !== QUICKNET.chainHash ||
            recorded !== round ||
            typeof signature !== "string" ||
            !verify(round, signature)
        )
            return;
        return {
            round,
            signature: signature.toLowerCase(),
            randomness: bytesToHex(quicknetRandomness(signature)),
        };
    } catch {
        return;
    }
}

/** Check the record against a separately committed round, without consulting any cache or relay. */
export function verifyStoredQuicknetProof(
    round: number,
    stored: unknown,
): QuicknetBeacon | undefined {
    return readRecord(round, stored, verifyQuicknet);
}

// Persistence is optional. A stalled store must not prevent a relay read or hold settlement open.
async function useStore<T>(action: () => Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
    let timer: ReturnType<typeof setTimeout>;
    let cancel: () => void;
    const timeout = new Promise<undefined>((resolve) => {
        cancel = () => resolve(undefined);
        timer = setTimeout(cancel, 250);
        signal?.addEventListener("abort", cancel, { once: true });
    });
    try {
        return await Promise.race([action(), timeout]);
    } catch {
        return;
    } finally {
        clearTimeout(timer!);
        signal?.removeEventListener("abort", cancel!);
        signal?.throwIfAborted();
    }
}

export interface QuicknetVerifier {
    verify: typeof verifyQuicknet;
    fetchRound: typeof fetchRound;
    /** Return a verified round from this instance, or fetch and verify it on a miss. */
    readRound(round: number, options?: QuicknetReadOptions): Promise<QuicknetBeacon>;
}

/** Reuse successful BLS checks for the same pinned round and proof within this instance. */
export function createQuicknetVerifier(capacity = 32): QuicknetVerifier {
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 256)
        throw new RangeError("Quicknet verifier capacity must be between 1 and 256");

    const recent = new Map<number, Uint8Array>();
    const persisted = new WeakMap<QuicknetProofStore, number>();
    function remember(round: number, proof: Uint8Array) {
        recent.delete(round);
        recent.set(round, proof);
        if (recent.size > capacity) recent.delete(recent.keys().next().value!);
    }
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
            remember(round, proof);
            return true;
        } catch {
            return false;
        }
    };
    return {
        verify,
        fetchRound: (round, options = {}) => fetchVerifiedRound(round, options, verify),
        async readRound(round, options = {}) {
            const { proofStore, signal } = options;
            signal?.throwIfAborted();
            timeOfRound(round);
            const known = recent.get(round);
            let result: QuicknetBeacon | undefined;
            if (known) {
                remember(round, known);
                result = {
                    round,
                    signature: bytesToHex(known),
                    randomness: bytesToHex(quicknetRandomness(known)),
                };
            } else if (proofStore) {
                const stored = await useStore(() => proofStore.load(round), signal);
                result = readRecord(round, stored, verify);
                if (result) persisted.set(proofStore, round);
                else persisted.delete(proofStore);
            }
            result ??= await fetchVerifiedRound(round, options, verify);
            signal?.throwIfAborted();
            if (proofStore && persisted.get(proofStore) !== round) {
                const record: QuicknetProofRecord = {
                    version: 1,
                    chainHash: QUICKNET.chainHash,
                    round,
                    signature: result.signature,
                };
                if (
                    await useStore(async () => {
                        await proofStore.save(record);
                        return true;
                    }, signal)
                ) {
                    persisted.set(proofStore, round);
                }
            }
            return result;
        },
    };
}

export function fetchRound(
    round: number,
    options: QuicknetFetchOptions = {},
): Promise<QuicknetBeacon> {
    return fetchVerifiedRound(round, options, verifyQuicknet);
}

export interface QuicknetWaitOptions extends QuicknetFetchOptions {
    maxWaitMs?: number;
    /** Untrusted versioned record. Verify after the scheduled time, falling back to relays. */
    proofRecord?: unknown;
}

/** Wait for the committed round's scheduled time, then verify a supplied record or read relays. */
export async function waitForQuicknetRound(
    round: number,
    options: QuicknetWaitOptions = {},
): Promise<QuicknetBeacon> {
    const { maxWaitMs = 30_000, retryNotFound = true, proofRecord, ...fetchOptions } = options;
    const delay = timeOfRound(round) * 1000 - Date.now();
    if (!Number.isInteger(maxWaitMs) || maxWaitMs < 0 || maxWaitMs > 0x7fff_ffff) {
        throw new RangeError("Quicknet maxWaitMs must be between 0 and 2147483647");
    }
    fetchOptions.signal?.throwIfAborted();
    if (delay > maxWaitMs) throw new RangeError("Quicknet round exceeds the wait limit");
    if (delay > 0) await waitForPublication(delay, fetchOptions.signal);
    fetchOptions.signal?.throwIfAborted();
    const verified = verifyStoredQuicknetProof(round, proofRecord);
    fetchOptions.signal?.throwIfAborted();
    return verified ?? fetchRound(round, { ...fetchOptions, retryNotFound });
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
