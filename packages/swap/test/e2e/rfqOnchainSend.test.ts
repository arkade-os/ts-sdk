/**
 * The released two-leaf Bitcoin path against the real solver. The protocol helper obtains the
 * legacy quote, and the swap client's accept and drive paths fund and recover that lockup.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, execSync } from "child_process";
import {
    EsploraProvider,
    InMemoryContractRepository,
    InMemoryWalletRepository,
    REGTEST_EMULATOR_PUBKEY,
    RestIndexerProvider,
    RestOperatorProvider,
    SingleKey,
    Wallet,
    provisionRefundKey,
} from "@arkade-os/sdk";
import { indexMarketFromCard, type DiscoveredMarket } from "@arkade-os/solver-discovery";
import { hex } from "@scure/base";
import { httpTransport, requestOnchainSend } from "../../src/protocol";
import {
    createSwapClient,
    InMemoryAssetSwapRepository,
    quoteIdOfSwapId,
    type CorridorSwapRecord,
    type Quote,
    type Swap,
    type SwapClient,
} from "../../src";
import { attesting } from "../../src/client/transport";
import { acceptQuote } from "../../src/client/accept";
import { btcOn } from "../../src/client/assetId";
import { ONCHAIN_CLAIM_FEE_RATE_SATVB, resolveCorridorBase } from "../../src/client/corridors/deps";
import { corridorSet } from "../../src/client/corridors/registry";
import type { CorridorRfqPreparation } from "../../src/client/quoteRfq";
import { assembleRoute } from "../../src/client/resolve";
import { parseRfqQuote } from "../../src/client/rfqWire";
import { ONCHAIN_CLAIM_BUMP_SECONDS, l1ScriptForAddress } from "../../src/onchainHtlc";
import { claimFeeSats } from "../../src/payment/onchainSwap";
import { walletOperator } from "../../src/refund";
import { collectSwapRecords } from "../../src/repository";
import { restartRegtestSolver } from "./regtestSolver";

const OPERATOR_URL = process.env.OPERATOR_URL ?? "http://localhost:7070";
const ESPLORA_API_URL = process.env.ESPLORA_URL ?? "http://localhost:3000/api";
const SOLVER_URL = process.env.SOLVER_URL ?? "http://localhost:8787";
const prefix = process.env.REGTEST_CONTAINER_PREFIX ?? "";
const SOLVER = `${prefix}intent-solver`;
const lncli = `docker exec ${prefix}lnd lncli --network=regtest`;

const PAYOUT_SATS = 20_000n;
const EXTRA_SATS = 1_000;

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

const mine = (blocks = 1): void => {
    bitcoin("generatetoaddress", String(blocks), bitcoin("getnewaddress"));
};

/** A block with no mempool transactions in it, so an unconfirmed claim stays unconfirmed. */
const mineEmpty = (): void => {
    bitcoin("generateblock", bitcoin("getnewaddress"), "[]");
};

const waitFor = async (
    what: string,
    fn: () => Promise<boolean>,
    { timeout = 300_000, interval = 2_000, mining = false as boolean | "empty" } = {},
): Promise<void> => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        if (await fn()) return;
        if (mining === "empty") mineEmpty();
        else if (mining) mine();
        await new Promise((r) => setTimeout(r, interval));
    }
    throw new Error(`timeout waiting for ${what}`);
};

/** Every output, confirmed or in the mempool, that ever paid `address`. */
const outputsPaying = async (address: string): Promise<number[]> => {
    const txs = (await (await fetch(`${ESPLORA_API_URL}/address/${address}/txs`)).json()) as {
        vout: { scriptpubkey_address?: string; value: number }[];
    }[];
    return txs.flatMap((tx) =>
        tx.vout.filter((o) => o.scriptpubkey_address === address).map((o) => o.value),
    );
};

type Utxo = { txid: string; vout: number; value: number; status: { confirmed: boolean } };

const unspentAt = async (address: string): Promise<Utxo[]> =>
    (await (await fetch(`${ESPLORA_API_URL}/address/${address}/utxo`)).json()) as Utxo[];

const spenderOf = async (address: string, { txid, vout }: Utxo): Promise<string | undefined> => {
    const txs = (await (await fetch(`${ESPLORA_API_URL}/address/${address}/txs`)).json()) as
        | { txid: string; vin: { txid: string; vout: number }[] }[]
        | { error: string };
    if (!Array.isArray(txs)) return undefined;
    return txs.find((tx) => tx.vin.some((i) => i.txid === txid && i.vout === vout))?.txid;
};

const paidBy = async (txid: string, address: string): Promise<bigint> => {
    const tx = (await (await fetch(`${ESPLORA_API_URL}/tx/${txid}`)).json()) as {
        vout: { scriptpubkey_address?: string; value: number }[];
    };
    return BigInt(tx.vout.find((o) => o.scriptpubkey_address === address)?.value ?? 0);
};

const confirmed = async (txid: string): Promise<boolean> =>
    ((await (await fetch(`${ESPLORA_API_URL}/tx/${txid}/status`)).json()) as { confirmed: boolean })
        .confirmed;

const receivedBy = (address: string): bigint =>
    BigInt(Math.round(Number(bitcoin("getreceivedbyaddress", address, "1")) * 1e8));

const indexer = new RestIndexerProvider(OPERATOR_URL);
const repository = new InMemoryAssetSwapRepository();
let wallet: Wallet;
let market: DiscoveredMarket;
let responder: string;
const seen = new Map<string, Swap>();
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
    client.onUpdate((u) => seen.set(u.swap.id, u.swap));
    clients.push(client);
    return client;
};

const recordOf = async (swap: Swap) =>
    (await repository.getSwapRecord(quoteIdOfSwapId(swap.id))) as CorridorSwapRecord;

const lockupVtxos = async (record: CorridorSwapRecord) =>
    (await indexer.getVtxos({ scripts: [record.lockupPkScript] })).vtxos;

const htlcOutputs = async (record: CorridorSwapRecord) =>
    outputsPaying(record.profile.htlcAddress as string);

const quotePayout = async () => {
    const destination = bitcoin("getnewaddress", "", "bech32m");
    const payoutKey = await provisionRefundKey(wallet);
    const transport = httpTransport(SOLVER_URL);
    const claimFee = claimFeeSats({ claimFeeRateSatVb: ONCHAIN_CLAIM_FEE_RATE_SATVB.regtest! });
    let result: Awaited<ReturnType<typeof requestOnchainSend>> | undefined;
    await waitFor(
        "a quote",
        async () => {
            result = await requestOnchainSend(wallet, transport, {
                amount: Number(PAYOUT_SATS + claimFee),
                amountSide: "to",
                payoutPubkey: payoutKey.pubkey,
                emulatorPubkey: REGTEST_EMULATOR_PUBKEY,
            }).catch((e: unknown) => {
                if (String(e).includes("exposure_cap")) return undefined;
                throw e;
            });
            return result !== undefined;
        },
        { timeout: 120_000, mining: true },
    );
    if (!result) throw new Error("missing legacy Bitcoin quote");
    const wire = parseRfqQuote(result.quote);
    const give = { asset: btcOn("arkade", "regtest"), amount: wire.give };
    const take = { asset: btcOn("bitcoin", "regtest"), amount: wire.take - claimFee };
    const quote: Quote = {
        id: result.rfqId,
        route: assembleRoute(
            { ...give, corridor: "arkade", instrument: { kind: "wallet" } },
            { ...take, corridor: "onchain", instrument: { kind: "address", address: destination } },
        ),
        give,
        take,
        market: { kind: "restored", backend: "rfq" },
        solver: wire.solver,
        lock: { hash: hex.encode(result.secrets.paymentHash) },
        expiresAt: wire.validUntil,
        refundLocktime: result.refundLocktime,
        fee: { asset: give.asset, amount: give.amount - take.amount },
    };
    const preparation: CorridorRfqPreparation = {
        ...result,
        backend: "rfq",
        route: "arkade->onchain",
        card: market,
        wire,
        lockup: { address: result.address, script: result.script, pkScript: result.swapPkScript },
        fundAmount: BigInt(result.fundAmount),
        expectedAmount: BigInt(result.expectedAmount),
        payoutKey,
        payoutPkScript: l1ScriptForAddress(destination, result.l1Network),
    };
    expect(quote.take.amount).toBe(PAYOUT_SATS);
    const balanceBefore = BigInt((await wallet.getBalance()).available);
    return { quote, preparation, destination, balanceBefore };
};

const send = async (payout?: Awaited<ReturnType<typeof quotePayout>>) => {
    payout ??= await quotePayout();
    const base = await resolveCorridorBase({
        wallet,
        operator: walletOperator(wallet),
        repository,
    });
    const swap = await acceptQuote({
        ...payout,
        wallet,
        repository,
        corridors: corridorSet(base),
        now: Math.floor(Date.now() / 1000),
    });
    const client = clientOn();
    await client.ready;
    return {
        ...payout,
        client,
        swap,
        record: await recordOf(swap),
    };
};

/** Drive to the end, then assert both legs moved exactly once and the client paid exactly `give`. */
const settles = async (
    s: Awaited<ReturnType<typeof send>>,
    { htlcPayments = 1, payout = PAYOUT_SATS } = {},
): Promise<void> => {
    await waitFor("the client's L1 claim", async () => seen.get(s.swap.id)?.outcome === "claimed", {
        mining: true,
    });
    await waitFor("the lockup to be emptied", async () =>
        (await lockupVtxos(s.record)).every((v) => v.isSpent),
    );

    await waitFor("the L1 payout to confirm", async () => receivedBy(s.destination) >= payout, {
        mining: true,
    });
    expect(await htlcOutputs(s.record)).toHaveLength(htlcPayments);
    expect(await outputsPaying(s.destination)).toHaveLength(1);

    const paid = s.balanceBefore - s.quote.give.amount;
    await waitFor(
        "the client's balance to settle",
        async () => BigInt((await wallet.getBalance()).available) === paid,
    );
};

describe("arkade -> onchain against the real solver (regtest)", () => {
    // Each case gets its own quote budget because HTTP shares the runner's IP.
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

        // The solver pays each HTLC from LND's confirmed onchain balance: one UTXO per swap.
        const lndConfirmed = () =>
            Number(JSON.parse(sh(`${lncli} walletbalance`)).confirmed_balance);
        if (lndConfirmed() < 4_000_000) {
            const outputs = Object.fromEntries(
                Array.from({ length: 5 }, () => [
                    JSON.parse(sh(`${lncli} newaddress p2tr`)).address,
                    0.01,
                ]),
            );
            bitcoin("sendmany", "", JSON.stringify(outputs));
            await waitFor(
                "LND to see its float confirmed",
                async () => lndConfirmed() >= 4_000_000,
                {
                    mining: true,
                },
            );
        }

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

    it("pays once, and a second accept of the same quote funds nothing", async () => {
        const s = await send();
        expect(s.swap.fundingTxid).toEqual(expect.any(String));

        const again = await s.client.accept(s.quote);
        expect(again.id).toBe(s.swap.id);

        await settles(s);
    }, 600_000);

    it("returns a second funding of the lockup to the client at once", async () => {
        const s = await send();
        await waitFor(
            "the solver's HTLC funding",
            async () => (await htlcOutputs(s.record)).length > 0,
        );

        await wallet.send({
            address: s.record.lockupAddress,
            amount: Number(s.quote.give.amount),
        });

        await settles(s);
    }, 600_000);

    it("funds the HTLC once across solver restarts before and after funding", async () => {
        const payout = await quotePayout();
        const s = await restartRegtestSolver(SOLVER_URL, async () => {
            const sent = await send(payout);
            expect(await htlcOutputs(sent.record)).toHaveLength(0);
            return sent;
        });
        if (!s) throw new Error("failed to accept the quote while the solver was stopped");
        await waitFor(
            "the solver's HTLC funding",
            async () => (await htlcOutputs(s.record)).length > 0,
        );
        await restartRegtestSolver(SOLVER_URL);

        await settles(s);
    }, 900_000);

    it("claims once from a second client restored after the first is disposed", async () => {
        const s = await send();
        await s.client[Symbol.asyncDispose]();
        expect(seen.get(s.swap.id)?.outcome).not.toBe("claimed");
        seen.delete(s.swap.id);
        await waitFor(
            "the solver's HTLC funding",
            async () => (await htlcOutputs(s.record)).length > 0,
        );

        const second = clientOn();
        await second.ready;
        await settles(s);
    }, 600_000);

    it("bumps a stuck claim while a later output sits at the HTLC script", async () => {
        const s = await send();
        const htlcAddress = s.record.profile.htlcAddress as string;
        await waitFor(
            "the solver's HTLC funding",
            async () => (await htlcOutputs(s.record)).length > 0,
        );
        bitcoin("sendtoaddress", htlcAddress, String(EXTRA_SATS / 1e8));
        await waitFor(
            "both outputs at the HTLC",
            async () => (await unspentAt(htlcAddress)).length === 2,
        );
        const [fill] = (await unspentAt(htlcAddress)).filter((u) => u.value !== EXTRA_SATS);
        mine();

        let claim: string | undefined;
        await waitFor(
            "the client's claim of the fill",
            async () => (claim = await spenderOf(htlcAddress, fill)) !== undefined,
            { mining: "empty" },
        );
        const claimTxid = claim as string;
        expect(await confirmed(claimTxid)).toBe(false);
        expect((await unspentAt(htlcAddress)).map((u) => u.value)).toEqual([EXTRA_SATS]);

        const realNow = Date.now.bind(Date);
        const clock = vi
            .spyOn(Date, "now")
            .mockImplementation(() => realNow() + (ONCHAIN_CLAIM_BUMP_SECONDS + 60) * 1000);
        let bump: string | undefined;
        try {
            await waitFor(
                "the claim's fee bump",
                async () =>
                    ![undefined, claimTxid].includes((bump = await spenderOf(htlcAddress, fill))),
                { timeout: 120_000 },
            );
        } finally {
            clock.mockRestore();
        }
        const bumpTxid = bump as string;

        // The bump's extra fee comes out of the payout.
        await settles(s, { htlcPayments: 2, payout: await paidBy(bumpTxid, s.destination) });
        expect(await spenderOf(htlcAddress, fill)).toBe(bumpTxid);
        expect((await unspentAt(htlcAddress)).map((u) => u.value)).toEqual([EXTRA_SATS]);
    }, 600_000);
});
