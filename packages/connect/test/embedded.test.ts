import { ArkAddress, networks, SingleKey } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import { afterEach, expect, it, vi } from "vitest";
import { connectEmbedded, hostEmbedded } from "../src/client.js";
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
    vi.useFakeTimers();
    const { sent, receive } = frame();
    expect(() => embeddedTransport("*")).toThrow();
    const transport = embeddedTransport(wallet);
    const first = transport.request(request);
    const second = transport.request(request);
    const [{ data: a }, { data: b }] = sent;
    expect(sent[0]).toEqual({
        data: { arkadeConnect: 1, id: a.id, payload: request, expiresAtMs: Date.now() + 60_000 },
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
    const packet = { arkadeConnect: 1, id: 0, payload: request, expiresAtMs: Date.now() + 60_000 };
    receive(app, packet, {} as Window);
    receive(wallet, packet);
    receive(app, { ...packet, payload: result });
    receive(app, { ...packet, id: null });
    expect(calls).toBe(0);
    receive(app, packet);
    receive(app, packet);
    await Promise.resolve();
    expect(calls).toBe(1);
    expect(sent).toEqual([{ data: { arkadeConnect: 1, id: 0, payload: result }, target: app }]);
    receive(app, { ...packet, id: "in-flight" });
    stop();
    receive(app, { ...packet, id: "closed" });
    await Promise.resolve();
    expect(calls).toBe(2);
    expect(sent).toHaveLength(1);
});

it("drops missing, malformed or expired deadlines before dispatch and bounds future ones", () => {
    vi.useFakeTimers();
    const { receive, iframe } = frame();
    const handle = vi.fn(async () => result);
    const stop = serveEmbedded(iframe, app, handle);
    const now = Date.now();
    const packet = { arkadeConnect: 1, id: "request", payload: request };
    receive(app, packet);
    for (const expiresAtMs of [
        null,
        0,
        now,
        now - 1,
        now + 0.5,
        String(now + 1),
        2 ** 53,
        Infinity,
    ]) {
        receive(app, { ...packet, expiresAtMs });
    }
    expect(handle).not.toHaveBeenCalled();
    receive(app, { ...packet, expiresAtMs: now + 301_000 });
    expect(handle).toHaveBeenCalledExactlyOnceWith(request, now + 300_000);
    stop();
});

it("cancels a late payment prompt before the app's original timeout", async () => {
    vi.useFakeTimers();
    const { sent, receive, iframe } = frame();
    const signer = SingleKey.fromHex("01".repeat(32));
    const operator = await SingleKey.fromHex("02".repeat(32)).xOnlyPublicKey();
    const meta = { network: "regtest", operatorPubkey: hex.encode(operator) };
    const address = new ArkAddress(
        operator,
        await signer.xOnlyPublicKey(),
        networks.regtest.hrp,
    ).encode();
    const pay = vi.fn(async () => "ab".repeat(32));
    let approval: AbortSignal | undefined;
    const host = hostEmbedded(iframe, app, {
        ...meta,
        alias: "Home",
        signer,
        payoutAddress: address,
        prefixes: new Map(),
        pay,
        async approve({ method }, signal) {
            if (method === "connect") return true;
            approval = signal;
            return new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 6_000));
        },
    });
    const connecting = connectEmbedded(wallet, {
        name: "Heroes",
        request_methods: ["get_info", "ark_pay"],
        metadata: { arkade: meta },
    });
    receive(app, sent[0].data);
    await vi.advanceTimersByTimeAsync(0);
    receive(wallet, sent[1].data);
    const client = await connecting;
    const payment = { id: "07".repeat(16), address, amount: 330 };
    const outcome = expect(client.pay(payment)).rejects.toMatchObject({ code: "EXPIRED" });
    await vi.advanceTimersByTimeAsync(290_000);
    receive(app, sent[2].data);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(approval?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(approval?.aborted).toBe(true);
    receive(wallet, sent[3].data);
    await outcome;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pay).not.toHaveBeenCalled();
    client.close();
    host.close();
});
