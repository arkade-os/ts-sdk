import { hex } from "@scure/base";
import { assertTimerMs } from "../../utils/time";
import type { Transaction } from "@scure/btc-signer";
import { Wallet, extractOperatorProviderUrl, type ProviderConnectionState } from "../wallet";
import type { Activity, ActivityRegistry } from "../activity";
import type {
    OutputIndexer,
    SubmitProvider,
    GetOperatorInfoOptions,
    IWallet,
    IAssetManager,
    WalletBalance,
    WalletConfig,
    SettleParams,
    GetVtxosFilter,
    GetSpendableVtxosFilter,
    GetNewAddressesOptions,
    NewAddress,
    ArkTransaction,
    ExtendedCoin,
    Recipient,
    SendParams,
    SendOnchainParams,
    CosignOnchainOptions,
} from "..";
import type { OperatorInfo, SettlementEvent } from "../../providers/ark";
import type { Identity } from "../../identity";
import type {
    AddressAllocationCapable,
    HDAllocationCapable,
    HDWalletCapable,
} from "../hdWalletCapable";
import type { IContractManager } from "../../contracts/contractManager";
import type { IDelegateManager } from "../delegate";
import type { TaskQueue, TaskItem } from "../../worker/expo/taskQueue";
import type { TaskProcessor, TaskDependencies } from "../../worker/expo/taskRunner";
import { runTasks } from "../../worker/expo/taskRunner";
import { contractPollProcessor, CONTRACT_POLL_TASK_TYPE } from "../../worker/expo/processors";
import { extendVirtualCoinForContract, getRandomId } from "../utils";
import type { PersistedBackgroundConfig } from "./background";
import type { AsyncStorageTaskQueue } from "../../worker/expo/asyncStorageTaskQueue";
import type { NormalizedExtendedVirtualCoin } from "../vtxo";

/**
 * Background processing configuration for @see ExpoWallet.
 *
 * OS-level task registration is **not** part of this config — call
 * `registerExpoBackgroundTask` from `@arkade-os/sdk/wallet/expo/background`
 * explicitly. Splitting that step out keeps `/wallet/expo` free of the
 * `expo-task-manager` / `expo-background-task` dependencies, so
 * react-native-web and Node consumers can use `ExpoWallet` without
 * those native packages. See
 * https://github.com/arkade-os/ts-sdk/issues/486 for details.
 */
export interface ExpoBackgroundConfig {
    /** Persistence layer for foreground ↔ background handoff. */
    taskQueue: TaskQueue;
    /** Processors to run on each tick. Defaults to `[contractPollProcessor]`. */
    processors?: TaskProcessor[];
    /** If set, automatically polls at this interval (ms) while the app is in the foreground. */
    foregroundIntervalMs?: number;
}

/**
 * Configuration for @see ExpoWallet.setup.
 */
export interface ExpoWalletConfig extends WalletConfig {
    background: ExpoBackgroundConfig;
}

/**
 * Catches JS callers still passing the pre-fix-#486 fields: TypeScript
 * blocks these at compile time, but compiled JS silently dropped them
 * and consumers would never realize the OS task wasn't scheduled.
 *
 * @internal Exported for tests; not part of the public API surface.
 */
export function warnOnRemovedBackgroundFields(bg: unknown): void {
    if (!bg || typeof bg !== "object") return;
    const removed: string[] = [];
    if ("taskName" in bg) removed.push("taskName");
    if ("minimumBackgroundInterval" in bg) {
        removed.push("minimumBackgroundInterval");
    }
    if (removed.length === 0) return;
    console.warn(
        `[ark-sdk] ExpoWallet.setup: ignoring removed background field(s): ${removed.join(", ")}. ` +
            'OS-task registration moved to "@arkade-os/sdk/wallet/expo/background". ' +
            "See https://github.com/arkade-os/ts-sdk/issues/486",
    );
}

/**
 * Expo/React Native wallet with built-in background task processing.
 *
 * Wraps a standard @see Wallet and adds a lightweight task queue
 * for keeping contract/VTXO state fresh while the app is active and
 * across Expo BackgroundTask wakes.
 *
 * OS-level task registration is the consumer's responsibility — call
 * `registerExpoBackgroundTask` from
 * `@arkade-os/sdk/wallet/expo/background` after `setup()`. Keeping
 * registration out of `setup()` lets this entrypoint avoid pulling
 * `expo-task-manager` / `expo-background-task` into the `/wallet/expo`
 * bundle.
 *
 * @example
 * ```ts
 * import { ExpoWallet } from "@arkade-os/sdk/wallet/expo";
 * import { registerExpoBackgroundTask } from "@arkade-os/sdk/wallet/expo/background";
 * import { AsyncStorageTaskQueue } from "@arkade-os/sdk/worker/expo";
 *
 * const wallet = await ExpoWallet.setup({
 *     identity: MnemonicIdentity.fromMnemonic('abandon abandon...'),
 *     operatorProvider: new RestOperatorProvider(),
 *     onchainProvider: new EsploraProvider(),
 *     storage: { ... },
 *     background: {
 *         taskQueue: new AsyncStorageTaskQueue(AsyncStorage),
 *         foregroundIntervalMs: 20_000,
 *     },
 * });
 *
 * // Activate the OS scheduler (Expo Android/iOS only)
 * await registerExpoBackgroundTask("ark-background-poll", { minimumInterval: 15 });
 *
 * const balance = await wallet.getBalance();
 * ```
 */
export class ExpoWallet
    implements IWallet, HDWalletCapable, HDAllocationCapable, AddressAllocationCapable
{
    readonly identity: Identity;
    readonly arkProvider: Wallet["arkProvider"];
    readonly indexerProvider: Wallet["indexerProvider"];

    private foregroundIntervalId?: ReturnType<typeof setInterval>;
    private foregroundPollChain: Promise<void> = Promise.resolve();
    private cleared = false;

    private constructor(
        private readonly wallet: Wallet,
        private readonly taskQueue: TaskQueue,
        private readonly processors: TaskProcessor[],
        private readonly deps: TaskDependencies,
        foregroundIntervalMs?: number,
    ) {
        this.identity = wallet.identity;
        this.arkProvider = wallet.arkProvider;
        this.indexerProvider = wallet.indexerProvider;

        if (foregroundIntervalMs && foregroundIntervalMs > 0) {
            this.startForegroundPolling(foregroundIntervalMs);
        }
    }

    /**
     * Create an ExpoWallet with foreground/background queue handoff.
     *
     * 1. Creates the inner @see Wallet via `Wallet.create()`.
     * 2. Wires up processors (defaults to @see contractPollProcessor).
     * 3. Persists background config for the background handler (if the queue supports it).
     * 4. Seeds the task queue with a `contract-poll` task.
     * 5. Starts the foreground interval if `foregroundIntervalMs` is set.
     *
     * OS-level scheduling lives in
     * `@arkade-os/sdk/wallet/expo/background` and is invoked separately
     * by the consumer.
     */
    static async setup(config: ExpoWalletConfig): Promise<ExpoWallet> {
        assertTimerMs("foregroundIntervalMs", config.background.foregroundIntervalMs);
        warnOnRemovedBackgroundFields(config.background);

        const wallet = await Wallet.create(config);

        const processors = config.background.processors ?? [contractPollProcessor];

        const deps: TaskDependencies = {
            walletRepository: wallet.walletRepository,
            contractRepository: wallet.contractRepository,
            indexerProvider: wallet.indexerProvider,
            arkProvider: wallet.arkProvider,
            extendVtxo: (vtxo, contract) => extendVirtualCoinForContract(vtxo, contract),
        };

        const { taskQueue } = config.background;

        // Persist wallet params so the background handler can rehydrate
        // without a network call. Only works with AsyncStorageTaskQueue.
        if ("persistConfig" in taskQueue) {
            const operatorUrl = extractOperatorProviderUrl(wallet.arkProvider);

            if (typeof operatorUrl === "string" && operatorUrl.length > 0) {
                const timelock = wallet.offchainTapscript.options.csvTimelock;

                const bgConfig: PersistedBackgroundConfig = {
                    operatorUrl,
                    pubkeyHex: hex.encode(wallet.offchainTapscript.options.pubKey),
                    serverPubKeyHex: hex.encode(wallet.offchainTapscript.options.serverPubKey),
                    exitTimelockValue: timelock.value.toString(),
                    exitTimelockType: timelock.type,
                };

                await (taskQueue as AsyncStorageTaskQueue).persistConfig(bgConfig);
            }
        }

        const expoWallet = new ExpoWallet(
            wallet,
            taskQueue,
            processors,
            deps,
            config.background.foregroundIntervalMs,
        );

        // Seed the queue so the first tick (or background wake) has work to do
        await expoWallet.seedContractPollTask();

        return expoWallet;
    }

    // ── Foreground polling ───────────────────────────────────────────

    private startForegroundPolling(intervalMs: number): void {
        this.foregroundIntervalId = setInterval(() => {
            // Serialize polls so clear() can await the in-flight one before wiping.
            this.foregroundPollChain = this.foregroundPollChain
                .then(() => this.runForegroundPoll())
                .catch(console.error);
        }, intervalMs);
    }

    private async runForegroundPoll(): Promise<void> {
        if (this.cleared) return;

        await runTasks(this.taskQueue, this.processors, this.deps);

        // Consume results immediately (no background handoff needed)
        const results = await this.taskQueue.getResults();
        if (results.length > 0) {
            await this.taskQueue.acknowledgeResults(results.map((r) => r.id));
        }

        if (this.cleared) return;

        // Re-seed for the next tick
        await this.seedContractPollTask();
    }

    private async seedContractPollTask(): Promise<void> {
        const existing = await this.taskQueue.getTasks(CONTRACT_POLL_TASK_TYPE);
        if (existing.length > 0) return;

        const task: TaskItem = {
            id: getRandomId(),
            type: CONTRACT_POLL_TASK_TYPE,
            data: {},
            createdAt: Date.now(),
        };
        await this.taskQueue.addTask(task);
    }

    private async removeContractPollTasks(): Promise<void> {
        const tasks = await this.taskQueue.getTasks(CONTRACT_POLL_TASK_TYPE);
        for (const task of tasks) {
            await this.taskQueue.removeTask(task.id);
        }
    }

    // ── Lifecycle ────────────────────────────────────────────────────

    /**
     * Stop foreground polling and dispose the inner wallet.
     *
     * Does **not** unregister the OS background task — call
     * `unregisterExpoBackgroundTask` from
     * `@arkade-os/sdk/wallet/expo/background` yourself, matching the
     * explicit `register` step.
     */
    async dispose(): Promise<void> {
        if (this.foregroundIntervalId) {
            clearInterval(this.foregroundIntervalId);
            this.foregroundIntervalId = undefined;
        }

        await this.wallet.dispose();
    }

    /**
     * Stop foreground polling and wipe all locally persisted wallet data.
     * Does not unregister the OS background task or persisted queue config.
     */
    async clear(): Promise<void> {
        this.cleared = true;

        if (this.foregroundIntervalId) {
            clearInterval(this.foregroundIntervalId);
            this.foregroundIntervalId = undefined;
        }

        await this.foregroundPollChain;
        await this.wallet.clear();
        await this.removeContractPollTasks();
    }

    // ── IWallet delegation ───────────────────────────────────────────

    getAddress(): Promise<string> {
        return this.wallet.getAddress();
    }

    getBoardingAddress(): Promise<string> {
        return this.wallet.getBoardingAddress();
    }

    getOperatorInfo(opts?: GetOperatorInfoOptions): Promise<OperatorInfo> {
        return this.wallet.getOperatorInfo(opts);
    }

    /** @deprecated Use {@link getOperatorInfo}. */
    getArkadeInfo(opts?: GetOperatorInfoOptions): Promise<OperatorInfo> {
        return this.getOperatorInfo(opts);
    }

    getOutputIndexer(): Promise<OutputIndexer> {
        return this.wallet.getOutputIndexer();
    }

    /** @deprecated Use {@link getOutputIndexer}. */
    getArkadeReader(): Promise<OutputIndexer> {
        return this.getOutputIndexer();
    }

    getSubmitProvider(): Promise<SubmitProvider> {
        return this.wallet.getSubmitProvider();
    }

    /** @deprecated Use {@link getSubmitProvider}. */
    getArkadeBroadcaster(): Promise<SubmitProvider> {
        return this.getSubmitProvider();
    }

    get oneShotSubmit(): boolean {
        return this.wallet.oneShotSubmit;
    }

    getBalance(): Promise<WalletBalance> {
        return this.wallet.getBalance();
    }

    getVtxos(filter?: GetVtxosFilter): Promise<NormalizedExtendedVirtualCoin[]> {
        return this.wallet.getVtxos(filter);
    }

    getSpendableVtxos(filter?: GetSpendableVtxosFilter): Promise<NormalizedExtendedVirtualCoin[]> {
        return this.wallet.getSpendableVtxos(filter);
    }

    getBoardingUtxos(): Promise<ExtendedCoin[]> {
        return this.wallet.getBoardingUtxos();
    }

    /** @internal See {@link Wallet.getSelectableBoardingUtxos}. */
    getSelectableBoardingUtxos(): Promise<ExtendedCoin[]> {
        return this.wallet.getSelectableBoardingUtxos();
    }

    getTransactionHistory(): Promise<ArkTransaction[]> {
        return this.wallet.getTransactionHistory();
    }

    get activity(): ActivityRegistry {
        return this.wallet.activity;
    }

    getActivityHistory(): Promise<Activity[]> {
        return this.wallet.getActivityHistory();
    }

    getContractManager(): Promise<IContractManager> {
        return this.wallet.getContractManager();
    }

    // Descriptor surface, delegated like everything else here. Without these
    // the structural probes see a wallet with no HD state, so an Expo wallet
    // running `walletMode: 'hd'` would bind every artifact to its baseline
    // identity key — reusing one key across swaps while its receive addresses
    // rotate, and never allocating the indices a restore scan looks for.

    getCurrentSigningDescriptor(): Promise<string | undefined> {
        return this.wallet.getCurrentSigningDescriptor();
    }

    getNextSigningDescriptor(): Promise<string | undefined> {
        return this.wallet.getNextSigningDescriptor();
    }

    /** @see Wallet.getNewAddresses */
    getNewAddresses(opts?: GetNewAddressesOptions): Promise<NewAddress[]> {
        return this.wallet.getNewAddresses(opts);
    }

    getUsedSigningDescriptors(opts?: { lookAhead?: number }): Promise<string[]> {
        return this.wallet.getUsedSigningDescriptors(opts);
    }

    advanceSigningDescriptorWatermark(descriptor: string): Promise<void> {
        return this.wallet.advanceSigningDescriptorWatermark(descriptor);
    }

    signerForDescriptor(descriptor: string): Promise<Identity> {
        return this.wallet.signerForDescriptor(descriptor);
    }

    /**
     * Wallet-level provider-connection freshness, delegated to the wrapped
     * in-process wallet. Synchronous because the Expo foreground wallet is
     * in-process (no worker boundary). Foreground-only: it does not imply any
     * background task can read live foreground state.
     */
    getProviderConnectionState(): ProviderConnectionState {
        return this.wallet.getProviderConnectionState();
    }

    getDelegateManager(): Promise<IDelegateManager | undefined> {
        return this.wallet.getDelegateManager();
    }

    settle(
        params?: SettleParams,
        eventCallback?: (event: SettlementEvent) => void,
    ): Promise<string> {
        return this.wallet.settle(params, eventCallback);
    }

    send(...args: [SendParams] | [Recipient, ...Recipient[]]): Promise<string> {
        return this.wallet.send(...args);
    }

    cosignOnchainTx(psbt: string | Transaction, options?: CosignOnchainOptions): Promise<string> {
        return this.wallet.cosignOnchainTx(psbt, options);
    }

    sendOnchain(params: SendOnchainParams): Promise<string> {
        return this.wallet.sendOnchain(params);
    }

    /** @internal */
    canSendOnchain(params: SendOnchainParams): Promise<boolean> {
        return this.wallet.canSendOnchain(params);
    }

    get assetManager(): IAssetManager {
        return this.wallet.assetManager;
    }

    /** @see WalletConfig.concurrentSpending */
    get concurrentSpending(): boolean {
        return this.wallet.concurrentSpending;
    }
}
