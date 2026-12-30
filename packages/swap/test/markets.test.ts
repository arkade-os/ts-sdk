import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    planOffer,
    quoteOffer,
    registryIndexUrl,
    type DiscoveredMarket,
    type Network,
} from "@arkade-os/solver-discovery";
import {
    discoverMarkets,
    findMarket,
    makeCachedFeedFetch,
    MARKETS_CACHE_TTL_MS,
    QUOTE_OPTIONS,
    validatePlan,
} from "../src/markets";
import type { TransportCardFetcher } from "@arkade-os/solver-discovery";
import { InMemoryAssetSwapRepository } from "../src/repository";
import { btcChf, btcUsd, CHF_ID, USD_ID, XAU_ID, xauUsd } from "./fixtures";
import { pointedSolver } from "./client/fixtures";
import { nostrCardFetcher } from "../src/nostr";
import type { SimplePool } from "nostr-tools";

const markets = [btcUsd, btcChf];

const jsonFetch = (bodies: (unknown | Error)[]) => {
    let i = 0;
    return vi.fn(async () => {
        const body = bodies[Math.min(i++, bodies.length - 1)];
        if (body instanceof Error) throw body;
        return new Response(JSON.stringify(body));
    }) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
};

describe("findMarket", () => {
    it("maps btc->asset to giving the base side", () => {
        expect(findMarket(markets, "btc", USD_ID)).toEqual({ market: btcUsd, give: "base" });
        expect(findMarket(markets, "btc", CHF_ID)).toEqual({ market: btcChf, give: "base" });
    });

    it("maps asset->btc to giving the quote side", () => {
        expect(findMarket(markets, USD_ID, "btc")).toEqual({ market: btcUsd, give: "quote" });
    });

    it("maps asset<->asset pairs in both orientations (#857)", () => {
        const withCrossMarkets = [...markets, xauUsd];
        expect(findMarket(withCrossMarkets, XAU_ID, USD_ID)).toEqual({
            market: xauUsd,
            give: "base",
        });
        expect(findMarket(withCrossMarkets, USD_ID, XAU_ID)).toEqual({
            market: xauUsd,
            give: "quote",
        });
    });

    it("has no market for unserved asset<->asset pairs, none at all for same-asset", () => {
        expect(findMarket(markets, USD_ID, CHF_ID)?.market).toBeNull();
        expect(findMarket(markets, "btc", "btc")).toBeUndefined();
    });

    it("returns a null market for unknown assets", () => {
        expect(findMarket(markets, "btc", "ff".repeat(34))?.market).toBeNull();
    });

    it("maps logical btc to the Arkade CAIP-19 BTC leg", () => {
        const caip19 = {
            ...btcUsd,
            pair: undefined,
            base_asset: { ...btcUsd.base_asset, id: "arkade:mutinynet/slip44:1" },
        } as unknown as DiscoveredMarket;
        expect(findMarket([caip19], "btc", USD_ID)).toEqual({ market: caip19, give: "base" });
        expect(findMarket([caip19], USD_ID, "btc")).toEqual({ market: caip19, give: "quote" });
    });

    it("maps an Arkade asset id to its CAIP-19 market leg", () => {
        const caip19 = {
            ...btcUsd,
            pair: undefined,
            base_asset: { ...btcUsd.base_asset, id: "arkade:mutinynet/slip44:1" },
            quote_asset: {
                ...btcUsd.quote_asset,
                id: `arkade:mutinynet/asset:${USD_ID}`,
            },
        } as unknown as DiscoveredMarket;
        expect(findMarket([caip19], "btc", USD_ID)).toEqual({ market: caip19, give: "base" });
        expect(findMarket([caip19], USD_ID, "btc")).toEqual({ market: caip19, give: "quote" });
    });
});

describe("quoteOffer with the package quote options", () => {
    it("quotes btc->usd through the nested CoinGecko schema (fee + safety conceded)", async () => {
        const fetchImpl = jsonFetch([{ bitcoin: { usd: 100000 } }]);
        const plan = await quoteOffer(btcUsd, {
            give: "base",
            giveAmount: BigInt(10_000),
            fetchImpl,
            ...QUOTE_OPTIONS,
        });
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        expect(plan.deposit.atomic).toBe(BigInt(10_000));
        // 10_000 sats * 0.1 cents/sat * (10000 - 30)bps = 997 cents
        expect(plan.receive.atomic).toBe(BigInt(997));
        expect(plan.receive.display).toBe("9.97");
        expect(plan.limits.withinLimits).toBe(true);
    });

    it("quotes usd->btc in the same market (give quote side)", async () => {
        const fetchImpl = jsonFetch([{ bitcoin: { usd: 100000 } }]);
        const plan = await quoteOffer(btcUsd, {
            give: "quote",
            giveAmount: BigInt(1_000),
            fetchImpl,
            ...QUOTE_OPTIONS,
        });
        expect(plan.deposit.atomic).toBe(BigInt(1_000));
        // $10 / 0.1 cents-per-sat, minus the 30bps fee: 9970 sats
        expect(plan.receive.atomic).toBe(BigInt(9_970));
    });

    it("quotes btc->chf through the Binance /price schema", async () => {
        const fetchImpl = jsonFetch([{ symbol: "BTCCHF", price: "600000.00" }]);
        const plan = await quoteOffer(btcChf, {
            give: "base",
            giveAmount: BigInt(10_000),
            fetchImpl,
            ...QUOTE_OPTIONS,
        });
        // 10_000 sats * 600_000 chf-atomic/sat * 9970bps = 59.82 CHF
        expect(plan.receive.atomic).toBe(BigInt(5_982_000_000));
        expect(plan.receive.display).toBe("59.82");
    });
});

describe("makeCachedFeedFetch", () => {
    it.each([-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
        "rejects invalid TTL %s",
        (ttl) => {
            expect(() => makeCachedFeedFetch(ttl)).toThrow(
                "ttlMs must be a non-negative safe integer",
            );
        },
    );

    it("keeps repeated quotes within the TTL to a single feed call", async () => {
        // the invariant behind the wallet's flat-feedCalls screen test: a burst of
        // debounced quotes against the same feed URL must hit the network once, or
        // rate-limited public feeds turn typing into "Quote unavailable"
        const underlying = vi.fn(
            async () => new Response(JSON.stringify({ bitcoin: { usd: 100000 } })),
        );
        const fetchImpl = makeCachedFeedFetch(30_000, underlying as unknown as typeof fetch);
        const first = await quoteOffer(btcUsd, {
            give: "base",
            giveAmount: BigInt(10_000),
            fetchImpl,
            ...QUOTE_OPTIONS,
        });
        const second = await quoteOffer(btcUsd, {
            give: "base",
            giveAmount: BigInt(20_000),
            fetchImpl,
            ...QUOTE_OPTIONS,
        });
        expect(underlying).toHaveBeenCalledTimes(1);
        expect(first.receive.atomic).toBe(BigInt(997));
        expect(second.receive.atomic).toBe(BigInt(1_994));
    });

    it("collapses concurrent quotes started inside one round trip to a single call", async () => {
        // the sequential test above only proves the cache dedups *after* a
        // response lands; a debounced UI fires its burst before that, so
        // without in-flight dedup every keystroke still costs an upstream call
        let release: () => void = () => {};
        const arrived = new Promise<void>((resolve) => {
            release = resolve;
        });
        const underlying = vi.fn(async () => {
            await arrived;
            return new Response(JSON.stringify({ bitcoin: { usd: 100000 } }));
        });
        const fetchImpl = makeCachedFeedFetch(30_000, underlying as unknown as typeof fetch);
        const quote = (giveAmount: bigint) =>
            quoteOffer(btcUsd, { give: "base", giveAmount, fetchImpl, ...QUOTE_OPTIONS });

        const all = Promise.all([quote(BigInt(10_000)), quote(BigInt(20_000))]);
        release();
        const [first, second] = await all;

        expect(underlying).toHaveBeenCalledTimes(1);
        expect(first.receive.atomic).toBe(BigInt(997));
        expect(second.receive.atomic).toBe(BigInt(1_994));
    });

    it("refetches once the TTL has elapsed", async () => {
        const underlying = vi.fn(
            async () => new Response(JSON.stringify({ bitcoin: { usd: 100000 } })),
        );
        // a 0ms TTL expires before the second call, so the window must reopen
        const fetchImpl = makeCachedFeedFetch(0, underlying as unknown as typeof fetch);
        const quote = () =>
            quoteOffer(btcUsd, {
                give: "base",
                giveAmount: BigInt(10_000),
                fetchImpl,
                ...QUOTE_OPTIONS,
            });
        await quote();
        await quote();
        expect(underlying).toHaveBeenCalledTimes(2);
    });

    it("never caches a rate-limited response", async () => {
        // the rate-limit case is the whole reason the cache exists — caching a
        // 429 body would pin the failure for the rest of the TTL window
        const underlying = vi
            .fn()
            .mockResolvedValueOnce(new Response("rate limited", { status: 429 }))
            .mockResolvedValue(new Response(JSON.stringify({ bitcoin: { usd: 100000 } })));
        const fetchImpl = makeCachedFeedFetch(30_000, underlying as unknown as typeof fetch);
        const quote = () =>
            quoteOffer(btcUsd, {
                give: "base",
                giveAmount: BigInt(10_000),
                fetchImpl,
                ...QUOTE_OPTIONS,
            });

        await expect(quote()).rejects.toThrow();
        // the retry reaches the network and succeeds rather than replaying the 429
        expect((await quote()).receive.atomic).toBe(BigInt(997));
        expect(underlying).toHaveBeenCalledTimes(2);
    });
});

describe("discoverMarkets caching", () => {
    const REGISTRY_URL = "https://arkade-os.github.io/solver-registry/mutinynet.json";
    // a valid registry index entry: btcUsd without the fields discover() adds
    const indexMarket: Record<string, unknown> = { ...btcUsd };
    delete indexMarket.source;
    delete indexMarket.sourceType;
    const registryIndex = () => ({
        version: 0,
        network: "mutinynet",
        generated_at: Math.floor(Date.now() / 1000),
        commit: "a".repeat(40),
        markets: [indexMarket],
    });

    let repository: InMemoryAssetSwapRepository;
    const discoverWith = (fetchImpl: typeof fetch) =>
        discoverMarkets({ network: "mutinynet", registryUrl: REGISTRY_URL, repository, fetchImpl });
    const cache = () => repository.getCachedMarkets("mutinynet", REGISTRY_URL);
    const seedCache = (fetchedAt: number, markets: DiscoveredMarket[] = [btcUsd]) =>
        repository.saveCachedMarkets("mutinynet", REGISTRY_URL, { markets, fetchedAt });

    beforeEach(() => {
        repository = new InMemoryAssetSwapRepository();
    });

    it("answers from the cache, and keeps it, when only a pinned card answered", async () => {
        await seedCache(Date.now() - 2 * MARKETS_CACHE_TTL_MS, [btcUsd]);
        const { solver: _solver, source: _source, sourceType: _type, ...market } = btcChf;
        const markets = await discoverMarkets({
            network: "mutinynet",
            registryUrl: REGISTRY_URL,
            repository,
            fetchImpl: jsonFetch([new Error("registry down")]),
            localCards: [
                { card: { version: 0, name: "pinned", markets: [market] }, network: "mutinynet" },
            ],
            transportCards: null,
        });
        expect(markets.map((m) => m.pair)).toEqual(["BTC/USD"]);
        expect((await cache())?.markets.map((m) => m.pair)).toEqual(["BTC/USD"]);
    });

    it("fetches on a cold start and caches the result", async () => {
        const fetchImpl = jsonFetch([registryIndex()]);
        const markets = await discoverWith(fetchImpl);
        expect(markets).toHaveLength(1);
        expect(markets[0].pair).toBe("BTC/USD");
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        expect((await cache())?.markets).toHaveLength(1);
    });

    it("serves a fresh cache without fetching", async () => {
        await seedCache(Date.now());
        const fetchImpl = jsonFetch([registryIndex()]);
        const markets = await discoverWith(fetchImpl);
        expect(markets).toHaveLength(1);
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("keeps a cache fresh for ten minutes, then refetches", async () => {
        await seedCache(Date.now() - 9 * 60_000);
        const fresh = jsonFetch([registryIndex()]);
        await discoverWith(fresh);
        expect(fresh).not.toHaveBeenCalled();

        await seedCache(Date.now() - 11 * 60_000);
        const aged = jsonFetch([registryIndex()]);
        await discoverWith(aged);
        expect(aged).toHaveBeenCalledTimes(1);
    });

    it("serves a fresh pairless CAIP-19 cache without fetching", async () => {
        const pairless = {
            ...btcUsd,
            pair: undefined,
            base_asset: { ...btcUsd.base_asset, id: "arkade:mutinynet/slip44:1" },
        } as unknown as DiscoveredMarket;
        await seedCache(Date.now(), [pairless]);
        const fetchImpl = jsonFetch([registryIndex()]);

        expect(await discoverWith(fetchImpl)).toEqual([pairless]);
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("falls back to a stale cache when the registry is unreachable", async () => {
        await seedCache(0);
        const fetchImpl = jsonFetch([new Error("network down")]);
        const markets = await discoverWith(fetchImpl);
        expect(markets).toHaveLength(1);
        expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it("clears the stale cache when the registry is reachable but emptied", async () => {
        await seedCache(0);
        const markets = await discoverWith(jsonFetch([{ ...registryIndex(), markets: [] }]));
        expect(markets).toHaveLength(0);
        expect((await cache())?.markets).toHaveLength(0);
    });

    it("refetches when a cached market is malformed", async () => {
        // a stored entry outlives the schema that wrote it
        await seedCache(Date.now(), [null as unknown as DiscoveredMarket]);
        const fetchImpl = jsonFetch([registryIndex()]);
        const markets = await discoverWith(fetchImpl);
        expect(markets).toHaveLength(1);
        expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it("drops an unreadable market without discarding the readable cache", async () => {
        await seedCache(Date.now(), [btcUsd, null as unknown as DiscoveredMarket]);
        const fetchImpl = jsonFetch([registryIndex()]);

        const served = await discoverWith(fetchImpl);
        expect(served).toHaveLength(1);
        expect(served[0].source).toBe(btcUsd.source);
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("serves a fresh empty cache without refetching", async () => {
        await seedCache(Date.now(), []);
        const fetchImpl = jsonFetch([registryIndex()]);

        expect(await discoverWith(fetchImpl)).toEqual([]);
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("fetches when the cache backend itself is unreadable", async () => {
        // a broken backend must degrade to a network fetch, never throw out
        const broken = Object.assign(new InMemoryAssetSwapRepository(), {
            getCachedMarkets: async () => {
                throw new Error("backend gone");
            },
        });
        const fetchImpl = jsonFetch([registryIndex()]);
        const markets = await discoverMarkets({
            network: "mutinynet",
            registryUrl: REGISTRY_URL,
            repository: broken,
            fetchImpl,
        });
        expect(markets).toHaveLength(1);
        expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it("refetches past a fresh cache when useCache is false, keeping the stale fallback", async () => {
        await seedCache(Date.now());
        const fetchImpl = jsonFetch([registryIndex()]);
        const markets = await discoverMarkets({
            network: "mutinynet",
            registryUrl: REGISTRY_URL,
            repository,
            fetchImpl,
            useCache: false,
        });
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        expect(markets).toHaveLength(1);

        // useCache: false forces the refetch but must not disable the stale
        // fallback — an unreachable registry still serves the last known markets
        const downImpl = jsonFetch([new Error("network down")]);
        const served = await discoverMarkets({
            network: "mutinynet",
            registryUrl: REGISTRY_URL,
            repository,
            fetchImpl: downImpl,
            useCache: false,
        });
        expect(served).toHaveLength(1);
    });

    it("skips the cache entirely when no repository is given", async () => {
        const fetchImpl = jsonFetch([registryIndex()]);
        const opts = { network: "mutinynet" as const, registryUrl: REGISTRY_URL, fetchImpl };
        expect(await discoverMarkets(opts)).toHaveLength(1);
        expect(await discoverMarkets(opts)).toHaveLength(1);
        expect(fetchImpl).toHaveBeenCalledTimes(2);
    });

    it("follows the network default when registryUrl is omitted, caching under the resolved URL", async () => {
        const resolved = registryIndexUrl("mutinynet");
        const fetchImpl = jsonFetch([registryIndex()]);
        const markets = await discoverMarkets({
            network: "mutinynet",
            repository,
            fetchImpl,
            registryUrl: undefined,
        });
        expect(markets).toHaveLength(1);
        expect(fetchImpl.mock.calls[0][0]).toBe(resolved);
        expect((await repository.getCachedMarkets("mutinynet", resolved))?.markets).toHaveLength(1);

        // a second omitted-URL call serves that cache instead of refetching
        const again = jsonFetch([registryIndex()]);
        expect(
            await discoverMarkets({
                network: "mutinynet",
                repository,
                fetchImpl: again,
                registryUrl: undefined,
            }),
        ).toHaveLength(1);
        expect(again).not.toHaveBeenCalled();
    });

    it("uses a caller-supplied registryUrl instead of the default", async () => {
        const url = "https://solver-registry.example.test/mutinynet.json";
        const fetchImpl = jsonFetch([registryIndex()]);
        const markets = await discoverMarkets({
            network: "mutinynet",
            registryUrl: url,
            repository,
            fetchImpl,
        });
        expect(markets).toHaveLength(1);
        expect(fetchImpl.mock.calls[0][0]).toBe(url);
        expect((await repository.getCachedMarkets("mutinynet", url))?.markets).toHaveLength(1);
        expect(
            await repository.getCachedMarkets("mutinynet", registryIndexUrl("mutinynet")),
        ).toBeUndefined();
    });

    it("yields no markets for an unrecognised network, without fetching", async () => {
        const fetchImpl = jsonFetch([registryIndex()]);
        const markets = await discoverMarkets({
            network: "not-a-network" as Network,
            repository,
            fetchImpl,
            registryUrl: undefined,
        });
        expect(markets).toEqual([]);
        expect(fetchImpl).not.toHaveBeenCalled();
    });
});

describe("discoverMarkets with a listed solver whose card did not arrive", () => {
    const REGISTRY = "https://registry.example/regtest.json";
    const TWO_HOURS_MS = 2 * 60 * 60 * 1000;
    let repository: InMemoryAssetSwapRepository;
    beforeEach(() => {
        repository = new InMemoryAssetSwapRepository();
    });
    const cache = () => repository.getCachedMarkets("regtest", REGISTRY);
    const read = (index: unknown, transportCards: TransportCardFetcher) =>
        discoverMarkets({
            network: "regtest",
            registryUrl: REGISTRY,
            repository,
            useCache: false,
            fetchImpl: jsonFetch([index]),
            transportCards,
        });
    const relayDown: TransportCardFetcher = {
        fetch: async () => {
            throw new Error("relay timed out");
        },
    };
    const relaySilent: TransportCardFetcher = { fetch: async () => [] };

    it.each([
        ["fails", relayDown],
        ["answers without it", relaySilent],
    ])("keeps the solver, and leaves the cache alone, when the fetch %s", async (_how, fetcher) => {
        const pointed = pointedSolver();
        await read(pointed.index, { fetch: async () => [pointed.card()] });
        const before = await cache();
        const markets = await read(pointed.index, fetcher);
        expect(markets.map((m) => m.solver)).toEqual(["pointed"]);
        expect(await cache()).toEqual(before);
    });

    // a fresh process: the fetcher has no earlier card to fill the miss with
    it("keeps the solver when a fresh nostrCardFetcher's relay misses its card", async () => {
        const pointed = pointedSolver();
        await read(pointed.index, { fetch: async () => [pointed.card()] });
        const before = await cache();
        const silentPool = {
            subscribeMany: (_r: unknown, _f: unknown, params: { oneose?: () => void }) => {
                queueMicrotask(() => params.oneose?.());
                return { close: () => {} };
            },
            close: () => {},
        };
        const markets = await read(
            pointed.index,
            nostrCardFetcher({ pool: silentPool as unknown as SimplePool }),
        );
        expect(markets.map((m) => m.solver)).toEqual(["pointed"]);
        expect(await cache()).toEqual(before);
    });

    it("lets the solver go once the cache is two hours old", async () => {
        const pointed = pointedSolver();
        await read(pointed.index, { fetch: async () => [pointed.card()] });
        const entry = (await cache())!;
        await repository.saveCachedMarkets("regtest", REGISTRY, {
            ...entry,
            fetchedAt: Date.now() - TWO_HOURS_MS,
        });
        expect(await read(pointed.index, relayDown)).toEqual([]);
        expect((await cache())?.markets).toEqual([]);
    });

    it("asks the registry once a minute while it carries the solver, not on every call", async () => {
        const pointed = pointedSolver();
        await read(pointed.index, { fetch: async () => [pointed.card()] });
        const entry = (await cache())!;
        await repository.saveCachedMarkets("regtest", REGISTRY, {
            ...entry,
            fetchedAt: Date.now() - MARKETS_CACHE_TTL_MS,
        });
        const fetchImpl = jsonFetch([pointed.index]);
        const call = async () =>
            (
                await discoverMarkets({
                    network: "regtest",
                    registryUrl: REGISTRY,
                    repository,
                    fetchImpl,
                    transportCards: relaySilent,
                })
            ).map((m) => m.solver);
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
            for (let i = 0; i < 3; i++) expect(await call()).toEqual(["pointed"]);
            expect(fetchImpl).toHaveBeenCalledTimes(1);
            vi.setSystemTime(Date.now() + 60_000);
            expect(await call()).toEqual(["pointed"]);
            expect(fetchImpl).toHaveBeenCalledTimes(2);
        } finally {
            vi.useRealTimers();
        }
    });
});

describe("validatePlan", () => {
    const plan = (
        give: "base" | "quote",
        giveAmount: bigint,
        limits: Partial<DiscoveredMarket> = {},
    ) =>
        planOffer({
            market: { ...btcUsd, ...limits },
            give,
            feedValue: 100000,
            giveAmount,
            safetyBps: 0,
        });

    it("accepts a plan within balance and limits", () => {
        expect(
            validatePlan(plan("base", BigInt(10_000)), BigInt(20_000), BigInt(330)),
        ).toBeUndefined();
    });

    it("flags insufficient balance", () => {
        expect(validatePlan(plan("base", BigInt(10_000)), BigInt(5_000), BigInt(330))).toBe(
            "insufficient-balance",
        );
    });

    it("flags amounts outside the market limits", () => {
        expect(validatePlan(plan("base", BigInt(500)), BigInt(20_000), BigInt(330))).toBe(
            "below-min",
        );
        expect(validatePlan(plan("base", BigInt(6_000_000)), BigInt(10_000_000), BigInt(330))).toBe(
            "above-max",
        );
    });

    it.each([
        ["base", 700n, {}],
        ["quote", 70_000n, { max_quote_amount: "63000" }],
    ] as const)(
        "accepts a %s deposit of %s that only its own limits exclude",
        (give, amount, limits) => {
            expect(validatePlan(plan(give, amount, limits), 100_000n, 330n)).toBeUndefined();
        },
    );

    it.each([
        ["base", "quote", { min_base_amount: "0", max_base_amount: "0" }],
        ["quote", "base", { min_quote_amount: "0", max_quote_amount: "0" }],
    ] as const)("serves a one-way row giving %s, not %s", (served, unserved, limits) => {
        expect(validatePlan(plan(served, 10_000n, limits), 10_000n, 330n)).toBeUndefined();
        expect(validatePlan(plan(unserved, 10_000n, limits), 10_000n, 330n)).toBe("side-disabled");
    });

    it("flags a btc side below dust", () => {
        // giving quote: the received btc must be a viable VTXO
        const p = plan("quote", BigInt(152)); // -> 1515 sats, within limits
        expect(validatePlan(p, BigInt(1_000), BigInt(2_000))).toBe("below-dust");
        expect(validatePlan(p, BigInt(1_000), BigInt(330))).toBeUndefined();
    });

    it.each(["btc", "arkade:bitcoin/slip44:0", "arkade:mutinynet/slip44:1"])(
        "checks dust on a BTC side spelled %s, on either side",
        (id) => {
            const market = { ...btcUsd, base_asset: { ...btcUsd.base_asset, id } };
            for (const give of ["base", "quote"] as const) {
                const p = planOffer({
                    market,
                    give,
                    feedValue: 100000,
                    giveAmount: 10_000n,
                    safetyBps: 0,
                });
                const btc = give === "base" ? p.deposit.atomic : p.receive.atomic;
                expect(validatePlan(p, 20_000n, btc + 1n)).toBe("below-dust");
                expect(validatePlan(p, 20_000n, 330n)).toBeUndefined();
            }
        },
    );

    it("checks no dust on a CAIP-19 asset pair", () => {
        const market = {
            ...xauUsd,
            base_asset: { ...xauUsd.base_asset, id: `arkade:mutinynet/asset:${XAU_ID}` },
            quote_asset: { ...xauUsd.quote_asset, id: `arkade:mutinynet/asset:${USD_ID}` },
        };
        const p = planOffer({ market, give: "base", feedValue: 1, giveAmount: 200n, safetyBps: 0 });
        expect(validatePlan(p, 1_000n, 330n)).toBeUndefined();
    });

    it("skips the dust check when neither leg is BTC (#857)", () => {
        // both atomic sides sit under the sat dust number, but neither is sats:
        // asset deposits and fills ride the SDK's own dust carriers, so there is
        // no BTC leg to protect
        const p = planOffer({
            market: xauUsd,
            give: "base",
            feedValue: 1,
            giveAmount: BigInt(200),
            safetyBps: 0,
        });
        expect(validatePlan(p, BigInt(1_000), BigInt(330))).toBeUndefined();
    });

    it("picks the dust leg by asset id, not market orientation", () => {
        // a registry may publish BTC as the QUOTE asset; giving base then means
        // depositing the token, and dust must bound the received btc side
        const usdBtc: DiscoveredMarket = {
            ...btcUsd,
            pair: "USD/BTC",
            base_asset: btcUsd.quote_asset,
            quote_asset: btcUsd.base_asset,
            min_base_amount: btcUsd.min_quote_amount,
            max_base_amount: btcUsd.max_quote_amount,
            min_quote_amount: btcUsd.min_base_amount,
            max_quote_amount: btcUsd.max_base_amount,
            price_decimals: 0,
        };
        // 1 USD-cent -> 10 sats: 200 cents receives ~1994 sats (post-fee)
        const p = planOffer({
            market: usdBtc,
            give: "base",
            feedValue: 10,
            giveAmount: BigInt(200),
            safetyBps: 0,
        });
        // deposit atomic (200) is below the 330-sat dust number, but the btc leg
        // (~1994 sats) is fine — orientation-based selection would false-reject
        expect(validatePlan(p, BigInt(1_000), BigInt(330))).toBeUndefined();
        // and a genuinely sub-dust btc receive is still caught
        expect(validatePlan(p, BigInt(1_000), BigInt(2_500))).toBe("below-dust");
    });
});
