import type { Event } from "nostr-tools/pure";
import type { EventBus } from "../src/relay.js";
import { relay } from "./common.js";

export async function openBus(): Promise<EventBus & { close(): void }> {
    const socket = new WebSocket(relay);
    const subscriptions = new Map<string, (event: Event) => void>();
    const receipts = new Map<string, (accepted: boolean) => void>();
    let sequence = 0;
    await new Promise<void>((resolve, reject) => {
        socket.onopen = () => resolve();
        socket.onerror = () => reject(new Error("Local relay unavailable"));
    });
    function send(...message: unknown[]) {
        if (socket.readyState !== WebSocket.OPEN) throw new Error("Local relay closed");
        socket.send(JSON.stringify(message));
    }
    socket.onmessage = ({ data }) => {
        const [type, id, value] = JSON.parse(data);
        if (type === "EVENT") subscriptions.get(id)?.(value);
        if (type === "OK") receipts.get(id)?.(value === true);
    };
    socket.onclose = () => {
        subscriptions.clear();
        for (const finish of receipts.values()) finish(false);
    };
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
                    else reject(new Error("Missing local relay acknowledgement"));
                }
                receipts.set(event.id, finish);
            });
        },
        subscribe(filter, receive) {
            const id = String(++sequence);
            send("REQ", id, filter);
            subscriptions.set(id, receive);
            return () => {
                if (subscriptions.delete(id) && socket.readyState === WebSocket.OPEN)
                    send("CLOSE", id);
            };
        },
        close() {
            subscriptions.clear();
            socket.close();
        },
    };
}
