import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { finalizeEvent, generateSecretKey } from "nostr-tools/pure";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { WebSocketServer } from "ws";
import { relayBus } from "../src/bus.js";

const template = { kind: 23194, created_at: 1, tags: [], content: "" };
// A copy, because nostr-tools marks the object that it signs.
const signed = () => JSON.parse(JSON.stringify(finalizeEvent(template, generateSecretKey())));
const failure = { name: "NetworkError" };
const soon = (check: () => void) => vi.waitFor(check, 4_000);
const fakeClock = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
const hangUp = ({ clients }: WebSocketServer) => clients.forEach((peer) => peer.terminate());

async function relay(answer: (message: any[], send: (reply: unknown) => void) => void = () => {}) {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    onTestFinished(() => {
        hangUp(server);
        server.close();
    });
    await once(server, "listening");
    const received: any[][] = [];
    server.on("connection", (peer) =>
        peer.on("message", (data) => {
            const message = JSON.parse(String(data));
            received.push(message);
            answer(message, (reply) =>
                peer.send(typeof reply === "string" ? reply : JSON.stringify(reply)),
            );
        }),
    );
    return { server, received, url: "ws://127.0.0.1:" + (server.address() as AddressInfo).port };
}

function open(relays: { url: string }[], onState?: (online: boolean) => void) {
    const bus = relayBus(
        relays.map(({ url }) => url),
        { onState },
    );
    onTestFinished(bus.close);
    return bus;
}

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

test("subscribes before it publishes, and waits for a relay that accepts", async () => {
    const event = signed();
    const refusing = await relay(([type], send) => {
        if (type === "EVENT") send(["OK", event.id, false, "blocked"]);
    });
    const noise = ["{", [], ["OK", event.id, "true"], ["OK", "00", true], ["EVENT", "9", {}]];
    let accept!: () => void;
    const slow = await relay(([type], send) => {
        if (type !== "EVENT") return;
        for (const reply of [...noise, ["CLOSED", "9"], ["EVENT", "1", event]]) send(reply);
        accept = () => send(["OK", event.id, true, ""]);
    });
    const bus = open([refusing, slow]);
    const receive = vi.fn();
    const release = bus.subscribe({ kinds: [23195] }, receive);
    const accepted = vi.fn();
    const published = bus.publish(event).then(accepted);
    await soon(() => expect(receive).toHaveBeenCalledExactlyOnceWith(event));
    expect(accepted).not.toHaveBeenCalled();
    accept();
    await published;
    release();
    for (const { received } of [refusing, slow])
        await soon(() =>
            expect(received).toEqual([
                ["REQ", "1", { kinds: [23195] }],
                ["EVENT", event],
                ["CLOSE", "1"],
            ]),
        );
});

test("rejects once every relay has refused, and says why", async () => {
    const refuse = (...reason: unknown[]) =>
        relay(([, { id }], send) => send(["OK", id, false, ...reason]));
    const reason = "invalid: ephemeral event expired".padEnd(500, "!");
    const bus = open([await refuse(), await refuse(reason)]);
    await expect(bus.publish(signed())).rejects.toMatchObject({
        ...failure,
        message: "No relay accepted the event: " + reason.slice(0, 200),
    });
});

test("is online while one relay is connected", async () => {
    const relays = [await relay(), await relay()];
    const onState = vi.fn();
    open(relays, onState).subscribe({ kinds: [13194] }, () => {});
    await soon(() => relays.forEach(({ received }) => expect(received).toHaveLength(1)));
    hangUp(relays[0].server);
    await soon(() => expect(relays[0].received).toHaveLength(2));
    expect(onState).toHaveBeenCalledExactlyOnceWith(true);
    relays.forEach(({ server }) => hangUp(server));
    await soon(() => expect(onState).toHaveBeenLastCalledWith(false));
    expect(onState).toHaveBeenCalledTimes(2);
});

test("gives up on a silent relay after five seconds and dials it again", async () => {
    fakeClock();
    const silent = await relay();
    const onState = vi.fn();
    const bus = open([silent], onState);
    const unanswered = () => expect(bus.publish(signed())).rejects.toMatchObject(failure);
    const early = unanswered();
    await soon(() => expect(onState).toHaveBeenCalledExactlyOnceWith(true));
    const late = unanswered();
    await vi.advanceTimersByTimeAsync(4_999);
    await early;
    // This one says nothing about a connection that opened in the meantime.
    expect(onState).toHaveBeenCalledOnce();
    const again = once(silent.server, "connection");
    await vi.advanceTimersByTimeAsync(1);
    await late;
    expect(onState).toHaveBeenLastCalledWith(false);
    await vi.advanceTimersByTimeAsync(1_000);
    await again;
});

test("subscribes again when a relay drops the socket or a subscription", async () => {
    const { server, received, url } = await relay(([type, event], send) => {
        if (type === "EVENT") send(["OK", event.id, true]);
    });
    const onState = vi.fn();
    const bus = open([{ url }], onState);
    const replies = { kinds: [23195] };
    const announcements = { kinds: [13194] };
    for (const filter of [replies, announcements]) bus.subscribe(filter, () => {});
    await soon(() =>
        expect(received).toEqual([
            ["REQ", "1", replies],
            ["REQ", "2", announcements],
        ]),
    );
    for (const fail of [
        () => hangUp(server),
        () => server.clients.forEach((peer) => peer.send('["CLOSED","1","error"]')),
    ]) {
        received.length = 0;
        onState.mockClear();
        fail();
        await soon(() => expect(onState).toHaveBeenCalledExactlyOnceWith(false));
        const event = signed();
        await bus.publish(event);
        const since = expect.closeTo(Date.now() / 1000 - 300, -2);
        expect(received).toEqual([
            ["REQ", "1", { ...replies, since }],
            // Stored, so it can be older.
            ["REQ", "2", announcements],
            ["EVENT", event],
        ]);
        expect(onState).toHaveBeenLastCalledWith(true);
    }
});

test("waits longer after each short connection, unless it has something to publish", async () => {
    fakeClock();
    vi.spyOn(Math, "random").mockReturnValue(1);
    const { WebSocket } = globalThis;
    const dial = vi.fn(function (url: string) {
        return new WebSocket(url);
    });
    vi.stubGlobal("WebSocket", dial);
    const { server, url } = await relay();
    const onState = vi.fn();
    const bus = open([{ url }], onState);
    async function outage(connectedFor = 0) {
        await soon(() => expect(onState).toHaveBeenLastCalledWith(true));
        await vi.advanceTimersByTimeAsync(connectedFor);
        hangUp(server);
        await soon(() => expect(onState).toHaveBeenLastCalledWith(false));
        dial.mockClear();
    }
    const waits = [1, 2, 4, 8, 16, 30, 30].map((seconds) => [0, seconds * 1000]);
    for (const [connectedFor, wait] of [...waits, [31_000, 1000]]) {
        await outage(connectedFor);
        await vi.advanceTimersByTimeAsync(wait - 100);
        expect(dial).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(100);
        expect(dial).toHaveBeenCalledOnce();
    }
    await outage();
    bus.publish(signed()).catch(() => {});
    expect(dial).toHaveBeenCalledOnce();
    await outage();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(dial).toHaveBeenCalledOnce();
});

test("ends an attempt that hangs, and stops for good on close", async () => {
    fakeClock();
    const attempts: Promise<unknown>[] = [];
    const server = createServer()
        .on("upgrade", (_, socket) =>
            attempts.push(new Promise((end) => socket.on("end", end).on("error", end).resume())),
        )
        .listen(0, "127.0.0.1");
    onTestFinished(() => void server.close());
    await once(server, "listening");
    const onState = vi.fn();
    const bus = open(
        [{ url: "ws://127.0.0.1:" + (server.address() as AddressInfo).port }],
        onState,
    );
    await once(server, "upgrade");
    const second = once(server, "upgrade");
    await vi.advanceTimersByTimeAsync(10_000);
    await attempts[0];
    await vi.advanceTimersByTimeAsync(1_000);
    await second;
    const rejected = expect(bus.publish(signed())).rejects.toMatchObject(failure);
    bus.close();
    await rejected;
    await attempts[1];
    await vi.advanceTimersByTimeAsync(60_000);
    expect(attempts).toHaveLength(2);
    expect(onState).not.toHaveBeenCalled();
    await expect(bus.publish(signed())).rejects.toThrow("closed");
    expect(() => bus.subscribe({}, () => {})).toThrow("closed");
});
