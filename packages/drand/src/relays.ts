import { checkedRound, type DrandChain } from "./chain";
import type { DrandProof } from "./proof";
import { sleep } from "./sleep";

export const DRAND_RELAYS: readonly string[] = [
    "https://api.drand.sh",
    "https://api2.drand.sh",
    "https://api3.drand.sh",
    "https://drand.cloudflare.com",
];

/** Where `relay`, by default the first of `DRAND_RELAYS`, serves the proof of `round`. */
export function drandProofUrl(chain: DrandChain, round: number, relay = DRAND_RELAYS[0]): string {
    return `${relay.replace(/\/+$/, "")}/${chain.chainHash}/public/${checkedRound(round)}`;
}

export interface DrandFetchOptions {
    /** Base URLs to race. Defaults to `DRAND_RELAYS`. Redirects are not followed. */
    relays?: readonly string[];
    /** Has to honor the signal it is given, which closes requests and response streams. */
    fetch?: typeof globalThis.fetch;
    /** Budget for all relays, retries included, in milliseconds. Defaults to 2500. */
    timeoutMs?: number;
    signal?: AbortSignal;
    /**
     * Ask a relay that answers 404 or 425 up to three more times. The waits add up to 1400 ms for
     * 404 and to 5600 ms for 425, so allow about 8500 ms to reach the last attempt after a 425.
     */
    retryNotFound?: boolean;
}

/** No relay returned a signature that verifies. `cause` holds the reasons. */
export class DrandProofUnavailableError extends Error {
    constructor(
        readonly round: number,
        cause: unknown,
    ) {
        super(`No verified drand proof for round ${round}`, { cause });
        this.name = "DrandProofUnavailableError";
    }
}

// A proof takes a few hundred bytes. This counts the decoded stream, because Content-Length can be
// missing or count compressed bytes.
const MAX_REPLY_BYTES = 4096;

async function readReply(
    reply: Response,
    signal: AbortSignal,
): Promise<Partial<DrandProof> | null> {
    if (!reply.body) throw new Error("Missing beacon response");
    const reader = reply.body.getReader();
    const cancel = () => void reader.cancel().catch(() => {});
    signal.addEventListener("abort", cancel, { once: true });
    try {
        const bytes = new Uint8Array(MAX_REPLY_BYTES);
        let length = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) return JSON.parse(new TextDecoder().decode(bytes.subarray(0, length)));
            if (length + value.byteLength > MAX_REPLY_BYTES) {
                cancel();
                throw new RangeError(`Beacon response exceeds ${MAX_REPLY_BYTES} bytes`);
            }
            bytes.set(value, length);
            length += value.byteLength;
        }
    } finally {
        signal.removeEventListener("abort", cancel);
        reader.releaseLock();
    }
}

const discard = (reply: Response) => void reply.body?.cancel().catch(() => {});

/** Asks all relays at once and returns the first proof that `prove` makes of a reply. */
export async function raceRelays(
    chain: DrandChain,
    round: number,
    prove: (signature: string) => DrandProof | undefined,
    options: DrandFetchOptions,
): Promise<DrandProof> {
    const { relays = DRAND_RELAYS, fetch = globalThis.fetch, signal: caller } = options;
    checkedRound(round);
    if (relays.length === 0) throw new RangeError("At least one drand relay is required");
    caller?.throwIfAborted();
    const settled = new AbortController();
    const signals = [AbortSignal.timeout(options.timeoutMs ?? 2500), settled.signal];
    if (caller) signals.push(caller);
    const signal = AbortSignal.any(signals);

    async function ask(relay: string): Promise<DrandProof> {
        const url = drandProofUrl(chain, round, relay);
        // A relay must not pick the host that gets a request. Some runtimes refuse "error" here.
        const init = { signal, redirect: "manual" } as const;
        let reply = await fetch(url, init);
        for (const delay of options.retryNotFound ? [200, 400, 800] : []) {
            if (reply.status !== 404 && reply.status !== 425) break;
            discard(reply);
            // A relay that calls the round too early can be seconds behind the caller's clock.
            await sleep(reply.status === 425 ? 4 * delay : delay, signal);
            reply = await fetch(url, { ...init, cache: "no-store" });
        }
        if (!reply.ok) {
            discard(reply);
            throw new Error(`${relay} returned HTTP ${reply.status}`);
        }
        const body = await readReply(reply, signal);
        const proof =
            body?.round === round && typeof body.signature === "string" && prove(body.signature);
        if (!proof) throw new Error(`${relay} returned an invalid drand proof for round ${round}`);
        return proof;
    }

    try {
        const aborted = new Promise<never>((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
        return await Promise.race([Promise.any(relays.map(ask)), aborted]);
    } catch (cause) {
        caller?.throwIfAborted();
        throw new DrandProofUnavailableError(round, cause);
    } finally {
        settled.abort();
    }
}
