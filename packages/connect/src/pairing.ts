import { finalizeEvent, getPublicKey, verifyEvent, type Event } from "nostr-tools/pure";
import { tag } from "./chunks.js";
import { client, call, type Connection } from "./client.js";
import { parsePairing } from "./links.js";
import { checkInfo, ConnectError, requireThat, type Info } from "./protocol.js";
import { relayTransport, releaseSubscription, serveRelay, type EventBus } from "./relay.js";
import { session, type WalletOptions } from "./wallet.js";

const INFO = 13194;

/** Save this binding only after explicit confirmation. Keep it with the original app key. */
export interface RelayBinding {
    service: string;
    key: string;
    payoutProgram: string;
}

/** Re-open a confirmed session without discovery. The signal only cancels the handshake. */
export async function resumeRelay(
    bus: EventBus,
    secret: Uint8Array,
    link: string,
    saved: RelayBinding,
    signal?: AbortSignal,
): Promise<Connection> {
    signal?.throwIfAborted();
    const { pubkey, state, relays, ...params } = parsePairing(link);
    requireThat(getPublicKey(secret) === pubkey, "Pairing key mismatch");
    const { service, key, payoutProgram } = saved;
    const transport = relayTransport(bus, secret, service);
    signal?.addEventListener("abort", transport.close, { once: true });
    try {
        signal?.throwIfAborted();
        const info = checkInfo(await call(transport, "get_info"), params);
        signal?.throwIfAborted();
        requireThat(
            info.arkade.key === key && info.arkade.payoutProgram === payoutProgram,
            "Wallet changed. Confirm a fresh pairing.",
        );
        return client(transport, params, info);
    } catch (error) {
        transport.close();
        signal?.throwIfAborted();
        throw error;
    } finally {
        signal?.removeEventListener("abort", transport.close);
    }
}

// The relay may already have forwarded the info event. Leave time for the app's
// 60-second get_info request, even if the bus has no acknowledgement timeout.
async function publishInfo(bus: EventBus, event: Event, expiresAt?: number) {
    const expiry = (expiresAt ?? Infinity) * 1000;
    const deadline = Math.min(Date.now() + 55_000, expiry);
    const timeout =
        deadline === expiry
            ? new ConnectError("UNEXPLAINED", "Grant expired during pairing")
            : new DOMException("Wallet announcement timed out", "TimeoutError");
    if (Date.now() >= deadline) throw timeout;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        await Promise.race([
            bus.publish(event),
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(timeout), deadline - Date.now());
            }),
        ]);
        // A suspended tab can receive the acknowledgement before its overdue timer runs.
        if (Date.now() >= deadline) throw timeout;
    } finally {
        clearTimeout(timer);
    }
}

/** Wallet side. Use a fresh service key per pairing, since info events are replaceable by author.
 * The wallet serves requests only after the relay accepts the announcement. */
export async function answerPairing(
    bus: EventBus,
    secret: Uint8Array,
    link: string,
    wallet: WalletOptions,
) {
    const { pubkey, state, relays, ...params } = parsePairing(link);
    const { prefixes } = wallet;
    const prefix = params.metadata.arkade.prefix ?? "";
    const held = prefixes.get(prefix)?.includes(pubkey);
    const connection = session(wallet, { pubkey });
    const info = await connection.grantAccess(params);
    // A relay can forward the announcement and deliver get_info before acknowledging publication.
    let active = false;
    let release: (() => void) | undefined;
    const close = serveRelay(bus, secret, pubkey, async (request, expires) => {
        if (!active) {
            if (request.method !== "get_info" || release)
                return {
                    result_type: request.method,
                    result: null,
                    error: { code: "RATE_LIMITED", message: "Pairing in progress" },
                };
            await new Promise<void>((resolve) => (release = resolve));
        }
        return connection.handle(request, expires);
    });
    try {
        await publishInfo(
            bus,
            finalizeEvent(
                {
                    kind: INFO,
                    created_at: Math.floor(Date.now() / 1000),
                    tags: [
                        ["p", pubkey],
                        ["state", state],
                        ["extensions", "08 ark"],
                        ["encryption", "nip44_v2"],
                    ],
                    content: info.methods.join(" "),
                },
                secret,
            ),
            params.expires_at,
        );
        active = true;
        return {
            info,
            revoke: connection.revoke,
            close() {
                connection.revoke();
                close();
            },
        };
    } catch (error) {
        connection.revoke();
        close();
        // Nothing was signed under this name, and the app pairs again with a new key.
        const owners = prefixes.get(prefix)?.filter((id) => held || id !== pubkey);
        if (owners?.length) prefixes.set(prefix, owners);
        else prefixes.delete(prefix);
        throw error;
    } finally {
        release?.();
    }
}

/** Resume with the original start time in milliseconds. Use a trusted bus for the selected relays. */
export async function pairWallet(
    bus: EventBus,
    secret: Uint8Array,
    link: string,
    startedAt: number,
    confirm: (info: Info, signal: AbortSignal) => Promise<boolean>,
    signal?: AbortSignal,
): Promise<Connection & { binding: RelayBinding }> {
    const { pubkey, state, relays, ...params } = parsePairing(link);
    requireThat(getPublicKey(secret) === pubkey, "Pairing key mismatch");
    const deadline = Math.min(startedAt + 600_000, (params.expires_at ?? Infinity) * 1000);
    requireThat(
        Number.isSafeInteger(startedAt) && startedAt <= Date.now() && deadline > Date.now(),
        "Expired pairing",
    );
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
        let author: string | undefined;
        let transport: ReturnType<typeof relayTransport> | undefined;
        let unsubscribe: (() => void) | undefined;
        const stop = new AbortController();
        const timer = setTimeout(() => fail(new Error("Pairing timed out")), deadline - Date.now());
        const cancel = () => fail(signal?.reason);
        signal?.addEventListener("abort", cancel, { once: true });
        function done() {
            clearTimeout(timer);
            signal?.removeEventListener("abort", cancel);
            stop.abort();
            void releaseSubscription(unsubscribe);
        }
        function fail(error: unknown) {
            if (stop.signal.aborted) return;
            done();
            transport?.close();
            reject(error);
        }
        async function check(event: Event) {
            requireThat(!event.tags.some((t) => t[0] === "relay"), "Relay redirection unsupported");
            requireThat(
                tag(event, "encryption")?.[1].split(" ").includes("nip44_v2") &&
                    params.request_methods.every((method) =>
                        event.content.split(" ").includes(method),
                    ),
                "Unsupported wallet",
            );
            const transportForWallet = relayTransport(bus, secret, event.pubkey);
            transport = transportForWallet;
            const info = checkInfo(await call(transportForWallet, "get_info"), params);
            if (stop.signal.aborted) return;
            if ((await confirm(structuredClone(info), stop.signal)) !== true)
                throw new ConnectError("USER_REJECTED", "Payout address declined");
            if (stop.signal.aborted) return;
            requireThat(Date.now() < deadline, "Pairing expired");
            done();
            const { key, payoutProgram } = info.arkade;
            resolve({
                ...client(transportForWallet, params, info),
                binding: { service: event.pubkey, key, payoutProgram },
            });
        }
        function onInfo(event: Event) {
            if (stop.signal.aborted) return;
            try {
                if (
                    event.kind !== INFO ||
                    !Number.isSafeInteger(event.created_at) ||
                    event.created_at * 1000 < startedAt - 30_000 ||
                    event.created_at * 1000 > Date.now() + 30_000 ||
                    tag(event, "p")?.[1] !== pubkey ||
                    tag(event, "state")?.[1] !== state ||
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
