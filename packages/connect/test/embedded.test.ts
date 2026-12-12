import { afterEach, expect, it, vi } from "vitest";
import { embeddedTransport, serveEmbedded } from "../src/embedded.js";

const wallet = "https://wallet.example";
const app = "https://app.example";
const request = { method: "get_info", params: {} };
const result = { result_type: request.method, result: { alias: "Wallet" }, error: null };

function frame() {
    const sent: { data: { id: string | number; payload: unknown }; target: string }[] = [];
    const peer = {
        postMessage(data, target) {
            if (typeof target !== "string") throw new Error("Missing target origin");
            sent.push({ data, target });
        },
    } as Window;
    const page = Object.assign(new EventTarget(), { parent: peer });
    vi.stubGlobal("window", page);
    function receive(origin: string, data: unknown, source = peer) {
        page.dispatchEvent(Object.assign(new Event("message"), { origin, source, data }));
    }
    return { peer, sent, receive, iframe: { contentWindow: peer } as HTMLIFrameElement };
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

it("correlates concurrent requests with the chosen parent, method and origin", async () => {
    const { sent, receive } = frame();
    expect(() => embeddedTransport("*")).toThrow();
    const transport = embeddedTransport(wallet);
    const first = transport.request(request);
    const second = transport.request(request);
    const [{ data: a }, { data: b }] = sent;
    expect(sent[0]).toEqual({
        data: { arkadeConnect: 1, id: a.id, payload: request },
        target: wallet,
    });
    expect(a.id).not.toBe(b.id);
    const invalid = { ...a, payload: { ...result, result: { alias: "Unknown" } } };
    receive(app, invalid);
    receive(wallet, invalid, {} as Window);
    receive(wallet, { ...invalid, arkadeConnect: 2 });
    receive(wallet, { ...invalid, payload: { ...result, result_type: "get_balance" } });
    receive(wallet, { ...b, payload: result });
    await expect(second).resolves.toEqual(result);
    const actual = { ...result, result: { alias: "First" } };
    receive(wallet, { ...a, payload: actual });
    await expect(first).resolves.toEqual(actual);
    transport.close();
});

it("accepts omitted inactive reply fields but ignores conflicting replies", async () => {
    const { sent, receive } = frame();
    const transport = embeddedTransport(wallet);
    const error = { code: "RESTRICTED", message: "Denied" };
    for (const payload of [
        { result_type: request.method, error },
        { result_type: request.method, result: { alias: "Home" } },
    ]) {
        const reply = transport.request(request);
        const { data } = sent.at(-1)!;
        receive(wallet, { ...data, payload: { ...result, error } });
        receive(wallet, { ...data, payload });
        await expect(reply).resolves.toEqual(payload);
    }
    transport.close();
});

it("times out without a retry and clears pending work on close", async () => {
    vi.useFakeTimers();
    const { sent } = frame();
    const transport = embeddedTransport(wallet);
    const expired = expect(transport.request(request)).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(60_000);
    await expired;
    expect(sent).toHaveLength(1);
    const pending = transport.request(request);
    transport.close();
    await expect(pending).rejects.toThrow("closed");
    await expect(transport.request(request)).rejects.toThrow("closed");
    expect(vi.getTimerCount()).toBe(0);
});

it("serves only the selected app frame and suppresses duplicate in-flight requests", async () => {
    const { sent, receive, iframe } = frame();
    let calls = 0;
    const stop = serveEmbedded(iframe, app, async () => {
        calls++;
        return result;
    });
    const packet = { arkadeConnect: 1, id: 0, payload: request };
    receive(app, packet, {} as Window);
    receive(wallet, packet);
    receive(app, { ...packet, payload: result });
    receive(app, { ...packet, id: null });
    expect(calls).toBe(0);
    receive(app, packet);
    receive(app, packet);
    await Promise.resolve();
    expect(calls).toBe(1);
    expect(sent).toEqual([{ data: { ...packet, payload: result }, target: app }]);
    receive(app, { ...packet, id: "in-flight" });
    stop();
    receive(app, { ...packet, id: "closed" });
    await Promise.resolve();
    expect(calls).toBe(2);
    expect(sent).toHaveLength(1);
});
