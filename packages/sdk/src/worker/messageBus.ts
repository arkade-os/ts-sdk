/// <reference lib="webworker" />

import { getActiveServiceWorker, setupServiceWorkerOnce } from "./browser/service-worker-manager";
import { OperatorProvider, RestOperatorProvider } from "../providers/ark";
import { assertTimerMs } from "../utils/time";
import { RestDelegateProvider } from "../providers/delegate";
import { RestIndexerProvider } from "../providers/indexer";
import { RestExecutorProvider } from "../providers/executor";
import type { OnchainProvider } from "../providers/onchain";
import type { NetworkName } from "../networks";
import {
    type Identity,
    type ReadonlyIdentity,
    type SerializedIdentity,
    hydrateIdentity,
    normalizeSerializedIdentity,
    isSigningSerialized,
} from "../identity";
import { ReadonlyWallet, Wallet } from "../wallet/wallet";
import type { SettlementConfig } from "../wallet/vtxo-manager";
import type { ContractWatcherConfig } from "../contracts/contractWatcher";
import { ContractRepository, BatchRegistrationRepository, WalletRepository } from "../repositories";
import { IndexedDBVtxoReservationRepository } from "../repositories/indexedDB/vtxoReservationRepository";
import { vtxoReservationScope } from "../wallet/vtxoReservationScope";
import type { WalletRequestBinding } from "../wallet/serviceWorker/wallet-request";
import {
    MessageBusInitializingError,
    MessageBusNotInitializedError,
    ServiceWorkerTimeoutError,
} from "./errors";

declare const self: ServiceWorkerGlobalScope;

// Generic
export type RequestEnvelope = {
    tag: string;
    id: string;
    broadcast?: boolean;
};
export type ResponseEnvelope = {
    tag: string;
    id?: string;
    error?: Error;
    /**
     * `error.name`, carried beside the error as an ordinary string. The
     * structured-clone algorithm serializes an Error's `name` only from the
     * built-in whitelist (Error, TypeError, RangeError, …) — a custom name
     * like `ProviderUnavailableError` reaches the page as `"Error"`. A plain
     * property survives verbatim, so the page restores it before rejecting.
     * Absent from workers built before it existed; the page then sees the
     * clone-normalized name, exactly as it always did.
     */
    errorName?: string;
    broadcast?: boolean;
};
type MessageBusServices = {
    arkProvider: OperatorProvider;
    wallet?: Wallet;
    readonlyWallet: ReadonlyWallet;
    vtxoReservationScope?: string;
    walletRequestBinding?: WalletRequestBinding;
};
export interface MessageHandler<
    REQ extends RequestEnvelope = RequestEnvelope,
    RES extends ResponseEnvelope = ResponseEnvelope,
> {
    /**
     * A unique identifier for the updater.
     * This is used to route messages to the correct updater.
     */
    readonly messageTag: string;

    /**
     * Called once when the SW is starting up
     * @param services - Providers and wallet instances available to the handler.
     * @param repositories - Repositories available to the handler.
     * @param channel - Push channel to clients, for responses that answer no
     * request. Use it instead of holding events for the next {@link tick}.
     * The channel is scoped to the generation it was handed out in: after a
     * bus re-init or `stop()` it goes inert on its own, so retaining one past
     * `stop()` cannot post.
     **/
    start(
        services: MessageBusServices,
        repositories: {
            walletRepository: WalletRepository;
        },
        channel?: {
            broadcast(response: RES): void;
            /**
             * Stop every handler and leave the bus uninitialized, as in a
             * fresh worker; a no-op once this generation has ended.
             */
            release?(): Promise<void>;
        },
    ): Promise<void>;

    /** Called once when the SW is shutting down */
    stop(): Promise<void>;

    /**
     * Called by the scheduler to perform a tick.
     * Can be used by the updater to perform periodic tasks or return
     * delayed responses (eg: subscriptions).
     * @param now The current time in milliseconds since the epoch.
     **/
    tick(now: number): Promise<RES[]>;

    /**
     * Handle routed messages from the clients
     **/
    handleMessage(message: REQ): Promise<RES | null>;

    /**
     * Optional opt-out from the bus-level message timeout.
     *
     * Long-running flows (e.g. settlement) surrender control to remote peers
     * and can legitimately sit idle for longer than `messageTimeoutMs`. When
     * this returns true, the bus awaits `handleMessage` without a deadline.
     * Defaults to false.
     */
    isLongRunning?(message: REQ): boolean;
    /** Logical operation for timeout overrides when a handler uses a transport wrapper. */
    getRequestType?(message: REQ): string | undefined;
}

type Options = {
    messageHandlers: MessageHandler[];
    tickIntervalMs?: number;
    messageTimeoutMs?: number;
    /**
     * Per-operation timeout overrides. Keys are either message types
     * (e.g. "SETTLE") or handler tags (e.g. "WALLET_UPDATER"). Message-type
     * matches take precedence over tag matches. Unspecified operations use
     * `messageTimeoutMs`. These are treated as defaults: any map supplied
     * via `INITIALIZE_MESSAGE_BUS` overrides per-key and is re-applied on
     * every (re-)init.
     */
    messageTimeoutOverrides?: Record<string, number>;
    /**
     * Optional intent-lifecycle repository, handed to the worker's wallet as
     * `storage.intentRepository`. Same opt-in as a main-thread wallet: without
     * it the worker persists no settlement intent, reconciles none on restart,
     * and counts intent-locked VTXOs as available. Pass the same repository the
     * main thread uses so both sides read one intent state, but settle from one
     * side only: reconciliation deletes from the server any pending intent the
     * worker's wallet is not settling itself.
     *
     * Ignored when `buildServices` is supplied — that override owns `storage`.
     */
    intentRepository?: BatchRegistrationRepository;
    /** The worker wallet's onchain provider, per network: an instance cannot cross `postMessage`.
     * Called on every init and never closed, so return one instance per network. Defaults to
     * Esplora; ignored when `buildServices` is supplied. */
    onchainProvider?: (network: NetworkName) => OnchainProvider;
    debug?: boolean;
    buildServices?: (config: Initialize["config"]) => Promise<MessageBusServices>;
};

/**
 * Grace period after a handler times out during which late handler
 * completion is still delivered to the client. Once this expires,
 * the bus sends an "Operation abandoned" error so the message id
 * never goes silent indefinitely.
 */
const LATE_DELIVERY_GRACE_MS = 5 * 60_000;

/**
 * Tracks one in-flight late-delivery watcher (a handler that has already
 * timed out but is still running). The `settled` flag guards against
 * double-delivery when the grace-period deadline and the handler's own
 * completion race; `stop()` iterates every live record, flips `settled`,
 * and clears the deadline so no response is posted after shutdown.
 */
type LateDelivery = {
    settled: boolean;
    deadline: number;
};

const toBirthdayDate = (seconds?: number) =>
    seconds === undefined ? undefined : new Date(seconds * 1000);

type Initialize = {
    type: "INITIALIZE_MESSAGE_BUS";
    id: string;
    config: {
        wallet: SerializedIdentity;
        operatorUrl?: string;
        /** @deprecated Sent by pages from older SDKs, read when `operatorUrl` is absent. */
        arkServer?: {
            url: string;
            publicKey?: string;
        };
        delegateUrl?: string;
        executorUrl?: string;
        settlementConfig?: SettlementConfig | false;
        /** @see WalletConfig.concurrentSpending */
        concurrentSpending?: boolean;
        walletMode?: "auto" | "static" | "hd";
        lazyInitialization?: boolean;
        /** @see ReadonlyWalletConfig.birthday; Unix seconds */
        birthday?: number;
        watcherConfig?: Partial<Omit<ContractWatcherConfig, "indexerProvider">>;
        /** @see WalletConfig.lookAheadWindow */
        lookAheadWindow?: number;
        /** @see WalletConfig.oneShotSubmit */
        oneShotSubmit?: boolean;
        /** @see WalletConfig.minBatchExpirySeconds */
        minBatchExpirySeconds?: bigint;
        /**
         * Page-supplied per-operation timeout map. Keys are message types
         * (e.g. "SETTLE"). Overrides constructor-supplied
         * `messageTimeoutOverrides` per-key; re-applied on every init.
         */
        messageTimeouts?: Record<string, number>;
    };
};

/** A present key must carry a timeout: the bus would otherwise arm a timer of `undefined`. */
function assertTimeoutMap(name: string, timeouts: Record<string, number> | undefined): void {
    for (const [key, value] of Object.entries(timeouts ?? {})) {
        if (value === undefined) {
            throw new Error(`${name}.${key} must be a non-negative safe integer`);
        }
        assertTimerMs(`${name}.${key}`, value);
    }
}

export class MessageBus {
    private handlers: Map<string, MessageHandler>;
    private tickIntervalMs: number;
    private messageTimeoutMs: number;
    private readonly constructorTimeoutOverrides: Record<string, number>;
    private messageTimeoutOverrides: Record<string, number>;
    private lateDeliveries = new Set<LateDelivery>();
    private running = false;
    private tickTimeout: number | null = null;
    private tickInProgress = false;
    private debug = false;
    private initialized = false;
    /**
     * FIFO chain that serializes `INITIALIZE_MESSAGE_BUS` handling. Each init
     * runs to completion in enqueue order.
     */
    private initChain: Promise<void> = Promise.resolve();
    /**
     * Number of inits and releases accepted but not yet settled (queued or
     * running). The bus refuses ordinary wallet messages while this is > 0.
     */
    private pendingInitCount = 0;
    private readonly buildServicesFn: (config: Initialize["config"]) => Promise<MessageBusServices>;
    private readonly boundOnMessage = this.onMessage.bind(this);
    private readonly intentRepository?: BatchRegistrationRepository;
    private reservationStore?: { scope: string; repository: IndexedDBVtxoReservationRepository };
    private readonly onchainProvider?: (network: NetworkName) => OnchainProvider;
    /** Pending broadcasts, drained FIFO by a single {@link drain} loop. */
    private broadcastQueue: ResponseEnvelope[] = [];
    private draining = false;
    /** Bumped wherever the generation owning the queued broadcasts ends. */
    private broadcastEpoch = 0;

    /** Create the service-worker message bus with repositories and handler configuration. */
    constructor(
        private readonly walletRepository: WalletRepository,
        private readonly contractRepository: ContractRepository,
        {
            messageHandlers,
            tickIntervalMs = 10_000,
            messageTimeoutMs = 30_000,
            messageTimeoutOverrides = {},
            intentRepository,
            onchainProvider,
            debug = false,
            buildServices,
        }: Options,
    ) {
        assertTimerMs("tickIntervalMs", tickIntervalMs);
        assertTimerMs("messageTimeoutMs", messageTimeoutMs);
        assertTimeoutMap("messageTimeoutOverrides", messageTimeoutOverrides);
        this.intentRepository = intentRepository;
        this.onchainProvider = onchainProvider;
        this.handlers = new Map(messageHandlers.map((u) => [u.messageTag, u]));
        this.tickIntervalMs = tickIntervalMs;
        this.messageTimeoutMs = messageTimeoutMs;
        this.constructorTimeoutOverrides = { ...messageTimeoutOverrides };
        this.messageTimeoutOverrides = { ...this.constructorTimeoutOverrides };
        this.debug = debug;
        this.buildServicesFn = buildServices ?? this.buildServices.bind(this);
    }

    /** Start the message bus and attach service-worker event listeners. */
    async start() {
        if (this.running) return;
        this.running = true;
        if (this.debug) console.log("MessageBus starting");

        // Hook message routing
        self.addEventListener("message", this.boundOnMessage);

        // activate service worker immediately
        self.addEventListener("install", () => {
            self.skipWaiting();
        });
        // take control of clients immediately
        self.addEventListener("activate", () => {
            self.clients.claim();
            if (this.initialized) {
                this.runTick();
            }
        });
    }

    /** Stop the message bus, cancel ticks, and stop all registered handlers. */
    async stop() {
        if (this.debug) console.log("MessageBus stopping");
        this.running = false;
        this.tickInProgress = false;
        this.initialized = false;
        // Before the handlers' own stop(), so anything they emit while tearing
        // down is already on the dead generation.
        this.invalidateBroadcasts();

        if (this.tickTimeout !== null) {
            self.clearTimeout(this.tickTimeout);
            this.tickTimeout = null;
        }

        for (const record of this.lateDeliveries) {
            record.settled = true;
            self.clearTimeout(record.deadline);
        }
        this.lateDeliveries.clear();

        self.removeEventListener("message", this.boundOnMessage);

        await Promise.all(Array.from(this.handlers.values()).map((updater) => updater.stop()));
        await this.reservationStore?.repository[Symbol.asyncDispose]();
        this.reservationStore = undefined;
    }

    /** Invalidate every broadcast belonging to the outgoing generation. */
    private invalidateBroadcasts(): void {
        this.broadcastEpoch++;
        this.broadcastQueue.length = 0;
    }

    private broadcastToClients(responses: ResponseEnvelope[]): void {
        this.broadcastQueue.push(...responses);
        void this.drain();
    }

    /**
     * Single fan-out loop, so pushes and tick responses keep one FIFO order.
     * A helper posting per response would race: `clients.matchAll()` gives no
     * cross-call resolution order, and it would de-batch `runTick`.
     */
    private async drain(): Promise<void> {
        if (this.draining) return;
        this.draining = true;
        try {
            while (this.broadcastQueue.length) {
                const epoch = this.broadcastEpoch;
                const batch = this.broadcastQueue.splice(0);
                if (!this.running) {
                    this.logDroppedBroadcasts(batch, "bus stopped");
                    return;
                }

                let clients: readonly Client[];
                try {
                    clients = await self.clients.matchAll({
                        includeUncontrolled: true,
                        type: "window",
                    });
                } catch (err) {
                    this.logDroppedBroadcasts(batch, "clients.matchAll failed", err);
                    continue; // lose the batch, never the loop
                }

                if (!this.running) {
                    this.logDroppedBroadcasts(batch, "bus stopped during matchAll");
                    return;
                }
                if (this.broadcastEpoch !== epoch) {
                    this.logDroppedBroadcasts(batch, "re-init landed during matchAll");
                    continue;
                }

                for (const message of batch) {
                    for (const client of clients) {
                        try {
                            client.postMessage(message);
                        } catch (err) {
                            // a non-cloneable payload or a dead client must not
                            // cost the other windows their message
                            if (this.debug)
                                console.warn(`[${message.tag}] broadcast to client failed`, err);
                        }
                    }
                }
            }
        } catch {
            // never let a rejection escape a `void this.drain()` call
        } finally {
            this.draining = false;
            // Events no longer ride the tick, so there is no periodic recovery:
            // an early return must not leave work queued with nobody draining.
            if (this.running && this.broadcastQueue.length) void this.drain();
        }
    }

    /**
     * A dropped batch has no periodic recovery to fall back on now that events
     * no longer ride the tick, so name the loss under {@link Options.debug}.
     */
    private logDroppedBroadcasts(
        batch: ResponseEnvelope[],
        reason: string,
        ...error: unknown[]
    ): void {
        if (!this.debug) return;
        console.warn(
            `dropping ${batch.length} broadcast(s): ${reason}`,
            batch.map((response) => response.tag),
            ...error,
        );
    }

    private scheduleNextTick() {
        if (!this.running) return;
        if (this.tickTimeout !== null) return;
        if (this.tickInProgress) return;

        this.tickTimeout = self.setTimeout(() => this.runTick(), this.tickIntervalMs);
    }

    private async runTick() {
        if (!this.running) return;
        if (this.tickInProgress) return;

        if (this.tickTimeout !== null) {
            // The fired timer has elapsed: clear its handle.
            self.clearTimeout(this.tickTimeout);
            this.tickTimeout = null;
        }

        // Never tick while an init is queued or running
        if (this.pendingInitCount > 0) return;

        this.tickInProgress = true;

        try {
            const now = Date.now();

            for (const updater of this.handlers.values()) {
                try {
                    const tickLabel = `${updater.messageTag}:tick`;
                    const response = await this.withTimeout(
                        updater.tick(now),
                        this.resolveTimeoutMs(tickLabel, updater.messageTag),
                        tickLabel,
                    );
                    if (this.debug)
                        console.log(`[${updater.messageTag}] outgoing tick response:`, response);
                    if (response && response.length > 0) {
                        this.broadcastToClients(response);
                    }
                } catch (err) {
                    if (this.debug) console.error(`[${updater.messageTag}] tick failed`, err);
                }
            }
        } finally {
            this.tickInProgress = false;
            this.scheduleNextTick();
        }
    }

    /**
     * Serialize init requests on {@link initChain}.
     * Returns this init's own result.
     */
    private waitForInit(config: Initialize["config"]): Promise<void> {
        this.pendingInitCount += 1;

        const run = this.initChain
            .then(
                () => this.doInit(config),
                // A rejected init never blocks the next request.
                () => this.doInit(config),
            )
            .finally(() => {
                this.pendingInitCount -= 1;
            });
        this.initChain = run.catch(() => undefined);
        return run;
    }

    /**
     * Back to a fresh worker's state. On the init chain, so a later init
     * builds only after these handlers stop.
     */
    private release(epoch: number): Promise<void> {
        this.pendingInitCount += 1;
        const run = this.initChain
            .then(async () => {
                // A later init or stop() already ended this generation and stopped its handlers.
                if (epoch !== this.broadcastEpoch || !this.initialized) return;
                this.initialized = false;
                this.invalidateBroadcasts();
                if (this.tickTimeout !== null) {
                    self.clearTimeout(this.tickTimeout);
                    this.tickTimeout = null;
                }
                await Promise.all(
                    Array.from(this.handlers.values()).map((h) => h.stop().catch(() => {})),
                );
            })
            .finally(() => {
                this.pendingInitCount -= 1;
            });
        this.initChain = run.catch(() => undefined);
        return run;
    }

    /**
     * The bus serves ordinary wallet messages only when it is initialized AND
     * no init is in flight.
     */
    private acceptsWalletMessages(): boolean {
        return this.initialized && this.pendingInitCount === 0;
    }

    private async doInit(config: Initialize["config"]) {
        assertTimeoutMap("messageTimeouts", config.messageTimeouts);
        // Cancel any tick scheduled by a previous init so it cannot fire while
        // handlers are stopped or rebuilt.
        if (this.tickTimeout !== null) {
            self.clearTimeout(this.tickTimeout);
            this.tickTimeout = null;
        }
        // `running` stays true across a re-init, so only the epoch can drop a
        // batch already in flight when the outgoing handlers stop.
        this.invalidateBroadcasts();
        const epoch = this.broadcastEpoch;
        // One channel per generation, shared by every handler started here. The
        // bus, not the implementor, is what makes a retained channel inert.
        const channel = {
            broadcast: (response: ResponseEnvelope) => {
                if (epoch !== this.broadcastEpoch) return;
                this.broadcastToClients([response]);
            },
            release: () => this.release(epoch),
        };
        if (this.initialized) {
            // Clear the flag first so onMessage() rejects incoming messages
            this.initialized = false;
            // Stop existing handlers before re-initializing.
            await Promise.all(
                Array.from(this.handlers.values()).map((h) => h.stop().catch(() => {})),
            );
        }
        this.messageTimeoutOverrides = {
            ...this.constructorTimeoutOverrides,
            ...(config.messageTimeouts ?? {}),
        };

        const services = await this.buildServicesFn(config);

        const started: MessageHandler[] = [];
        try {
            for (const updater of this.handlers.values()) {
                if (this.debug) console.log(`Starting updater: ${updater.messageTag}`);
                await updater.start(services, { walletRepository: this.walletRepository }, channel);
                started.push(updater);
            }
        } catch (err) {
            await Promise.all(started.map((h) => h.stop().catch(() => {})));
            this.initialized = false;
            throw err;
        }

        // Kick off scheduler
        this.scheduleNextTick();
        this.initialized = true;
    }

    private async buildServices(config: Initialize["config"]): Promise<MessageBusServices> {
        const operatorUrl = config.operatorUrl ?? config.arkServer?.url;
        // Both providers would fall back to the mainnet operator in silence.
        if (!operatorUrl) throw new Error("Message bus config needs an operatorUrl");
        const arkProvider = new RestOperatorProvider(operatorUrl);
        const storage = {
            walletRepository: this.walletRepository,
            contractRepository: this.contractRepository,
            ...(this.intentRepository && { intentRepository: this.intentRepository }),
        };
        const delegateProvider = config.delegateUrl
            ? new RestDelegateProvider(config.delegateUrl)
            : undefined;
        const indexerProvider = new RestIndexerProvider(operatorUrl);
        const executorProvider = config.executorUrl
            ? new RestExecutorProvider(config.executorUrl)
            : undefined;

        const serialized = normalizeSerializedIdentity(config.wallet);

        if (isSigningSerialized(serialized)) {
            const identity = hydrateIdentity(serialized) as Identity;
            const reservationScope = vtxoReservationScope(
                operatorUrl,
                await identity.xOnlyPublicKey(),
            );
            if (this.reservationStore?.scope !== reservationScope) {
                await this.reservationStore?.repository[Symbol.asyncDispose]();
                this.reservationStore = {
                    scope: reservationScope,
                    repository: new IndexedDBVtxoReservationRepository(
                        `arkade-reservations-${reservationScope}`,
                    ),
                };
            }
            const wallet = await Wallet.create({
                identity,
                arkProvider,
                indexerProvider,
                onchainProvider: this.onchainProvider,
                storage: {
                    ...storage,
                    vtxoReservationRepository: this.reservationStore.repository,
                },
                delegateProvider,
                executorProvider,
                settlementConfig: config.settlementConfig,
                concurrentSpending: config.concurrentSpending,
                walletMode: config.walletMode,
                lazyInitialization: config.lazyInitialization,
                birthday: toBirthdayDate(config.birthday),
                watcherConfig: config.watcherConfig,
                lookAheadWindow: config.lookAheadWindow,
                oneShotSubmit: config.oneShotSubmit,
                minBatchExpirySeconds: config.minBatchExpirySeconds,
            });
            return {
                wallet,
                arkProvider,
                readonlyWallet: wallet,
                vtxoReservationScope: reservationScope,
                walletRequestBinding: wallet.network.name
                    ? { scope: reservationScope, network: wallet.network.name }
                    : undefined,
            };
        }

        const identity = hydrateIdentity(serialized) as ReadonlyIdentity;
        const readonlyWallet = await ReadonlyWallet.create({
            lazyInitialization: config.lazyInitialization,
            birthday: toBirthdayDate(config.birthday),
            identity,
            arkProvider,
            indexerProvider,
            onchainProvider: this.onchainProvider,
            storage,
            delegateProvider,
            executorProvider,
            watcherConfig: config.watcherConfig,
        });
        return {
            readonlyWallet,
            arkProvider,
            walletRequestBinding: readonlyWallet.network.name
                ? {
                      scope: vtxoReservationScope(operatorUrl, await identity.xOnlyPublicKey()),
                      network: readonlyWallet.network.name,
                  }
                : undefined,
        };
    }

    private onMessage(event: ExtendableMessageEvent) {
        // Keep the service worker alive while async work is pending.
        // Without this, the browser may terminate the SW mid-operation,
        // causing all pending responses to be lost silently.
        const promise = this.processMessage(event);
        if (typeof event.waitUntil === "function") {
            event.waitUntil(promise);
        }
        return promise;
    }

    private async processMessage(event: ExtendableMessageEvent) {
        const { id, tag, broadcast } = event.data as RequestEnvelope;

        if (tag === "PING") {
            this.deliverResponse(event.source, { id, tag: "PONG" }, { id, tag: "PONG" });
            return;
        }

        if (tag === "INITIALIZE_MESSAGE_BUS") {
            if (this.debug) {
                console.log("Init Command received");
            }
            // Intentionally not wrapped with withTimeout: initialization
            // performs network calls (buildServices) and handler startup
            // that may legitimately exceed the message timeout.
            try {
                await this.waitForInit(event.data.config);
                this.deliverResponse(event.source, { id, tag }, { id, tag });
                if (this.debug) {
                    console.log("MessageBus initialized");
                }
            } catch (error) {
                // Deliver the failure so the page fails fast
                if (this.debug) console.error("MessageBus init failed", error);
                this.deliverResponse(event.source, { id, tag, error: toError(error) }, { id, tag });
            }
            return;
        }

        if (!this.acceptsWalletMessages()) {
            if (this.debug)
                console.warn("Event received while bus unavailable, dropping", event.data);

            const fallbackTag = tag ?? "unknown";
            const error =
                this.pendingInitCount > 0
                    ? new MessageBusInitializingError()
                    : new MessageBusNotInitializedError();
            this.deliverResponse(
                event.source,
                {
                    id,
                    tag: fallbackTag,
                    error,
                },
                { id, tag: fallbackTag },
            );
            return;
        }

        if (!id || !tag) {
            if (this.debug)
                console.error("Invalid message received, missing required fields:", event.data);
            const fallbackTag = tag ?? "unknown";
            this.deliverResponse(
                event.source,
                {
                    id,
                    tag: fallbackTag,
                    error: new TypeError("Invalid message received, missing required fields"),
                },
                { id, tag: fallbackTag },
            );
            return;
        }

        const messageType = this.extractMessageType(event.data);

        if (broadcast) {
            const updaters = Array.from(this.handlers.values());
            const entries = updaters.map((updater) => {
                const requestType = updater.getRequestType?.(event.data) ?? messageType;
                const label = this.labelFor(requestType, updater.messageTag);
                const timeoutMs = this.resolveTimeoutMs(requestType, updater.messageTag);
                const handlerPromise = updater.handleMessage(event.data);
                const raced = updater.isLongRunning?.(event.data)
                    ? handlerPromise
                    : this.withTimeout(handlerPromise, timeoutMs, label);
                return { updater, handlerPromise, raced, requestType };
            });

            const results = await Promise.allSettled(entries.map((e) => e.raced));

            results.forEach((result, index) => {
                const { updater, handlerPromise, requestType } = entries[index];
                const handlerTag = updater.messageTag;
                const context = { id, tag: handlerTag, messageType: requestType };
                if (result.status === "fulfilled") {
                    const response = result.value;
                    // Always deliver a response so the caller's message id
                    // never goes silent. Handlers returning null/undefined
                    // get an explicit ack envelope.
                    this.deliverResponse(
                        event.source,
                        response ?? { id, tag: handlerTag },
                        context,
                    );
                } else {
                    if (this.debug)
                        console.error(`[${handlerTag}] handleMessage failed`, result.reason);
                    const error = toError(result.reason);
                    this.deliverResponse(event.source, { id, tag: handlerTag, error }, context);
                    // If the error was a timeout, keep watching the
                    // underlying handler and surface its eventual result
                    // under the same id.
                    if (result.reason instanceof ServiceWorkerTimeoutError) {
                        this.attachLateDelivery(
                            handlerPromise,
                            event.source,
                            id,
                            handlerTag,
                            requestType,
                        );
                    }
                }
            });
            return;
        }

        const updater = this.handlers.get(tag);
        if (!updater) {
            if (this.debug) console.warn(`[${tag}] unknown message tag, ignoring message`);
            this.deliverResponse(
                event.source,
                {
                    id,
                    tag,
                    error: new Error(`Unknown handler tag: ${tag}`),
                },
                { id, tag, messageType },
            );
            return;
        }

        const requestType = updater.getRequestType?.(event.data) ?? messageType;
        const label = this.labelFor(requestType, tag);
        const timeoutMs = this.resolveTimeoutMs(requestType, tag);
        const handlerPromise = updater.handleMessage(event.data);
        const context = { id, tag, messageType: requestType };
        try {
            const response = updater.isLongRunning?.(event.data)
                ? await handlerPromise
                : await this.withTimeout(handlerPromise, timeoutMs, label);
            if (this.debug) console.log(`[${tag}] outgoing response:`, response);
            // Always deliver a response so the caller's message id never
            // goes silent. A handler returning null/undefined yields an
            // explicit ack envelope.
            this.deliverResponse(event.source, response ?? { id, tag }, context);
        } catch (err) {
            if (this.debug) console.error(`[${tag}] handleMessage failed`, err);
            const error = toError(err);
            this.deliverResponse(event.source, { id, tag, error }, context);
            // When we abandoned the handler via timeout, keep watching it
            // so the client's message id eventually gets a final response.
            if (err instanceof ServiceWorkerTimeoutError) {
                this.attachLateDelivery(handlerPromise, event.source, id, tag, requestType);
            }
        }
    }

    /**
     * Race `promise` against a timeout. Note: this does NOT cancel the
     * underlying work — the original promise keeps running. Call
     * `attachLateDelivery` after catching the timeout to surface the
     * eventual result so the message id does not go silent.
     */
    private withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
        if (timeoutMs <= 0) return promise;
        return new Promise((resolve, reject) => {
            const timer = self.setTimeout(() => {
                reject(
                    new ServiceWorkerTimeoutError(
                        `Message handler timed out after ${timeoutMs}ms (${label})`,
                    ),
                );
            }, timeoutMs);
            promise.then(
                (val) => {
                    self.clearTimeout(timer);
                    resolve(val);
                },
                (err) => {
                    self.clearTimeout(timer);
                    reject(err);
                },
            );
        });
    }

    /**
     * Extract the declared `type` from a request envelope (e.g. "SETTLE").
     * Not every envelope carries a type (PING/INIT are special cased
     * earlier), so this returns undefined for envelopes that lack one.
     */
    private extractMessageType(data: RequestEnvelope): string | undefined {
        const maybeType = (data as RequestEnvelope & { type?: unknown }).type;
        return typeof maybeType === "string" ? maybeType : undefined;
    }

    /**
     * Resolve the timeout for an operation. Message-type overrides take
     * precedence over handler-tag overrides, with the bus-wide default
     * (`messageTimeoutMs`) as the final fallback.
     */
    private resolveTimeoutMs(messageType: string | undefined, handlerTag: string): number {
        if (messageType && Object.hasOwn(this.messageTimeoutOverrides, messageType)) {
            return this.messageTimeoutOverrides[messageType];
        }
        if (Object.hasOwn(this.messageTimeoutOverrides, handlerTag)) {
            return this.messageTimeoutOverrides[handlerTag];
        }
        return this.messageTimeoutMs;
    }

    /**
     * Build a human-readable label for timeout errors. Format:
     * `"<MESSAGE_TYPE> via <HANDLER_TAG>"` when both are known, else the
     * handler tag alone. Used so timeout errors name the operation the
     * client actually triggered (e.g. SETTLE) rather than just the
     * handler that received it (e.g. WALLET_UPDATER).
     */
    private labelFor(messageType: string | undefined, handlerTag: string): string {
        return messageType ? `${messageType} via ${handlerTag}` : handlerTag;
    }

    /**
     * Post a response to the originating client. When `source` is null
     * (client tab closed, detached frame, etc.) the response cannot be
     * delivered; we log the drop in debug mode so it is not invisible.
     */
    private deliverResponse(
        source: ExtendableMessageEvent["source"],
        response: ResponseEnvelope,
        context: { id?: string; tag: string; messageType?: string },
    ): void {
        if (!source) {
            if (this.debug)
                console.warn(`[${context.tag}] cannot deliver response: event.source is null`, {
                    id: context.id,
                    messageType: context.messageType,
                });
            return;
        }
        // postMessage's structured clone normalizes a custom Error name to
        // "Error"; a plain-string copy survives, and the page restores it.
        // Stamped HERE — the single egress — so the bus's own typed errors
        // (MessageBusInitializingError, ServiceWorkerTimeoutError, …) and
        // every handler's, present or future, all carry their names without
        // each site remembering to.
        if (response.error instanceof Error && !response.errorName) {
            response.errorName = response.error.name;
        }
        source.postMessage(response);
    }

    /**
     * After a handler times out the client has already received a timeout
     * error, but the handler keeps running. Attach a follow-up so the
     * handler's eventual result (or error) is delivered under the same
     * message id, or — if the handler never completes within
     * {@link LATE_DELIVERY_GRACE_MS} — an "Operation abandoned" error is
     * sent so the client's listener (if still attached) does not hang.
     */
    private attachLateDelivery(
        handlerPromise: Promise<ResponseEnvelope | null>,
        source: ExtendableMessageEvent["source"],
        id: string,
        tag: string,
        messageType: string | undefined,
    ): void {
        const context = { id, tag, messageType };
        const settle = (response: ResponseEnvelope) => {
            if (record.settled) return;
            record.settled = true;
            self.clearTimeout(record.deadline);
            this.lateDeliveries.delete(record);
            this.deliverResponse(source, response, context);
        };
        const record: LateDelivery = {
            settled: false,
            deadline: self.setTimeout(
                () =>
                    settle({
                        id,
                        tag,
                        error: new Error(
                            `Operation abandoned: handler did not complete within ${LATE_DELIVERY_GRACE_MS}ms after timeout (${this.labelFor(messageType, tag)})`,
                        ),
                    }),
                LATE_DELIVERY_GRACE_MS,
            ),
        };
        this.lateDeliveries.add(record);

        handlerPromise.then(
            (response) => settle(response ?? { id, tag }),
            (err) => settle({ id, tag, error: toError(err) }),
        );
    }

    /**
     * Returns the registered SW for the path.
     * It uses the functions in `service-worker-manager.ts` module.
     * @param path
     * @return the Service Worker
     * @throws if not running in a browser environment
     */
    static async getServiceWorker(path?: string) {
        return getActiveServiceWorker(path);
    }

    /**
     * Set up and register the Service Worker, ensuring it's done once at most.
     * It uses the functions in `service-worker-manager.ts` module.
     * @param path
     * @return the Service Worker
     * @throws if not running in a browser environment
     */
    static async setup(path: string) {
        await setupServiceWorkerOnce(path);
        return getActiveServiceWorker(path);
    }
}

function toError(value: unknown): Error {
    return value instanceof Error ? value : new Error(String(value));
}
