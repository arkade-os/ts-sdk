import { afterEach, describe, expect, it, vi } from "vitest";
import {
    finalizeEvent,
    generateSecretKey,
    getPublicKey,
    SimplePool,
    type Event,
} from "nostr-tools";
import {
    MAX_CARD_AGE_SECONDS,
    SOLVER_CARD_KIND,
    type IndexSolver,
} from "@arkade-os/solver-discovery";
import { nostrCardFetcher, nostrDiscoveryFetcher } from "../src/nostr";

interface Params {
    onevent: (event: Event) => void;
    oneose?: () => void;
    onclose?: (reasons: unknown[]) => void;
}

/** A pool whose relays the test speaks for. It verifies nothing, as a lent pool may not. */
const relayStub = () => {
    const reqs: { relays: string[]; filter: unknown; params: Params }[] = [];
    const requestWaiters = new Map<number, () => void>();
    const subscriptionClose = vi.fn();
    const pool = {
        subscribeMany(relays: string[], filter: unknown, params: Params) {
            reqs.push({ relays, filter, params });
            requestWaiters.get(reqs.length)?.();
            requestWaiters.delete(reqs.length);
            return { close: subscriptionClose };
        },
        close: vi.fn(),
    };
    return {
        pool: pool as never,
        reqs,
        subscriptionClose,
        poolClose: pool.close,
        waitForRequests: (count: number) =>
            reqs.length >= count
                ? Promise.resolve()
                : new Promise<void>((resolve) => requestWaiters.set(count, resolve)),
        deliver: (...events: Event[]) => events.forEach((e) => reqs[0].params.onevent(e)),
        eose: () => reqs[0].params.oneose?.(),
        dropEveryRelay: () => reqs[0].params.onclose?.([]),
    };
};

const DISCOVERY_RELAYS = ["wss://one.example", "wss://two.example"];

const solverKey = () => {
    const secret = generateSecretKey();
    return { secret, pubkey: getPublicKey(secret) };
};

/** Signed, then off the wire: the round trip drops `finalizeEvent`'s cached "verified" mark. */
const cardEvent = (
    secret: Uint8Array,
    createdAt: number,
    over: { d?: string | null; content?: string; tags?: string[][]; kind?: number } = {},
): Event =>
    JSON.parse(
        JSON.stringify(
            finalizeEvent(
                {
                    kind: over.kind ?? SOLVER_CARD_KIND,
                    created_at: createdAt,
                    tags: over.tags ?? (over.d === null ? [] : [["d", over.d ?? "mutinynet"]]),
                    content: over.content ?? JSON.stringify({ name: "solver", at: createdAt }),
                },
                secret,
            ),
        ),
    );

const listed = (pubkey: string, relays = ["wss://relay.example"]): IndexSolver => ({
    name: "solver",
    discovery_pubkey: pubkey,
    transports: { nostr: { relays } },
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe("nostrDiscoveryFetcher", () => {
    it("asks configured relays for recent cards on the requested network without an author filter", async () => {
        const now = 1_700_000_000;
        vi.spyOn(Date, "now").mockReturnValue(now * 1000);
        const relay = relayStub();
        const fetchCards = nostrDiscoveryFetcher({ pool: relay.pool });
        const pending = fetchCards("mutinynet", [DISCOVERY_RELAYS[0]!, ...DISCOVERY_RELAYS]);
        await relay.waitForRequests(2);
        expect(relay.reqs.map((req) => req.relays)).toEqual(
            DISCOVERY_RELAYS.map((url) => [new URL(url).href]),
        );
        for (const { filter, params } of relay.reqs) {
            expect(filter).toEqual({
                kinds: [SOLVER_CARD_KIND],
                "#d": ["mutinynet"],
                since: now - MAX_CARD_AGE_SECONDS,
                limit: expect.any(Number),
            });
            params.oneose?.();
        }
        await expect(pending).resolves.toEqual([]);
        expect(relay.subscriptionClose).toHaveBeenCalledTimes(2);
        expect(relay.poolClose).not.toHaveBeenCalled();
    });

    it("uses the freshest authenticated event for each author across relays", async () => {
        const now = 1_700_000_000;
        vi.spyOn(Date, "now").mockReturnValue(now * 1000);
        const a = solverKey();
        const b = solverKey();
        const relay = relayStub();
        const pending = nostrDiscoveryFetcher({ pool: relay.pool })("mutinynet", DISCOVERY_RELAYS);
        await relay.waitForRequests(2);
        const [low, high] = [
            cardEvent(a.secret, now, { content: '{"name":"one"}' }),
            cardEvent(a.secret, now, { content: '{"name":"two"}' }),
        ].sort((x, y) => (x.id < y.id ? -1 : 1));
        const forged = { ...cardEvent(a.secret, now + 1), sig: "00".repeat(64) };
        relay.deliver(
            high!,
            forged,
            cardEvent(a.secret, now + MAX_CARD_AGE_SECONDS + 1),
            cardEvent(b.secret, now - MAX_CARD_AGE_SECONDS - 1),
            cardEvent(b.secret, now, { d: "bitcoin" }),
            cardEvent(b.secret, now, { d: null }),
            cardEvent(b.secret, now, { kind: 1 }),
            cardEvent(b.secret, now, {
                tags: [
                    ["d", "mutinynet"],
                    ["d", "bitcoin"],
                ],
            }),
            cardEvent(b.secret, now, { content: JSON.stringify("x".repeat(100_001)) }),
        );
        relay.reqs[1]!.params.onevent(low!);
        for (const { params } of relay.reqs) params.oneose?.();
        await expect(pending).resolves.toEqual([
            { pubkey: a.pubkey, createdAt: now, card: JSON.parse(low!.content) },
        ]);
    });

    it("discards a replaced card when the newest signed content is malformed and never fills a miss", async () => {
        const now = Math.floor(Date.now() / 1000);
        const a = solverKey();
        const relay = relayStub();
        const fetchCards = nostrDiscoveryFetcher({ pool: relay.pool });
        const first = fetchCards("mutinynet", DISCOVERY_RELAYS.slice(0, 1));
        await relay.waitForRequests(1);
        relay.deliver(cardEvent(a.secret, now - 1));
        relay.eose();
        await expect(first).resolves.toHaveLength(1);

        const missing = fetchCards("mutinynet", DISCOVERY_RELAYS.slice(0, 1));
        await relay.waitForRequests(2);
        relay.reqs[1]!.params.oneose?.();
        await expect(missing).resolves.toEqual([]);

        const replaced = fetchCards("mutinynet", DISCOVERY_RELAYS.slice(0, 1));
        await relay.waitForRequests(3);
        const { params } = relay.reqs[2]!;
        params.onevent(cardEvent(a.secret, now - 1));
        params.onevent(cardEvent(a.secret, now, { content: "{" }));
        params.oneose?.();
        await expect(replaced).resolves.toEqual([{ pubkey: a.pubkey, createdAt: now, card: null }]);
    });

    it("bounds the number of returned authors when the relay ignores the filter limit", async () => {
        const now = Math.floor(Date.now() / 1000);
        const relay = relayStub();
        const pending = nostrDiscoveryFetcher({ pool: relay.pool })(
            "mutinynet",
            DISCOVERY_RELAYS.slice(0, 1),
        );
        await relay.waitForRequests(1);
        const { limit } = relay.reqs[0]!.filter as { limit: number };
        relay.deliver(
            ...Array.from({ length: limit + 1 }, () => cardEvent(solverKey().secret, now)),
        );
        relay.eose();
        await expect(pending).resolves.toHaveLength(limit);
    });

    it("distinguishes an actual EOSE from a failed relay's synthetic EOSE", async () => {
        const relay = relayStub();
        const fetchCards = nostrDiscoveryFetcher({ pool: relay.pool });
        const partial = fetchCards("mutinynet", DISCOVERY_RELAYS);
        await relay.waitForRequests(2);
        relay.eose();
        relay.dropEveryRelay();
        relay.reqs[1]!.params.oneose?.();
        await expect(partial).resolves.toEqual([]);

        const failed = fetchCards("mutinynet", DISCOVERY_RELAYS);
        await relay.waitForRequests(4);
        for (const { params } of relay.reqs.slice(2)) {
            params.oneose?.();
            params.onclose?.([{ reason: "connection failed" }]);
        }
        await expect(failed).rejects.toThrow(/relay/i);
        expect(relay.subscriptionClose).toHaveBeenCalledTimes(4);
    });

    it("reports an unavailable source through the real pool when every connection is refused", async () => {
        const pool = new SimplePool();
        pool.allowConnectingToRelay = () => false;
        const fetchCards = nostrDiscoveryFetcher({ pool });
        await expect(fetchCards("mutinynet", DISCOVERY_RELAYS)).rejects.toThrow(/relay/i);
    });

    it("rejects an unanswered timeout and returns authenticated cards received before the deadline", async () => {
        const relay = relayStub();
        const fetchCards = nostrDiscoveryFetcher({ pool: relay.pool, timeoutMs: 20 });
        await expect(fetchCards("mutinynet", DISCOVERY_RELAYS)).rejects.toThrow(/relay/i);

        const received = fetchCards("mutinynet", DISCOVERY_RELAYS);
        await relay.waitForRequests(4);
        relay.reqs[2]!.params.onevent(cardEvent(solverKey().secret, Math.floor(Date.now() / 1000)));
        await expect(received).resolves.toHaveLength(1);
        expect(relay.subscriptionClose).toHaveBeenCalledTimes(4);
    });

    it("closes every read when cancelled and refuses to open an already aborted scan", async () => {
        const relay = relayStub();
        const fetchCards = nostrDiscoveryFetcher({ pool: relay.pool });
        const controller = new AbortController();
        const reason = new Error("cancelled");
        const pending = fetchCards("mutinynet", DISCOVERY_RELAYS, controller.signal);
        await relay.waitForRequests(2);
        controller.abort(reason);
        await expect(pending).rejects.toBe(reason);
        await expect(fetchCards("mutinynet", DISCOVERY_RELAYS, controller.signal)).rejects.toBe(
            reason,
        );
        expect(relay.reqs).toHaveLength(2);
        expect(relay.subscriptionClose).toHaveBeenCalledTimes(2);
    });
});

describe("nostrCardFetcher", () => {
    it("asks once, over every listed relay, for the listed keys' cards on this network", async () => {
        const a = solverKey();
        const b = solverKey();
        const relay = relayStub();
        const pending = nostrCardFetcher({ pool: relay.pool }).fetch(
            [
                listed(a.pubkey, ["wss://one", "wss://two"]),
                listed(b.pubkey, ["wss://two", "wss://three"]),
                listed(a.pubkey, ["wss://one"]),
            ],
            "mutinynet",
        );
        relay.eose();
        await pending;

        expect(relay.reqs).toHaveLength(1);
        expect(relay.reqs[0].relays).toEqual(["wss://one", "wss://two", "wss://three"]);
        expect(relay.reqs[0].filter).toEqual({
            kinds: [38859],
            authors: [a.pubkey, b.pubkey],
            "#d": ["mutinynet"],
        });
    });

    it("keeps each key's latest card, whatever order the relays deliver in", async () => {
        const a = solverKey();
        const b = solverKey();
        const relay = relayStub();
        const pending = nostrCardFetcher({ pool: relay.pool }).fetch(
            [listed(a.pubkey), listed(b.pubkey)],
            "mutinynet",
        );
        relay.deliver(
            cardEvent(a.secret, 100),
            cardEvent(a.secret, 300),
            cardEvent(b.secret, 50),
            cardEvent(a.secret, 200),
        );
        relay.eose();
        const cards = await pending;

        expect(cards).toHaveLength(2);
        expect(cards).toContainEqual({
            pubkey: a.pubkey,
            createdAt: 300,
            card: { name: "solver", at: 300 },
        });
        expect(cards).toContainEqual({
            pubkey: b.pubkey,
            createdAt: 50,
            card: { name: "solver", at: 50 },
        });
    });

    it("breaks a same-second tie by the lower event id, as NIP-01 does", async () => {
        const a = solverKey();
        const [low, high] = [
            cardEvent(a.secret, 100, { content: '{"v":1}' }),
            cardEvent(a.secret, 100, { content: '{"v":2}' }),
        ].sort((x, y) => (x.id < y.id ? -1 : 1));
        const relay = relayStub();
        const pending = nostrCardFetcher({ pool: relay.pool }).fetch(
            [listed(a.pubkey)],
            "mutinynet",
        );
        relay.deliver(high, low, high);
        relay.eose();

        expect((await pending).map((c) => c.card)).toEqual([JSON.parse(low.content)]);
    });

    it("drops an unasked key, another network, a missing d tag and a bad signature, so none can shadow the real card", async () => {
        const a = solverKey();
        const stranger = solverKey();
        const relay = relayStub();
        const pending = nostrCardFetcher({ pool: relay.pool }).fetch(
            [listed(a.pubkey)],
            "mutinynet",
        );
        relay.deliver(
            cardEvent(a.secret, 100),
            cardEvent(stranger.secret, 500),
            cardEvent(a.secret, 400, { d: "bitcoin" }),
            cardEvent(a.secret, 450, { d: null }),
            { ...cardEvent(a.secret, 900), content: '{"name":"forged"}' },
        );
        relay.eose();

        expect(await pending).toEqual([
            { pubkey: a.pubkey, createdAt: 100, card: { name: "solver", at: 100 } },
        ]);
    });

    it("skips a card it cannot parse, and the older card that one replaced", async () => {
        const a = solverKey();
        const b = solverKey();
        const relay = relayStub();
        const pending = nostrCardFetcher({ pool: relay.pool }).fetch(
            [listed(a.pubkey), listed(b.pubkey)],
            "mutinynet",
        );
        relay.deliver(
            cardEvent(a.secret, 100),
            cardEvent(a.secret, 200, { content: "{not json" }),
            cardEvent(b.secret, 100),
        );
        relay.eose();

        expect((await pending).map((c) => c.pubkey)).toEqual([b.pubkey]);
    });

    it("answers on EOSE, closing its subscription but never a pool it was lent", async () => {
        const a = solverKey();
        const relay = relayStub();
        const pending = nostrCardFetcher({ pool: relay.pool }).fetch(
            [listed(a.pubkey)],
            "mutinynet",
        );
        relay.deliver(cardEvent(a.secret, 100));
        relay.eose();

        expect(await pending).toHaveLength(1);
        expect(relay.subscriptionClose).toHaveBeenCalledTimes(1);
        expect(relay.poolClose).not.toHaveBeenCalled();
    });

    it("answers with what arrived when the relays never finish", async () => {
        const a = solverKey();
        const relay = relayStub();
        const pending = nostrCardFetcher({ pool: relay.pool, timeoutMs: 20 }).fetch(
            [listed(a.pubkey)],
            "mutinynet",
        );
        relay.deliver(cardEvent(a.secret, 100));

        expect(await pending).toHaveLength(1);
        expect(relay.subscriptionClose).toHaveBeenCalledTimes(1);
    });

    it("answers with nothing when every relay drops", async () => {
        const relay = relayStub();
        const pending = nostrCardFetcher({ pool: relay.pool }).fetch(
            [listed(solverKey().pubkey)],
            "mutinynet",
        );
        relay.dropEveryRelay();

        expect(await pending).toEqual([]);
    });

    it("refuses a timeout that is zero or one a timer cannot hold", () => {
        for (const timeoutMs of [0, 2 ** 31]) {
            expect(() => nostrCardFetcher({ timeoutMs })).toThrow(/timeoutMs/);
        }
    });

    it("answers a missed delivery with the newest card it saw, for that network only", async () => {
        const a = solverKey();
        const relay = relayStub();
        const fetcher = nostrCardFetcher({ pool: relay.pool });
        const first = fetcher.fetch([listed(a.pubkey)], "mutinynet");
        relay.deliver(cardEvent(a.secret, 100));
        relay.eose();
        await first;

        const missed = fetcher.fetch([listed(a.pubkey)], "mutinynet");
        relay.reqs[1].params.oneose?.();
        expect((await missed).map((c) => c.createdAt)).toEqual([100]);

        const elsewhere = fetcher.fetch([listed(a.pubkey)], "bitcoin");
        relay.reqs[2].params.oneose?.();
        expect(await elsewhere).toEqual([]);
    });

    it("opens nothing when there is no one, or nowhere, to ask", async () => {
        const subscribeMany = vi
            .spyOn(SimplePool.prototype, "subscribeMany")
            .mockImplementation(() => {
                throw new Error("opened a subscription");
            });
        const unreachable = { name: "solver", discovery_pubkey: solverKey().pubkey };

        expect(await nostrCardFetcher().fetch([], "mutinynet")).toEqual([]);
        expect(await nostrCardFetcher().fetch([unreachable], "mutinynet")).toEqual([]);
        expect(subscribeMany).not.toHaveBeenCalled();
    });

    it("shares one pool by default and closes only the subscription", async () => {
        const subscriptionClose = vi.fn();
        vi.spyOn(SimplePool.prototype, "subscribeMany").mockImplementation(
            (_relays, _filter, params) => {
                queueMicrotask(() => params.oneose?.());
                return { close: subscriptionClose };
            },
        );
        const poolClose = vi.spyOn(SimplePool.prototype, "close").mockImplementation(() => {});

        await nostrCardFetcher().fetch(
            [listed(solverKey().pubkey, ["wss://x", "wss://y"])],
            "mutinynet",
        );
        expect(subscriptionClose).toHaveBeenCalledTimes(1);
        expect(poolClose).not.toHaveBeenCalled();
        const { closeSharedNostrPool } = await import("../src/nostr");
        closeSharedNostrPool();
    });
});
