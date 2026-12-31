import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync, readFileSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { generateMnemonic, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import {
    InMemoryContractRepository,
    InMemoryWalletRepository,
    MnemonicIdentity,
    Wallet,
} from "@arkade-os/sdk";
import { createSwapClient, type Swap, type SwapClient } from "@arkade-os/swap";
import { nodeSwapRepository } from "@arkade-os/swap/node";
import {
    defaultBridgingConfig,
    newBridgingClient,
    type BridgeRoutePair,
    type BridgingClient,
} from "@breeztech/breez-sdk-spark";
import { findRecentUsdcDelivery, verifyUsdcDelivery } from "./base.ts";
import { decodeInvoice, isAmountlessBolt11 } from "./invoice.ts";
import { dataDir, OrderStore, type StoredOrder } from "./store.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DATA = dataDir(ROOT);
const PUBLIC = join(ROOT, "public");
const PORT = Number(process.env.PORT ?? 8787);
const HOST = process.env.HOST ?? "127.0.0.1";
const MAX_SATS = 20_000n;
const MAX_USDC = 15_000_000n;
const SLIPPAGE_BPS = 100;
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const LIGHTNING_REFUND =
    /^(?:[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}|\$[a-z0-9._-]+|lnbc[0-9a-z]+)$/i;

mkdirSync(DATA, { recursive: true, mode: 0o700 });

const json = (value: unknown): string =>
    JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? item.toString() : item));

const readBody = async (req: IncomingMessage): Promise<unknown> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    if (chunks.length === 0) return {};
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
};

const send = (res: ServerResponse, status: number, body: unknown, type = "application/json") => {
    res.writeHead(status, {
        "content-type": type,
        "cache-control": "no-store",
    });
    res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : json(body));
};

const mime: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
};

const secretPath = (name: string) => join(DATA, name);

const readSecretFile = (name: string): string | undefined => {
    const path = secretPath(name);
    if (!existsSync(path)) return undefined;
    const value = readFileSync(path, "utf8").trim();
    return value.length > 0 ? value : undefined;
};

const writeSecretFile = (name: string, value: string) => {
    const path = secretPath(name);
    writeFileSync(path, `${value.trim()}\n`, { mode: 0o600 });
    chmodSync(path, 0o600);
};

const loadOrCreateMnemonic = (): string => {
    const existing = readSecretFile("wallet.mnemonic");
    if (existing) {
        if (!validateMnemonic(existing, wordlist)) {
            throw new Error("Stored wallet mnemonic is invalid");
        }
        return existing;
    }
    const mnemonic = generateMnemonic(wordlist);
    writeSecretFile("wallet.mnemonic", mnemonic);
    return mnemonic;
};

const loadApiKey = (): string | undefined =>
    process.env.BREEZ_API_KEY?.trim() || readSecretFile("breez_api_key");

const routeIdOf = (route: BridgeRoutePair): string =>
    [
        route.provider,
        route.source.chain,
        route.source.asset,
        route.destination.chain,
        route.destination.asset,
        route.destination.contractAddress ?? "",
        route.destination.chainId ?? "",
    ].join(":");

const selectRoute = (routes: BridgeRoutePair[]): BridgeRoutePair => {
    const route = routes.find(
        (item) =>
            item.source.chain === "lightning" &&
            item.source.asset === "BTC" &&
            item.destination.chain === "base" &&
            item.destination.asset === "USDC",
    );
    if (!route) throw new Error("No Lightning BTC → Base USDC route");
    if (
        route.destination.contractAddress &&
        route.destination.contractAddress.toLowerCase() !== BASE_USDC.toLowerCase()
    ) {
        throw new Error("Route USDC contract is not Base USDC");
    }
    return route;
};

const minUsdcOf = (expected: bigint, slippageBps: number): bigint =>
    (expected * BigInt(10_000 - slippageBps)) / 10_000n;

const formatUsdc = (atomic: bigint): string => {
    const whole = atomic / 1_000_000n;
    const frac = (atomic % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
    return frac.length > 0 ? `${whole}.${frac}` : whole.toString();
};

const btcUsd = async (): Promise<number> => {
    const response = await fetch("https://api.coinbase.com/v2/prices/BTC-USD/spot");
    if (!response.ok) throw new Error("Could not fetch BTC-USD price");
    const body = (await response.json()) as { data?: { amount?: string } };
    const price = Number(body.data?.amount);
    if (!Number.isFinite(price) || price <= 0) throw new Error("BTC-USD price is unusable");
    return price;
};

const satsToUsdcAtomic = (sats: bigint, price: number): bigint => {
    const usd = (Number(sats) / 1e8) * price;
    return BigInt(Math.floor(usd * 1_000_000));
};

const publicOrder = (order: StoredOrder) => ({
    id: order.id,
    routeId: order.routeId,
    bridgeId: order.bridgeId,
    orderId: order.orderId,
    recipient: order.recipient,
    refundDestination: order.refundDestination,
    token: order.token,
    chain: order.chain,
    paymentHash: order.paymentHash,
    invoice: order.invoice,
    inputSats: order.inputSats,
    invoiceSats: order.invoiceSats,
    expectedUsdc: order.expectedUsdc,
    minUsdc: order.minUsdc,
    feeAmount: order.feeAmount,
    feeAsset: order.feeAsset,
    priceExpiresAt: order.priceExpiresAt,
    invoiceExpiresAt: order.invoiceExpiresAt,
    swapFeeSats: order.swapFeeSats,
    walletSpendSats: order.walletSpendSats,
    baseTxHash: order.baseTxHash,
    receivedUsdc: order.receivedUsdc,
    status: order.status,
    error: order.error,
    payStarted: order.payStartedAt !== undefined,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
});

class App {
    wallet!: Wallet;
    swap!: SwapClient;
    bridging?: BridgingClient;
    store = new OrderStore(join(DATA, "orders.json"));
    orders: StoredOrder[] = [];
    address = "";
    paying = false;
    lastLogScanAt = 0;
    markets: { count: number; lightning: number; error?: string } = { count: 0, lightning: 0 };

    current(): StoredOrder | undefined {
        return this.orders.at(-1);
    }

    persist() {
        this.store.save(this.orders);
    }

    touch(order: StoredOrder) {
        order.updatedAt = Math.floor(Date.now() / 1000);
        this.persist();
    }

    async boot() {
        const mnemonic = loadOrCreateMnemonic();
        const identity = MnemonicIdentity.fromMnemonic(mnemonic);
        this.wallet = await Wallet.create({
            identity,
            service: { network: "bitcoin" },
            storage: {
                walletRepository: new InMemoryWalletRepository(),
                contractRepository: new InMemoryContractRepository(),
            },
        });
        await this.wallet.restore();
        await this.wallet.getContractManager();
        await this.wallet.notifyIncomingFunds(() => undefined);
        this.address = await this.wallet.getAddress();

        const repository = nodeSwapRepository({
            network: "bitcoin",
            path: join(DATA, "swaps.sqlite"),
        });
        this.swap = createSwapClient({
            wallet: this.wallet,
            repository,
            discovery: { nostr: { relays: ["wss://nostr.arkade.sh"] } },
        });
        await this.swap.ready;
        await this.swap.start();
        try {
            const markets = await this.swap.markets();
            const lightning = markets.filter((market) =>
                market.legs.some((leg) => (leg.asset ?? "").includes("bolt11")),
            );
            this.markets = {
                count: markets.length,
                lightning: lightning.length,
                error:
                    lightning.length === 0
                        ? "No Lightning solver market is currently discoverable"
                        : undefined,
            };
        } catch (error) {
            this.markets = {
                count: 0,
                lightning: 0,
                error: error instanceof Error ? error.message : String(error),
            };
        }

        this.orders = this.store.load();
        await this.ensureBridging();
        void this.resume();
        setInterval(() => void this.refreshWallet(), 8_000);
        setInterval(() => void this.pollBridge(), 5_000);
    }

    async ensureBridging() {
        const apiKey = loadApiKey();
        if (!apiKey) {
            this.bridging = undefined;
            return;
        }
        if (!this.bridging) {
            this.bridging = await newBridgingClient(defaultBridgingConfig(apiKey));
        }
    }

    async refreshWallet() {
        try {
            await this.wallet.getContractManager();
            const boarding = await this.wallet.getBalance();
            if (boarding.boarding.confirmed > 0) {
                await this.wallet.settle();
            }
        } catch {
            // Balance polling stays best-effort; the next UI refresh retries.
        }
    }

    async snapshot() {
        await this.ensureBridging();
        const balance = await this.wallet.getBalance();
        const order = this.current();
        return {
            address: this.address,
            balance: {
                available: balance.available,
                settled: balance.settled,
                preconfirmed: balance.preconfirmed,
                boarding: balance.boarding.total,
                total: balance.settled + balance.preconfirmed,
            },
            breezConfigured: Boolean(loadApiKey()),
            markets: this.markets,
            maxSats: MAX_SATS.toString(),
            order: order ? publicOrder(order) : undefined,
        };
    }

    async quote(input: {
        recipient?: string;
        amountSats?: string;
        refundDestination?: string;
        exactOut?: boolean;
    }) {
        await this.ensureBridging();
        if (!this.bridging) throw new Error("Breez API key is missing");
        if (input.exactOut) {
            throw new Error(
                "Breez does not guarantee exact USDC output. Quote a sats amount and use the minimum USDC.",
            );
        }
        const recipient = input.recipient?.trim() ?? "";
        if (!/^0x[0-9a-fA-F]{40}$/.test(recipient)) {
            throw new Error("Recipient must be a Base 0x address");
        }
        const refundDestination = input.refundDestination?.trim() ?? "";
        if (!LIGHTNING_REFUND.test(refundDestination)) {
            throw new Error(
                "A Lightning refund destination is required: Lightning address, $cashtag, or amountless BOLT11",
            );
        }
        if (refundDestination.toLowerCase().startsWith("lnbc") && !isAmountlessBolt11(refundDestination)) {
            throw new Error("Refund BOLT11 must be amountless");
        }
        const amountSats = BigInt(input.amountSats ?? "0");
        if (amountSats <= 0n) throw new Error("Amount must be a positive sats value");
        if (amountSats > MAX_SATS) {
            throw new Error(`This PoC caps spend at ${MAX_SATS} sats`);
        }

        const { routes } = await this.bridging.getRoutes({ recipient });
        const route = selectRoute(routes);
        const price = await btcUsd();
        let amount: bigint;
        if (route.amountSide === "source") {
            amount = amountSats;
        } else {
            amount = satsToUsdcAtomic(amountSats, price);
            if (amount <= 0n) throw new Error("Converted USDC amount is too small");
            if (amount > MAX_USDC) throw new Error(`This PoC caps delivery at ${formatUsdc(MAX_USDC)} USDC`);
        }

        const created = await this.bridging.createBridge({
            recipient,
            route,
            amount,
            refundAddress: refundDestination,
            feePolicy: "feesExcluded",
            maxSlippageBps: SLIPPAGE_BPS,
        });
        const invoice = created.paymentRequest;
        if (!invoice.toLowerCase().startsWith("lnbc")) {
            throw new Error("Bridge did not return a mainnet BOLT11 invoice");
        }
        const facts = decodeInvoice(invoice);
        if (facts.amountSats <= 0) throw new Error("Bridge invoice has no amount");
        if (BigInt(facts.amountSats) > MAX_SATS) {
            throw new Error(
                `Quoted invoice is ${facts.amountSats} sats, above the ${MAX_SATS} sat PoC cap`,
            );
        }
        if (created.info.destinationAsset !== "USDC") {
            throw new Error("Bridge destination asset is not USDC");
        }

        const expected = created.info.expectedReceivedAmount;
        const minUsdc = minUsdcOf(expected, SLIPPAGE_BPS);
        let swapFeeSats: string | undefined;
        let walletSpendSats: string | undefined;
        try {
            const swapQuote = await this.swap.quote({ to: invoice });
            swapFeeSats = swapQuote.fee.amount.toString();
            walletSpendSats = swapQuote.give.amount.toString();
        } catch (error) {
            swapFeeSats = undefined;
            walletSpendSats = undefined;
            this.markets.error = error instanceof Error ? error.message : String(error);
        }

        const now = Math.floor(Date.now() / 1000);
        const order: StoredOrder = {
            id: created.bridgeId,
            routeId: routeIdOf(route),
            bridgeId: created.bridgeId,
            statusToken: created.statusToken,
            recipient,
            refundDestination,
            token: "USDC",
            chain: "base",
            paymentHash: facts.paymentHash,
            invoice,
            inputSats: amountSats.toString(),
            invoiceSats: String(facts.amountSats),
            expectedUsdc: expected.toString(),
            minUsdc: minUsdc.toString(),
            feeAmount: created.info.serviceFeeAmount.toString(),
            feeAsset: created.info.serviceFeeAsset ?? "BTC",
            priceExpiresAt: created.info.expiresAt,
            invoiceExpiresAt: facts.expiresAt,
            maxSlippageBps: SLIPPAGE_BPS,
            swapFeeSats,
            walletSpendSats,
            status: "quoted",
            createdAt: now,
            updatedAt: now,
        };
        this.orders.push(order);
        this.persist();
        return publicOrder(order);
    }

    bindQuote(order: StoredOrder, body: Record<string, unknown>) {
        const facts = decodeInvoice(order.invoice);
        if (facts.paymentHash !== order.paymentHash) {
            throw new Error("Stored invoice payment hash does not match");
        }
        if (String(facts.amountSats) !== order.invoiceSats) {
            throw new Error("Stored invoice amount does not match");
        }
        if (body.paymentHash !== order.paymentHash) throw new Error("Payment hash does not match the quote");
        if (body.invoiceSats !== order.invoiceSats) throw new Error("Invoice sats do not match the quote");
        if (body.recipient !== order.recipient) throw new Error("Recipient does not match the quote");
        if (body.refundDestination !== order.refundDestination) {
            throw new Error("Refund destination does not match the quote");
        }
        if (body.minUsdc !== order.minUsdc) throw new Error("Minimum USDC does not match the quote");
        if (body.token !== "USDC" || body.chain !== "base") {
            throw new Error("Token or chain does not match the quote");
        }
        if (order.token !== "USDC" || order.chain !== "base") {
            throw new Error("Stored order is not Base USDC");
        }
    }

    existingSwap(invoice: string): Promise<Swap | undefined> {
        return this.swap.swaps().then((swaps) =>
            swaps.find((swap) => {
                const take = swap.route.take.instrument;
                return take.kind === "invoice" && take.bolt11 === invoice;
            }),
        );
    }

    async pay(body: Record<string, unknown>) {
        const order = this.current();
        if (!order) throw new Error("No quoted bridge order");
        if (body.confirm !== "yes") {
            throw new Error("Payment requires an explicit yes");
        }
        this.bindQuote(order, body);

        if (order.payStartedAt !== undefined || order.status !== "quoted") {
            return publicOrder(order);
        }

        const now = Math.floor(Date.now() / 1000);
        if (now >= order.priceExpiresAt) throw new Error("Bridge price quote has expired");
        if (now >= order.invoiceExpiresAt) throw new Error("Lightning invoice has expired");

        const already = await this.existingSwap(order.invoice);
        order.payStartedAt = now;
        order.status = "paying";
        this.touch(order);

        if (already) {
            order.swapId = already.id;
            this.touch(order);
            void this.watchPayment(order);
            return publicOrder(order);
        }

        this.paying = true;
        try {
            const paid = await this.swap.pay(order.invoice);
            if (paid.kind !== "swap") throw new Error("Lightning pay did not create a swap");
            order.swapId = paid.swap.id;
            this.touch(order);
            void this.watchPayment(order);
            return publicOrder(order);
        } catch (error) {
            const existing = await this.existingSwap(order.invoice);
            if (existing) {
                order.swapId = existing.id;
                this.touch(order);
                void this.watchPayment(order);
                return publicOrder(order);
            }
            order.status = "failed";
            order.error = error instanceof Error ? error.message : String(error);
            this.touch(order);
            throw error;
        } finally {
            this.paying = false;
        }
    }

    async watchPayment(order: StoredOrder) {
        const deadline = Date.now() + 15 * 60_000;
        while (Date.now() < deadline) {
            const swaps = await this.swap.swaps();
            const swap = swaps.find((item) => item.id === order.swapId) ?? (await this.existingSwap(order.invoice));
            if (swap) {
                order.swapId = swap.id;
                if (swap.outcome === "paid") {
                    order.status = "invoice_paid";
                    order.preimage = typeof swap.lock?.hash === "string" ? swap.lock.hash : order.paymentHash;
                    this.touch(order);
                    return;
                }
                if (swap.outcome === "refunded") {
                    order.status = "refunded";
                    order.error = "Lightning send was refunded";
                    this.touch(order);
                    return;
                }
                if (swap.outcome === "failed") {
                    order.status = "failed";
                    order.error = swap.failure ?? "Lightning send failed";
                    this.touch(order);
                    return;
                }
            }
            await new Promise((resolve) => setTimeout(resolve, 2_000));
        }
    }

    async pollBridge() {
        const order = this.current();
        if (!order || !this.bridging) return;
        if (order.status === "delivered" || order.status === "failed" || order.status === "refunded") {
            return;
        }
        if (order.status === "quoted" && order.payStartedAt === undefined) return;

        try {
            if (order.swapId || order.payStartedAt) {
                const swap =
                    (order.swapId
                        ? (await this.swap.swaps()).find((item) => item.id === order.swapId)
                        : undefined) ?? (await this.existingSwap(order.invoice));
                if (swap?.outcome === "paid" && order.status === "paying") {
                    order.status = "invoice_paid";
                    this.touch(order);
                }
                if (swap?.outcome === "refunded") {
                    order.status = "refunded";
                    this.touch(order);
                    return;
                }
            }

            const status = await this.bridging.getBridgeStatus({
                bridgeId: order.bridgeId,
                statusToken: order.statusToken,
            });
            if (status.orderId) order.orderId = status.orderId;
            if (status.status === "refunded" || status.status === "refunding") {
                order.status = "refunded";
                order.error = status.errorCode;
                this.touch(order);
                return;
            }
            if (status.status === "failed" || status.status === "expired") {
                if (order.status !== "invoice_paid") {
                    order.status = "failed";
                    order.error = status.errorCode ?? status.status;
                    this.touch(order);
                    return;
                }
            }

            const minAmount = BigInt(order.minUsdc);
            if (status.deliveryTxHash) {
                try {
                    const delivered = await verifyUsdcDelivery(
                        status.deliveryTxHash,
                        order.recipient,
                        minAmount,
                    );
                    order.baseTxHash = delivered.txHash;
                    order.receivedUsdc = delivered.amount.toString();
                    order.status = "delivered";
                    order.error = undefined;
                    this.touch(order);
                    return;
                } catch (error) {
                    order.error = error instanceof Error ? error.message : String(error);
                    this.touch(order);
                    return;
                }
            }

            if (order.status === "invoice_paid") {
                const now = Date.now();
                if (now - this.lastLogScanAt >= 30_000) {
                    this.lastLogScanAt = now;
                    try {
                        const found = await findRecentUsdcDelivery(order.recipient, minAmount);
                        if (found) {
                            order.baseTxHash = found.txHash;
                            order.receivedUsdc = found.amount.toString();
                            order.status = "delivered";
                            order.error = undefined;
                            this.touch(order);
                            return;
                        }
                    } catch (error) {
                        const message = error instanceof Error ? error.message : String(error);
                        order.error = message.includes("(429)")
                            ? `Breez is ${status.providerStatus ?? status.status}; waiting for the Base delivery hash`
                            : message;
                        this.touch(order);
                        return;
                    }
                }
                order.error = `Breez is ${status.providerStatus ?? status.status}; waiting for the Base delivery hash`;
            }
            this.touch(order);
        } catch (error) {
            order.error = error instanceof Error ? error.message : String(error);
            this.touch(order);
        }
    }

    async resume() {
        const order = this.current();
        if (!order) return;
        if (order.payStartedAt !== undefined && order.status === "paying") {
            const existing = await this.existingSwap(order.invoice);
            if (existing) {
                order.swapId = existing.id;
                this.touch(order);
                void this.watchPayment(order);
            }
        }
        await this.pollBridge();
    }

    async saveApiKey(apiKey: string) {
        if (!apiKey.trim()) throw new Error("API key is empty");
        writeSecretFile("breez_api_key", apiKey);
        this.bridging = undefined;
        await this.ensureBridging();
        if (!this.bridging) throw new Error("Could not create the Breez bridging client");
    }
}

const app = new App();

const server = createServer(async (req, res) => {
    try {
        const url = new URL(req.url ?? "/", `http://${HOST}:${PORT}`);
        if (req.method === "GET" && url.pathname === "/api/state") {
            send(res, 200, await app.snapshot());
            return;
        }
        if (req.method === "POST" && url.pathname === "/api/breez-key") {
            const body = (await readBody(req)) as { apiKey?: string };
            await app.saveApiKey(body.apiKey ?? "");
            send(res, 200, { ok: true, breezConfigured: true });
            return;
        }
        if (req.method === "POST" && url.pathname === "/api/quote") {
            const body = (await readBody(req)) as {
                recipient?: string;
                amountSats?: string;
                refundDestination?: string;
                exactOut?: boolean;
            };
            send(res, 200, await app.quote(body));
            return;
        }
        if (req.method === "POST" && url.pathname === "/api/pay") {
            const body = (await readBody(req)) as Record<string, unknown>;
            send(res, 200, await app.pay(body));
            return;
        }
        if (req.method === "GET") {
            const file = url.pathname === "/" ? "/index.html" : url.pathname;
            if (file.includes("..")) {
                send(res, 400, { error: "bad path" });
                return;
            }
            const path = join(PUBLIC, file);
            if (!path.startsWith(PUBLIC) || !existsSync(path)) {
                send(res, 404, { error: "not found" });
                return;
            }
            send(res, 200, readFileSync(path), mime[extname(path)] ?? "application/octet-stream");
            return;
        }
        send(res, 404, { error: "not found" });
    } catch (error) {
        send(res, 400, { error: error instanceof Error ? error.message : String(error) });
    }
});

await app.boot();
server.listen(PORT, HOST, () => {
    console.log(`Arkade → Base USDC PoC on http://${HOST}:${PORT}`);
    console.log(`Receive Arkade BTC at ${app.address}`);
    if (!loadApiKey()) console.log("Breez API key is missing; enter it on the page.");
});
