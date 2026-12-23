import { hex } from "@scure/base";
import type { Filter } from "nostr-tools/filter";
import { v2 as nip44 } from "nostr-tools/nip44";
import { finalizeEvent, getPublicKey, verifyEvent, type Event } from "nostr-tools/pure";
import { Inbox, split, tag } from "./chunks.js";
import {
    deadline,
    isRequest,
    isResponse,
    MAX_REQUEST_MS,
    refusal,
    type Handler,
    type Request,
    type Response,
    type Transport,
} from "./protocol.js";

/** The relays of one connection. Do not share a bus, or a relay can link the connections.
 * `relayBus` keeps this contract: a subscription reaches a relay before any later event, and again
 * after a reconnect. It then asks for at least the last 300 seconds, and for a stored kind without
 * a limit. `publish` resolves only when a relay has accepted the event, and rejects after some
 * seconds. An event may arrive twice and unverified. Relays that want a login (NIP-42) are not
 * supported. */
export interface EventBus {
    publish(event: Event): Promise<void>;
    subscribe(filter: Filter, receive: (event: Event) => void): () => void;
}

export interface RelayHooks {
    /** Return true if `onAnswer` has stored this id, also before a restart, because a relay can
     * deliver a request again. After a rejection the request stays unanswered. */
    isAnswered?: (id: string) => boolean | Promise<boolean>;
    /** A relay has taken the answer. Remember the id until `expiresAtMs`. */
    onAnswer?: (id: string, expiresAtMs: number) => void | Promise<void>;
    /** Runs for each request without an answer, for example to show that the app is there. */
    onRequest?: (method: string) => void;
    /** An authentic request stays unanswered: it is more than two minutes ahead of this device's
     * clock, or more than five minutes old, which can also mean that this clock is fast, or no
     * relay took the answer in time. */
    onDrop?: (reason: "clock" | "expired" | "relay") => void;
}

export async function releaseSubscription(unsubscribe?: () => void) {
    try {
        await unsubscribe?.();
    } catch {
        // A disconnected bus must not prevent local settlement or replace the original error.
    }
}

const REQUEST = 23194;
const RESPONSE = 23195;

function channel(
    bus: EventBus,
    secret: Uint8Array,
    peer: string,
    kind: number,
    receive: (body: unknown, id: string, expires: number) => void,
    drop?: RelayHooks["onDrop"],
) {
    const self = getPublicKey(secret);
    const key = nip44.utils.getConversationKey(secret, peer);
    const inbox = new Inbox();
    const seen = new Map<string, number>();
    // How far the clock of the peer is ahead. A strfry relay refuses a reply that is a minute old.
    let ahead = 0;
    let closed = false;

    function read(event: Event) {
        const { pubkey, kind: type, created_at, tags, content, id, sig } = event;
        const now = Date.now();
        if (
            closed ||
            type !== kind ||
            pubkey !== peer ||
            seen.has(id) ||
            typeof sig !== "string" ||
            sig.length !== 128 ||
            !Number.isSafeInteger(created_at) ||
            typeof content !== "string" ||
            content.length > 88_000 ||
            !Array.isArray(tags) ||
            tags.length > 16 ||
            tags.some(
                (t) =>
                    !Array.isArray(t) ||
                    t.length > 8 ||
                    t.some((s) => typeof s !== "string" || s.length > 256),
            ) ||
            tag(event, "p")?.[1] !== self
        )
            return;
        const encryption = tag(event, "encryption")?.[1];
        if ((kind === REQUEST || encryption != null) && encryption !== "nip44_v2") return;
        const reply = tag(event, "e")?.[1];
        if (kind === RESPONSE ? !reply || !/^[0-9a-f]{64}$/.test(reply) : reply != null) return;
        const expiration = tag(event, "expiration")?.[1];
        if (expiration != null && !/^\d{1,12}$/.test(expiration)) return;
        // A bus may deliver a mutated object with nostr-tools' verification cache attached.
        if (!verifyEvent({ pubkey, kind, created_at, tags, content, id, sig })) return;
        for (const [hash, end] of seen) if (end <= now) seen.delete(hash);
        if (seen.size >= 2048) return;
        let expires = now + 120_000;
        // The clock of a wallet does not matter for a reply: its `e` tag names an open request.
        if (kind === REQUEST) {
            const sent = created_at * 1000;
            expires = Math.min(sent + MAX_REQUEST_MS, Number(expiration ?? Infinity) * 1000);
            if (sent > now + 120_000) return drop?.("clock");
            // Until then a relay can deliver a request again. Do not report it as late.
            seen.set(id, sent + MAX_REQUEST_MS);
            if (expires <= now) return drop?.("expired");
            // A late delivery must not make it smaller.
            ahead = Math.max(ahead, sent - now);
        } else seen.set(id, expires);
        const message = inbox.add(event, nip44.decrypt(content, key), expires);
        if (!message) return;
        receive(JSON.parse(message.text), reply ?? message.first, message.expires);
    }

    const unsubscribe = bus.subscribe({ kinds: [kind], authors: [peer], "#p": [self] }, (event) => {
        try {
            read(event);
        } catch {
            // Untrusted relay traffic must not break subscriptions.
        }
    });

    return {
        encode(body: Request | Response, extra: string[]) {
            if (closed) throw new Error("Relay closed");
            const parts = split(body);
            const created_at = Math.floor((Date.now() + ahead) / 1000);
            const common = [["p", peer], ["encryption", "nip44_v2"], extra];
            if (parts.length > 1) {
                const id = crypto.getRandomValues(new Uint8Array(16));
                common.push(["c", hex.encode(id)]);
            }
            return parts.map((text, i) => {
                const tags = common.slice();
                if (parts.length > 1) tags.push(["chunk", String(i), String(parts.length)]);
                return finalizeEvent(
                    {
                        kind: kind === REQUEST ? RESPONSE : REQUEST,
                        created_at,
                        tags,
                        content: nip44.encrypt(text, key),
                    },
                    secret,
                );
            });
        },
        async send(events: Event[]) {
            for (const event of events) {
                if (closed) throw new Error("Relay closed");
                await bus.publish(event);
            }
        },
        close() {
            if (closed) return;
            closed = true;
            inbox.clear();
            seen.clear();
            key.fill(0);
            void releaseSubscription(unsubscribe);
        },
    };
}

type Pending = {
    method: string;
    resolve: (response: Response) => void;
    reject: (error: unknown) => void;
    timer: ReturnType<typeof setTimeout>;
};

/** Use a dedicated Nostr communication secret. A timeout leaves the outcome unknown. */
export function relayTransport(bus: EventBus, secret: Uint8Array, wallet: string): Transport {
    const pending = new Map<string, Pending>();
    function fail(id: string, reason: unknown) {
        const item = pending.get(id);
        if (!item) return;
        clearTimeout(item.timer);
        pending.delete(id);
        item.reject(reason);
    }

    const socket = channel(bus, secret, wallet, RESPONSE, (body, id) => {
        const item = pending.get(id);
        if (!item || !isResponse(body, item.method)) return;
        clearTimeout(item.timer);
        pending.delete(id);
        item.resolve(body);
    });

    return {
        async request(request, waitUntil = deadline(request.method)) {
            if (!isRequest(request)) throw new TypeError("Invalid request");
            if (pending.size >= 32) throw new Error("Too many pending requests");
            // Longer than the app waits for a read, or a closed wallet would never see a `logout`.
            const expiration = String(Math.floor((Date.now() + MAX_REQUEST_MS) / 1000));
            const events = socket.encode(request, ["expiration", expiration]);
            const id = events[0].id;
            return new Promise<Response>((resolve, reject) => {
                const timer = setTimeout(
                    () => fail(id, new DOMException("Wallet request timed out", "TimeoutError")),
                    waitUntil - Date.now(),
                );
                pending.set(id, { method: request.method, resolve, reject, timer });
                socket.send(events).catch((error) => fail(id, error));
            });
        },
        close() {
            for (const id of pending.keys()) fail(id, new Error("Relay closed"));
            socket.close();
        },
    };
}

/** Serve one approved peer. Without `isAnswered`, replay protection ends with this subscription. */
export function serveRelay(
    bus: EventBus,
    secret: Uint8Array,
    app: string,
    handle: Handler,
    { isAnswered, onAnswer, onRequest, onDrop }: RelayHooks = {},
): () => void {
    async function respond(request: Request, id: string, expires: number) {
        if (isAnswered && (await isAnswered(id))) return;
        onRequest?.(request.method);
        const end = Math.min(expires, deadline(request.method));
        let response: Response;
        try {
            response = await handle(request, end);
            split(response); // Throws if it is too large for a relay.
        } catch {
            response = refusal(request.method, "INTERNAL", "Wallet request failed");
        }
        for (;;) {
            // Signed again each time, because a relay refuses an old one. Throws after `close`.
            const events = socket.encode(response, ["e", id]);
            try {
                await socket.send(events);
                break;
            } catch {
                if (Date.now() >= end) return onDrop?.("relay");
                await new Promise((resolve) => setTimeout(resolve, 5_000));
            }
        }
        await onAnswer?.(id, expires);
    }

    function receive(body: unknown, id: string, expires: number) {
        if (!isRequest(body)) return;
        respond(body, id, expires).catch(() => {
            // The wallet has stopped, or one of its hooks has failed.
        });
    }
    const socket = channel(bus, secret, app, REQUEST, receive, onDrop);
    return socket.close;
}
