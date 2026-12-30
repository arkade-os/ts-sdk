import { AbstractSimplePool, type SubCloser } from "nostr-tools/abstract-pool";
import { verifyEvent, type Event } from "nostr-tools/pure";
import {
    MAX_CARD_AGE_SECONDS,
    SOLVER_CARD_KIND,
    type CardTransportContext,
    type TransportCard,
} from "./cardTransports.ts";
import { MAX_RELAYS, type Network } from "./types.ts";

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 30_000;
const CARD_LIMIT = 256;
const EVENT_LIMIT = 1_024;
const CONTENT_LIMIT = 100_000;

export type NostrReaderPool = Pick<AbstractSimplePool, "subscribeMany">;

function isCardEvent(event: Event, network: Network, now: number): boolean {
    if (
        !event ||
        event.kind !== SOLVER_CARD_KIND ||
        !Number.isSafeInteger(event.created_at) ||
        Math.abs(event.created_at - now) > MAX_CARD_AGE_SECONDS ||
        typeof event.content !== "string" ||
        event.content.length > CONTENT_LIMIT ||
        !Array.isArray(event.tags) ||
        event.tags.length > 32 ||
        !event.tags.every(
            (tag) =>
                Array.isArray(tag) &&
                tag.length <= 8 &&
                tag.every((value) => typeof value === "string" && value.length <= 1_024),
        )
    )
        return false;
    const identifiers = event.tags.filter((tag) => tag[0] === "d");
    return identifiers.length === 1 && identifiers[0]?.[1] === network;
}

function toCard(event: Event): TransportCard {
    let card: unknown = null;
    try {
        card = JSON.parse(event.content);
    } catch {
        /* The newest authenticated event still replaces older cards. */
    }
    return { pubkey: event.pubkey, createdAt: event.created_at, card };
}

async function createPool(timeoutMs: number): Promise<AbstractSimplePool> {
    const websocketImplementation = globalThis.WebSocket ?? (await nodeWebSocket());
    return new AbstractSimplePool({
        verifyEvent,
        websocketImplementation,
        maxWaitForConnection: timeoutMs,
    });
}

async function nodeWebSocket(): Promise<typeof WebSocket> {
    const { default: NodeSocket } = await import("ws");
    class RelaySocket extends NodeSocket {
        constructor(url: string) {
            super(url);
            // The pool removes onerror before closing an unfinished connection.
            this.on("error", () => {});
        }
    }
    return RelaySocket as unknown as typeof globalThis.WebSocket;
}

export async function readNostrCards(
    { network, now, signal }: CardTransportContext,
    relays: readonly string[],
    sharedPool?: NostrReaderPool,
    timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<TransportCard[]> {
    signal?.throwIfAborted();
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
        throw new Error(`timeoutMs must be between 1 and ${MAX_TIMEOUT_MS}`);
    }
    if (relays.length === 0 || relays.length > MAX_RELAYS) {
        throw new Error(`Nostr discovery requires between 1 and ${MAX_RELAYS} relays`);
    }
    const ownedPool = sharedPool ? undefined : await createPool(timeoutMs);
    const pool = (sharedPool ?? ownedPool)!;
    const filter = {
        kinds: [SOLVER_CARD_KIND],
        "#d": [network],
        since: now - MAX_CARD_AGE_SECONDS,
        limit: CARD_LIMIT,
    };
    const latest = new Map<string, Event>();
    let candidates = 0;

    const receive = (event: Event) => {
        if (candidates >= EVENT_LIMIT) return;
        candidates++;
        if (!isCardEvent(event, network, now)) return;
        const previous = latest.get(event.pubkey);
        if (!previous && latest.size >= CARD_LIMIT) return;
        const newer =
            !previous ||
            event.created_at > previous.created_at ||
            (event.created_at === previous.created_at && event.id < previous.id);
        if (newer && verifyEvent(event)) latest.set(event.pubkey, event);
    };

    const readRelay = async (url: string): Promise<boolean> => {
        let subscription: SubCloser | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let abort: (() => void) | undefined;
        let finished = false;
        try {
            return await new Promise<boolean>((resolve) => {
                const finish = (answered: boolean) => {
                    if (finished) return;
                    finished = true;
                    resolve(answered);
                };
                abort = () => finish(false);
                timer = setTimeout(abort, timeoutMs);
                signal?.addEventListener("abort", abort, { once: true });
                subscription = pool.subscribeMany([url], filter, {
                    maxWait: timeoutMs + 1,
                    // The pool also emits EOSE on close. Let a synchronous close take precedence.
                    oneose: () => queueMicrotask(() => finish(true)),
                    onclose: () => finish(false),
                    onevent: (event) => {
                        if (!finished) receive(event);
                    },
                });
            });
        } catch {
            return false;
        } finally {
            finished = true;
            clearTimeout(timer);
            if (abort) signal?.removeEventListener("abort", abort);
            try {
                void Promise.resolve(subscription?.close()).catch(() => {});
            } catch {
                /* Other relays may have answered. */
            }
        }
    };

    try {
        signal?.throwIfAborted();
        const answered = await Promise.all(relays.map(readRelay));
        signal?.throwIfAborted();
        if (latest.size === 0 && !answered.some(Boolean))
            throw new Error("no Nostr discovery relay answered");
        return [...latest.values()].sort((a, b) => (a.pubkey < b.pubkey ? -1 : 1)).map(toCard);
    } finally {
        ownedPool?.destroy();
    }
}
