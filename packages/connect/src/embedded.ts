import {
    isRequest,
    isResponse,
    checkOrigin,
    type Handler,
    type Response,
    type Transport,
} from "./protocol.js";

const timeoutMs = 60_000;

type FrameMessage = {
    arkadeConnect: 1;
    id: string | number;
    payload: unknown;
    expiresAtMs?: unknown;
};

function from(
    event: MessageEvent,
    source: Window,
    origin: string,
): event is MessageEvent<FrameMessage> {
    return event.source === source && event.origin === origin && event.data?.arkadeConnect === 1;
}

/** Call from the embedded app with a wallet origin trusted independently of this page's referrer. */
export function embeddedTransport(walletOrigin: string): Transport {
    checkOrigin(walletOrigin);
    const wallet = window.parent;
    if (wallet === window) throw new Error("App must be inside a wallet frame");
    const pending = new Set<(error: unknown) => void>();
    let closed = false;

    return {
        async request(request) {
            if (closed) throw new Error("Frame closed");
            if (!isRequest(request)) throw new TypeError("Invalid request");
            if (pending.size >= 32) throw new Error("Too many pending requests");
            const id = crypto.randomUUID();
            const { method } = request;
            const expiresAtMs = Date.now() + timeoutMs;
            return new Promise<Response>((resolve, reject) => {
                function cleanup() {
                    clearTimeout(timer);
                    window.removeEventListener("message", receive);
                    pending.delete(cancel);
                }
                function cancel(error: unknown) {
                    cleanup();
                    reject(error);
                }
                function receive(event: MessageEvent) {
                    if (!from(event, wallet, walletOrigin) || event.data.id !== id) return;
                    if (!isResponse(event.data.payload, method)) return;
                    cleanup();
                    resolve(event.data.payload);
                }
                const timer = setTimeout(
                    () => cancel(new Error("Wallet request timed out")),
                    expiresAtMs - Date.now(),
                );
                pending.add(cancel);
                window.addEventListener("message", receive);
                try {
                    wallet.postMessage(
                        { arkadeConnect: 1, id, payload: request, expiresAtMs },
                        walletOrigin,
                    );
                } catch (error) {
                    cancel(error);
                }
            });
        },
        close() {
            closed = true;
            for (const cancel of pending) cancel(new Error("Frame closed"));
        },
    };
}

/** Serve the wallet's chosen frame. Stop listening when the app is closed or replaced. */
export function serveEmbedded(
    frame: HTMLIFrameElement,
    appOrigin: string,
    handle: Handler,
): () => void {
    checkOrigin(appOrigin);
    const app = frame.contentWindow;
    if (!app) throw new Error("Attach the app frame before serving it");
    const pending = new Set<string | number>();
    let closed = false;

    async function receive(event: MessageEvent) {
        if (closed || !app || frame.contentWindow !== app || !from(event, app, appOrigin)) return;
        const { id, payload, expiresAtMs } = event.data;
        const now = Date.now();
        if (
            typeof expiresAtMs !== "number" ||
            !Number.isSafeInteger(expiresAtMs) ||
            expiresAtMs <= now
        )
            return;
        if (typeof id === "string" ? !id || id.length > 128 : !Number.isSafeInteger(id)) return;
        if (!isRequest(payload) || pending.has(id) || pending.size >= 32) return;
        pending.add(id);
        let response: Response;
        try {
            response = await handle(payload, Math.min(expiresAtMs, now + timeoutMs));
        } catch {
            response = {
                result_type: payload.method,
                result: null,
                error: { code: "INTERNAL", message: "Wallet request failed" },
            };
        } finally {
            pending.delete(id);
        }
        if (closed || frame.contentWindow !== app) return;
        try {
            app.postMessage({ arkadeConnect: 1, id, payload: response }, appOrigin);
        } catch {
            // The request may have completed even if the frame cannot receive its reply.
        }
    }

    window.addEventListener("message", receive);
    return () => {
        closed = true;
        window.removeEventListener("message", receive);
    };
}
