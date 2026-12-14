/**
 * Arkade-to-Bitcoin against the real solver. No released solver serves a unified Bitcoin quote,
 * so the client has to refuse before anything is funded.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, execSync } from "child_process";
import {
    EsploraProvider,
    InMemoryContractRepository,
    InMemoryWalletRepository,
    REGTEST_EMULATOR_PUBKEY,
    RestOperatorProvider,
    SingleKey,
    Wallet,
} from "@arkade-os/sdk";
import { indexMarketFromCard, type DiscoveredMarket } from "@arkade-os/solver-discovery";
import { httpTransport } from "../../src/protocol";
import { createSwapClient, InMemoryAssetSwapRepository, type SwapClient } from "../../src";
import { attesting } from "../../src/client/transport";
import { collectSwapRecords } from "../../src/repository";
import { restartRegtestSolver } from "./regtestSolver";

const OPERATOR_URL = process.env.OPERATOR_URL ?? "http://localhost:7070";
const ESPLORA_API_URL = process.env.ESPLORA_URL ?? "http://localhost:3000/api";
const SOLVER_URL = process.env.SOLVER_URL ?? "http://localhost:8787";
const prefix = process.env.REGTEST_CONTAINER_PREFIX ?? "";
const SOLVER = `${prefix}intent-solver`;

const PAYOUT_SATS = 20_000n;

const sh = (command: string): string =>
    execSync(command, { encoding: "utf8" })
        .replace(/\r/g, "")
        .split("\n")
        .filter((line) => !line.includes("WARN"))
        .join("\n")
        .trim();

const bitcoin = (...args: string[]): string =>
    execFileSync(
        "docker",
        [
            "exec",
            `${prefix}bitcoin`,
            "bitcoin-cli",
            "-regtest",
            "-rpcuser=admin1",
            "-rpcpassword=123",
            ...args,
        ],
        { encoding: "utf8" },
    ).trim();

const waitFor = async (what: string, fn: () => Promise<boolean>): Promise<void> => {
    const deadline = Date.now() + 300_000;
    while (Date.now() < deadline) {
        if (await fn()) return;
        await new Promise((r) => setTimeout(r, 2_000));
    }
    throw new Error(`timeout waiting for ${what}`);
};

const repository = new InMemoryAssetSwapRepository();
let wallet: Wallet;
let market: DiscoveredMarket;
let responder: string;
const clients: SwapClient[] = [];

const clientOn = (): SwapClient => {
    const client = createSwapClient({
        wallet,
        repository,
        // This RFQ stack uses the standalone emulator for covenant spends.
        emulatorPubkey: REGTEST_EMULATOR_PUBKEY,
        discovery: { snapshot: [market] },
        corridors: { onchain: { chain: { esploraUrl: ESPLORA_API_URL } } },
        transportFor: () => attesting(httpTransport(SOLVER_URL), responder),
    });
    clients.push(client);
    return client;
};

describe("arkade -> onchain against the real solver (regtest)", () => {
    beforeEach(async () => {
        await restartRegtestSolver(SOLVER_URL);
    }, 120_000);

    beforeAll(async () => {
        wallet = await Wallet.create({
            identity: SingleKey.fromRandomBytes(),
            arkProvider: new RestOperatorProvider(OPERATOR_URL),
            onchainProvider: new EsploraProvider(ESPLORA_API_URL, {
                forcePolling: true,
                pollingInterval: 2000,
            }),
            storage: {
                walletRepository: new InMemoryWalletRepository(),
                contractRepository: new InMemoryContractRepository(),
            },
            settlementConfig: false,
        });
        const note = sh(`docker exec ${prefix}arkd arkd note --amount 300000`);
        sh(`docker exec ${prefix}arkd ark redeem-notes -n ${note} --password secret`);
        sh(
            `docker exec ${prefix}arkd ark send --to ${await wallet.getAddress()} --amount 250000 --password secret`,
        );
        await waitFor("the faucet", async () => (await wallet.getBalance()).available >= 250_000);

        const out = sh(
            `docker exec ${SOLVER} node --enable-source-maps --experimental-eventsource packages/solver-app/dist/cli.js card e2e`,
        );
        const card = JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1));
        responder = card.discovery_pubkey;
        const onchain = card.markets.find((m: { quote_asset: { id: string } }) =>
            m.quote_asset.id.startsWith("bitcoin:"),
        );
        expect(onchain, `no onchain market on the solver's card: ${out}`).toBeDefined();
        const indexed = indexMarketFromCard(card, onchain);
        if (!indexed.ok) throw new Error(`onchain market excluded: ${indexed.excluded}`);
        market = { ...indexed.market, source: "local", sourceType: "local" };
    }, 300_000);

    afterAll(async () => {
        await Promise.all(clients.map((c) => c[Symbol.asyncDispose]()));
    });

    it("refuses a unified Bitcoin quote before any funding takes place", async () => {
        const client = clientOn();
        const destination = bitcoin("getnewaddress", "", "bech32m");
        const balance = (await wallet.getBalance()).available;
        const records = await collectSwapRecords(repository);
        await expect(
            client.quote({ to: destination, amount: PAYOUT_SATS, amountOn: "take" }),
        ).rejects.toMatchObject({
            reason: "unsupported_payload",
            errorCode: "contract_version_unsupported",
        });
        expect((await wallet.getBalance()).available).toBe(balance);
        expect(await collectSwapRecords(repository)).toEqual(records);
    }, 120_000);
});
