import { SingleKey } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import { generateSecretKey } from "nostr-tools/pure";
import {
    approvePairing,
    ConnectError,
    hostEmbedded,
    parsePairing,
    parseBrowse,
    relayBus,
    servePairing,
    unwrapWebLink,
    walletLink,
    type WalletBinding,
    type WalletOptions,
    type Approval,
    type Payment,
    type Peer,
} from "../src/index.js";
import { demoReturnPolicy } from "./covenant.js";
import { element, app, relay, operatorPubkey, address, showDetails, notice } from "./common.js";

/** What a paired wallet needs after a reload. A real wallet encrypts it. */
const saved: {
    signer: string;
    service: string;
    payments: (Payment & { peer: string; receipt: string; at: string })[];
    /** By app and payment id. */
    refused: Record<string, { code: string; message: string }>;
    answered: Record<string, number>;
    binding?: WalletBinding;
    announced?: boolean;
    ended?: string;
} = JSON.parse(sessionStorage.getItem(location.search) ?? "null") ?? {
    signer: hex.encode(generateSecretKey()),
    service: hex.encode(generateSecretKey()),
    payments: [],
    refused: {},
    answered: {},
};
function save() {
    if (saved.binding) sessionStorage.setItem(location.search, JSON.stringify(saved));
}

const signer = SingleKey.fromHex(saved.signer);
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

const nameOf = (peer: Peer) => ("origin" in peer ? peer.origin : peer.pubkey);
const paid = (peer: Peer, { id }: Payment) =>
    saved.payments.find((payment) => payment.id === id && payment.peer === nameOf(peer));
/** The app takes this as final, but an older request for the same payment can still arrive. */
function refuse(peer: Peer, { id }: Payment, code: string, message: string) {
    saved.refused[nameOf(peer) + id] = { code, message };
    save();
    return new ConnectError(code, message);
}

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
function showPayment({ amount, address, receipt, at }: (typeof saved.payments)[number]) {
    available -= amount;
    display();
    const receipts = element("receipts");
    const entry = document.createElement("details");
    const line = document.createElement("summary");
    line.textContent = amount.toLocaleString("en-US") + " sats sent · " + at;
    const facts = document.createElement("dl");
    fact("Recipient", address, facts);
    fact("Simulated receipt", receipt, facts);
    fact("Balance after payment", available.toLocaleString("en-US") + " sats", facts);
    entry.append(line, facts);
    receipts.prepend(entry);
    element("payment-note").textContent = "Open a payment to check its receipt.";
}
saved.payments.forEach(showPayment);
function granted(name: string, compare: boolean) {
    element("payments").hidden = false;
    element("heading").textContent = "Access granted to " + name;
    element("hint").textContent = compare
        ? "Compare the full payout address in both tabs before continuing. Revoke access if they differ."
        : "Review every request here. Revoke access to block new requests.";
    element("revoke").hidden = false;
    element<HTMLDetailsElement>("payout").open = true;
}
const paired = () => document.body.classList.contains("solo");
function ended(heading: string) {
    saved.ended = heading;
    save();
    element("revoke").hidden = true;
    element("heading").textContent = heading;
    element("hint").textContent = paired()
        ? "Start a fresh connection from Skyvault."
        : "Reload to start a new demo wallet.";
    notice("");
}
function approve(request: Approval, signal: AbortSignal) {
    if (request.method === "ark_pay") {
        const { payment, peer } = request;
        const earlier = paid(peer, payment);
        if (earlier && (earlier.address !== payment.address || earlier.amount !== payment.amount))
            throw new Error("Another payment has this id");
        if (earlier) return Promise.resolve(true);
        const refused = saved.refused[nameOf(peer) + payment.id];
        if (refused) throw new ConnectError(refused.code, refused.message);
        if (payment.amount > available) {
            const message = "Not enough simulated sats. No payment was sent.";
            notice(message);
            throw refuse(peer, payment, "INSUFFICIENT_BALANCE", message);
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
        element("reject").onclick = () => {
            if (request.method === "ark_pay")
                refuse(peer, request.payment, "USER_REJECTED", "Request declined");
            cancel();
        };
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
        const earlier = paid(peer, payment);
        if (earlier) return earlier.receipt;
        const receipt = hex.encode(crypto.getRandomValues(new Uint8Array(32)));
        const at = new Date().toLocaleTimeString();
        const entry = { ...payment, peer: nameOf(peer), receipt, at };
        saved.payments.push(entry);
        save();
        showPayment(entry);
        notice("Payment recorded in this wallet.");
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
        if (saved.ended) return void ended(saved.ended);
        const { relays, name } = parsePairing(link);
        if (relays.length !== 1 || relays[0] !== relay)
            throw new Error("Only the local demo relay is allowed.");
        saved.binding ??= await approvePairing(link, options);
        save();
        const bus = relayBus([relay], {
            onState(online) {
                element("mode").textContent = online ? "Local relay" : "Relay offline · Retrying…";
            },
        });
        try {
            const handle = await servePairing(
                bus,
                hex.decode(saved.service),
                saved.binding,
                options,
                {
                    announce: !saved.announced,
                    isAnswered: (id) => id in saved.answered,
                    onAnswer(id, expiresAtMs) {
                        const { answered } = saved;
                        for (const old in answered)
                            if (answered[old] <= Date.now()) delete answered[old];
                        answered[id] = expiresAtMs;
                        save();
                    },
                    onLogout: () => ended(name + " ended the connection"),
                },
            );
            saved.announced = true;
            save();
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
        handle?.revoke();
        ended("Access revoked");
    };
    if (handle && "name" in handle) granted(handle.name, true);
} catch (error) {
    element("heading").textContent = "Connection closed";
    element("hint").textContent = paired()
        ? "Reload to try again, or choose Cancel pairing in Skyvault and start a fresh connection."
        : "Start a fresh connection from Skyvault.";
    notice(error instanceof Error ? error.message : "Pairing failed");
}
