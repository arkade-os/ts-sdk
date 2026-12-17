import { bytesToHex, equalBytes, hexToBytes, isBytes } from "@noble/curves/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { isRound } from "./quicknet-round";

type Signature = string | Uint8Array;
type Verify = (round: number, signature: Signature) => boolean;

export interface BeaconProof {
    round: number;
    signature: string;
    randomness: string;
}

export interface BeaconFetchOptions {
    relays?: readonly string[];
    /** Honor the supplied signal to close outstanding requests and response streams. */
    fetch?: typeof globalThis.fetch;
    /** Overall relay budget in milliseconds, including retries. Defaults to 2500. */
    timeoutMs?: number;
    signal?: AbortSignal;
    /**
     * Retry the same unpublished round up to three times within the original budget.
     * HTTP 404 waits total 1400 ms. HTTP 425 waits total 5600 ms, so allow that
     * plus network time (for example 8500 ms) to reach the last attempt.
     */
    retryNotFound?: boolean;
}

export interface BeaconProofRecord {
    version: 1;
    chainHash: string;
    round: number;
    signature: string;
}

export interface BeaconProofStore {
    load(round: number): Promise<unknown>;
    save(record: BeaconProofRecord): Promise<void>;
}

export interface BeaconReadOptions extends BeaconFetchOptions {
    /** Each operation has a 250 ms budget. */
    proofStore?: BeaconProofStore;
}

export interface BeaconWaitOptions extends BeaconFetchOptions {
    maxWaitMs?: number;
    /** Reverify this record after the scheduled time, falling back to relays. */
    proofRecord?: unknown;
}

export interface BeaconVerifier {
    verify: Verify;
    fetchRound(round: number, options?: BeaconFetchOptions): Promise<BeaconProof>;
    readRound(round: number, options?: BeaconReadOptions): Promise<BeaconProof>;
}

export function parseBeaconSignature(
    signature: Signature,
    length: number,
    name: string,
): Uint8Array {
    if (
        (typeof signature === "string" && signature.length !== length * 2) ||
        (typeof signature !== "string" && !isBytes(signature))
    ) {
        throw new RangeError(`${name} signature must be ${length} bytes`);
    }
    const proof = typeof signature === "string" ? hexToBytes(signature) : signature;
    if (proof.length !== length) throw new RangeError(`${name} signature must be ${length} bytes`);
    return proof;
}

// Both chains publish a few hundred bytes per round. Count bytes from the
// decoded stream, even for compressed replies or a missing Content-Length.
const MAX_PROOF_BYTES = 4096;

async function readRelayProof(
    reply: Response,
    signal: AbortSignal,
): Promise<Partial<BeaconProof> | null> {
    if (!reply.body) throw new Error("Missing beacon response");
    const reader = reply.body.getReader();
    const cancel = () => {
        void reader.cancel().catch(() => {});
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
        const bytes = new Uint8Array(MAX_PROOF_BYTES);
        let length = 0;
        for (;;) {
            const { done, value } = await reader.read();
            signal.throwIfAborted();
            if (done) break;
            if (value.byteLength > bytes.length - length) {
                cancel();
                throw new RangeError("Beacon response exceeds 4096 bytes");
            }
            bytes.set(value, length);
            length += value.byteLength;
        }
        return JSON.parse(new TextDecoder().decode(bytes.subarray(0, length)));
    } finally {
        signal.removeEventListener("abort", cancel);
        reader.releaseLock();
    }
}

interface BeaconProtocol {
    name: string;
    chainHash: string;
    relays: readonly string[];
    timeOfRound(round: number): number;
    signatureBytes(signature: Signature): Uint8Array;
    verify: Verify;
    UnavailableError: new (round: number, cause: unknown) => Error;
}

export function createBeaconProtocol({
    name,
    chainHash,
    relays: defaultRelays,
    timeOfRound,
    signatureBytes,
    verify: verifySignature,
    UnavailableError,
}: BeaconProtocol) {
    function randomness(signature: Signature): Uint8Array {
        return sha256(signatureBytes(signature));
    }

    function deriveDraw(proof: Signature, domain: Uint8Array, ticket: Uint8Array, slot: number) {
        if (!Number.isInteger(slot) || slot < 0 || slot > 255) {
            throw new RangeError(`${name} draw slot must be an unsigned byte`);
        }
        if (domain.length === 0) throw new RangeError(`${name} draw domain is required`);
        return sha256
            .create()
            .update(domain)
            .update(signatureBytes(proof))
            .update(ticket)
            .update(Uint8Array.of(slot))
            .digest();
    }

    function asProof(round: number, raw: Signature): BeaconProof {
        return {
            round,
            signature: typeof raw === "string" ? raw.toLowerCase() : bytesToHex(raw),
            randomness: bytesToHex(randomness(raw)),
        };
    }

    function readRecord(round: number, stored: unknown, verify: Verify): BeaconProof | undefined {
        if (!stored || typeof stored !== "object") return;
        try {
            const record = stored as Partial<BeaconProofRecord>;
            const signature = record.signature;
            if (
                record.version !== 1 ||
                record.chainHash !== chainHash ||
                record.round !== round ||
                typeof signature !== "string" ||
                !verify(round, signature)
            )
                return;
            return asProof(round, signature);
        } catch {
            return;
        }
    }

    function verifyStoredProof(round: number, stored: unknown): BeaconProof | undefined {
        return readRecord(round, stored, verifySignature);
    }

    async function fetchVerifiedRound(
        round: number,
        options: BeaconFetchOptions,
        verify: Verify,
    ): Promise<BeaconProof> {
        timeOfRound(round);
        const relays = options.relays ?? defaultRelays;
        if (relays.length === 0) throw new RangeError(`At least one ${name} relay is required`);
        const request = options.fetch ?? globalThis.fetch;
        const timeout = AbortSignal.timeout(options.timeoutMs ?? 2500);
        const cancel = new AbortController();
        const signal = AbortSignal.any(
            options.signal ? [timeout, cancel.signal, options.signal] : [timeout, cancel.signal],
        );
        signal.throwIfAborted();
        try {
            const requests = Promise.any(
                relays.map(async (relay) => {
                    const url = `${relay.replace(/\/+$/, "")}/${chainHash}/public/${round}`;
                    let reply = await request(url, { signal });
                    signal.throwIfAborted();
                    if (options.retryNotFound) {
                        for (const delay of [200, 400, 800]) {
                            if (reply.status !== 404 && reply.status !== 425) break;
                            void reply.body?.cancel().catch(() => {});
                            // A relay reporting a future beacon may be several seconds
                            // behind the caller. Keep the same three-retry limit.
                            await waitForPublication(
                                reply.status === 425 ? delay * 4 : delay,
                                signal,
                            );
                            signal.throwIfAborted();
                            reply = await request(url, { signal, cache: "no-store" });
                            signal.throwIfAborted();
                        }
                    }
                    if (!reply.ok) {
                        void reply.body?.cancel().catch(() => {});
                        throw new Error(`${relay} returned HTTP ${reply.status}`);
                    }
                    const body = await readRelayProof(reply, signal);
                    signal.throwIfAborted();
                    if (
                        body?.round !== round ||
                        typeof body.signature !== "string" ||
                        !verify(round, body.signature)
                    ) {
                        throw new Error(
                            `${relay} returned an invalid ${name} proof for round ${round}`,
                        );
                    }
                    return asProof(round, body.signature);
                }),
            );
            const aborted = new Promise<never>((_, reject) => {
                signal.throwIfAborted();
                signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            });
            const beacon = await Promise.race([requests, aborted]);
            signal.throwIfAborted();
            return beacon;
        } catch (cause) {
            options.signal?.throwIfAborted();
            throw new UnavailableError(round, cause);
        } finally {
            cancel.abort();
        }
    }

    function fetchRound(round: number, options: BeaconFetchOptions = {}): Promise<BeaconProof> {
        return fetchVerifiedRound(round, options, verifySignature);
    }

    async function waitForRound(
        round: number,
        options: BeaconWaitOptions = {},
    ): Promise<BeaconProof> {
        const { maxWaitMs = 30_000, retryNotFound = true, proofRecord, ...fetchOptions } = options;
        const delay = timeOfRound(round) * 1000 - Date.now();
        if (!Number.isInteger(maxWaitMs) || maxWaitMs < 0 || maxWaitMs > 0x7fff_ffff) {
            throw new RangeError(`${name} maxWaitMs must be between 0 and 2147483647`);
        }
        fetchOptions.signal?.throwIfAborted();
        if (delay > maxWaitMs) throw new RangeError(`${name} round exceeds the wait limit`);
        if (delay > 0) await waitForPublication(delay, fetchOptions.signal);
        fetchOptions.signal?.throwIfAborted();
        const verified = verifyStoredProof(round, proofRecord);
        fetchOptions.signal?.throwIfAborted();
        return verified ?? fetchRound(round, { ...fetchOptions, retryNotFound });
    }

    function createVerifier(capacity = 32): BeaconVerifier {
        if (!Number.isInteger(capacity) || capacity < 1 || capacity > 256)
            throw new RangeError(`${name} verifier capacity must be between 1 and 256`);

        const recent = new Map<number, Uint8Array>();
        const persisted = new WeakMap<BeaconProofStore, number>();
        function remember(round: number, proof: Uint8Array) {
            recent.delete(round);
            recent.set(round, proof);
            if (recent.size > capacity) recent.delete(recent.keys().next().value!);
        }
        const verify: Verify = (round, signature) => {
            if (!isRound(round)) return false;
            try {
                // Buffer.slice can alias caller memory. Verify and retain the same private copy.
                const proof = new Uint8Array(signatureBytes(signature));
                const known = recent.get(round);
                if ((!known || !equalBytes(known, proof)) && !verifySignature(round, proof))
                    return false;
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
                let result: BeaconProof | undefined;
                if (known) {
                    remember(round, known);
                    result = asProof(round, known);
                } else if (proofStore) {
                    const stored = await useStore(() => proofStore.load(round), signal);
                    result = readRecord(round, stored, verify);
                    if (result) persisted.set(proofStore, round);
                    else persisted.delete(proofStore);
                }
                result ??= await fetchVerifiedRound(round, options, verify);
                signal?.throwIfAborted();
                if (proofStore && persisted.get(proofStore) !== round) {
                    const record: BeaconProofRecord = {
                        version: 1,
                        chainHash,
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

    return { randomness, deriveDraw, verifyStoredProof, waitForRound, fetchRound, createVerifier };
}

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
