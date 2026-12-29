/**
 * An onchain send the solver cannot take, against the real Executor: the router falls back to the
 * non-interactive collaborative exit, the Executor pays the address with the wallet gone, and the
 * coin comes back when the Executor does not.
 *
 * The cheating cases forge the exit a hostile Executor would register and send it to arkd, whose
 * signer runs the contract's covenant: the Executor holds no key of the coin.
 *
 * The `rfq` prefix is the routing, not the subject: this needs the `swap-rfq` stack, the one of
 * the two with an Executor.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { execFileSync, execSync } from "child_process";
import { base64, hex } from "@scure/base";
import { Address, OutScript, RawWitness } from "@scure/btc-signer";
import {
    ArkAddress,
    ArkadeContractHandler,
    COLLAB_EXIT_RAIL,
    EmulatorPacket,
    EsploraProvider,
    Extension,
    InMemoryContractRepository,
    InMemoryWalletRepository,
    networks,
    Proof,
    RestExecutorProvider,
    RestIndexerProvider,
    RestOperatorProvider,
    SingleKey,
    TreeSignerSession,
    Wallet,
    withPrevTxs,
    type ContractRepository,
    type ExecutorDelegation,
    type ExecutorProvider,
    type NormalizedExtendedVirtualCoin,
    type CollabExitStatus,
    type PaymentHandle,
    type RouteResult,
    type SettlementConfig,
    type WalletRepository,
} from "@arkade-os/sdk";
import type { DiscoveredMarket } from "@arkade-os/solver-discovery";
import {
    createSwapClient,
    createSwapPaymentRouter,
    InMemoryAssetSwapRepository,
    ONCHAIN_SWAP_RAIL,
    type SwapClient,
} from "../../src";

const OPERATOR_URL = process.env.OPERATOR_URL ?? "http://localhost:7070";
const ESPLORA_API_URL = process.env.ESPLORA_URL ?? "http://localhost:3000/api";
const EXECUTOR_URL = process.env.EXECUTOR_URL ?? "http://localhost:7280";
const prefix = process.env.REGTEST_CONTAINER_PREFIX ?? "";
const EXECUTOR = `${prefix}executor`;
const arkdExec = `docker exec -t ${prefix}arkd`;

const FAUCET_SATS = 100_000;
/** The solver's window, and a size past it: what the swap rail refuses and the exit takes. */
const MIN_ONCHAIN_SATS = 5_000;
const MAX_ONCHAIN_SATS = 15_000;
const IN_RANGE_SATS = 10_000;
const EXIT_SATS = 20_000;
/** `COLLAB_EXIT_RECLAIM_AFTER_MS` of the wallet, which exports no name for it. */
const RECLAIM_AFTER_MS = 60 * 60 * 1000;
/** arkd's `ARKD_SESSION_DURATION` on the regtest stacks: a batch every ten seconds. */
const BATCH_MS = 10_000;
const DISCOVERY_KEY = "11".repeat(32);

const execCommand = (command: string): string => {
    const result = execSync(command, { encoding: "utf8", timeout: 120_000 })
        .replace(/\r/g, "")
        .split("\n")
        .filter((line) => !line.includes("WARN"))
        .join("\n")
        .trim();
    if (result.startsWith("error:")) throw new Error(result);
    return result;
};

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
        { encoding: "utf8", timeout: 60_000 },
    ).trim();

const mine = (blocks = 1): void => {
    bitcoin("generatetoaddress", String(blocks), bitcoin("getnewaddress"));
};

const waitFor = async (
    what: string,
    fn: () => Promise<boolean>,
    { timeout = 120_000, interval = 1_000 } = {},
): Promise<void> => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        if (await fn()) return;
        await new Promise((r) => setTimeout(r, interval));
    }
    throw new Error(`timeout waiting for ${what}`);
};

/** What `address` holds onchain, mempool included. */
const paidTo = async (address: string): Promise<number[]> => {
    const response = await fetch(`${ESPLORA_API_URL}/address/${address}/utxo`);
    if (!response.ok) throw new Error(`esplora answered ${response.status} for ${address}`);
    return ((await response.json()) as { value: number }[]).map((utxo) => utxo.value);
};

const executorUp = async (): Promise<boolean> =>
    fetch(`${EXECUTOR_URL}/v1/info`, { signal: AbortSignal.timeout(2_000) })
        .then((r) => r.ok)
        .catch(() => false);

const stopExecutor = (): void => {
    execFileSync("docker", ["stop", EXECUTOR], { timeout: 60_000 });
};

const startExecutor = async (): Promise<void> => {
    execFileSync("docker", ["start", EXECUTOR], { timeout: 60_000 });
    await waitFor("the executor", executorUp, { timeout: 90_000 });
};

/** arkd's intent fee programs; `onchainOutput` is what an exit's payout is charged. */
const setOnchainOutputFee = (sats: number): void => {
    execCommand(
        `${arkdExec} arkd fees intent --offchain-input "0.0" --onchain-input "0.0" ` +
            `--offchain-output "0.0" --onchain-output "${sats}.0"`,
    );
};

const onchainCard = {
    pair: "BTC/onchain:BTC",
    base_asset: { id: "btc", name: "Bitcoin", ticker: "BTC", decimals: 8 },
    quote_asset: { id: "btc", name: "Bitcoin", ticker: "BTC", decimals: 8 },
    base_corridor: "arkade",
    quote_corridor: "onchain",
    fee_bps: 0,
    min_base_amount: String(MIN_ONCHAIN_SATS),
    max_base_amount: String(MAX_ONCHAIN_SATS),
    min_quote_amount: String(MIN_ONCHAIN_SATS),
    max_quote_amount: String(MAX_ONCHAIN_SATS),
    solver: "stub",
    source: "https://registry.example/regtest.json",
    sourceType: "registry",
    discovery_pubkey: DISCOVERY_KEY,
    transports: { nostr: { relays: ["wss://relay.invalid"] } },
} as unknown as DiscoveredMarket;

interface Storage {
    walletRepository: WalletRepository;
    contractRepository: ContractRepository;
}

const newStorage = (): Storage => ({
    walletRepository: new InMemoryWalletRepository(),
    contractRepository: new InMemoryContractRepository(),
});

const wallets: Wallet[] = [];
const clients: SwapClient[] = [];

const createWallet = async (
    opts: {
        identity?: SingleKey;
        storage?: Storage;
        executorProvider?: ExecutorProvider | null;
        settlementConfig?: SettlementConfig | false;
        /** For a stack whose batches are shorter than the wallet's own floor. */
        minBatchExpirySeconds?: bigint;
    } = {},
): Promise<Wallet> => {
    const wallet = await Wallet.create({
        identity: opts.identity ?? SingleKey.fromRandomBytes(),
        arkProvider: new RestOperatorProvider(OPERATOR_URL),
        onchainProvider: new EsploraProvider(ESPLORA_API_URL, {
            forcePolling: true,
            pollingInterval: 2000,
        }),
        storage: opts.storage ?? newStorage(),
        settlementConfig: opts.settlementConfig ?? false,
        ...(opts.minBatchExpirySeconds
            ? { minBatchExpirySeconds: opts.minBatchExpirySeconds }
            : {}),
        ...(opts.executorProvider === null
            ? {}
            : {
                  executorProvider: opts.executorProvider ?? new RestExecutorProvider(EXECUTOR_URL),
              }),
    });
    wallets.push(wallet);
    return wallet;
};

const fund = async (wallet: Wallet, sats = FAUCET_SATS): Promise<void> => {
    execCommand(
        `${arkdExec} ark send --to ${await wallet.getAddress()} --amount ${sats} --password secret`,
    );
    await waitFor("the faucet", async () => (await wallet.getBalance()).available >= sats);
};

/** The real executor, with `onRegistered` applied to every delegation it registers. */
const executorWith = (
    onRegistered: (delegation: ExecutorDelegation) => ExecutorDelegation,
): ExecutorProvider => {
    const real = new RestExecutorProvider(EXECUTOR_URL);
    return {
        getInfo: () => real.getInfo(),
        listTemplates: () => real.listTemplates(),
        getDelegation: (address, options) => real.getDelegation(address, options),
        registerDelegation: async (templateId, variables, options) =>
            onRegistered(await real.registerDelegation(templateId, variables, options)),
    };
};

/** An executor that registers the exit, then goes down before the wallet funds it. */
const dyingAfterRegistering = (): ExecutorProvider =>
    executorWith((delegation) => {
        stopExecutor();
        return delegation;
    });

/** The swap router over a client whose only market is {@link onchainCard}. No solver is asked. */
const routerOf = (wallet: Wallet) => {
    const client = createSwapClient({
        wallet,
        repository: new InMemoryAssetSwapRepository(),
        discovery: { snapshot: [onchainCard] },
        transportFor: () => {
            throw new Error("no solver in this suite: nothing here is in the card's range");
        },
    });
    clients.push(client);
    return createSwapPaymentRouter(wallet, client, { claimFeeRateSatVb: 2 });
};

/** The unspent coins `wallet` holds at its collab-exit contracts. */
const exitCoins = async (wallet: Wallet): Promise<NormalizedExtendedVirtualCoin[]> => {
    const manager = await wallet.getContractManager();
    const scripts = new Set(
        (await manager.getContracts({ type: "arkade" }))
            .filter((c) => typeof c.metadata?.collabExitDestination === "string")
            .map((c) => c.script),
    );
    return (await wallet.getVtxos()).filter((v) => scripts.has(v.script) && !v.isSpent);
};

/**
 * Resolves once the handle has funded the contract. `settled()` waits for the batch, or for the
 * wallet to take the coin back an hour on: a test that stops the Executor, or closes the wallet,
 * before then waits for `sent` instead.
 */
const funded = (handle: PaymentHandle): Promise<RouteResult> =>
    new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("the contract was not funded")), 60_000);
        let unsubscribe: (() => void) | undefined;
        let over = false;
        const end = (finish: () => void) => {
            over = true;
            clearTimeout(timer);
            unsubscribe?.();
            finish();
        };
        unsubscribe = handle.subscribe((update) => {
            if (over) return;
            if (update.status === "failed") end(() => reject(update.error));
            else if (update.result) end(() => resolve(update.result!));
        });
        if (over) unsubscribe();
    });

/** What `wallet` knows of the exit of a payment, from what its result carried. */
const exitStatus = async (
    wallet: Wallet,
    { contractAddress, txid }: RouteResult,
): Promise<CollabExitStatus> => {
    const manager = await wallet.getContractManager();
    // The indexer is where a coin spent while the wallet was closed shows up.
    const script = hex.encode(ArkAddress.decode(contractAddress!).pkScript);
    await manager.refreshVtxos({ scripts: [script] });
    return (await wallet.getExecutorManager())!.collabExitStatus(contractAddress!, txid!);
};

/** One pass of the wallet's reclaim loop with its clock at `at`: every ten minutes, and at startup. */
const pollAt = async (wallet: Wallet, at: number): Promise<void> => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at);
    try {
        await wallet.reclaimCollabExits();
    } finally {
        vi.useRealTimers();
    }
};

beforeAll(async () => {
    if (!(await executorUp())) throw new Error(`no Executor at ${EXECUTOR_URL}`);
    const note = execCommand(`${arkdExec} arkd note --amount 2000000`);
    execCommand(`${arkdExec} ark redeem-notes -n ${note} --password secret`);
}, 180_000);

afterEach(async () => {
    vi.useRealTimers();
    if (!(await executorUp())) await startExecutor();
}, 120_000);

afterAll(async () => {
    await Promise.all(clients.map((c) => c[Symbol.asyncDispose]()));
    await Promise.all(wallets.map((w) => w.dispose().catch(() => undefined)));
}, 120_000);

describe("an onchain send the solver cannot take (regtest)", () => {
    it("ranks the executor's exit after the swap and ahead of the interactive offboard", async () => {
        const wallet = await createWallet();
        await fund(wallet);
        const router = routerOf(wallet);
        const destination = bitcoin("getnewaddress", "", "bech32m");

        const inRange = await router.options({ raw: destination, amount: IN_RANGE_SATS });
        expect(inRange.map((o) => o.railId)).toEqual([
            ONCHAIN_SWAP_RAIL,
            COLLAB_EXIT_RAIL,
            "onchain",
        ]);

        const pastCeiling = await router.options({ raw: destination, amount: EXIT_SATS });
        expect(pastCeiling.map((o) => o.railId)).toEqual([COLLAB_EXIT_RAIL, "onchain"]);
    }, 120_000);

    it("pays from a confirmed boarding coin with the onchain rail, and the offchain balance does not move", async () => {
        const wallet = await createWallet();
        await fund(wallet);
        const boarding = await wallet.getBoardingAddress();
        bitcoin("sendtoaddress", boarding, "0.0005");
        mine();
        await waitFor("the boarding coin", async () =>
            (await wallet.getBoardingUtxos()).some((utxo) => utxo.status.confirmed),
        );
        await (await wallet.getContractManager()).syncOnchain();
        const destination = bitcoin("getnewaddress", "", "bech32");

        // Out of the solver's range, with the executor up: the coins that can pay at once go first.
        const quote = await routerOf(wallet).route({ raw: destination, amount: EXIT_SATS });
        expect(quote.railId).toBe("onchain");

        await quote.send();
        await waitFor("the payment", async () => (await paidTo(destination)).length > 0);
        expect(await paidTo(destination)).toEqual([EXIT_SATS]);
        expect((await wallet.getBalance()).available).toBe(FAUCET_SATS);
        expect(await exitCoins(wallet)).toEqual([]);
    }, 240_000);

    it.each([
        ["a segwit v0 address", "bech32"],
        ["a taproot address", "bech32m"],
    ])(
        "pays %s with the wallet gone before the batch",
        async (_, type) => {
            const identity = SingleKey.fromRandomBytes();
            const storage = newStorage();
            const wallet = await createWallet({ identity, storage });
            await fund(wallet);
            const destination = bitcoin("getnewaddress", "", type);

            const quote = await routerOf(wallet).route({ raw: destination, amount: EXIT_SATS });
            expect(quote.railId).toBe(COLLAB_EXIT_RAIL);
            expect(quote.amount).toBe(EXIT_SATS);
            expect(quote.total).toBe(quote.amount + quote.fee);

            const handle = await quote.send();
            const result = await funded(handle);
            expect(result.txid).toMatch(/^[0-9a-f]{64}$/);
            // What left the wallet is the quote's total, and the contract's coin is not its balance.
            await waitFor(
                "the funding to leave the balance",
                async () => (await wallet.getBalance()).available === FAUCET_SATS - quote.total,
            );

            // The wallet takes no part in the batch.
            await wallet.dispose();

            await waitFor("the exit", async () => (await paidTo(destination)).length > 0, {
                timeout: 180_000,
            });
            // Fees are zero on this stack, so the executor charges nothing of the payout.
            expect(await paidTo(destination)).toEqual([EXIT_SATS]);
            mine();
            await waitFor(
                "the exit to confirm",
                async () =>
                    Number(bitcoin("getreceivedbyaddress", destination, "1")) * 1e8 === EXIT_SATS,
            );

            // The app reopened on its storage learns that the exit happened, and by which batch.
            const reopened = await createWallet({ identity, storage });
            let status: CollabExitStatus = { status: "pending" };
            await waitFor("the reopened wallet to see the exit", async () => {
                status = await exitStatus(reopened, result);
                return status.status !== "pending";
            });
            expect(status).toEqual({
                status: "exited",
                txid: expect.stringMatching(/^[0-9a-f]{64}$/),
            });
        },
        300_000,
    );
});

describe("what the executor cannot take (regtest)", () => {
    it.each([
        ["a legacy address", "legacy", EXIT_SATS],
        ["a nested segwit address", "p2sh-segwit", EXIT_SATS],
    ])(
        "leaves %s to the interactive offboard",
        async (_, type, amount) => {
            const wallet = await createWallet();
            const destination = bitcoin("getnewaddress", "", type);
            const options = await routerOf(wallet).options({ raw: destination, amount });
            expect(options.map((o) => o.railId)).toEqual(["onchain"]);
        },
        120_000,
    );

    it("drops the rail, not the router, while the executor is down", async () => {
        const wallet = await createWallet();
        await fund(wallet);
        const router = routerOf(wallet);
        const destination = bitcoin("getnewaddress", "", "bech32");
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        stopExecutor();
        try {
            const quote = await router.route({ raw: destination, amount: EXIT_SATS });
            expect(quote.railId).toBe("onchain");
        } finally {
            warn.mockRestore();
            await startExecutor();
        }
        const options = await router.options({ raw: destination, amount: EXIT_SATS });
        expect(options.map((o) => o.railId)).toEqual([COLLAB_EXIT_RAIL, "onchain"]);
    }, 240_000);
});

describe("an executor that fails or cheats (regtest)", () => {
    it("funds nothing when the executor goes down between the quote and the send", async () => {
        const wallet = await createWallet();
        await fund(wallet);
        const destination = bitcoin("getnewaddress", "", "bech32");
        const quote = await routerOf(wallet).route({ raw: destination, amount: EXIT_SATS });
        expect(quote.railId).toBe(COLLAB_EXIT_RAIL);

        stopExecutor();
        const handle = await quote.send();
        await expect(handle.settled({ timeoutMs: 60_000 })).rejects.toThrow();
        expect(handle.status).toBe("failed");
        expect((await wallet.getBalance()).available).toBe(FAUCET_SATS);
        expect(await exitCoins(wallet)).toHaveLength(0);

        // the failed registration forgot the executor's yes: the next payment is interactive
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
            const next = await routerOf(wallet).route({ raw: destination, amount: EXIT_SATS });
            expect(next.railId).toBe("onchain");
        } finally {
            warn.mockRestore();
        }
    }, 240_000);

    it("funds nothing at an address the executor made up", async () => {
        const mallory = await createWallet({ executorProvider: null });
        const theirs = await mallory.getAddress();
        // Answers every registration with a delegation at mallory's address.
        const lying = executorWith((delegation) => ({
            ...delegation,
            inputs: delegation.inputs.map((input) => ({ ...input, address: theirs })),
        }));
        const wallet = await createWallet({ executorProvider: lying });
        await fund(wallet);
        const destination = bitcoin("getnewaddress", "", "bech32");
        const quote = await routerOf(wallet).route({ raw: destination, amount: EXIT_SATS });
        expect(quote.railId).toBe(COLLAB_EXIT_RAIL);

        const handle = await quote.send();
        await expect(handle.settled({ timeoutMs: 60_000 })).rejects.toThrow(
            /executor derived a different address/,
        );
        expect((await wallet.getBalance()).available).toBe(FAUCET_SATS);
        expect((await mallory.getBalance()).available).toBe(0);
        expect(await exitCoins(wallet)).toHaveLength(0);
    }, 240_000);

    /**
     * Register the exit of `coin` as the executor does, unsigned: proof input 1 through the
     * `collabExit` leaf, the Arkade Script in the extension at output 0, the payout at output 1.
     * Only arkd's signer can sign that leaf, after running the covenant.
     */
    const registerExit = async (
        wallet: Wallet,
        coin: NormalizedExtendedVirtualCoin,
        payout: { script: Uint8Array; amount: bigint },
        opts: { onchain?: boolean } = {},
    ): Promise<string> => {
        const manager = await wallet.getContractManager();
        const [row] = await manager.getContracts({ script: coin.script });
        const script = ArkadeContractHandler.createScript(row.params);
        const fn = script.functionByName("collabExit");
        if (!fn?.arkadeScript) throw new Error("the contract has no collabExit covenant");
        const [input] = await withPrevTxs(
            [
                {
                    ...coin,
                    tapTree: script.encode(),
                    forfeitTapLeafScript: fn.tapLeafScript,
                    proofTapLeafScript: fn.tapLeafScript,
                    intentTapLeafScript: fn.tapLeafScript,
                    operatorKeyTweaks: script.operatorKeyTweaks(fn),
                },
            ],
            new RestIndexerProvider(OPERATOR_URL),
        );
        const packet = EmulatorPacket.create([
            { vin: 1, script: fn.arkadeScript, witness: RawWitness.encode([]) },
        ]);
        const message: Proof.RegisterMessage = {
            type: "register",
            onchain_output_indexes: opts.onchain === false ? [] : [1],
            valid_at: 0,
            expire_at: 0,
            cosigners_public_keys: [hex.encode(await TreeSignerSession.random().getPublicKey())],
        };
        const proof = base64.encode(
            Proof.create(message, [input], [Extension.create([packet]).txOut(), payout]).toPSBT(),
        );
        return new RestOperatorProvider(OPERATOR_URL).registerIntent({ proof, message });
    };

    it("lets nobody redirect or skim the exit: arkd refuses every forged one", async () => {
        const wallet = await createWallet();
        await fund(wallet);
        const destination = bitcoin("getnewaddress", "", "bech32");
        const destinationScript = OutScript.encode(Address(networks.regtest).decode(destination));
        const thief = bitcoin("getnewaddress", "", "bech32");
        const thiefScript = OutScript.encode(Address(networks.regtest).decode(thief));
        const maxFee = 100;

        const manager = (await wallet.getExecutorManager())!;
        const { address } = await manager.registerCollabExit(destination, { maxFee });
        // The executor knows the contract and would exit the coin at once: it stays down while
        // the forged exits are tried, then proves the coin was left intact.
        stopExecutor();
        await wallet.send({ address, amount: EXIT_SATS });
        await waitFor("the contract's coin", async () => (await exitCoins(wallet)).length === 1);
        const [coin] = await exitCoins(wallet);

        const forged: [string, { script: Uint8Array; amount: bigint }, { onchain?: boolean }][] = [
            ["to another address", { script: thiefScript, amount: BigInt(EXIT_SATS) }, {}],
            [
                "skimming past maxFee",
                { script: destinationScript, amount: BigInt(EXIT_SATS - maxFee - 1) },
                {},
            ],
            [
                "as an offchain output",
                { script: destinationScript, amount: BigInt(EXIT_SATS) },
                { onchain: false },
            ],
        ];
        for (const [what, payout, opts] of forged) {
            await expect(registerExit(wallet, coin, payout, opts), what).rejects.toThrow(
                /failed to execute arkade script/,
            );
        }
        expect(await paidTo(thief)).toEqual([]);

        await startExecutor();
        await waitFor("the honest exit", async () => (await paidTo(destination)).length > 0, {
            timeout: 180_000,
        });
        expect(await paidTo(destination)).toEqual([EXIT_SATS]);
        expect(await paidTo(thief)).toEqual([]);
    }, 420_000);
});

describe("an address paid more than once (regtest)", () => {
    it("exits each payment, and takes nothing back an hour later", async () => {
        const wallet = await createWallet();
        await fund(wallet);
        const router = routerOf(wallet);
        const destination = bitcoin("getnewaddress", "", "bech32");

        for (const paid of [1, 2]) {
            const quote = await router.route({ raw: destination, amount: EXIT_SATS });
            expect(quote.railId).toBe(COLLAB_EXIT_RAIL);
            // Resolves with the batch: the Executor exits a contract's coins one at a time.
            const handle = await quote.send();
            await handle.settled({ timeoutMs: 180_000 });
            expect(handle.status).toBe("settled");
            await waitFor(`exit ${paid}`, async () => (await paidTo(destination)).length === paid, {
                timeout: 180_000,
            });
        }
        expect(await paidTo(destination)).toEqual([EXIT_SATS, EXIT_SATS]);
        await waitFor(
            "the exits to leave the wallet",
            async () => (await exitCoins(wallet)).length === 0,
        );

        const balance = (await wallet.getBalance()).available;
        expect(balance).toBe(FAUCET_SATS - 2 * EXIT_SATS);
        await pollAt(wallet, Date.now() + RECLAIM_AFTER_MS + 60_000);
        expect((await wallet.getBalance()).available).toBe(balance);

        // Both exits went through, so the pass stops watching their contract...
        const manager = await wallet.getContractManager();
        const rows = (await manager.getContracts({ type: "arkade" })).filter(
            (c) => typeof c.metadata?.collabExitDestination === "string",
        );
        expect(rows).toHaveLength(1);
        expect(rows[0].watch).toBe("retained");

        // ...and a payment to the same address watches it again, and is exited.
        const third = await router.route({ raw: destination, amount: EXIT_SATS });
        expect(third.railId).toBe(COLLAB_EXIT_RAIL);
        await (await third.send()).settled({ timeoutMs: 180_000 });
        await waitFor("exit 3", async () => (await paidTo(destination)).length === 3, {
            timeout: 180_000,
        });
        expect(await paidTo(destination)).toEqual([EXIT_SATS, EXIT_SATS, EXIT_SATS]);
    }, 720_000);
});

describe("an operator that charges for the exit (regtest)", () => {
    const FEE = 200;

    afterEach(() => setOnchainOutputFee(0));
    // The executor reads arkd's fees when it starts: leave one that read the zero fees.
    afterAll(async () => {
        stopExecutor();
        await startExecutor();
    }, 120_000);

    it("funds the fee on top, so the address gets the amount", async () => {
        setOnchainOutputFee(FEE);
        stopExecutor();
        await startExecutor();
        const wallet = await createWallet();
        await fund(wallet);
        const destination = bitcoin("getnewaddress", "", "bech32");

        const quote = await routerOf(wallet).route({ raw: destination, amount: EXIT_SATS });
        expect(quote).toMatchObject({
            railId: COLLAB_EXIT_RAIL,
            amount: EXIT_SATS,
            fee: FEE,
            total: EXIT_SATS + FEE,
        });
        await (await quote.send()).settled({ timeoutMs: 180_000 });

        await waitFor("the exit", async () => (await paidTo(destination)).length > 0, {
            timeout: 180_000,
        });
        expect(await paidTo(destination)).toEqual([EXIT_SATS]);
        expect((await wallet.getBalance()).available).toBe(FAUCET_SATS - EXIT_SATS - FEE);
    }, 480_000);

    it("takes a fee raised before the batch out of the payout, up to the contract's cap", async () => {
        setOnchainOutputFee(FEE);
        const wallet = await createWallet({ executorProvider: dyingAfterRegistering() });
        await fund(wallet);
        const destination = bitcoin("getnewaddress", "", "bech32");
        const quote = await routerOf(wallet).route({ raw: destination, amount: EXIT_SATS });
        expect(quote.fee).toBe(FEE);
        await funded(await quote.send());
        expect(await executorUp()).toBe(false);

        setOnchainOutputFee(350);
        await startExecutor();

        await waitFor("the exit", async () => (await paidTo(destination)).length > 0, {
            timeout: 180_000,
        });
        expect(await paidTo(destination)).toEqual([EXIT_SATS + FEE - 350]);
    }, 480_000);

    it("leaves the coin to the wallet when the fee is raised past the contract's cap", async () => {
        setOnchainOutputFee(FEE);
        const wallet = await createWallet({ executorProvider: dyingAfterRegistering() });
        await fund(wallet);
        const destination = bitcoin("getnewaddress", "", "bech32");
        const quote = await routerOf(wallet).route({ raw: destination, amount: EXIT_SATS });
        expect(quote.fee).toBe(FEE);
        await funded(await quote.send());
        const fundedAt = Date.now();

        // The cap is max(2 * FEE, FEE + 500) = 700: one sat more is refused.
        setOnchainOutputFee(FEE + 501);
        await startExecutor();
        // Three batches the executor could have joined, at FEE + 500 sats of fee at most.
        await new Promise((r) => setTimeout(r, 3 * BATCH_MS));
        expect(await paidTo(destination)).toEqual([]);
        expect((await exitCoins(wallet)).map((c) => c.value)).toEqual([EXIT_SATS + FEE]);
        // And the template still serves everyone else: an unaffordable fee is not its fault.
        expect(await (await wallet.getExecutorManager())!.supportsCollabExit()).toBe(true);

        // More than one poll: the first send after a fee change fails on the operator's new
        // digest, which refreshes the wallet's view of it.
        await waitFor("the coin to come back", async () => {
            await pollAt(wallet, fundedAt + RECLAIM_AFTER_MS + 60_000);
            return (await wallet.getBalance()).available === FAUCET_SATS;
        });
        expect(await exitCoins(wallet)).toHaveLength(0);
    }, 480_000);

    it("leaves the coin to the wallet restored from its seed too", async () => {
        setOnchainOutputFee(FEE);
        const identity = SingleKey.fromRandomBytes();
        const lost = await createWallet({ identity, executorProvider: dyingAfterRegistering() });
        await fund(lost);
        const destination = bitcoin("getnewaddress", "", "bech32");
        const quote = await routerOf(lost).route({ raw: destination, amount: EXIT_SATS });
        const result = await funded(await quote.send());
        const fundedAt = Date.now();
        await lost.dispose();
        // Past the cap: the executor is back, to be asked, and still cannot exit the coin.
        setOnchainOutputFee(FEE + 501);
        await startExecutor();

        const restored = await createWallet({ identity });
        expect(await exitCoins(restored)).toHaveLength(0);
        await restored.restore();
        expect((await exitCoins(restored)).map((c) => c.value)).toEqual([EXIT_SATS + FEE]);
        expect(await exitStatus(restored, result)).toEqual({ status: "pending" });

        await waitFor("the coin to come back", async () => {
            await pollAt(restored, fundedAt + RECLAIM_AFTER_MS + 60_000);
            return (await restored.getBalance()).available === FAUCET_SATS;
        });
        expect(await paidTo(destination)).toEqual([]);
    }, 480_000);
});

describe("an executor that never exits the coin (regtest)", () => {
    it("gives it back after an hour to the wallet reopened on its storage, and to nobody else", async () => {
        const identity = SingleKey.fromRandomBytes();
        const storage = newStorage();
        const wallet = await createWallet({
            identity,
            storage,
            executorProvider: dyingAfterRegistering(),
        });
        await fund(wallet);
        const destination = bitcoin("getnewaddress", "", "bech32");
        const quote = await routerOf(wallet).route({ raw: destination, amount: EXIT_SATS });
        expect(quote.railId).toBe(COLLAB_EXIT_RAIL);
        const handle = await quote.send();
        const result = await funded(handle);
        const fundedAt = Date.now();
        await waitFor("the contract's coin", async () => (await exitCoins(wallet)).length === 1);
        // Held by the contract: not the wallet's to spend, and still listed.
        expect((await wallet.getBalance()).available).toBe(FAUCET_SATS - EXIT_SATS);

        // Not before the hour: the executor may still be about to exit it.
        await pollAt(wallet, fundedAt + RECLAIM_AFTER_MS - 5 * 60_000);
        expect(await exitCoins(wallet)).toHaveLength(1);
        await wallet.dispose();

        // The app is reopened an hour on, the executor still down.
        const reopened = await createWallet({ identity, storage });
        await waitFor("the coin to come back", async () => {
            await pollAt(reopened, fundedAt + RECLAIM_AFTER_MS + 60_000);
            return (await reopened.getBalance()).available === FAUCET_SATS;
        });
        expect(await exitCoins(reopened)).toHaveLength(0);

        // The payment failed: the money came back, by the transaction that took it.
        let status: CollabExitStatus = { status: "pending" };
        await waitFor("the reopened wallet to see the return", async () => {
            status = await exitStatus(reopened, result);
            return status.status !== "pending";
        });
        expect(status).toEqual({
            status: "returned",
            txid: expect.stringMatching(/^[0-9a-f]{64}$/),
        });

        // The operator signed that spend, so the executor has nothing left to exit.
        await startExecutor();
        await new Promise((r) => setTimeout(r, 3 * BATCH_MS));
        mine();
        expect(await paidTo(destination)).toEqual([]);
        expect((await reopened.getBalance()).available).toBe(FAUCET_SATS);
    }, 480_000);

    it("settles a coin of the contract through a batch, which a send cannot do once it expires", async () => {
        const wallet = await createWallet({
            executorProvider: dyingAfterRegistering(),
            settlementConfig: {},
            // The SDK's executor stack runs 1024 s batches: shorter than the wallet's floor.
            minBatchExpirySeconds: 1024n,
        });
        await fund(wallet);
        const destination = bitcoin("getnewaddress", "", "bech32");
        // Funded without the rail, so no stack's batch length decides whether the coin qualifies.
        const manager = (await wallet.getExecutorManager())!;
        const { address } = await manager.registerCollabExit(destination, { maxFee: 500 });
        expect(await executorUp()).toBe(false);
        await wallet.send({ address, amount: EXIT_SATS });
        await waitFor("the contract's coin", async () => (await exitCoins(wallet)).length === 1);
        const [coin] = await exitCoins(wallet);
        expect((await wallet.getBalance()).available).toBe(FAUCET_SATS - EXIT_SATS);

        // The coin is live, not expired: a batch takes both.
        const txid = await (await wallet.getVtxoManager()).recoverCollabExitCoin(coin, (params) =>
            // the settle the recovery pass passes, private to the wallet
            (wallet as any).settleCollabExitRecovery(params),
        );
        expect(txid).toMatch(/^[0-9a-f]{64}$/);

        await waitFor("the coin to come back", async () => {
            return (await wallet.getBalance()).available === FAUCET_SATS;
        });
        expect(await exitCoins(wallet)).toHaveLength(0);
        const [row] = await (await wallet.getContractManager()).getContracts({
            script: coin.script,
        });
        expect(row.metadata?.collabExitRecovery).toEqual({ [`${coin.txid}:${coin.vout}`]: txid });

        // The operator signed that spend, so the executor has nothing left to exit.
        await startExecutor();
        await new Promise((r) => setTimeout(r, 3 * BATCH_MS));
        mine();
        expect(await paidTo(destination)).toEqual([]);
    }, 480_000);
});
