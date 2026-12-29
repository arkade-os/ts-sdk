import { expect, it, vi } from "vitest";
import {
    ElectrumOnchainProvider,
    ESPLORA_URL,
    EsploraProvider,
    OnchainWallet,
    READ_TIMEOUT_MS,
    SingleKey,
} from "../src";
import { defaultOnchainProvider } from "../src/providers/electrum";

const opened = vi.hoisted(() => [] as string[]);
const closed = vi.hoisted(() => [] as string[]);
const scriptEvents = vi.hoisted(() => [] as string[]);
const heldUnsubscribe = vi.hoisted(() => ({ send: () => {} }));
const sent = vi.hoisted(() => [] as string[]);
const connect = vi.hoisted(() => ({ signet: () => {} }));

vi.mock("ws-electrumx-client", () => ({
    ElectrumWS: class {
        constructor(private readonly url: string) {
            opened.push(url);
        }
        on(event: string, callback: () => void) {
            if (event !== "connected") return;
            if (this.url === "wss://electrum.signet.arkade.sh") connect.signet = callback;
            else queueMicrotask(callback);
        }
        async close() {
            closed.push(this.url);
            return true;
        }
        async request(method: string) {
            sent.push(method);
            if (method === "blockchain.estimatefee") return 0.0001;
            if (method === "blockchain.scripthash.get_history") return [];
            throw new Error(`unexpected request ${method}`);
        }
        async subscribe() {
            scriptEvents.push("subscribe");
        }
        unsubscribe() {
            return new Promise<void>((resolve) => {
                heldUnsubscribe.send = () => {
                    scriptEvents.push("unsubscribe");
                    resolve();
                };
            });
        }
    },
}));

it("shares one Electrum connection per network, opened on its first request", async () => {
    const provider = defaultOnchainProvider("mutinynet");
    expect(defaultOnchainProvider("mutinynet")).toBe(provider);
    expect(opened).toEqual([]);

    await expect(provider.getFeeRate()).resolves.toBe(10);
    await provider.getFeeRate();
    expect(opened).toEqual(["wss://electrum.mutinynet.arkade.sh"]);
});

it("keeps the shared connection open when a caller closes it", async () => {
    const provider = defaultOnchainProvider("mutinynet") as ElectrumOnchainProvider;
    await provider.getFeeRate();
    await provider.close();
    expect(closed).toEqual([]);
    await expect(defaultOnchainProvider("mutinynet").getFeeRate()).resolves.toBe(10);
});

it("rejects a read the server leaves unanswered for READ_TIMEOUT_MS", async () => {
    vi.useFakeTimers();
    try {
        const before = [...sent];
        const read = defaultOnchainProvider("signet").getFeeRate();
        const outcome = expect(read).rejects.toMatchObject({
            message:
                "Electrum wss://electrum.signet.arkade.sh did not answer blockchain.estimatefee within 30s",
        });
        await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS);
        await outcome;
        // given up on, so a late connection does not send it
        connect.signet();
        await vi.advanceTimersByTimeAsync(0);
        expect(sent).toEqual(before);
    } finally {
        vi.useRealTimers();
    }
});

it("re-subscribes a newer watch only after the socket answers the older watch's unsubscribe", async () => {
    vi.useFakeTimers();
    try {
        const provider = defaultOnchainProvider("mutinynet");
        const address = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
        const stopOlder = await provider.watchAddresses([address], () => {});
        stopOlder();
        await provider.watchAddresses([address], () => {});
        await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS);
        heldUnsubscribe.send();
        await vi.advanceTimersByTimeAsync(0);
        expect(scriptEvents).toEqual(["subscribe", "subscribe", "unsubscribe", "subscribe"]);
    } finally {
        vi.useRealTimers();
    }
});

it("throws for a network with no default Electrum URL", () => {
    expect(() => defaultOnchainProvider("testnet4" as never)).toThrow(
        "No default onchain provider for network 'testnet4': pass one explicitly",
    );
});

it("reads Esplora on testnet, whose Electrum entry never answers", () => {
    const provider = defaultOnchainProvider("testnet");
    expect(defaultOnchainProvider("testnet")).toBe(provider);
    expect(provider).toBeInstanceOf(EsploraProvider);
    expect(provider).toMatchObject({ baseUrl: ESPLORA_URL.testnet });
});

it("is what OnchainWallet.create reads through without a provider", async () => {
    const wallet = await OnchainWallet.create(SingleKey.fromRandomBytes(), "mutinynet");
    expect(wallet.provider).toBe(defaultOnchainProvider("mutinynet"));
});
