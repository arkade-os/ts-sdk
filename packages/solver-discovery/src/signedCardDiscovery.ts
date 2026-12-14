import type { DiscoveredMarket, SourceReport } from "./discovery.ts";
import {
    MAX_CARD_AGE_SECONDS,
    latestTransportCards,
    scopedQuoteRelays,
    type CardTransport,
    type CardTransportContext,
    type OpenCardDiscovery,
    type TransportCard,
} from "./cardTransports.ts";
import { verifyCardSig } from "./canonical.ts";
import { indexMarketFromCard } from "./project.ts";
import {
    stableStringify,
    type Card,
    type IndexMarket,
    type IndexSolver,
    type Market,
    type Network,
} from "./types.ts";
import { cardErrors } from "./validate.ts";

export interface Listing {
    report: SourceReport;
    markets: IndexMarket[];
    solvers: IndexSolver[];
    stale?: boolean;
    expired?: boolean;
    delivered?: Set<string>;
}

function signedCardRejection(
    card: Partial<Card>,
    network: Network,
    ageSeconds: number,
): string | undefined {
    if (card.markets === undefined) return "a pointer carries no markets";
    if (!verifyCardSig(card)) return "sig does not verify against discovery_pubkey";
    const errors = cardErrors(card, network);
    if (errors.length > 0) return `invalid card: ${errors.join("; ")}`;
    if (!(ageSeconds <= MAX_CARD_AGE_SECONDS))
        return `stale: published ${ageSeconds}s ago, max ${MAX_CARD_AGE_SECONDS}s`;
    if (!(-ageSeconds <= MAX_CARD_AGE_SECONDS))
        return `dated ${-ageSeconds}s in the future, max ${MAX_CARD_AGE_SECONDS}s`;
    return undefined;
}

function projectTransportCard(card: Card, label: string, warnings: string[]): IndexMarket[] {
    const markets: IndexMarket[] = [];
    for (const market of card.markets ?? []) {
        const projected = indexMarketFromCard(card, market);
        if (projected.ok) markets.push(projected.market);
        else warnings.push(`${label}: held out, no v0 asset id: ${projected.excluded}`);
    }
    return markets;
}

/** A pin also keeps a canonical-only market, such as an EVM leg, that a registry listing holds out. */
export function pinnedIndexMarket(card: Card, market: Market): IndexMarket {
    const projected = indexMarketFromCard(card, market);
    if (projected.ok) return projected.market;
    const entry: IndexMarket = { ...market, solver: card.name };
    if (card.discovery_pubkey) entry.discovery_pubkey = card.discovery_pubkey;
    if (card.transports) entry.transports = card.transports;
    return entry;
}

export function fetchError(error: unknown): string {
    if (error instanceof Error) return error.message;
    try {
        return String(error);
    } catch {
        // A rejection can refuse conversion, e.g. Object.create(null).
        return "unprintable error";
    }
}

export async function resolveTransportCards(
    listings: Listing[],
    transports: readonly CardTransport[],
    context: CardTransportContext,
): Promise<void> {
    const identities = new Map<string, IndexSolver>();
    for (const { solvers } of listings)
        for (const solver of solvers) identities.set(stableStringify(solver), solver);
    if (identities.size === 0) return;
    const solvers = [...identities.values()];
    const results = await Promise.all(
        transports
            .filter((transport) => transport.resolve)
            .map(async (transport) => {
                try {
                    const cards = await transport.resolve!(context, solvers);
                    if (!Array.isArray(cards)) throw new Error("fetch did not return an array");
                    return { cards };
                } catch (error) {
                    return { cards: [], warning: `${transport.name}: ${fetchError(error)}` };
                }
            }),
    );
    const latest = latestTransportCards(results.flatMap(({ cards }) => cards));
    for (const listing of listings) {
        if (listing.solvers.length === 0) continue;
        for (const { warning } of results) if (warning) listing.report.warnings.push(warning);
        for (const solver of listing.solvers) {
            const found = latest.get(solver.discovery_pubkey)?.[0];
            if (!found) continue;
            const card = found.card as Card | null;
            const rejection =
                card?.discovery_pubkey !== solver.discovery_pubkey || card.name !== solver.name
                    ? "name or discovery_pubkey does not match the listing"
                    : signedCardRejection(card, context.network, context.now - found.createdAt);
            if (rejection || !card) {
                listing.report.warnings.push(
                    `transport card for ${solver.name} ignored: ${rejection}`,
                );
                continue;
            }
            const markets =
                listing.report.sourceType === "local"
                    ? (card.markets ?? []).map((market) => pinnedIndexMarket(card, market))
                    : projectTransportCard(
                          card,
                          `transport card for ${solver.name}`,
                          listing.report.warnings,
                      );
            listing.markets = listing.markets
                .filter((m) => m.solver !== solver.name)
                .concat(markets);
            listing.report.marketCount = listing.markets.length;
            listing.report.ok ||= markets.length > 0;
            (listing.delivered ??= new Set()).add(solver.name);
        }
    }
}

interface OpenTransportResult extends OpenCardDiscovery {
    report: SourceReport;
}

export function discoverTransportCards(
    transports: readonly CardTransport[],
    context: CardTransportContext,
): Promise<OpenTransportResult[]> {
    return Promise.all(
        transports
            .filter((transport) => transport.discover)
            .map(async (transport) => {
                const report: SourceReport = {
                    source: transport.name,
                    sourceType: "transport",
                    ok: false,
                    marketCount: 0,
                    warnings: [],
                };
                try {
                    context.signal?.throwIfAborted();
                    const { cards, quoteRelays } = await transport.discover!(context);
                    context.signal?.throwIfAborted();
                    if (!Array.isArray(cards)) throw new Error("fetch did not return an array");
                    if (!Array.isArray(quoteRelays))
                        throw new Error("expected an array of quote relays");
                    report.ok = true;
                    return { report, cards, quoteRelays };
                } catch (error) {
                    report.error = fetchError(error);
                    return { report, cards: [], quoteRelays: [] };
                }
            }),
    );
}

export function projectOpenCards(
    results: OpenTransportResult[],
    listings: Listing[],
    { network, now }: CardTransportContext,
): DiscoveredMarket[] {
    const listedKeys = new Set(
        listings.flatMap(({ markets }) =>
            markets
                .map((market) => market.discovery_pubkey)
                .filter((key): key is string => key !== undefined),
        ),
    );
    const latest = latestTransportCards(
        results.flatMap((result, priority) =>
            result.cards.map((card) => ({ ...card, result, priority })),
        ),
    );
    const ordered = [...latest.values()].sort(([a], [b]) => {
        if (a.priority !== b.priority) return a.priority - b.priority;
        return a.pubkey < b.pubkey ? -1 : a.pubkey === b.pubkey ? 0 : 1;
    });
    const markets: DiscoveredMarket[] = [];
    for (const [first, ...copies] of ordered) {
        const {
            pubkey,
            card: input,
            createdAt,
            result: { report, quoteRelays },
        } = first;
        if (listedKeys.has(pubkey)) continue;
        const card = input as Card | null;
        const rejection =
            card?.discovery_pubkey === pubkey
                ? signedCardRejection(card, network, now - createdAt)
                : "discovery_pubkey does not match the event author";
        if (rejection || !card) {
            report.warnings.push(`card for ${pubkey} ignored: ${rejection}`);
            continue;
        }
        let allowed = scopedQuoteRelays(card, quoteRelays);
        for (const copy of copies) {
            if (allowed.length > 0) break;
            const duplicate = copy.card as Card | null;
            if (
                duplicate?.discovery_pubkey === pubkey &&
                duplicate.sig === card.sig &&
                verifyCardSig(duplicate)
            ) {
                allowed = scopedQuoteRelays(card, copy.result.quoteRelays);
            }
        }
        if (allowed.length === 0) {
            report.warnings.push(
                `card for ${pubkey} ignored: no advertised relay matches the configured discovery relays`,
            );
            continue;
        }
        const scopedCard = { ...card, transports: { nostr: { relays: allowed } } };
        const projected = projectTransportCard(scopedCard, `card for ${pubkey}`, report.warnings);
        report.marketCount += projected.length;
        for (const market of projected) {
            markets.push({
                ...market,
                source: `${report.source}:${pubkey}`,
                sourceType: "transport",
                expiresAt: createdAt + MAX_CARD_AGE_SECONDS,
            });
        }
    }
    return markets;
}
