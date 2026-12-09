import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    MAX_CARD_AGE_SECONDS,
    stableStringify,
    type Network,
    type TransportCard,
} from "@arkade-os/solver-discovery";
import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hex } from "@scure/base";
import { createSwapClient } from "../../src/client/client";
import { discoveryIndex } from "../../src/client/discovery";
import { DiscoverySnapshotUnavailable, UnsupportedRoute } from "../../src/client/errors";
import type { QuoteInput } from "../../src/client/quote";
import type { RfqTransportFactory } from "../../src/client/transport";
import { InMemoryAssetSwapRepository } from "../../src/repository";
import {
    EMULATOR_PUBKEY_HEX,
    SOLVER_DISCOVERY_KEY,
    USD_ASSET_ID,
    acceptWallet,
    arkadeAssetAnswer,
    assetCard,
    clockAt,
    indexOf,
    lightningCard,
    pointedSolver,
    solverFor,
    solverTransport,
    spotCard,
} from "./fixtures";

const scan = vi.hoisted(() =>
    vi.fn<
        (
            network: Network,
            relays: readonly string[],
            signal?: AbortSignal,
        ) => Promise<TransportCard[]>
    >(),
);

vi.mock("../../src/nostr", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../src/nostr")>()),
    nostrDiscoveryFetcher: () => scan,
}));

const NOW = 1_700_000_000;
const RELAY = "wss://relay.example";
const REGISTRY = "https://registry.example/regtest.json";
const NOSTR = { relays: [RELAY] };
const RECEIVE: QuoteInput = { via: "lightning", amount: 5_000n, amountOn: "give" };
const USD = `arkade:regtest/asset:${USD_ASSET_ID}` as const;
const BUY: QuoteInput = {
    give: "arkade:regtest/slip44:1",
    take: USD,
    amount: 10_000n,
    amountOn: "give",
};
const ASSET_FEED = "https://feed.example/btc-usd";

const assetDelivery = (): TransportCard => {
    const {
        solver: _solver,
        source: _source,
        sourceType: _sourceType,
        discovery_pubkey: _pubkey,
        transports,
        ...market
    } = assetCard;
    const card = {
        version: 0,
        name: "unlisted-asset",
        discovery_pubkey: SOLVER_DISCOVERY_KEY,
        transports,
        markets: [{ ...market, price_feed: ASSET_FEED }],
    };
    const digest = sha256(new TextEncoder().encode(stableStringify(card)));
    const sig = hex.encode(schnorr.sign(digest, new Uint8Array(32).fill(4)));
    return {
        pubkey: SOLVER_DISCOVERY_KEY,
        createdAt: NOW,
        card: { ...card, sig },
    };
};

beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW * 1000);
    scan.mockReset();
});

afterEach(() => {
    vi.useRealTimers();
});

describe("Nostr solver card discovery", () => {
    it("lists and quotes an unlisted solver without fetching a registry", async () => {
        const unlisted = pointedSolver("unlisted");
        scan.mockResolvedValue([unlisted.card()]);
        const wallet = await acceptWallet();
        const fetchImpl = vi.fn<typeof fetch>();
        const transport = solverTransport(solverFor(clockAt(NOW)), {
            attestedResponder: unlisted.solver.discovery_pubkey,
        });
        const transportFor = vi.fn<RfqTransportFactory>(() => transport);
        const client = createSwapClient({
            wallet: wallet.wallet,
            discovery: { registryUrl: null, nostr: NOSTR, fetchImpl },
            emulatorPubkey: EMULATOR_PUBKEY_HEX,
            transportFor,
        });

        try {
            const provenance = {
                source: `nostr:${unlisted.solver.discovery_pubkey}`,
                sourceType: "transport",
            };
            const markets = await client.markets();
            expect(markets).toHaveLength(1);
            expect(markets[0]).toMatchObject({
                ...provenance,
                snapshot: { live: true, source: "nostr" },
            });
            expect(await client.candidates(RECEIVE)).toMatchObject([{ card: provenance }]);
            expect(transportFor).not.toHaveBeenCalled();

            const quote = await client.quote(RECEIVE);
            expect(quote.market).toMatchObject(provenance);
            const rendezvous = transportFor.mock.calls[0]?.[0];
            expect(rendezvous?.solverPubkey).toBe(unlisted.solver.discovery_pubkey);
            expect(rendezvous?.relays.map((relay) => new URL(relay).href)).toEqual([
                new URL(RELAY).href,
            ]);
            expect(transport.sent).toHaveLength(1);
            expect(wallet.sent).toEqual([]);
            expect(fetchImpl).not.toHaveBeenCalled();
            expect(scan).toHaveBeenCalledTimes(1);
            expect(scan.mock.calls[0]?.[0]).toBe("regtest");
        } finally {
            await client[Symbol.asyncDispose]();
        }
    });

    it("refreshes listed cards and keeps open cards out of the registry cache", async () => {
        const listed = pointedSolver("listed");
        scan.mockResolvedValue([pointedSolver("unlisted").card(), listed.card()]);
        const repository = new InMemoryAssetSwapRepository();
        const resolveListed = vi.fn(async () => [listed.card()]);
        const config = {
            registryUrl: REGISTRY,
            nostr: NOSTR,
            transportCards: { fetch: resolveListed },
            fetchImpl: vi.fn<typeof fetch>(
                async () =>
                    new Response(
                        JSON.stringify({ ...indexOf([spotCard]), solvers: [listed.solver] }),
                    ),
            ),
        };
        const index = discoveryIndex({ network: "regtest", config, repository });

        const snapshot = await index.load();
        expect(snapshot.markets.map((market) => market.sourceType).sort()).toEqual([
            "registry",
            "registry",
            "transport",
        ]);
        expect(resolveListed).toHaveBeenCalledExactlyOnceWith([listed.solver], "regtest");
        const cached = await repository.getCachedMarkets("regtest", REGISTRY);
        expect(cached?.markets.map((market) => market.solver).sort()).toEqual(
            [spotCard.solver, listed.solver.name].sort(),
        );
    });

    it("joins relay cards with cached feed markets when a configured registry is down", async () => {
        scan.mockResolvedValue([pointedSolver("unlisted").card()]);
        const repository = new InMemoryAssetSwapRepository();
        await repository.saveCachedMarkets("regtest", REGISTRY, {
            markets: [spotCard, lightningCard],
            fetchedAt: NOW * 1000,
        });
        const index = discoveryIndex({
            network: "regtest",
            config: {
                registryUrl: REGISTRY,
                nostr: NOSTR,
                fetchImpl: async () => {
                    throw new Error("registry unavailable");
                },
            },
            repository,
        });

        const snapshot = await index.load();
        expect(snapshot.ref).toMatchObject({ live: true, source: "nostr" });
        // The cached negotiated card cannot pin a responder, so it stays out.
        expect(snapshot.markets.map((market) => market.solver).sort()).toEqual(
            [spotCard.solver, "unlisted"].sort(),
        );
        expect((await repository.getCachedMarkets("regtest", REGISTRY))?.markets).toEqual([
            spotCard,
            lightningCard,
        ]);
    });

    it.each([
        ["supersedes", [ASSET_FEED], ["transport"]],
        ["leaves alone when it is refused", [], ["registry"]],
    ])(
        "a solver's relay card %s its cached listing while the registry is down",
        async (_case, allowedPriceFeeds, sourceTypes) => {
            // It names a price feed, so the allowlist decides whether the relay card is usable.
            scan.mockResolvedValue([assetDelivery()]);
            const repository = new InMemoryAssetSwapRepository();
            await repository.saveCachedMarkets("regtest", REGISTRY, {
                markets: [
                    {
                        ...spotCard,
                        solver: "unlisted-asset",
                        discovery_pubkey: SOLVER_DISCOVERY_KEY,
                    },
                ],
                fetchedAt: NOW * 1000,
            });
            const index = discoveryIndex({
                network: "regtest",
                repository,
                config: {
                    registryUrl: REGISTRY,
                    nostr: { ...NOSTR, allowedPriceFeeds },
                    fetchImpl: async () => {
                        throw new Error("registry unavailable");
                    },
                },
            });

            const { markets } = await index.load();
            expect(markets.map((market) => market.sourceType)).toEqual(sourceTypes);
        },
    );

    it("keeps a cached listing if its relay replacement expires during the cache read", async () => {
        scan.mockResolvedValue([{ ...assetDelivery(), createdAt: NOW - MAX_CARD_AGE_SECONDS + 1 }]);
        const repository = new InMemoryAssetSwapRepository();
        const cached = {
            markets: [{ ...spotCard, discovery_pubkey: SOLVER_DISCOVERY_KEY }],
            fetchedAt: NOW * 1000,
        };
        vi.spyOn(repository, "getCachedMarkets").mockImplementationOnce(async () => {
            vi.setSystemTime((NOW + 2) * 1000);
            return cached;
        });
        const index = discoveryIndex({
            network: "regtest",
            repository,
            config: {
                registryUrl: REGISTRY,
                nostr: { ...NOSTR, allowedPriceFeeds: [ASSET_FEED] },
                fetchImpl: async () => {
                    throw new Error("registry unavailable");
                },
            },
        });

        const snapshot = await index.load();
        expect(snapshot.markets).toEqual(cached.markets);
        expect(snapshot.ref).toMatchObject({ live: true, source: "nostr" });
    });

    it.each([
        ["no relays", { relays: [] }],
        ["an http relay", { relays: ["https://relay.example"] }],
        ["relay credentials", { relays: ["wss://user@relay.example"] }],
        ["a relay fragment", { relays: ["wss://relay.example/#x"] }],
        ["a relay port out of range", { relays: ["wss://relay.example:99999"] }],
        ["a relay port that is not a number", { relays: ["wss://relay.example:abc"] }],
        [
            "too many relays",
            { relays: Array.from({ length: 99 }, (_, i) => `wss://r${i}.example`) },
        ],
        ["a zero timeout", { ...NOSTR, timeoutMs: 0 }],
        ["a timeout past the limit", { ...NOSTR, timeoutMs: 30_001 }],
    ])("refuses a nostr setting with %s", (_case, nostr) => {
        expect(() => discoveryIndex({ network: "regtest", config: { nostr } })).toThrow(
            /discovery\.nostr/,
        );
    });

    it("distinguishes an empty relay read from relay unavailability", async () => {
        scan.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("relays did not answer"));
        const fetchImpl = vi.fn<typeof fetch>();
        const index = discoveryIndex({
            network: "regtest",
            config: { registryUrl: null, nostr: NOSTR, fetchImpl },
        });

        expect(await index.load()).toMatchObject({
            markets: [],
            ref: { live: true, source: "nostr" },
        });
        await expect(index.load({ refresh: true })).rejects.toBeInstanceOf(
            DiscoverySnapshotUnavailable,
        );
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("keeps held relay markets through a failed scan until their cards expire", async () => {
        const card = pointedSolver("unlisted").card();
        scan.mockResolvedValueOnce([card]).mockRejectedValue(new Error("relays did not answer"));
        const index = discoveryIndex({
            network: "regtest",
            config: {
                registryUrl: REGISTRY,
                nostr: NOSTR,
                fetchImpl: async () => new Response(JSON.stringify(indexOf([spotCard]))),
            },
        });
        const solvers = async () =>
            (await index.load({ refresh: true })).markets.map((market) => market.solver).sort();
        const both = [spotCard.solver, "unlisted"].sort();

        expect(await solvers()).toEqual(both);
        expect(await solvers()).toEqual(both);
        vi.setSystemTime((NOW + MAX_CARD_AGE_SECONDS) * 1000);
        expect(await solvers()).toEqual([spotCard.solver]);
    });

    it("keeps the last snapshot after a refresh that reaches no source", async () => {
        scan.mockResolvedValueOnce([pointedSolver("unlisted").card()]);
        scan.mockRejectedValue(new Error("relays did not answer"));
        const fetchImpl = vi
            .fn<typeof fetch>()
            .mockResolvedValueOnce(new Response(JSON.stringify(indexOf([spotCard]))))
            .mockRejectedValue(new Error("registry unavailable"));
        const index = discoveryIndex({
            network: "regtest",
            config: { registryUrl: REGISTRY, nostr: NOSTR, fetchImpl },
        });

        const snapshot = await index.load();
        await expect(index.load({ refresh: true })).rejects.toBeInstanceOf(
            DiscoverySnapshotUnavailable,
        );
        expect(await index.peek()).toEqual(snapshot);
    });

    it.each(["cache", "local"] as const)(
        "keeps unexpired relay markets alongside the %s fallback after both reads fail",
        async (source) => {
            const aged = pointedSolver("aged").card();
            const fresh = pointedSolver("fresh").card();
            scan.mockResolvedValueOnce([
                { ...aged, createdAt: NOW - MAX_CARD_AGE_SECONDS + 1 },
                fresh,
            ]);
            scan.mockRejectedValue(new Error("relays did not answer"));
            const fetchImpl = vi
                .fn<typeof fetch>()
                .mockResolvedValueOnce(new Response(JSON.stringify(indexOf([lightningCard]))))
                .mockRejectedValue(new Error("registry unavailable"));
            const { solver: _solver, source: _source, sourceType: _type, ...market } = spotCard;
            const repository = source === "cache" ? new InMemoryAssetSwapRepository() : undefined;
            const index = discoveryIndex({
                network: "regtest",
                repository,
                config: {
                    registryUrl: REGISTRY,
                    nostr: NOSTR,
                    fetchImpl,
                    localCards:
                        source === "local"
                            ? [{ card: { version: 0, name: "pinned", markets: [market] } }]
                            : undefined,
                },
            });

            expect((await index.load()).markets.map((entry) => entry.solver)).toContain("aged");
            vi.setSystemTime((NOW + 2) * 1000);
            const fallback = await index.load({ refresh: true });
            const fallbackMarket = source === "cache" ? lightningCard.solver : "pinned";
            expect(fallback.ref).toMatchObject({ live: source === "local", source });
            expect(fallback.markets.map((entry) => entry.solver).sort()).toEqual(
                [fallbackMarket, "fresh"].sort(),
            );
            expect(await index.peek()).toEqual(fallback);
            vi.setSystemTime((NOW + MAX_CARD_AGE_SECONDS) * 1000);
            expect((await index.peek()).markets.map((entry) => entry.solver)).toEqual([
                fallbackMarket,
            ]);
        },
    );

    it("refreshes a held Nostr market by the time its card expires", async () => {
        const card = pointedSolver("unlisted").card();
        const createdAt = NOW - MAX_CARD_AGE_SECONDS + 1;
        scan.mockResolvedValue([{ ...card, createdAt }]);
        const index = discoveryIndex({
            network: "regtest",
            config: { registryUrl: null, nostr: NOSTR },
        });

        expect((await index.load()).markets).toHaveLength(1);
        vi.setSystemTime((NOW + 2) * 1000);
        expect((await index.load()).markets).toEqual([]);
        expect(scan).toHaveBeenCalledTimes(2);
    });

    it.each([REGISTRY, null])(
        "keeps other live markets in a peek after relay expiry (%s)",
        async (registryUrl) => {
            const aging = pointedSolver("aging").card();
            scan.mockResolvedValue([
                { ...aging, createdAt: NOW - MAX_CARD_AGE_SECONDS + 1 },
                pointedSolver("fresh").card(),
            ]);
            const fetchImpl = vi.fn<typeof fetch>(
                async () => new Response(JSON.stringify(indexOf([spotCard]))),
            );
            const index = discoveryIndex({
                network: "regtest",
                config: { registryUrl, nostr: NOSTR, fetchImpl },
            });

            const snapshot = await index.load();
            expect(snapshot.markets.map((market) => market.solver)).toContain("aging");
            vi.setSystemTime((NOW + 2) * 1000);

            expect(await index.peek()).toEqual({
                ref: snapshot.ref,
                markets: snapshot.markets.filter((market) => market.solver !== "aging"),
            });
            expect(scan).toHaveBeenCalledTimes(1);
            expect(fetchImpl).toHaveBeenCalledTimes(registryUrl ? 1 : 0);
        },
    );

    it("keeps the fresh relay cards when a sibling expires during a registry cache write", async () => {
        const aging = pointedSolver("aging").card();
        scan.mockResolvedValue([
            { ...aging, createdAt: NOW - MAX_CARD_AGE_SECONDS + 1 },
            pointedSolver("fresh").card(),
        ]);
        const repository = new InMemoryAssetSwapRepository();
        vi.spyOn(repository, "saveCachedMarkets").mockImplementationOnce(async () => {
            vi.setSystemTime((NOW + 2) * 1000);
        });
        const index = discoveryIndex({
            network: "regtest",
            config: {
                registryUrl: REGISTRY,
                nostr: NOSTR,
                fetchImpl: async () => new Response(JSON.stringify(indexOf([spotCard]))),
            },
            repository,
        });

        const snapshot = await index.load();
        expect(
            snapshot.markets
                .filter((market) => market.sourceType === "transport")
                .map((market) => market.solver),
        ).toEqual(["fresh"]);
    });

    it("honors the registry allowlist before negotiating with an open solver", async () => {
        scan.mockResolvedValue([pointedSolver("unlisted").card()]);
        const wallet = await acceptWallet();
        const transportFor = vi.fn<RfqTransportFactory>();
        const client = createSwapClient({
            wallet: wallet.wallet,
            discovery: { registryUrl: null, nostr: NOSTR },
            policy: { allowedRegistries: [REGISTRY] },
            transportFor,
        });

        try {
            expect(await client.markets()).toEqual([]);
            await expect(client.quote(RECEIVE)).rejects.toBeInstanceOf(UnsupportedRoute);
            expect(transportFor).not.toHaveBeenCalled();
        } finally {
            await client[Symbol.asyncDispose]();
        }
    });

    it.each([
        ["by default", undefined],
        ["when only its host is listed", ["https://feed.example"]],
    ])("refuses an open asset market %s before negotiation", async (_case, allowedPriceFeeds) => {
        scan.mockResolvedValue([assetDelivery()]);
        const wallet = await acceptWallet();
        const fetchImpl = vi.fn<typeof fetch>();
        const transportFor = vi.fn<RfqTransportFactory>();
        const client = createSwapClient({
            wallet: wallet.wallet,
            discovery: { registryUrl: null, nostr: { ...NOSTR, allowedPriceFeeds } },
            fetchImpl,
            transportFor,
        });

        try {
            expect(await client.markets()).toEqual([]);
            await expect(client.quote(BUY)).rejects.toBeInstanceOf(UnsupportedRoute);
            expect(transportFor).not.toHaveBeenCalled();
            expect(fetchImpl).not.toHaveBeenCalled();
        } finally {
            await client[Symbol.asyncDispose]();
        }
    });

    it("quotes an open asset market with an exact approved fee feed and refuses redirects", async () => {
        scan.mockResolvedValue([assetDelivery()]);
        const wallet = await acceptWallet();
        const transport = solverTransport((payload) =>
            arkadeAssetAnswer(payload, clockAt(NOW), { toAmount: 990n }),
        );
        const fetchImpl = vi.fn<typeof fetch>(
            async () => new Response(JSON.stringify({ price: 100_000 })),
        );
        const client = createSwapClient({
            wallet: wallet.wallet,
            discovery: { registryUrl: null, nostr: { ...NOSTR, allowedPriceFeeds: [ASSET_FEED] } },
            emulatorPubkey: EMULATOR_PUBKEY_HEX,
            fetchImpl,
            transportFor: () => transport,
        });

        try {
            expect(await client.markets()).toMatchObject([
                { sourceType: "transport", backend: "rfq" },
            ]);
            expect(fetchImpl).not.toHaveBeenCalled();
            await expect(client.quote({ ...BUY, take: "USD" })).rejects.toMatchObject({
                reason: "unknown_alias",
            });
            expect(transport.sent).toHaveLength(0);
            const quote = await client.quote({ ...BUY, give: "BTC" });
            expect(quote.fee).toEqual({ amount: 10n, asset: USD });
            expect(transport.sent).toHaveLength(1);
            expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
                ASSET_FEED,
                expect.objectContaining({ redirect: "error" }),
            );
        } finally {
            await client[Symbol.asyncDispose]();
        }
    });
});
