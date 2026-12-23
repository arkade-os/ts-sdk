import { v2 as nip44 } from "nostr-tools/nip44";
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from "nostr-tools/pure";
import { afterEach, expect, test, vi } from "vitest";
import type { Handler } from "../src/protocol.js";
import { type EventBus, type RelayHooks, relayTransport, serveRelay } from "../src/relay.js";

const request = { method: "get_info", params: {} };

function setup(handler?: Handler, hooks?: RelayHooks) {
    const app = generateSecretKey();
    const wallet = generateSecretKey();
    const listeners = new Set<(event: Event) => void>();
    const sent: Event[] = [];
    const bus: EventBus = {
        async publish(event) {
            sent.push(event);
        },
        subscribe(_filter, receive) {
            listeners.add(receive);
            return () => listeners.delete(receive);
        },
    };
    const calls: unknown[] = [];
    const close = serveRelay(
        bus,
        wallet,
        getPublicKey(app),
        handler ??
            (async ({ method, params }) => {
                calls.push(params);
                return { result_type: method, result: params, error: null };
            }),
        hooks,
    );
    const client = relayTransport(bus, app, getPublicKey(wallet));
    function deliver(event: Event) {
        for (const listener of listeners) listener(event);
    }
    return { client, bus, sent, deliver, calls, app, wallet, listeners, close };
}

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

test("reassembles encrypted UTF-8 parts in either direction and replies to part zero once", async () => {
    const { client, sent, deliver, calls, app, wallet, close } = setup();
    const start = JSON.stringify({ ...request, params: { label: "!" } }).indexOf("!");
    const params = { label: "x".repeat(40_000 - start) + "\uFEFF" + "🙂".repeat(10_001) };
    const result = client.request({ ...request, params });
    await vi.waitFor(() => expect(sent).toHaveLength(3));
    const key = nip44.utils.getConversationKey(app, getPublicKey(wallet));
    for (const [i, event] of sent.entries()) {
        expect(event.tags).toContainEqual(["chunk", String(i), "3"]);
        expect(event.tags).toContainEqual(["encryption", "nip44_v2"]);
        expect(Buffer.byteLength(nip44.decrypt(event.content, key))).toBeLessThanOrEqual(40_000);
        // The default event limit of strfry.
        expect(JSON.stringify(event).length).toBeLessThanOrEqual(65_536);
    }
    for (const index of [1, 2, 2, 0, 1, 2, 0]) deliver(sent[index]);
    expect(calls).toEqual([params]);
    await vi.waitFor(() => expect(sent).toHaveLength(6));
    for (const response of sent.slice(3).reverse()) {
        expect(response.tags).toContainEqual(["e", sent[0].id]);
        deliver(response);
    }
    await expect(result).resolves.toEqual({
        result_type: request.method,
        result: params,
        error: null,
    });
    client.close();
    close();
});

test("accepts parts of up to 60,000 bytes", () => {
    const { client, app, wallet, calls, deliver, close } = setup();
    const peer = getPublicKey(wallet);
    const key = nip44.utils.getConversationKey(app, peer);
    for (const size of [60_001, 60_000]) {
        const event = {
            kind: 23194,
            created_at: Math.floor(Date.now() / 1000),
            tags: [
                ["p", peer],
                ["encryption", "nip44_v2"],
            ],
            content: nip44.encrypt(JSON.stringify(request).padEnd(size), key),
        };
        deliver(finalizeEvent(event, app));
        expect(calls).toHaveLength(size > 60_000 ? 0 : 1);
    }
    client.close();
    close();
});

test.each([
    ["get_balance", 60],
    ["ark_pay", 300],
])("waits for %s for %i seconds, but a relay can deliver it for 300", async (method, seconds) => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    const handle = vi.fn<Handler>(async () => ({ result_type: method, result: {} }));
    const { client, sent, deliver, close } = setup(handle);
    const now = Date.now();
    const result = client.request({ method, params: {} });
    const timeout = expect(result).rejects.toMatchObject({ name: "TimeoutError" });
    expect(sent[0].tags).toContainEqual(["expiration", String(now / 1000 + 300)]);
    deliver(sent[0]);
    expect(handle).toHaveBeenCalledExactlyOnceWith(expect.anything(), now + seconds * 1000);
    await vi.advanceTimersByTimeAsync(seconds * 1000 - 1);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await timeout;
    client.close();
    close();
});

test("accepts a request from a clock that is up to two minutes ahead", async () => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    const handle = vi.fn<Handler>(async () => ({ result_type: "ark_pay", result: {} }));
    const onDrop = vi.fn();
    const { client, sent, deliver, close } = setup(handle, { onDrop });
    const closed = expect(client.request({ method: "ark_pay", params: {} })).rejects.toThrow();
    const now = Date.now();
    vi.setSystemTime(now - 121_000);
    deliver(sent[0]);
    expect(handle).not.toHaveBeenCalled();
    expect(onDrop).toHaveBeenCalledExactlyOnceWith("clock");
    vi.setSystemTime(now - 120_000);
    deliver(sent[0]);
    expect(handle).toHaveBeenCalledExactlyOnceWith(expect.anything(), now + 180_000);
    client.close();
    close();
    await closed;
});

test("reports a request that came too late, but not one that a relay repeats", async () => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    const onDrop = vi.fn();
    const { client, sent, deliver, calls, close } = setup(undefined, { onDrop });
    const pending = Promise.allSettled([client.request(request), client.request(request)]);
    deliver(sent[0]);
    expect(calls).toHaveLength(1);
    vi.setSystemTime(Date.now() + 300_000);
    for (const event of [sent[0], sent[1], sent[1]]) deliver(event);
    expect(onDrop).toHaveBeenCalledExactlyOnceWith("expired");
    expect(calls).toHaveLength(1);
    client.close();
    close();
    await pending;
});

test("keeps the deadline of a request that comes in parts", async () => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    const handle = vi.fn<Handler>(async () => ({ result_type: "ark_sign_tx", result: {} }));
    const { client, sent, deliver, close } = setup(handle);
    const params = { tx: "x".repeat(60_000) };
    const pending = client.request({ method: "ark_sign_tx", params });
    const closed = expect(pending).rejects.toThrow("closed");
    await vi.advanceTimersByTimeAsync(0);
    deliver(sent[0]);
    await vi.advanceTimersByTimeAsync(150_000);
    deliver(sent[1]);
    expect(handle).toHaveBeenCalledExactlyOnceWith(expect.anything(), Date.now() + 150_000);
    client.close();
    close();
    await closed;
});

test("ignores an invalid signature, duplicate recipients, expired requests and other peers", async () => {
    const { client, sent, deliver, calls, app, close } = setup();
    const result = client.request(request);
    const event = sent[0];
    deliver({ ...event, sig: "00".repeat(64) });
    deliver(finalizeEvent({ ...event, tags: [...event.tags, ["p", getPublicKey(app)]] }, app));
    deliver(
        finalizeEvent(
            {
                ...event,
                tags: event.tags.map((t) => (t[0] === "expiration" ? ["expiration", "1"] : t)),
            },
            app,
        ),
    );
    deliver(finalizeEvent({ ...event }, generateSecretKey()));
    expect(calls).toHaveLength(0);
    deliver(event);
    deliver(event);
    expect(calls).toHaveLength(1);
    client.close();
    await expect(result).rejects.toThrow("closed");
    close();
});

test("matches concurrent responses by request ID and result type, even with missing relay filters", async () => {
    const { client, sent, deliver, app, wallet, close } = setup();
    const one = client.request(request);
    const two = client.request({ method: "get_balance", params: { balance: 123 } });
    deliver(sent[0]);
    deliver(sent[1]);
    await vi.waitFor(() => expect(sent).toHaveLength(4));
    const replay = (target: string) =>
        finalizeEvent(
            {
                ...sent[2],
                tags: sent[2].tags.map((t) => (t[0] === "e" ? ["e", target] : t)),
            },
            wallet,
        );
    deliver(replay(sent[1].id));
    deliver(replay(getPublicKey(app)));
    deliver(sent[3]);
    deliver(sent[2]);
    await expect(two).resolves.toMatchObject({ result: { balance: 123 } });
    await expect(one).resolves.toMatchObject({ result: {} });
    client.close();
    close();
});

test("drops partial messages, limits size and cleans up pending requests on close", async () => {
    vi.useFakeTimers();
    const { client, sent, deliver, calls, close, listeners } = setup();
    await expect(
        client.request({ ...request, params: { value: "x".repeat(960_000) } }),
    ).rejects.toThrow("too large");
    const abandoned = client.request({ ...request, params: { value: "x".repeat(60_000) } });
    deliver(sent[0]);
    const timeout = expect(abandoned).rejects.toMatchObject({
        name: "TimeoutError",
        message: "Wallet request timed out",
    });
    await vi.advanceTimersByTimeAsync(300_000);
    await timeout;
    expect(vi.getTimerCount()).toBe(0);
    deliver(sent[1]);
    expect(calls).toHaveLength(0);
    const pending = client.request(request);
    client.close();
    close();
    await expect(pending).rejects.toThrow("closed");
    await expect(client.request(request)).rejects.toThrow("closed");
    expect(listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
});

test("keeps internal handler errors in the wallet and surfaces relay failures without retry", async () => {
    const { client, sent, deliver, close, bus } = setup(async () => {
        throw new Error("wallet-only details");
    });
    const result = client.request(request);
    deliver(sent[0]);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    deliver(sent[1]);
    await expect(result).resolves.toEqual({
        result_type: request.method,
        result: null,
        error: { code: "INTERNAL", message: "Wallet request failed" },
    });
    const publish = vi.spyOn(bus, "publish").mockRejectedValue(new Error("Relay offline"));
    await expect(client.request(request)).rejects.toThrow("Relay offline");
    expect(publish).toHaveBeenCalledTimes(1);
    client.close();
    close();
});

test("sends an answer again until a relay takes it or the request ends", async () => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    const handle = vi.fn<Handler>(async () => ({ result_type: "ark_pay", result: {} }));
    const hooks = { onAnswer: vi.fn(), onDrop: vi.fn() };
    const { client, sent, deliver, close, bus } = setup(handle, hooks);
    const payment = { method: "ark_pay", params: {} };
    const paid = client.request(payment);
    const offline = vi.spyOn(bus, "publish").mockRejectedValue(new Error("Relay offline"));
    deliver(sent[0]);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(hooks.onAnswer).not.toHaveBeenCalled();
    offline.mockRestore();
    await vi.advanceTimersByTimeAsync(5_000);
    // A strfry relay would refuse a reply that was signed a minute ago.
    expect(sent[1].created_at).toBeGreaterThan(sent[0].created_at + 85);
    expect(hooks.onAnswer).toHaveBeenCalledExactlyOnceWith(sent[0].id, 1_800_000_300_000);
    deliver(sent[1]);
    await expect(paid).resolves.toMatchObject({ result: {} });

    const lost = expect(client.request(payment)).rejects.toMatchObject({ name: "TimeoutError" });
    vi.spyOn(bus, "publish").mockRejectedValue(new Error("Relay offline"));
    deliver(sent[2]);
    await vi.advanceTimersByTimeAsync(305_000);
    await lost;
    expect(hooks.onDrop).toHaveBeenCalledExactlyOnceWith("relay");
    expect(hooks.onAnswer).toHaveBeenCalledOnce();
    expect(handle).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    client.close();
    close();
});

test("answers with an error if the result is too large for a relay", async () => {
    const { client, sent, deliver, close } = setup(async ({ method }) => ({
        result_type: method,
        result: { value: "x".repeat(960_000) },
    }));
    const result = client.request(request);
    deliver(sent[0]);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    deliver(sent[1]);
    await expect(result).resolves.toMatchObject({ error: { code: "INTERNAL" } });
    client.close();
    close();
});

test("releases incomplete chunks at the earliest signed expiry even when timers are delayed", () => {
    vi.useFakeTimers();
    const { app, wallet, calls, deliver, close, client } = setup();
    const peer = getPublicKey(wallet);
    const key = nip44.utils.getConversationKey(app, peer);
    const start = Math.floor(Date.now() / 1000);
    function part(id: number, index: number, ttl: number) {
        deliver(
            finalizeEvent(
                {
                    kind: 23194,
                    created_at: start,
                    tags: [
                        ["p", peer],
                        ["encryption", "nip44_v2"],
                        ["c", id.toString(16).padStart(32, "0")],
                        ["chunk", String(index), "3"],
                        ["expiration", String(start + ttl)],
                    ],
                    content: nip44.encrypt(
                        ['{"method":', '"get_info",', '"params":{}}'][index],
                        key,
                    ),
                },
                app,
            ),
        );
    }
    part(0, 0, 60);
    part(0, 1, 1);
    vi.advanceTimersByTime(1000);
    expect(vi.getTimerCount()).toBe(0);
    for (let i = 1; i <= 8; i++) part(i, 0, 2);
    vi.setSystemTime(Date.now() + 1000);
    for (let i = 0; i < 3; i++) part(9, i, 60);
    expect(calls).toEqual([{}]);
    close();
    client.close();
    expect(vi.getTimerCount()).toBe(0);
});
