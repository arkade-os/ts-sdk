import { hex } from "@scure/base";
import { type ConnectParams, parseConnect, point } from "./protocol.js";

export interface Pairing extends ConnectParams {
    /** The key of the app for this connection only, so it identifies the connection. */
    pubkey: string;
    state: string;
    relays: string[];
    /** The page to open after the pairing. A claim of the app: show its host first. */
    returnTo?: string;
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

function validate({ pubkey, state, relays, returnTo, ...params }: Pairing): Pairing {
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
    if (returnTo !== undefined) returnTo = endpoint(returnTo, "http").href;
    const grant = parseConnect(params);
    if (!grant.metadata.arkade.nonce) throw new Error("Expected a nonce");
    return { pubkey, state, relays: urls, returnTo, ...grant };
}

/** Build the link with a fresh app communication pubkey and random state. It holds no secret key,
 * but anyone who reads it can answer as a wallet. */
export function pairingLink(pairing: Pairing, wallet?: string): string {
    const { arkade } = pairing.metadata;
    const nonce = arkade.nonce ?? hex.encode(crypto.getRandomValues(new Uint8Array(16)));
    const { pubkey, state, relays, returnTo, name, request_methods, expires_at, metadata } =
        validate({ ...pairing, metadata: { arkade: { ...arkade, nonce } } });
    const query = new URLSearchParams({ state, name, request_methods: request_methods.join(" ") });
    for (const relay of relays) query.append("relay", relay);
    if (returnTo !== undefined) query.set("return_to", returnTo);
    if (expires_at !== undefined) query.set("expires_at", String(expires_at));
    query.set("metadata", JSON.stringify(metadata));
    const params = query.toString().replaceAll("+", "%20");
    const link = `arkade+walletauth${target(wallet)}://${pubkey}?${params}`;
    if (link.length > maxLink) throw new Error("Pairing link too long");
    return link;
}

const single = ["state", "name", "request_methods", "expires_at", "metadata", "return_to"];

/** Refuses an expired link and the NWC-08 spending limits, which a wallet must enforce. Ignores
 * other options that it does not know, and a `return_to` that is not a web page. */
export function parsePairing(link: string): Pairing {
    checkUri(link);
    const match = /^arkade\+walletauth(?:\+[a-z0-9]+)?:\/\/([0-9a-f]{64})\?([^#?]+)$/.exec(link);
    if (!match) throw new Error("Invalid pairing link");
    decodeURIComponent(match[2]); // URLSearchParams silently replaces invalid UTF-8.
    const query = new URLSearchParams(match[2]);
    if (query.has("max_amount") || query.has("renewal_period"))
        throw new Error("Spending limits are unsupported");
    if (single.some((key) => query.getAll(key).length > 1))
        throw new Error("Duplicate pairing parameter");
    const expiry = query.get("expires_at");
    if (expiry !== null && !/^[1-9]\d{0,15}$/.test(expiry)) throw new Error("Invalid expiry");
    let returnTo: string | undefined;
    try {
        returnTo = endpoint(query.get("return_to") ?? "", "http").href;
    } catch {
        // Not worth a refusal: the pairing works without it.
    }
    return validate({
        pubkey: match[1],
        state: query.get("state") ?? "",
        relays: query.getAll("relay"),
        returnTo,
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

/** The template ends in `?uri=%s`, or in `#%s` to keep the link away from the wallet's server. */
export function walletLink(link: string, template: string): string {
    const url = endpoint(template, "http");
    if (
        (url.search !== "?uri=%s" && url.hash !== "#%s") ||
        template.indexOf("%s") !== template.length - 2
    ) {
        throw new Error("Expected a wallet handler ending in ?uri=%s or #%s");
    }
    return template.replace("%s", encodeURIComponent(webLink(link)));
}

/** Pass a value decoded once: `searchParams.get("uri")`, or `decodeURIComponent` of the fragment. */
export function unwrapWebLink(link: string): string {
    if (!link.startsWith(webScheme) || link.length > 3 * maxLink + webScheme.length) {
        throw new Error("Invalid web handler link");
    }
    const raw = decodeURIComponent(link.slice(webScheme.length));
    if (webLink(raw) !== link) throw new Error("Malformed web handler encoding");
    return raw;
}
