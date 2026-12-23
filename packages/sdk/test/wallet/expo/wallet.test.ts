import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { InMemoryTaskQueue } from "../../../src/worker/expo/taskQueue";
import { CONTRACT_POLL_TASK_TYPE } from "../../../src/worker/expo/processors";
import { SingleKey } from "../../../src/identity/singleKey";

const { walletCreateMock, runTasksMock } = vi.hoisted(() => ({
    walletCreateMock: vi.fn(),
    runTasksMock: vi.fn(),
}));

vi.mock("../../../src/wallet/wallet", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../../src/wallet/wallet")>();
    return {
        ...actual,
        Wallet: {
            create: walletCreateMock,
        },
    };
});

vi.mock("../../../src/worker/expo/taskRunner", async () => {
    const actual = await vi.importActual<any>("../../../src/worker/expo/taskRunner");
    return {
        ...actual,
        runTasks: runTasksMock,
    };
});

const loadExpoWallet = async () => import("../../../src/wallet/expo/wallet");

const createWalletStub = () => ({
    identity: { kind: "test-identity" },
    arkProvider: { name: "ark-provider", serverUrl: "https://ark.example" },
    indexerProvider: { name: "indexer-provider" },
    walletRepository: { name: "wallet-repo" },
    contractRepository: { name: "contract-repo" },
    offchainTapscript: {
        options: {
            pubKey: Uint8Array.from([1, 2, 3]),
            serverPubKey: Uint8Array.from([4, 5, 6]),
            csvTimelock: { value: 77n, type: "blocks" as const },
        },
    },
    getAddress: vi.fn().mockResolvedValue("arkade1-address"),
    getBoardingAddress: vi.fn().mockResolvedValue("bc1-boarding"),
    getOperatorInfo: vi.fn().mockResolvedValue({ network: "regtest", dust: 1n }),
    getOutputIndexer: vi.fn().mockResolvedValue({ id: "reader" }),
    getSubmitProvider: vi.fn().mockResolvedValue({ id: "broadcaster" }),
    getBalance: vi.fn().mockResolvedValue({ offchain: 1, onchain: 2 }),
    getVtxos: vi.fn().mockResolvedValue([{ txid: "v1" }]),
    getBoardingUtxos: vi.fn().mockResolvedValue([{ txid: "u1" }]),
    getSelectableBoardingUtxos: vi.fn().mockResolvedValue([{ txid: "u2" }]),
    getTransactionHistory: vi.fn().mockResolvedValue([{ txid: "h1" }]),
    getContractManager: vi.fn().mockResolvedValue({ id: "manager" }),
    getProviderConnectionState: vi
        .fn()
        .mockReturnValue({ mode: "degraded", source: "cache", provider: "arkade", reason: "down" }),
    getDelegateManager: vi.fn().mockResolvedValue({ id: "delegate" }),
    send: vi.fn().mockResolvedValue("send-txid"),
    settle: vi.fn().mockResolvedValue("settle-txid"),
    dispose: vi.fn().mockResolvedValue(undefined),
});

class QueueWithConfig extends InMemoryTaskQueue {
    persistConfig = vi.fn(async () => undefined);
}

describe("ExpoWallet", () => {
    it.each([-1, 0.5, NaN, Infinity, 2 ** 31])(
        "rejects invalid foreground interval %s before creating a wallet",
        async (foregroundIntervalMs) => {
            const { ExpoWallet } = await loadExpoWallet();
            await expect(
                ExpoWallet.setup({
                    identity: SingleKey.fromHex("01".repeat(32)),
                    background: { taskQueue: new InMemoryTaskQueue(), foregroundIntervalMs },
                }),
            ).rejects.toThrow("foregroundIntervalMs");
            expect(walletCreateMock).not.toHaveBeenCalled();
        },
    );

    it("keeps zero as disabled foreground polling", async () => {
        vi.useFakeTimers();
        walletCreateMock.mockResolvedValue(createWalletStub());
        const { ExpoWallet } = await loadExpoWallet();
        const wallet = await ExpoWallet.setup({
            identity: SingleKey.fromHex("01".repeat(32)),
            background: { taskQueue: new InMemoryTaskQueue(), foregroundIntervalMs: 0 },
        });
        await vi.advanceTimersByTimeAsync(60_000);
        expect(runTasksMock).not.toHaveBeenCalled();
        await wallet.dispose();
    });

    beforeEach(() => {
        vi.resetModules();
        vi.clearAllMocks();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("setup persists background config and seeds tasks", async () => {
        const taskQueue = new QueueWithConfig();
        const walletStub = createWalletStub();
        walletCreateMock.mockResolvedValue(walletStub);

        const { ExpoWallet } = await loadExpoWallet();

        const wallet = await ExpoWallet.setup({
            identity: {} as any,
            operatorUrl: "https://ark.example",
            esploraUrl: "https://esplora.example",
            storage: {} as any,
            background: {
                taskQueue: taskQueue as any,
            },
        } as any);

        expect(walletCreateMock).toHaveBeenCalledTimes(1);
        expect(taskQueue.persistConfig).toHaveBeenCalledWith({
            operatorUrl: "https://ark.example",
            pubkeyHex: "010203",
            serverPubKeyHex: "040506",
            exitTimelockValue: "77",
            exitTimelockType: "blocks",
        });
        expect(await taskQueue.getTasks(CONTRACT_POLL_TASK_TYPE)).toHaveLength(1);

        await wallet.dispose();
        expect(walletStub.dispose).toHaveBeenCalledTimes(1);
    });

    it("setup hands birthday to Wallet.create", async () => {
        walletCreateMock.mockResolvedValue(createWalletStub());
        const { ExpoWallet } = await loadExpoWallet();
        const birthday = new Date(1797843601000);

        const wallet = await ExpoWallet.setup({
            identity: {} as any,
            storage: {} as any,
            birthday,
            background: { taskQueue: new QueueWithConfig() as any },
        } as any);

        expect(walletCreateMock.mock.calls[0][0].birthday).toBe(birthday);
        await wallet.dispose();
    });

    it("foreground polling runs tasks, acknowledges results, and reseeds", async () => {
        vi.useFakeTimers();

        const taskQueue = new InMemoryTaskQueue();
        const walletStub = createWalletStub();
        walletCreateMock.mockResolvedValue(walletStub);

        runTasksMock.mockImplementation(async (queue: InMemoryTaskQueue) => {
            const tasks = await queue.getTasks();
            for (const task of tasks) {
                await queue.removeTask(task.id);
            }
            await queue.pushResult({
                id: "result-1",
                taskItemId: "task-1",
                type: CONTRACT_POLL_TASK_TYPE,
                status: "success",
                executedAt: Date.now(),
            });
            return await queue.getResults();
        });

        const { ExpoWallet } = await loadExpoWallet();

        const wallet = await ExpoWallet.setup({
            identity: {} as any,
            operatorUrl: "https://ark.example",
            esploraUrl: "https://esplora.example",
            storage: {} as any,
            background: {
                taskQueue,
                foregroundIntervalMs: 1_000,
            },
        } as any);

        expect(await taskQueue.getTasks(CONTRACT_POLL_TASK_TYPE)).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(1_000);

        expect(runTasksMock).toHaveBeenCalledTimes(1);
        expect(await taskQueue.getResults()).toEqual([]);
        expect(await taskQueue.getTasks(CONTRACT_POLL_TASK_TYPE)).toHaveLength(1);

        await wallet.dispose();
        expect(walletStub.dispose).toHaveBeenCalledTimes(1);
        const callsBefore = runTasksMock.mock.calls.length;
        await vi.advanceTimersByTimeAsync(1_000);
        expect(runTasksMock).toHaveBeenCalledTimes(callsBefore);
    });

    it("delegates wallet methods to the inner wallet", async () => {
        const taskQueue = new InMemoryTaskQueue();
        const walletStub = createWalletStub();
        walletCreateMock.mockResolvedValue(walletStub);

        const { ExpoWallet } = await loadExpoWallet();

        const wallet = await ExpoWallet.setup({
            identity: {} as any,
            operatorUrl: "https://ark.example",
            esploraUrl: "https://esplora.example",
            storage: {} as any,
            background: {
                taskQueue,
            },
        } as any);

        await expect(wallet.getAddress()).resolves.toBe("arkade1-address");
        await expect(wallet.getBoardingAddress()).resolves.toBe("bc1-boarding");
        await expect(wallet.getOperatorInfo()).resolves.toEqual({
            network: "regtest",
            dust: 1n,
        });
        // distinct sentinels, so a reader wired to the broadcaster (or vice
        // versa) fails here rather than in a consumer
        await expect(wallet.getOutputIndexer()).resolves.toEqual({ id: "reader" });
        await expect(wallet.getSubmitProvider()).resolves.toEqual({ id: "broadcaster" });
        await expect(wallet.getBalance()).resolves.toEqual({
            offchain: 1,
            onchain: 2,
        });
        await expect(wallet.getVtxos()).resolves.toEqual([{ txid: "v1" }]);
        await expect(wallet.getBoardingUtxos()).resolves.toEqual([{ txid: "u1" }]);
        await expect(wallet.getSelectableBoardingUtxos()).resolves.toEqual([{ txid: "u2" }]);
        await expect(wallet.getTransactionHistory()).resolves.toEqual([{ txid: "h1" }]);
        await expect(wallet.getContractManager()).resolves.toEqual({
            id: "manager",
        });
        expect(wallet.getProviderConnectionState()).toEqual({
            mode: "degraded",
            source: "cache",
            provider: "arkade",
            reason: "down",
        });
        await expect(wallet.getDelegateManager()).resolves.toEqual({
            id: "delegate",
        });
        await expect(wallet.send({ address: "addr", amount: 1 } as any)).resolves.toBe("send-txid");
        await expect(wallet.settle()).resolves.toBe("settle-txid");

        expect(walletStub.getAddress).toHaveBeenCalledTimes(1);
        expect(walletStub.getBoardingAddress).toHaveBeenCalledTimes(1);
        expect(walletStub.getBalance).toHaveBeenCalledTimes(1);
        expect(walletStub.getVtxos).toHaveBeenCalledTimes(1);
        expect(walletStub.getBoardingUtxos).toHaveBeenCalledTimes(1);
        expect(walletStub.getTransactionHistory).toHaveBeenCalledTimes(1);
        expect(walletStub.getContractManager).toHaveBeenCalledTimes(1);
        expect(walletStub.getProviderConnectionState).toHaveBeenCalledTimes(1);
        expect(walletStub.getDelegateManager).toHaveBeenCalledTimes(1);
        expect(walletStub.send).toHaveBeenCalledWith({ address: "addr", amount: 1 });
        expect(walletStub.settle).toHaveBeenCalledTimes(1);

        await wallet.dispose();
        expect(walletStub.dispose).toHaveBeenCalledTimes(1);
    });
});

describe("warnOnRemovedBackgroundFields", () => {
    let warnSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    });

    afterEach(() => {
        warnSpy.mockRestore();
    });

    it("does not throw on null / undefined / non-object inputs", async () => {
        const { warnOnRemovedBackgroundFields } = await loadExpoWallet();
        expect(() => warnOnRemovedBackgroundFields(null)).not.toThrow();
        expect(() => warnOnRemovedBackgroundFields(undefined)).not.toThrow();
        expect(() => warnOnRemovedBackgroundFields("nonsense")).not.toThrow();
        expect(warnSpy).not.toHaveBeenCalled();
    });
});
