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
    type Contract,
    type ExtendedVirtualCoin,
    type SendParams,
    type SettlementConfig,
} from "../src";
import { serializeArkadeContractParams } from "../src/arkade/program";
import { RETIRED_EMULATOR_PUBKEYS } from "../src/networks";
import { collabExitContract, DEFAULT_TEMPLATE_IDS } from "../src/script/executor/executorTemplate";
import {
    COLLAB_EXIT_DESTINATION_KEY,
    COLLAB_EXIT_REGISTERED_KEY,
    COLLAB_EXIT_WATCH_GRACE_MS,
    ExecutorManagerImpl,
    withCollabExitRows,
} from "../src/wallet/executor";
import { collabExitRail } from "../src/payment/rails/collabExit";
import { ArkError } from "../src/providers/errors";
import { Batch } from "../src/wallet/batch";
import { saveVtxosForContract } from "../src/contracts/vtxoOwnership";
import { collectContracts } from "../src/repositories/contractRepository";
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
}: {
    opted?: boolean;
    settlementConfig?: false | SettlementConfig;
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
    const contractRepository = new InMemoryContractRepository();
    if (opted) {
        await contractRepository.saveContract((await renewalRow({ owner })).contract);
        await contractRepository.saveContract(await boardingRow(owner));
    }
    const executor = executorStub();
    const wallet = await Wallet.create({
        identity: hd,
        walletMode: "hd",
        arkProvider: new RestArkProvider("http://localhost:7070"),
        storage: { walletRepository: new InMemoryWalletRepository(), contractRepository },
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

    it("is no longer reclaimed by the executor refresh", async () => {
        const { wallet, coin, give } = await withExitContract();
        await give(coin("aa", 2 * HOUR_MS));
        const send = vi.spyOn(wallet, "send").mockResolvedValue("txBACK");

        await wallet.refreshExecutorWatches();

        expect(send).not.toHaveBeenCalled();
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

        await wallet.reclaimCollabExits();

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

        await wallet.reclaimCollabExits();
        await wallet.reclaimCollabExits();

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

        await wallet.reclaimCollabExits();

        expect(send).not.toHaveBeenCalled();
        expect(recover).not.toHaveBeenCalled();
        await wallet.dispose();
    });

    it("does not wait for a settle when disposed", async () => {
        const { wallet, coin, give } = await withExitContract({ settlementConfig: {} });
        await give(coin("aa", 2 * HOUR_MS, { isSwept: true }));
        let release!: () => void;
        const recover = vi.fn(() => new Promise<string>((r) => (release = () => r("tx"))));
        vi.spyOn(wallet, "getVtxoManager").mockResolvedValue({
            recoverCollabExitCoin: recover,
        } as never);

        const pass = wallet.reclaimCollabExits();
        await vi.waitFor(() => expect(recover).toHaveBeenCalled());
        await wallet.dispose();

        release();
        await pass;
    });

    it("does not start the contract manager again for a payment pending at dispose", async () => {
        vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
        const { wallet, contract, coin, give } = await withExitContract();
        const funding = coin("aa", 0);
        await give(funding);
        vi.spyOn(wallet, "send").mockResolvedValue(funding.txid);
        const status = new ExecutorManagerImpl({} as never, wallet);
        const executor = {
            supportsCollabExit: async () => true,
            registerCollabExit: async () => ({ address: contract.address }),
            collabExitStatus: vi.fn(status.collabExitStatus.bind(status)),
        };
        const rail = collabExitRail({
            feeInfo: async () => ({ txFeeRate: "0", intentFee: {} }) as never,
            executor: async () => executor as never,
        });
        const quote = await rail.quote(
            { raw: "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx", amount: 10_000 },
            { wallet, prefs: {} } as never,
        );
        const handle = await quote.send();
        await vi.waitFor(() => expect(executor.collabExitStatus).toHaveBeenCalled());

        await wallet.dispose();
        const getManager = vi.spyOn(wallet, "getContractManager");
        await vi.advanceTimersByTimeAsync(5 * 60_000);

        expect(getManager).not.toHaveBeenCalled();
        expect(handle.status).toBe("sent");
    });

    describe("the loop", () => {
        /** Only the loop's timer is left to advance: the stubbed stream reconnects all the time. */
        async function quiet(wallet: Wallet) {
            await ((await wallet.getContractManager()) as any).watcher.stopWatching();
        }

        it("runs a pass at startup and every ten minutes, also with settlement off", async () => {
            vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
            const { wallet } = await hdWallet({ opted: false, settlementConfig: false });
            await quiet(wallet);
            const pass = vi.spyOn(wallet as any, "collabExitPass");
            // the startup pass ran before the spy; the next is ten minutes on
            await vi.advanceTimersByTimeAsync(9 * 60_000);
            expect(pass).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(60_000);
            expect(pass).toHaveBeenCalledTimes(1);
            await vi.advanceTimersByTimeAsync(10 * 60_000);
            expect(pass).toHaveBeenCalledTimes(2);
            await wallet.dispose();
        });

        it("starts with one pass after the executor refresh", async () => {
            const order: string[] = [];
            const refresh = vi
                .spyOn(Wallet.prototype, "refreshExecutorWatches")
                .mockImplementation(async () => void order.push("refresh"));
            const pass = vi
                .spyOn(Wallet.prototype as any, "collabExitPass")
                .mockImplementation(async () => void order.push("pass"));
            const { wallet } = await withExitContract();
            expect(order).toEqual(["refresh", "pass"]);
            refresh.mockRestore();
            pass.mockRestore();
            await wallet.dispose();
        });

        it("retries after a failed pass", async () => {
            vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
            const { wallet } = await hdWallet({ opted: false });
            await quiet(wallet);
            const pass = vi
                .spyOn(wallet as any, "collabExitPass")
                .mockRejectedValueOnce(new Error("offline"));
            const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

            await vi.advanceTimersByTimeAsync(10 * 60_000);
            expect(pass).toHaveBeenCalledTimes(1);
            expect(warn).toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(10 * 60_000);
            expect(pass).toHaveBeenCalledTimes(2);
            await wallet.dispose();
        });

        it("stops on dispose", async () => {
            vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
            const { wallet } = await hdWallet({ opted: false });
            const pass = vi.spyOn(wallet as any, "collabExitPass");
            await wallet.dispose();

            await vi.advanceTimersByTimeAsync(60 * 60_000);
            expect(pass).not.toHaveBeenCalled();
            await wallet.reclaimCollabExits();
            expect(pass).not.toHaveBeenCalled();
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
            ["an unspent coin", {}, 0],
            ["an expired coin", { expiresAt: new Date(Date.now() - 1_000) }, 0],
            ["a swept coin", { isSwept: true }, 0],
            ["an unrolled coin", { isUnrolled: true }, 0],
        ])("keeps watching a row with %s", async (_name, overrides, _) => {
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

        it("keeps watching a row whose coin only the fresh sync reveals", async () => {
            vi.useFakeTimers({ toFake: ["Date"] });
            const { wallet, contract } = await withExitContract();
            // nothing stored; the indexer has a coin the repository has not seen
            await freshSync(wallet, (script) => [createMockExtendedVtxo({ script })]);
            const retire = vi.spyOn(await wallet.getContractManager(), "setContractWatchState");
            pastGrace();

            await wallet.reclaimCollabExits();

            expect(retire).not.toHaveBeenCalled();
            expect(await watched(wallet)).toContain(contract.script);
            await wallet.dispose();
        });

        it("stops watching a registration that was never funded after ten minutes", async () => {
            vi.useFakeTimers({ toFake: ["Date"] });
            const { wallet, contract } = await withExitContract();
            pastGrace();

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

        it("retires a row when the registration came first, in the other order", async () => {
            vi.useFakeTimers({ toFake: ["Date"] });
            const { wallet, contract } = await withExitContract();
            const manager = await wallet.getContractManager();
            await freshSync(wallet, () => []);
            pastGrace();
            // the stale registration is older than the grace, so the retirement runs after it
            await withCollabExitRows(async () => {
                await manager.updateContract(contract.script, {
                    metadata: {
                        ...contract.metadata,
                        [COLLAB_EXIT_REGISTERED_KEY]: Date.now() - 2 * COLLAB_EXIT_WATCH_GRACE_MS,
                    },
                });
            });

            await wallet.reclaimCollabExits();

            expect(await watched(wallet)).not.toContain(contract.script);
            await wallet.dispose();
        });
    });

    describe("the recovery of a coin through a batch", () => {
        it("settles the coin alone to the wallet's address", async () => {
            const { wallet, coin, give } = await withExitContract({ settlementConfig: {} });
            const expired = coin("bb", 2 * HOUR_MS, { isSwept: true });
            await give(expired);
            const settle = vi.spyOn(wallet, "settle").mockResolvedValue("txCOMMIT");

            await expect(
                (await wallet.getVtxoManager()).recoverCollabExitCoin(expired as never),
            ).resolves.toBe("txCOMMIT");

            const [{ inputs, outputs }] = settle.mock.calls[0] as [any];
            expect(inputs.map((v: any) => v.txid)).toEqual([expired.txid]);
            expect(outputs).toEqual([{ address: await wallet.getAddress(), amount: 10_304n }]);
            await wallet.dispose();
        });

        it("skips a coin that leaves under dust", async () => {
            const { wallet, coin, give } = await withExitContract({
                settlementConfig: {},
            });
            const tiny = coin("bb", 2 * HOUR_MS, { isSwept: true, value: 500 });
            await give(tiny);
            const settle = vi.spyOn(wallet, "settle");
            const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

            await expect(
                (await wallet.getVtxoManager()).recoverCollabExitCoin(tiny as never),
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
        const mark = (wallet: any, coins: unknown[], txid?: string) =>
            wallet.markCollabExitRecovery(coins, txid);

        const recordOf = async (wallet: any, script: string) =>
            (await rowOf(wallet, script)).metadata?.collabExitRecovery;

        /** `wallet.settle` on `coins`, real up to the operator; `join` is the batch. */
        async function settling(wallet: Wallet, coins: unknown[], join: () => Promise<string>) {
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
            vi.spyOn(Batch, "join").mockImplementation(join);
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
            let during: unknown;
            const { settle } = await settling(wallet, [swept], async () => {
                during = await recordOf(wallet, contract.script);
                return "txCOMMIT";
            });

            await settle();

            expect(during).toEqual({ [outpoint]: "" });
            const { metadata } = await rowOf(wallet, contract.script);
            expect(metadata?.collabExitRecovery).toEqual({ [outpoint]: "txCOMMIT" });
            // the destination that marks the row is kept
            expect(metadata?.[COLLAB_EXIT_DESTINATION_KEY]).toBeDefined();
            await wallet.dispose();
        });

        it("refuses a hold placed while the record is written", async () => {
            const { wallet, swept } = await sweptExit();
            const { settle } = await settling(wallet, [swept], async () => "txCOMMIT");
            const real = (wallet as any).markCollabExitRecovery.bind(wallet);
            let hold: unknown;
            vi.spyOn(wallet as any, "markCollabExitRecovery").mockImplementationOnce(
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

        it("keeps it when a joined batch fails and its intent is gone: the batch may have committed", async () => {
            const { wallet, contract, swept, outpoint } = await sweptExit();
            const { settle, release } = await settling(wallet, [swept], async () => {
                throw new Error("event stream closed");
            });
            release.mockRejectedValue(noMatchingIntents());

            await expect(settle()).rejects.toThrow("event stream closed");

            expect(await recordOf(wallet, contract.script)).toEqual({ [outpoint]: "" });
            await wallet.dispose();
        });

        it("keeps the records of earlier settles when one fails", async () => {
            const { wallet, contract, coin, give, swept, outpoint } = await sweptExit();
            const other = coin("cc", 2 * HOUR_MS, { isSwept: true });
            await give(other);
            // an earlier settle that ended before its txid was stored, and one that stored it
            await mark(wallet, [swept]);
            await mark(wallet, [other], "txONE");
            const { settle, register } = await settling(wallet, [swept, other], async () => "");
            register.mockRejectedValue(new Error("refused"));

            await expect(settle()).rejects.toThrow("refused");

            expect(await recordOf(wallet, contract.script)).toEqual({
                [outpoint]: "",
                [`${other.txid}:0`]: "txONE",
            });
            await wallet.dispose();
        });

        it("leaves a coin of an ordinary contract alone", async () => {
            const { wallet, contract, coin } = await withExitContract({ settlementConfig: {} });
            const stranger = { ...coin("dd", 2 * HOUR_MS), script: "ee".repeat(34) };

            await expect(mark(wallet, [stranger])).resolves.toEqual([]);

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
            await Promise.all([mark(wallet, [expired], "txCOMMIT"), registration]);

            const { metadata } = await rowOf(wallet, contract.script);
            expect(metadata?.collabExitRecovery).toEqual({ [`${expired.txid}:0`]: "txCOMMIT" });
            expect(metadata?.[COLLAB_EXIT_REGISTERED_KEY]).toBeDefined();
            await wallet.dispose();
        });
    });
});
