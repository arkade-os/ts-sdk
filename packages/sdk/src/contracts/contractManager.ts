import { collectContracts } from "../repositories/contractRepository";
import { hex } from "@scure/base";
import { IndexerProvider, type IndexerUtxo } from "../providers/indexer";
import { isRetryableProviderError } from "../providers/availability";
import { WalletRepository } from "../repositories/walletRepository";
import {
    CandidateDeps,
    Contract,
    ContractEvent,
    ContractEventCallback,
    ContractState,
    ContractWatchState,
    ContractHandler,
    ContractWithVtxos,
    Discoverable,
    DiscoveredContract,
    DiscoveryDeps,
    GetContractsFilter,
    PathContext,
    PathSelection,
    ExtendedContractVtxo,
    WatchedScript,
    hasCandidates,
    isContractVtxoEvent,
    isDiscoverable,
    isWatchedContract,
    watchStateOf,
} from "./types";
import { ContractWatcher, ContractWatcherConfig } from "./contractWatcher";
import { ArkadeContractHandler, contractHandlers, ExecutorContractHandler } from "./handlers";
import { equalBytes } from "@scure/btc-signer/utils.js";
import { proofTapLeafScriptOf, scriptFromTapLeafScript, type TapLeafScript } from "../script/base";
import { speculativeReceiveMetadata } from "./handlers/helpers";
import { Coin, ExtendedVirtualCoin, Outpoint, VirtualCoin } from "../wallet";
import {
    getAllNormalizedVtxos,
    getNormalizedVtxos,
    isVirtualCoin,
    normalizeVtxo,
    type NormalizedExtendedVirtualCoin,
} from "../wallet/vtxo";
import {
    deriveContractTapscripts,
    extendVirtualCoinForContract,
    type ContractTapscriptCache,
    type ContractTapscripts,
} from "../wallet/utils";
import { UnannotatableInputError } from "./spendability";
import { UnsupportedProgramVersionError } from "../arkade/program";
import { ContractFilter, ContractRepository, BatchRegistrationRepository } from "../repositories";
import { reconcileIntents, type IntentReconciliationDeps } from "../wallet/intentReconciliation";
import {
    advanceSyncCursor,
    computeSyncWindow,
    cursorCutoff,
    getSyncCursor,
    updateWalletState,
} from "../utils/syncCursors";
import {
    applyRecordedSpends,
    getVtxosForContract,
    hasVtxosForContract,
    inVtxoWriteOrder,
    saveVtxosForContract,
    vtxoOutpoint,
    warnAndFilterVtxosForScript,
} from "./vtxoOwnership";
import { DEFAULT_PAGE_SIZE, OUTPOINT_QUERY_CHUNK_SIZE } from "./constants";
import { assertNonNegativeMs } from "../utils/time";
import type { OnchainProvider } from "../providers/onchain";
import type { Network } from "../networks";
import { OnchainContractWatcher } from "./onchainWatcher";
import { isExplorerCoin, onchainAddressOf, toOnchainCoinRow } from "./onchainCoins";
import { isOnchainScoped, scopeOf } from "./scope";

/**
 * Whether two *different* contract types may share one repository row when their derived
 * pkScripts collide (`script` is the row identity).
 *
 * `default` and `boarding` share the `DefaultVtxo.Script` shape and differ only by CSV value, so
 * a server whose unilateral-exit and boarding-exit delays coincide makes them byte-identical;
 * {@link ContractManager.upsertContract} keeps the first row. Any other pairing is a real
 * script/params mismatch and throws. The rule is type-only, so it applies at every HD index,
 * which equal-delay restore needs.
 *
 * @internal Exported for unit tests; not part of the public API surface.
 */
export function areCoalescibleContractTypes(a: string, b: string): boolean {
    return (a === "default" && b === "boarding") || (a === "boarding" && b === "default");
}

/**
 * The rows a read syncs. An unfiltered read covers what background monitoring covers; a caller
 * that names any field (`script`, `watch`, `type`, ...) asked for exactly those rows, retained
 * included. `{}` and a structured clone of a filter with `undefined` fields count as unfiltered.
 */
function syncScope(filter: GetContractsFilter | undefined, contracts: Contract[]): Contract[] {
    const unfiltered = filter === undefined || Object.values(filter).every((v) => v === undefined);
    return unfiltered ? contracts.filter(isWatchedContract) : contracts;
}

/** A {@link Contract} for {@link ContractWatcher.addContract} only; never persisted. */
function toWatchOnlyContract(params: CreateContractParams): Contract {
    return { ...params, state: params.state ?? "active", createdAt: Date.now() };
}

type TapscriptMemo = Map<
    string,
    { key: string; handler: ContractHandler<unknown>; tapscripts: ContractTapscripts }
>;
const TAPSCRIPT_MEMO_MAX_ENTRIES = 1024;

/**
 * Only Arkade programs name tweaked operator keys, and the Executor's contracts no emulator
 * co-signs; deriving any other contract is wasted work.
 */
const carriesOperatorKeyTweaks = (contract: Contract): boolean =>
    contract.type === ArkadeContractHandler.type ||
    (contract.type === ExecutorContractHandler.type &&
        contract.params.emulatorPubKey === undefined);

const sameLeaf = (a: TapLeafScript, b: TapLeafScript): boolean => equalBytes(a[1], b[1]);

/** The hashes `derived` holds for the leaves `coin` carries, if it holds any. */
function operatorKeyTweaksFor(coin: ExtendedVirtualCoin, derived: ContractTapscripts) {
    const forfeit = coin.forfeitTapLeafScript;
    const proof = proofTapLeafScriptOf(coin);
    if (
        sameLeaf(forfeit, derived.forfeitTapLeafScript) &&
        sameLeaf(proof, derived.proofTapLeafScript)
    ) {
        return derived.operatorKeyTweaks;
    }
    if (!sameLeaf(forfeit, proof)) return undefined;
    return derived.operatorKeyTweaksByLeaf?.get(hex.encode(scriptFromTapLeafScript(forfeit)));
}

/** Deriving a contract's script is pure in this key, so memoized verdicts are keyed by it. */
function contractKey(contract: Contract): string {
    return `${contract.type}\u0000${contract.script}\u0000${JSON.stringify(contract.params)}`;
}

/** Distinct from {@link contractKey}: a handler registered later must not read this verdict back. */
function noHandlerKey(contract: Contract): string {
    return `${contractKey(contract)}\u0000no-handler`;
}

/**
 * Which of `vtxos`' contracts this runtime can annotate, with the tapscripts built along the way
 * and a reason for each that it cannot.
 *
 * A persisted row stops being annotatable when its handler is not registered in this build or
 * rejects the stored params. A bulk sync must drop just that contract's VTXOs rather than let
 * one row fail balance, history, coin selection and `initialize`.
 */
function annotatableIn(
    scriptToContract: ReadonlyMap<string, Contract>,
    vtxos: readonly { script: string }[],
    memo?: TapscriptMemo,
): {
    scripts: Set<string>;
    cache: ContractTapscriptCache;
    failures: Map<string, string>;
    /** Rows this SDK cannot read (no handler, or an unsupported program version), as `script → { key, reason }`. */
    unsupported: Map<string, { key: string; reason: string }>;
} {
    const scripts = new Set<string>();
    const cache: ContractTapscriptCache = new Map();
    const failures = new Map<string, string>();
    const unsupported = new Map<string, { key: string; reason: string }>();
    for (const script of new Set(vtxos.map((vtxo) => vtxo.script))) {
        const contract = scriptToContract.get(script);
        if (!contract) continue; // not ours; dropped by the caller's filter
        try {
            // Pure in (type, params) under one handler; a swapped or removed handler must re-derive.
            const key = contractKey(contract);
            const handler = contractHandlers.get(contract.type);
            if (!handler) {
                unsupported.set(script, {
                    key: noHandlerKey(contract),
                    reason: `'${contract.type}' at ${script}: no handler registered`,
                });
                continue;
            }
            const hit = memo?.get(script);
            let tapscripts: ContractTapscripts;
            if (hit && hit.key === key && hit.handler === handler) {
                tapscripts = hit.tapscripts;
                memo!.delete(script);
                memo!.set(script, hit);
            } else {
                memo?.delete(script);
                tapscripts = deriveContractTapscripts(contract);
                if (handler && memo) {
                    memo.set(script, { key, handler, tapscripts });
                    if (memo.size > TAPSCRIPT_MEMO_MAX_ENTRIES) {
                        memo.delete(memo.keys().next().value!);
                    }
                }
            }
            cache.set(script, tapscripts); // aliases the memo; extendVtxoFromContract clones before use
            scripts.add(script);
        } catch (err) {
            const reason = `'${contract.type}' at ${script}: ${err instanceof Error ? err.message : String(err)}`;
            if (err instanceof UnsupportedProgramVersionError) {
                unsupported.set(script, { key: contractKey(contract), reason });
            } else {
                failures.set(script, reason);
            }
        }
    }
    return { scripts, cache, failures, unsupported };
}

/**
 * Sync paths pass the contracts they fetched for rather than re-reading the repository: a row
 * deleted while the indexer fetch was in flight would otherwise throw on annotation.
 */
function annotateAgainst(
    vtxos: VirtualCoin[],
    byScript: Map<string, Contract>,
    // Per-contract memo: rebuilding the taproot tree per VTXO dominates long histories (#521).
    tapscripts: ContractTapscriptCache = new Map(),
): NormalizedExtendedVirtualCoin[] {
    // `vtxos` is caller-supplied, so normalize before annotating: the annotated coins flow on
    // into forfeit construction and repository writes.
    return vtxos.map((vtxo) =>
        extendVirtualCoinForContract(normalizeVtxo(vtxo), byScript, tapscripts),
    );
}

/**
 * Hard cap on the HD index range {@link scanContracts} probes, so a handler that reports a hit
 * at every index cannot hang the wallet. Reaching it is a structural failure, not completion.
 */
const SCAN_MAX_INDEX = 10_000;

/**
 * HD indices probed concurrently per {@link scanContracts} window. Only overlaps round trips;
 * the discovered set equals a serial scan. 10 keeps worst-case over-scan under one window.
 */
const DEFAULT_SCAN_BATCH = 10;

/**
 * How long a chain tip read stays usable for {@link PathContext.blockHeight}. A stale (lower)
 * height can only withhold a just-matured height-gated path, never offer an immature one.
 */
const CHAIN_TIP_TTL_MS = 30_000;

/**
 * Upper bound on a chain tip read. `fetch` has no timeout and a quiet socket never settles, so
 * without this one stalled read hangs every path query joined to it. Expiry = tip unknown.
 */
const CHAIN_TIP_TIMEOUT_MS = 5_000;

/**
 * An input for {@link IContractManager.assertSpendableNow}.
 *
 * Prefer passing a full {@link VirtualCoin}: a relative (CSV) timelock is measured from the
 * coin's own confirmation (`status.block_height` / `status.block_time`). The bare shape still
 * answers every absolute (CLTV) question.
 */
export type AssertSpendableInput = { txid: string; vout: number; script: string };

export type RefreshVtxosOptions = {
    /** Narrow the refresh to these scripts. A subset query, so the sync cursor does not advance. */
    scripts?: string[];
    /** Time window overriding the cursor-derived one. The cursor never advances on a window. */
    after?: number;
    /** @see after */
    before?: number;
    /**
     * When true and `scripts` is not set, refresh every repository contract rather than the
     * watcher's watched set. A superset, so the cursor still advances (absent `after`/`before`).
     *
     * @defaultValue `false`
     */
    includeInactive?: boolean;
};

/**
 * A single `Discoverable` handler's discovery failure, captured during a
 * {@link IContractManager.scanContracts} run instead of aborting the loop.
 */
export interface HandlerError {
    handler: string;
    /** The failed index, or the first index of a failed `discoverRange` window. */
    fromIndex: number;
    /** Inclusive end of a failed `discoverRange` window; absent for a single index. */
    toIndex?: number;
    error: unknown;
}

/**
 * One handler's answer for a whole scan window. Failures are keyed by anchor index (a batched
 * failure anchors at the range's first index).
 */
interface HandlerWindowProbe {
    found: Map<number, DiscoveredContract[]>;
    indeterminate: Set<number>;
    errors: Map<number, HandlerError>;
}

/** Outcome of a {@link IContractManager.scanContracts} run. */
export interface ScanResult {
    /**
     * Highest HD index at which any handler confirmed a contract (`-1` if none), including hits
     * past {@link ScanResult.truncatedAt}. Safe to record unconditionally (the watermark is a
     * monotonic max); withholding it risks re-issuing a funded index as a fresh address.
     */
    highestConfirmedUsedIndex: number;
    /**
     * First index a handler failed at (neither hit nor confirmed miss). Indices `>= truncatedAt`
     * are unverified and the caller must retry; scanning is idempotent. `undefined` when the
     * scan closed a genuine gap.
     */
    truncatedAt?: number;
    /** Per-handler discovery failures. Non-empty implies `truncatedAt` is set. */
    handlerErrors: HandlerError[];
}

/** Options for {@link IContractManager.scanContracts}. */
export interface ScanContractsOptions {
    /** Default 20. A non-positive / non-integer value throws. */
    gapLimit?: number;
    /**
     * HD indices probed per window (default {@link DEFAULT_SCAN_BATCH}); also the width a
     * {@link Discoverable.discoverRange} handler collapses into one request. The discovered set
     * is independent of it. A non-positive / non-integer value throws. Ignored when `hd` is false.
     */
    batchSize?: number;
    /** HD mode → gap loop guided by the gap counter; false → probe only index 0. */
    hd: boolean;
    /** Materialize the descriptor at an HD index. A throw here is fatal and propagates. */
    materialize: (index: number) => string;
    /** Read-only context injected into every `discoverAt` call. */
    deps: DiscoveryDeps;
}

/**
 * Freshness of the ContractManager's provider-backed sync. `degraded` means the most recent sync
 * hit a retryable indexer/operator failure and repository state is being served; it returns to
 * `online` on the next successful sync.
 *
 * `syncing` says a provider sync is in flight right now, so a read can be served from the
 * repository while the work that refreshes it runs on. Optional so adding it breaks no
 * implementer of this public interface; {@link ContractManager} always sets it.
 */
export type ContractSyncState =
    | { mode: "online"; syncing?: boolean; lastSyncedAt?: number }
    | { mode: "degraded"; syncing?: boolean; reason: string; lastSyncedAt?: number };

export interface IContractManager extends Disposable {
    /**
     * Create and register a new contract, keyed by its script. Implementations may validate that
     * a handler exists for `params.type` and that `params.script` matches the derived script.
     */
    createContract(params: CreateContractParams): Promise<Contract>;

    /**
     * {@link createContract} for a set, one indexer round trip instead of N. Optional so existing
     * implementers (e.g. the service-worker proxy) keep compiling; callers fall back.
     */
    createContracts?(paramsList: CreateContractParams[]): Promise<Contract[]>;

    /**
     * List contracts with optional filters.
     *
     * @example
     * ```typescript
     * const active = await manager.getContracts({ state: "active" });
     * ```
     */
    getContracts(filter?: GetContractsFilter): Promise<Contract[]>;

    /** List contracts (all when no filter) with their current virtual outputs. `unspentOnly`
     * omits spent VTXOs from the repository result; it does not narrow the provider sync.
     * An unfiltered read syncs watched rows only and returns retained rows' stored VTXOs; pass
     * `watch` or `script` (any filter field) to refresh retained rows too. */
    getContractsWithVtxos(
        filter?: GetContractsFilter,
        pageSize?: number,
        options?: { maxSyncAgeMs?: number; unspentOnly?: boolean; requireSynced?: boolean },
    ): Promise<ContractWithVtxos[]>;

    /** Latest provider-sync health. See {@link ContractSyncState}. */
    getSyncState(): ContractSyncState;

    /**
     * Contracts with their repository VTXOs, answered without waiting on the indexer. A sync
     * older than `vtxoSyncMaxAgeMs` is requested in the background (skipped while the lazy boot
     * runs); check {@link getSyncState} before trusting the result. For display, never coin
     * selection. An unfiltered read requests a sync for watched rows only; pass `watch` or
     * `script` to refresh retained rows.
     *
     * The read itself never waits, but reaching the manager can: without `lazyInitialization`
     * its construction runs the boot sync, and a read racing it (a worker still handling
     * `INIT_WALLET`) waits for that. Through the service worker, {@link getSyncState} is cached
     * right after the read, so it usually reports `syncing` until the next proxy call refreshes it.
     */
    getStoredContractsWithVtxos(filter?: GetContractsFilter): Promise<ContractWithVtxos[]>;

    /**
     * Settles when the `lazyInitialization` boot (look-ahead drain, reconcile, watcher start)
     * finishes; immediately when there is none. Never rejects: a failed boot is reported through
     * {@link getSyncState}.
     */
    whenBooted?(): Promise<void>;

    /** Retries pending batch recovery, retaining the wallet's active-settlement guard. */
    reconcilePendingBatchRegistrations?(): Promise<void>;

    /**
     * Stamp raw virtual outputs with their contract's tapscripts (forfeit, intent, tap tree).
     * Throws when a vtxo's script has no registered contract, so the wallet never silently stamps
     * the default tapscript onto a non-default vtxo.
     */
    annotateVtxos(
        vtxos: VirtualCoin[],
        tapscripts?: ContractTapscriptCache,
    ): Promise<NormalizedExtendedVirtualCoin[]>;

    /**
     * Throw unless every one of `vtxos` still has an annotatable contract.
     *
     * Spending uses the tapscripts stored on the coin, so an unannotatable contract still
     * broadcasts and only fails in the post-submit bookkeeping. Call this before submitting to
     * refuse the spend instead of broadcasting a transaction whose local state can't be recorded.
     */
    assertAnnotatable(
        vtxos: readonly { txid: string; vout: number; script: string }[],
    ): Promise<void>;

    /**
     * `vtxos` with the `operatorKeyTweaks` their contract derives for the leaf they carry.
     *
     * The field is never persisted, so a coin read other than through this manager (the service
     * worker's repository read, a caller's own store) arrives without it, and the operator refuses
     * the spend. Coins that already carry tweaks, or leaves the contract derives none for, are
     * returned unchanged. The result keeps the order and length of `vtxos`.
     *
     * Optional so embedders' own `IContractManager`s keep compiling.
     */
    withOperatorKeyTweaks?<T extends ExtendedVirtualCoin>(vtxos: readonly T[]): Promise<T[]>;

    /**
     * Throw when one of `vtxos` belongs to a contract that provably cannot be spent right now,
     * asking each owning handler's {@link ContractHandler.assertSpendableNow}.
     *
     * Complements {@link isContractGenericallySpendable}: explicit-input APIs stay open to escrow
     * on purpose, but spending too early fails locally, naming the timelock, instead of as a
     * protocol rejection. Contracts whose handler has no opinion cost nothing (no chain-tip read).
     *
     * Optional so embedders' own `IContractManager`s keep compiling; omitting it = no opinion.
     */
    assertSpendableNow?(
        vtxos: readonly AssertSpendableInput[],
        walletDescriptor?: () => Promise<string | undefined>,
    ): Promise<void>;

    /**
     * Which of `vtxos` their owning handler refuses right now, or that no registered handler can
     * spend, keyed by outpoint (`txid:vout`) with the reason. The predicate form of {@link assertSpendableNow}, for callers
     * that drop a refused input rather than fail the batch.
     *
     * Keyed per outpoint, not per script: a CSV timelock is measured from each coin's own
     * confirmation, so two coins on one contract can disagree.
     */
    unspendableNowReasons?(
        vtxos: readonly AssertSpendableInput[],
        walletDescriptor?: () => Promise<string | undefined>,
    ): Promise<Map<string, string>>;

    /** Update mutable contract fields; `script` and `createdAt` are immutable. */
    updateContract(
        script: string,
        updates: Partial<Omit<Contract, "script" | "createdAt">>,
    ): Promise<Contract>;

    /**
     * Update only the contract state. `inactive` governs receive-address selection and does not
     * stop watching; see {@link ContractState} and {@link setContractWatchState}.
     */
    setContractState(script: string, state: ContractState): Promise<void>;

    /**
     * Update only the contract's watch state. An unchanged state is a no-op (no write, no
     * resubscribe); a missing `watch` field counts as `watched`.
     *
     * `retained` drops the script from the subscription and sweep while keeping the row (history,
     * annotation, restore). It syncs the script once first, while still watched, and throws,
     * leaving the state unchanged, if that sync fails. `awaiting-funds` watches only until
     * funded, then the manager demotes it to `retained`.
     *
     * @see ContractWatchState
     */
    setContractWatchState(script: string, watch: ContractWatchState): Promise<void>;

    /**
     * Delete a contract by script, dropping both the row and the watch. Destructive: the row keeps
     * its VTXOs annotatable and its history readable, so to stop watching a finished contract use
     * {@link setContractWatchState}(`"retained"`) instead.
     */
    deleteContract(script: string): Promise<void>;

    /** Currently spendable paths for a contract; empty if the contract or handler is unknown. */
    getSpendablePaths(options: GetSpendablePathsOptions): Promise<PathSelection[]>;

    /** All possible spending paths for a contract; empty if the contract or handler is unknown. */
    getAllSpendingPaths(options: GetAllSpendingPathsOptions): Promise<PathSelection[]>;

    /**
     * Rows this SDK cannot read: a type with no registered handler, or a program version it does
     * not support. They are kept but not synced, spent or exited, and do not degrade
     * {@link getSyncState}. Recover one with an SDK that reads it, or, for a program version, call
     * {@link createContract} with current params for the same script, which replaces the row in place.
     */
    getUnsupportedContracts(): Promise<Contract[]>;

    /** Subscribe to contract events. @returns Unsubscribe function */
    onContractEvent(callback: ContractEventCallback): () => void;

    /**
     * Whether the manager was disposed. Background work that outlives a call checks it before it
     * asks the wallet for its manager, which would start a new one. Optional so existing
     * implementers keep compiling.
     */
    readonly isDisposed?: boolean;

    /**
     * Force a virtual output refresh from the indexer: all contracts from scratch, or narrowed to
     * scripts and/or a time window.
     */
    refreshVtxos(opts?: RefreshVtxosOptions): Promise<void>;

    /**
     * Reconcile specific outpoints with the indexer's authoritative state and upsert the result.
     *
     * The delta sync filters by `created_at`, so a VTXO created before the cursor but spent
     * recently never surfaces in `refreshVtxos()`. Use this when handed a stale outpoint (e.g.
     * arkd's `VTXO_ALREADY_SPENT` with a `vtxo_outpoint` in its metadata); the cursor is untouched.
     *
     * Outpoints not owned by any tracked contract are silently dropped.
     */
    refreshOutpoints(outpoints: Outpoint[]): Promise<void>;

    /**
     * Fetch onchain coins for onchain-scoped contracts (and contracts holding
     * unspent unrolled outputs), upsert them, and mark vanished ones spent.
     * No-op without `onchainProvider` and `network`. Narrowed by `scripts`; `fetched` holds coins
     * the caller already fetched, by script, so they are not fetched again.
     * Optional (like {@link watchScript}): the service-worker proxy does not forward it yet.
     */
    syncOnchain?(scripts?: string[], fetched?: ReadonlyMap<string, Coin[]>): Promise<void>;

    /**
     * Record `txid` as the pending spender of stored onchain coins. A sync confirms it once the
     * coin is spent, or releases it if still unspent `ONCHAIN_PENDING_RELEASE_BLOCKS` later.
     * `skipUnknown` marks the stored coins and logs the rest instead of rejecting them all.
     * `height` starts the release countdown; without it the chain tip is fetched.
     */
    markOnchainSpendPending?(
        outpoints: Outpoint[],
        txid: string,
        options?: { skipUnknown?: boolean; height?: number },
    ): Promise<void>;

    /**
     * Rebuild the HD look-ahead watch window around the current allocation
     * watermark. No-op when the manager was configured without `lookAhead`.
     *
     * Call after anything that moves the watermark (restore, boarding
     * allocation, receive rotation, server-signer rotation). Concurrent calls
     * coalesce into a single drain.
     */
    refillLookAhead(): Promise<void>;

    /**
     * Allocate the next signing descriptor through the manager-owned HD watermark. `undefined`
     * when allocation is not configured.
     */
    getNextSigningDescriptor(): Promise<string | undefined>;

    /**
     * Advance the HD signing descriptor watermark to `index` and refill the look-ahead band.
     * No-op when allocation is not configured.
     */
    advanceSigningDescriptorWatermark(index: number): Promise<void>;

    /**
     * Explicit, gap-limit contract discovery used by `wallet.restore()`.
     *
     * Walks HD indices from 0, asking every `Discoverable` handler whether it owns a contract at
     * that index, and registers each find via the idempotent {@link createContract}. A hit by any
     * handler (including an injected swap handler) resets the gap counter.
     *
     * Error contract (safety-critical):
     * - A handler rejecting is **collected** into `handlerErrors` and makes its index (or its
     *   whole {@link Discoverable.discoverRange} range) *indeterminate*: it never advances the
     *   gap counter and the scan stops verifying there, rather than closing a window it never
     *   observed close.
     * - `materialize()` throwing or `createContract` rejecting **propagates**: a silent
     *   truncation would risk hiding user funds.
     *
     * @param opts See {@link ScanContractsOptions}.
     * @returns See {@link ScanResult}. The caller surfaces `truncatedAt` /
     *   `handlerErrors` *after* the inline VTXO pull.
     */
    scanContracts(opts: ScanContractsOptions): Promise<ScanResult>;

    /**
     * Report VTXO activity at `script` without registering a contract or the wallet owning it.
     * Activity arrives as `vtxo_received` / `vtxo_spent` {@link ContractEvent}s without
     * `contract` (narrow with {@link isContractVtxoEvent}); nothing is persisted or counted in
     * balance, renewal or recovery.
     *
     * At-least-once, and re-announces on restart (registration is in-memory). Deduplicate by
     * outpoint and tolerate a `vtxo_spent` with no prior `vtxo_received` (created and spent in
     * one stream gap). Re-registering is a no-op. Reports spendable outputs, preconfirmed
     * included; recoverable or swept ones are not. A set costs one subscription update and one
     * indexer read. Optional so embedders' own `IContractManager`s keep compiling.
     */
    watchScript?(script: string | string[], options?: { label?: string }): Promise<void>;

    /** Stop watching script(s) registered via {@link watchScript}; one subscription rebuild. */
    unwatchScript?(script: string | string[]): Promise<void>;

    /** Scripts registered via {@link watchScript}. Async: a service worker answers over the bus. */
    getWatchedScripts?(): Promise<WatchedScript[]>;

    /** Whether the underlying watcher is currently active. */
    isWatching(): Promise<boolean>;

    /**
     * Release resources (stop watching, clear listeners) and wait for in-flight repository writes.
     */
    dispose(): Promise<void>;
}

/** Options for getting spendable paths. */
export type GetSpendablePathsOptions = {
    contractScript: string;
    /** The virtual output being evaluated */
    vtxo: VirtualCoin;
    /** Whether collaborative spending is available (default: true) */
    collaborative?: boolean;
    /** Wallet descriptor to determine role */
    walletDescriptor?: string;
};

/** Options for getting all possible spending paths. */
export type GetAllSpendingPathsOptions = {
    contractScript: string;
    /** Whether collaborative spending is available (default: true) */
    collaborative?: boolean;
    /** Wallet descriptor to determine role */
    walletDescriptor?: string;
};

/** A broadcast spend still unconfirmed after this many blocks is released. */
export const ONCHAIN_PENDING_RELEASE_BLOCKS = 6;
const ONCHAIN_PENDING_SPENDS_KEY = "onchainPendingSpends";

/** `settings.onchainPendingSpends["txid:vout"]`; `script` locates the owner without a full scan. */
interface OnchainPendingSpend {
    spender: string;
    height: number;
    script: string;
}

export interface ContractManagerConfig {
    /** Opt in to background boot; inspect getSyncState() before using cached data. */
    lazyInitialization?: boolean;
    indexerProvider: IndexerProvider;

    contractRepository: ContractRepository;

    /** Virtual output storage (single source of truth). */
    walletRepository: WalletRepository;

    /**
     * When present, the online sync reconciles persisted non-terminal settlement intents against
     * indexer state (crash recovery) on boot and reconnect; see {@link reconcileIntents}.
     */
    intentRepository?: BatchRegistrationRepository;

    /** Lets the reconciliation release stale intents from arkd; see {@link IntentReconciliationDeps}. */
    intentReconciliation?: Pick<IntentReconciliationDeps, "deleteIntent" | "isOutpointInFlight">;

    /**
     * Exit-data capture hook, fired best-effort after VTXOs are persisted so a
     * virtualTxRepository can store each one's unilateral-exit branch.
     */
    onVtxosPersisted?: (contract: Contract, vtxos: ExtendedVirtualCoin[]) => Promise<void>;

    /** Exit-data prune hook, fired best-effort with the spent outpoints on `vtxo_spent`. */
    onVtxosSpent?: (vtxos: Outpoint[]) => Promise<void>;

    watcherConfig?: Partial<ContractWatcherConfig>;

    /**
     * Enables the HD look-ahead watch window; absent for static / non-HD wallets and embedders.
     * See {@link ContractManager.refillLookAhead}.
     */
    lookAhead?: LookAheadConfig;

    /**
     * Current chain tip for {@link PathContext}; absent or `undefined` leaves `blockHeight` unset,
     * which makes `isCltvSatisfied` refuse every height-typed locktime. Resolve `undefined`
     * rather than rejecting when the tip can't be read.
     *
     * `time` is the tip's timestamp in SECONDS; seconds-typed timelocks should be judged against
     * it because the local clock drifts from chain time. Block-typed CSV stays unspendable
     * regardless: virtual coins never carry `status.block_height`.
     */
    chainTip?: () => Promise<{ height: number; time: number } | undefined>;

    /**
     * How stale {@link ContractManager.getContractsWithVtxos} may let its opportunistic sync be
     * before repeating it (`0`, the default, repeats every call). A budget: it widens the
     * staleness a send's coin selection already has by this much.
     */
    vtxoSyncMaxAgeMs?: number;

    /**
     * How far behind the sync cursor a delta sync re-reads, in ms (default 24h). The indexer filters
     * on arkd's clock, so this must cover how far this host's clock can run ahead of it.
     */
    vtxoSyncOverlapMs?: number;
    /** Enables onchain coin discovery and watching; needs `network` too. */
    onchainProvider?: OnchainProvider;
    network?: Network;
    /** Fired after a new onchain-scoped contract is saved: the onchain address set changed. */
    onOnchainContractCreated?: () => void;
}

/**
 * Wallet-injected surface backing the HD look-ahead window; a callback bundle so the contracts
 * layer never learns what an HD descriptor is.
 */
export interface LookAheadConfig {
    /** Per-side band bound: the window spans `[max(0, w - size), w + size]`. */
    size: number;
    /** Current allocation watermark (`lastIndexUsed ?? -1`). */
    currentWatermark(): Promise<number>;
    /** Allocate the next signing descriptor, advancing the watermark. */
    allocate?(): Promise<string | undefined>;
    /** Advance the allocation watermark to a confirmed/restored index. */
    advanceWatermark?(index: number): Promise<void>;
    /** Signing descriptor at an HD index. Pure derivation. */
    materialize(index: number): string;
    /**
     * Key and timelock axes an externally issued receive script could be anchored to. Read once
     * per refill, so a band rebuilt after `rotateServerSigner` fans the new signer set.
     */
    candidateDeps(): CandidateDeps;
}

/**
 * A watched-but-unpersisted look-ahead index. Never in `contractRepository`, so speculative
 * entries cannot leak into balances, address lists, or history.
 */
interface LookAheadEntry {
    index: number;
    /** Promotion payload. */
    params: CreateContractParams;
    /** Synthesized watcher object (never persisted as-is). */
    contract: Contract;
    /** Awaiting the one-time full-history catch-up sync. */
    catchUpPending: boolean;
}

/** Parameters for creating a new contract. */
export type CreateContractParams = Omit<Contract, "createdAt" | "state"> & {
    /** Initial state (defaults to "active") */
    state?: ContractState;
};

/** Filter set for {@link ContractManager}'s provider sync. */
type SyncContractsOptions = {
    contracts?: Contract[];
    pageSize?: number;
    // Overrides the cursor-derived window.
    window?: { after?: number; before?: number };
    // With no `contracts`: every repository row instead of the watched set (a superset).
    includeInactive?: boolean;
};

/**
 * Central manager for contract lifecycle: creates and persists contracts, queries them with
 * their virtual outputs, selects spendable paths, and emits contract events. The only component
 * that writes VTXO/contract state to the repositories. Watching starts during initialization, so
 * `onContractEvent()` only subscribes.
 *
 * @example
 * ```typescript
 * const manager = await ContractManager.create({
 *   indexerProvider: wallet.indexerProvider,
 *   contractRepository: wallet.contractRepository,
 * });
 *
 * // Register a contract under a registered handler type
 * const contract = await manager.createContract({
 *   label: "Lightning Receive",
 *   type: "arkade",
 *   params: { ... },
 *   script: "5120...",
 *   address: "ark1q...",
 * });
 *
 * // Start watching for events
 * const unsubscribe = manager.onContractEvent((event) => {
 *   console.log(`${event.type} on ${event.contractScript}`);
 * });
 *
 * // Query contracts together with their current virtual outputs
 * const contractsWithVtxos = await manager.getContractsWithVtxos();
 *
 * // Get balance across all contracts
 * const balances = contractsWithVtxos.flatMap(({vtxos}) => vtxos).reduce((acc, vtxo) => acc + vtxo.value, 0)
 *
 * // Later: unsubscribe from events
 * unsubscribe();
 *
 * // Clean up
 * manager.dispose();
 * ```
 */
export class ContractManager implements IContractManager {
    private config: ContractManagerConfig;
    private watcher: ContractWatcher;
    /** Per-sync tapscript caches start empty; this outlives them. Consumers only ever see clones. */
    private readonly tapscriptMemo: TapscriptMemo = new Map();
    private initialized = false;
    private eventCallbacks: Set<ContractEventCallback> = new Set();
    private stopWatcherFn?: () => void;
    /** Watcher events still being handled. They write VTXO rows, so {@link dispose} waits for them. */
    private readonly inFlightEvents = new Set<Promise<unknown>>();
    /** `undefined` while online; the failure reason once a sync degrades. */
    private syncDegradedReason?: string;
    /** Epoch-ms of the last successful provider sync, if any. */
    private lastSyncedAt?: number;
    private syncedAtByScript = new Map<string, number>();
    private syncsInFlight = 0;
    /** The off-critical-path boot sequence, if one is running. @see runBootSequence */
    private bootTask?: Promise<void>;
    /** A catch-up sync requested behind a stored read. @see requestCatchUpSync */
    private catchUpSync?: Promise<void>;
    /** Last chain tip read, with the epoch-ms it was read at. @see currentChainTip */
    private chainTipCache?: { height: number; time: number; at: number };
    /** In-flight chain tip read, so concurrent cache misses share one. */
    private chainTipInflight?: Promise<{ height: number; time: number } | undefined>;
    /** Speculative look-ahead scripts, keyed by script. @see LookAheadEntry */
    private lookAheadEntries: Map<string, LookAheadEntry> = new Map();
    /** In-flight look-ahead drain, if any. @see scheduleLookAheadDrain */
    private lookAheadDrain?: Promise<void>;
    /** A refill was requested while a drain was running. */
    private lookAheadDirty = false;
    /** A fire-and-forget drain failed, so the band is behind the watermark and
     * owes a retry. @see requestLookAheadDrain */
    private lookAheadRefillOwed = false;
    /** Set by {@link dispose}, cleared by a re-`initialize`. A drain outlives the synchronous
     * `dispose()`, so it re-checks this at every await rather than run on a torn-down watcher. */
    private disposed = false;

    /** @see IContractManager.isDisposed */
    get isDisposed(): boolean {
        return this.disposed;
    }
    private onchainWatcher?: OnchainContractWatcher;
    /** Serializes onchain read-modify-writes so a pending spender is never overwritten. */
    private onchainChain: Promise<void> = Promise.resolve();

    private constructor(config: ContractManagerConfig) {
        assertNonNegativeMs("vtxoSyncMaxAgeMs", config.vtxoSyncMaxAgeMs);
        assertNonNegativeMs("vtxoSyncOverlapMs", config.vtxoSyncOverlapMs);
        // A copy, so a caller mutating its object later cannot skip the check.
        this.config = { ...config };
        if (config.onchainProvider && config.network) {
            this.onchainWatcher = new OnchainContractWatcher({
                onchainProvider: config.onchainProvider,
                network: config.network,
                onChange: (scripts) =>
                    void this.syncOnchain(scripts).catch((e) =>
                        console.error("[contracts] watcher-triggered onchain sync failed", e),
                    ),
            });
        }

        this.watcher = new ContractWatcher({
            indexerProvider: config.indexerProvider,
            walletRepository: config.walletRepository,
            ...config.watcherConfig,
        });
    }

    /**
     * Create a ContractManager, load persisted contracts and start watching all of them. Use
     * `onContractEvent()` to register event callbacks.
     */
    static async create(config: ContractManagerConfig): Promise<ContractManager> {
        const cm = new ContractManager(config);
        await cm.initialize();
        return cm;
    }

    /**
     * Latest provider-sync health. See {@link ContractSyncState}. Degradation is recorded by
     * {@link initialize}, {@link getContractsWithVtxos} and {@link createContract}.
     */
    getSyncState(): ContractSyncState {
        const syncing = this.syncsInFlight > 0;
        return this.syncDegradedReason === undefined
            ? { mode: "online", syncing, lastSyncedAt: this.lastSyncedAt }
            : {
                  mode: "degraded",
                  syncing,
                  reason: this.syncDegradedReason,
                  lastSyncedAt: this.lastSyncedAt,
              };
    }

    /** @inheritdoc */
    whenBooted(): Promise<void> {
        return this.bootTask ?? Promise.resolve();
    }

    /** @see ContractManagerConfig.vtxoSyncMaxAgeMs — for factory-built managers. */
    setVtxoSyncMaxAge(maxAgeMs: number): void {
        assertNonNegativeMs("vtxoSyncMaxAgeMs", maxAgeMs);
        this.config.vtxoSyncMaxAgeMs = maxAgeMs;
    }

    /** @see ContractManagerConfig.vtxoSyncOverlapMs — for factory-built managers. */
    setVtxoSyncOverlap(overlapMs: number): void {
        assertNonNegativeMs("vtxoSyncOverlapMs", overlapMs);
        this.config.vtxoSyncOverlapMs = overlapMs;
    }

    private markSyncOnline(): void {
        this.lastSyncedAt = Date.now();
        this.syncDegradedReason = this.syncGapReason();
    }

    /**
     * Why a sync that just succeeded still hasn't covered everything. These outlive the failing
     * sync on purpose: reporting `online` while the band lags or a contract can't be annotated
     * would claim coverage the wallet never had.
     */
    private syncGapReason(): string | undefined {
        const annotations = this.annotationDegradedReason();
        const owedRefill = this.lookAheadRefillOwed
            ? "the look-ahead band is behind the allocation watermark, so a funded address inside it is not being watched yet"
            : undefined;
        const watcher =
            this.watcherStartFailure === undefined
                ? undefined
                : `the contract watcher failed to start, so incoming funds are not being observed — ${this.watcherStartFailure}`;
        const reasons = [annotations, owedRefill, watcher].filter(
            (r): r is string => r !== undefined,
        );
        return reasons.length === 0 ? undefined : reasons.join("; ");
    }

    /** Why the lazy boot's watcher start failed; nothing retries it, so no sync may clear it. */
    private watcherStartFailure?: string;

    /** Contracts a sync could not annotate, as `script → reason`. */
    private annotationFailures = new Map<string, string>();

    /**
     * Rows this SDK cannot read, as `script → contractKey` (or {@link noHandlerKey}). Kept out of
     * {@link annotationFailures}: they are expected after an upgrade, so they must not degrade sync.
     */
    private unsupportedContracts = new Map<string, string>();

    private annotationDegradedReason(): string | undefined {
        if (this.annotationFailures.size === 0) return undefined;
        return `cannot annotate ${this.annotationFailures.size} contract(s), their vtxos are not being synced — ${[...this.annotationFailures.values()].join("; ")}`;
    }

    /**
     * Fold one batch's verdict in. Merged, not replaced: a batch may cover only a subset of the
     * wallet's contracts and must not erase what a wider sync found.
     */
    private recordAnnotationFailures(
        annotated: ReadonlySet<string>,
        failures: ReadonlyMap<string, string>,
        unsupported: ReadonlyMap<string, { key: string; reason: string }>,
    ): void {
        for (const script of annotated) {
            this.annotationFailures.delete(script);
            this.unsupportedContracts.delete(script);
        }
        for (const [script, reason] of failures) {
            this.unsupportedContracts.delete(script);
            this.annotationFailures.set(script, reason);
            console.warn(`[contracts] cannot annotate contract ${reason}; skipping its vtxos`);
        }
        for (const [script, { key, reason }] of unsupported) {
            this.annotationFailures.delete(script);
            if (this.unsupportedContracts.get(script) === key) continue; // warned already
            this.unsupportedContracts.set(script, key);
            console.warn(`[contracts] cannot annotate contract ${reason}; skipping its vtxos`);
        }
    }

    /**
     * Whether this SDK cannot read `contract`: no handler is registered for its type, or its
     * program version is unsupported. The version verdict is memoized per {@link contractKey}, so a
     * re-created row is never answered from its predecessor's verdict.
     */
    private isUnsupported(contract: Contract): boolean {
        const handler = contractHandlers.get(contract.type);
        if (!handler) return true;
        const key = contractKey(contract);
        if (this.unsupportedContracts.get(contract.script) === key) return true;
        if (this.tapscriptMemo.get(contract.script)?.key === key) return false;
        try {
            handler.createScript(contract.params);
            return false;
        } catch (err) {
            if (!(err instanceof UnsupportedProgramVersionError)) return false;
            this.unsupportedContracts.set(contract.script, key);
            return true;
        }
    }

    /** A retryable failure degrades sync state instead of propagating; terminal ones still throw. */
    /** Returns the swallowed retryable error, if any. */
    private async trySync(sync: () => Promise<unknown>): Promise<unknown> {
        try {
            await sync();
            this.markSyncOnline();
            return undefined;
        } catch (err) {
            if (!isRetryableProviderError(err)) throw err;
            this.markSyncDegraded(err);
            return err;
        }
    }

    private markSyncDegraded(err: unknown): void {
        this.syncDegradedReason = err instanceof Error ? err.message : String(err);
    }

    private async initialize(): Promise<void> {
        if (this.initialized) {
            return;
        }
        this.disposed = false;

        // Register watched contracts BEFORE the first sync so it scopes to the real watched set.
        // Retained rows are read from the repository on demand.
        const contracts = await collectContracts(this.config.contractRepository, {
            watch: ["watched", "awaiting-funds"],
        });
        for (const contract of contracts) {
            await this.watcher.addContract(contract);
        }

        if (!this.config.lazyInitialization) {
            // Band BEFORE the boot sync, so new window scripts get their full-history catch-up first.
            // A retryable failure must not end startup, but the band now lags the watermark: record
            // an owed refill, paid by the next contract event (`handleContractEvent`).
            try {
                await this.scheduleLookAheadDrain();
            } catch (err) {
                if (!isRetryableProviderError(err)) throw err;
                this.lookAheadRefillOwed = true;
                this.markSyncDegraded(err);
            }

            // Best-effort: a retryable failure degrades; the watcher still starts and reconciles later.
            await this.trySync(() => this.reconcileWatched());

            this.initialized = true;

            this.stopWatcherFn = await this.watcher.startWatching((event) =>
                this.onWatcherEvent(event),
            );
            return;
        }
        this.initialized = true;

        const boot: Promise<void> = this.runBootSequence();
        this.bootTask = boot;
        void boot
            .catch(() => {})
            .finally(() => {
                if (this.bootTask === boot) this.bootTask = undefined;
            });
    }

    private async runBootSequence(): Promise<void> {
        this.syncsInFlight++;
        this.watcherStartFailure = undefined;
        try {
            try {
                await this.scheduleLookAheadDrain();
            } catch (err) {
                // Owed for any failure, as in `requestLookAheadDrain`: the debt keeps the state
                // degraded across later syncs, and the next contract event retries the drain.
                this.lookAheadRefillOwed = true;
                this.reportBackgroundFailure("look-ahead drain", err);
            }

            try {
                await this.reconcileWatched();
                this.markSyncOnline();
            } catch (err) {
                this.reportBackgroundFailure("boot sync", err);
            }

            if (this.disposed) return;
            try {
                const stopWatching = await this.watcher.startWatching((event) =>
                    this.onWatcherEvent(event),
                );
                if (this.disposed) stopWatching();
                else this.stopWatcherFn = stopWatching;
            } catch (err) {
                this.watcherStartFailure = err instanceof Error ? err.message : String(err);
                this.reportBackgroundFailure("watcher start", err);
            }
        } finally {
            this.syncsInFlight--;
        }
    }

    /** Tracked so {@link dispose} can wait for handlers still writing. */
    private onWatcherEvent(event: ContractEvent): Promise<boolean> {
        const handled = this.handleContractEvent(event).catch((error) => {
            console.error("Error handling contract event:", error);
            return false;
        });
        this.inFlightEvents.add(handled);
        void handled.finally(() => this.inFlightEvents.delete(handled));
        return handled;
    }

    /** No throw: construction returned long ago, so the state is the channel. */
    private reportBackgroundFailure(stage: string, err: unknown): void {
        this.markSyncDegraded(err);
        if (!isRetryableProviderError(err)) {
            console.error(`[contracts] background ${stage} failed`, err);
        }
    }

    /**
     * Delta-sync the watched set (boot and reconnect), then reconcile the pending frontier, which
     * catches not-yet-finalized virtual outputs that can sit outside any delta window.
     */
    private async reconcileWatched(): Promise<void> {
        await this.syncContracts({});
        const watched = this.watcher.getWatchedContracts();
        if (watched.length > 0) {
            await this.reconcilePendingFrontier(watched);
        }
        await this.reconcileStaleIntents();
    }

    /**
     * Crash-recovery for settlement intents left non-terminal by a mid-settle crash (see
     * {@link reconcileIntents}). Online sync path only, never from a read API. Best-effort: not a
     * sync invariant, so failures are logged.
     */
    private async reconcileStaleIntents(): Promise<void> {
        if (!this.config.intentRepository) return;
        try {
            await reconcileIntents({
                ...this.config.intentReconciliation,
                intentRepository: this.config.intentRepository,
                indexerProvider: this.config.indexerProvider,
            });
        } catch (e) {
            console.error("ContractManager: intent reconciliation failed", e);
        }
    }

    async reconcilePendingBatchRegistrations(): Promise<void> {
        if (this.disposed) return;
        const reconciliation = this.reconcileStaleIntents();
        this.inFlightEvents.add(reconciliation);
        try {
            await reconciliation;
        } finally {
            this.inFlightEvents.delete(reconciliation);
        }
    }

    /** @see IContractManager.refillLookAhead */
    refillLookAhead(): Promise<void> {
        return this.scheduleLookAheadDrain();
    }

    /** @see IContractManager.getNextSigningDescriptor */
    async getNextSigningDescriptor(): Promise<string | undefined> {
        const descriptor = await this.config.lookAhead?.allocate?.();
        // The watermark already moved: a drain failure must not fail this call, or a retry would
        // burn another index.
        if (descriptor !== undefined) this.requestLookAheadDrain();
        return descriptor;
    }

    /** @see IContractManager.advanceSigningDescriptorWatermark */
    async advanceSigningDescriptorWatermark(index: number): Promise<void> {
        await this.advanceLookAheadWatermark(index);
        this.requestLookAheadDrain();
    }

    /**
     * Serialized drain of the look-ahead band: concurrent callers join the active drain and mark
     * it dirty, so boot / SSE / rotate / reconnect / promotion refills coalesce, not recurse.
     */
    private scheduleLookAheadDrain(): Promise<void> {
        if (!this.config.lookAhead || this.disposed) return Promise.resolve();
        if (this.lookAheadDrain) {
            this.lookAheadDirty = true;
            return this.lookAheadDrain;
        }
        const drain = (async () => {
            do {
                this.lookAheadDirty = false;
                await this.ensureLookAhead();
            } while (this.lookAheadDirty && !this.disposed);
            this.lookAheadRefillOwed = false;
        })().finally(() => {
            this.lookAheadDrain = undefined;
        });
        this.lookAheadDrain = drain;
        return drain;
    }

    /**
     * Request a drain without awaiting it (from inside a sync, or after an allocation). A failure
     * leaves the band behind the watermark and the balance under-reporting, so it records the
     * debt for the next contract event to retry. @see handleContractEvent
     */
    private requestLookAheadDrain(): void {
        if (!this.config.lookAhead || this.disposed) return;
        if (this.lookAheadDrain) {
            this.lookAheadDirty = true;
            return;
        }
        void this.scheduleLookAheadDrain().catch((err) => {
            this.lookAheadRefillOwed = true;
            console.error("ContractManager: look-ahead refill failed", err);
        });
    }

    /**
     * Rebuild the speculative watch band around the allocation watermark.
     *
     * No NArk analogue: NArk is the address issuer and persists a row at derivation time. Here a
     * third party may issue addresses from the shared seed unobserved; the window compensates.
     * Entries are watched but NOT persisted until funded (see {@link promoteLookAheadHits}), and
     * each index contributes every {@link Discoverable.candidatesAt} variant, as restore probes.
     */
    private async ensureLookAhead(): Promise<void> {
        const lookAhead = this.config.lookAhead;
        if (!lookAhead || this.disposed) return;

        const watermark = await lookAhead.currentWatermark();
        if (this.disposed) return;
        // A fresh wallet (watermark -1) yields [0, size - 1].
        const from = Math.max(0, watermark - lookAhead.size);
        const to = watermark + lookAhead.size;

        const deps = lookAhead.candidateDeps();
        const handlers = contractHandlers
            .getRegisteredTypes()
            .map((t) => contractHandlers.get(t))
            .filter(hasCandidates);

        const band = new Map<string, { index: number; params: CreateContractParams }>();
        for (let index = from; index <= to; index++) {
            const descriptor = lookAhead.materialize(index);
            for (const handler of handlers) {
                for (const candidate of handler.candidatesAt(index, descriptor, deps)) {
                    // First-wins on a colliding script, like `upsertContract`.
                    if (band.has(candidate.script)) continue;
                    band.set(candidate.script, {
                        index,
                        params: {
                            ...candidate,
                            ...speculativeReceiveMetadata(descriptor),
                        },
                    });
                }
            }
        }

        // One coalesced subscription update, not N growing POSTs.
        await this.watcher.withCoalescedSubscription(async () => {
            const persisted = await collectContracts(this.config.contractRepository, {
                script: [...band.keys()],
            });
            const persistedScripts = new Set(persisted.map((c) => c.script));

            for (const [script, { index, params }] of band) {
                // Per entry: dispose() may land between two registrations.
                if (this.disposed) return;
                // A persisted row is watched through the repository path, not as speculative.
                if (persistedScripts.has(script)) {
                    this.lookAheadEntries.delete(script);
                    continue;
                }
                if (this.lookAheadEntries.has(script)) continue;
                const contract = toWatchOnlyContract(params);
                this.lookAheadEntries.set(script, {
                    index,
                    params,
                    contract,
                    catchUpPending: true,
                });
                await this.watcher.addContract(contract);
            }

            const stale = [...this.lookAheadEntries.keys()].filter((s) => !band.has(s));
            if (stale.length > 0) {
                // A script that gained a repository row meanwhile must keep its subscription.
                const rows = await collectContracts(this.config.contractRepository, {
                    script: stale,
                });
                const nowPersisted = new Set(rows.map((c) => c.script));
                for (const script of stale) {
                    this.lookAheadEntries.delete(script);
                    if (!nowPersisted.has(script)) await this.watcher.removeContract(script);
                }
            }
        });

        await this.runLookAheadCatchUp();
    }

    /**
     * One-time full-history sync for speculative entries not yet caught up.
     *
     * The delta window and SSE both miss a script first registered after its funding (a band
     * sliding over a funded index). Passed as in-memory contracts because `refreshVtxos` resolves
     * through the repository, where they deliberately don't exist. Windowed: cursor stays put.
     */
    private async runLookAheadCatchUp(): Promise<void> {
        // `syncContracts` writes VTXO rows; after dispose the repositories belong to a successor.
        if (this.disposed) return;
        const pending = [...this.lookAheadEntries.values()].filter((e) => e.catchUpPending);
        if (pending.length === 0) return;
        try {
            await this.syncContracts({
                contracts: pending.map((e) => e.contract),
                window: { after: 0 },
            });
            for (const entry of pending) entry.catchUpPending = false;
        } catch (err) {
            // Retryable: degrade; entries stay pending for the next boot or `connection_reset`.
            if (!isRetryableProviderError(err)) throw err;
            this.markSyncDegraded(err);
        }
    }

    private async advanceLookAheadWatermark(index: number): Promise<void> {
        const lookAhead = this.config.lookAhead;
        if (!lookAhead) return;
        await lookAhead.advanceWatermark?.(index);
    }

    /**
     * Promote every look-ahead entry funded by `vtxos` into a repository row, returning the rows
     * keyed by script.
     *
     * MUST run on each raw indexer fetch before `annotateVtxos`, which throws for a script with
     * no row. Callers swap the returned rows into their local contract maps so
     * `saveVtxosForContract` and `onVtxosPersisted` never see the synthetic watcher object.
     */
    private async promoteLookAheadHits(
        vtxos: { script: string }[],
    ): Promise<Map<string, Contract>> {
        const promoted = new Map<string, Contract>();
        if (this.lookAheadEntries.size === 0) return promoted;

        const hits = new Map<string, LookAheadEntry>();
        for (const vtxo of vtxos) {
            const entry = this.lookAheadEntries.get(vtxo.script);
            if (entry) hits.set(vtxo.script, entry);
        }
        if (hits.size === 0) return promoted;

        for (const [script, entry] of hits) {
            // `upsertContract` declassifies the entry.
            promoted.set(script, await this.persistAndWatchContract(entry.params));
            await this.advanceLookAheadWatermark(entry.index);
        }
        // Slide the band, but not from inside the sync this promotion belongs to.
        this.requestLookAheadDrain();
        return promoted;
    }

    /** Create and register a new contract. */
    async createContract(params: CreateContractParams): Promise<Contract> {
        const { contract, persisted } = await this.upsertContract(params);
        if (persisted) {
            // Best-effort hydration so wallet construction survives an offline operator; the
            // contract is still watched and hydrates on the next reconcile.
            await this.trySync(() => this.fetchContractVxosFromIndexer([contract]));
            await this.syncNewOnchain([contract]);
            await this.watcher.addContract(contract);
        }
        return contract;
    }

    /**
     * `createContract`'s step order, fetch batched: persist all, hydrate once, then watch.
     * Hydrate before watching: the watcher seeds from the repository, so an unhydrated row reads
     * as all-new. A part-way failure still watches what it wrote.
     */
    async createContracts(paramsList: CreateContractParams[]): Promise<Contract[]> {
        if (paramsList.length === 0) return [];
        return this.watcher.withCoalescedSubscription(async () => {
            const upserted = [];
            try {
                for (const params of paramsList) upserted.push(await this.upsertContract(params));
            } catch (err) {
                // not hydrated: that can fail too, and would take the watch with it
                for (const u of upserted) {
                    if (!u.persisted) continue;
                    await this.watcher
                        .addContract(u.contract)
                        .catch((e) =>
                            console.error(`ContractManager: ${u.contract.script} left dark`, e),
                        );
                }
                throw err;
            }

            const fresh = upserted.filter((u) => u.persisted).map((u) => u.contract);
            if (fresh.length > 0) {
                await this.trySync(() => this.fetchContractVxosFromIndexer(fresh));
                await this.syncNewOnchain(fresh);
                for (const contract of fresh) await this.watcher.addContract(contract);
            }
            return upserted.map((u) => u.contract);
        });
    }

    /**
     * {@link createContract} without the per-contract indexer hydration, for batch discovery.
     * The caller hydrates afterwards with one bulk `refreshVtxos(...)`. Errors propagate the same.
     */
    private async persistAndWatchContract(params: CreateContractParams): Promise<Contract> {
        const { contract, persisted } = await this.upsertContract(params);
        if (persisted) {
            await this.watcher.addContract(contract);
        }
        return contract;
    }

    /**
     * Validate + dedupe + persist. `persisted` says whether *this* call wrote the row; only then
     * do callers attach hydration / watcher work.
     */
    private async upsertContract(
        params: CreateContractParams,
    ): Promise<{ contract: Contract; persisted: boolean }> {
        const result = await this.upsertContractRow(params);
        // Declassify but keep the watcher registration: a later refill must not read a stale
        // speculative entry and unsubscribe a real contract.
        this.lookAheadEntries.delete(params.script);
        return result;
    }

    private async upsertContractRow(
        params: CreateContractParams,
    ): Promise<{ contract: Contract; persisted: boolean }> {
        const handler = contractHandlers.get(params.type);
        if (!handler) {
            throw new Error(`No handler registered for contract type '${params.type}'`);
        }

        try {
            const script = handler.createScript(params.params);
            const derivedScript = hex.encode(script.pkScript);

            if (derivedScript !== params.script) {
                throw new Error(
                    `Script mismatch: provided script does not match script derived from params. ` +
                        `Expected ${derivedScript}, got ${params.script}`,
                );
            }
        } catch (error) {
            if (error instanceof Error && error.message.includes("mismatch")) {
                throw error;
            }
            throw new Error(
                `Invalid params for contract type '${params.type}': ${error instanceof Error ? error.message : String(error)}`,
            );
        }

        const [existing] = await this.getContracts({ script: params.script });
        if (existing) {
            if (existing.type === params.type) {
                if (!this.isUnsupported(existing)) return { contract: existing, persisted: false };
                return {
                    contract: await this.replaceUnsupported(existing, params),
                    persisted: true,
                };
            }
            // Equal-delay default/boarding collision: FIRST-WINS on type (NArk's script-keyed
            // dedup), so the watcher's registered type stays authoritative. The one script
            // now holds coins of both layers, so only the scope widens.
            if (areCoalescibleContractTypes(existing.type, params.type)) {
                if (scopeOf(existing) === "both") return { contract: existing, persisted: false };
                const contract: Contract = { ...existing, scope: "both" };
                await this.config.contractRepository.saveContract(contract);
                return { contract, persisted: false };
            }
            throw new Error(
                `Contract with script ${params.script} already exists with type ${existing.type}.`,
            );
        }

        const contract: Contract = {
            ...params,
            createdAt: Date.now(),
            state: params.state || "active",
        };

        await this.config.contractRepository.saveContract(contract);
        if (isOnchainScoped(contract)) {
            // The row is saved: a throwing callback must not skip its hydration and watching.
            try {
                this.config.onOnchainContractCreated?.();
            } catch (e) {
                console.warn("onOnchainContractCreated failed", e);
            }
        }
        return { contract, persisted: true };
    }

    /**
     * Overwrite a row this SDK cannot read with `params`, already verified to lock its script. One
     * write, so the script never goes without a row. The row's history (`createdAt`, `state`,
     * `watch`) survives, as do its `label` and `metadata` unless the caller passes new ones. The
     * first writer's generic-spend gate holds: a closed one stays closed, and an open one stays
     * open unless the caller sets the flag explicitly.
     */
    private async replaceUnsupported(
        existing: Contract,
        params: CreateContractParams,
    ): Promise<Contract> {
        // `register()` passes absent options as explicit `undefined`; they must not erase the row's.
        const label = params.label ?? existing.label;
        const given = params.metadata ?? existing.metadata;
        const wasOpen = existing.metadata?.genericallySpendable === true;
        const metadata =
            wasOpen && given?.genericallySpendable === undefined
                ? { ...given, genericallySpendable: true }
                : given?.genericallySpendable === true && !wasOpen
                  ? { ...given, genericallySpendable: false }
                  : given;
        const { watch: _, label: _label, metadata: _metadata, ...rest } = params;
        const contract: Contract = {
            ...rest,
            ...(label !== undefined && { label }),
            ...(metadata !== undefined && { metadata }),
            ...(existing.watch !== undefined && { watch: existing.watch }),
            createdAt: existing.createdAt,
            state: existing.state,
        };
        await this.config.contractRepository.saveContract(contract);
        this.unsupportedContracts.delete(contract.script);
        return contract;
    }

    /**
     * Gap-limit contract discovery (error contract: {@link IContractManager.scanContracts}).
     * Hits go through {@link persistAndWatchContract}; `Wallet.restore` then hydrates with one
     * bulk `refreshVtxos({ includeInactive: true })`.
     *
     * - A {@link Discoverable.discoverRange} handler answers the whole window in ONE call (keeps
     *   a large restore under the operator's rate limiter); its failures are range-wide and an
     *   incomplete answer counts as a rejection.
     * - Handlers are probed concurrently; hits persist in ascending index, then `discoverables`
     *   order (the first-wins tie-break).
     * - Each window is capped to `gapLimit - unused` indices, the most a serial scan could still
     *   reach, so results equal a serial scan's; a truncated scan may find a superset, never less.
     * - One coalesced subscription scope: N discoveries cost ONE `subscribeForScripts`.
     */
    scanContracts(opts: ScanContractsOptions): Promise<ScanResult> {
        return this.watcher.withCoalescedSubscription(() => this.runScan(opts));
    }

    private async runScan(opts: ScanContractsOptions): Promise<ScanResult> {
        const gapLimit = opts.gapLimit ?? 20;
        if (!Number.isInteger(gapLimit) || gapLimit <= 0) {
            throw new Error(
                `scanContracts: gapLimit must be a positive integer (got ${String(opts.gapLimit)})`,
            );
        }
        const batchSize = opts.batchSize ?? DEFAULT_SCAN_BATCH;
        if (!Number.isInteger(batchSize) || batchSize <= 0) {
            throw new Error(
                `scanContracts: batchSize must be a positive integer (got ${String(opts.batchSize)})`,
            );
        }
        const registered = contractHandlers
            .getRegisteredTypes()
            .map((t) => contractHandlers.get(t))
            .filter(isDiscoverable);

        // LOAD-BEARING order: hits persist in this order and collisions are first-wins. In the
        // equal-delay case one script can hold both a boarding UTXO and a VTXO; a `boarding` row
        // keeps the UTXO visible to type-gated `getBoardingUtxos` (a `default` row would hide it)
        // while `getVtxos` is type-agnostic. A unit test pins it.
        const discoverables = [
            ...registered.filter((h) => h.type === "boarding"),
            ...registered.filter((h) => h.type !== "boarding"),
        ];

        const maxIdx = opts.hd ? SCAN_MAX_INDEX : 0;
        const handlerErrors: HandlerError[] = [];
        let highestConfirmedUsedIndex = -1;
        let truncatedAt: number | undefined;
        let unused = 0;
        let i = 0;

        // A rejection is captured, never propagated, so one failing handler can't abort the others.
        const probeHandler = async (
            h: ContractHandler<unknown> & Discoverable,
            entries: { index: number; descriptor: string }[],
        ): Promise<HandlerWindowProbe> => {
            const probe: HandlerWindowProbe = {
                found: new Map(),
                indeterminate: new Set(),
                // Keyed by anchor index so errors report in ascending order, as per-index does.
                errors: new Map(),
            };

            if (!h.discoverRange) {
                await Promise.all(
                    entries.map(async ({ index, descriptor }) => {
                        try {
                            probe.found.set(
                                index,
                                await h.discoverAt(index, descriptor, opts.deps),
                            );
                        } catch (error) {
                            probe.indeterminate.add(index);
                            probe.errors.set(index, { handler: h.type, fromIndex: index, error });
                        }
                    }),
                );
                return probe;
            }

            const from = entries[0].index;
            const to = entries[entries.length - 1].index;
            const failRange = (error: unknown) => {
                for (const e of entries) probe.indeterminate.add(e.index);
                probe.errors.set(from, {
                    handler: h.type,
                    fromIndex: from,
                    ...(to > from && { toIndex: to }),
                    error,
                });
            };

            let ranged: Map<number, DiscoveredContract[]>;
            try {
                ranged = await h.discoverRange(entries, opts.deps);
            } catch (error) {
                failRange(error);
                return probe;
            }

            for (const e of entries) {
                const found = ranged.get(e.index);
                if (found) probe.found.set(e.index, found);
            }
            // Enforce coverage: an absent index read as "empty" would silently under-report a
            // restore. Returned hits are affirmative and kept.
            const missing = entries.find((e) => !ranged.has(e.index));
            if (missing) {
                failRange(
                    new Error(
                        `${h.type}.discoverRange resolved without index ${missing.index} of the requested range [${from}..${to}]`,
                    ),
                );
            }
            return probe;
        };

        while (i <= maxIdx && unused < gapLimit) {
            const windowEnd = Math.min(maxIdx, i + Math.min(batchSize, gapLimit - unused) - 1);
            const entries: { index: number; descriptor: string }[] = [];
            // Up front: a materialize throw is fatal and must propagate before any probe is issued.
            for (let idx = i; idx <= windowEnd; idx++) {
                entries.push({ index: idx, descriptor: opts.materialize(idx) });
            }
            const windowProbes = await Promise.all(
                discoverables.map((h) => probeHandler(h, entries)),
            );

            for (const { index } of entries) {
                let hitAtThisIndex = false;
                let indeterminate = false;
                for (const probe of windowProbes) {
                    const error = probe.errors.get(index);
                    if (error) handlerErrors.push(error);
                    if (probe.indeterminate.has(index)) indeterminate = true;
                    for (const c of probe.found.get(index) ?? []) {
                        await this.persistAndWatchContract(c); // idempotent (script-keyed)
                        hitAtThisIndex = true;
                    }
                }

                // Three outcomes: hit, confirmed miss, indeterminate. Counting indeterminate as a
                // miss lets a rate-limited scan close its gap on failed requests and lose funds.
                if (indeterminate && truncatedAt === undefined) truncatedAt = index;
                if (hitAtThisIndex) highestConfirmedUsedIndex = index;

                // Past truncation only hits count; the gap window cannot close across it.
                if (truncatedAt !== undefined) continue;
                if (hitAtThisIndex) unused = 0;
                else unused += 1;
            }

            if (truncatedAt !== undefined) break;
            i = windowEnd + 1;
        }

        // Ceiling hit without the gap closing: throw, since a partial result is indistinguishable
        // from "no more funds". A `truncatedAt` scan exits early by design and is excluded.
        if (opts.hd && truncatedAt === undefined && i > maxIdx && unused < gapLimit) {
            throw new Error(
                `scanContracts: reached SCAN_MAX_INDEX (${SCAN_MAX_INDEX}) without closing the ` +
                    `${gapLimit}-index gap window; a Discoverable handler may be returning ` +
                    `unconditional hits`,
            );
        }

        return {
            highestConfirmedUsedIndex,
            ...(truncatedAt !== undefined && { truncatedAt }),
            handlerErrors,
        };
    }

    /**
     * Get contracts with optional filters.
     *
     * @returns Filtered contracts TODO: filter spent/unspent
     *
     * @example
     * ```typescript
     * // Get all active contracts
     * const active = await manager.getContracts({ state: 'active' });
     * ```
     */
    async getContracts(filter?: GetContractsFilter): Promise<Contract[]> {
        const dbFilter = this.buildContractsDbFilter(filter ?? {});
        return await collectContracts(this.config.contractRepository, dbFilter);
    }

    /** @inheritdoc */
    async getUnsupportedContracts(): Promise<Contract[]> {
        const contracts = await this.getContracts();
        return contracts.filter((contract) => this.isUnsupported(contract));
    }

    async getContractsWithVtxos(
        filter?: GetContractsFilter,
        pageSize?: number,
        options?: { maxSyncAgeMs?: number; unspentOnly?: boolean; requireSynced?: boolean },
    ): Promise<ContractWithVtxos[]> {
        assertNonNegativeMs("maxSyncAgeMs", options?.maxSyncAgeMs);
        const contracts = await this.getContracts(filter);
        // The read returns every resolved row; only the indexer fetch narrows.
        const syncSet = syncScope(filter, contracts);
        // Best-effort: a retryable failure serves repository state (no partial write or cursor move).
        if (
            this.syncedWithin(
                syncSet,
                options?.maxSyncAgeMs ??
                    (options?.requireSynced ? 0 : (this.config.vtxoSyncMaxAgeMs ?? 0)),
            )
        ) {
            // Skipping the fetch must not skip the repository-only demotion it carries.
            await this.demoteFundedAwaitingContracts(syncSet);
        } else {
            const failure = await this.trySync(() =>
                this.syncContracts({ contracts: syncSet, pageSize }),
            );
            if (failure && options?.requireSynced) {
                throw new Error("Spendable VTXO read requires an online contract sync", {
                    cause: failure,
                });
            }
        }
        const vtxos = await this.getVtxosForContracts(contracts, options);
        const vtxosByScript = new Map<string, ExtendedContractVtxo[]>();
        for (const vtxo of vtxos) {
            const group = vtxosByScript.get(vtxo.contractScript) ?? [];
            group.push(vtxo);
            vtxosByScript.set(vtxo.contractScript, group);
        }
        return contracts.map((contract) => ({
            contract,
            vtxos: vtxosByScript.get(contract.script)?.slice() ?? [],
        }));
    }

    async getStoredContractsWithVtxos(filter?: GetContractsFilter): Promise<ContractWithVtxos[]> {
        const contracts = await this.getContracts(filter);
        const syncSet = syncScope(filter, contracts);
        if (!this.syncedWithin(syncSet, this.config.vtxoSyncMaxAgeMs ?? 0)) {
            this.requestCatchUpSync(syncSet);
        }
        const vtxos = await this.getVtxosForContracts(contracts);
        return contracts.map((contract) => ({
            contract,
            vtxos: vtxos.filter((vtxo) => vtxo.contractScript === contract.script),
        }));
    }

    private requestCatchUpSync(contracts: Contract[]): void {
        // The boot reconcile is already fetching the same cursor window; a parallel catch-up
        // would repeat it (the full history, on a fresh restore) and could mark the state
        // online before the look-ahead band is drained. The next read after boot catches up.
        if (this.disposed || this.bootTask || this.catchUpSync || contracts.length === 0) return;
        const run: Promise<void> = (async () => {
            try {
                await this.syncContracts({ contracts });
                this.markSyncOnline();
            } catch (err) {
                this.reportBackgroundFailure("catch-up sync", err);
            }
        })();
        this.catchUpSync = run;
        void run.finally(() => {
            if (this.catchUpSync === run) this.catchUpSync = undefined;
        });
    }

    async annotateVtxos(
        vtxos: VirtualCoin[],
        tapscripts?: ContractTapscriptCache,
    ): Promise<NormalizedExtendedVirtualCoin[]> {
        if (vtxos.length === 0) return [];

        const scripts = Array.from(new Set(vtxos.map((v) => v.script)));

        const byScript = new Map<string, Contract>();
        const contracts = await collectContracts(this.config.contractRepository, {
            script: scripts,
        });
        for (const contract of contracts) {
            byScript.set(contract.script, contract);
        }

        return annotateAgainst(vtxos, byScript, tapscripts);
    }

    /** @inheritdoc */
    async assertAnnotatable(
        vtxos: readonly { txid: string; vout: number; script: string }[],
    ): Promise<void> {
        if (vtxos.length === 0) return;
        const contracts = await collectContracts(this.config.contractRepository, {
            script: Array.from(new Set(vtxos.map((vtxo) => vtxo.script))),
        });
        const { scripts, failures, unsupported } = annotatableIn(
            new Map(contracts.map((contract) => [contract.script, contract])),
            vtxos,
            this.tapscriptMemo,
        );
        for (const [script, { reason }] of unsupported) failures.set(script, reason);
        const orphans = vtxos.filter(
            (vtxo) => !scripts.has(vtxo.script) && !failures.has(vtxo.script),
        );
        for (const vtxo of orphans) {
            failures.set(vtxo.script, `no contract registered for ${vtxo.script}`);
        }
        if (failures.size === 0) return;
        const outpoints = vtxos
            .filter((vtxo) => failures.has(vtxo.script))
            .map((vtxo) => `${vtxo.txid}:${vtxo.vout}`);
        throw new UnannotatableInputError(
            `refusing to spend ${outpoints.length} vtxo(s) whose contract cannot be annotated ` +
                `(${outpoints.join(", ")}): ${[...failures.values()].join("; ")}`,
        );
    }

    /** @inheritdoc */
    async withOperatorKeyTweaks<T extends ExtendedVirtualCoin>(vtxos: readonly T[]): Promise<T[]> {
        const bare = vtxos.filter((vtxo) => !vtxo.operatorKeyTweaks);
        if (bare.length === 0) return [...vtxos];
        const contracts = await collectContracts(this.config.contractRepository, {
            script: Array.from(new Set(bare.map((vtxo) => vtxo.script))),
        });
        const { cache } = annotatableIn(
            new Map(
                contracts
                    .filter(carriesOperatorKeyTweaks)
                    .map((contract) => [contract.script, contract]),
            ),
            bare,
            this.tapscriptMemo,
        );
        return vtxos.map((vtxo) => {
            const derived = cache.get(vtxo.script);
            if (vtxo.operatorKeyTweaks || !derived) return vtxo;
            const tweaks = operatorKeyTweaksFor(vtxo, derived);
            return tweaks ? { ...vtxo, operatorKeyTweaks: tweaks.map((h) => h.slice()) } : vtxo;
        });
    }

    /** @inheritdoc */
    async assertSpendableNow(
        vtxos: readonly AssertSpendableInput[],
        walletDescriptor?: () => Promise<string | undefined>,
    ): Promise<void> {
        const refused = await this.unspendableNowReasons(vtxos, walletDescriptor);
        if (refused.size === 0) return;
        // Verbatim: the handler's message names the maturity to wait for.
        if (refused.size === 1) throw new Error([...refused.values()][0]);
        throw new Error(
            `refusing to spend ${refused.size} vtxo(s) that cannot be spent yet: ` +
                [...refused].map(([outpoint, why]) => `${outpoint}: ${why}`).join("; "),
        );
    }

    /** @inheritdoc */
    async unspendableNowReasons(
        vtxos: readonly AssertSpendableInput[],
        walletDescriptor?: () => Promise<string | undefined>,
    ): Promise<Map<string, string>> {
        const refused = new Map<string, string>();
        if (vtxos.length === 0) return refused;
        const contracts = await collectContracts(this.config.contractRepository, {
            script: Array.from(new Set(vtxos.map((vtxo) => vtxo.script))),
        });
        const byScript = new Map(contracts.map((contract) => [contract.script, contract]));
        // Nothing can sign these, so a batch that took one would fail as a whole.
        for (const vtxo of vtxos) {
            const type = byScript.get(vtxo.script)?.type;
            if (type !== undefined && !contractHandlers.has(type)) {
                refused.set(
                    `${vtxo.txid}:${vtxo.vout}`,
                    `no contract handler registered for type '${type}'`,
                );
            }
        }

        // Contracts with no opinion must cost nothing: no chain-tip read and no identity access,
        // which is why `walletDescriptor` is a thunk.
        const asking = vtxos.filter((vtxo) => {
            const contract = byScript.get(vtxo.script);
            return (
                contract !== undefined &&
                contractHandlers.get(contract.type)?.assertSpendableNow !== undefined
            );
        });
        if (asking.length === 0) return refused;

        // Chain tip and the wallet descriptor are independent reads. Every spend and settle
        // waits on this, so they share one round trip instead of two.
        const [tip, walletDescriptorValue] = await Promise.all([
            this.currentChainTip(),
            walletDescriptor?.(),
        ]);
        // Per INPUT: a CSV timelock runs from THIS coin's confirmation, so two vtxos on one
        // contract can disagree about the same leaf.
        for (const vtxo of asking) {
            const contract = byScript.get(vtxo.script)!;
            const handler = contractHandlers.get(contract.type);
            if (!handler?.assertSpendableNow) continue;
            const context: PathContext = {
                collaborative: true,
                currentTime: Date.now(),
                blockHeight: tip?.height,
                chainTime: tip?.time,
                walletDescriptor: walletDescriptorValue,
                // `isVirtualCoin` only checks `script`, which every input has; `isCsvSpendable`
                // reads `vtxo.status.block_time` unguarded, so require `status` too.
                vtxo: isVirtualCoin(vtxo) && "status" in vtxo ? vtxo : undefined,
            };
            try {
                // Awaited: an un-awaited rejection would escape this catch and read as approval.
                await handler.assertSpendableNow(
                    handler.createScript(contract.params),
                    contract,
                    context,
                );
            } catch (err) {
                refused.set(
                    `${vtxo.txid}:${vtxo.vout}`,
                    err instanceof Error ? err.message : String(err),
                );
            }
        }
        return refused;
    }

    // A field missing here is not a narrower query, it is an unfiltered one.
    private buildContractsDbFilter(filter: GetContractsFilter): ContractFilter {
        return {
            script: filter.script,
            state: filter.state,
            type: filter.type,
            watch: filter.watch,
            scope: filter.scope,
        };
    }

    /** Update a contract. Nested fields like `params` and `metadata` are replaced, not merged. */
    async updateContract(
        script: string,
        updates: Partial<Omit<Contract, "script" | "createdAt">>,
    ): Promise<Contract> {
        return this.updateExistingContract(script, (existing) => ({ ...existing, ...updates }));
    }

    /** Update a contract's params, merging `updates` into the existing ones. */
    async updateContractParams(script: string, updates: Contract["params"]): Promise<Contract> {
        return this.updateExistingContract(script, (existing) => ({
            ...existing,
            params: { ...existing.params, ...updates },
        }));
    }

    private async updateExistingContract(
        script: string,
        /** `undefined` means unchanged: no write, no resubscribe. */
        update: (existing: Contract) => Contract | undefined,
    ): Promise<Contract> {
        const [existing] = await collectContracts(this.config.contractRepository, { script });
        if (!existing) {
            throw new Error(`Contract ${script} not found`);
        }

        const updated = update(existing);
        if (!updated) return existing;

        await this.config.contractRepository.saveContract(updated);
        await this.watcher.updateContract(updated);

        return updated;
    }

    /**
     * Set a contract's state. Retiring (`inactive`) keeps it watched; to stop watching while
     * keeping the row, use {@link setContractWatchState}.
     */
    async setContractState(script: string, state: ContractState): Promise<void> {
        await this.updateContract(script, { state });
    }

    /** @see IContractManager.setContractWatchState */
    async setContractWatchState(script: string, watch: ContractWatchState): Promise<void> {
        if (watch === "retained") {
            const [existing] = await collectContracts(this.config.contractRepository, { script });
            // Last look, while still watched: no unfiltered read refreshes a retained row, so a
            // spend nobody recorded yet would stay unspent in the repository for good.
            if (existing && watchStateOf(existing) !== "retained") {
                // A row this build cannot annotate drops its VTXOs without failing the fetch.
                try {
                    deriveContractTapscripts(existing);
                } catch (err) {
                    throw new Error(`Cannot retire ${script}: its VTXOs cannot be read`, {
                        cause: err,
                    });
                }
                const failure = await this.trySync(() =>
                    this.fetchContractVxosFromIndexer([existing]),
                );
                // Stay watched: polling longer costs requests, retiring over a gap costs correctness.
                if (failure) {
                    throw new Error(`Cannot retire ${script}: its last sync failed`, {
                        cause: failure,
                    });
                }
            }
        }
        await this.writeWatchState(script, watch);
    }

    private async writeWatchState(script: string, watch: ContractWatchState): Promise<void> {
        await this.updateExistingContract(script, (existing) =>
            watchStateOf(existing) === watch ? undefined : { ...existing, watch },
        );
    }

    /**
     * Delete a contract, dropping the row along with the watch. To stop watching a finished
     * contract without losing its history, use {@link setContractWatchState}(`"retained"`).
     */
    async deleteContract(script: string): Promise<void> {
        await this.config.contractRepository.deleteContract(script);
        this.tapscriptMemo.delete(script);
        await this.watcher.removeContract(script);
    }

    /**
     * Chain tip for a {@link PathContext}, or `undefined` when no source is configured or it
     * can't be read. Cached for {@link CHAIN_TIP_TTL_MS}.
     */
    private async currentChainTip(): Promise<{ height: number; time: number } | undefined> {
        const source = this.config.chainTip;
        if (!source) return undefined;
        if (this.chainTipCache && Date.now() - this.chainTipCache.at < CHAIN_TIP_TTL_MS) {
            return { height: this.chainTipCache.height, time: this.chainTipCache.time };
        }
        if (!this.chainTipInflight) {
            // Cleared out here, not in an inner `finally`: a source that throws synchronously
            // would clear the field before this assignment, pinning it for good.
            this.chainTipInflight = this.readChainTip(source).finally(() => {
                this.chainTipInflight = undefined;
            });
        }
        return this.chainTipInflight;
    }

    /** One chain tip read, bounded by {@link CHAIN_TIP_TIMEOUT_MS}. Never rejects. */
    private async readChainTip(
        source: () => Promise<{ height: number; time: number } | undefined>,
    ): Promise<{ height: number; time: number } | undefined> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const tip = await Promise.race([
                source(),
                new Promise<undefined>((resolve) => {
                    timer = setTimeout(() => resolve(undefined), CHAIN_TIP_TIMEOUT_MS);
                }),
            ]);
            // Stamped after the await so the TTL runs from when the tip was true. An absent tip
            // is not cached, so the next call asks again.
            if (tip !== undefined) {
                this.chainTipCache = { ...tip, at: Date.now() };
            }
            return tip;
        } catch {
            return undefined;
        } finally {
            clearTimeout(timer);
        }
    }

    /** Get currently spendable paths for a contract. */
    async getSpendablePaths(options: GetSpendablePathsOptions): Promise<PathSelection[]> {
        const { contractScript, collaborative = true, walletDescriptor, vtxo } = options;

        const [contract] = await this.getContracts({ script: contractScript });
        if (!contract) return [];

        const handler = contractHandlers.get(contract.type);
        if (!handler) return [];

        const script = handler.createScript(contract.params);
        const tip = await this.currentChainTip();
        const context: PathContext = {
            collaborative,
            currentTime: Date.now(),
            blockHeight: tip?.height,
            chainTime: tip?.time,
            walletDescriptor,
            vtxo,
        };

        return handler.getSpendablePaths(script, contract, context);
    }

    /**
     * Get every currently valid spending path for a contract. No `blockHeight`: no handler
     * evaluates a timelock here, so fetching the tip would only add network latency.
     */
    async getAllSpendingPaths(options: GetAllSpendingPathsOptions): Promise<PathSelection[]> {
        const { contractScript, collaborative = true, walletDescriptor } = options;

        const [contract] = await this.getContracts({ script: contractScript });
        if (!contract) return [];

        const handler = contractHandlers.get(contract.type);
        if (!handler) return [];

        const script = handler.createScript(contract.params);
        const context: PathContext = {
            collaborative,
            currentTime: Date.now(),
            walletDescriptor,
        };

        return handler.getAllSpendingPaths(script, contract, context);
    }

    /**
     * Register a callback for contract events (watching already started in `initialize()`).
     *
     * @returns Unsubscribe function to remove this callback
     *
     * @example
     * ```typescript
     * const unsubscribe = manager.onContractEvent((event) => {
     *   console.log(`${event.type} on ${event.contractScript}`);
     * });
     *
     * // Later: stop receiving events
     * unsubscribe();
     * ```
     */
    onContractEvent(callback: ContractEventCallback): () => void {
        this.eventCallbacks.add(callback);
        return () => {
            this.eventCallbacks.delete(callback);
        };
    }

    /**
     * Force refresh virtual outputs from the indexer. Without options, re-fetches the watched set
     * and advances the global cursor; see {@link RefreshVtxosOptions} for how each option scopes.
     */
    async refreshVtxos(opts?: RefreshVtxosOptions): Promise<void> {
        const contracts = opts?.scripts
            ? await this.getContracts({ script: opts.scripts })
            : undefined;
        // An empty `{ after: undefined, before: undefined }` would defeat both `??` in
        // `syncContracts` and the cursor-advance gate: a full re-scan whose cursor never moves.
        const hasExplicitWindow = opts?.after !== undefined || opts?.before !== undefined;
        await this.syncContracts({
            contracts,
            includeInactive: contracts ? false : opts?.includeInactive,
            window: hasExplicitWindow ? { after: opts?.after, before: opts?.before } : undefined,
        });
    }

    async refreshOutpoints(outpoints: Outpoint[]): Promise<void> {
        if (outpoints.length === 0) return;

        const { vtxos } = await getNormalizedVtxos(this.config.indexerProvider, {
            outpoints,
        });
        if (vtxos.length === 0) return;

        const scripts = Array.from(new Set(vtxos.map((v) => v.script)));
        const contracts = await collectContracts(this.config.contractRepository, {
            script: scripts,
        });
        const scriptToContract = new Map(contracts.map((c) => [c.script, c]));
        const {
            scripts: annotatable,
            cache,
            failures,
            unsupported,
        } = annotatableIn(scriptToContract, vtxos, this.tapscriptMemo);
        this.recordAnnotationFailures(annotatable, failures, unsupported);
        const owned = vtxos.filter((v) => annotatable.has(v.script));
        if (owned.length === 0) return;

        const annotated = annotateAgainst(owned, scriptToContract, cache);
        const byAddress = new Map<string, ExtendedVirtualCoin[]>();
        for (const vtxo of annotated) {
            const contract = scriptToContract.get(vtxo.script);
            if (!contract) continue;
            const address = contract.address;
            const arr = byAddress.get(address) ?? [];
            arr.push(vtxo);
            byAddress.set(address, arr);
        }
        for (const [address, addressVtxos] of byAddress) {
            const contract = contracts.find((c) => c.address === address);
            if (contract) {
                await saveVtxosForContract(this.config.walletRepository, contract, addressVtxos);
            } else {
                // Unreachable today: every `address` came from `contracts`. Guarded
                // so it cannot become a silent bypass if that mapping is loosened.
                await inVtxoWriteOrder(this.config.walletRepository, async () =>
                    this.config.walletRepository.saveVtxos(
                        address,
                        applyRecordedSpends(this.config.walletRepository, addressVtxos),
                    ),
                );
            }
        }
    }

    async isWatching(): Promise<boolean> {
        return this.watcher.isCurrentlyWatching();
    }

    /** @see IContractManager.watchScript */
    async watchScript(script: string | string[], options?: { label?: string }): Promise<void> {
        await this.watcher.addWatchedScript(script, options);
    }

    /** @see IContractManager.unwatchScript */
    async unwatchScript(script: string | string[]): Promise<void> {
        await this.watcher.removeWatchedScript(script);
    }

    /** @see IContractManager.getWatchedScripts */
    async getWatchedScripts(): Promise<WatchedScript[]> {
        return this.watcher.getWatchedScripts();
    }

    /**
     * The onchain side of hydrating new executor contracts: stores their coins, and the sync's
     * retarget adds their addresses to the onchain watch. Best-effort: the next sync retries.
     */
    private async syncNewOnchain(contracts: Contract[]): Promise<void> {
        // Executor only: a plain boarding row is created inside the settle lock.
        const scripts = contracts
            .filter((c) => c.type === ExecutorContractHandler.type && isOnchainScoped(c))
            .map((c) => c.script);
        if (scripts.length === 0) return;
        await this.syncOnchain(scripts).catch((e) =>
            console.warn("[contracts] onchain sync of new contracts failed", e),
        );
    }

    /** @see IContractManager.syncOnchain */
    syncOnchain(scripts?: string[], fetched?: ReadonlyMap<string, Coin[]>): Promise<void> {
        return this.inOnchainOrder(() => this.runOnchainSync(scripts, fetched));
    }

    /**
     * @see IContractManager.markOnchainSpendPending
     * @throws naming every outpoint that is not a stored, unconfirmed onchain coin; nothing is written then.
     */
    markOnchainSpendPending(
        outpoints: Outpoint[],
        txid: string,
        options?: { skipUnknown?: boolean; height?: number },
    ): Promise<void> {
        return this.inOnchainOrder(async () => {
            const { onchainProvider } = this.config;
            if (!onchainProvider)
                throw new Error("markOnchainSpendPending needs an onchainProvider");
            const keys = new Set(outpoints.map(vtxoOutpoint));
            const contracts = await collectContracts(this.config.contractRepository);
            const rows = (await this.getVtxosForContracts(contracts)).filter(
                (v) => v.isUnrolled && !v.isSpent && keys.has(vtxoOutpoint(v)),
            );
            const unknown = [...keys].filter((k) => !rows.some((v) => vtxoOutpoint(v) === k));
            if (unknown.length > 0) {
                const message = `Unknown onchain coins: ${unknown.join(", ")}`;
                if (!options?.skipUnknown) throw new Error(message);
                console.warn(`[contracts] ${message}; marking the rest pending`);
            }

            const height = options?.height ?? (await onchainProvider.getChainTip()).height;
            // State first: an entry without a marked row releases harmlessly.
            await this.updatePendingSpends((pending) => {
                for (const v of rows) {
                    pending[vtxoOutpoint(v)] = { spender: txid, height, script: v.contractScript };
                }
            });
            for (const contract of contracts) {
                const marked = rows
                    .filter((v) => v.contractScript === contract.script)
                    .map(({ contractScript: _, ...v }) => ({ ...v, spentBy: txid }));
                if (marked.length === 0) continue;
                await saveVtxosForContract(this.config.walletRepository, contract, marked);
            }
        });
    }

    private async readPendingSpends(): Promise<Record<string, OnchainPendingSpend>> {
        const state = await this.config.walletRepository.getWalletState();
        return { ...state?.settings?.[ONCHAIN_PENDING_SPENDS_KEY] };
    }

    private updatePendingSpends(
        mutate: (pending: Record<string, OnchainPendingSpend>) => void,
    ): Promise<void> {
        return updateWalletState(this.config.walletRepository, (state) => {
            const pending = { ...state.settings?.[ONCHAIN_PENDING_SPENDS_KEY] };
            mutate(pending);
            return {
                ...state,
                settings: { ...state.settings, [ONCHAIN_PENDING_SPENDS_KEY]: pending },
            };
        });
    }

    private inOnchainOrder(fn: () => Promise<void>): Promise<void> {
        const run = this.onchainChain.then(fn, fn);
        this.onchainChain = run.catch(() => {});
        return run;
    }

    private async runOnchainSync(
        scripts?: string[],
        fetched?: ReadonlyMap<string, Coin[]>,
    ): Promise<void> {
        const { onchainProvider, network } = this.config;
        if (!onchainProvider || !network || this.disposed) return;
        const contracts = await collectContracts(this.config.contractRepository);
        const pending = await this.readPendingSpends();
        const owners = new Set([
            ...(await this.getVtxosForContracts(contracts, { unspentOnly: true }))
                .filter((v) => v.isUnrolled)
                .map((v) => v.contractScript),
            ...Object.values(pending).map((p) => p.script),
        ]);
        const targets = contracts.filter(
            (c) =>
                contractHandlers.has(c.type) &&
                ((c.state === "active" && isOnchainScoped(c)) || owners.has(c.script)),
        );
        const wanted = scripts && new Set(scripts);
        const settled: string[] = [];
        let tip: Promise<{ height: number }> | undefined;
        const tipHeight = async () => (await (tip ??= onchainProvider.getChainTip())).height;
        for (const contract of targets) {
            if (this.disposed) return;
            if (wanted && !wanted.has(contract.script)) continue;
            try {
                settled.push(
                    ...(await this.syncOnchainContract(
                        contract,
                        onchainProvider,
                        network,
                        pending,
                        tipHeight,
                        fetched?.get(contract.script),
                    )),
                );
            } catch (e) {
                console.warn(`[contracts] onchain sync failed for ${contract.script}`, e);
            }
        }
        // After dispose the repositories may belong to a successor.
        if (this.disposed) return;
        if (settled.length > 0) {
            await this.updatePendingSpends((latest) => {
                for (const key of settled) delete latest[key];
            });
        }
        // The coins are stored; a failed subscribe is retried by the next sync.
        await this.onchainWatcher
            ?.setTargets(
                targets.map((c) => ({ script: c.script, address: onchainAddressOf(c, network) })),
            )
            .catch((e) => console.warn("[contracts] onchain watch failed", e));
    }

    private async syncOnchainContract(
        contract: Contract,
        onchainProvider: OnchainProvider,
        network: Network,
        pending: Readonly<Record<string, OnchainPendingSpend>>,
        tipHeight: () => Promise<number>,
        prefetched?: Coin[],
    ): Promise<string[]> {
        const tapscript = contractHandlers.get(contract.type)!.createScript(contract.params);
        const coins =
            prefetched ?? (await onchainProvider.getCoins(onchainAddressOf(contract, network)));
        const stored = new Map(
            (await getVtxosForContract(this.config.walletRepository, contract)).map((v) => [
                vtxoOutpoint(v),
                v,
            ]),
        );
        const live = new Set(coins.map(vtxoOutpoint));
        // Only what can change: arkd can hold a listed coin only while it is pending, and name or
        // mark a vanished one.
        const recorded = await this.serverSpends(
            [...stored.values()].filter((v) => {
                const key = vtxoOutpoint(v);
                if (!v.isUnrolled) return false;
                return live.has(key) ? key in pending : !v.isSpent || !v.spentBy;
            }),
        );
        const rows: ExtendedVirtualCoin[] = [];
        // Pending keys this sync resolves, reported only once their rows are saved: dropping an
        // entry whose release never reached the row would leave the coin marked spent.
        const settled: string[] = [];
        const spent: ExtendedVirtualCoin[] = [];
        const named: ExtendedVirtualCoin[] = [];
        for (const coin of coins) {
            const key = vtxoOutpoint(coin);
            const prior = stored.get(key);
            // An unrolled VTXO keeps the indexer's facts; the explorer only adds its confirmation.
            const row: ExtendedVirtualCoin =
                prior?.isUnrolled && !isExplorerCoin(prior)
                    ? { ...prior, status: { ...prior.status, ...coin.status } }
                    : toOnchainCoinRow(coin, contract, tapscript);
            const record = recorded?.get(key);
            const entry = pending[key];
            // arkd's word holds a coin the explorer lists no longer than the pending rule would,
            // or a confirmation it invents could hide the coin from its CSV exit for good.
            const holding =
                entry !== undefined &&
                (await tipHeight()) < entry.height + ONCHAIN_PENDING_RELEASE_BLOCKS;
            if (holding && record?.spendConfirmation && record.spentBy === entry.spender) {
                // arkd saw our spend confirm before the explorer did. The entry stays: it bounds
                // the hold, and the release below undoes it if the explorer never agrees.
                if (!prior?.isSpent) spent.push({ ...row, isSpent: true, spentBy: record.spentBy });
                else if (!prior.spentBy) named.push({ ...prior, spentBy: record.spentBy });
                continue;
            }
            // A failed lookup cannot tell a lagging explorer from a reorg: keep the stored spend
            // while the entry holds it, so it does not flap.
            if (prior?.isSpent && recorded === undefined && holding) continue;
            if (holding) {
                rows.push({ ...row, spentBy: entry.spender });
                continue;
            }
            if (entry) settled.push(key);
            // An unrolled VTXO's row carries a spend the hold above may have set.
            rows.push(
                entry && row.spentBy === entry.spender
                    ? { ...row, isSpent: false, spentBy: "" }
                    : row,
            );
        }

        for (const row of stored.values()) {
            const key = vtxoOutpoint(row);
            if (!row.isUnrolled || live.has(key)) continue;
            const record = recorded?.get(key);
            if (row.isSpent) {
                // Already spent and announced: this only names the spender.
                if (!row.spentBy && record) named.push({ ...row, spentBy: record.spentBy });
                // An entry left by a hold settles here.
                if (pending[key]) settled.push(key);
                continue;
            }
            if (record) {
                spent.push({ ...row, isSpent: true, spentBy: record.spentBy });
                if (pending[key]) settled.push(key);
                continue;
            }
            let outspend: { spent: boolean; txid?: string } | undefined;
            try {
                outspend = (await onchainProvider.getTxOutspends(row.txid))[row.vout];
            } catch (e) {
                // e.g. an evicted or reorged funding tx; must not block saving new coins.
                console.warn(`[contracts] outspends lookup failed for ${key}`, e);
            }
            // A coin the explorer listed before and no longer does is gone, spent or evicted, even
            // when outspends lags it (Electrum answers unspent if it finds no spender). An
            // indexer-written unrolled VTXO may not be indexed yet, so it needs a seen spend.
            if (!isExplorerCoin(row) && !outspend?.spent) continue;
            const seenSpender = outspend?.spent ? outspend.txid : undefined;
            const spentBy = seenSpender || pending[key]?.spender || row.spentBy || "";
            spent.push({ ...row, isSpent: true, spentBy });
            if (pending[key]) settled.push(key);
        }

        const writes = [...rows, ...spent, ...named];
        // After dispose the repositories may belong to a successor.
        if (this.disposed) return [];
        // Nothing to save: an entry settled without a write has no row to wait for.
        if (writes.length === 0) return settled;
        await saveVtxosForContract(this.config.walletRepository, contract, writes);
        const emit = (type: "vtxo_received" | "vtxo_spent", vtxos: ExtendedVirtualCoin[]) => {
            if (vtxos.length === 0) return;
            this.emitEvent({
                type,
                contractScript: contract.script,
                vtxos: vtxos.map((v) => ({ ...v, contractScript: contract.script })),
                contract,
                timestamp: Date.now(),
            });
        };
        emit(
            "vtxo_received",
            rows.filter((r) => !stored.has(vtxoOutpoint(r))),
        );
        emit("vtxo_spent", spent);
        return settled;
    }

    /**
     * arkd's record of how these onchain coins were spent, by outpoint: empty if it keeps none,
     * undefined if the lookup failed.
     */
    private async serverSpends(rows: Outpoint[]): Promise<Map<string, IndexerUtxo> | undefined> {
        const { indexerProvider } = this.config;
        const found = new Map<string, IndexerUtxo>();
        if (!indexerProvider.getUtxos || rows.length === 0) return found;
        try {
            for (let i = 0; i < rows.length; i += OUTPOINT_QUERY_CHUNK_SIZE) {
                const outpoints = rows
                    .slice(i, i + OUTPOINT_QUERY_CHUNK_SIZE)
                    .map(({ txid, vout }) => ({ txid, vout }));
                let pageIndex: number | undefined;
                let pages = 0;
                do {
                    // A record per outpoint at most, so more pages means a cursor that never ends.
                    if (++pages > outpoints.length + 1) {
                        throw new Error("GetUtxos paging does not end");
                    }
                    // arkd refuses a page index without a size.
                    const { utxos, page } = await indexerProvider.getUtxos({
                        outpoints,
                        pageIndex,
                        pageSize: OUTPOINT_QUERY_CHUNK_SIZE,
                    });
                    for (const utxo of utxos) found.set(vtxoOutpoint(utxo), utxo);
                    const more = page && page.current < page.total && page.next > page.current;
                    pageIndex = more ? page.next : undefined;
                } while (pageIndex !== undefined);
            }
        } catch (e) {
            console.warn("[contracts] arkd spend lookup failed; using the explorer", e);
            return undefined;
        }
        return found;
    }

    /**
     * Emit an event to all registered callbacks.
     */
    private emitEvent(event: ContractEvent): void {
        for (const callback of this.eventCallbacks) {
            try {
                callback(event);
            } catch (error) {
                console.error("Error in contract event callback:", error);
            }
        }
    }

    /** Resolves `false` when the event's sync failed, so the watcher keeps its poll off. */
    private async handleContractEvent(event: ContractEvent): Promise<boolean> {
        // Delivered before dispose but run after it: the repositories may already be closed.
        if (this.disposed) return true;
        // Any event proves the transport is back, so pay an owed band refill now.
        if (this.lookAheadRefillOwed) this.requestLookAheadDrain();
        // A retryable failure must degrade sync state here, not be swallowed by startWatching's
        // `.catch`, or diagnostics keep reporting online. The event is forwarded either way.
        let synced = true;
        try {
            switch (event.type) {
                // `isContractVtxoEvent` is the ownership boundary: watch-only scripts report these
                // same types and must never reach `syncContracts`.
                case "vtxo_received":
                    if (!isContractVtxoEvent(event)) break;
                    await this.syncContracts({ contracts: [event.contract] });
                    this.markSyncOnline();
                    break;
                case "vtxo_spent":
                    if (!isContractVtxoEvent(event)) break;
                    await this.syncContracts({ contracts: [event.contract] });
                    this.markSyncOnline();
                    if (this.config.onVtxosSpent) {
                        try {
                            await this.config.onVtxosSpent(
                                event.vtxos.map((v) => ({ txid: v.txid, vout: v.vout })),
                            );
                        } catch {
                            // prune is best-effort; never block the spend event
                        }
                    }
                    break;
                case "connection_reset":
                    // Same recovery as boot. Freshness drops first (a reset means events were
                    // missed); the refill runs before the reconcile so pending catch-ups retry.
                    this.syncedAtByScript.clear();
                    await this.scheduleLookAheadDrain();
                    await this.reconcileWatched();
                    this.markSyncOnline();
                    break;
            }
        } catch (err) {
            if (!isRetryableProviderError(err)) throw err;
            this.markSyncDegraded(err);
            synced = false;
        }
        // An unannotatable or unsupported contract's VTXOs are dropped, so its repository rows
        // never catch up, and a poll diffing them would report phantom spends.
        const script = isContractVtxoEvent(event) ? event.contract.script : undefined;
        if (
            script !== undefined &&
            (this.annotationFailures.has(script) || this.unsupportedContracts.has(script))
        ) {
            synced = false;
        }

        this.emitEvent(event);
        return synced;
    }

    private async getVtxosForContracts(
        contracts: Contract[],
        options?: { unspentOnly?: boolean },
    ): Promise<ExtendedContractVtxo[]> {
        // Re-derived rather than read back: no repository backend persists `operatorKeyTweaks`.
        // Spends re-derive them too (`withOperatorKeyTweaks`), for coins read elsewhere.
        const tweaked = contracts.filter(carriesOperatorKeyTweaks);
        const { cache } = annotatableIn(
            new Map(tweaked.map((contract) => [contract.script, contract])),
            tweaked,
            this.tapscriptMemo,
        );
        const res = await Promise.all(
            contracts.map((contract) => {
                const operatorKeyTweaks = cache.get(contract.script)?.operatorKeyTweaks;
                return getVtxosForContract(this.config.walletRepository, contract, options).then(
                    (vtxos) =>
                        vtxos.map(
                            (vtxo): ExtendedContractVtxo => ({
                                ...vtxo,
                                contractScript: contract.script,
                                ...(operatorKeyTweaks
                                    ? {
                                          operatorKeyTweaks: operatorKeyTweaks.map((hash) =>
                                              hash.slice(),
                                          ),
                                      }
                                    : {}),
                            }),
                        ),
                );
            }),
        );
        return res.flat();
    }

    /** Sync virtual outputs for the given contracts (default: the watched set). */
    private async syncContracts(
        options: SyncContractsOptions,
    ): Promise<Map<string, ExtendedContractVtxo[]>> {
        this.syncsInFlight++;
        try {
            return await this.performContractSync(options);
        } finally {
            this.syncsInFlight--;
        }
    }

    private async performContractSync(
        options: SyncContractsOptions,
    ): Promise<Map<string, ExtendedContractVtxo[]>> {
        const cursor = await getSyncCursor(this.config.walletRepository);
        const window = options.window ?? computeSyncWindow(cursor, this.config.vtxoSyncOverlapMs);

        // Only a cursor-derived sync covering at least the watched set may advance the cursor;
        // subsets and explicit windows may skip data. `<=` lets the bootstrap (cursor=0,
        // after=0) write the migration marker on first boot.
        const mustUpdateCursor =
            options.contracts === undefined &&
            options.window === undefined &&
            (window.after ?? 0) <= cursor;

        const contracts =
            options.contracts ??
            (options.includeInactive
                ? await collectContracts(this.config.contractRepository, {})
                : this.watcher.getWatchedContracts());

        const requestStartedAt = Date.now();
        const result = await this.fetchContractVxosFromIndexer(contracts, options.pageSize, window);

        if (mustUpdateCursor) {
            const cutoff = cursorCutoff(requestStartedAt);
            await advanceSyncCursor(this.config.walletRepository, cutoff);
        }

        // A narrowed window saw less than a normal sync, so it earns no freshness.
        if (options.window === undefined) {
            for (const contract of contracts) {
                this.syncedAtByScript.set(contract.script, requestStartedAt);
            }
        }

        await this.demoteFundedAwaitingContracts(contracts);

        return result;
    }

    private syncedWithin(contracts: Contract[], maxAgeMs: number): boolean {
        if (maxAgeMs <= 0) return false;
        const floor = Date.now() - maxAgeMs;
        return contracts.every(
            (contract) => (this.syncedAtByScript.get(contract.script) ?? 0) >= floor,
        );
    }

    /**
     * Demote every funded `awaiting-funds` contract to `retained` (see {@link ContractWatchState}).
     *
     * Runs after the sync persisted, so the funding VTXO is saved while still watched, and reads
     * the repository rather than this delta: funds that landed while the app was closed are
     * outside every later window. Best-effort: must not fail the sync that carried it.
     */
    private async demoteFundedAwaitingContracts(contracts: Contract[]): Promise<void> {
        const awaiting = contracts.filter((c) => watchStateOf(c) === "awaiting-funds");
        if (awaiting.length === 0) return;

        for (const contract of awaiting) {
            try {
                if (!(await hasVtxosForContract(this.config.walletRepository, contract))) continue;
                // Coins stored by an earlier build: this one's syncs drop them, so retiring would
                // freeze them stale once a handler appears.
                try {
                    deriveContractTapscripts(contract);
                } catch {
                    continue;
                }
                // No last look: the funding was just persisted, or synced within budget.
                await this.writeWatchState(contract.script, "retained");
            } catch (err) {
                console.warn(
                    `[contracts] could not demote funded contract ${contract.script}`,
                    err,
                );
            }
        }
    }

    /**
     * Fetch all pending (unfinalized) virtual outputs and upsert them, catching state changes
     * outside the delta window (e.g. a spend that hasn't settled yet).
     */
    private async reconcilePendingFrontier(contracts: Contract[]): Promise<void> {
        const scriptToContract = new Map<string, Contract>(contracts.map((c) => [c.script, c]));

        const vtxos = await getAllNormalizedVtxos(
            this.config.indexerProvider,
            contracts.map((c) => c.script),
            { pendingOnly: true },
        );

        // Raw fetch path outside `fetchContractVxosFromIndexer`: promote before annotating.
        for (const [script, contract] of await this.promoteLookAheadHits(vtxos)) {
            scriptToContract.set(script, contract);
        }

        const {
            scripts: annotatable,
            cache,
            failures,
            unsupported,
        } = annotatableIn(scriptToContract, vtxos, this.tapscriptMemo);
        this.recordAnnotationFailures(annotatable, failures, unsupported);
        const owned = vtxos.filter((v) => annotatable.has(v.script));
        const annotated = annotateAgainst(owned, scriptToContract, cache);

        const byContract = new Map<string, ExtendedContractVtxo[]>();
        // So a just-promoted script saves against its row, not the synthetic watcher object.
        const contractByAddress = new Map<string, Contract>();
        for (const vtxo of annotated) {
            const contract = scriptToContract.get(vtxo.script)!;
            contractByAddress.set(contract.address, contract);
            let arr = byContract.get(contract.address);
            if (!arr) {
                arr = [];
                byContract.set(contract.address, arr);
            }
            arr.push({
                ...vtxo,
                contractScript: contract.script,
            });
        }

        for (const [addr, contractVtxos] of byContract) {
            await this.persistContractVtxos(
                contractByAddress.get(addr)!,
                contractVtxos,
                "ContractManager.reconcilePendingFrontier",
            );
        }
    }

    private async persistContractVtxos(
        contract: Contract,
        vtxos: ExtendedContractVtxo[],
        context: string,
    ): Promise<void> {
        const filtered = warnAndFilterVtxosForScript(
            vtxos,
            contract.script,
            context,
        ) as ExtendedVirtualCoin[];
        if (filtered.length === 0) return;
        await saveVtxosForContract(this.config.walletRepository, contract, filtered);
        if (this.config.onVtxosPersisted) {
            try {
                await this.config.onVtxosPersisted(contract, filtered);
            } catch {
                // capture is best-effort; never block sync or reconciliation
            }
        }
    }

    private async fetchContractVxosFromIndexer(
        contracts: Contract[],
        pageSize?: number,
        syncWindow?: { after?: number; before?: number },
    ): Promise<Map<string, ExtendedContractVtxo[]>> {
        const { vtxosByScript, promoted } = await this.fetchContractVtxosBulk(
            contracts,
            pageSize,
            syncWindow,
        );
        const result = new Map<string, ExtendedContractVtxo[]>();
        for (const [contractScript, vtxos] of vtxosByScript) {
            result.set(contractScript, vtxos);
            // A just-promoted script saves against its row, not the synthetic watcher object.
            const contract =
                promoted.get(contractScript) ?? contracts.find((c) => c.script === contractScript);
            if (contract) {
                await this.persistContractVtxos(
                    contract,
                    vtxos,
                    "ContractManager.fetchContractVxosFromIndexer",
                );
            }
        }
        return result;
    }

    private async fetchContractVtxosBulk(
        contracts: Contract[],
        pageSize: number = DEFAULT_PAGE_SIZE,
        syncWindow?: { after?: number; before?: number },
    ): Promise<{
        vtxosByScript: Map<string, ExtendedContractVtxo[]>;
        /** Look-ahead entries this fetch funded. @see promoteLookAheadHits */
        promoted: Map<string, Contract>;
    }> {
        if (contracts.length === 0) {
            return { vtxosByScript: new Map(), promoted: new Map() };
        }

        // Full history (spent/swept included) so the repository is the source of truth.
        const scriptToContract = new Map<string, Contract>(contracts.map((c) => [c.script, c]));
        const result = new Map<string, ExtendedContractVtxo[]>(
            contracts.map((c) => [c.script, []]),
        );

        const windowOpts = syncWindow
            ? {
                  ...(syncWindow.after !== undefined && {
                      after: syncWindow.after,
                  }),
                  ...(syncWindow.before !== undefined && {
                      before: syncWindow.before,
                  }),
              }
            : {};

        const vtxos = await getAllNormalizedVtxos(
            this.config.indexerProvider,
            contracts.map((c) => c.script),
            { ...windowOpts, pageSize },
        );

        // Promote before annotating (see promoteLookAheadHits).
        const promoted = await this.promoteLookAheadHits(vtxos);
        for (const [script, contract] of promoted) {
            scriptToContract.set(script, contract);
        }

        const {
            scripts: annotatable,
            cache,
            failures,
            unsupported,
        } = annotatableIn(scriptToContract, vtxos, this.tapscriptMemo);
        this.recordAnnotationFailures(annotatable, failures, unsupported);
        const owned = vtxos.filter((v) => annotatable.has(v.script));
        const annotated = annotateAgainst(owned, scriptToContract, cache);
        for (const vtxo of annotated) {
            result.get(vtxo.script)!.push({
                ...vtxo,
                contractScript: vtxo.script,
            });
        }

        return { vtxosByScript: result, promoted };
    }

    /**
     * Stop the watcher, clear callbacks, and mark the manager uninitialized.
     *
     * Teardown is synchronous. The returned promise settles once watcher events already being
     * handled, any look-ahead drain, any onchain sync and any lazy boot sequence finish; after that
     * nothing more is written to the repositories.
     */
    dispose(): Promise<void> {
        // First, before the watcher goes away: a fire-and-forget drain parked on an await must
        // not addContract or persist catch-up VTXOs after teardown.
        this.disposed = true;
        const pendingDrain = this.lookAheadDrain;
        const pendingBoot = this.bootTask;

        this.stopWatcherFn?.();
        this.stopWatcherFn = undefined;
        this.onchainWatcher?.stop();

        this.eventCallbacks.clear();

        this.lookAheadEntries.clear();
        // Sweep again once the drain unwinds: its current iteration can register one last entry.
        const drainUnwound = pendingDrain
            ?.catch(() => {})
            .then(() => {
                if (this.disposed) this.lookAheadEntries.clear();
            });

        this.initialized = false;

        return Promise.all([
            ...this.inFlightEvents,
            drainUnwound,
            pendingBoot,
            this.onchainChain,
        ]).then(() => undefined);
    }

    /**
     * Symbol.dispose implementation for the `using` keyword. Teardown is immediate, but it does
     * not wait for in-flight work; use `await using` for that.
     */
    [Symbol.dispose](): void {
        void this.dispose();
    }

    /**
     * Symbol.asyncDispose implementation for the `await using` keyword; waits like {@link dispose}.
     * @example
     * ```typescript
     * {
     *   await using manager = await wallet.getContractManager();
     *   // ... use manager
     * } // disposed, with in-flight events finished
     * ```
     */
    async [Symbol.asyncDispose](): Promise<void> {
        await this.dispose();
    }
}
