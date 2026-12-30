import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ElectrumWS } from "ws-electrumx-client";
import { WebSocketServer } from "ws";
import { networks } from "../src/networks";
import { ReconnectingElectrumSocket, WsElectrumChainSource } from "../src/providers/electrum";

const HEADER = { height: 100, hex: "00".repeat(80) };
const BACKOFF_MS = 10;
const SCRIPT_METHOD = "blockchain.scripthash";

type Call = { connection: number; method: string; params: unknown[] };
type Reply = (call: Call) => unknown;

/** Answers `undefined` with silence and an `Error` with a JSON-RPC error. */
const answer: Reply = ({ method, params }) => {
    if (method === "blockchain.headers.subscribe") return HEADER;
    if (method === "blockchain.scripthash.subscribe") return `status-of-${params[0]}`;
    return "ok";
};

const teardown: (() => unknown)[] = [];

afterEach(async () => {
    for (const stop of teardown.splice(0).reverse()) await stop();
});

/** An Electrum server that can go down and come back on the same port. */
async function electrumServer(reply: Reply = answer) {
    let server: WebSocketServer | undefined;
    let port = 0;
    const calls: Call[] = [];
    const state = { connections: 0 };

    const up = async () => {
        server = new WebSocketServer({ port, host: "127.0.0.1" });
        server.on("connection", (socket) => {
            const connection = ++state.connections;
            socket.on("message", (data) => {
                const { id, method, params } = JSON.parse(data.toString());
                calls.push({ connection, method, params });
                const result = reply({ connection, method, params });
                if (result === undefined) return;
                const body =
                    result instanceof Error ? { error: result.message } : { result: result };
                socket.send(`${JSON.stringify({ jsonrpc: "2.0", id, ...body })}\n`);
            });
        });
        await once(server, "listening");
        port = (server.address() as { port: number }).port;
    };

    const down = async () => {
        const closing = server;
        server = undefined;
        if (!closing) return;
        for (const socket of closing.clients) socket.terminate();
        await new Promise<void>((resolve) => closing.close(() => resolve()));
    };

    await up();
    teardown.push(down);
    return { url: `ws://127.0.0.1:${port}`, calls, state, up, down };
}

function electrumSocket(url: string, connectTimeoutMs?: number) {
    const socket = new ReconnectingElectrumSocket(url, BACKOFF_MS, connectTimeoutMs);
    teardown.push(() => socket.close());
    return socket;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = (assertion: () => void) => vi.waitFor(assertion, { timeout: 5000, interval: 10 });
const sentOn = (calls: Call[], connection: number) =>
    calls.filter((c) => c.connection === connection).map((c) => c.method);

describe("ReconnectingElectrumSocket", () => {
    it("answers a request made before the server is up", async () => {
        const server = await electrumServer();
        await server.down();
        const socket = electrumSocket(server.url);

        const pong = socket.request("server.ping");
        await pause(50);
        await server.up();

        await expect(pong).resolves.toBe("ok");
    });

    it("reconnects after a long outage and sends each subscription once", async () => {
        const server = await electrumServer();
        const socket = electrumSocket(server.url);
        const statuses: unknown[] = [];
        const headers: unknown[] = [];
        await socket.request("server.ping");
        await socket.subscribe(SCRIPT_METHOD, (_hash, status) => statuses.push(status), "aa");
        await socket.subscribe("blockchain.headers", (header) => headers.push(header));

        await server.down();
        await pause(300);
        await server.up();

        await until(() => expect(statuses).toEqual(["status-of-aa", "status-of-aa"]));
        expect(headers).toEqual([HEADER, HEADER]);
        expect(sentOn(server.calls, 2)).toEqual([
            "blockchain.scripthash.subscribe",
            "blockchain.headers.subscribe",
        ]);
    });

    it("reconnects after another ElectrumWS in the realm is closed", async () => {
        const server = await electrumServer();
        const socket = electrumSocket(server.url);
        await socket.request("server.ping");

        await new ElectrumWS(server.url).close("unrelated");
        await server.down();
        await server.up();

        await until(() => expect(server.state.connections).toBe(2));
        await expect(socket.request("server.ping")).resolves.toBe("ok");
    });

    it("rejects a request in flight, and keeps a subscription in flight, on a drop", async () => {
        const server = await electrumServer((call) =>
            call.connection === 1 && call.method !== "server.ping" ? undefined : answer(call),
        );
        const socket = electrumSocket(server.url);
        const statuses: unknown[] = [];
        await socket.request("server.ping");

        const request = expect(socket.request("server.features")).rejects.toMatchObject({
            message: "disconnected",
        });
        const subscribed = socket.subscribe(
            SCRIPT_METHOD,
            (_hash, status) => statuses.push(status),
            "aa",
        );
        await until(() => expect(server.calls).toHaveLength(3));
        await server.down();

        // well inside the library's own 10s request timeout
        await request;
        await expect(subscribed).resolves.toBeUndefined();

        await server.up();
        await until(() => expect(statuses).toEqual(["status-of-aa"]));
    });

    it("drops an unsubscribe made during an outage and keeps a newer watch", async () => {
        const server = await electrumServer();
        const chain = new WsElectrumChainSource(electrumSocket(server.url), networks.regtest);
        const script = new Uint8Array([0x51]);
        const older = () => {};
        await chain.subscribeScriptStatus(script, older);
        await until(() => expect(server.calls).toHaveLength(1));

        await server.down();
        await pause(50);
        await chain.unsubscribeScriptStatus(script, older);
        const statuses: unknown[] = [];
        await chain.subscribeScriptStatus(script, (_hash, status) => statuses.push(status));
        await server.up();

        await until(() => expect(statuses).toHaveLength(1));
        await pause(100);
        expect(sentOn(server.calls, 2)).toEqual(["blockchain.scripthash.subscribe"]);
    });

    it("re-sends a replayed subscription the server refused, on the same socket", async () => {
        let refused = 0;
        const server = await electrumServer((call) =>
            call.connection === 2 && refused++ === 0 ? new Error("busy") : answer(call),
        );
        const socket = electrumSocket(server.url);
        const statuses: unknown[] = [];
        await socket.request("server.ping");
        await socket.subscribe(SCRIPT_METHOD, (_hash, status) => statuses.push(status), "aa");

        await server.down();
        await server.up();

        await until(() => expect(statuses).toEqual(["status-of-aa", "status-of-aa"]));
        expect(server.state.connections).toBe(2);
    });

    it("keeps the socket and its other subscriptions while one replay is refused", async () => {
        const server = await electrumServer((call) =>
            call.connection === 2 && call.params[0] === "bad" ? new Error("limit") : answer(call),
        );
        const socket = electrumSocket(server.url);
        const statuses: unknown[] = [];
        await socket.request("server.ping");
        await socket.subscribe(SCRIPT_METHOD, (_hash, status) => statuses.push(status), "aa");
        await socket.subscribe(SCRIPT_METHOD, () => {}, "bad");

        await server.down();
        await server.up();

        await until(() => expect(statuses).toEqual(["status-of-aa", "status-of-aa"]));
        await until(() =>
            expect(
                server.calls.filter((c) => c.connection === 2 && c.params[0] === "bad").length,
            ).toBeGreaterThan(2),
        );
        await expect(socket.request("server.ping")).resolves.toBe("ok");
        expect(server.state.connections).toBe(2);
    });

    it("stops re-sending a refused subscription once it is unsubscribed", async () => {
        const server = await electrumServer((call) =>
            call.method === "blockchain.scripthash.subscribe" && call.connection === 2
                ? new Error("limit")
                : answer(call),
        );
        const socket = electrumSocket(server.url);
        await socket.request("server.ping");
        await socket.subscribe(SCRIPT_METHOD, () => {}, "aa");
        await server.down();
        await server.up();
        await until(() =>
            expect(sentOn(server.calls, 2)).toContain("blockchain.scripthash.subscribe"),
        );

        await socket.unsubscribe(SCRIPT_METHOD, "aa");
        await pause(50);
        const sent = server.calls.length;
        await pause(200);

        expect(server.calls).toHaveLength(sent);
    });

    it("abandons a dial whose handshake never completes and dials again", async () => {
        let attempts = 0;
        const held: (() => void)[] = [];
        const server = new WebSocketServer({
            port: 0,
            host: "127.0.0.1",
            verifyClient: (_info, accept) =>
                ++attempts === 1 ? held.push(() => accept(false)) : accept(true),
        });
        server.on("connection", (ws) =>
            ws.on("message", (data) => {
                const { id } = JSON.parse(data.toString());
                ws.send(`${JSON.stringify({ jsonrpc: "2.0", id, result: "ok" })}\n`);
            }),
        );
        teardown.push(async () => {
            for (const release of held) release();
            for (const client of server.clients) client.terminate();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        });
        await once(server, "listening");
        const { port } = server.address() as { port: number };
        // past the library's 500ms between `open` and `connected`
        const socket = electrumSocket(`ws://127.0.0.1:${port}`, 1000);

        await expect(socket.request("server.ping")).resolves.toBe("ok");
        expect(attempts).toBe(2);
    });

    it("never dials again once closed", async () => {
        const server = await electrumServer();
        const socket = electrumSocket(server.url);
        await socket.request("server.ping");
        ElectrumWS.DEFAULT_OPTIONS.reconnect = true;

        await socket.close();
        // or a caller's own `ElectrumWS` would stop reconnecting
        expect(ElectrumWS.DEFAULT_OPTIONS.reconnect).toBe(true);
        await server.down();
        await server.up();
        await pause(100);

        expect(server.state.connections).toBe(1);
        await expect(socket.request("server.ping")).rejects.toMatchObject({
            message: `Electrum ${server.url} socket is closed`,
        });
    });

    it("close() during an outage rejects what waits and stops dialing", async () => {
        const server = await electrumServer();
        await server.down();
        const socket = electrumSocket(server.url);
        const waiting = expect(socket.request("server.ping")).rejects.toMatchObject({
            message: `Electrum ${server.url} socket is closed`,
        });
        await pause(50);

        await socket.close();
        await waiting;
        await server.up();
        await pause(500);

        expect(server.state.connections).toBe(0);
    });
});
