/**
 * Discovery, separating the three states `discoverMarkets` collapses into one array:
 *
 * - **No data at all** (no source, unindexed network, or unreachable with nothing
 *   cached) is {@link DiscoverySnapshotUnavailable}.
 * - **A stale cache** resolves and prices, but is `live: false` and cannot supply the
 *   key an addressed RFQ's responder is checked against.
 * - **Reachable and empty** is an ordinary snapshot; `quote()` turns an empty eligible
 *   set into `UnsupportedRoute`.
 *
 * Wraps `discover()` directly for its per-source outcomes; the cache entry and key are
 * shared with v1's `discoverMarkets`.
 *
 * The cache is a trust boundary: v1's `isMarketShaped` trusts `discovery_pubkey` and
 * `transports`, exactly what an addressed RFQ targets, so cached cards are revalidated
 * here in full and never pin a responder.
 */
import {
    MAX_RELAYS,
    discover,
    isRfqMarket,
    nostrCardTransport,
    type CardTransport,
    type DiscoveredMarket,
    type LocalCardInput,
    type Network as IndexedNetwork,
    type TransportCardFetcher,
} from "@arkade-os/solver-discovery";
import type { NetworkName } from "@arkade-os/sdk";
import {
    DEGRADED_RETRY_MS,
    MARKETS_CACHE_TTL_MS,
    ranked,
    registryAnswered,
    trackDelivery,
    transportCardsOf,
    undeliveredCarry,
} from "../markets";
import type { AssetSwapRepository } from "../repository";
import { marketAssetId } from "../marketShape";
import { isIndexedNetwork } from "./aliases";
import { isAssetId } from "./assetId";
import { CORRIDORS } from "./corridor";
import { DiscoverySnapshotUnavailable } from "./errors";
import { marketBackendOf } from "./market";
import type { SnapshotRef } from "./quote";

/**
 * The default solver registry index per network (the registry's CI publishes one,
 * possibly empty, for each). An explicit `registryUrl` overrides it; `null` opts out.
 */
export const REGISTRY_URL: Record<IndexedNetwork, string> = {
    bitcoin: "https://arkade-os.github.io/solver-registry/bitcoin.json",
    signet: "https://arkade-os.github.io/solver-registry/signet.json",
    mutinynet: "https://arkade-os.github.io/solver-registry/mutinynet.json",
    regtest: "https://arkade-os.github.io/solver-registry/regtest.json",
};

/** Where the client's market data comes from. Every field is optional: absent
 * registry config falls back to {@link REGISTRY_URL} for the wallet's network,
 * and an injected snapshot needs no registry at all. */
export interface DiscoveryConfig {
    /**
     * The network's solver registry index URL. Absent means {@link REGISTRY_URL}; `null`
     * opts out. Set `nostr` to discover solvers directly from relays.
     */
    readonly registryUrl?: string | null;
    /** Locally pinned solver cards, merged with the registry's. */
    readonly localCards?: readonly LocalCardInput[];
    /** Reads listed solvers' own cards. Absent means Nostr; `null` none. */
    readonly transportCards?: TransportCardFetcher | null;
    /** Discover self-published solver cards on these relays, without an author allowlist. */
    readonly nostr?: {
        /** Relays to scan for signed cards and to use for their directed quotes. */
        readonly relays: readonly string[];
        readonly timeoutMs?: number;
        /** Exact feed URLs permitted for relay-discovered Arkade asset swaps. */
        readonly allowedPriceFeeds?: readonly string[];
    };
    /**
     * Markets to resolve against without touching the network. Trusted like config: an
     * injected snapshot can pin an RFQ responder, a cached one cannot.
     */
    readonly snapshot?: readonly DiscoveredMarket[];
    /** Overrides the network the wallet reports. For tests and multi-network hosts. */
    readonly network?: IndexedNetwork;
    readonly fetchImpl?: typeof fetch;
    /** Receives discovery warnings (stale index, skipped cards, …). */
    readonly logger?: (...args: unknown[]) => void;
}

/** A market set, and where it came from. */
export interface DiscoverySnapshot {
    readonly markets: readonly DiscoveredMarket[];
    readonly ref: SnapshotRef;
}

export interface DiscoveryIndex {
    /**
     * The snapshot in hand, without touching the network — an injected one, one
     * this client already loaded, the repository's cache, or the pinned cards alone.
     *
     * @throws {DiscoverySnapshotUnavailable} when there is none.
     */
    peek(): Promise<DiscoverySnapshot>;
    /**
     * A snapshot, fetching when there is none in hand or when asked to refresh.
     *
     * @throws {DiscoverySnapshotUnavailable} when the fetch leaves it with
     *   nothing either.
     */
    load(opts?: { refresh?: boolean }): Promise<DiscoverySnapshot>;
}

const HEX_64 = /^[0-9a-f]{64}$/;
const LEGACY_ASSET_ID = /^(?:btc|[0-9a-f]{68})$/;

const isRelayList = (value: unknown): boolean =>
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= MAX_RELAYS &&
    value.every((relay) => typeof relay === "string" && relay.startsWith("wss://"));

const isCorridorField = (value: unknown): boolean =>
    value === undefined || (CORRIDORS as readonly string[]).includes(value as string);

/**
 * Whether a card read back out of the cache is one this client may act on. Stricter
 * than v1's `isMarketShaped` because this path also addresses a solver over the
 * rendezvous the card names, so every field the client depends on is re-checked.
 */
export const isUsableCard = (value: unknown): value is DiscoveredMarket => {
    const card = value as Partial<DiscoveredMarket> | null;
    if (!card) return false;
    if (
        (card.pair !== undefined && typeof card.pair !== "string") ||
        typeof card.solver !== "string" ||
        typeof card.source !== "string" ||
        (card.sourceType !== "registry" && card.sourceType !== "local") ||
        typeof card.base_asset?.id !== "string" ||
        typeof card.quote_asset?.id !== "string" ||
        typeof card.base_asset.decimals !== "number" ||
        typeof card.quote_asset.decimals !== "number" ||
        !isCorridorField(card.base_corridor) ||
        !isCorridorField(card.quote_corridor)
    ) {
        return false;
    }
    for (const side of ["base", "quote"] as const) {
        const id = marketAssetId(card, side);
        if (id === undefined || (!isAssetId(id) && !LEGACY_ASSET_ID.test(id))) return false;
    }
    // An RFQ market needs a key to encrypt to and a relay to reach.
    if (isRfqMarket(card)) {
        if (typeof card.discovery_pubkey !== "string" || !HEX_64.test(card.discovery_pubkey)) {
            return false;
        }
        if (!isRelayList(card.transports?.nostr?.relays)) return false;
    }
    return true;
};

/** The cached entry for this network and registry, revalidated card by card. */
const readCache = async (
    repository: AssetSwapRepository,
    network: IndexedNetwork,
    registry: string,
): Promise<{ markets: DiscoveredMarket[]; fetchedAt: number } | undefined> => {
    try {
        const entry = await repository.getCachedMarkets(network, registry);
        if (!Array.isArray(entry?.markets) || typeof entry?.fetchedAt !== "number") return;
        // Card by card: one card whose schema moved costs only that card.
        const markets = entry.markets.filter(isUsableCard);
        return { markets, fetchedAt: entry.fetchedAt };
    } catch {
        return undefined;
    }
};

export interface DiscoveryIndexInput {
    /** The network the wallet reported. */
    readonly network: NetworkName;
    readonly config?: DiscoveryConfig;
    /** Backs the shared markets cache. Without one, every load hits the registry. */
    readonly repository?: AssetSwapRepository;
}

const marketExpiryMs = (market: DiscoveredMarket): number =>
    market.sourceType === "transport" ? (market.expiresAt ?? 0) * 1000 : Infinity;

const RELAY_URL = /^wss?:\/\/[^/?#@]+(?:[/?][^#]*)?$/i;
const MAX_NOSTR_TIMEOUT_MS = 30_000;

/** The discovery package's own limits, checked up front: it reports a breach as a failed read. */
const assertNostrConfig = ({ relays, timeoutMs }: NonNullable<DiscoveryConfig["nostr"]>): void => {
    const href = (relay: string): string | false => {
        if (!RELAY_URL.test(relay)) return false;
        try {
            return new URL(relay).href;
        } catch {
            return false; // what the pattern lets through, such as a bad port
        }
    };
    const unique = new Set(relays.map(href));
    if (unique.size === 0 || unique.size > MAX_RELAYS || unique.has(false)) {
        throw new Error(
            `discovery.nostr.relays needs 1 to ${MAX_RELAYS} ws:// or wss:// URLs ` +
                "without credentials or fragments",
        );
    }
    if (
        timeoutMs !== undefined &&
        (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_NOSTR_TIMEOUT_MS)
    ) {
        throw new Error(`discovery.nostr.timeoutMs must be between 1 and ${MAX_NOSTR_TIMEOUT_MS}`);
    }
};

/**
 * One client's view of the market index.
 *
 * Holds one snapshot until it ages out or a refresh is asked for, so a `resolve()` and
 * the `quote()` after it agree on what the market was.
 */
export const discoveryIndex = (input: DiscoveryIndexInput): DiscoveryIndex => {
    const config = input.config ?? {};
    const network = config.network ?? input.network;
    const registry =
        config.registryUrl === undefined
            ? isIndexedNetwork(network)
                ? REGISTRY_URL[network]
                : undefined
            : (config.registryUrl ?? undefined);

    const injected: DiscoverySnapshot | undefined = config.snapshot && {
        markets: config.snapshot,
        ref: { fetchedAt: Date.now(), live: true, source: "injected" },
    };
    if (config.nostr) assertNostrConfig(config.nostr);
    const nostrOptions = config.nostr && { ...config.nostr, relays: [...config.nostr.relays] };
    const allowedPriceFeeds = new Set(nostrOptions?.allowedPriceFeeds);

    let held: DiscoverySnapshot | undefined;
    let revalidateAt = 0;
    let nostrExpiresAt = Infinity;
    let pending: Promise<DiscoverySnapshot> | undefined;

    const unavailable = (detail: string): never => {
        throw new DiscoverySnapshotUnavailable(input.network, detail);
    };

    const whyUnavailable = (): string => {
        if (!isIndexedNetwork(network)) return `no market index is published for ${network}`;
        if (nostrOptions && !registry) return "the configured Nostr relays did not answer";
        if (nostrOptions) return "the registry and configured Nostr relays did not answer";
        if (!registry)
            return "the registry was disabled and no snapshot was injected (registryUrl: null)";
        return `the registry ${registry} could not be reached and nothing is cached`;
    };

    const fromCache = async (): Promise<DiscoverySnapshot | undefined> => {
        if (!isIndexedNetwork(network) || !registry || !input.repository) return undefined;
        const cached = await readCache(input.repository, network, registry);
        if (!cached) return undefined;
        return {
            markets: cached.markets,
            ref: {
                fetchedAt: cached.fetchedAt,
                // Whatever its age: nothing attests a registry ever served these cards.
                live: false,
                source: "cache",
                registry,
            },
        };
    };

    const hold = (snapshot: DiscoverySnapshot): DiscoverySnapshot => {
        held = snapshot;
        nostrExpiresAt = snapshot.markets.reduce(
            (earliest, market) => Math.min(earliest, marketExpiryMs(market)),
            Infinity,
        );
        return snapshot;
    };

    const peek = async (): Promise<DiscoverySnapshot> => {
        if (injected) return injected;
        if (held) {
            const now = Date.now();
            if (now < nostrExpiresAt) return held;
            return {
                ...held,
                markets: held.markets.filter((market) => now < marketExpiryMs(market)),
            };
        }
        const cached = await fromCache();
        if (cached) return hold(cached);
        // Pins are config, in hand offline; not held, so the next `load()` still asks the registry.
        if (isIndexedNetwork(network) && (registry || nostrOptions) && config.localCards?.length) {
            const { markets } = await discover({
                registries: [],
                localCards: [...config.localCards],
                network,
            });
            if (markets.length > 0) {
                return { markets, ref: { fetchedAt: Date.now(), live: true, source: "local" } };
            }
        }
        return unavailable(whyUnavailable());
    };

    /** Registry and pinned markets always; a relay market only while signed, current and priced. */
    const isUsable = (market: DiscoveredMarket, now: number): boolean =>
        market.sourceType !== "transport" ||
        (!!market.discovery_pubkey &&
            now < marketExpiryMs(market) &&
            (isRfqMarket(market) ||
                (market.price_feed !== undefined && allowedPriceFeeds.has(market.price_feed))));

    const loadFresh = async (indexed: IndexedNetwork): Promise<DiscoverySnapshot> => {
        const { fetcher, undelivered } = trackDelivery(transportCardsOf(config.transportCards));
        const resolve: CardTransport["resolve"] =
            fetcher && (({ network }, solvers) => fetcher.fetch(solvers, network));
        const cardTransport = nostrOptions
            ? nostrCardTransport({
                  relays: nostrOptions.relays,
                  resolve,
                  async fetch({ network, signal }, relays) {
                      const { nostrDiscoveryFetcher } = await import("../nostr");
                      return nostrDiscoveryFetcher({ timeoutMs: nostrOptions.timeoutMs })(
                          network,
                          relays,
                          signal,
                      );
                  },
              })
            : resolve && { name: "transport cards", resolve };
        const result = await discover({
            registries: registry ? [registry] : [],
            localCards: [...(config.localCards ?? [])],
            network: indexed,
            fetchImpl: config.fetchImpl,
            cardTransports: cardTransport ? [cardTransport] : undefined,
        });
        if (result.warnings.length) config.logger?.("solver discovery:", ...result.warnings);
        const nostrReport = result.sources.find((source) => source.sourceType === "transport");
        const fetchedAt = Date.now();
        const listedMarkets = result.markets.filter((market) => market.sourceType !== "transport");
        const holdLive = (
            source: "live" | "nostr",
            retryMs: number,
            kept: readonly DiscoveredMarket[] = [],
            now = Date.now(),
        ): DiscoverySnapshot => {
            const usable = [...result.markets, ...kept].filter((market) => isUsable(market, now));
            revalidateAt = fetchedAt + retryMs;
            return hold({
                markets: ranked(usable),
                ref: { fetchedAt, live: true, source, ...(source === "live" ? { registry } : {}) },
            });
        };

        if (registry && registryAnswered(result.sources)) {
            const missing = undelivered();
            const keepsCache =
                missing.size > 0 &&
                input.repository !== undefined &&
                undeliveredCarry(
                    listedMarkets,
                    missing,
                    await readCache(input.repository, indexed, registry),
                ).length > 0;
            const degraded = keepsCache || nostrReport?.ok === false;
            if (input.repository && !keepsCache) {
                try {
                    await input.repository.saveCachedMarkets(indexed, registry, {
                        markets: listedMarkets,
                        fetchedAt,
                    });
                } catch {
                    // Best effort: a lost cache write costs one refetch.
                }
            }
            // A failed scan says nothing about the relay cards in hand: they stand until they
            // expire, unless the registry has since listed their solver.
            const listed = new Set(listedMarkets.map((market) => market.discovery_pubkey));
            const carried =
                nostrReport?.ok === false
                    ? held?.markets.filter(
                          (market) =>
                              market.sourceType === "transport" &&
                              !listed.has(market.discovery_pubkey),
                      )
                    : undefined;
            return holdLive("live", degraded ? DEGRADED_RETRY_MS : MARKETS_CACHE_TTL_MS, carried);
        }

        if (nostrReport?.ok) {
            // Cached feed-priced markets stay quotable, as they name no responder to pin. Cached
            // negotiated ones never were, so they stay out of a live snapshot.
            // A solver's signed relay card supersedes its cached listing while it is still usable.
            const cached = await fromCache();
            const now = Date.now();
            const onRelays = new Set(
                result.markets
                    .filter((market) => market.sourceType === "transport" && isUsable(market, now))
                    .map((market) => market.discovery_pubkey),
            );
            const offline = cached?.markets.filter(
                (market) =>
                    market.sourceType === "registry" &&
                    marketBackendOf(market) === "feed" &&
                    !onRelays.has(market.discovery_pubkey),
            );
            return holdLive(
                "nostr",
                registry ? DEGRADED_RETRY_MS : MARKETS_CACHE_TTL_MS,
                offline,
                now,
            );
        }

        const cached = await fromCache();
        const now = Date.now();
        const carried =
            held?.markets.filter(
                (market) => market.sourceType === "transport" && isUsable(market, now),
            ) ?? [];
        if (cached) {
            return hold(
                carried.length
                    ? { ...cached, markets: ranked([...cached.markets, ...carried]) }
                    : cached,
            );
        }
        // Nothing cached to prefer: the pins still answer, without replacing any cache, and
        // only until the registry can be asked again.
        if (listedMarkets.length > 0) {
            revalidateAt = fetchedAt + DEGRADED_RETRY_MS;
            return hold({
                markets: ranked([...listedMarkets, ...carried]),
                ref: { fetchedAt, live: true, source: "local" },
            });
        }
        return unavailable(whyUnavailable());
    };

    const load = async (opts: { refresh?: boolean } = {}): Promise<DiscoverySnapshot> => {
        if (injected) return injected;
        if (held?.ref.live && Date.now() < Math.min(revalidateAt, nostrExpiresAt) && !opts.refresh)
            return held;
        if (!isIndexedNetwork(network) || (!registry && !nostrOptions))
            return unavailable(whyUnavailable());
        return (pending ??= loadFresh(network).finally(() => {
            pending = undefined;
        }));
    };

    return { peek, load };
};
