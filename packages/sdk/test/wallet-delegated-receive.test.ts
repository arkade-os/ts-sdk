import { describe, it, expect, vi, afterEach } from "vitest";
import { hex } from "@scure/base";
import {
    ExecutorContractHandler,
    InMemoryContractRepository,
    InMemoryWalletRepository,
    MnemonicIdentity,
    RestArkProvider,
    RestIndexerProvider,
    VtxoReservedError,
    Wallet,
    SettlementEventType,
    InMemoryBatchRegistrationRepository,
    type BatchRegistration,
    type Contract,
    type ExtendedVirtualCoin,
    type SendParams,
    ESPLORA_URL,
    EsploraProvider,
    type SettlementConfig,
    type StorageConfig,
} from "../src";
import { serializeArkadeContractParams } from "../src/arkade/program";
import { RETIRED_EMULATOR_PUBKEYS } from "../src/networks";
import { collabExitContract, DEFAULT_TEMPLATE_IDS } from "../src/script/executor/executorTemplate";
import {
    COLLAB_EXIT_DESTINATION_KEY,
    COLLAB_EXIT_REGISTERED_KEY,
    COLLAB_EXIT_WATCH_GRACE_MS,
    collabExitMark,
    collabExitOutcome,
    ExecutorManagerImpl,
    withCollabExitRows,
    type CollabExitMarkEdit,
} from "../src/wallet/executor";
import { collabExitRail } from "../src/payment/rails/collabExit";
import { ArkError } from "../src/providers/errors";
import { Batch } from "../src/wallet/batch";
import { getVtxosForContract, saveVtxosForContract } from "../src/contracts/vtxoOwnership";
import { collectContracts } from "../src/repositories/contractRepository";
import { collectBatchRegistrations } from "../src/repositories/intentRepository";
import { HDDescriptorProvider } from "../src/wallet/hdDescriptorProvider";
import vectors from "./fixtures/executor/vectors.json";
import { createMockExtendedVtxo } from "./contracts/helpers";
import { arkInfo, renewalRow } from "./helpers/delegatedRows";
import { executorStub } from "./helpers/executorStub";
import { jsonResponse } from "./helpers/response";
import { ownAddress } from "./helpers/ownAddress";

const { mockFetch } = vi.hoisted(() => ({ mockFetch: vi.fn() }));
vi.mock("../src/utils/fetch", async (importActual) => ({
    ...(await importActual<typeof import("../src/utils/fetch")>()),
    fetch: mockFetch,
    baseFetch: mockFetch,
}));

const MNEMONIC =
    "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const DAY_MS = 24 * 60 * 60 * 1000;

/** The operator's answer to a delete of an intent it does not hold. */
const noMatchingIntents = () =>
    new ArkError(1, "no matching intents found for intent proof", "INVALID_INTENT_PROOF");

/** The identity's boarding watch, which `rotateBoarding` copies onto a key it rotates to. */
async function boardingRow(owner: Uint8Array) {
    const params = ExecutorContractHandler.serializeParams({
        template: "boarding",
        owner,
        exitDelay: 144,
        renewalWindow: 1000,
        maxFee: 100,
        boardingExitDelay: 144,
        batchCosignerPubKey: hex.decode(vectors.batchCosignerPubkey),
        operatorPubKey: hex.decode(vectors.operatorPubkey),
        emulatorPubKey: hex.decode(vectors.emulatorPubkey),
    });
    const script = ExecutorContractHandler.createScript(params);
    return {
        type: "executor",
        params,
        script: hex.encode(script.pkScript),
        address: "unused",
        state: "active" as const,
        createdAt: Date.now(),
        metadata: { delegationStatus: "active" },
    };
}

/**
 * An HD wallet at its identity key with the Executor's help. `opted` stores live renewal and
 * boarding watches there, as an app that called `registerRenewal` has.
 */
async function hdWallet({
    opted = true,
    settlementConfig = false,
    storage = {
        walletRepository: new InMemoryWalletRepository(),
        contractRepository: new InMemoryContractRepository(),
    },
}: {
    opted?: boolean;
    settlementConfig?: false | SettlementConfig;
    storage?: StorageConfig;
} = {}) {
    vi.stubGlobal(
        "EventSource",
        vi.fn().mockImplementation((url: string) => ({ url, close: vi.fn() })),
    );
    mockFetch.mockImplementation(async (url: string) => {
        if (url.includes("/info")) return jsonResponse(arkInfo);
        if (url.includes("subscri")) return jsonResponse({ subscriptionId: "sub-1" });
        if (url.includes("vtxo") || url.includes("scripts")) return jsonResponse({ vtxos: [] });
        return jsonResponse([]);
    });
    const hd = MnemonicIdentity.fromMnemonic(MNEMONIC, { isMainnet: false });
    const owner = await hd.compressedPublicKey();
    const { contractRepository } = storage;
    if (opted) {
        await contractRepository.saveContract((await renewalRow({ owner })).contract);
        await contractRepository.saveContract(await boardingRow(owner));
    }
    const executor = executorStub();
    const wallet = await Wallet.create({
        identity: hd,
        walletMode: "hd",
        arkProvider: new RestArkProvider("http://localhost:7070"),
        onchainProvider: new EsploraProvider(ESPLORA_URL.mutinynet),
        storage,
        settlementConfig,
        executorProvider: executor.provider,
    });
    await idle(wallet);
    return { wallet, executor, contractRepository };
}

/** The boot's refresh and the queued rotations, including any a running one queues. */
async function idle(wallet: Wallet) {
    await (wallet as any)._executorBoot;
    let chain: Promise<void>;
    do {
        chain = (wallet as any)._executorBoardChain;
        await chain;
    } while (chain !== (wallet as any)._executorBoardChain);
}

async function renewalsOf(wallet: Wallet): Promise<Contract[]> {
    return (await collectContracts(wallet.contractRepository, { type: ["executor"] })).filter(
        (c) => c.params.template === "renewal",
    );
}

/** The renewal row of the key at `pubKey`, x-only. */
async function twinOf(wallet: Wallet, pubKey: Uint8Array) {
    const key = hex.encode(pubKey);
    return (await renewalsOf(wallet)).find((c) => c.params.owner.slice(2) === key)!;
}

/** Delivers `vtxo_received` for `contract`, as the watcher does, and waits for what it queued. */
async function receiveAt(wallet: Wallet, contract: Contract) {
    const manager = await wallet.getContractManager();
    for (const cb of (manager as any).eventCallbacks as Set<(e: unknown) => void>) {
        cb({
            type: "vtxo_received",
            contractScript: contract.script,
            contract,
            vtxos: [],
            timestamp: Date.now(),
        });
    }
    await (wallet as any)._receiveRotator.drain();
    await idle(wallet);
}

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe("an HD wallet's receive address under an Executor", () => {
    it("is the own address until the app opts in", async () => {
        const { wallet } = await hdWallet({ opted: false });

        expect(await wallet.getAddress()).toBe(ownAddress(wallet));
        expect(await renewalsOf(wallet)).toHaveLength(0);
        await wallet.dispose();
    });

    it("keeps the receive key off the boarding key once the app has opted in", async () => {
        const { wallet } = await hdWallet();

        // both were the identity key before the boot moved boarding
        expect(hex.encode(wallet.boardingTapscript.options.pubKey)).not.toBe(
            hex.encode(wallet.offchainTapscript.options.pubKey),
        );
        const twin = await twinOf(wallet, wallet.offchainTapscript.options.pubKey);
        expect(await wallet.getAddress()).toBe(twin.address);
        await wallet.dispose();
    });

    it("rotates boarding once, when the app opts in during the session", async () => {
        const { wallet } = await hdWallet({ opted: false });
        const manager = (await wallet.getExecutorManager())!;
        const first = await wallet.getBoardingAddress();
        const provider = vi.spyOn(HDDescriptorProvider.prototype, "getNextSigningDescriptor");

        await manager.registerRenewal(
            { renewalWindow: 1000, maxFee: 100, exitDelay: 144 },
            { emulatorPubkey: vectors.emulatorPubkey },
        );
        await wallet.refreshExecutorWatches();
        await wallet.refreshExecutorWatches();

        expect(await wallet.getBoardingAddress()).not.toBe(first);
        expect(provider).toHaveBeenCalledOnce();
        const twin = await twinOf(wallet, wallet.offchainTapscript.options.pubKey);
        expect(await wallet.getAddress()).toBe(twin.address);
        await wallet.dispose();
    });

    it("separates the receive and boarding keys as soon as renewal is registered, with no poll", async () => {
        const { wallet } = await hdWallet({ opted: false });
        const manager = (await wallet.getExecutorManager())!;
        const first = await wallet.getBoardingAddress();
        const refresh = vi.spyOn(wallet, "refreshExecutorWatches");

        await manager.registerRenewal(
            { renewalWindow: 1000, maxFee: 100, exitDelay: 144 },
            { emulatorPubkey: vectors.emulatorPubkey },
        );
        await idle(wallet);

        expect(refresh).not.toHaveBeenCalled();
        expect(await wallet.getBoardingAddress()).not.toBe(first);
        const twin = await twinOf(wallet, wallet.offchainTapscript.options.pubKey);
        expect(await wallet.getAddress()).toBe(twin.address);
        await wallet.dispose();
    });

    it("registers a new twin when the app registers renewal with other params", async () => {
        const { wallet, executor } = await hdWallet();
        const manager = (await wallet.getExecutorManager())!;
        const key = wallet.offchainTapscript.options.pubKey;
        const before = await twinOf(wallet, key);
        const options = { renewalWindow: 2000, maxFee: 100, exitDelay: 144 };
        const registration = { emulatorPubkey: vectors.emulatorPubkey };

        await manager.registerBoarding(options, registration);
        await manager.registerRenewal(options, registration);
        await wallet.refreshExecutorWatches();
        executor.registerDelegation.mockClear();
        await wallet.refreshExecutorWatches();

        const twins = (await renewalsOf(wallet)).filter(
            (c) => c.params.owner.slice(2) === hex.encode(key),
        );
        const after = twins.find((c) => c.params.renewalWindow === "2000")!;
        expect(after.script).not.toBe(before.script);
        expect(await wallet.getAddress()).toBe(after.address);
        expect(executor.registerDelegation).not.toHaveBeenCalled();
        await wallet.dispose();
    });

    it("rotates the receive key once on a receipt at its twin, registering the new twin first", async () => {
        const { wallet, executor } = await hdWallet();
        const before = await twinOf(wallet, wallet.offchainTapscript.options.pubKey);
        const events: string[] = [];
        executor.registerDelegation.mockClear();
        executor.registerDelegation.mockImplementation(
            (
                (original) =>
                async (...args: Parameters<typeof original>) => {
                    events.push("register");
                    return original(...args);
                }
            )(executor.registerDelegation.getMockImplementation()!),
        );
        const swap = wallet.setOffchainTapscriptForRotation.bind(wallet);
        vi.spyOn(wallet, "setOffchainTapscriptForRotation").mockImplementation((tapscript) => {
            events.push("swap");
            swap(tapscript);
        });
        const provider = vi.spyOn(HDDescriptorProvider.prototype, "getNextSigningDescriptor");
        const boarding = await wallet.getBoardingAddress();

        await receiveAt(wallet, before);

        expect(provider).toHaveBeenCalledOnce();
        expect(events).toEqual(["register", "swap"]);
        const after = await twinOf(wallet, wallet.offchainTapscript.options.pubKey);
        expect(after.script).not.toBe(before.script);
        expect(await wallet.getAddress()).toBe(after.address);
        expect(after.metadata?.delegationStatus).toBe("active");
        // the first twin is still live: a payment to the address shown earlier is renewed
        expect(
            (await twinOf(wallet, hex.decode(before.params.owner).subarray(1))).metadata,
        ).toMatchObject({
            delegationStatus: "active",
        });
        expect(await wallet.getBoardingAddress()).toBe(boarding);
        await wallet.dispose();
    });

    it("shows its own address, rotating once, when the Executor refuses the new twin, and repairs it", async () => {
        const { wallet, executor } = await hdWallet();
        const before = await twinOf(wallet, wallet.offchainTapscript.options.pubKey);
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const provider = vi.spyOn(HDDescriptorProvider.prototype, "getNextSigningDescriptor");
        executor.state.refuse = true;

        await receiveAt(wallet, before);

        expect(provider).toHaveBeenCalledOnce();
        expect(await wallet.getAddress()).toBe(ownAddress(wallet));
        expect(ownAddress(wallet)).not.toBe(before.address);
        expect(warn).toHaveBeenCalledWith(
            "Failed to register an executor watch for the new receive address",
            expect.any(Error),
        );

        executor.state.refuse = false;
        await wallet.refreshExecutorWatches();

        const repaired = await twinOf(wallet, wallet.offchainTapscript.options.pubKey);
        expect(await wallet.getAddress()).toBe(repaired.address);
        expect(provider).toHaveBeenCalledOnce();
        await wallet.dispose();
    });

    it("registers the twin the operator signs alone once the watch's emulator key is retired", async () => {
        const { wallet, executor } = await hdWallet();
        const before = await twinOf(wallet, wallet.offchainTapscript.options.pubKey);
        RETIRED_EMULATOR_PUBKEYS.mutinynet = [vectors.emulatorPubkey];
        try {
            executor.registerDelegation.mockClear();
            await receiveAt(wallet, before);
        } finally {
            delete RETIRED_EMULATOR_PUBKEYS.mutinynet;
        }

        expect(executor.registerDelegation.mock.calls.map(([id]) => id)).toEqual([
            DEFAULT_TEMPLATE_IDS.renewal,
        ]);
        const twin = await twinOf(wallet, wallet.offchainTapscript.options.pubKey);
        expect(twin.params.emulatorPubKey).toBeUndefined();
        expect(await wallet.getAddress()).toBe(twin.address);
        await wallet.dispose();
    });

    it("does not try a failing Executor again until the back-off has passed", async () => {
        const { wallet, executor } = await hdWallet();
        const before = await twinOf(wallet, wallet.offchainTapscript.options.pubKey);
        vi.spyOn(console, "warn").mockImplementation(() => {});
        executor.state.refuse = true;
        await receiveAt(wallet, before);
        executor.registerDelegation.mockClear();

        await wallet.refreshExecutorWatches();
        await wallet.refreshExecutorWatches();

        expect(executor.registerDelegation).toHaveBeenCalledOnce();
        await wallet.dispose();
    });

    it("rotates boarding, not receive, on a receipt at the boarding key's contract", async () => {
        const { wallet } = await hdWallet();
        const boardingKey = wallet.boardingTapscript.options.pubKey;
        const boardingContract = await twinOf(wallet, boardingKey);
        const receive = wallet.defaultContractScript;
        const boarding = await wallet.getBoardingAddress();

        await receiveAt(wallet, boardingContract);

        expect(await wallet.getBoardingAddress()).not.toBe(boarding);
        expect(wallet.defaultContractScript).toBe(receive);
        await wallet.dispose();
    });

    it("rotates receive, not boarding, on a receipt at the receive twin", async () => {
        const { wallet } = await hdWallet();
        const twin = await twinOf(wallet, wallet.offchainTapscript.options.pubKey);
        const receive = wallet.defaultContractScript;
        const boarding = await wallet.getBoardingAddress();

        await receiveAt(wallet, twin);

        expect(wallet.defaultContractScript).not.toBe(receive);
        expect(await wallet.getBoardingAddress()).toBe(boarding);
        await wallet.dispose();
    });

    it("rotates on a receipt at a twin whose watch has ended", async () => {
        const { wallet, contractRepository } = await hdWallet();
        const twin = await twinOf(wallet, wallet.offchainTapscript.options.pubKey);
        const ended = { ...twin, metadata: { ...twin.metadata, delegationStatus: "expired" } };
        await contractRepository.saveContract(ended);
        const receive = wallet.defaultContractScript;

        await receiveAt(wallet, ended);

        expect(wallet.defaultContractScript).not.toBe(receive);
        await wallet.dispose();
    });

    describe("the daily refresh", () => {
        /** One twin per receipt, each registered a second after the last; the last is displayed. */
        async function afterThreeReceipts() {
            vi.useFakeTimers({ toFake: ["Date"] });
            const fx = await hdWallet();
            const twins = [await twinOf(fx.wallet, fx.wallet.offchainTapscript.options.pubKey)];
            for (let i = 0; i < 3; i++) {
                vi.setSystemTime(Date.now() + 1000);
                await receiveAt(fx.wallet, twins[i]);
                twins.push(await twinOf(fx.wallet, fx.wallet.offchainTapscript.options.pubKey));
            }
            const [first, oldest, previous, displayed] = twins;
            return { ...fx, first, oldest, previous, displayed };
        }

        const registeredOwners = (executor: Awaited<ReturnType<typeof hdWallet>>["executor"]) =>
            executor.registerDelegation.mock.calls.map(([, variables]) => variables.owner);

        const statusOf = async (wallet: Wallet, twin: Contract) =>
            (await renewalsOf(wallet)).find((c) => c.script === twin.script)?.metadata
                ?.delegationStatus;

        it("revives the displayed receive twin and the newest other key, and ends older twins without a coin", async () => {
            const { wallet, executor, oldest, previous, displayed } = await afterThreeReceipts();
            executor.registerDelegation.mockClear();
            executor.state.status = "expired";
            vi.setSystemTime(Date.now() + DAY_MS);

            await wallet.refreshExecutorWatches();

            expect(registeredOwners(executor)).toContain(displayed.params.owner);
            expect(registeredOwners(executor)).toContain(previous.params.owner);
            expect(registeredOwners(executor)).not.toContain(oldest.params.owner);
            expect(await statusOf(wallet, displayed)).toBe("active");
            expect(await statusOf(wallet, oldest)).toBe("expired");
            await wallet.dispose();
        });

        it("revives an older twin that holds an unspent coin, though the Executor lost it", async () => {
            const { wallet, executor, oldest, displayed } = await afterThreeReceipts();
            await saveVtxosForContract(wallet.walletRepository, oldest, [
                createMockExtendedVtxo({ script: oldest.script }),
            ]);
            executor.registerDelegation.mockClear();
            executor.state.status = "missing";
            vi.setSystemTime(Date.now() + DAY_MS);

            await wallet.refreshExecutorWatches();

            expect(registeredOwners(executor)).toContain(oldest.params.owner);
            expect(await statusOf(wallet, oldest)).toBe("active");
            expect(await statusOf(wallet, displayed)).toBe("active");
            await wallet.dispose();
        });

        it("ends an older twin whose coins are all spent", async () => {
            const { wallet, executor, oldest } = await afterThreeReceipts();
            await saveVtxosForContract(wallet.walletRepository, oldest, [
                createMockExtendedVtxo({
                    script: oldest.script,
                    isSpent: true,
                    spentBy: "cc".repeat(32),
                }),
            ]);
            executor.registerDelegation.mockClear();
            executor.state.status = "expired";
            vi.setSystemTime(Date.now() + DAY_MS);

            await wallet.refreshExecutorWatches();

            expect(registeredOwners(executor)).not.toContain(oldest.params.owner);
            expect(await statusOf(wallet, oldest)).toBe("expired");
            await wallet.dispose();
        });
    });
});

describe("a collab exit the Executor does not process", () => {
    const HOUR_MS = 60 * 60 * 1000;

    /** A collab-exit contract paying `program` (a 20-byte hex key hash), watched by `wallet`. */
    async function addExit(wallet: Wallet, program = "751e76e8199196d454941c45d1b3a323f1433bd6") {
        const { script } = collabExitContract(
            {
                batchCosignerPubkey: vectors.batchCosignerPubkey,
                operatorPubkey: vectors.operatorPubkey,
            },
            await wallet.identity.compressedPublicKey(),
            hex.decode(`0014${program}`),
            { exitDelay: 144, maxFee: 1000 },
        );
        return (await wallet.getContractManager()).createContract({
            type: "arkade",
            params: serializeArkadeContractParams({
                program: script.program,
                args: script.args,
                operatorKey: script.keys.operatorKey,
            }),
            script: hex.encode(script.pkScript),
            address: script.address(wallet.network.hrp, wallet.operatorPubkey).encode(),
            metadata: {
                [COLLAB_EXIT_DESTINATION_KEY]: "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx",
            },
        });
    }

    /** A wallet holding a collab-exit contract, and a way to give it coins. */
    async function withExitContract(options?: Parameters<typeof hdWallet>[0]) {
        const { wallet } = await hdWallet({ opted: false, ...options });
        const contract = await addExit(wallet);
        const coin = (fill: string, age: number, overrides: Partial<ExtendedVirtualCoin> = {}) =>
            createMockExtendedVtxo({
                txid: fill.repeat(32),
                value: 10_304,
                script: contract.script,
                createdAt: new Date(Date.now() - age),
                ...overrides,
            });
        const give = (...coins: ExtendedVirtualCoin[]) =>
            saveVtxosForContract(wallet.walletRepository, contract, coins);
        return { wallet, contract, coin, give };
    }

    /** Both halves of a pass: the offchain sends, then the batch recoveries. */
    const pass = (wallet: Wallet) =>
        Promise.all([wallet.reclaimCollabExits(), wallet.recoverCollabExits()]);

    /** What the wallet's VtxoManager is asked to settle, instead of settling it. */
    function recovering(wallet: Wallet) {
        const recoverCollabExitCoin = vi.fn(async (_coin: ExtendedVirtualCoin) => "txRECOVERED");
        vi.spyOn(wallet, "getVtxoManager").mockResolvedValue({ recoverCollabExitCoin } as never);
        return recoverCollabExitCoin;
    }

    it("is sent back to the wallet's address after an hour", async () => {
        const { wallet, coin, give } = await withExitContract();
        await give(coin("aa", 61 * 60 * 1000), coin("bb", 59 * 60 * 1000));
        const send = vi.spyOn(wallet, "send").mockResolvedValue("txBACK");

        await wallet.reclaimCollabExits();

        expect(send).toHaveBeenCalledOnce();
        const [{ recipients, selectedVtxos }] = send.mock.calls[0] as [SendParams];
        expect(recipients).toEqual([{ address: await wallet.getAddress(), amount: 10_304 }]);
        expect(selectedVtxos!.map((v) => v.txid)).toEqual(["aa".repeat(32)]);
        await wallet.dispose();
    });

    it("sends a live coin back and settles an expired or swept one", async () => {
        const { wallet, coin, give } = await withExitContract({ settlementConfig: {} });
        const live = coin("aa", 2 * HOUR_MS);
        const expired = coin("bb", 2 * HOUR_MS, { expiresAt: new Date(Date.now() - 1_000) });
        const swept = coin("cc", 2 * HOUR_MS, { isSwept: true });
        await give(live, expired, swept);
        const send = vi.spyOn(wallet, "send").mockResolvedValue("txBACK");
        const recover = recovering(wallet);

        await pass(wallet);

        expect(send).toHaveBeenCalledOnce();
        expect((send.mock.calls[0][0] as SendParams).selectedVtxos!.map((v) => v.txid)).toEqual([
            live.txid,
        ]);
        expect(recover.mock.calls.map(([c]) => (c as ExtendedVirtualCoin).txid).sort()).toEqual([
            expired.txid,
            swept.txid,
        ]);
        await wallet.dispose();
    });

    it("only warns about an expired coin when settlement is off, and still sends a live one back", async () => {
        const { wallet, coin, give } = await withExitContract({ settlementConfig: false });
        const expired = coin("bb", 2 * HOUR_MS, { isSwept: true });
        await give(coin("aa", 2 * HOUR_MS), expired);
        const send = vi.spyOn(wallet, "send").mockResolvedValue("txBACK");
        const recover = recovering(wallet);
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

        await pass(wallet);
        await pass(wallet);

        expect(send).toHaveBeenCalledTimes(2);
        expect(recover).not.toHaveBeenCalled();
        // once, naming the coin and the way out
        const warned = warn.mock.calls.filter(([m]) => String(m).includes(`${expired.txid}:0`));
        expect(warned).toHaveLength(1);
        expect(String(warned[0][0])).toContain("settle({ inputs })");
        await wallet.dispose();
    });

    it("leaves a coin held by reserveVtxos alone, even one reserved while the pass runs", async () => {
        const { wallet, coin, give } = await withExitContract({ settlementConfig: {} });
        const held = coin("aa", 2 * HOUR_MS);
        const late = coin("bb", 2 * HOUR_MS);
        const heldExpired = coin("cc", 2 * HOUR_MS, { isSwept: true });
        await give(held, late, heldExpired);
        wallet.reserveVtxos([
            { txid: held.txid, vout: 0 },
            { txid: heldExpired.txid, vout: 0 },
        ]);
        const send = vi.spyOn(wallet, "send").mockResolvedValue("txBACK");
        const recover = recovering(wallet);
        // reserved after the pass read the coins, before it sends
        const getAddress = wallet.getAddress.bind(wallet);
        vi.spyOn(wallet, "getAddress").mockImplementationOnce(async () => {
            wallet.reserveVtxos([{ txid: late.txid, vout: 0 }]);
            return getAddress();
        });

        await pass(wallet);

        expect(send).not.toHaveBeenCalled();
        expect(recover).not.toHaveBeenCalled();
        await wallet.dispose();
    });

    const deleteProof = { proof: "", message: { type: "delete", expire_at: 0 } };

    /**
     * A real recovery held at its batch, beside a live coin a reclaim sends back. `commit` ends
     * every batch pending. Only the operator and the offchain submission are stubbed.
     */
    async function batchPending(storage?: StorageConfig) {
        const exit = await withExitContract({ settlementConfig: {}, storage });
        const { wallet, coin, give } = exit;
        const live = coin("aa", 2 * HOUR_MS);
        const swept = coin("bb", 2 * HOUR_MS, { isSwept: true });
        await give(live, swept);
        const w = wallet as any;
        const sign = vi
            .spyOn(w, "makeRegisterIntentSignature")
            .mockResolvedValue({ proof: "", message: {} });
        vi.spyOn(w, "makeDeleteIntentSignature").mockResolvedValue(deleteProof);
        vi.spyOn(w, "createBatchHandler").mockReturnValue({});
        vi.spyOn(w.arkProvider, "getEventStream").mockImplementation(async function* () {});
        const register = vi.spyOn(w.arkProvider, "registerIntent").mockResolvedValue("intent");
        vi.spyOn(w.arkProvider, "deleteIntent").mockResolvedValue(undefined);
        const batches: (() => void)[] = [];
        const join = vi
            .spyOn(Batch, "join")
            .mockImplementation(() => new Promise((r) => batches.push(() => r("txCOMMIT"))));
        const commit = () => batches.forEach((end) => end());
        const submit = vi
            .spyOn(w, "_buildAndSubmitOffchainTx")
            .mockResolvedValue({ arkTxid: "txBACK", signedCheckpointTxs: [] });
        vi.spyOn(w, "updateDbAfterOffchainTx").mockResolvedValue(undefined);
        const start = async () => {
            const recovery = wallet.recoverCollabExits();
            await vi.waitFor(() => expect(join).toHaveBeenCalled());
            return { recovery, commit };
        };
        return { ...exit, live, swept, sign, register, submit, join, start };
    }

    /** Holds the next call of `spy` until `release`, then answers with `result`. */
    function held<T>(spy: any, result: () => Promise<T>) {
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        spy.mockImplementationOnce(async () => {
            await gate;
            return result();
        });
        return () => release();
    }

    it("sends a live coin back and disposes while a recovery waits for its batch", async () => {
        const { wallet, live, submit, start } = await batchPending();
        const { recovery, commit } = await start();

        await wallet.reclaimCollabExits();

        expect(submit).toHaveBeenCalledOnce();
        expect((submit.mock.calls[0][0] as ExtendedVirtualCoin[]).map((c) => c.txid)).toEqual([
            live.txid,
        ]);
        await wallet.dispose();
        commit();
        await recovery;
    });

    it("refuses to settle the coin a recovery waiting for its batch holds", async () => {
        const { wallet, swept, register, start } = await batchPending();
        const { recovery, commit } = await start();
        const outputs = [{ address: await wallet.getAddress(), amount: 10_000n }];

        await expect(wallet.settle({ inputs: [swept], outputs })).rejects.toMatchObject({
            name: "VtxoReservedError",
            holder: "in-flight",
        });

        // a second registration would have the operator delete the recovery's intent
        expect(register).toHaveBeenCalledOnce();
        commit();
        await recovery;
        await wallet.dispose();
    });

    it("refuses to send the coin a recovery waiting for its batch holds, and keeps it held", async () => {
        const { wallet, swept, submit, start } = await batchPending();
        const { recovery, commit } = await start();
        const address = await wallet.getAddress();
        const refused = { name: "VtxoReservedError", holder: "in-flight" };

        await expect(
            wallet.send({ recipients: [{ address, amount: swept.value }], selectedVtxos: [swept] }),
        ).rejects.toMatchObject(refused);
        expect(submit).not.toHaveBeenCalled();
        await expect(
            wallet.settle({ inputs: [swept], outputs: [{ address, amount: 10_000n }] }),
        ).rejects.toMatchObject(refused);

        commit();
        await recovery;
        await wallet.dispose();
    });

    it("registers nothing when disposed while a recovery prices its coin", async () => {
        const { wallet, register, sign } = await batchPending();
        const info = await wallet.arkProvider.getInfo();
        const getInfo = vi.spyOn(wallet.arkProvider, "getInfo");
        const release = held(getInfo, async () => info);
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

        const recovery = wallet.recoverCollabExits();
        await vi.waitFor(() => expect(getInfo).toHaveBeenCalled());
        await wallet.dispose();
        const restarted = restarts(wallet);
        release();
        await recovery;

        expect(restarted).not.toHaveBeenCalled();
        expect(sign).not.toHaveBeenCalled();
        expect(register).not.toHaveBeenCalled();
        expect(warn.mock.calls.filter(([m]) => String(m).includes("recover"))).toEqual([]);
    });

    it("registers nothing when disposed while a recovery signs its intent", async () => {
        const { wallet, contract, register, sign } = await batchPending();
        const release = held(sign, async () => ({ proof: "", message: {} }));

        const recovery = wallet.recoverCollabExits();
        await vi.waitFor(() => expect(sign).toHaveBeenCalled());
        const disposed = wallet.dispose();
        release();
        await Promise.all([disposed, recovery]);

        expect(register).not.toHaveBeenCalled();
        const [row] = await collectContracts(wallet.contractRepository, {
            script: contract.script,
        });
        expect(row.metadata?.collabExitRecovery).toEqual({});
    });

    it("saves a recovery that commits after dispose, with no new contract manager", async () => {
        const { wallet, contract, swept, start } = await batchPending();
        const { recovery, commit } = await start();
        await wallet.dispose();
        const restarted = restarts(wallet);

        commit();
        await recovery;

        expect(restarted).not.toHaveBeenCalled();
        const rows = await getVtxosForContract(wallet.walletRepository, contract);
        expect(rows.find((v) => v.txid === swept.txid)).toMatchObject({
            isSpent: true,
            settledBy: "txCOMMIT",
        });
    });

    it("waits at dispose for a recovery that is reading its coins", async () => {
        const { wallet, register } = await batchPending();
        const manager = await wallet.getContractManager();
        const getContracts = manager.getContracts.bind(manager);
        const read = vi.spyOn(manager, "getContracts");
        const release = held(read, () => getContracts({ type: "arkade", watch: ["watched"] }));

        const recovery = wallet.recoverCollabExits();
        await vi.waitFor(() => expect(read).toHaveBeenCalled());
        let over = false;
        const disposed = wallet.dispose().then(() => (over = true));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(over).toBe(false);
        const restarted = restarts(wallet);
        release();
        await Promise.all([disposed, recovery]);

        expect(restarted).not.toHaveBeenCalled();
        expect(register).not.toHaveBeenCalled();
    });

    it("reads nothing when the Web Lock of a recovery is granted after dispose", async () => {
        const { wallet } = await batchPending();
        let grant!: () => void;
        const granted = new Promise<void>((r) => (grant = r));
        const request = vi.fn(async (_name: string, _options: unknown, run: any) => {
            await granted;
            return run({});
        });
        vi.stubGlobal("navigator", { locks: { request } });

        const recovery = wallet.recoverCollabExits();
        await wallet.dispose();
        const restarted = restarts(wallet);
        grant();
        await recovery;

        expect(request).toHaveBeenCalledOnce();
        expect(restarted).not.toHaveBeenCalled();
    });

    describe("the Web Lock of a recovery", () => {
        const LOCK = "arkade-collab-exit-recover";

        /** Web Locks shared by every wallet of the test; returns the names held. */
        function webLocks() {
            const held = new Map<string, Promise<void>>();
            const request = async (name: string, options: LockOptions, run: any) => {
                if (options.ifAvailable && held.has(name)) return run(null);
                while (held.has(name)) await held.get(name);
                let free!: () => void;
                held.set(name, new Promise((r) => (free = r)));
                try {
                    return await run({});
                } finally {
                    held.delete(name);
                    free();
                }
            };
            vi.stubGlobal("navigator", { locks: { request } });
            return held;
        }

        const storageOf = (intents: boolean): StorageConfig => ({
            walletRepository: new InMemoryWalletRepository(),
            contractRepository: new InMemoryContractRepository(),
            ...(intents && { intentRepository: new InMemoryBatchRegistrationRepository() }),
        });

        /** Another tab: a second wallet on the same storage, and what it registers. */
        async function secondTab(storage: StorageConfig) {
            const proto = Wallet.prototype as any;
            vi.spyOn(proto, "makeRegisterIntentSignature").mockResolvedValue({
                proof: "",
                message: {},
            });
            vi.spyOn(proto, "makeDeleteIntentSignature").mockResolvedValue(deleteProof);
            const register = vi
                .spyOn(RestArkProvider.prototype, "registerIntent")
                .mockResolvedValue("intent-2");
            vi.spyOn(RestArkProvider.prototype, "deleteIntent").mockResolvedValue(undefined);
            vi.spyOn(RestArkProvider.prototype, "getEventStream").mockImplementation(
                async function* () {},
            );
            const { wallet } = await hdWallet({ opted: false, settlementConfig: {}, storage });
            return { wallet, register };
        }

        it("is held until the intent is stored, then released before the batch ends", async () => {
            const locks = webLocks();
            const { wallet, sign, start } = await batchPending(storageOf(true));
            const finishSigning = held(sign, async () => ({ proof: "", message: {} }) as never);
            const started = start();
            await vi.waitFor(() => expect(sign).toHaveBeenCalled());
            expect(locks.has(LOCK)).toBe(true);

            finishSigning();
            const { recovery, commit } = await started;

            expect(locks.has(LOCK)).toBe(false);
            commit();
            await recovery;
            await wallet.dispose();
        });

        it("lets a second tab recover the coin whose intent it released at boot", async () => {
            webLocks();
            const storage = storageOf(true);
            const { wallet, start } = await batchPending(storage);
            const { recovery, commit } = await start();

            const second = await secondTab(storage);

            await vi.waitFor(() => expect(second.register).toHaveBeenCalledOnce());
            commit();
            await recovery;
            await Promise.all([wallet.dispose(), second.wallet.dispose()]);
        });

        it("is held through the batch when no intent is stored to lock the coin", async () => {
            const locks = webLocks();
            const storage = storageOf(false);
            const { wallet, start } = await batchPending(storage);
            const { recovery, commit } = await start();
            expect(locks.has(LOCK)).toBe(true);

            // registering the coin again would have the operator drop the first intent
            const second = await secondTab(storage);
            await second.wallet.recoverCollabExits();

            expect(second.register).not.toHaveBeenCalled();
            commit();
            await recovery;
            await Promise.all([wallet.dispose(), second.wallet.dispose()]);
        });

        it("recovers a coin that expires while an earlier recovery waits for its batch", async () => {
            webLocks();
            const { wallet, coin, give, register, join, start } = await batchPending(
                storageOf(true),
            );
            register.mockResolvedValueOnce("intent-1").mockResolvedValueOnce("intent-2");
            const { recovery, commit } = await start();
            const late = coin("cc", 2 * HOUR_MS, { isSwept: true });
            await give(late);
            const settle = vi.spyOn(wallet as any, "settleCollabExitRecovery");

            const next = wallet.recoverCollabExits();
            await vi.waitFor(() => expect(join).toHaveBeenCalledTimes(2));

            // the first coin is still in flight: only the new one is settled
            expect(settle.mock.calls.map(([p]: any) => p.inputs[0].txid)).toEqual([late.txid]);
            commit();
            await Promise.all([recovery, next]);
            await wallet.dispose();
        });

        it("does not hold a second coin back while the first waits for its batch", async () => {
            webLocks();
            const { wallet, contract, coin, give, register, join, start } = await batchPending(
                storageOf(true),
            );
            await give(coin("cc", 2 * HOUR_MS, { isSwept: true }));
            register.mockResolvedValueOnce("intent-1").mockResolvedValueOnce("intent-2");

            const { recovery, commit } = await start();
            await vi.waitFor(() => expect(join).toHaveBeenCalledTimes(2));

            commit();
            await recovery;
            const rows = await getVtxosForContract(wallet.walletRepository, contract);
            expect(rows.filter((v) => v.settledBy === "txCOMMIT")).toHaveLength(2);
            await wallet.dispose();
        });
    });

    /**
     * A quoted payment through the rail that `send` funds into an exit contract, reading its exit
     * from the wallet for real. The contract already holds the coin of txid `funding`.
     */
    async function quotedExit() {
        const { wallet, contract, coin, give } = await withExitContract();
        const funding = coin("aa", 0);
        await give(funding);
        const send = vi.spyOn(wallet, "send").mockResolvedValue(funding.txid);
        vi.spyOn(wallet, "getSpendableVtxos").mockResolvedValue([
            createMockExtendedVtxo({
                value: 100_000,
                expiresAt: new Date(Date.now() + HOUR_MS * 24),
            }),
        ] as never);
        const status = new ExecutorManagerImpl({} as never, wallet);
        const executor = {
            supportsCollabExit: async () => true,
            registerCollabExit: async () => ({ address: contract.address }),
            collabExitStatus: vi.fn(status.collabExitStatus.bind(status)),
        };
        const quote = await collabExitRail({ executor: async () => executor as never }).quote(
            { raw: "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx", amount: 10_000 },
            { wallet, prefs: {} } as never,
        );
        return { wallet, executor, quote, send, funding };
    }
    const restarts = (wallet: Wallet) => vi.spyOn(wallet as any, "initializeContractManager");
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

    it("does not start the contract manager again for a payment pending at dispose", async () => {
        vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
        const { wallet, executor, quote } = await quotedExit();
        const handle = await quote.send();
        await vi.waitFor(() => expect(executor.collabExitStatus).toHaveBeenCalled());

        await wallet.dispose();
        const restarted = restarts(wallet);
        await vi.advanceTimersByTimeAsync(5 * 60_000);

        expect(restarted).not.toHaveBeenCalled();
        expect(handle.status).toBe("sent");
    });

    it("does not start the contract manager again for a read queued before dispose", async () => {
        const { wallet, executor, quote } = await quotedExit();
        let answer!: (status: { status: "pending" }) => void;
        executor.collabExitStatus.mockReturnValueOnce(new Promise((r) => (answer = r)));
        const subscribe = vi.spyOn(await wallet.getContractManager(), "onContractEvent");
        const handle = await quote.send();
        await vi.waitFor(() => expect(executor.collabExitStatus).toHaveBeenCalled());
        // an event during the first read queues a second behind it
        subscribe.mock.calls.at(-1)![0]({ type: "connection_reset", timestamp: 1 });

        await wallet.dispose();
        const restarted = restarts(wallet);
        answer({ status: "pending" });
        await flush();

        expect(restarted).not.toHaveBeenCalled();
        expect(executor.collabExitStatus).toHaveBeenCalledTimes(1);
        expect(handle.status).toBe("sent");
    });

    it("does not watch a payment disposed while funding", async () => {
        // the rail alone: the real `send`, mocked here, starts a new manager to record its spend
        const { wallet, executor, quote, send, funding } = await quotedExit();
        let restarted: ReturnType<typeof restarts> | undefined;
        send.mockImplementation(async () => {
            await wallet.dispose();
            restarted = restarts(wallet);
            return funding.txid;
        });

        const handle = await quote.send();
        await vi.waitFor(() => expect(handle.status).toBe("sent"));
        await flush();

        expect(restarted).not.toHaveBeenCalled();
        expect(executor.collabExitStatus).not.toHaveBeenCalled();
    });

    describe("the loop", () => {
        /** Only the loop's timer is left to advance: the stubbed stream reconnects all the time. */
        async function quiet(wallet: Wallet) {
            await ((await wallet.getContractManager()) as any).watcher.stopWatching();
        }

        it("runs a pass every ten minutes, also with settlement off and after a failed one", async () => {
            vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
            const { wallet } = await hdWallet({ opted: false, settlementConfig: false });
            await quiet(wallet);
            const reclaim = vi.spyOn(wallet, "reclaimCollabExits");
            const recover = vi.spyOn(wallet, "recoverCollabExits");
            // the first pass reads nothing
            vi.spyOn(wallet, "getContractManager")
                .mockRejectedValueOnce(new Error("offline"))
                .mockRejectedValueOnce(new Error("offline"));
            const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
            // the startup pass ran before the spy; the next is ten minutes on
            await vi.advanceTimersByTimeAsync(9 * 60_000);
            expect(reclaim).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(60_000);
            expect(reclaim).toHaveBeenCalledTimes(1);
            expect(recover).toHaveBeenCalledTimes(1);
            expect(warn).toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(10 * 60_000);
            expect(reclaim).toHaveBeenCalledTimes(2);
            expect(recover).toHaveBeenCalledTimes(2);
            await wallet.dispose();
        });

        it("starts with one pass after the executor refresh", async () => {
            const order: string[] = [];
            const refresh = vi
                .spyOn(Wallet.prototype, "refreshExecutorWatches")
                .mockImplementation(async () => void order.push("refresh"));
            const reclaim = vi
                .spyOn(Wallet.prototype, "reclaimCollabExits")
                .mockImplementation(async () => void order.push("pass"));
            const { wallet } = await withExitContract();
            expect(order).toEqual(["refresh", "pass"]);
            refresh.mockRestore();
            reclaim.mockRestore();
            await wallet.dispose();
        });

        it("stops on dispose", async () => {
            vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
            const { wallet } = await hdWallet({ opted: false });
            await wallet.dispose();
            const read = vi.spyOn(wallet, "getContractManager");

            await vi.advanceTimersByTimeAsync(60 * 60_000);
            expect(read).not.toHaveBeenCalled();
            await pass(wallet);
            expect(read).not.toHaveBeenCalled();
        });
    });

    describe("the retirement of finished exits", () => {
        const MINUTE_MS = 60_000;
        const pastGrace = () =>
            vi.setSystemTime(Date.now() + COLLAB_EXIT_WATCH_GRACE_MS + MINUTE_MS);

        /** The wallet's contracts that are watched, by script. */
        async function watched(wallet: Wallet) {
            const manager = await wallet.getContractManager();
            return new Set(
                (await manager.getContracts({ watch: ["watched"] })).map((c) => c.script),
            );
        }

        /** What a fresh sync finds: `coins(script)` for each row asked about, or a failure. */
        async function freshSync(
            wallet: Wallet,
            coins: (script: string) => ExtendedVirtualCoin[] | Error,
        ) {
            const manager = await wallet.getContractManager();
            return vi.spyOn(manager, "getContractsWithVtxos").mockImplementation(async (filter) => {
                const rows = await manager.getContracts(filter);
                return rows.map((contract) => {
                    const found = coins(contract.script);
                    if (found instanceof Error) throw found;
                    return { contract, vtxos: found as never };
                });
            });
        }

        it("stops watching 20 spent exits, and subscribes to the wallet's own scripts again", async () => {
            vi.useFakeTimers({ toFake: ["Date"] });
            const { wallet } = await hdWallet({ opted: false });
            const subscribe = vi.spyOn(RestIndexerProvider.prototype, "subscribeForScripts");
            const before = await watched(wallet);
            const exits = [];
            for (let i = 0; i < 20; i++) {
                exits.push(await addExit(wallet, i.toString(16).padStart(2, "0").repeat(20)));
            }
            expect(await watched(wallet)).toEqual(
                new Set([...before, ...exits.map((e) => e.script)]),
            );
            await freshSync(wallet, (script) => [
                createMockExtendedVtxo({ script, isSpent: true, spentBy: "ee".repeat(32) }),
            ]);
            pastGrace();

            await wallet.reclaimCollabExits();

            expect(await watched(wallet)).toEqual(before);
            const last = subscribe.mock.calls.at(-1)?.[0] ?? [];
            for (const { script } of exits) expect(last).not.toContain(script);
            for (const script of before) expect(last).toContain(script);
            await wallet.dispose();
        });

        it.each([
            ["an unspent coin", {}],
            ["an expired coin", { expiresAt: new Date(Date.now() - 1_000) }],
            ["a swept coin", { isSwept: true }],
            ["an unrolled coin", { isUnrolled: true }],
        ])("keeps watching a row with %s", async (_name, overrides) => {
            vi.useFakeTimers({ toFake: ["Date"] });
            const { wallet, contract } = await withExitContract();
            await freshSync(wallet, (script) => [
                createMockExtendedVtxo({ script, txid: "aa".repeat(32), ...overrides }),
            ]);
            pastGrace();

            await wallet.reclaimCollabExits();

            expect(await watched(wallet)).toContain(contract.script);
            await wallet.dispose();
        });

        it("keeps watching a row registered five minutes ago, and syncs nothing for it", async () => {
            vi.useFakeTimers({ toFake: ["Date"] });
            const { wallet, contract } = await withExitContract();
            const sync = await freshSync(wallet, () => []);
            vi.setSystemTime(Date.now() + 5 * MINUTE_MS);

            await wallet.reclaimCollabExits();

            expect(await watched(wallet)).toContain(contract.script);
            expect(sync).not.toHaveBeenCalled();
            await wallet.dispose();
        });

        it("keeps watching after a failed sync, and retires at the next pass", async () => {
            vi.useFakeTimers({ toFake: ["Date"] });
            const { wallet, contract } = await withExitContract();
            const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
            let offline = true;
            await freshSync(wallet, () => (offline ? new Error("offline") : []));
            pastGrace();

            await wallet.reclaimCollabExits();
            expect(await watched(wallet)).toContain(contract.script);
            expect(warn).toHaveBeenCalled();

            offline = false;
            await wallet.reclaimCollabExits();
            expect(await watched(wallet)).not.toContain(contract.script);
            await wallet.dispose();
        });

        it("keeps the coins and the row, so history and getVtxos read the same", async () => {
            vi.useFakeTimers({ toFake: ["Date"] });
            const { wallet, contract, coin, give } = await withExitContract();
            const spent = coin("aa", 30 * MINUTE_MS, { isSpent: true, spentBy: "ee".repeat(32) });
            await give(spent);
            const manager = await wallet.getContractManager();
            const read = async () => ({
                vtxos: await wallet.getVtxos({ withRecoverable: true, withUnrolled: true }),
                stored: (await manager.getStoredContractsWithVtxos({ script: contract.script }))[0]
                    .vtxos,
                history: await wallet.getTransactionHistory(),
            });
            const before = await read();
            await freshSync(wallet, () => [spent]);
            pastGrace();

            await wallet.reclaimCollabExits();

            const [row] = await manager.getContracts({ script: contract.script });
            expect(row.watch).toBe("retained");
            expect(await read()).toEqual(before);
            await wallet.dispose();
        });

        it("watches a retired row again before a send that waited past the grace pays it", async () => {
            vi.useFakeTimers({ toFake: ["Date"] });
            const { wallet, contract } = await withExitContract();
            const w = wallet as any;
            await freshSync(wallet, () => []);
            let atSubmit: Set<string> | undefined;
            vi.spyOn(w, "_buildAndSubmitOffchainTx").mockImplementation(async () => {
                atSubmit = await watched(wallet);
                return { arkTxid: "ab".repeat(32), signedCheckpointTxs: [] };
            });
            vi.spyOn(w, "updateDbAfterOffchainTx").mockResolvedValue(undefined);
            const funding = createMockExtendedVtxo({
                txid: "cc".repeat(32),
                value: 10_304,
                script: wallet.defaultContractScript,
            });
            // another spend holds the lock while the exit's funding waits for it
            let release!: () => void;
            const busy = w._withTxLock(() => new Promise<void>((r) => (release = r)));
            const send = wallet.send({
                recipients: [{ address: contract.address, amount: 10_304 }],
                selectedVtxos: [funding],
            });
            pastGrace();
            await wallet.reclaimCollabExits();
            expect(await watched(wallet)).not.toContain(contract.script);

            release();
            await busy;
            await send;

            expect(atSubmit).toContain(contract.script);
            // the grace starts over, so the next pass does not undo it
            await wallet.reclaimCollabExits();
            expect(await watched(wallet)).toContain(contract.script);
            await wallet.dispose();
        });

        it("keeps watching a row whose coin shows up at the retiring sync", async () => {
            vi.useFakeTimers({ toFake: ["Date"] });
            const { wallet, contract, coin } = await withExitContract();
            const late = coin("aa", 0);
            // empty when the pass reads it, funded by the time it retires
            await freshSync(wallet, () => []);
            const manager = await wallet.getContractManager();
            const retire = manager.setContractWatchState.bind(manager);
            const indexer = vi.spyOn(RestIndexerProvider.prototype, "getVtxos");
            vi.spyOn(manager, "setContractWatchState").mockImplementation(async (script, watch) => {
                if (watch === "retained") {
                    indexer.mockResolvedValueOnce({ vtxos: [late] });
                }
                await retire(script, watch);
            });
            pastGrace();

            await wallet.reclaimCollabExits();

            const [row] = await manager.getStoredContractsWithVtxos({ script: contract.script });
            expect(row.vtxos.map((v) => v.txid)).toEqual([late.txid]);
            expect(await watched(wallet)).toContain(contract.script);
            await wallet.dispose();
        });

        it("does not retire a row registered while the pass waits on the lock", async () => {
            vi.useFakeTimers({ toFake: ["Date"] });
            const { wallet, contract } = await withExitContract();
            const manager = await wallet.getContractManager();
            const sync = await freshSync(wallet, () => []);
            pastGrace();
            // a registration holds the rows; the pass reaches its retirement and queues behind it
            let release!: () => void;
            const registering = withCollabExitRows(
                () =>
                    new Promise<void>((resolve) => {
                        release = resolve;
                    }),
            );
            const pass = wallet.reclaimCollabExits();
            await vi.waitFor(() => expect(release).toBeDefined());
            // the pass has synced, so its next step is the lock
            await vi.waitFor(() => expect(sync).toHaveBeenCalled());
            await new Promise((resolve) => setTimeout(resolve, 20));
            await manager.updateContract(contract.script, {
                metadata: {
                    ...contract.metadata,
                    [COLLAB_EXIT_REGISTERED_KEY]: Date.now(),
                },
            });
            release();
            await registering;
            await pass;

            expect(await watched(wallet)).toContain(contract.script);
            await wallet.dispose();
        });
    });

    describe("the recovery of a coin through a batch", () => {
        it("skips a coin that leaves under dust", async () => {
            const { wallet, coin, give } = await withExitContract({
                settlementConfig: {},
            });
            const tiny = coin("bb", 2 * HOUR_MS, { isSwept: true, value: 500 });
            await give(tiny);
            const settle = vi.spyOn(wallet, "settle");
            const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

            await expect(
                (await wallet.getVtxoManager()).recoverCollabExitCoin(tiny as never, (params) =>
                    wallet.settle(params),
                ),
            ).resolves.toBeUndefined();

            expect(settle).not.toHaveBeenCalled();
            expect(warn).toHaveBeenCalled();
            await wallet.dispose();
        });
    });

    describe("the record of a wallet spend of a collab-exit coin", () => {
        // `Wallet.settle` writes it for every input, whoever called: the reclaim pass, a manual
        // `settle({ inputs })` or anything else.
        const rowOf = async (wallet: any, script: string) =>
            (await (await wallet.getContractManager()).getContracts({ script }))[0];
        const edit = async (wallet: any, coins: unknown[], change: CollabExitMarkEdit) =>
            wallet.editCollabExitRecovery(await wallet.getContractManager(), coins, change);

        const recordOf = async (wallet: any, script: string) =>
            (await rowOf(wallet, script)).metadata?.collabExitRecovery;

        /** `wallet.settle` on `coins`, real up to the operator; `join`, if given, is the batch. */
        async function settling(wallet: Wallet, coins: unknown[], join?: () => Promise<string>) {
            const w = wallet as any;
            vi.spyOn(w, "makeRegisterIntentSignature").mockResolvedValue({
                proof: "",
                message: {},
            });
            vi.spyOn(w, "makeDeleteIntentSignature").mockResolvedValue({ proof: "", message: {} });
            vi.spyOn(w, "createBatchHandler").mockReturnValue({});
            vi.spyOn(w, "updateDbAfterSettle").mockResolvedValue(undefined);
            vi.spyOn(w.arkProvider, "getEventStream").mockImplementation(async function* () {});
            const register = vi.spyOn(w.arkProvider, "registerIntent").mockResolvedValue("intent");
            const release = vi.spyOn(w.arkProvider, "deleteIntent").mockResolvedValue(undefined);
            if (join) vi.spyOn(Batch, "join").mockImplementation(join);
            const address = await wallet.getAddress();
            const settle = () =>
                wallet.settle({ inputs: coins as never, outputs: [{ address, amount: 10_000n }] });
            return { settle, register, release };
        }

        async function sweptExit() {
            const exit = await withExitContract();
            const swept = exit.coin("bb", 2 * HOUR_MS, { isSwept: true });
            await exit.give(swept);
            return { ...exit, swept, outpoint: `${swept.txid}:0` };
        }

        it("lists the outpoint before the batch of a manual settle, and the commitment after it", async () => {
            const { wallet, contract, swept, outpoint } = await sweptExit();
            let during: any;
            const { settle } = await settling(wallet, [swept], async () => {
                during = await recordOf(wallet, contract.script);
                return "txCOMMIT";
            });

            await settle();

            // one entry, under the attempt's id; the unreadable stub proof falls back to the outpoint
            expect(Object.values(during[outpoint])).toEqual([outpoint]);
            const { metadata } = await rowOf(wallet, contract.script);
            expect(metadata?.collabExitRecovery).toEqual({ [outpoint]: "txCOMMIT" });
            // the destination that marks the row is kept
            expect(metadata?.[COLLAB_EXIT_DESTINATION_KEY]).toBeDefined();
            await wallet.dispose();
        });

        it("refuses a hold placed while the record is written", async () => {
            const { wallet, swept } = await sweptExit();
            const { settle } = await settling(wallet, [swept], async () => "txCOMMIT");
            const real = (wallet as any).editCollabExitRecovery.bind(wallet);
            let hold: unknown;
            vi.spyOn(wallet as any, "editCollabExitRecovery").mockImplementationOnce(
                async (...args: unknown[]) => {
                    try {
                        hold = wallet.reserveVtxos([{ txid: swept.txid, vout: 0 }]);
                    } catch (e) {
                        hold = e;
                    }
                    return real(...args);
                },
            );

            await settle();

            expect(hold).toBeInstanceOf(VtxoReservedError);
            await wallet.dispose();
        });

        it("takes the outpoint off again when the operator refuses the settle", async () => {
            const { wallet, contract, swept } = await sweptExit();
            const { settle, register } = await settling(wallet, [swept], async () => "unused");
            register.mockRejectedValue(new Error("refused"));

            await expect(settle()).rejects.toThrow("refused");

            // an exit that follows reads as one, not as `pending`
            expect(await recordOf(wallet, contract.script)).toEqual({});
            await wallet.dispose();
        });

        it("takes the outpoint off when the settle fails before joining and the intent cannot be deleted", async () => {
            const { wallet, contract, swept } = await sweptExit();
            const { settle, register, release } = await settling(
                wallet,
                [swept],
                async () => "unused",
            );
            register.mockRejectedValue(new Error("refused"));
            release.mockRejectedValue(new Error("network down"));
            vi.spyOn(console, "warn").mockImplementation(() => {});

            await expect(settle()).rejects.toThrow("refused");

            // no batch can spend the coin without a join, so a later exit must not read as pending
            expect(await recordOf(wallet, contract.script)).toEqual({});
            await wallet.dispose();
        });

        it("keeps it when a joined batch fails and its intent is gone: the batch may have committed", async () => {
            const { wallet, contract, swept, outpoint } = await sweptExit();
            const { settle, release } = await settling(wallet, [swept], async () => {
                throw new Error("event stream closed");
            });
            release.mockRejectedValue(noMatchingIntents());

            await expect(settle()).rejects.toThrow("event stream closed");

            const record = await recordOf(wallet, contract.script);
            expect(Object.values(record[outpoint])).toEqual([outpoint]);
            await wallet.dispose();
        });

        const batch = (type: SettlementEventType, id: string) => ({
            type,
            id,
            intentIdHashes: [],
            batchExpiry: 0n,
            commitmentTx: "",
            reason: "batch failed",
        });
        const started = (id: string) => batch(SettlementEventType.BatchStarted, id);
        const failed = (id: string) => batch(SettlementEventType.BatchFailed, id);
        // arkd's last step before it broadcasts
        const signaturesAsked = batch(SettlementEventType.BatchFinalization, "ours");

        it.each([
            ["takes the intent and fails", [started("ours"), failed("ours")], "exited"],
            [
                "fails after asking for signatures",
                [started("ours"), signaturesAsked, failed("ours")],
                "exited",
            ],
            ["left the intent out and fails", [started("other"), failed("other")], "pending"],
        ])("reads a later exit after a batch that %s", async (_, events, status) => {
            const { wallet, contract, swept } = await sweptExit();
            const { settle, release } = await settling(wallet, [swept]);
            release.mockRejectedValue(noMatchingIntents());
            const w = wallet as any;
            w.createBatchHandler.mockReturnValue({
                onBatchStarted: async ({ id }: { id: string }) => ({ skip: id !== "ours" }),
            });
            w.arkProvider.getEventStream.mockImplementation(async function* () {
                yield* events;
            });

            await expect(settle()).rejects.toThrow("batch failed");

            const row = await rowOf(wallet, contract.script);
            expect(collabExitOutcome({ ...swept, settledBy: "txEXIT" }, row).status).toBe(status);
            await wallet.dispose();
        });

        it("keeps the records of earlier settles when one fails", async () => {
            const { wallet, contract, coin, give, swept, outpoint } = await sweptExit();
            const other = coin("cc", 2 * HOUR_MS, { isSwept: true });
            await give(other);
            // an earlier settle that ended before its txid was stored, and one that stored it
            await edit(wallet, [swept], collabExitMark.begin("earlier", "proof"));
            await edit(wallet, [other], collabExitMark.commit("txONE"));
            const { settle, register } = await settling(wallet, [swept, other], async () => "");
            register.mockRejectedValue(new Error("refused"));

            await expect(settle()).rejects.toThrow("refused");

            expect(await recordOf(wallet, contract.script)).toEqual({
                [outpoint]: { earlier: "proof" },
                [`${other.txid}:0`]: "txONE",
            });
            await wallet.dispose();
        });

        it("keeps one attempt's entry when another on the same coin is abandoned", async () => {
            const { wallet, contract, swept } = await sweptExit();
            // what a batch spend of the coin reads as, given the record as it stands
            const outcome = async () =>
                collabExitOutcome(
                    { ...swept, settledBy: "txCOMMIT" },
                    await rowOf(wallet, contract.script),
                );
            await edit(wallet, [swept], collabExitMark.begin("first", "proof"));
            let during: unknown;
            const { settle } = await settling(wallet, [swept], async () => {
                await edit(wallet, [swept], collabExitMark.abandon("first"));
                during = await outcome();
                return "txCOMMIT";
            });

            await settle();

            expect(during).toEqual({ status: "pending" });
            expect(await outcome()).toEqual({ status: "returned", txid: "txCOMMIT" });
            await wallet.dispose();
        });

        /** {@link sweptExit} and a second exit contract holding a swept coin of its own. */
        async function twoSweptExits() {
            const exit = await sweptExit();
            const second = await addExit(exit.wallet, "11".repeat(20));
            const other = exit.coin("cc", 2 * HOUR_MS, { isSwept: true, script: second.script });
            await saveVtxosForContract(exit.wallet.walletRepository, second, [other]);
            return { ...exit, second, other };
        }

        /** Fails the first write of a row's record that `when` picks. */
        async function failOneWrite(
            wallet: Wallet,
            when: (script: string, record: object) => boolean,
        ) {
            const manager = await wallet.getContractManager();
            const update = manager.updateContract.bind(manager);
            let failed = false;
            vi.spyOn(manager, "updateContract").mockImplementation(async (script, updates) => {
                const record = updates.metadata?.collabExitRecovery as object;
                if (!failed && when(script, record)) {
                    failed = true;
                    throw new Error("repository down");
                }
                return update(script, updates);
            });
        }

        it("registers nothing and leaves no mark when one of two rows cannot be written", async () => {
            const { wallet, contract, second, swept, other } = await twoSweptExits();
            const { settle, register } = await settling(wallet, [swept, other], async () => "");
            await failOneWrite(wallet, (script) => script === second.script);

            await expect(settle()).rejects.toThrow("repository down");

            expect(register).not.toHaveBeenCalled();
            expect(await recordOf(wallet, contract.script)).toEqual({});
            expect(await recordOf(wallet, second.script)).toBeUndefined();
            // so an exit of either coin that follows reads as one
            const exit = { ...swept, settledBy: "txEXIT" };
            expect(collabExitOutcome(exit, await rowOf(wallet, contract.script))).toEqual({
                status: "exited",
                txid: "txEXIT",
            });
            await wallet.dispose();
        });

        it("clears the other rows when one cannot be cleared", async () => {
            const { wallet, contract, second, swept, other } = await twoSweptExits();
            const { settle, register } = await settling(wallet, [swept, other], async () => "");
            register.mockRejectedValue(new Error("refused"));
            const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
            // the first row's record emptied, which only taking the mark off does
            await failOneWrite(
                wallet,
                (script, record) => script === contract.script && !Object.keys(record).length,
            );

            await expect(settle()).rejects.toThrow("refused");

            expect(await recordOf(wallet, second.script)).toEqual({});
            expect(warn).toHaveBeenCalledWith(
                "Failed to clear the record of a failed collab exit recovery",
                expect.any(Error),
            );
            await wallet.dispose();
        });

        it("takes the mark off a disposed wallet without starting a new contract manager", async () => {
            const { wallet, contract, swept } = await sweptExit();
            const { settle, register } = await settling(wallet, [swept], async () => "unused");
            const manager = await wallet.getContractManager();
            let restarted: ReturnType<typeof restarts> | undefined;
            register.mockImplementation(async () => {
                await wallet.dispose();
                restarted = restarts(wallet);
                throw new Error("refused");
            });

            await expect(settle()).rejects.toThrow("refused");

            expect(restarted).not.toHaveBeenCalled();
            const [row] = await manager.getContracts({ script: contract.script });
            expect(row.metadata?.collabExitRecovery).toEqual({});
        });

        it("stores the intent before it marks the coin", async () => {
            const { wallet, swept, outpoint } = await sweptExit();
            const intents = new InMemoryBatchRegistrationRepository();
            wallet.intentRepository = intents;
            const { settle } = await settling(wallet, [swept], async () => "txCOMMIT");
            const manager = await wallet.getContractManager();
            const update = manager.updateContract.bind(manager);
            let stored: BatchRegistration[] = [];
            vi.spyOn(manager, "updateContract").mockImplementationOnce(async (script, updates) => {
                stored = await collectBatchRegistrations(intents, {});
                return update(script, updates);
            });

            await settle();

            expect(stored.map((i) => [i.proofTxId, i.state])).toEqual([
                [outpoint, "waiting_to_submit"],
            ]);
            await wallet.dispose();
        });

        it("leaves a coin of an ordinary contract alone", async () => {
            const { wallet, contract, coin } = await withExitContract({ settlementConfig: {} });
            const stranger = { ...coin("dd", 2 * HOUR_MS), script: "ee".repeat(34) };

            await edit(wallet, [stranger], collabExitMark.commit("txONE"));

            expect((await rowOf(wallet, contract.script)).metadata?.collabExitRecovery).toBe(
                undefined,
            );
            await wallet.dispose();
        });

        it("is not erased by a registration that writes the row at the same time", async () => {
            const { wallet, contract, coin, give } = await withExitContract({
                settlementConfig: {},
            });
            const expired = coin("bb", 2 * HOUR_MS, { isSwept: true });
            await give(expired);
            const manager = await wallet.getContractManager();

            // a registration as the executor manager writes it, racing the record
            const registration = withCollabExitRows(async () => {
                const [row] = await manager.getContracts({ script: contract.script });
                await manager.updateContract(contract.script, {
                    metadata: { ...row.metadata, [COLLAB_EXIT_REGISTERED_KEY]: Date.now() },
                });
            });
            await Promise.all([
                edit(wallet, [expired], collabExitMark.commit("txCOMMIT")),
                registration,
            ]);

            const { metadata } = await rowOf(wallet, contract.script);
            expect(metadata?.collabExitRecovery).toEqual({ [`${expired.txid}:0`]: "txCOMMIT" });
            expect(metadata?.[COLLAB_EXIT_REGISTERED_KEY]).toBeDefined();
            await wallet.dispose();
        });
    });
});
