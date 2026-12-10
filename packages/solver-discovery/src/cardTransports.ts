import type { Card, IndexSolver, Network } from "./types.ts";
import type { NostrReaderPool } from "./nostrCardReader.ts";

/** Nostr kind of the event carrying a solver's signed card; its `d` tag is the network. */
export const SOLVER_CARD_KIND = 38859;
export const MAX_CARD_AGE_SECONDS = 7200;

export interface TransportCard {
    pubkey: string;
    /** Authenticated publication time, in Unix seconds. */
    createdAt: number;
    card: unknown;
}

export interface TransportCardFetcher {
    /** Latest authenticated delivery per listed author for this network. */
    fetch(solvers: readonly IndexSolver[], network: Network): Promise<TransportCard[]>;
}

export interface CardTransportContext {
    network: Network;
    now: number;
    signal?: AbortSignal;
}

export interface OpenCardDiscovery {
    cards: readonly TransportCard[];
    /** Caller-approved Nostr RFQ relays for v0 markets admitted by this transport. */
    quoteRelays: readonly string[];
}

/** Adapters authenticate the delivery (author, network and time). Discovery verifies the signed card itself. */
export interface CardTransport {
    readonly name: string;
    resolve?(
        context: CardTransportContext,
        solvers: readonly IndexSolver[],
    ): Promise<readonly TransportCard[]>;
    discover?(context: CardTransportContext): Promise<OpenCardDiscovery>;
}

export interface NostrCardTransportOptions {
    readonly relays: readonly string[];
    /** Shared pool to borrow when running the default reader. */
    readonly pool?: NostrReaderPool;
    /** Default reader deadline in milliseconds. Defaults to 5000. */
    readonly timeoutMs?: number;
    /** An override must authenticate the event signature, author, network `d` tag and timestamp. */
    fetch?(
        context: CardTransportContext,
        relays: readonly string[],
    ): Promise<readonly TransportCard[]>;
    resolve?: CardTransport["resolve"];
}

export function nostrCardTransport({
    relays,
    fetch,
    resolve,
    pool,
    timeoutMs,
}: NostrCardTransportOptions): CardTransport & Required<Pick<CardTransport, "discover">> {
    return {
        name: "nostr",
        resolve,
        async discover(context) {
            const normalized = relays.map(normalizeRelay);
            if (normalized.length === 0 || normalized.includes(undefined)) {
                throw new Error(
                    "expected ws[s]:// discovery relay URLs without credentials or fragments",
                );
            }
            const quoteRelays = [
                ...new Set(normalized.filter((relay): relay is string => relay !== undefined)),
            ];
            const cards = fetch
                ? await fetch(context, quoteRelays)
                : await (await import("./nostrCardReader.ts")).readNostrCards(
                      context,
                      quoteRelays,
                      pool,
                      timeoutMs,
                  );
            return { cards, quoteRelays };
        },
    };
}

function normalizeRelay(value: string): string | undefined {
    if (
        !/^wss?:\/\/[^/?#]+/i.test(value) ||
        /^wss?:\/\/[^/?#]*@/i.test(value) ||
        value.includes("#")
    )
        return;
    try {
        const url = new URL(value);
        if (url.hostname && !url.username && !url.password) return url.href;
    } catch {
        return;
    }
}

function normalizedRelays(relays: readonly string[]): string[] {
    return [
        ...new Set(
            relays.map(normalizeRelay).filter((relay): relay is string => relay !== undefined),
        ),
    ];
}

export function scopedQuoteRelays(card: Card, allowed: readonly string[]): string[] {
    const advertised = new Set(normalizedRelays(card.transports?.nostr.relays ?? []));
    return normalizedRelays(allowed).filter((relay) => advertised.has(relay));
}

export function latestTransportCards<T extends TransportCard>(
    delivered: Iterable<T>,
): Map<string, [T, ...T[]]> {
    const latest = new Map<string, [T, ...T[]]>();
    for (const entry of delivered) {
        if (typeof entry?.pubkey !== "string" || !Number.isFinite(entry.createdAt)) continue;
        const held = latest.get(entry.pubkey);
        if (!held || entry.createdAt > held[0].createdAt) latest.set(entry.pubkey, [entry]);
        else if (entry.createdAt === held[0].createdAt) held.push(entry);
    }
    return latest;
}
