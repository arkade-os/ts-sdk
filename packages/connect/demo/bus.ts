import type { Filter } from "nostr-tools/filter";
import type { Event } from "nostr-tools/pure";
import type { EventBus } from "../src/relay.js";
import { relay } from "./common.js";

async function dial(signal?: AbortSignal) {
    signal?.throwIfAborted();
    const socket = new WebSocket(relay);
    const cancel = () => socket.close();
    signal?.addEventListener("abort", cancel, { once: true });
    try {
        await new Promise<void>((resolve, reject) => {
            socket.onopen = () => resolve();
            socket.onerror = socket.onclose = () =>
                reject(
                    signal?.reason ?? new DOMException("Local relay unavailable", "NetworkError"),
                );
        });
    } finally {
        signal?.removeEventListener("abort", cancel);
    }
    return socket;
}

export async function openBus(
    signal?: AbortSignal,
    restore?: (online: boolean) => void,
): Promise<EventBus & { close(): void }> {
    let socket = await dial(signal);
    const subscriptions = new Map<string, { filter: Filter; receive: (event: Event) => void }>();
    const receipts = new Map<string, (accepted: boolean) => void>();
    const stop = new AbortController();
    let sequence = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    function send(...message: unknown[]) {
        if (socket.readyState !== WebSocket.OPEN)
            throw new DOMException("Local relay closed", "NetworkError");
        socket.send(JSON.stringify(message));
    }
    function listen() {
        socket.onmessage = ({ data }) => {
            const [type, id, value] = JSON.parse(data);
            if (type === "EVENT") subscriptions.get(id)?.receive(value);
            if (type === "OK") receipts.get(id)?.(value === true);
        };
        socket.onclose = () => {
            for (const finish of receipts.values()) finish(false);
            if (!restore || stop.signal.aborted) return subscriptions.clear();
            restore(false);
            reconnect(250);
        };
    }
    function reconnect(delay: number) {
        retry = setTimeout(async () => {
            try {
                socket = await dial(stop.signal);
            } catch {
                if (!stop.signal.aborted) reconnect(Math.min(4000, delay * 2));
                return;
            }
            listen();
            // Reuse the wallet's channel and replay cache. Never republish an event.
            for (const [id, { filter }] of subscriptions) send("REQ", id, filter);
            restore?.(true);
        }, delay);
    }
    listen();
    return {
        async publish(event) {
            if (receipts.has(event.id)) throw new Error("Publish in progress");
            send("EVENT", event);
            return new Promise<void>((resolve, reject) => {
                const timer = setTimeout(() => finish(false), 5000);
                function finish(accepted: boolean) {
                    clearTimeout(timer);
                    receipts.delete(event.id);
                    if (accepted) resolve();
                    else
                        reject(
                            new DOMException("Missing local relay acknowledgement", "NetworkError"),
                        );
                }
                receipts.set(event.id, finish);
            });
        },
        subscribe(filter, receive) {
            const id = String(++sequence);
            send("REQ", id, filter);
            subscriptions.set(id, { filter, receive });
            return () => {
                if (subscriptions.delete(id) && socket.readyState === WebSocket.OPEN)
                    send("CLOSE", id);
            };
        },
        close() {
            stop.abort();
            clearTimeout(retry);
            subscriptions.clear();
            socket.close();
        },
    };
}
