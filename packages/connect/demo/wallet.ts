import { SingleKey } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import { generateSecretKey } from "nostr-tools/pure";
import {
    answerPairing,
    ConnectError,
    hostEmbedded,
    parsePairing,
    parseBrowse,
    relayBus,
    unwrapWebLink,
    walletLink,
    type WalletOptions,
    type Approval,
    type Payment,
    type Peer,
} from "../src/index.js";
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
        notice("Expected an arkade+walletauth pairing link.");
    }
};

const journal = new Map<string, Payment & { receipt: string }>();
const entry = (peer: Peer, { id }: Payment) =>
    ("origin" in peer ? peer.origin : peer.pubkey) + " " + id;

function fact(label: string, value: string, list = element("facts")) {
    const term = document.createElement("dt");
    term.textContent = label;
    const detail = document.createElement("dd");
    detail.textContent = value;
    list.append(term, detail);
    return detail;
}
function showMessage({ message, wallet }: Extract<Approval, { method: "ark_sign_message" }>) {
    element("title").textContent = "Sign a message?";
    if (message.label) fact("App label · unsigned", message.label);
    fact("Signing domain", wallet.prefix!);
    for (const { name, size, type, value, display } of message.fields) {
        const width = size === 1 ? "1 byte" : size + " bytes";
        const encoding = type === "uint" ? "little-endian integer" : "hex";
        const detail = fact(name + " · " + width + " · " + encoding, value);
        if (type !== "bytes" || size !== 32) continue;
        const matches = value === wallet.payoutProgram;
        if (!matches && display?.format !== "program") continue;
        const check = document.createElement("span");
        check.className = matches ? "payout-match" : "payout-difference";
        check.textContent = matches
            ? "Matches your payout program"
            : "Different from your payout program";
        detail.append(check);
    }
    element("byte-count").textContent =
        "Inspect " + message.preimage.length / 2 + " bytes and digest";
    element("preimage").textContent = message.preimage;
    element("digest").textContent = message.digest;
}
function recordPayment(amount: number, recipient: string, receipt: string) {
    const receipts = element("receipts");
    const entry = document.createElement("details");
    const line = document.createElement("summary");
    line.textContent =
        amount.toLocaleString("en-US") + " sats sent · " + new Date().toLocaleTimeString();
    const facts = document.createElement("dl");
    fact("Recipient", recipient, facts);
    fact("Simulated receipt", receipt, facts);
    fact("Balance after payment", available.toLocaleString("en-US") + " sats", facts);
    entry.append(line, facts);
    receipts.prepend(entry);
    element("payment-note").textContent =
        "Open a payment to check its receipt. Reloading this wallet clears the list.";
    notice("Payment recorded in this wallet.");
}
function granted(name: string, compare: boolean) {
    element("payments").hidden = false;
    element("heading").textContent = "Access granted to " + name;
    element("hint").textContent = compare
        ? "Compare the full payout address in both tabs before continuing. Revoke access if they differ."
        : "Review every request here. Revoke access to block new requests.";
    element("revoke").hidden = false;
    element<HTMLDetailsElement>("payout").open = true;
}
function ended(heading: string) {
    element("revoke").hidden = true;
    element("heading").textContent = heading;
    element("hint").textContent = "Reload to start a new demo wallet.";
    notice("");
}
function approve(request: Approval, signal: AbortSignal) {
    if (request.method === "ark_pay") {
        const { payment, peer } = request;
        const paid = journal.get(entry(peer, payment));
        if (paid && (paid.address !== payment.address || paid.amount !== payment.amount))
            throw new Error("Another payment has this id");
        if (paid) return Promise.resolve(true);
        if (payment.amount > available) {
            const message = "Not enough simulated sats. No payment was sent.";
            notice(message);
            throw new ConnectError("INSUFFICIENT_BALANCE", message);
        }
    }
    element("idle").hidden = true;
    element("approval").hidden = false;
    element("facts").replaceChildren();
    const signing = element<HTMLDetailsElement>("signing-details");
    signing.open = false;
    signing.hidden = element("signing-note").hidden = request.method !== "ark_sign_message";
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
            if (request.prefixOwners.length)
                fact("Also signed for", request.prefixOwners.join(", "));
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
            if (request.payment.label) fact("App label · unverified", request.payment.label);
            fact(
                "Wallet calculation",
                "0 fee · " + (available - request.payment.amount) + " sats left",
            );
            break;
        case "ark_sign_message":
            showMessage(request);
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
                if ("origin" in peer) granted(grant.name, false);
                else {
                    element("heading").textContent = "Waiting for the relay";
                    element("hint").textContent = "Keep this tab open while the wallet connects.";
                    notice("");
                }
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
    async pay(payment, { peer }) {
        const paid = journal.get(entry(peer, payment));
        if (paid) return paid.receipt;
        const { amount, address } = payment;
        const receipt = hex.encode(crypto.getRandomValues(new Uint8Array(32)));
        journal.set(entry(peer, payment), { ...payment, receipt });
        available -= amount;
        display();
        recordPayment(amount, address, receipt);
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
        const { relays, name } = parsePairing(link);
        if (relays.length !== 1 || relays[0] !== relay)
            throw new Error("Only the local demo relay is allowed.");
        const bus = relayBus([relay], {
            onState(online) {
                element("mode").textContent = online ? "Local relay" : "Relay offline · Retrying…";
            },
        });
        try {
            const handle = await answerPairing(bus, generateSecretKey(), link, options, {
                onLogout: () => ended(name + " ended the connection"),
            });
            return { ...handle, name };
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
        ended("Access revoked");
    };
    if ("name" in handle) granted(handle.name, true);
} catch (error) {
    element("heading").textContent = "Connection closed";
    element("hint").textContent = document.body.classList.contains("solo")
        ? "Choose Cancel pairing in Skyvault, then start a fresh connection."
        : "Start a fresh connection from Skyvault.";
    notice(error instanceof Error ? error.message : "Pairing failed");
}
