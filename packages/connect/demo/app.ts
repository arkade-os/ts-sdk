import { hex } from "@scure/base";
import { getPublicKey, generateSecretKey } from "nostr-tools/pure";
import QRCode from "qrcode";
import {
    pairingLink,
    parsePairing,
    connectEmbedded,
    pairWallet,
    resumeRelay,
    walletLink,
    browseLink,
    type Connection,
    type ConnectParams,
    type RelayBinding,
    ConnectError,
    isSettled,
    relayBus,
} from "../src/index.js";
import { buildDemoReturn, completeDemoReturn } from "./covenant.js";
import {
    element,
    notice,
    showDetails,
    operatorPubkey,
    app,
    wallet,
    address,
    relay,
} from "./common.js";

const embedded = window.parent !== window;
const handler = wallet + "/link?uri=%s";
const browse = element<HTMLAnchorElement>("browse");
browse.hidden = embedded;
browse.href = walletLink(browseLink(app), handler);
element("mode").textContent = embedded ? "Wallet frame" : "Relay pairing";
function request(): ConnectParams {
    return {
        name: "Skyvault",
        request_methods: ["get_info", "get_balance", "ark_sign_message", "ark_pay", "ark_sign_tx"],
        expires_at: Math.floor(Date.now() / 1000) + 1800,
        metadata: {
            arkade: {
                network: "regtest",
                operatorPubkey,
                prefix: "skyvault-v1",
                url: app,
                keyMode: "wallet",
            },
        },
    };
}
function page(id: string) {
    for (const name of ["start", "reconnect", "pairing", "confirm", "actions"])
        element(name).hidden = name !== id;
}
let connection: Connection | undefined;
/** Names the connection behind a relay. */
let appKey: string | undefined;
let bus: ReturnType<typeof relayBus> | undefined;
const storage = "skyvault.connection";
const gliderPrice = 250;
let availableSats: number | undefined;
/** A purchase without a final answer. Another connection would pay for it again. */
let purchase: { id: string; at: string; appKey?: string } | null = embedded
    ? null
    : JSON.parse(sessionStorage.getItem("skyvault.purchase") ?? "null");
function savePurchase(value: typeof purchase) {
    purchase = value;
    if (!embedded) sessionStorage.setItem("skyvault.purchase", JSON.stringify(value));
}
function showBalance(value: number | string) {
    availableSats = typeof value === "number" ? value : undefined;
    element("total").textContent =
        typeof value === "number" ? value.toLocaleString("en-US") + " sats" : value;
}
function renderPurchase() {
    const canBuy = availableSats !== undefined && availableSats >= gliderPrice;
    element("pay").hidden = purchase !== null || !canBuy;
    const hint = element("glider-hint");
    hint.hidden = purchase !== null || canBuy;
    hint.textContent =
        availableSats === undefined
            ? "Refresh your balance to check if you can buy a glider."
            : "A glider costs " + gliderPrice + " sats. You can still sign a pass or return.";
    element("check-payment").hidden = purchase === null;
    element("again").hidden = !connection || purchase?.appKey !== appKey;
    element("purchase-time").textContent = purchase?.at ?? "";
}
function closeTransport() {
    connection?.close();
    connection = undefined;
    bus?.close();
    bus = undefined;
}
function disconnect() {
    if (!embedded) sessionStorage.removeItem(storage);
    closeTransport();
    page("start");
    element("details").hidden = true;
}
function relayUnavailable(error: unknown) {
    return error instanceof DOMException && ["NetworkError", "TimeoutError"].includes(error.name);
}
function action(id: string, run: () => Promise<void>) {
    element(id).onclick = async () => {
        const buttons = document.querySelectorAll<HTMLButtonElement>(
            "#actions button,#connect,#retry,#again",
        );
        for (const b of buttons) b.disabled = true;
        notice("Waiting for the wallet…");
        try {
            await run();
        } catch (error) {
            const ended = error instanceof ConnectError && error.code === "UNAUTHORIZED";
            if (connection && !embedded && relayUnavailable(error)) {
                closeTransport();
                page("reconnect");
            } else if (!connection || ended) disconnect();
            const paying = id === "pay" || id === "again";
            // Only `again` can follow a request that the wallet has paid.
            if (paying && (isSettled(error) || (ended && id === "pay"))) savePurchase(null);
            if (error instanceof ConnectError && error.code === "INSUFFICIENT_BALANCE")
                showBalance("Balance changed");
            if (paying && purchase) {
                showBalance("Balance unconfirmed");
                notice("Payment outcome unknown. Ask the wallet again.");
            } else notice(error instanceof Error ? error.message : "No wallet reply.");
        } finally {
            renderPurchase();
            for (const b of buttons) b.disabled = false;
        }
    };
}

const disconnected = "Disconnected. If your wallet still shows Skyvault, revoke it there.";
function forget() {
    if (connection && !embedded) {
        // The wallet can be gone, so the user does not wait for its answer.
        const relays = bus;
        connection
            .logout()
            .catch(() => {})
            .finally(() => relays?.close());
        connection = bus = undefined;
    }
    disconnect();
    notice(disconnected);
}
element("disconnect").onclick = forget;
element("forget").onclick = forget;

async function resume(secret: Uint8Array, link: string, binding: RelayBinding) {
    const stop = new AbortController();
    page("reconnect");
    element("forget").onclick = () => stop.abort(new Error(disconnected));
    try {
        bus = relayBus([relay]);
        return await resumeRelay(bus, secret, link, binding, stop.signal);
    } catch (error) {
        const unavailable =
            relayUnavailable(error) || (error instanceof ConnectError && error.code === "INTERNAL");
        if (!unavailable) throw error;
        // The grant can expire while the relay is unreachable.
        parsePairing(link);
        closeTransport();
        notice("Could not reach your wallet. Your connection is still saved in this tab.");
    } finally {
        element("forget").onclick = forget;
    }
}

async function pair() {
    const pending = JSON.parse(sessionStorage.getItem(storage) ?? "null");
    const secret = pending ? hex.decode(pending.key) : generateSecretKey();
    appKey = getPublicKey(secret);
    if (pending?.binding) return resume(secret, pending.link, pending.binding);
    const startedAt = pending ? pending.startedAt : Date.now();
    const link = pending
        ? pending.link
        : pairingLink({
              ...request(),
              pubkey: appKey,
              state: hex.encode(crypto.getRandomValues(new Uint8Array(16))),
              relays: [relay],
          });
    const abort = new AbortController();
    bus = relayBus([relay]);
    sessionStorage.setItem(storage, JSON.stringify({ key: hex.encode(secret), link, startedAt }));
    element<HTMLImageElement>("qr").src = await QRCode.toDataURL(link, {
        width: 380,
        margin: 2,
    });
    element<HTMLAnchorElement>("open").href = walletLink(link, handler);
    element("copy").onclick = async () => {
        try {
            await navigator.clipboard.writeText(link);
            notice("Pairing link copied.");
        } catch {
            showDetails("Copy the link", link);
        }
    };
    element("cancel").onclick = () => abort.abort(new Error("Pairing cancelled"));
    notice("");
    page("pairing");
    const connected = await pairWallet(
        bus,
        secret,
        link,
        startedAt,
        (info, signal) =>
            new Promise((resolve) => {
                page("confirm");
                element("compare").textContent = info.arkade.payoutAddress;
                element("accept").onclick = () => resolve(true);
                element("decline").onclick = () => resolve(false);
                signal.addEventListener("abort", () => resolve(false), { once: true });
            }),
        abort.signal,
    );
    sessionStorage.setItem(
        storage,
        JSON.stringify({
            key: hex.encode(secret),
            link,
            startedAt,
            binding: connected.binding,
        }),
    );
    return connected;
}

async function refresh() {
    showBalance("Checking balance…");
    try {
        showBalance((await connection!.balance()).available);
    } catch (error) {
        showBalance("Balance unavailable");
        throw error;
    }
}
action("connect", async () => {
    connection = embedded ? await connectEmbedded(wallet, request()) : await pair();
    if (!connection) return;
    page("actions");
    showDetails("Approved wallet and methods", connection.info);
    await refresh();
    notice("Connected. Your wallet reviews each action.");
});
action("refresh", async () => {
    await refresh();
    notice("Balance updated.");
});
action("sign", async () => {
    const result = await connection!.signMessage({
        label: "Sky pass",
        fields: [
            { name: "kind", type: "uint", size: 1, value: "2" },
            {
                name: "program",
                type: "bytes",
                size: 32,
                value: connection!.info.arkade.payoutProgram,
                display: { format: "program" },
            },
        ],
    });
    showDetails("Verified pass signature", result);
    notice("Pass verified. The signature matches the domain and both encoded values.");
    document
        .querySelector(".gem")
        ?.animate(
            [{ transform: "rotateY(0)" }, { transform: "rotateY(360deg)" }],
            matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 700,
        );
});
async function buy() {
    const merchant = address(
        hex.decode("c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5"),
    );
    // Saved before the request: a reload can lose the reply, but not the id to ask again with.
    if (!purchase)
        savePurchase({
            id: hex.encode(crypto.getRandomValues(new Uint8Array(16))),
            at: new Date().toLocaleTimeString(),
            appKey,
        });
    const receipt = await connection!.pay({
        id: purchase!.id,
        amount: gliderPrice,
        address: merchant.encode(),
        label: "Glider",
    });
    savePurchase(null);
    showDetails("Simulated receipt", { receipt });
    const success = "Glider purchased for " + gliderPrice + " simulated sats.";
    notice(success);
    try {
        await refresh();
    } catch {
        notice(success + " Refresh the balance when the wallet is available.");
    }
}
action("pay", buy);
action("again", buy);
element("checked").onclick = () => {
    savePurchase(null);
    renderPurchase();
    if (connection && !connect.disabled) notice("Purchase reminder cleared.");
};
action("refund", async () => {
    const info = connection!.info.arkade;
    const tx = buildDemoReturn(info);
    const result = await connection!.signTransaction(tx);
    const assembled = completeDemoReturn(info, tx, result);
    showDetails("Assembled transaction and checkpoint", { ...assembled, ...result });
    notice("Signature verified. Return assembled locally. Nothing was broadcast.");
});
const connect = element<HTMLButtonElement>("connect");
element("retry").onclick = () => connect.click();
renderPurchase();
connect.disabled = false;
if (!embedded && sessionStorage.getItem(storage)) connect.click();
