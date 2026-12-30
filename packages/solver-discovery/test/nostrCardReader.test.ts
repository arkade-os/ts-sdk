import assert from "node:assert/strict";
import { once } from "node:events";
import { test, type TestContext } from "node:test";
import { hexToBytes } from "@noble/hashes/utils.js";
import { finalizeEvent, type Event } from "nostr-tools/pure";
import { WebSocketServer } from "ws";
import {
    discover,
    MAX_CARD_AGE_SECONDS,
    nostrCardTransport,
    SOLVER_CARD_KIND,
} from "../src/index.ts";
import { KEYS, makeMarket, signed } from "./helpers.ts";

const NOW = 1_700_000_100;
const SOLVER = KEYS[0];

function cardEvent(url: string, createdAt = NOW, fee = 12): Event {
    const card = signed({
        version: 0,
        name: "signed-solver",
        discovery_pubkey: SOLVER.pk,
        transports: { nostr: { relays: [url, "wss://unqueried.example/"] } },
        markets: [makeMarket({ fee_bps: fee })],
    });
    return event(JSON.stringify(card), createdAt);
}

function event(
    content: string,
    created_at: number,
    network = "bitcoin",
    kind = SOLVER_CARD_KIND,
): Event {
    return finalizeEvent(
        { kind, tags: [["d", network]], content, created_at },
        hexToBytes(SOLVER.sk),
    );
}

async function localRelay(t: TestContext, reply: (url: string) => Event[] | "closed" | "silent") {
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    t.after(async () => {
        for (const socket of server.clients) socket.terminate();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    await once(server, "listening");
    const address = server.address();
    assert(address && typeof address !== "string");
    const url = `ws://127.0.0.1:${address.port}/`;
    const requested: unknown[][] = [];
    const disconnected = once(server, "connection").then(([socket]) => once(socket, "close"));
    server.on("connection", (socket) => {
        socket.on("message", (data) => {
            const request = JSON.parse(data.toString());
            if (request[0] !== "REQ") return;
            requested.push(request.slice(2));
            const id = request[1];
            const response = reply(url);
            if (response === "silent") return;
            if (response === "closed") {
                socket.send(JSON.stringify(["CLOSED", id, "relay unavailable"]));
                return;
            }
            for (const entry of response) socket.send(JSON.stringify(["EVENT", id, entry]));
            socket.send(JSON.stringify(["EOSE", id]));
        });
    });
    return { url, requested, disconnected };
}

const discoverFrom = (url: string) =>
    discover({
        registries: [],
        now: NOW,
        cardTransports: [nostrCardTransport({ relays: [url] })],
    });

test("the default Nostr reader verifies relay events, scopes the quote and closes its socket", {
    timeout: 5_000,
}, async (t) => {
    const relay = await localRelay(t, (url) => {
        const valid = cardEvent(url, NOW - 4);
        const newer = cardEvent(url, NOW, 1);
        const forged = { ...newer, sig: "0".repeat(128) };
        return [
            valid,
            forged,
            event(newer.content, NOW, "signet"),
            event(newer.content, NOW, "bitcoin", 1),
        ];
    });
    const result = await discoverFrom(relay.url);
    assert.deepEqual(relay.requested, [
        [
            {
                kinds: [SOLVER_CARD_KIND],
                "#d": ["bitcoin"],
                since: NOW - MAX_CARD_AGE_SECONDS,
                limit: 256,
            },
        ],
    ]);
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(
        result.markets.map((market) => ({
            solver: market.solver,
            fee: market.fee_bps,
            relays: market.transports?.nostr.relays,
            source: market.source,
            expiresAt: market.expiresAt,
        })),
        [
            {
                solver: "signed-solver",
                fee: 12,
                relays: [relay.url],
                source: `nostr:${SOLVER.pk}`,
                expiresAt: NOW - 4 + MAX_CARD_AGE_SECONDS,
            },
        ],
    );
    await relay.disconnected;
});

test("the Node WebSocket fallback treats an empty EOSE as success despite another relay closing", {
    timeout: 5_000,
}, async (t) => {
    const nativeWebSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
    assert(Reflect.deleteProperty(globalThis, "WebSocket"));
    if (nativeWebSocket)
        t.after(() => {
            Object.defineProperty(globalThis, "WebSocket", nativeWebSocket);
        });
    const relay = await localRelay(t, () => []);
    const unavailable = await localRelay(t, () => "closed");
    const result = await discover({
        registries: [],
        now: NOW,
        cardTransports: [
            nostrCardTransport({ relays: [unavailable.url, relay.url], timeoutMs: 1_000 }),
        ],
    });
    assert.equal(result.sources[0].ok, true);
    assert.deepEqual(result.markets, []);
    assert.deepEqual(result.warnings, []);
    await Promise.all([relay.disconnected, unavailable.disconnected]);
});

test("the default Nostr reader reports a closed subscription as a failed relay", {
    timeout: 5_000,
}, async (t) => {
    const relay = await localRelay(t, () => "closed");
    const result = await discover({
        registries: [],
        now: NOW,
        cardTransports: [nostrCardTransport({ relays: [relay.url], timeoutMs: 1_000 })],
    });
    assert.equal(result.sources[0].ok, false);
    assert.deepEqual(result.markets, []);
    assert.match(result.warnings[0], /no Nostr discovery relay answered/);
    await relay.disconnected;
});

test("aborting discovery keeps the caller's abort handler and closes the socket", {
    timeout: 5_000,
}, async (t) => {
    const controller = new AbortController();
    let observedAbort = false;
    controller.signal.onabort = () => {
        observedAbort = true;
    };
    const relay = await localRelay(t, () => {
        controller.abort(new Error("card discovery cancelled"));
        return "silent";
    });
    const result = await discover({
        registries: [],
        now: NOW,
        signal: controller.signal,
        cardTransports: [nostrCardTransport({ relays: [relay.url], timeoutMs: 1_000 })],
    });
    assert.equal(observedAbort, true);
    assert.equal(result.sources[0].ok, false);
    assert.match(result.warnings[0], /card discovery cancelled/);
    await relay.disconnected;
});

test("a verified malformed replacement holds out an older valid card", {
    timeout: 5_000,
}, async (t) => {
    const relay = await localRelay(t, (url) => [cardEvent(url, NOW - 4), event("{", NOW)]);
    const result = await discoverFrom(relay.url);
    assert.equal(result.sources[0].ok, true);
    assert.deepEqual(result.markets, []);
    assert.match(result.warnings[0], /does not match the event author/);
    await relay.disconnected;
});
