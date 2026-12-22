import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { checkedRound, isRound, timeOfRound, type DrandChain } from "./chain";
import { parseDrandProofRecord, type DrandProof } from "./proof";
import { raceRelays, type DrandFetchOptions } from "./relays";
import { sleep } from "./sleep";
import { useStore, type DrandProofStore } from "./store";

export interface DrandWaitOptions extends DrandFetchOptions {
    /** Longest wait for the round to be due, in milliseconds. Defaults to 30000. */
    maxWaitMs?: number;
    /** A stored record to try before the relays. */
    proofRecord?: unknown;
}

export interface DrandReadOptions extends DrandFetchOptions {
    proofStore?: DrandProofStore;
}

const CACHED_ROUNDS = 32;

/**
 * Client for one chain. Pass the `verify` of the library your contract uses, so that both agree.
 * @example
 * const drand = createDrandClient(QUICKNET, Quicknet.verify);
 * const { signature } = await drand.waitForRound(round);
 */
export function createDrandClient(
    chain: DrandChain,
    verify: (round: number, proof: Uint8Array) => boolean,
) {
    const cache = new Map<number, { signature: string; savedIn: WeakSet<DrandProofStore> }>();

    function prove(round: number, signature: string | Uint8Array): DrandProof | undefined {
        try {
            // Verify the copy that is kept, since the caller may write to its buffer later.
            const hex =
                typeof signature === "string" ? signature.toLowerCase() : bytesToHex(signature);
            if (!isRound(round) || hex.length !== 2 * chain.signatureBytes) return;
            let known = cache.get(round);
            if (known?.signature !== hex) {
                if (!verify(round, hexToBytes(hex))) return;
                known = { signature: hex, savedIn: new WeakSet() };
            }
            cache.delete(round);
            cache.set(round, known);
            if (cache.size > CACHED_ROUNDS) cache.delete(cache.keys().next().value!);
            return { round, signature: hex, randomness: bytesToHex(sha256(hexToBytes(hex))) };
        } catch {
            return;
        }
    }

    function verifyStoredProof(round: number, record: unknown): DrandProof | undefined {
        const parsed = parseDrandProofRecord(chain, round, record);
        return parsed && prove(round, parsed.signature);
    }

    function fetchRound(round: number, options: DrandFetchOptions = {}): Promise<DrandProof> {
        return raceRelays(chain, round, (signature) => prove(round, signature), options);
    }

    async function waitForRound(
        round: number,
        options: DrandWaitOptions = {},
    ): Promise<DrandProof> {
        const { maxWaitMs = 30_000, retryNotFound = true, proofRecord, signal } = options;
        const delay = timeOfRound(chain, round) * 1000 - Date.now();
        // A timer with a longer delay fires at once.
        if (!Number.isInteger(maxWaitMs) || maxWaitMs < 0 || maxWaitMs > 0x7fff_ffff)
            throw new RangeError("drand maxWaitMs must be between 0 and 2147483647");
        signal?.throwIfAborted();
        if (delay > maxWaitMs) throw new RangeError("drand round exceeds the wait limit");
        if (delay > 0) await sleep(delay, signal);
        return (
            verifyStoredProof(round, proofRecord) ??
            fetchRound(round, { ...options, retryNotFound })
        );
    }

    async function readRound(round: number, options: DrandReadOptions = {}): Promise<DrandProof> {
        const { proofStore, signal } = options;
        signal?.throwIfAborted();
        const known = cache.get(checkedRound(round));
        let proof = known && prove(round, known.signature);
        if (!proof && proofStore) {
            const stored = await useStore(() => proofStore.load(round), signal);
            proof = verifyStoredProof(round, stored);
            if (proof) cache.get(round)?.savedIn.add(proofStore);
        }
        proof ??= await fetchRound(round, options);
        if (proofStore && !cache.get(round)?.savedIn.has(proofStore)) {
            const { signature } = proof;
            await useStore(async () => {
                await proofStore.save({ version: 1, chainHash: chain.chainHash, round, signature });
                cache.get(round)?.savedIn.add(proofStore);
            }, signal);
        }
        return proof;
    }

    return {
        /** Whether `signature`, hex or bytes, is the chain's over `round`. Never throws. */
        verify: (round: number, signature: string | Uint8Array): boolean =>
            prove(round, signature) !== undefined,
        /** The proof in `record`, or undefined if it is not a record of `round` that verifies. */
        verifyStoredProof,
        /** Race the relays for the proof of `round`. */
        fetchRound,
        /** Sleep until `round` is due, then return its proof from `proofRecord` or the relays. */
        waitForRound,
        /**
         * The proof of `round` from memory, else from `proofStore`, else from the relays. A store
         * that fails or takes longer than 250 ms is skipped. The next read offers it the proof again.
         */
        readRound,
    };
}
