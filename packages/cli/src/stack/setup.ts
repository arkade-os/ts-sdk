import { EsploraProvider, OnchainWallet } from "@arkade-os/sdk";
import { openAccount } from "../accounts/source";
import { UserError } from "../cli";
import { BUILTIN_NETWORKS } from "../project";
import { ARKD_PASSWORD, arkCli, bitcoinCli, type Stack } from "./exec";

export const ARKD_URL = "http://localhost:7070";
const ADMIN_URL = "http://localhost:7071";
const ESPLORA_URL = "http://localhost:3000/api";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Polls `fn` until it returns true; errors count as false. */
export async function waitFor(
    fn: () => Promise<boolean>,
    attempts: number,
    intervalMs: number,
): Promise<boolean> {
    for (let i = 0; i < attempts; i++) {
        if (await fn().catch(() => false)) return true;
        if (i < attempts - 1) await sleep(intervalMs);
    }
    return false;
}

export const httpOk = async (url: string) =>
    (await fetch(url, { signal: AbortSignal.timeout(5000) })).ok;

export async function waitHttp(label: string, url: string, attempts = 60, intervalMs = 3000) {
    if (!(await waitFor(() => httpOk(url), attempts, intervalMs))) {
        throw new UserError(`${label} did not come up (${url})`);
    }
}

async function waitOrFail(label: string, fn: () => Promise<boolean>, attempts: number, ms: number) {
    if (!(await waitFor(fn, attempts, ms))) throw new UserError(`${label} did not become ready`);
}

async function request(url: string, body?: unknown): Promise<any> {
    const res = await fetch(url, {
        method: body === undefined ? "GET" : "POST",
        headers: { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    if (!res.ok) throw new UserError(`${url}: ${res.status} ${text}`);
    return text ? JSON.parse(text) : {};
}

const walletCount = async (s: Stack) => JSON.parse(await bitcoinCli(s, ["listwallets"])).length;
const balance = async (s: Stack) =>
    Number.parseFloat(await bitcoinCli(s, ["getbalance", "*", "0"]));

/** Bitcoin Core up with a wallet and mature coins, and the explorer answering. */
export async function setupBitcoin(s: Stack) {
    await waitOrFail(
        "Bitcoin Core",
        () => bitcoinCli(s, ["getblockchaininfo"]).then(() => true),
        30,
        2000,
    );
    // Core 31's image creates no wallet and rejects an unnamed one; Core 30's creates "".
    if (!(await waitFor(async () => (await walletCount(s)) > 0, 5, 2000))) {
        await waitOrFail(
            "Bitcoin Core wallet",
            async () => {
                if ((await walletCount(s)) === 0) {
                    // a restarted node does not load the wallet it created before
                    await bitcoinCli(s, ["createwallet", "default"]).catch(() =>
                        bitcoinCli(s, ["loadwallet", "default"]),
                    );
                }
                return (await walletCount(s)) > 0;
            },
            10,
            2000,
        );
    }
    if ((await balance(s)) < 1) {
        const addr = (await bitcoinCli(s, ["getnewaddress"])).trim();
        await bitcoinCli(s, ["generatetoaddress", "101", addr]);
        await waitOrFail(
            "Bitcoin Core blocks",
            async () => Number.parseInt(await bitcoinCli(s, ["getblockcount"]), 10) >= 101,
            15,
            1000,
        );
    }
    await waitHttp("the explorer", `${ESPLORA_URL}/blocks/tip/height`, 60, 3000);
}

const FEE_FREE = {
    offchainInputFee: "0.0",
    onchainInputFee: "0.0",
    offchainOutputFee: "0.0",
    onchainOutputFee: "0.0",
};

async function setupWallet(s: Stack) {
    await waitHttp("arkd admin", `${ADMIN_URL}/v1/admin/wallet/status`, 120, 3000);
    const status = () => request(`${ADMIN_URL}/v1/admin/wallet/status`);
    const initial = await status();
    if (!initial.initialized) {
        const { seed } = await request(`${ADMIN_URL}/v1/admin/wallet/seed`);
        if (!seed) throw new UserError("arkd returned no wallet seed");
        await request(`${ADMIN_URL}/v1/admin/wallet/create`, { seed, password: ARKD_PASSWORD });
    }
    if (!(await status()).unlocked) {
        await request(`${ADMIN_URL}/v1/admin/wallet/unlock`, { password: ARKD_PASSWORD });
    }
    await waitOrFail("arkd wallet sync", async () => (await status()).synced === true, 60, 3000);

    // 21 confirmed transactions give arkd's fee estimator some history.
    const { address } = await request(`${ADMIN_URL}/v1/admin/wallet/address`);
    for (let i = 0; i < 21; i++) await bitcoinCli(s, ["sendtoaddress", address, "1"]);
    await bitcoinCli(s, ["-generate", "1"]);
}

// The ark client inside the arkd container is the off-chain faucet: it holds 1 BTC, boarded here.
async function setupArkClient(s: Stack) {
    const explorer = "http://mempool_web/api";
    // arkd listens on its fixed internal port inside the container
    const configured = await arkCli(s, ["config"]).then(
        () => true,
        () => false,
    );
    if (!configured) {
        await arkCli(s, [
            "init",
            "--password",
            ARKD_PASSWORD,
            "--server-url",
            "http://localhost:7070",
            "--explorer",
            explorer,
        ]);
    }
    const offchain = async () =>
        Number(JSON.parse(await arkCli(s, ["balance"])).offchain_balance?.total ?? 0);
    if (await offchain().catch(() => 0)) return;

    const { boarding_address: boarding } = JSON.parse(await arkCli(s, ["receive"]));
    if (!boarding) throw new UserError("the ark client returned no boarding address");
    await bitcoinCli(s, ["sendtoaddress", boarding, "1"]);
    await bitcoinCli(s, ["-generate", "1"]);
    await waitOrFail(
        "the ark client's boarding settlement",
        () => arkCli(s, ["settle", "--password", ARKD_PASSWORD]).then(() => true),
        30,
        500,
    );
    await bitcoinCli(s, ["-generate", "3"]);
    await waitOrFail(
        "the ark client's off-chain funds",
        async () => (await offchain()) > 0,
        30,
        1000,
    );
}

/** arkd's wallet created, unlocked, funded and fee-free, plus the ark client faucet. */
export async function setupArkd(s: Stack) {
    const info = () => request(`${ARKD_URL}/v1/info`).catch(() => ({}));
    const initialized = await info();
    if (!initialized.signerPubkey && !initialized.pubkey) await setupWallet(s);
    await request(`${ADMIN_URL}/v1/admin/intentFees`, { fees: FEE_FREE });
    await setupArkClient(s);
}

const OFFCHAIN_SATS = 1_000_000n;
const ONCHAIN_BTC = "0.001"; // 100,000 sats, for unroll fees

/** Tops up each dev account that holds nothing yet. */
export async function prefundDevAccounts(s: Stack) {
    const io = { out() {}, err() {}, prompt: async () => "" };
    const ctx = { network: "regtest" as const, netConfig: BUILTIN_NETWORKS.regtest ?? {}, io };
    const explorer = new EsploraProvider(ESPLORA_URL);
    let sent = false;
    for (let i = 0; i < 10; i++) {
        const { wallet, identity } = await openAccount(`dev:dev${i}`, ctx);
        try {
            const b = await wallet.getBalance();
            if (b.total === 0) {
                await arkCli(s, [
                    "send",
                    "--to",
                    await wallet.getAddress(),
                    "--amount",
                    String(OFFCHAIN_SATS),
                    "--password",
                    ARKD_PASSWORD,
                ]);
            }
            // `arkade unroll` pays its fees from the account key's own on-chain coins.
            const fees = await OnchainWallet.create(identity, "regtest", explorer);
            if ((await fees.getBalance()) === 0) {
                await bitcoinCli(s, ["sendtoaddress", fees.address, ONCHAIN_BTC]);
                sent = true;
            }
        } finally {
            await wallet.dispose();
        }
    }
    if (sent) await bitcoinCli(s, ["-generate", "1"]);
}
