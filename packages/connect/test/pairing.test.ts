import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac } from "node:crypto";
import { ArkAddress, networks, SingleKey } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import { matchFilter } from "nostr-tools/filter";
import { isEphemeralKind } from "nostr-tools/kinds";
import { v2 as nip44 } from "nostr-tools/nip44";
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from "nostr-tools/pure";
import { afterEach, expect, test, vi } from "vitest";
import { pairingLink, parsePairing } from "../src/links.js";
import {
    approvePairing,
    pairWallet,
    resumeRelay,
    servePairing,
    type ServeOptions,
} from "../src/pairing.js";
import { relayTransport, type EventBus } from "../src/relay.js";
import type { WalletOptions } from "../src/wallet.js";

/** How many seconds the clock of the running side is off. */
const skew = new AsyncLocalStorage<number>();

async function setup() {
    const app = generateSecretKey();
    const events: Event[] = [];
    const listeners = new Set<(event: Event) => void>();
    const bus: EventBus = {
        async publish(event) {
            // The default time limits of a strfry relay.
            const age = skew.exit(Date.now) / 1000 - event.created_at;
            if (age < -900 || (age > 60 && isEphemeralKind(event.kind))) throw new Error("Refused");
            events.push(event);
            for (const receive of [...listeners]) receive(event);
        },
        subscribe(filter, receive) {
            const listener = AsyncLocalStorage.bind((e: Event) => {
                if (matchFilter(filter, e)) receive(e);
            });
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
    };
    const signer = SingleKey.fromRandomBytes();
    const operator = await SingleKey.fromRandomBytes().xOnlyPublicKey();
    const meta = { network: "regtest", operatorPubkey: hex.encode(operator) };
    const wallet = {
        ...meta,
        alias: "Local wallet",
        signer,
        prefixes: new Map<string, string[]>(),
        payoutAddress: new ArkAddress(
            operator,
            await signer.xOnlyPublicKey(),
            networks.regtest.hrp,
        ).encode(),
        approve: async () => true,
    };
    const link = pairingLink({
        pubkey: getPublicKey(app),
        name: "Demo",
        state: "01".repeat(16),
        relays: ["ws://127.0.0.1:4175"],
        metadata: { arkade: { ...meta, prefix: "demo" } },
        request_methods: ["get_info", "ark_sign_message"],
    });
    const requests = () => events.filter((e) => e.kind === 23194);
    const announcements = () => events.filter((e) => e.kind === 13194);
    // A strfry relay delivers the last five minutes again to a new subscription.
    const replay = () => {
        for (const event of requests()) for (const receive of listeners) receive(event);
    };
    return { app, link, bus, wallet, requests, announcements, listeners, replay };
}

async function answerPairing(
    bus: EventBus,
    secret: Uint8Array,
    link: string,
    wallet: WalletOptions,
    options?: ServeOptions,
) {
    const saved = await approvePairing(link, wallet);
    return servePairing(bus, secret, saved, wallet, { ...options, announce: true });
}

/** What a wallet remembers over a restart. */
function memory() {
    const answered = new Map<string, number>();
    const isAnswered = vi.fn(async (id: string) => answered.has(id));
    const onAnswer = (id: string, expiresAtMs: number) => void answered.set(id, expiresAtMs);
    return { answered, hooks: { isAnswered, onAnswer } };
}

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

test("ignores another state and closes discovery once the payout is confirmed", async () => {
    const { app, bus, link, wallet, requests, listeners } = await setup();
    const result = pairWallet(
        bus,
        app,
        link,
        Date.now(),
        async (info) => info.arkade.payoutAddress === wallet.payoutAddress,
    );
    const other = await answerPairing(
        bus,
        generateSecretKey(),
        link.replace("state=01", "state=02"),
        wallet,
    );
    expect(requests()).toHaveLength(0);
    other.close();
    const first = await answerPairing(bus, generateSecretKey(), link, wallet);
    const connection = await result;
    const late = await answerPairing(bus, generateSecretKey(), link, wallet);
    expect(requests()).toHaveLength(1);
    expect(listeners.size).toBe(3);
    connection.close();
    first.close();
    late.close();
    expect(listeners.size).toBe(0);
});

test("a stranger who reads from the relay can neither answer nor stop a pairing", async () => {
    const { app, bus, link, wallet, announcements, listeners } = await setup();
    const pairing = parsePairing(link);
    const { nonce, ...arkade } = pairing.metadata.arkade;
    const stranger = generateSecretKey();
    const confirm = vi.fn(async () => {
        const copy = finalizeEvent({ ...announcements()[1] }, stranger);
        await bus.publish(copy);
        return true;
    });
    const paired = pairWallet(bus, app, link, Date.now(), confirm);
    const guess = pairingLink({ ...pairing, metadata: { arkade } });
    const other = await answerPairing(bus, stranger, guess, wallet);
    const key = generateSecretKey();
    const service = await answerPairing(bus, key, link, wallet);
    const connection = await paired;
    expect(connection.binding.service).toBe(getPublicKey(key));
    expect(confirm).toHaveBeenCalledOnce();
    const proof = createHmac("sha256", hex.decode(nonce!))
        .update("arkade-connect/pair")
        .update(hex.decode(getPublicKey(key) + getPublicKey(app)))
        .digest("hex");
    expect(announcements()[1].tags).toContainEqual(["proof", proof]);
    for (const side of [connection, service, other]) side.close();
    expect(listeners.size).toBe(0);
});

test.each([-119, 240])("works with a wallet whose clock is %i seconds off", async (seconds) => {
    const { now } = Date;
    vi.spyOn(Date, "now").mockImplementation(() => now() + (skew.getStore() ?? 0) * 1000);
    const { app, bus, link, wallet, listeners } = await setup();
    const paired = pairWallet(bus, app, link, Date.now(), async () => true);
    const service = await skew.run(seconds, () =>
        answerPairing(bus, generateSecretKey(), link, wallet),
    );
    await (await paired).logout();
    service.close();
    expect(listeners.size).toBe(0);
});

test("asks a wallet again that was closed after the approval, and takes a late answer", async () => {
    vi.useFakeTimers();
    const { app, bus, link, wallet, requests, listeners } = await setup();
    const paired = pairWallet(bus, app, link, Date.now(), async () => true);
    const key = generateSecretKey();
    const saved = await approvePairing(link, wallet);
    const deaf: EventBus = { ...bus, subscribe: () => () => {} };
    (await servePairing(deaf, key, saved, wallet, { announce: true })).close();
    const offline = vi.spyOn(bus, "publish").mockRejectedValueOnce(new Error("Relay offline"));
    await vi.advanceTimersByTimeAsync(130_000);
    expect(offline).toHaveBeenCalledTimes(2);
    expect(requests()).toHaveLength(2);
    const service = await servePairing(bus, key, saved, wallet);
    for (const receive of listeners) receive(requests()[0]);
    const connection = await paired;
    connection.close();
    service.close();
    expect(listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
});

test("holds each get_info until the relay acknowledges the wallet announcement", async () => {
    vi.useFakeTimers();
    const { app, bus, link, wallet, requests, listeners } = await setup();
    const confirm = vi.fn(async () => true);
    const result = pairWallet(bus, app, link, Date.now(), confirm);
    let acknowledge!: () => void;
    const delayed: EventBus = {
        ...bus,
        async publish(event) {
            await bus.publish(event);
            if (event.kind === 13194) await new Promise<void>((resolve) => (acknowledge = resolve));
        },
    };
    const key = generateSecretKey();
    const answering = answerPairing(delayed, key, link, wallet);
    await vi.advanceTimersByTimeAsync(0);
    expect(requests()).toHaveLength(1);
    expect(confirm).not.toHaveBeenCalled();
    const early = relayTransport(bus, app, getPublicKey(key));
    await expect(early.request({ method: "ark_sign_message", params: {} })).resolves.toMatchObject({
        error: { code: "RATE_LIMITED" },
    });
    const second = early.request({ method: "get_info", params: {} });
    acknowledge();
    await expect(second).resolves.toMatchObject({ error: null });
    early.close();
    const service = await answering;
    const connection = await result;
    expect(confirm).toHaveBeenCalledOnce();
    connection.close();
    service.close();
    expect(listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
});

test.each([10, undefined])(
    "bounds a stalled wallet announcement (grant seconds: %s)",
    async (ttl) => {
        vi.useFakeTimers();
        const { app, bus, link, wallet, listeners, requests } = await setup();
        const key = generateSecretKey();
        const expires = ttl && Math.floor(Date.now() / 1000) + ttl;
        const wait = expires ? expires * 1000 - Date.now() : 55_000;
        let acknowledge!: () => void;
        const publish = vi.fn(() => new Promise<void>((resolve) => (acknowledge = resolve)));
        const answer = answerPairing(
            { ...bus, publish },
            key,
            expires ? link + "&expires_at=" + expires : link,
            wallet,
        );
        const code = expires ? "UNAUTHORIZED" : "EXPIRED";
        const rejected = expect(answer).rejects.toMatchObject({ code });
        await vi.advanceTimersByTimeAsync(0);
        const probe = relayTransport(bus, app, getPublicKey(key));
        const waiting = expect(probe.request({ method: "get_info", params: {} })).rejects.toThrow(
            "Relay closed",
        );
        await vi.advanceTimersByTimeAsync(wait - 1);
        expect(requests()).toHaveLength(1);
        expect(listeners.size).toBe(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(listeners.size).toBe(1);
        await rejected;
        acknowledge();
        await vi.advanceTimersByTimeAsync(0);
        expect(publish).toHaveBeenCalledOnce();
        probe.close();
        await waiting;
        expect(listeners.size).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
    },
);

test("releases the wallet subscription if the grant expires during publication", async () => {
    vi.useFakeTimers();
    const { bus, link, wallet, listeners } = await setup();
    const expires = Math.floor(Date.now() / 1000) + 10;
    const late: EventBus = {
        ...bus,
        async publish(event) {
            await bus.publish(event);
            vi.setSystemTime(expires * 1000);
        },
    };
    await expect(
        answerPairing(late, generateSecretKey(), link + "&expires_at=" + expires, wallet),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(listeners.size).toBe(0);
});

test("resumes only a confirmed wallet and names the earlier key when the app pairs again", async () => {
    const { app, bus, link, wallet, listeners } = await setup();
    const paired = pairWallet(bus, app, link, Date.now(), async () => true);
    const service = await answerPairing(bus, generateSecretKey(), link, wallet);
    const connection = await paired;
    connection.close();
    for (const change of [{ payoutProgram: "00".repeat(32) }, { key: "00".repeat(32) }])
        await expect(
            resumeRelay(bus, app, link, { ...connection.binding, ...change }),
        ).rejects.toThrow("Wallet changed");
    const controller = new AbortController();
    const same = await resumeRelay(bus, app, link, connection.binding, controller.signal);
    controller.abort();
    expect(listeners.size).toBe(2);
    expect(same.info).toEqual(connection.info);
    same.close();
    service.close();
    const replacement = link.replace(getPublicKey(app), getPublicKey(generateSecretKey()));
    const approve = vi.fn(async () => true);
    await answerPairing(bus, generateSecretKey(), replacement, { ...wallet, approve });
    expect(approve).toHaveBeenCalledWith(
        expect.objectContaining({ prefixOwners: [getPublicKey(app)] }),
        expect.any(AbortSignal),
    );
});

test("serves a saved pairing after a restart without a prompt or an announcement", async () => {
    const { app, bus, link, wallet, requests, announcements, listeners, replay } = await setup();
    const key = generateSecretKey();
    const paired = pairWallet(bus, app, link, Date.now(), async () => true);
    const saved = JSON.parse(JSON.stringify(await approvePairing(link, wallet)));
    expect(announcements()).toHaveLength(0);
    const { answered, hooks } = memory();
    const onRequest = vi.fn();
    const options = { ...hooks, onRequest };
    const first = await servePairing(bus, key, saved, wallet, { ...options, announce: true });
    const connection = await paired;
    connection.close();
    first.close();

    // The wallet has moved on to another receive address, and lost its signing names.
    const approve = vi.fn(async () => true);
    const { payoutAddress } = (await setup()).wallet;
    const restarted = { ...wallet, approve, payoutAddress, prefixes: new Map() };
    const again = await servePairing(bus, key, saved, restarted, options);
    const resumed = await resumeRelay(bus, app, link, connection.binding);
    expect(resumed.info).toEqual(connection.info);
    expect(restarted.prefixes.get("demo")).toEqual([getPublicKey(app)]);
    expect(announcements()).toHaveLength(1);
    expect(approve).not.toHaveBeenCalled();

    replay();
    await vi.waitFor(() => expect(hooks.isAnswered).toHaveBeenCalledTimes(3));
    const [event] = requests();
    expect(answered.get(event.id)).toBe((event.created_at + 300) * 1000);
    expect(onRequest.mock.calls).toEqual([["get_info"], ["get_info"]]);

    again.revoke();
    const fields = [{ name: "move", type: "uint" as const, size: 1, value: "2" }];
    await expect(resumed.signMessage({ fields })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    resumed.close();
    again.close();
    expect(listeners.size).toBe(0);
});

test("a second try answers what the app asked during a failed announcement", async () => {
    const { app, bus, link, wallet, requests, replay } = await setup();
    const key = generateSecretKey();
    const paired = pairWallet(bus, app, link, Date.now(), async () => true);
    const saved = await approvePairing(link, wallet);
    const options = { ...memory().hooks, announce: true };
    const unconfirmed: EventBus = {
        ...bus,
        async publish(event) {
            await bus.publish(event);
            throw new Error("Confirmation lost");
        },
    };
    await expect(servePairing(unconfirmed, key, saved, wallet, options)).rejects.toThrow("lost");
    expect(requests()).toHaveLength(1);
    const service = await servePairing(bus, key, saved, wallet, options);
    replay();
    (await paired).close();
    service.close();
});

test("a request that was open when the wallet was locked comes back", async () => {
    vi.useFakeTimers();
    const { app, bus, link, wallet, replay } = await setup();
    const key = generateSecretKey();
    const { hooks } = memory();
    const paired = pairWallet(bus, app, link, Date.now(), async () => true);
    const saved = await approvePairing(link, wallet);
    const approve = vi.fn(() => new Promise<boolean>(() => {}));
    const asking = { ...wallet, approve };
    const locked = await servePairing(bus, key, saved, asking, { ...hooks, announce: true });
    const connection = await paired;
    const fields = [{ name: "move", type: "uint" as const, size: 1, value: "2" }];
    const signed = connection.signMessage({ fields });
    await vi.advanceTimersByTimeAsync(0);
    expect(approve).toHaveBeenCalledOnce();
    locked.close();
    await vi.advanceTimersByTimeAsync(120_000);
    const service = await servePairing(bus, key, saved, wallet, hooks);
    replay();
    await expect(signed).resolves.toHaveProperty("signature");
    connection.close();
    service.close();
});

test("refuses to serve a saved pairing that no longer fits the wallet", async () => {
    vi.useFakeTimers();
    const { bus, link, wallet, listeners } = await setup();
    const expires = Math.floor(Date.now() / 1000) + 60;
    const saved = await approvePairing(link + "&expires_at=" + expires, wallet);
    const other = (await setup()).wallet;
    for (const change of [
        { signer: other.signer },
        { network: "signet" },
        { operatorPubkey: other.operatorPubkey },
    ])
        await expect(
            servePairing(bus, generateSecretKey(), saved, { ...wallet, ...change }),
        ).rejects.toMatchObject({ code: "UNEXPLAINED" });
    vi.setSystemTime(expires * 1000);
    await expect(servePairing(bus, generateSecretKey(), saved, wallet)).rejects.toThrow("expired");
    expect(listeners.size).toBe(0);
});

test("the signal cancels a prompt or an announcement, but not a served pairing", async () => {
    const { bus, link, wallet, listeners } = await setup();
    const key = generateSecretKey();
    const reason = new Error("Wallet locked");
    const cancel = () => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(reason));
        return controller.signal;
    };
    const waiting = { ...wallet, approve: () => new Promise<boolean>(() => {}) };
    await expect(approvePairing(link, waiting, cancel())).rejects.toBe(reason);
    const saved = await approvePairing(link, wallet);
    const stalled = { ...bus, publish: () => new Promise<void>(() => {}) };
    await expect(
        servePairing(stalled, key, saved, wallet, { announce: true, signal: cancel() }),
    ).rejects.toBe(reason);
    expect(listeners.size).toBe(0);
    // The approval is still good for a second attempt.
    const controller = new AbortController();
    const options = { announce: true, signal: controller.signal };
    const service = await servePairing(bus, key, saved, wallet, options);
    controller.abort();
    expect(listeners.size).toBe(1);
    service.close();
});

test("an app ends the connection in the wallet before it gets an answer", async () => {
    const { app, bus, link, wallet, announcements, listeners } = await setup();
    const paired = pairWallet(bus, app, link, Date.now(), async () => true);
    const stored: string[] = [];
    let failure: Error | undefined = new Error("Disk full");
    async function onLogout() {
        await Promise.resolve();
        if (failure) throw failure;
        stored.push("ended");
    }
    const key = generateSecretKey();
    const service = await answerPairing(bus, key, link, wallet, { onLogout });
    const connection = await paired;
    expect(connection.info.methods).toEqual(["get_info", "ark_sign_message", "logout"]);
    expect(announcements()[0].content).toBe("get_info ark_sign_message logout");
    expect(announcements()[0].tags).toContainEqual(["extensions", "08 14 ark"]);
    // Neither side is done until the wallet has stored the end.
    await expect(connection.logout()).rejects.toMatchObject({ code: "INTERNAL" });
    failure = undefined;
    await connection.logout();
    expect(stored).toEqual(["ended"]);
    expect(listeners.size).toBe(1);
    const again = relayTransport(bus, app, getPublicKey(key));
    await expect(again.request({ method: "logout", params: {} })).resolves.toMatchObject({
        result: {},
        error: null,
    });
    await expect(again.request({ method: "get_info", params: {} })).resolves.toMatchObject({
        error: { code: "UNAUTHORIZED" },
    });
    again.close();
    service.close();
    expect(listeners.size).toBe(0);
});

test("a wallet that was closed for some minutes still learns of a logout", async () => {
    vi.useFakeTimers();
    const { app, bus, link, wallet, replay } = await setup();
    const key = generateSecretKey();
    const paired = pairWallet(bus, app, link, Date.now(), async () => true);
    const saved = await approvePairing(link, wallet);
    const first = await servePairing(bus, key, saved, wallet, { announce: true });
    const connection = await paired;
    first.close();
    const unanswered = expect(connection.logout()).rejects.toMatchObject({ name: "TimeoutError" });
    await vi.advanceTimersByTimeAsync(240_000);
    await unanswered;
    const onLogout = vi.fn();
    const onDrop = vi.fn();
    const again = await servePairing(bus, key, saved, wallet, { onLogout, onDrop });
    replay();
    await vi.advanceTimersByTimeAsync(0);
    expect(onLogout).toHaveBeenCalledOnce();
    // The get_info of the pairing came again too, and it was answered before.
    expect(onDrop).not.toHaveBeenCalled();
    connection.close();
    again.close();
});

test.each(["declines", "gives up"])("tells the wallet when the app %s", async (action) => {
    const { app, bus, link, wallet, listeners } = await setup();
    const controller = new AbortController();
    const reason = new Error("Pairing cancelled");
    const paired = pairWallet(
        bus,
        app,
        link,
        Date.now(),
        async () => {
            if (action === "declines") return false;
            controller.abort(reason);
            return true;
        },
        controller.signal,
    );
    const rejected = expect(paired).rejects.toBeInstanceOf(Error);
    const onLogout = vi.fn();
    const service = await answerPairing(bus, generateSecretKey(), link, wallet, { onLogout });
    await rejected;
    await vi.waitFor(() => expect(onLogout).toHaveBeenCalledOnce());
    service.close();
    expect(listeners.size).toBe(0);
});

test("an app that gives up early ends the announcement of the wallet", async () => {
    const { app, bus, link, wallet, requests, listeners } = await setup();
    const controller = new AbortController();
    const paired = pairWallet(bus, app, link, Date.now(), async () => true, controller.signal);
    const unconfirmed: EventBus = {
        ...bus,
        async publish(event) {
            await bus.publish(event);
            if (event.kind === 13194) await new Promise(() => {});
        },
    };
    const onLogout = vi.fn();
    const answer = answerPairing(unconfirmed, generateSecretKey(), link, wallet, { onLogout });
    const refused = expect(answer).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await vi.waitFor(() => expect(requests()).toHaveLength(1));
    const reason = new Error("Pairing cancelled");
    controller.abort(reason);
    await expect(paired).rejects.toBe(reason);
    await refused;
    expect(onLogout).toHaveBeenCalledOnce();
    expect(listeners.size).toBe(0);
});

test("an app behind a relay cannot change its grant", async () => {
    const { app, bus, link, wallet } = await setup();
    const paired = pairWallet(bus, app, link, Date.now(), async () => true);
    const key = generateSecretKey();
    const service = await answerPairing(bus, key, link, wallet);
    (await paired).close();
    const { name, request_methods, metadata } = parsePairing(link);
    const arkade = { ...metadata.arkade, prefix: "name of another app" };
    const params = { name, request_methods, metadata: { arkade } };
    const transport = relayTransport(bus, app, getPublicKey(key));
    await expect(transport.request({ method: "connect", params })).resolves.toMatchObject({
        error: { code: "RESTRICTED" },
    });
    expect([...wallet.prefixes.keys()]).toEqual(["demo"]);
    transport.close();
    service.close();
});

test("cancelling a resume releases its subscription and never starts another request", async () => {
    vi.useFakeTimers();
    const { app, bus, link, wallet, listeners, requests } = await setup();
    const paired = pairWallet(bus, app, link, Date.now(), async () => true);
    const service = await answerPairing(bus, generateSecretKey(), link, wallet);
    const connection = await paired;
    connection.close();
    service.close();
    const controller = new AbortController();
    const resume = () => resumeRelay(bus, app, link, connection.binding, controller.signal);
    const pending = resume();
    expect(listeners.size).toBe(1);
    const reason = new Error("Stopped waiting");
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    await expect(resume()).rejects.toBe(reason);
    expect(requests()).toHaveLength(2);
    expect(listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
});

test("asks only for get_info pending confirmation and aborts on a competing author", async () => {
    const { app, bus, link, wallet, requests, listeners } = await setup();
    const key = generateSecretKey();
    let prompt: AbortSignal | undefined;
    const result = pairWallet(bus, app, link, Date.now(), async (_, signal) => {
        prompt = signal;
        return new Promise<boolean>((resolve) =>
            signal.addEventListener("abort", () => resolve(false)),
        );
    });
    const first = await answerPairing(bus, key, link, wallet);
    await vi.waitFor(() => expect(prompt).toBeDefined());
    const shared = nip44.utils.getConversationKey(app, getPublicKey(key));
    expect(requests().map((e) => JSON.parse(nip44.decrypt(e.content, shared)))).toEqual([
        { method: "get_info", params: {} },
    ]);
    const rejection = expect(result).rejects.toThrow("Two wallets");
    const second = await answerPairing(bus, generateSecretKey(), link, wallet);
    await rejection;
    expect(prompt?.aborted).toBe(true);
    first.close();
    second.close();
    expect(listeners.size).toBe(0);
});

test("waits for the user as long as the grant lives", async () => {
    vi.useFakeTimers();
    const { bus, link, wallet, listeners } = await setup();
    const hour = link + "&expires_at=" + (Math.floor(Date.now() / 1000) + 3600);
    const answer = (uri: string, minutes: number) =>
        answerPairing(bus, generateSecretKey(), uri, {
            ...wallet,
            approve: () =>
                new Promise((resolve) => setTimeout(() => resolve(true), minutes * 60_000)),
        });
    for (const uri of [link, hour]) {
        const patient = answer(uri, 20);
        await vi.advanceTimersByTimeAsync(20 * 60_000);
        (await patient).close();
    }
    const late = expect(answer(hour, 50)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    await late;
    expect(listeners.size).toBe(0);
});

test("either party can decline pairing", async () => {
    const { app, bus, link, wallet, requests, listeners } = await setup();
    await expect(
        answerPairing(bus, generateSecretKey(), link, { ...wallet, approve: async () => false }),
    ).rejects.toMatchObject({ code: "USER_REJECTED" });
    expect(requests()).toHaveLength(0);
    const declined = expect(
        pairWallet(bus, app, link, Date.now(), async () => false),
    ).rejects.toMatchObject({ code: "USER_REJECTED" });
    const service = await answerPairing(bus, generateSecretKey(), link, wallet);
    await declined;
    service.close();
    expect(listeners.size).toBe(0);
});

test("resuming a pending link preserves the original ten-minute deadline", async () => {
    vi.useFakeTimers();
    const { app, bus, link, listeners } = await setup();
    const timeout = expect(
        pairWallet(bus, app, link, Date.now() - 599_000, async () => true),
    ).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(1_000);
    await timeout;
    expect(listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
});

test.each([true, false])(
    "a throwing unsubscribe preserves the pairing decision (%s)",
    async (accepted) => {
        const { app, link, bus, wallet, listeners } = await setup();
        const faulty: EventBus = {
            ...bus,
            subscribe(filter, receive) {
                const release = bus.subscribe(filter, receive);
                return () => {
                    release();
                    throw new Error("Relay already disconnected");
                };
            },
        };
        const pairing = pairWallet(faulty, app, link, Date.now(), async () => accepted);
        const service = await answerPairing(faulty, generateSecretKey(), link, wallet);
        if (accepted) (await pairing).close();
        else await expect(pairing).rejects.toMatchObject({ code: "USER_REJECTED" });
        service.close();
        expect(listeners.size).toBe(0);
    },
);
