import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { hex } from "@scure/base";
import { finalizeEvent, getPublicKey, verifyEvent, type Event } from "nostr-tools/pure";
import { tag } from "./chunks.js";
import { client, call, type Connection } from "./client.js";
import { type Pairing, parsePairing } from "./links.js";
import {
    checkInfo,
    ConnectError,
    endOf,
    refusal,
    requireThat,
    type Info,
    type Transport,
} from "./protocol.js";
import {
    type EventBus,
    type RelayHooks,
    relayTransport,
    releaseSubscription,
    serveRelay,
} from "./relay.js";
import { session, type WalletOptions } from "./wallet.js";

const INFO = 13194;

/** Save this binding only after explicit confirmation. Keep it with the original app key. */
export interface RelayBinding {
    service: string;
    key: string;
    payoutProgram: string;
}

/** What a wallet stores for a connection, next to the secret service key. Serve it from one tab at a
 * time, or the user gets each prompt twice. */
export interface WalletBinding {
    link: string;
    /** The x-only signing key that the user connected. */
    key: string;
    /** Served as long as the connection lives, also after the wallet has moved to a new address. */
    payoutAddress: string;
}

export interface ServeOptions extends RelayHooks {
    /** Announce the wallet until a relay accepts it once. The deadline is 55 seconds (`EXPIRED`)
     * or grant expiry, whichever comes first. The bus must time out its own network operations
     * because the SDK cannot cancel a publish. `relayBus` allows five seconds. Until acceptance,
     * `get_info` waits, `logout` still works and other requests get `RATE_LIMITED`. */
    announce?: boolean;
    /** Cancels the start only. */
    signal?: AbortSignal;
    /** The app has ended the connection. Store the end before the promise resolves, because the app
     * gets its answer then. Call `close` some seconds later, so that the answer still gets out. A
     * repeated `logout` runs this again. */
    onLogout?: () => void | Promise<void>;
}

export interface ServedPairing {
    info: Info;
    /** Ends the grant. The app gets `UNAUTHORIZED` until `close`. Delete the stored binding too. */
    revoke(): void;
    /** Stops listening and cancels an open prompt. The stored binding stays valid. A strfry relay
     * delivers the open request again if you serve the pairing within five minutes. */
    close(): void;
}

/** The `proof` tag of an announcement: HMAC-SHA256(nonce, "arkade-connect/pair" ‖ service key ‖ app
 * key) in lowercase hex. The nonce, which no relay sees, and both x-only keys go in as bytes. */
function proofOf({ pubkey, metadata }: Pairing, service: string) {
    const text = concatBytes(utf8ToBytes("arkade-connect/pair"), hex.decode(service + pubkey));
    return hex.encode(hmac(sha256, hex.decode(metadata.arkade.nonce!), text));
}

const readInfo = async (transport: Transport, pairing: Pairing, waitUntil?: number) =>
    checkInfo(await call(transport, "get_info", {}, undefined, waitUntil), pairing);

async function start<T>(signal: AbortSignal | undefined, stop: () => void, run: () => Promise<T>) {
    signal?.addEventListener("abort", stop, { once: true });
    try {
        signal?.throwIfAborted();
        const result = await run();
        signal?.throwIfAborted();
        return result;
    } catch (error) {
        stop();
        signal?.throwIfAborted();
        throw error;
    } finally {
        signal?.removeEventListener("abort", stop);
    }
}

/** Re-open a confirmed session without discovery. The signal only cancels the handshake. While the
 * wallet is closed there is nothing to call `logout` on, so a user who wants to leave has to end the
 * connection in the wallet. */
export async function resumeRelay(
    bus: EventBus,
    secret: Uint8Array,
    link: string,
    saved: RelayBinding,
    signal?: AbortSignal,
): Promise<Connection> {
    const pairing = parsePairing(link);
    requireThat(getPublicKey(secret) === pairing.pubkey, "Pairing key mismatch");
    const transport = relayTransport(bus, secret, saved.service);
    return start(signal, transport.close, async () => {
        const info = await readInfo(transport, pairing);
        requireThat(
            info.arkade.key === saved.key && info.arkade.payoutProgram === saved.payoutProgram,
            "Wallet changed. Confirm a fresh pairing.",
        );
        return client(transport, pairing, info);
    });
}

/** Asks the user to connect the app, and sends nothing. The prompt ends with the signal or the
 * grant. Refuse a link whose `pubkey` you have stored before: a second answer stops the pairing, or
 * the app ignores it. Store the result with a fresh service key and the signing names, then call
 * `servePairing`. */
export async function approvePairing(
    link: string,
    wallet: WalletOptions,
    signal?: AbortSignal,
): Promise<WalletBinding> {
    const pairing = parsePairing(link);
    const connection = session(wallet, { pubkey: pairing.pubkey });
    const { arkade } = await start(signal, connection.revoke, () =>
        connection.grantAccess(pairing),
    );
    return { link, key: arkade.key, payoutAddress: arkade.payoutAddress };
}

/** Serves an approved pairing, also after a restart, and never asks for the grant again. Rejects
 * with `UNEXPLAINED` if the signing key, the network, the operator key or the expiry no longer fits,
 * and with `UNAUTHORIZED` if the grant ends meanwhile. After any other failure nothing is served, but
 * the binding is good for another try with the same service key. An announcement timeout closes
 * the subscription, revokes this session and releases waiting requests. A late acknowledgement
 * cannot reactivate it. See `ServeOptions.announce` for deadlines. Use one service key per
 * pairing, because a later announcement replaces an earlier one from the same key. */
export async function servePairing(
    bus: EventBus,
    secret: Uint8Array,
    saved: WalletBinding,
    wallet: WalletOptions,
    options: ServeOptions = {},
): Promise<ServedPairing> {
    const pairing = parsePairing(saved.link);
    const { pubkey, state } = pairing;
    const connection = session(wallet, { pubkey }, saved);
    let announcing = options.announce;
    let release!: () => void;
    const announced = new Promise<void>((resolve) => (release = resolve));
    let unsubscribe: (() => void) | undefined;
    function close() {
        connection.revoke();
        unsubscribe?.();
        release();
    }
    return start(options.signal, close, async () => {
        const info = await connection.grantAccess(pairing);
        unsubscribe = serveRelay(
            bus,
            secret,
            pubkey,
            async (request, expires) => {
                if (request.method === "logout") {
                    connection.revoke();
                    await options.onLogout?.();
                    return { result_type: "logout", result: {}, error: null };
                }
                if (announcing && request.method !== "get_info")
                    return refusal(request.method, "RATE_LIMITED", "Pairing in progress");
                if (announcing) await announced;
                return connection.handle(request, expires);
            },
            options,
        );
        if (announcing) {
            const event = finalizeEvent(
                {
                    kind: INFO,
                    created_at: Math.floor(Date.now() / 1000),
                    tags: [
                        ["p", pubkey],
                        ["state", state],
                        ["proof", proofOf(pairing, getPublicKey(secret))],
                        ["extensions", "08 14 ark"],
                        ["encryption", "nip44_v2"],
                    ],
                    content: info.methods.join(" "),
                },
                secret,
            );
            await connection.announce(() => bus.publish(event));
            announcing = false;
        }
        release();
        return { info, revoke: connection.revoke, close };
    });
}

/** Waits up to ten minutes, also for a wallet that is closed after it has announced itself. Resume
 * with the original start time in milliseconds. Use a trusted bus for the selected relays. After a
 * failure make a new key, state and link, because this one asks the wallet to end the connection. */
export async function pairWallet(
    bus: EventBus,
    secret: Uint8Array,
    link: string,
    startedAt: number,
    confirm: (info: Info, signal: AbortSignal) => Promise<boolean>,
    signal?: AbortSignal,
): Promise<Connection & { binding: RelayBinding }> {
    const pairing = parsePairing(link);
    const { pubkey, state } = pairing;
    requireThat(getPublicKey(secret) === pubkey, "Pairing key mismatch");
    const deadline = Math.min(startedAt + 600_000, endOf(pairing));
    requireThat(
        Number.isSafeInteger(startedAt) && startedAt <= Date.now() && deadline > Date.now(),
        "Expired pairing",
    );
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
        let author: string | undefined;
        let transport: ReturnType<typeof relayTransport> | undefined;
        let unsubscribe: (() => void) | undefined;
        let repeat: ReturnType<typeof setInterval> | undefined;
        const stop = new AbortController();
        const timer = setTimeout(() => fail(new Error("Pairing timed out")), deadline - Date.now());
        const cancel = () => fail(signal?.reason);
        signal?.addEventListener("abort", cancel, { once: true });
        function done() {
            clearTimeout(timer);
            clearInterval(repeat);
            signal?.removeEventListener("abort", cancel);
            stop.abort();
            void releaseSubscription(unsubscribe);
        }
        function fail(error: unknown) {
            if (stop.signal.aborted) return;
            done();
            // The wallet already shows a connection. Do not wait for its answer.
            if (transport) call(transport, "logout").catch(() => {});
            transport?.close();
            reject(error);
        }
        async function check(event: Event) {
            requireThat(!event.tags.some((t) => t[0] === "relay"), "Relay redirection unsupported");
            requireThat(
                tag(event, "encryption")?.[1].split(" ").includes("nip44_v2") &&
                    pairing.request_methods.every((method) =>
                        event.content.split(" ").includes(method),
                    ),
                "Unsupported wallet",
            );
            const transportForWallet = relayTransport(bus, secret, event.pubkey);
            transport = transportForWallet;
            const info = await new Promise<Info>((resolve, reject) => {
                // An answer to an earlier request counts too: a phone suspends the app or the wallet.
                const ask = () => readInfo(transportForWallet, pairing, deadline).then(resolve);
                ask().catch(reject);
                repeat = setInterval(() => {
                    ask().catch((error) => error instanceof ConnectError && reject(error));
                }, 60_000);
            });
            clearInterval(repeat);
            if (stop.signal.aborted) return;
            if ((await confirm(structuredClone(info), stop.signal)) !== true)
                throw new ConnectError("USER_REJECTED", "Payout address declined");
            if (stop.signal.aborted) return;
            requireThat(Date.now() < deadline, "Pairing expired");
            done();
            const { key, payoutProgram } = info.arkade;
            resolve({
                ...client(transportForWallet, pairing, info),
                binding: { service: event.pubkey, key, payoutProgram },
            });
        }
        function onInfo(event: Event) {
            if (stop.signal.aborted) return;
            try {
                if (
                    event.kind !== INFO ||
                    tag(event, "p")?.[1] !== pubkey ||
                    tag(event, "state")?.[1] !== state ||
                    tag(event, "proof")?.[1] !== proofOf(pairing, event.pubkey) ||
                    !tag(event, "extensions")?.[1].split(" ").includes("ark") ||
                    !verifyEvent(structuredClone(event))
                )
                    return;
                if (author && author !== event.pubkey) {
                    fail(new Error("Two wallets answered. Pair again with a fresh key and state."));
                    return;
                }
                if (author) return;
                author = event.pubkey;
                check(event).catch(fail);
            } catch {
                /* Ignore malformed public relay events. */
            }
        }
        try {
            unsubscribe = bus.subscribe({ kinds: [INFO], "#p": [pubkey] }, onInfo);
            if (stop.signal.aborted) void releaseSubscription(unsubscribe);
        } catch (error) {
            fail(error);
        }
    });
}
