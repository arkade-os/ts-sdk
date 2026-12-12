import { SingleKey } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import { generateSecretKey } from "nostr-tools/pure";
import {
    answerPairing,
    hostEmbedded,
    parsePairing,
    parseBrowse,
    unwrapWebLink,
    walletLink,
    type WalletOptions,
    type Approval,
} from "../src/index.js";
import { openBus } from "./bus.js";
import { demoReturnPolicy } from "./covenant.js";
import { element, app, relay, operatorPubkey, address, showDetails, notice } from "./common.js";

const signer = SingleKey.fromRandomBytes();
const publicKey = await signer.xOnlyPublicKey();
const payout = address(publicKey);
const payoutAddress = payout.encode();
element("address").textContent = payoutAddress;
let available = 12500;
function display() {
    element("amount").textContent = available.toLocaleString("en-US") + " sats";
}
display();

element("review").onclick = () => {
    const input = element<HTMLTextAreaElement>("link");
    const link = input.value.trim();
    input.value = "";
    try {
        parsePairing(link);
        window.open(
            walletLink(link, location.origin + "/link?uri=%s"),
            "_blank",
            "noopener,noreferrer",
        );
    } catch {
        notice("Expected a public arkade+walletauth pairing link.");
    }
};

function fact(label: string, value: string) {
    const term = document.createElement("dt");
    term.textContent = label;
    const detail = document.createElement("dd");
    detail.textContent = value;
    element("facts").append(term, detail);
}
function approve(request: Approval, signal: AbortSignal) {
    element("idle").hidden = true;
    element("approval").hidden = false;
    element("facts").replaceChildren();
    notice("");
    const { peer, grant, wallet } = request;
    element("source").textContent =
        "origin" in peer
            ? "Verified frame · " + peer.origin
            : "Unverified app claim · " + (grant.metadata.arkade.url ?? "No URL");
    showDetails("Inspect wallet checks", request);
    switch (request.method) {
        case "connect":
            element("title").textContent = "Connect to " + grant.name + "?";
            fact("Access", grant.request_methods.join(", "));
            fact("Signing domain", wallet.prefix ?? "None");
            fact("Key", "Shared wallet key · apps can link this identity");
            fact("Network", grant.metadata.arkade.network + " · operator checked");
            fact(
                "Expires",
                grant.expires_at
                    ? new Date(grant.expires_at * 1000).toLocaleString()
                    : "On revocation",
            );
            break;
        case "ark_pay":
            element("title").textContent = "Pay " + request.payment.amount + " simulated sats?";
            fact("Recipient", request.payment.address);
            fact(
                "Wallet calculation",
                "0 fee · " + (available - request.payment.amount) + " sats left",
            );
            break;
        case "ark_sign_message":
            element("title").textContent = "Sign a message?";
            fact("Signing domain", wallet.prefix!);
            for (const field of request.message.fields) {
                fact(
                    "App label · " + field.name,
                    field.value +
                        (field.value === wallet.payoutProgram ? " (your payout program)" : ""),
                );
            }
            fact("Recomputed digest", request.message.digest);
            break;
        case "ark_sign_tx":
            element("title").textContent = "Sign a return?";
            fact(
                "Checked destination",
                request.transaction.amount.toLocaleString("en-US") + " sats to this wallet",
            );
            fact("Checked contract", request.transaction.codeHash);
            fact("Transaction", "One checkpoint · no other recipient · no broadcast");
    }
    element("approval").scrollIntoView({ block: "nearest" });
    return new Promise<boolean>((resolve) => {
        function settle(ok: boolean) {
            signal.removeEventListener("abort", cancel);
            element("approval").hidden = true;
            element("idle").hidden = false;
            element("approve").onclick = element("reject").onclick = null;
            notice(ok ? "Approved." : "Request declined.");
            if (ok && request.method === "connect") {
                element("heading").textContent = "Connected to " + grant.name;
                element("hint").textContent =
                    "Review every request here. Revoke access to block new requests.";
                element("revoke").hidden = false;
                element<HTMLDetailsElement>("payout").open = true;
            }
            resolve(ok);
        }
        const cancel = () => settle(false);
        element("approve").onclick = () => settle(true);
        element("reject").onclick = cancel;
        signal.addEventListener("abort", cancel, { once: true });
    });
}

const options: WalletOptions = {
    alias: "Demo wallet",
    network: "regtest",
    operatorPubkey,
    payoutAddress,
    signer,
    prefixes: new Map(),
    approve,
    contract: demoReturnPolicy({
        operatorPubkey,
        key: hex.encode(publicKey),
        payoutProgram: hex.encode(payout.vtxoTaprootKey),
    }),
    async balance() {
        return { available, settled: available, preconfirmed: 0, recoverable: 0, assets: [] };
    },
    async pay({ amount }) {
        if (amount > available) throw new Error("Insufficient demo balance");
        const receipt = hex.encode(crypto.getRandomValues(new Uint8Array(32)));
        available -= amount;
        display();
        return receipt;
    },
};
async function start() {
    const uri = new URL(location.href).searchParams.get("uri");
    const link = uri === null ? undefined : unwrapWebLink(uri);
    const frame = element<HTMLIFrameElement>("app");
    if (link?.startsWith("arkade+walletauth")) {
        document.body.classList.add("solo");
        element("mode").textContent = "Local relay";
        element("switch").hidden = true;
        const { relays } = parsePairing(link);
        if (relays.length !== 1 || relays[0] !== relay)
            throw new Error("Only the local demo relay is allowed.");
        const bus = await openBus();
        try {
            return await answerPairing(bus, generateSecretKey(), link, options);
        } catch (error) {
            bus.close();
            throw error;
        }
    }
    const url = link ? parseBrowse(link) : app + "/";
    if (new URL(url).origin !== app) throw new Error("Only the local demo app is allowed.");
    frame.src = url;
    return hostEmbedded(frame, app, options);
}
try {
    const handle = await start();
    element("revoke").onclick = () => {
        handle.revoke();
        element("revoke").hidden = true;
        element("heading").textContent = "Access revoked";
        element("hint").textContent = "Reload to start a new demo wallet.";
        notice("");
    };
} catch (error) {
    element("heading").textContent = "Connection closed";
    element("hint").textContent = "Start a fresh connection from Skyvault.";
    notice(error instanceof Error ? error.message : "Pairing failed");
}
