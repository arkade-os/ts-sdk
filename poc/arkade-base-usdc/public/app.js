const $ = (id) => document.getElementById(id);

const usdc = (atomic) => {
    const value = BigInt(atomic);
    const whole = value / 1_000_000n;
    const frac = (value % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
    return frac ? `${whole}.${frac}` : whole.toString();
};

const when = (seconds) => new Date(seconds * 1000).toLocaleString();

const statusLabel = (status) => {
    switch (status) {
        case "quoted":
            return "quoted";
        case "paying":
            return "paying invoice";
        case "invoice_paid":
            return "invoice paid";
        case "delivered":
            return "USDC delivered";
        case "failed":
            return "failed";
        case "refunded":
            return "refunded";
        default:
            return status ?? "idle";
    }
};

let latest;

async function api(path, options) {
    const response = await fetch(path, options);
    const body = await response.json();
    if (!response.ok) throw new Error(body.error ?? "request failed");
    return body;
}

function render(state) {
    latest = state;
    $("address").textContent = state.address;
    $("balance").textContent =
        `${state.balance.available} sats available · ${state.balance.total} sats offchain · ${state.balance.boarding} sats boarding`;

    $("key-section").classList.toggle("hidden", state.breezConfigured);
    const banner = $("banner");
    const notes = [];
    if (!state.breezConfigured) notes.push("Breez API key is missing.");
    if (state.markets?.error) notes.push(`Lightning market: ${state.markets.error}`);
    else if (state.markets && state.markets.lightning === 0) {
        notes.push("No Lightning solver markets discovered yet.");
    }
    banner.textContent = notes.join(" ");
    banner.classList.toggle("hidden", notes.length === 0);

    const order = state.order;
    $("quote-section").classList.toggle("hidden", !order);
    if (!order) {
        $("status").textContent = "idle";
        return;
    }

    $("q-sats").textContent = order.inputSats;
    $("q-invoice-sats").textContent = order.invoiceSats;
    $("q-expected").textContent = `${usdc(order.expectedUsdc)} USDC`;
    $("q-min").textContent = `${usdc(order.minUsdc)} USDC`;
    $("q-fee").textContent =
        order.feeAsset === "USDC"
            ? `${usdc(order.feeAmount)} USDC`
            : `${order.feeAmount} ${order.feeAsset}`;
    $("q-swap-fee").textContent = order.swapFeeSats ? `${order.swapFeeSats} sats` : "unavailable";
    $("q-wallet").textContent = order.walletSpendSats ? `${order.walletSpendSats} sats` : "unavailable";
    $("q-price-exp").textContent = when(order.priceExpiresAt);
    $("q-invoice-exp").textContent = when(order.invoiceExpiresAt);
    $("q-bridge").textContent = order.orderId ?? order.bridgeId;
    $("q-hash").textContent = order.paymentHash;
    $("confirm-sats").textContent = order.walletSpendSats ?? order.invoiceSats;
    $("confirm-usdc").textContent = usdc(order.minUsdc);

    $("status").textContent = statusLabel(order.status);
    $("order-id").textContent = order.orderId ?? order.bridgeId;
    $("base-tx").textContent = order.baseTxHash ?? "—";
    $("received").textContent = order.receivedUsdc ? `${usdc(order.receivedUsdc)} USDC` : "—";
    $("detail").textContent = order.error ?? (order.payStarted ? "payment started; reload will not pay again" : "—");

    const payable = order.status === "quoted" && !order.payStarted;
    $("pay").disabled = !payable;
    $("confirm").disabled = !payable;
}

async function refresh() {
    render(await api("/api/state"));
}

$("key-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
        await api("/api/breez-key", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ apiKey: $("api-key").value }),
        });
        $("api-key").value = "";
        await refresh();
    } catch (error) {
        $("banner").textContent = error.message;
        $("banner").classList.remove("hidden");
    }
});

$("quote-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
        await api("/api/quote", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                recipient: $("recipient").value,
                amountSats: $("amount").value,
                refundDestination: $("refund").value,
            }),
        });
        await refresh();
    } catch (error) {
        $("banner").textContent = error.message;
        $("banner").classList.remove("hidden");
    }
});

$("pay-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const order = latest?.order;
    if (!order) return;
    if ($("confirm").value.trim() !== "YES") {
        $("banner").textContent = "Type YES to confirm the exact sats and minimum USDC.";
        $("banner").classList.remove("hidden");
        return;
    }
    try {
        await api("/api/pay", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                confirm: "yes",
                paymentHash: order.paymentHash,
                invoiceSats: order.invoiceSats,
                recipient: order.recipient,
                refundDestination: order.refundDestination,
                minUsdc: order.minUsdc,
                token: order.token,
                chain: order.chain,
            }),
        });
        $("confirm").value = "";
        await refresh();
    } catch (error) {
        $("banner").textContent = error.message;
        $("banner").classList.remove("hidden");
    }
});

refresh().catch((error) => {
    $("banner").textContent = error.message;
    $("banner").classList.remove("hidden");
});
setInterval(() => {
    refresh().catch(() => undefined);
}, 4000);
