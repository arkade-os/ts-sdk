/**
 * A Lightning receive paid while no swap client runs: the real solver funds the lockup and the
 * real Executor claims it with the preimage `accept()` sealed to it.
 *
 * The `rfq` prefix is the routing, not the subject — see `rfqVerbs.test.ts`.
 */
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { execFileSync, spawn } from "child_process";
import {
    EsploraProvider,
    InMemoryContractRepository,
    InMemoryWalletRepository,
    RestExecutorProvider,
    RestOperatorProvider,
    SingleKey,
    UNIFIED_CLAIM_LEGACY_TEMPLATE_ID as UNIFIED_CLAIM_TEMPLATE_ID,
    Wallet,
} from "@arkade-os/sdk";
import { indexMarketFromCard, type DiscoveredMarket } from "@arkade-os/solver-discovery";
import unifiedHtlc from "../../../sdk/src/script/contracts/unified-htlc-legacy.json";
import unifiedClaim from "../../../sdk/src/script/executor/unified_claim_legacy.json";
import {
    createSwapClient,
    InMemoryAssetSwapRepository,
    quoteIdOfSwapId,
    type CorridorSwapRecord,
    type SwapClient,
} from "../../src";
import { attesting } from "../../src/client/transport";
import { httpTransport } from "../../src/protocol";
import { restartRegtestSolver } from "./regtestSolver";

const OPERATOR_URL = process.env.OPERATOR_URL ?? "http://localhost:7070";
const ESPLORA_API_URL = process.env.ESPLORA_URL ?? "http://localhost:3000/api";
const SOLVER_URL = process.env.SOLVER_URL ?? "http://localhost:8787";
const EXECUTOR_URL = process.env.EXECUTOR_URL ?? "http://localhost:7280";
const EXECUTOR_ADMIN_URL = process.env.EXECUTOR_ADMIN_URL ?? "http://localhost:7281";
const prefix = process.env.REGTEST_CONTAINER_PREFIX ?? "";

/** Interior to the solver's regtest limits (1_000..1_000_000) and to lnd-peer's outbound. */
const RECEIVE_SATS = 25_000n;

const docker = (...args: string[]): string =>
    execFileSync("docker", args, { encoding: "utf8" }).trim();

const repository = new InMemoryAssetSwapRepository();
let wallet: Wallet;
let market: DiscoveredMarket;
let responder: string;

const clientOn = (): SwapClient =>
    createSwapClient({
        wallet,
        repository,
        discovery: { snapshot: [market] },
        transportFor: () => attesting(httpTransport(SOLVER_URL), responder),
        corridors: {
            lightning: { executor: { provider: new RestExecutorProvider(EXECUTOR_URL) } },
        },
    });

beforeAll(async () => {
    await restartRegtestSolver(SOLVER_URL);
    // until the Executor ships the template as a default, its operator registers it
    const admin = new RestExecutorProvider(EXECUTOR_ADMIN_URL);
    await admin.registerArtifact(unifiedHtlc);
    expect((await admin.registerTemplate(unifiedClaim)).id).toBe(UNIFIED_CLAIM_TEMPLATE_ID);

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

    const out = docker(
        "exec",
        `${prefix}intent-solver`,
        "node",
        "--enable-source-maps",
        "--experimental-eventsource",
        "packages/solver-app/dist/cli.js",
        "card",
        "e2e",
    );
    const card = JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1));
    responder = card.discovery_pubkey;
    const lightning = card.markets.find((m: { quote_asset: { id: string } }) =>
        m.quote_asset.id.startsWith("bolt11:"),
    );
    expect(lightning, `no lightning market on the solver's card: ${out}`).toBeDefined();
    const indexed = indexMarketFromCard(card, lightning);
    if (!indexed.ok) throw new Error(`lightning market excluded: ${indexed.excluded}`);
    market = { ...indexed.market, source: "local", sourceType: "local" };
}, 300_000);

describe("lightning -> arkade while offline (regtest)", () => {
    it("is claimed by the Executor with no client running", async () => {
        // Nothing spendable to start: the closing balance has one possible cause.
        expect((await wallet.getBalance()).available).toBe(0);

        const first = clientOn();
        const swap = await first.receive({ via: "lightning", amount: RECEIVE_SATS });
        expect(swap.offlineClaim).toBe("executor");
        await first[Symbol.asyncDispose]();
        if (swap.artifact.kind !== "invoice") throw new Error("a receive answers with an invoice");

        // A HOLD invoice: it stays in flight until the solver learns P from the claim.
        const payment = spawn(
            "docker",
            [
                "exec",
                `${prefix}lnd-peer`,
                "lncli",
                "--network=regtest",
                "payinvoice",
                "--force",
                swap.artifact.bolt11,
            ],
            { stdio: "ignore" },
        );
        onTestFinished(() => {
            payment.kill();
        });

        await vi.waitFor(
            async () =>
                expect(BigInt((await wallet.getBalance()).available)).toBe(swap.take.amount),
            { timeout: 300_000, interval: 2_000 },
        );

        const second = clientOn();
        onTestFinished(() => second[Symbol.asyncDispose]());
        await second.ready;
        await vi.waitFor(
            async () => {
                const record = await repository.getSwapRecord(quoteIdOfSwapId(swap.id));
                expect((record as CorridorSwapRecord).state).toBe("settled");
            },
            { timeout: 120_000, interval: 2_000 },
        );
    }, 600_000);
});
