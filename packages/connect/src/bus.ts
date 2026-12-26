import type { Filter } from "nostr-tools/filter";
import { isEphemeralKind } from "nostr-tools/kinds";
import type { Event } from "nostr-tools/pure";
import { MAX_REQUEST_MS } from "./protocol.js";
import type { EventBus } from "./relay.js";

/** An `EventBus` with one socket per relay. It dials again with back-off, or at once if there is
 * something to publish. `publish` gives each relay five seconds, and its error ends with the text of
 * a relay that refused. The bus starts offline. `onState` runs when the first relay is connected and
 * when the last one is gone. */
export function relayBus(
    relays: string[],
    { onState }: { onState?: (online: boolean) => void } = {},
): EventBus & { close(): void } {
    const subscriptions = new Map<string, { filter: Filter; receive: (event: Event) => void }>();
    let sequence = 0;
    let connected = 0;
    let closed = false;

    function relay(url: string) {
        type Settle = (accepted: boolean, reason?: unknown) => void;
        const waiting = new Set<{ event: Event; settle: Settle }>();
        let socket: WebSocket | undefined;
        let openedAt: number | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let failures = 0;
        let again = false;

        function send(...message: unknown[]) {
            if (openedAt) socket!.send(JSON.stringify(message));
        }

        function dial() {
            clearTimeout(timer);
            // A browser waits for minutes if the network is gone.
            timer = setTimeout(drop, 10_000);
            try {
                socket = new WebSocket(url);
            } catch {
                return drop();
            }
            socket.onopen = open;
            socket.onclose = drop;
            socket.onmessage = ({ data }) => {
                try {
                    read(JSON.parse(data));
                } catch {
                    // Untrusted relay traffic must not break the connection.
                }
            };
        }

        function open() {
            clearTimeout(timer);
            openedAt = Date.now();
            const since = Math.floor((openedAt - MAX_REQUEST_MS) / 1000);
            for (const [id, { filter }] of subscriptions) {
                // A stored event, such as the announcement of a wallet, can be older.
                const recent = again && filter.kinds?.every(isEphemeralKind);
                send("REQ", id, recent ? { ...filter, since } : filter);
            }
            again = true;
            for (const { event } of waiting) send("EVENT", event);
            if (++connected === 1) onState?.(true);
        }

        function read([type, id, value, reason]: [string, string, never, unknown]) {
            if (type === "EVENT") subscriptions.get(id)?.receive(value);
            if (type === "OK" && typeof value === "boolean")
                for (const { event, settle } of waiting) if (event.id === id) settle(value, reason);
            if (type === "CLOSED" && subscriptions.has(id)) drop();
        }

        function drop() {
            clearTimeout(timer);
            if (socket) {
                socket.onopen = socket.onclose = socket.onmessage = null;
                socket.close();
                socket = undefined;
            }
            const opened = openedAt;
            openedAt = undefined;
            if (closed) return;
            if (opened && Date.now() - opened > 30_000) failures = 0;
            // An event that waits has only five seconds.
            const wait = waiting.size ? 1000 : Math.min(1000 * 2 ** failures++, 30_000);
            timer = setTimeout(dial, wait * (0.5 + Math.random() / 2));
            if (opened && --connected === 0) onState?.(false);
        }

        dial();
        return {
            send,
            publish(event: Event) {
                return new Promise<void>((resolve, reject) => {
                    const item = { event, settle };
                    const opened = openedAt;
                    const limit = setTimeout(() => {
                        settle(false);
                        // The network can be gone without a close event.
                        if (opened && opened === openedAt) drop();
                    }, 5_000);
                    function settle(accepted: boolean, reason?: unknown) {
                        clearTimeout(limit);
                        waiting.delete(item);
                        if (accepted) resolve();
                        else reject(reason);
                    }
                    waiting.add(item);
                    if (!socket) dial();
                    send("EVENT", event);
                });
            },
            close() {
                for (const { settle } of waiting) settle(false);
                drop();
            },
        };
    }

    const all = relays.map(relay);
    return {
        async publish(event) {
            if (closed) throw new Error("Relay closed");
            try {
                await Promise.any(all.map(({ publish }) => publish(event)));
            } catch (error) {
                const { errors } = error as AggregateError;
                const reason = errors.find((text) => text && typeof text === "string");
                throw new DOMException(
                    "No relay accepted the event" + (reason ? ": " + reason.slice(0, 200) : ""),
                    "NetworkError",
                );
            }
        },
        subscribe(filter, receive) {
            if (closed) throw new Error("Relay closed");
            const id = String(++sequence);
            subscriptions.set(id, { filter, receive });
            for (const { send } of all) send("REQ", id, filter);
            return () => {
                if (subscriptions.delete(id)) for (const { send } of all) send("CLOSE", id);
            };
        },
        close() {
            closed = true;
            for (const { close } of all) close();
        },
    };
}
