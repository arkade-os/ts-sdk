import { type ConnectParams, parseConnect, point } from "./protocol.js";

export interface Pairing extends ConnectParams {
    pubkey: string;
    state: string;
    relays: string[];
}

const webScheme = "web+arkade:";
const maxLink = 8192;
const loopback = /^(localhost|127\.0\.0\.1)(:\d+)?$/;

function checkUri(value: string) {
    if (typeof value !== "string" || value.length > maxLink || /[^\x21-\x7e]/.test(value)) {
        throw new Error("Invalid Arkade URI");
    }
}

function target(wallet?: string): string {
    if (wallet === undefined) return "";
    if (typeof wallet !== "string" || !/^[a-z0-9]+$/.test(wallet)) {
        throw new Error("Invalid wallet name");
    }
    return "+" + wallet;
}

function endpoint(value: string, scheme: "http" | "ws"): URL {
    // URL alone normalizes extra slashes, backslashes, credentials and abbreviated IPv4.
    const match = /^(https?|wss?):\/\/([^/?#]+)/.exec(value);
    if (
        typeof value !== "string" ||
        value.length > maxLink ||
        !match ||
        /[\s\\\u0000-\u001f\u007f]/.test(value) ||
        /[@%]/.test(match[2]) ||
        !(match[1] === scheme + "s" || (match[1] === scheme && loopback.test(match[2])))
    ) {
        throw new Error("Invalid Arkade Connect endpoint");
    }
    return new URL(value);
}

function validate({ pubkey, state, relays, ...params }: Pairing): Pairing {
    point(pubkey);
    if (typeof state !== "string" || !/^(?:[0-9a-f]{2}){16,64}$/.test(state)) {
        throw new Error("Invalid pairing state");
    }
    if (!Array.isArray(relays) || !relays.length || relays.length > 8) {
        throw new Error("Expected one to eight relays");
    }
    const urls = Array.from(relays, (relay) => {
        const url = endpoint(relay, "ws");
        if (relay.includes("#")) throw new Error("Invalid relay URL");
        return url.href;
    });
    if (new Set(urls).size !== relays.length) throw new Error("Duplicate relay");
    return { pubkey, state, relays, ...parseConnect(params) };
}

/** Build the public URI with a fresh app communication pubkey and random state. */
export function pairingLink(pairing: Pairing, wallet?: string): string {
    const { pubkey, state, relays, name, request_methods, expires_at, metadata } =
        validate(pairing);
    const query = new URLSearchParams({ state, name, request_methods: request_methods.join(" ") });
    for (const relay of relays) query.append("relay", relay);
    if (expires_at !== undefined) query.set("expires_at", String(expires_at));
    query.set("metadata", JSON.stringify(metadata));
    const params = query.toString().replaceAll("+", "%20");
    const link = `arkade+walletauth${target(wallet)}://${pubkey}?${params}`;
    if (link.length > maxLink) throw new Error("Pairing link too long");
    return link;
}

const parameters = new Set(["state", "relay", "name", "request_methods", "expires_at", "metadata"]);

/** Reject unimplemented NWC-08 options, in particular limits a wallet cannot enforce. */
export function parsePairing(link: string): Pairing {
    checkUri(link);
    const match = /^arkade\+walletauth(?:\+[a-z0-9]+)?:\/\/([0-9a-f]{64})\?([^#?]+)$/.exec(link);
    if (!match) throw new Error("Invalid pairing link");
    decodeURIComponent(match[2]); // URLSearchParams silently replaces invalid UTF-8.
    const query = new URLSearchParams(match[2]);
    for (const key of new Set(query.keys())) {
        if (!parameters.has(key) || (key !== "relay" && query.getAll(key).length !== 1)) {
            throw new Error("Unsupported or duplicate pairing parameter");
        }
    }
    const expiry = query.get("expires_at");
    if (expiry !== null && !/^[1-9]\d{0,15}$/.test(expiry)) throw new Error("Invalid expiry");
    return validate({
        pubkey: match[1],
        state: query.get("state") ?? "",
        relays: query.getAll("relay"),
        name: query.get("name") ?? "",
        request_methods: query.get("request_methods")?.split(" ") ?? [],
        ...(expiry === null ? {} : { expires_at: Number(expiry) }),
        metadata: JSON.parse(query.get("metadata") ?? "null"),
    });
}

export function browseLink(url: string, wallet?: string): string {
    const page = endpoint(url, "http");
    const link = page.href.replace(page.protocol, `arkade+browse${target(wallet)}:`);
    if (parseBrowse(link) !== page.href) throw new Error("Browse link changes page protocol");
    return link;
}

/** Open over HTTPS. Only literal localhost and 127.0.0.1 use HTTP for local development. */
export function parseBrowse(link: string): string {
    checkUri(link);
    const match = /^arkade\+browse(?:\+[a-z0-9]+)?:\/\/([^/?#]+)/.exec(link);
    if (!match) throw new Error("Invalid browse link");
    const protocol = loopback.test(match[1]) ? "http:" : "https:";
    return endpoint(protocol + link.slice(link.indexOf(":") + 1), "http").href;
}

function checked(link: string): string {
    if (link.startsWith("arkade+browse")) parseBrowse(link);
    else parsePairing(link);
    return link;
}

export function webLink(link: string): string {
    return webScheme + encodeURIComponent(checked(link));
}

export function walletLink(link: string, template: string): string {
    const url = endpoint(template, "http");
    if (url.search !== "?uri=%s" || template.indexOf("%s") !== template.length - 2) {
        throw new Error("Expected a wallet handler ending in ?uri=%s");
    }
    return template.replace("%s", encodeURIComponent(webLink(link)));
}

/** Pass the value returned by searchParams.get("uri"), already decoded once by the browser. */
export function unwrapWebLink(link: string): string {
    if (!link.startsWith(webScheme) || link.length > 3 * maxLink + webScheme.length) {
        throw new Error("Invalid web handler link");
    }
    const raw = decodeURIComponent(link.slice(webScheme.length));
    if (webLink(raw) !== link) throw new Error("Malformed web handler encoding");
    return raw;
}
