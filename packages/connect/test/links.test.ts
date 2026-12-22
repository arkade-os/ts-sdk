import { describe, expect, it } from "vitest";
import {
    browseLink,
    type Pairing,
    pairingLink,
    parseBrowse,
    parsePairing,
    unwrapWebLink,
    walletLink,
    webLink,
} from "../src/links.js";

const pairing: Pairing = {
    pubkey: "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
    state: "32".repeat(16),
    relays: ["ws://127.0.0.1:4175/", "wss://relay.example/v1"],
    name: "Heroes & Friends +1",
    request_methods: ["get_info", "get_balance", "ark_sign_message"],
    metadata: {
        arkade: {
            network: "mutinynet",
            operatorPubkey: "c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5",
            url: "https://heroes.example",
            prefix: "arkade-heroes",
            nonce: "0f".repeat(16),
        },
    },
};

const template = "https://wallet.example/link?uri=%s";

describe("pairing", () => {
    it("round-trips an Arkade-specific NWC-08 URI through a web wallet", () => {
        const request = {
            ...pairing,
            expires_at: Math.floor(Date.now() / 1000) + 600,
            returnTo: "https://heroes.example/play?level=2#top",
        };
        const link = pairingLink(request, "wallet1");
        expect(link).toContain("arkade+walletauth+wallet1://" + pairing.pubkey + "?");
        expect(link).toContain("request_methods=get_info%20get_balance%20ark_sign_message");
        const uri = new URL(walletLink(link, template)).searchParams.get("uri")!;
        expect(parsePairing(unwrapWebLink(uri))).toEqual(request);
        const { hash, search } = new URL(walletLink(link, "https://wallet.example/#%s"));
        expect(search).toBe("");
        expect(unwrapWebLink(decodeURIComponent(hash.slice(1)))).toBe(link);
    });

    it("ignores options that a wallet does not have to enforce", () => {
        const arkade = { ...pairing.metadata.arkade, future: 1 };
        const metadata = encodeURIComponent(JSON.stringify({ arkade, other: {} }));
        const link =
            pairingLink(pairing).replace(/metadata=[^&]+/, "metadata=" + metadata) +
            "&isolated=true&icon=x&icon=y&notification_types=payment_sent&optional_request_methods=x";
        expect(parsePairing(link)).toEqual(pairing);
        for (const uri of ["heroes://back", "http://example.org", "javascript:alert(1)"]) {
            const back = "&return_to=" + encodeURIComponent(uri);
            expect(parsePairing(link + back).returnTo).toBeUndefined();
            expect(() => pairingLink({ ...pairing, returnTo: uri })).toThrow();
        }
    });

    it("gives each link a fresh nonce and refuses a link without one", () => {
        const { nonce: _, ...arkade } = pairing.metadata.arkade;
        const fresh = () => parsePairing(pairingLink({ ...pairing, metadata: { arkade } }));
        expect(fresh().metadata.arkade.nonce).toMatch(/^[0-9a-f]{32}$/);
        expect(fresh()).not.toEqual(fresh());
        for (const nonce of [undefined, "0F".repeat(16), "0f"]) {
            const metadata = encodeURIComponent(JSON.stringify({ arkade: { ...arkade, nonce } }));
            const link = pairingLink(pairing).replace(/metadata=[^&]+/, "metadata=" + metadata);
            expect(() => parsePairing(link)).toThrow("nonce");
        }
    });

    it("returns the relay address that is used, without hidden characters", () => {
        const relays = ["wss://relay.example/\u202eback", "wss://r\u0435lay.example"];
        expect(parsePairing(pairingLink({ ...pairing, relays })).relays).toEqual([
            "wss://relay.example/%E2%80%AEback",
            "wss://xn--rlay-v4d.example/",
        ]);
    });

    it("refuses spending limits and ambiguous fields", () => {
        const link = pairingLink(pairing);
        for (const extra of [
            "max_amount=1",
            "renewal_period=daily",
            "return_to=https://a.example&return_to=https://b.example",
            "s%74ate=" + pairing.state,
            "metadata=%7B%7D",
            "relay=wss://relay.example/v1",
            "expires_at=1e12",
        ]) {
            expect(() => parsePairing(link + "&" + extra)).toThrow();
        }
    });

    it("requires a fresh-state format, an app public key, scopes and metadata", () => {
        const link = pairingLink(pairing);
        for (const invalid of [
            link.replace(pairing.state, "ff"),
            link.replace(pairing.pubkey, "ff".repeat(32)),
            link.replace(/&request_methods=[^&]+/, ""),
            link.replace(/&metadata=[^&]+/, ""),
            link.replace("ark_sign_message", "unknown"),
            link.replace("walletauth", "walletauth+Bad-Name"),
            link + "#fragment",
        ]) {
            expect(() => parsePairing(invalid)).toThrow();
        }
    });

    it("accepts only secure or local relays without credentials or fragments", () => {
        for (const relay of [
            "ws://example.org",
            "wss://a@b",
            "ws://127.1",
            "wss://relay/#x",
            "https://relay",
        ]) {
            expect(() => pairingLink({ ...pairing, relays: [relay] })).toThrow();
        }
    });
});

describe("browse links", () => {
    it("keeps the query and fragment intact through both layers of the carrier vector", () => {
        const page = "https://heroes.mutinynet.arkade.sh/heroes?q=a%26b#top";
        const link = browseLink(page);
        expect(link).toBe("arkade+browse://heroes.mutinynet.arkade.sh/heroes?q=a%26b#top");
        expect(webLink(link)).toBe(
            "web+arkade:arkade%2Bbrowse%3A%2F%2Fheroes.mutinynet.arkade.sh%2Fheroes%3Fq%3Da%2526b%23top",
        );
        const wallet = walletLink(link, template);
        expect(wallet).toBe(
            "https://wallet.example/link?uri=web%2Barkade%3Aarkade%252Bbrowse%253A%252F%252Fheroes.mutinynet.arkade.sh%252Fheroes%253Fq%253Da%252526b%2523top",
        );
        const uri = new URL(wallet).searchParams.get("uri")!;
        expect(parseBrowse(unwrapWebLink(uri))).toBe(page);
    });

    it("round-trips the development wallet without downgrading other origins", () => {
        const page = "http://localhost:4174/app";
        expect(parseBrowse(browseLink(page, "dev"))).toBe(page);
        expect(parseBrowse("arkade+browse://localhost.example")).toBe("https://localhost.example/");
        expect(() => browseLink("http://example.org")).toThrow();
        expect(() => browseLink("https://localhost")).toThrow();
    });

    it("refuses ambiguous authorities, incorrect escaping and foreign schemes", () => {
        for (const host of [
            "user@example.org",
            "@example.org",
            "/other",
            "example.org\\@other",
            "localhost\n",
            "%65xample.org",
        ]) {
            expect(() => parseBrowse("arkade+browse://" + host)).toThrow();
        }
        const link = browseLink("https://heroes.example/");
        expect(() => walletLink(link, "http://wallet.example/link?uri=%s")).toThrow();
        for (const invalid of ["&uri=%s", "#%s"])
            expect(() => walletLink(link, template + invalid)).toThrow();
        expect(() => unwrapWebLink("web+arkade:" + link)).toThrow();
        expect(() => unwrapWebLink("web+arkade:javascript%3Aalert(1)")).toThrow();
    });
});
