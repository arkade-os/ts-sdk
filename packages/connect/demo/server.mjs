import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { basename } from "node:path";
import { build } from "esbuild";
import { matchFilter } from "nostr-tools/filter";
import { verifyEvent } from "nostr-tools/pure";
import { WebSocketServer } from "ws";

const host = "127.0.0.1";
const app = "http://127.0.0.1:4173";
const wallet = "http://127.0.0.1:4174";

function relay() {
    const server = new WebSocketServer({
        host,
        port: 4175,
        maxPayload: 100_000,
        verifyClient: ({ origin, req }) =>
            [app, wallet].includes(origin) && req.headers.host === host + ":4175",
    });
    const info = new Map();
    server.on("connection", (peer) => {
        peer.subscriptions = new Map();
        peer.on("error", () => peer.terminate());
        peer.on("message", (data) => {
            try {
                const [op, arg, filter] = JSON.parse(data.toString());
                if (op === "EVENT") {
                    if (![13194, 23194, 23195].includes(arg.kind) || !verifyEvent(arg)) {
                        peer.send(
                            JSON.stringify(["OK", arg.id, false, "invalid: unsupported event"]),
                        );
                        return;
                    }
                    // Pairing can resume after a reload. Encrypted requests and responses are ephemeral.
                    if (arg.kind === 13194) {
                        const previous = info.get(arg.pubkey);
                        if (previous?.created_at > arg.created_at) {
                            peer.send(JSON.stringify(["OK", arg.id, false, "invalid: older info"]));
                            return;
                        }
                        if (!info.has(arg.pubkey) && info.size >= 64)
                            info.delete(info.keys().next().value);
                        info.set(arg.pubkey, arg);
                    }
                    for (const client of server.clients) {
                        for (const [id, f] of client.subscriptions) {
                            if (matchFilter(f, arg))
                                client.send(JSON.stringify(["EVENT", id, arg]));
                        }
                    }
                    peer.send(JSON.stringify(["OK", arg.id, true, ""]));
                } else if (op === "CLOSE") {
                    peer.subscriptions.delete(arg);
                } else if (
                    op === "REQ" &&
                    typeof arg === "string" &&
                    peer.subscriptions.size < 32
                ) {
                    if (
                        !Object.entries(filter).every(([key, value]) =>
                            ["limit", "since", "until"].includes(key)
                                ? Number.isSafeInteger(value)
                                : Array.isArray(value),
                        )
                    )
                        return peer.close();
                    peer.subscriptions.set(arg, filter);
                    for (const event of info.values()) {
                        if (matchFilter(filter, event))
                            peer.send(JSON.stringify(["EVENT", arg, event]));
                    }
                    peer.send(JSON.stringify(["EOSE", arg]));
                }
            } catch {
                peer.close(1007);
            }
        });
    });
    return server;
}

function site(files, name, port) {
    const isWallet = name === "wallet";
    const csp = [
        "default-src 'none'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data:",
        "connect-src ws://127.0.0.1:4175",
        "frame-ancestors " + (isWallet ? "'none'" : wallet),
        "frame-src " + (isWallet ? app : "'none'"),
        "base-uri 'none'",
        "form-action 'none'",
    ].join("; ");
    return createServer((req, res) => {
        const path = req.url.split("?")[0];
        if (path === "/favicon.ico") return res.writeHead(204).end();
        const page =
            path === "/" || (isWallet && path === "/link") || path === "/" + name + ".html";
        const file = page ? name + ".html" : path.slice(1);
        if (
            req.method !== "GET" ||
            req.headers.host !== host + ":" + port ||
            (!page && file !== name + ".js" && file !== "style.css")
        ) {
            return res.writeHead(404).end();
        }
        const mime = page ? "text/html" : file.endsWith(".js") ? "text/javascript" : "text/css";
        res.writeHead(200, {
            "Content-Type": mime + "; charset=utf-8",
            "Content-Security-Policy": csp,
            "Referrer-Policy": "no-referrer",
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
        });
        res.end(files.get(file));
    }).listen(port, host);
}

export async function startDemo() {
    const { outputFiles } = await build({
        absWorkingDir: import.meta.dirname,
        entryPoints: ["app.ts", "wallet.ts"],
        outdir: ".",
        platform: "browser",
        format: "esm",
        bundle: true,
        write: false,
    });
    const files = new Map(outputFiles.map((f) => [basename(f.path), f.contents]));
    for (const file of ["app.html", "wallet.html", "style.css"]) {
        files.set(file, await readFile(new URL(file, import.meta.url)));
    }
    const servers = [];
    async function close() {
        await Promise.all(
            servers.splice(0).map(
                (server) =>
                    new Promise((resolve) => {
                        for (const client of server.clients ?? []) client.terminate();
                        server.close(resolve);
                        server.closeAllConnections?.();
                    }),
            ),
        );
    }
    try {
        for (const start of [
            relay,
            () => site(files, "app", 4173),
            () => site(files, "wallet", 4174),
        ]) {
            const server = start();
            await once(server, "listening");
            servers.push(server);
        }
        return close;
    } catch (error) {
        await close();
        throw error;
    }
}

if (import.meta.main) {
    await startDemo();
    console.log("Arkade Connect demo " + app + "/");
}
