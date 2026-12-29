import { collectBatchRegistrations } from "../repositories/intentRepository";
import { collectContracts } from "../repositories/contractRepository";
import { base64, hex } from "@scure/base";
import { tapLeafHash } from "@scure/btc-signer/payment.js";
import { Address, OutScript, SigHash } from "@scure/btc-signer";
import { TransactionOutput } from "@scure/btc-signer/psbt.js";
import { Bytes, equalBytes, sha256 } from "@scure/btc-signer/utils.js";
import { ArkAddress } from "../script/address";
import { DefaultVtxo } from "../script/default";
import {
    DEFAULT_OPERATOR_URL,
    Network,
    NetworkName,
    networkFromOperatorInfo,
    pinnedEmulatorPubkeys,
    pinnedSignerRetiredAt,
    retiredDelegatePubKeys,
} from "../networks";
import { defaultOnchainProvider } from "../providers/electrum";
import { OnchainProvider } from "../providers/onchain";
import {
    OperatorInfo,
    OperatorProvider,
    BatchFinalizationEvent,
    BatchStartedEvent,
    OnchainCosignAmbiguousError,
    PendingTx,
    RestOperatorProvider,
    SettlementEvent,
    SignedIntent,
    SignedProof,
    TreeNoncesEvent,
    TreeSigningStartedEvent,
} from "../providers/ark";
import { SignerSession } from "../tree/signingSession";
import { buildForfeitTx } from "../forfeit";
import { validateConnectorsTxGraph, validateVtxoTxGraph } from "../tree/validation";
import {
    assertFinalCommitmentMatchesValidated,
    validateBatchRecipients,
    validateBatchRecipientsWithoutTree,
} from "./validation";
import { Identity, ReadonlyIdentity, isBatchSignable } from "../identity";
import { AezeedIdentity, ReadonlyDescriptorIdentity } from "../identity/seedIdentity";
import {
    canRecoverOnchain,
    canSpendOffchain,
    fetchVtxoCreatedAtByTxid,
    getAllNormalizedVtxos,
    getNormalizedVtxos,
    indexerPages,
    isVtxoSpent,
    isPastExpiry,
    isVirtualCoin,
    normalizeVtxo,
    requiresForfeit,
    resolveTimeHeight,
    toOffchainInputFeeParams,
    type NormalizedExtendedVirtualCoin,
    type NormalizedVirtualCoin,
    type TimeHeight,
} from "./vtxo";
import {
    ArkTransaction,
    OutputIndexer,
    SubmitProvider,
    GetOperatorInfoOptions,
    Asset,
    Coin,
    ExtendedCoin,
    ExtendedVirtualCoin,
    GetVtxosFilter,
    GetSpendableVtxosFilter,
    GetNewAddressesOptions,
    IAssetManager,
    IReadonlyAssetManager,
    IReadonlyWallet,
    isSubdust,
    IWallet,
    NewAddress,
    NewAddressType,
    Outpoint,
    ReadonlyWalletConfig,
    Recipient,
    CosignOnchainOptions,
    SendOnchainParams,
    SendParams,
    InputExpiryFloor,
    SettleParams,
    TxType,
    VirtualCoin,
    WalletBalance,
    WalletConfig,
} from ".";
import { createAssetPacket, selectCoinsWithAsset, selectedCoinsToAssetInputs } from "./asset";
import { providerFeeRate } from "./onchain";
import {
    assertSendDeadline,
    captureSendDeadline,
    OnchainCosignNotSubmittedError,
    SendDeadlineExceededError,
} from "./sendDeadline";
import { captureInputExpiryFloor, meetsInputExpiryFloor } from "./sendInputExpiry";
import { toBIP371TapTree, VtxoScript } from "../script/base";
import { CSVMultisigTapscript, RelativeTimelock } from "../script/tapscript";
import {
    classifyAgainstSignerSet,
    signerRetiredBefore,
    birthdaySeconds,
    signerSetFromInfo,
    toXOnlySignerHex,
} from "./signerRotation";
import { assertValidBatchExpiry, resolveBatchExpiryPolicy } from "./batchExpiry";
import type { BatchExpiryPolicy } from "./batchExpiry";
import { toTimelock } from "./timelockPolicy";
import { runWalletRestoreHooks } from "./restoreHooks";
import { RestoreQueue } from "./restoreQueue";
import { assertValidServerUnrollScript } from "./checkpointExitDelay";
import { READ_TIMEOUT_MS } from "../utils/fetch";
import {
    assertAllowedSighashTypes,
    assertArkTxSignedOverCheckpoints,
    assertCheckpointsMatchInputs,
    buildOffchainTx,
    classifyBoardingExpiry,
    signAndSubmitOffchainTx,
    submitOffchainTx,
    type OffchainTxSigner,
} from "../utils/arkTransaction";
import { toXOnly } from "../utils/keys";
import { Transaction } from "../utils/transaction";
import {
    byValueDescending,
    DEFAULT_SETTLEMENT_CONFIG,
    MAX_INPUTS_PER_PROOF,
    MAX_VTXOS_PER_SETTLEMENT,
    SettlementConfig,
    VtxoManager,
    selectPendingRecoveryOutpoints,
} from "./vtxo-manager";
import { ArkNote } from "../arknote";
import { ArkadeCash } from "../arkadeCash";
import {
    isArkadeCashRecord,
    mergeArkadeCashRecord,
    type ArkadeCashRecord,
    type ArkadeCashTx,
} from "../arkadeCash/tracker";
import { Intent, Proof } from "../proof";
import { IndexerProvider, RestIndexerProvider } from "../providers/indexer";
import { TxTree } from "../tree/txTree";
import { WalletRepository } from "../repositories/walletRepository";
import { ContractRepository } from "../repositories/contractRepository";
import type {
    BatchRegistrationRepository,
    BatchRegistration,
    BatchRegistrationState,
} from "../repositories/intentRepository";
import { isTerminalBatchRegistrationState } from "../repositories/intentRepository";
import {
    reservationOutpointSetKey,
    type VtxoReservationRepository,
} from "../repositories/vtxoReservationRepository";
import { isNoMatchingIntentsError, releaseIntents } from "./intentReconciliation";
import type { VirtualTxRepository } from "../repositories/virtualTxRepository";
import { wrapHandlerWithIntentPersistence } from "./intentPersistenceHandler";
import {
    assertRecipientArkadeAddress,
    extendCoinWithTapscript,
    getDustAmount,
    getRandomId,
    isSdkPicked,
    validateRecipients,
    type RecipientArkadeAddressContext,
} from "./utils";
import {
    captureExitBranch,
    DEFAULT_EXIT_CAPTURE_MODE,
    DEFAULT_MIN_EXIT_WORTH_SATS,
    ExitCaptureMode,
    pruneExitBranches,
} from "./exit/capture";
import { createExitChainResolver, ExitDataSource } from "./exit/resolver";
import { DEFAULT_PAGE_SIZE, OUTPOINT_QUERY_CHUNK_SIZE } from "../contracts/constants";
import {
    ArkError,
    ProviderUnavailableError,
    ServerResponseMismatchError,
    type ProviderKind,
} from "../providers/errors";
import { isRetryableProviderError, isTransientOperatorError } from "../providers/availability";
import {
    resolveArkInfo,
    saveValidatedArkInfoSnapshot,
    type ServerInfoSource,
} from "./arkInfoSnapshot";
import { Batch } from "./batch";
import { Estimator } from "../arkfee";
import { DelegateProvider } from "../providers/delegate";
import type { ExecutorProvider } from "../providers/executor";
import {
    segwitProgram,
    type ExecutorDefault,
    type ExecutorWatchTemplate,
} from "../script/executor/executorTemplate";
import { buildTransactionHistory } from "../utils/transactionHistory";
import { createDefaultActivityRegistry, buildActivities, type Activity } from "./activity";
import { AssetManager, ReadonlyAssetManager } from "./asset-manager";
import { Extension, type ExtensionPacket } from "../extension";
import { DelegateVtxo } from "../script/delegate";
import { DelegateManagerImpl, findDestinationOutputIndex, IDelegateManager } from "./delegate";
import { IndexedDBContractRepository, IndexedDBWalletRepository } from "../repositories";
import { ContractManager } from "../contracts/contractManager";
import { DefaultContractHandler } from "../contracts/handlers/default";
import { delegateDiscoveryKeys } from "../contracts/handlers/delegate";
import { resolveOperator, resolveOperatorUrl } from "../arkade/service";
import type {
    ContractManagerConfig,
    IContractManager,
    ContractSyncState,
    CreateContractParams,
} from "../contracts/contractManager";
import { contractHandlers } from "../contracts/handlers";
import {
    isUnrolledExit,
    migrateLegacyUtxos,
    offchainSnapshot,
    onchainRows,
} from "../contracts/onchainCoins";
import { BoardingContractHandler } from "../contracts/handlers/boarding";
import { ExecutorContractHandler, executorKeysOf } from "../contracts/handlers/executor";
import { scopeOf } from "../contracts/scope";
import {
    COLLAB_EXIT_DESTINATION_KEY,
    COLLAB_EXIT_WATCH_GRACE_MS,
    collabExitRegisteredAt,
    watchCollabExit,
    COLLAB_EXIT_RECOVERY_KEY,
    delegatedContracts,
    type DelegatedContractWatch,
    type DelegationOptions,
    ExecutorManagerImpl,
    type ExecutorWatchRegistration,
    type IExecutorManager,
    receiveTwin,
    type RegistrationOptions,
    extensionOf,
    sameDelegation,
    withCollabExitRows,
    collabExitMark,
    type CollabExitMarkEdit,
    type CollabExitRecoveryMark,
} from "./executor";
import { timelockToSequence } from "../utils/timelock";
import { clearSyncCursor, updateWalletState } from "../utils/syncCursors";
import { runWithCrossInstanceLock } from "../utils/webLock";
import {
    validateVtxosForScript,
    saveVtxosForContract,
    getVtxosForContract,
    hasVtxosForContract,
    vtxoOutpoint,
} from "../contracts/vtxoOwnership";
import {
    WalletReceiveRotator,
    buildReceiveContract,
    newestWalletReceiveContract,
    signingDescriptorIndex,
    strictSigningDescriptorIndex,
} from "./walletReceiveRotator";
import { HDDescriptorProvider } from "./hdDescriptorProvider";
import { DescriptorProvider } from "../identity/descriptorProvider";
import { KeyringDescriptorProvider, unwrapKeyring } from "../identity/keyringDescriptorProvider";
import {
    AddressAllocationCapable,
    HDWalletCapable,
    WalletCannotAllocateAddressError,
    resolveDescriptorSigner,
} from "./hdWalletCapable";
import { StaticDescriptorProvider } from "../identity/staticDescriptorProvider";
import { deriveDescriptorLeafPubKey, identityDescriptor } from "../identity/descriptor";
import { WALLET_RECEIVE_SOURCE } from "../contracts/metadata";
import {
    CandidateDeps,
    Contract,
    ContractWithVtxos,
    DiscoveryDeps,
    ExtendedContractVtxo,
    GetContractsFilter,
    isContractVtxoEvent,
    isRecoveryOnlyContract,
    watchStateOf,
} from "../contracts/types";
import {
    OnchainCosignPreflightError,
    isCosignRejectedAfterSigning,
    assertCosignable,
    DEFAULT_COSIGN_MARGIN_BLOCKS,
    MAX_COSIGN_INPUTS,
    needsOnchainSweep,
    exitCsvOf,
    emulatorInputIndexes,
    estimateOnchainCosignFee,
    operatorCosignedInputs,
    assertOperatorPacketSignatures,
    prepareOwnedInput,
    submitOnchainSpend,
    type OnchainSpendDeps,
} from "../contracts/onchainSpend";
import { attachPrevoutTxs } from "../utils/prevoutTx";
import { Transaction as SdkTransaction } from "../utils/transaction";
import type { EmulatorProvider } from "../providers/emulator";
import {
    gateExclusion,
    gatedContracts,
    gatedFrom,
    isContractGenericallySpendable,
    isGatedVtxo,
    type GatedContracts,
    logExcludedVtxos,
    outpointExclusion,
    type VtxoExclusion,
} from "../contracts/spendability";
import { computeOffchainBalance, toWalletBalance, type BalanceCapabilities } from "./balance";
import { InputSignerRouter, InputSigningJob } from "./inputSignerRouter";
import {
    DescriptorSigningProviderMissingError,
    MissingSigningDescriptorError,
} from "./signingErrors";

/** Contract types whose virtual outputs are the wallet's own. */
const WALLET_CONTRACT_TYPES: readonly string[] = ["default", "delegate", "executor"];

// Build per-input jobs for a proof. Index 0 of the proof is a
// synthetic BIP-322 toSpend reference whose witnessUtxo.script mirrors
// coin[0]'s pkScript, so we map it to the same source contract as
// coin[0]; coins 0..N-1 then map to proof inputs 1..N.
function intentProofJobs(coins: ReadonlyArray<{ tapTree: Bytes }>): InputSigningJob[] {
    if (coins.length === 0) return [];
    const coinJobs = coins.map((coin, i) => ({
        index: i + 1,
        lookupScript: VtxoScript.decode(coin.tapTree).pkScript,
    }));
    return [{ index: 0, lookupScript: coinJobs[0].lookupScript }, ...coinJobs];
}

// `send` takes either a recipient list or an options object, told apart by
// `recipients` — which no `Recipient` has and every `SendParams` does — rather
// than by "one argument", which both forms produce for a single recipient.
function asSendParams(args: [SendParams] | [Recipient, ...Recipient[]]): SendParams {
    const [first] = args;
    if (args.length === 1 && first && "recipients" in first) {
        const params = first as SendParams;
        if (params.recipients.length === 0) {
            throw new Error("At least one receiver is required");
        }
        return params;
    }
    return { recipients: args as [Recipient, ...Recipient[]] };
}

// Built-in and decorated OperatorProvider implementations may expose `serverUrl`.
// The interface does not require it, so custom providers can return undefined.
export function extractOperatorProviderUrl(provider: OperatorProvider): string | undefined {
    const serverUrl = (provider as { serverUrl?: unknown }).serverUrl;
    return typeof serverUrl === "string" && serverUrl.length > 0 ? serverUrl : undefined;
}

/**
 * Fold `mode`/`settlement` into `walletMode`/`settlementConfig`, throwing when both spellings of
 * one field are set (which one wins would be a guess).
 */
function normalizeWalletConfigSpellings(config: WalletConfig): WalletConfig {
    if (config.mode !== undefined && config.walletMode !== undefined) {
        throw new Error("Pass either `mode` or `walletMode`, not both");
    }
    if (config.settlement !== undefined && config.settlementConfig !== undefined) {
        throw new Error("Pass either `settlement` or `settlementConfig`, not both");
    }
    const { mode, settlement, ...rest } = config;
    return {
        ...rest,
        ...(mode !== undefined ? { walletMode: mode } : {}),
        ...(settlement !== undefined ? { settlementConfig: settlement } : {}),
    };
}

/**
 * Default per-side width of the HD look-ahead watch window
 * ({@link WalletConfig.lookAheadWindow}). Matches `restore()`'s default
 * `gapLimit` so both mechanisms describe the same order of reach.
 */
export const DEFAULT_LOOK_AHEAD_WINDOW = 20;

/**
 * A {@link NewAddress} plus the built tapscript (for the deprecated boarding allocator's display
 * swap) and whether an index was actually burned (so no phantom rotation is announced).
 *
 * Discriminated on `type` so the boarding branch narrows to {@link DefaultVtxo.Script};
 * {@link Wallet.mintAddress} must build each flavour in its own branch, since a ternary widens
 * the result and forces an unchecked cast where the displayed boarding script is written.
 *
 * @internal {@link Wallet.getNewAddresses} projects it down to {@link NewAddress}.
 */
type AllocatedAddress = NewAddress & { allocated: boolean } & (
        | { type: "boarding"; tapscript: DefaultVtxo.Script }
        | { type: "default"; tapscript: DefaultVtxo.Script | DelegateVtxo.Script }
    );

/**
 * Cap on HD descriptors getUsedSigningDescriptors() materializes past the watermark (bounds
 * plugin/restore probes; the watermark itself is not moved).
 */
export const MAX_USED_SIGNING_DESCRIPTORS_LOOK_AHEAD = 1_000;

// Historical unilateral exit delay for mainnet (~7 days in seconds).
// Kept so existing wallets can still discover and spend VTXOs sent to the
// legacy address after arkd starts advertising a different delay.
const MAINNET_UNILATERAL_EXIT_DELAY = 605184n;

/** An executor expires a watch that never held a coin after 168h; daily keeps that margin. */
const EXECUTOR_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Wallet-state setting: when the executor last answered a refresh, in unix ms. */
const EXECUTOR_REFRESHED_KEY = "executorRefreshedAt";
/** How long a failed registration of the receive key's twin waits before the poll tries again. */
const EXECUTOR_RECEIVE_RETRY_MS = 10 * 60 * 1000;
/** The executor exits a collab-exit coin in its next batch: one older than this, it is failing to. */
const COLLAB_EXIT_RECLAIM_AFTER_MS = 60 * 60 * 1000;
/** How often the reclaim loop looks again, after its pass at startup. */
const COLLAB_EXIT_PASS_INTERVAL_MS = 10 * 60 * 1000;
/** Web Locks name for a reclaim pass: one context per origin sends the coins back. */
const COLLAB_EXIT_RECLAIM_LOCK_NAME = "arkade-collab-exit-reclaim";
/** Web Locks name for the batch recoveries, held until the intent of each coin is stored. */
const COLLAB_EXIT_RECOVER_LOCK_NAME = "arkade-collab-exit-recover";
/** Thrown into a recovery that `dispose` overtook: not a failure to report. */
const COLLAB_EXIT_DISPOSED = new Error("The wallet was disposed before the recovery registered");

function dedupeTimelocks(timelocks: RelativeTimelock[]): RelativeTimelock[] {
    const seen = new Set<string>();
    const deduped: RelativeTimelock[] = [];

    for (const timelock of timelocks) {
        const sequence = timelockToSequence(timelock).toString();
        if (seen.has(sequence)) continue;
        seen.add(sequence);
        deduped.push(timelock);
    }

    return deduped;
}

/**
 * Resolve the wallet's current boarding tapscript at boot: the boarding analogue of
 * {@link WalletReceiveRotator.resolveBoot}. Re-derives at the newest active `boarding` contract
 * tagged {@link WALLET_RECEIVE_SOURCE} so {@link Wallet.getBoardingAddress} survives restarts;
 * `baseline` when no rotated row exists. The boarding CSV is index-independent, so only the owner
 * pubkey is swapped.
 *
 * @internal Exported for unit tests; not part of the public API surface.
 */
export async function resolveBoardingBootTapscript(
    contractRepository: ContractRepository,
    serverPubKey: Bytes,
    baseline: DefaultVtxo.Script,
): Promise<DefaultVtxo.Script> {
    const candidates = await collectContracts(contractRepository, {
        type: ["boarding"],
        state: "active",
    });
    const newest = newestWalletReceiveContract(candidates, hex.encode(serverPubKey));
    if (!newest?.params.pubKey) return baseline;
    try {
        const pubKey = hex.decode(newest.params.pubKey);
        return new DefaultVtxo.Script({ ...baseline.options, pubKey });
    } catch (e) {
        // Fall back to the baseline boarding tapscript rather than fail boot,
        // but surface the corrupt row so repo corruption is detectable.
        console.warn("Skipping malformed boarding contract at boot", newest.script, e);
        return baseline;
    }
}

export type IncomingFunds =
    | {
          type: "utxo";
          coins: Coin[];
      }
    | {
          type: "vtxo";
          newVtxos: ExtendedVirtualCoin[];
          spentVtxos: ExtendedVirtualCoin[];
      };

/**
 * Capability contract for a wallet that can report newly received funds.
 *
 * Kept as its own interface rather than on the wallet interfaces because not every wallet
 * implements it (the service-worker and Expo wallets do not), matching the repo's
 * capability-interface pattern. Lets helpers depend on just this one method instead of the
 * whole Wallet class.
 */
export interface NotifiesIncomingFunds {
    notifyIncomingFunds(eventCallback: (coins: IncomingFunds) => void): Promise<() => void>;
}

interface HasToReadonly {
    toReadonly(): Promise<ReadonlyIdentity>;
}

function hasToReadonly(identity: unknown): identity is HasToReadonly {
    return (
        typeof identity === "object" &&
        identity !== null &&
        "toReadonly" in identity &&
        typeof (identity as any).toReadonly === "function"
    );
}

export { DescriptorSigningProviderMissingError, MissingSigningDescriptorError };

/**
 * Flatten a contract snapshot and apply the shared VTXO filtering rules used by `getVtxos` and
 * {@link IReadonlyWallet.getSpendableVtxos}.
 */
export function filterSnapshotVtxos(
    snapshot: readonly ContractWithVtxos[],
    filter: GetVtxosFilter | undefined,
    pendingSpendOutpoints: ReadonlySet<string>,
): NormalizedExtendedVirtualCoin[] {
    return filterFlatVtxos(
        // Recovery-only contracts (claimCash's operator-swept arkadeCash) settle in their own
        // isolated intent; excluding them here keeps them out of balance, renewal, recovery and
        // coin selection, so a persistently rejected recovery input can't poison those.
        snapshot
            .filter(({ contract }) => !isRecoveryOnlyContract(contract))
            .flatMap((contract) => contract.vtxos),
        filter,
        pendingSpendOutpoints,
    );
}

/**
 * Apply {@link GetVtxosFilter} to a flat VTXO list, including the wallet's in-flight spend
 * exclusions. No chain tip (offline-first), so height-encoded expiry reads as not expired.
 */
export function filterFlatVtxos(
    vtxos: readonly NormalizedExtendedVirtualCoin[],
    filter: GetVtxosFilter | undefined,
    pendingSpendOutpoints: ReadonlySet<string>,
): NormalizedExtendedVirtualCoin[] {
    const f = {
        withRecoverable: filter?.withRecoverable ?? true,
        withUnrolled: filter?.withUnrolled ?? false,
    };
    const now = { timestamp: new Date() };
    return vtxos.filter((vtxo) => {
        if (pendingSpendOutpoints.has(`${vtxo.txid}:${vtxo.vout}`)) {
            return false;
        }
        // Location before spend: `withUnrolled` is authoritative for an exited coin, even
        // an unrolled-and-spent one.
        if (vtxo.isUnrolled) {
            return !!f.withUnrolled;
        }
        if (isVtxoSpent(vtxo)) {
            return false;
        }
        if (!f.withRecoverable && canRecoverOnchain(vtxo, now)) {
            return false;
        }
        return true;
    });
}

/** `inputs` with their virtual coins' never-persisted `operatorKeyTweaks` re-derived. */
async function withOperatorKeyTweaks<T extends ExtendedCoin>(
    wallet: Pick<ReadonlyWallet, "getContractManager">,
    inputs: T[],
): Promise<T[]> {
    const cm = await wallet.getContractManager();
    if (!cm.withOperatorKeyTweaks) return inputs;
    const tweaked = await cm.withOperatorKeyTweaks(inputs.filter(isVirtualCoin));
    let k = 0;
    return inputs.map((input) => (isVirtualCoin(input) ? (tweaked[k++] as T) : input));
}

/**
 * Refresh the swept state of settle inputs already past their batch expiry. The delta sync windows
 * on `created_at`, so it never revisits a coin the operator swept after the cursor passed it, and a
 * stale `isSwept: false` makes {@link requiresForfeit} build a forfeit the operator allocated no
 * connector for. Fails closed: a swept state that cannot be confirmed aborts the settlement, since
 * guessing the obligation fails mid-batch and can get the input's script convicted.
 */
async function refreshSweptStateOfExpiredInputs(
    wallet: Pick<ReadonlyWallet, "getContractManager" | "getVtxos" | "onchainProvider">,
    inputs: ExtendedCoin[],
): Promise<ExtendedCoin[]> {
    const candidates = inputs
        .filter(isVirtualCoin)
        .map(normalizeVtxo)
        .filter((v) => !v.isSwept);
    if (candidates.length === 0) return inputs;

    // Only a height-encoded expiry needs the tip, so time-based networks make no call.
    const now = candidates.some((v) => v.expiresAtHeight !== undefined)
        ? await resolveTimeHeight(wallet.onchainProvider)
        : { timestamp: new Date() };
    // An unknown tip must not exempt a height-expiring coin; a needless refresh is harmless.
    const suspects = candidates.filter(
        (v) =>
            isPastExpiry(v, now) || (v.expiresAtHeight !== undefined && now.height === undefined),
    );
    if (suspects.length === 0) return inputs;

    let sweptNow: Set<string>;
    try {
        const manager = await wallet.getContractManager();
        await manager.refreshOutpoints(suspects.map(({ txid, vout }) => ({ txid, vout })));
        const suspectKeys = new Set(suspects.map((v) => `${v.txid}:${v.vout}`));
        const fresh = await wallet.getVtxos({ withRecoverable: true });
        sweptNow = new Set(
            fresh
                .filter((v) => v.isSwept && suspectKeys.has(`${v.txid}:${v.vout}`))
                .map((v) => `${v.txid}:${v.vout}`),
        );
    } catch (e) {
        const message =
            "could not confirm the swept state of expired settlement inputs; retry the settlement";
        throw isRetryableProviderError(e)
            ? new ProviderUnavailableError(message, { cause: e })
            : new Error(message, { cause: e });
    }

    if (sweptNow.size === 0) return inputs;
    return inputs.map((input) => {
        if (!isVirtualCoin(input) || !sweptNow.has(`${input.txid}:${input.vout}`)) return input;
        return { ...normalizeVtxo(input), isSwept: true };
    });
}

/**
 * Shared by the two places a past-cutoff signer excludes a VTXO: the
 * outpoint-level `pendingRecovery` set and the script-level check
 * {@link ReadonlyWallet.logUngatedInputs} can afford.
 */
const PENDING_RECOVERY_REASON =
    "is past its operator signer's rotation cutoff — the operator will not co-sign it until it recovers";

/** The script a send's change is locked to, and the contract bucket (address) it is stored under. */
type ChangeDestination = {
    tapscript: DefaultVtxo.Script | DelegateVtxo.Script;
    address: string;
};

/**
 * Structural rather than {@link ContractWithVtxos} so the worker's repository-built snapshot
 * (VTXOs without `contractScript`) classifies without a parallel array.
 */
type PendingRecoverySnapshot = Parameters<typeof selectPendingRecoveryOutpoints>[0];

/** The outpoints in `before` that `after` dropped. */
function omittedOutpoints(
    before: readonly { txid: string; vout: number }[],
    after: readonly { txid: string; vout: number }[],
): Set<string> {
    if (before.length === after.length) return new Set();
    const kept = new Set(after.map((vtxo) => `${vtxo.txid}:${vtxo.vout}`));
    return new Set(
        before.map((vtxo) => `${vtxo.txid}:${vtxo.vout}`).filter((outpoint) => !kept.has(outpoint)),
    );
}

/** `txid:vout` of each coin input, VTXO or boarding; an arknote string has none. */
function coinKeys(inputs: readonly ExtendedCoin[]): string[] {
    return inputs
        .filter((input) => typeof input === "object" && input !== null)
        .map((input) => `${input.txid}:${input.vout}`);
}

function assertNoPersistentReservation(
    inputs: readonly ExtendedCoin[],
    reservations?: ReadonlySet<string>,
): void {
    const held = coinKeys(inputs).filter((key) => reservations?.has(key));
    if (held.length > 0) throw new VtxoReservedError(held, "held");
}

async function assertNoIntentLockedInputs(
    inputs: readonly Outpoint[],
    repository?: Pick<BatchRegistrationRepository, "getLockedVtxoOutpoints">,
): Promise<void> {
    if (!repository) return;
    const locked = new Set(
        (await repository.getLockedVtxoOutpoints()).map(({ txid, vout }) => `${txid}:${vout}`),
    );
    const held = inputs.map(({ txid, vout }) => `${txid}:${vout}`).filter((key) => locked.has(key));
    if (held.length > 0) throw new VtxoReservedError(held, "in-flight");
}

/** Drop VTXOs whose outpoint is locked by a non-terminal intent; same array when none is. */
export function excludeLockedOutpoints<T extends { txid: string; vout: number }>(
    vtxos: T[],
    locked: { txid: string; vout: number }[],
): T[] {
    if (locked.length === 0) return vtxos;
    const lockedKeys = new Set(locked.map((o) => `${o.txid}:${o.vout}`));
    return vtxos.filter((v) => !lockedKeys.has(`${v.txid}:${v.vout}`));
}

/**
 * `vtxos` minus outpoints locked by a non-terminal settlement intent. Reads only the intent
 * store, and **fails open** if that read rejects: a broken store must not sink the whole balance,
 * at the cost of a locked VTXO briefly showing as spendable.
 */
export async function spendableVtxosExcludingLocked<T extends { txid: string; vout: number }>(
    vtxos: T[],
    intentRepository?: Pick<BatchRegistrationRepository, "getLockedVtxoOutpoints">,
): Promise<T[]> {
    if (!intentRepository) return vtxos;
    let locked: Outpoint[];
    try {
        locked = await intentRepository.getLockedVtxoOutpoints();
    } catch (e) {
        console.error("getLockedVtxoOutpoints failed; reporting unfiltered balance", e);
        return vtxos;
    }
    return excludeLockedOutpoints(vtxos, locked);
}

/** Drops coins an in-flight settle is spending or an unresolved intent locks. */
function excludeUnselectable(
    coins: ExtendedCoin[],
    pending: ReadonlySet<string>,
    locked: ReadonlySet<string>,
): ExtendedCoin[] {
    return coins.filter((coin) => {
        const key = `${coin.txid}:${coin.vout}`;
        return !pending.has(key) && !locked.has(key);
    });
}

/**
 * Boarding UTXOs grouped by boarding address, with that address's signer. A flat
 * {@link ExtendedCoin} can't carry it: it keeps only the encoded leaves, not the owning script's
 * `serverPubKey` or CSV delay, which deprecated-signer classification needs.
 */
export interface BoardingUtxoGroup {
    /** Tapscript of the boarding address the coins sit on. */
    tapscript: DefaultVtxo.Script;
    /** Operator key of that address, normalized x-only hex. */
    serverPubKey: string;
    /** CSV exit timelock decoded from THIS tapscript's exit leaf. */
    csvTimelock: RelativeTimelock;
    coins: ExtendedCoin[];
    /** A live executor boarding watch: the executor boards these, settle leaves them alone. */
    delegated?: true;
    /**
     * The exit delay is shorter than the operator's current one, which it refuses as a settle
     * input. Only the expired-boarding sweep takes these.
     */
    shortDelay?: true;
}

/**
 * Why a VTXO at an arkadeCash address could neither be swept nor imported for
 * recovery by {@link Wallet.claimCash}.
 *
 * - `already-spent` — someone else claimed it first.
 * - `exited` — unilaterally exited onchain, so the offchain sweep cannot reach it;
 *   `Unroll.completeUnroll` is the remedy.
 * - `has-assets` — asset-bearing; the BTC-only sweep would burn the assets.
 * - `sweep-failed` — spendable, but its own sweep was rejected.
 * - `recovery-failed` — swept or subdust, but the import that hands it to the
 *   wallet's recovery machinery failed.
 *
 * An output whose import *succeeds* is not reported here — it lands in
 * {@link ArkadeCashClaimResult.recovering} instead.
 */
export type ArkadeCashUnclaimedReason =
    | "already-spent"
    | "exited"
    | "has-assets"
    | "sweep-failed"
    | "recovery-failed";

const cashReport = (
    vtxo: VirtualCoin,
    reason: ArkadeCashUnclaimedReason,
): ArkadeCashUnclaimedVtxo => ({
    txid: vtxo.txid,
    vout: vtxo.vout,
    value: vtxo.value,
    reason,
});

/** Minimal outpoint + value identifying a VTXO in a claim report. */
export interface ArkadeCashVtxoRef {
    txid: string;
    vout: number;
    /** Value in satoshis. */
    value: number;
}

/**
 * A VTXO {@link Wallet.claimCash} imported for recovery. `subdust` settles only alongside some of
 * the claiming wallet's own coins, so it waits until that wallet holds enough.
 */
export interface ArkadeCashRecoveringVtxo extends ArkadeCashVtxoRef {
    kind: "swept" | "subdust";
}

/** A VTXO {@link Wallet.claimCash} left behind, with the reason why. */
export interface ArkadeCashUnclaimedVtxo extends ArkadeCashVtxoRef {
    reason: ArkadeCashUnclaimedReason;
}

/**
 * Outcome of {@link Wallet.claimCash}: what was swept instantly, what was
 * imported for background recovery, and what was left behind.
 *
 * The shape is open — further buckets may be added as more of the
 * non-sweepable states become claimable.
 */
export interface ArkadeCashClaimResult {
    /**
     * The Arkade transactions registered by successful sweeps, each with the sats it paid this
     * wallet.
     */
    claims?: ArkadeCashTx[];
    /** Satoshis swept to this wallet instantly (the thin single-key sweep). */
    swept: number;
    /**
     * Swept or subdust outputs imported for recovery. These funds are not in
     * the wallet yet: neither can move through the thin sweep, so `claimCash`
     * imports them as a signable contract and hands them to the wallet's own
     * recovery machinery, which settles them back (rotation-aware) on the
     * normal retry cadence. The amount arrives as a fresh VTXO once that
     * settlement finalizes.
     */
    recovering: {
        /** Satoshis imported for recovery. */
        amount: number;
        vtxos: ArkadeCashRecoveringVtxo[];
    };
    unclaimed: {
        /** Satoshis left behind. */
        amount: number;
        vtxos: ArkadeCashUnclaimedVtxo[];
    };
}

/**
 * Thrown when {@link Wallet.createCash}'s `send` fails after the transaction may already have been
 * submitted. `cash` carries the private key of the funded output: discard it and the sats may be
 * stranded. Persist it; {@link Wallet.claimCash} recovers the funds whether or not the send landed.
 */
export class ArkadeCashCreateError extends Error {
    constructor(
        /** The encoded arkadeCash token controlling the funded output. */
        readonly cash: string,
        /** The original failure from `send`. */
        readonly cause: unknown,
    ) {
        super(
            `Failed to create ArkadeCash: send failed after the note may have been submitted. ` +
                `Recover with claimCash using the token on this error's \`cash\` field.`,
        );
        this.name = "ArkadeCashCreateError";
    }
}

/**
 * Thrown by {@link Wallet.claimCash} when the arkadeCash comes from another operator. Its signer
 * is not the connected operator's active signer, and it is not in the operator's list of
 * deprecated signers either. Nothing is queried or signed. To claim it, connect to the operator
 * that issued it.
 */
export class ArkadeCashOperatorMismatchError extends Error {
    constructor(
        /** The signer in the arkadeCash script, x-only hex. */
        readonly cashSignerPubKey: string,
        /** The active signer of the connected operator, x-only hex. */
        readonly activeSignerPubKey: string,
    ) {
        super(
            `ArkadeCash comes from another operator: its signer ${cashSignerPubKey} is not the ` +
                `active signer ${activeSignerPubKey} of the connected operator, and not one of ` +
                `its deprecated signers. Connect to the operator that issued it to claim it.`,
        );
        this.name = "ArkadeCashOperatorMismatchError";
    }
}

/**
 * `WalletState.settings` key holding birthdays (Unix seconds) by identity x-only key: wallets can
 * share a database.
 */
const BIRTHDAYS_KEY = "birthdays";

/** Lenient: a malformed value is ignored and the full set watched. */
function parseBirthday(stored: unknown, pubkey: string): number | undefined {
    if (stored === undefined) return undefined;
    if (typeof stored === "object" && stored !== null) {
        const seconds = (stored as Record<string, unknown>)[pubkey];
        if (seconds === undefined) return undefined;
        if (Number.isInteger(seconds)) return seconds as number;
    }
    console.warn("Ignoring a malformed stored wallet birthday", stored);
    return undefined;
}

/**
 * Freshness of provider-backed sync (operator info source + indexer-sync health). Balances/VTXOs
 * are always served from the repository regardless. `syncing` says a provider sync is in flight
 * right now; optional so adding it breaks no implementer, {@link ReadonlyWallet} always sets it.
 */
export type ProviderConnectionState =
    | { mode: "online"; syncing?: boolean; source: "live"; lastOnlineAt: number }
    | {
          mode: "degraded";
          syncing?: boolean;
          source: "cache" | "repository";
          provider: ProviderKind;
          reason: string;
          lastOnlineAt?: number;
      };

export class ReadonlyWallet implements IReadonlyWallet {
    protected lazyInitialization = false;
    private boardingLoaded = false;
    private _contractManager?: ContractManager;
    private _contractManagerInitializing?: Promise<ContractManager>;
    protected readonly watcherConfig?: ReadonlyWalletConfig["watcherConfig"];
    protected vtxoSyncOverlapMs?: number;

    protected copySyncOverlapTo(wallet: ReadonlyWallet): void {
        wallet.vtxoSyncOverlapMs = this.vtxoSyncOverlapMs;
    }

    /** Opt-in intent-lifecycle repository; `undefined` ⇒ intent persistence is a no-op. */
    public intentRepository?: BatchRegistrationRepository;
    /**
     * **Experimental / inert.** Opt-in virtual-tx repository, exposed so callers can pass it to
     * {@link Unroll.Session.create} as a best-effort raw-tx cache. Normal sync never writes it.
     */
    public virtualTxRepository?: VirtualTxRepository;
    /** Opt-in exit-data capture settings; see {@link StorageConfig.exitDataCapture}. */
    public exitDataCapture?: {
        mode?: ExitCaptureMode;
        minExitWorthSats?: number;
        sources?: ExitDataSource[];
    };
    private readonly _assetManager: IReadonlyAssetManager;
    readonly walletContractTimelocks: RelativeTimelock[];
    // Outpoints committed to an in-flight settle/send, filtered from getVtxos() so concurrent
    // callers can't reselect them. In-memory only: a stale entry only hides a VTXO.
    protected _pendingSpendOutpoints = new Set<string>();
    protected _heldOutpoints = new Set<string>();

    /** Activity resolvers consumed by {@link getActivityHistory}. */
    readonly activity = createDefaultActivityRegistry();

    get assetManager(): IReadonlyAssetManager {
        return this._assetManager;
    }

    /**
     * Active receive tapscript; written only by {@link Wallet.setOffchainTapscriptForRotation}
     * (sole intended caller: {@link WalletReceiveRotator.rotate}).
     */
    protected _offchainTapscript: DefaultVtxo.Script | DelegateVtxo.Script;

    /**
     * Current boarding tapscript (QR / onboarding target); written only by
     * {@link Wallet.setBoardingTapscriptForRotation}. Static / `auto` wallets never rotate it.
     */
    protected _boardingTapscript: DefaultVtxo.Script;

    /**
     * Active operator signer (x-only); written only by
     * {@link Wallet.setOperatorPubkeyForRotation} when the operator rotates its signer mid-session.
     */
    protected _operatorPubkey: Bytes;

    /**
     * Whether the LATEST operator info resolution was live or fell back to the cached snapshot.
     * Updated on every {@link getOperatorInfo} read so recovery (or a fresh fallback) is reflected.
     */
    protected _serverInfoSource: ServerInfoSource = "live";

    /** The operator's `boardingExitDelay`; a `boardingTimelock` override may exceed it. */
    protected _operatorBoardingTimelock?: RelativeTimelock;

    /**
     * Epoch-ms of the last live operator contact, or the cached snapshot's `savedAt` when the
     * latest resolution fell back.
     */
    protected _serverInfoLastOnlineAt?: number;

    /** @see {@link _serverInfoSource} */
    get serverInfoSource(): ServerInfoSource {
        return this._serverInfoSource;
    }

    /**
     * Composed provider-connection freshness: degraded on `arkade` (`cache`) when the latest
     * operator info resolution fell back, else degraded on `indexer` (`repository`) when an
     * initialized contract manager has, else online. Never forces a `ContractManager` to
     * construct, so it is safe for readonly callers.
     */
    getProviderConnectionState(): ProviderConnectionState {
        const syncing = this._contractManager?.getSyncState().syncing ?? false;
        if (this._serverInfoSource === "cache") {
            return {
                mode: "degraded",
                syncing,
                source: "cache",
                provider: "arkade",
                reason: "constructed from cached server-info; operator was unreachable at boot",
                lastOnlineAt: this._serverInfoLastOnlineAt,
            };
        }
        const sync = this._contractManager?.getSyncState();
        if (sync?.mode === "degraded") {
            return {
                mode: "degraded",
                syncing,
                source: "repository",
                provider: "indexer",
                reason: sync.reason,
                lastOnlineAt: sync.lastSyncedAt ?? this._serverInfoLastOnlineAt,
            };
        }
        return {
            mode: "online",
            syncing,
            source: "live",
            lastOnlineAt: sync?.lastSyncedAt ?? this._serverInfoLastOnlineAt ?? 0,
        };
    }

    /**
     * The contract manager's sync health **without initializing it** (`online` if none exists),
     * so unlike {@link getContractManager} it never triggers a remote sync.
     */
    getContractSyncState(): ContractSyncState {
        return this._contractManager?.getSyncState() ?? { mode: "online" };
    }

    protected constructor(
        readonly identity: ReadonlyIdentity,
        readonly network: Network,
        readonly onchainProvider: OnchainProvider,
        /** Narrowed so a readonly wallet can't grow a `submitTx` use; `Wallet` re-widens it. */
        protected readonly arkProvider: Pick<OperatorProvider, "getInfo">,
        readonly indexerProvider: IndexerProvider,
        operatorPubkey: Bytes,
        offchainTapscript: DefaultVtxo.Script | DelegateVtxo.Script,
        boardingTapscript: DefaultVtxo.Script,
        readonly dustAmount: bigint,
        public readonly walletRepository: WalletRepository,
        public readonly contractRepository: ContractRepository,
        readonly delegateProvider?: DelegateProvider,
        watcherConfig?: ReadonlyWalletConfig["watcherConfig"],
        walletContractTimelocks?: RelativeTimelock[],
        readonly executorProvider?: ExecutorProvider,
    ) {
        // Duplicates setupWalletConfig()'s network-mismatch check for callers bypassing create().
        if ("descriptor" in identity) {
            const descriptor = identity.descriptor as string;
            const identityIsMainnet = !descriptor.includes("tpub");
            const serverIsMainnet = network.bech32 === "bc";
            if (identityIsMainnet !== serverIsMainnet) {
                throw new Error(
                    `Network mismatch: identity uses ${identityIsMainnet ? "mainnet" : "testnet"} derivation ` +
                        `but wallet network is ${serverIsMainnet ? "mainnet" : "testnet"}. ` +
                        `Create identity with { isMainnet: ${serverIsMainnet} } to match.`,
                );
            }
        }
        this._offchainTapscript = offchainTapscript;
        this._boardingTapscript = boardingTapscript;
        this._operatorPubkey = operatorPubkey;
        this.watcherConfig = watcherConfig;
        this._assetManager = new ReadonlyAssetManager(this.indexerProvider);
        // Defensive for direct-construction callers; setupWalletConfig already
        // passes a deduped list through the public create() factories.
        this.walletContractTimelocks =
            walletContractTimelocks && walletContractTimelocks.length > 0
                ? dedupeTimelocks(walletContractTimelocks)
                : [this.offchainTapscript.options.csvTimelock];
    }

    /**
     * x-only hex → cutoff of the operator's deprecated signers, cached for OFFLINE read/watch.
     * Boarding watch/history fan out over {current} ∪ this set so deposits at addresses minted
     * under a rotated signer stay watched. Deliberately NOT used by the spend path:
     * {@link getBoardingUtxos} stays current-signer-only (a deprecated-signer input in a plain
     * settle() is rejected; recovery goes through the migration API).
     */
    protected _deprecatedSigners: Map<string, bigint> = new Map();

    /**
     * Refresh the cached deprecated-signer set from operator info; feeds
     * {@link pendingRecoveryOutpoints}. Lenient: a malformed entry is skipped, never fatal.
     */
    refreshDeprecatedSigners(info: {
        deprecatedSigners?: readonly { pubkey?: string; cutoffDate?: bigint }[];
    }): void {
        const next = new Map<string, bigint>();
        for (const s of info.deprecatedSigners ?? []) {
            if (!s.pubkey) continue;
            try {
                // `0n` is arkd's sentinel for "no cutoff advertised" (→ DUE_NOW); a positive
                // cutoff that has already passed is EXPIRED.
                next.set(toXOnlySignerHex(s.pubkey), s.cutoffDate ?? 0n);
            } catch (e) {
                console.warn("Skipping malformed deprecated signer pubkey", s.pubkey, e);
            }
        }
        this._deprecatedSigners = next;
    }

    /** The aezeed birthday the identity carries, if any. `restore()` prunes by this alone. */
    protected get identityBirthday(): Date | undefined {
        const identity = this.identity;
        return identity instanceof AezeedIdentity || identity instanceof ReadonlyDescriptorIdentity
            ? identity.birthday
            : undefined;
    }

    /**
     * What the watch set is pruned by: the earlier of {@link identityBirthday} and the stored one.
     * An earlier birthday only widens it.
     */
    protected get walletBirthday(): Date | undefined {
        const times = [this.identityBirthday, this._storedBirthday]
            .map((d) => d?.getTime())
            .filter((t): t is number => t !== undefined && Number.isFinite(t));
        return times.length > 0 ? new Date(Math.min(...times)) : undefined;
    }

    /** This identity's entry in `settings.birthdays`, see {@link loadBirthday}. */
    protected _storedBirthday?: Date;

    /**
     * Load the birthday stored for `pubkey` and store `wanted` (Unix seconds) when it is earlier or
     * none is stored. Fail open: an unusable stored value is ignored, and a failed write only warns,
     * the value still applying for this session.
     */
    protected async loadBirthday(wanted: number | undefined, pubkey: Uint8Array): Promise<void> {
        const owner = hex.encode(pubkey);
        let kept: number | undefined;
        try {
            kept = parseBirthday(
                (await this.walletRepository.getWalletState())?.settings?.[BIRTHDAYS_KEY],
                owner,
            );
            if (wanted !== undefined && (kept === undefined || wanted < kept)) {
                // The earliest wins, so a concurrent tab cannot move it later.
                kept = wanted;
                await updateWalletState(this.walletRepository, (state) => {
                    const stored = state.settings?.[BIRTHDAYS_KEY];
                    const current = parseBirthday(stored, owner);
                    kept = current === undefined ? wanted : Math.min(current, wanted);
                    if (current === kept) return state;
                    // A malformed value is dropped, not merged into.
                    const others = typeof stored === "object" ? stored : undefined;
                    const birthdays = { ...others, [owner]: kept };
                    return {
                        ...state,
                        settings: { ...state.settings, [BIRTHDAYS_KEY]: birthdays },
                    };
                });
            }
        } catch (e) {
            console.warn("Unable to store the wallet birthday", e);
            // Keeps what was read before the failure; `wanted` if nothing was.
            kept ??= wanted;
        }
        if (kept !== undefined) this._storedBirthday = new Date(kept * 1000);
    }

    /** Deprecated signers (x-only) a receive script of this wallet could have been minted under. */
    protected discoverableDeprecatedSigners(): Uint8Array[] {
        const birthday = this.walletBirthday;
        return [...this._deprecatedSigners]
            .filter(
                ([signer, cutoff]) =>
                    !signerRetiredBefore(
                        cutoff,
                        birthday,
                        pinnedSignerRetiredAt(this.network, signer),
                    ),
            )
            .map(([signer]) => hex.decode(signer));
    }

    /**
     * Arkade's retired delegator keys when this wallet's operator is Arkade's and it has an
     * executor: apps that drop `delegateUrl` do so to move to it. Discovery only.
     */
    protected retiredDelegateKeys(): Uint8Array[] {
        if (!this.executorProvider) return [];
        return retiredDelegatePubKeys(
            this.network,
            [
                hex.encode(this.offchainTapscript.options.serverPubKey),
                ...this._deprecatedSigners.keys(),
            ],
            this.walletBirthday,
        );
    }

    /**
     * Boarding WATCH/HISTORY signer set: current ∪ deprecated (spend stays current-only). Never
     * birthday-pruned: `restore()` probes boarding under the current signer only.
     */
    protected watchedBoardingSigners(): Set<string> {
        return new Set([
            toXOnlySignerHex(hex.encode(this.boardingTapscript.options.serverPubKey)),
            ...this._deprecatedSigners.keys(),
        ]);
    }

    /**
     * `serverPubKey` defaults to the live key; spend paths that snapshot it
     * against mid-flight rotation pass their snapshot, so the check reads from
     * one rotation epoch.
     */
    protected recipientAddressContext(
        serverPubKey: Bytes = this._operatorPubkey,
    ): RecipientArkadeAddressContext {
        return {
            hrp: this.network.hrp,
            signerSet: {
                active: toXOnlySignerHex(hex.encode(serverPubKey)),
                deprecated: this._deprecatedSigners,
            },
        };
    }

    /** Currently-active receive tapscript; changes only on receive rotation. */
    get offchainTapscript(): DefaultVtxo.Script | DelegateVtxo.Script {
        return this._offchainTapscript;
    }

    /** The operator's active signer key (x-only, 32 bytes); changes only on signer rotation. */
    get operatorPubkey(): Bytes {
        return this._operatorPubkey;
    }

    /** @deprecated Use {@link operatorPubkey}. */
    get arkServerPublicKey(): Bytes {
        return this.operatorPubkey;
    }

    /**
     * Info for the connected operator: live wins, a retryable failure falls back to
     * the boot snapshot, a terminal one propagates. Live because `signerPubkey`,
     * `checkpointTapscript` and `fees` move on rotation, and a covenant built against a
     * superseded signer is unspendable.
     *
     * @remarks Reading does NOT re-pin the wallet ({@link operatorPubkey}, {@link dustAmount},
     * tapscripts), so inside a rotation window this can report epoch N+1 while the wallet spends
     * on N; the provider's `onServerInfoChanged` closes the window. Pass `{ requireLive: true }`
     * before binding the answer into a covenant to fail closed instead of getting the snapshot.
     *
     * @returns The operator's info
     * @see OperatorInfo
     */
    async getOperatorInfo(opts?: GetOperatorInfoOptions): Promise<OperatorInfo> {
        const { info, source, lastOnlineAt } = await resolveArkInfo(
            this.arkProvider,
            this.walletRepository,
            opts,
        );
        // Track the LATEST resolution, which also makes fail-closed expressible: read, then check.
        this._serverInfoSource = source;
        if (source === "live") {
            this._serverInfoLastOnlineAt = Date.now();
        } else if (lastOnlineAt !== undefined) {
            this._serverInfoLastOnlineAt = lastOnlineAt;
        }
        return info;
    }

    /** @deprecated Use {@link getOperatorInfo}. */
    getArkadeInfo(opts?: GetOperatorInfoOptions): Promise<OperatorInfo> {
        return this.getOperatorInfo(opts);
    }

    /**
     * Chain reads against this wallet's operator for scripts it does not own, bound to the wallet's
     * own (possibly Expo/injected) `indexerProvider`. `getVtxos` normalizes via
     * {@link getNormalizedVtxos}. A bound object, not the provider, so an `IReadonlyWallet`
     * holder gets these two reads and nothing else.
     */
    async getOutputIndexer(): Promise<OutputIndexer> {
        const indexer = this.indexerProvider;
        return {
            getVtxos: (opts) => getNormalizedVtxos(indexer, opts),
            getVirtualTxs: (txids, opts) => indexer.getVirtualTxs(txids, opts),
        };
    }

    /** @deprecated Use {@link getOutputIndexer}. */
    getArkadeReader(): Promise<OutputIndexer> {
        return this.getOutputIndexer();
    }

    /**
     * Current boarding tapscript (on-chain onboarding target); changes only when a fresh boarding
     * address is explicitly allocated.
     */
    get boardingTapscript(): DefaultVtxo.Script {
        return this._boardingTapscript;
    }

    /**
     * Fired after boarding rotation, or a new onchain contract such as an executor boarding watch,
     * so a live {@link notifyIncomingFunds} watcher re-subscribes to the fresh address in-session
     * instead of missing deposits until its next re-init.
     */
    private readonly _boardingRotationListeners = new Set<() => void>();

    /** Register a listener invoked synchronously after each boarding rotation. */
    protected onBoardingRotation(listener: () => void): () => void {
        this._boardingRotationListeners.add(listener);
        return () => {
            this._boardingRotationListeners.delete(listener);
        };
    }

    /** A throwing listener is isolated: it can't break the rotation or starve siblings. */
    protected notifyBoardingRotation(): void {
        for (const listener of this._boardingRotationListeners) {
            try {
                listener();
            } catch (e) {
                console.warn("Boarding-rotation listener failed", e);
            }
        }
    }

    /** Shared setup for ReadonlyWallet.create() and Wallet.create(). */
    protected static async setupWalletConfig(config: ReadonlyWalletConfig, pubKey: Uint8Array) {
        if (config.operatorProvider && config.arkProvider) {
            throw new Error("Pass either `operatorProvider` or `arkProvider`, not both");
        }
        // Repository writes are best-effort and only log, so an old JavaScript repository would
        // lose every batch registration in silence.
        const intentRepository = config.storage?.intentRepository;
        if (
            intentRepository &&
            (!intentRepository.saveBatchRegistration || !intentRepository.getBatchRegistrationsPage)
        ) {
            throw new Error(
                "`storage.intentRepository` must have `saveBatchRegistration` and `getBatchRegistrationsPage`",
            );
        }
        const callerProvider = config.operatorProvider ?? config.arkProvider;
        if (
            config.service &&
            (callerProvider || config.indexerProvider || config.onchainProvider)
        ) {
            throw new Error(
                "Pass either `service` or `operatorProvider`/`indexerProvider`/`onchainProvider`, not both",
            );
        }
        const arkProvider =
            callerProvider ||
            new RestOperatorProvider(
                config.service ? resolveOperatorUrl(config.service) : undefined,
            );
        let indexerProvider = config.indexerProvider;
        if (!indexerProvider && !config.service) {
            const derived = extractOperatorProviderUrl(arkProvider);
            // Refuse to pair a caller's own operator provider with the public default: the wallet would
            // read its coins from an endpoint that has never seen them, and report phantom coins and
            // missed receipts rather than an error.
            if (!derived && callerProvider) {
                throw new Error(
                    "indexerProvider is required when operatorProvider is provided without a discoverable serverUrl",
                );
            }
            indexerProvider = new RestIndexerProvider(derived ?? DEFAULT_OPERATOR_URL);
        }

        // Repositories BEFORE the first operator info fetch, so boot can fall back to the cached
        // snapshot when the operator is unreachable.
        const walletRepository =
            config.storage?.walletRepository ?? new IndexedDBWalletRepository();

        const contractRepository =
            config.storage?.contractRepository ?? new IndexedDBContractRepository();

        // Independent of operator info, so its round trip overlaps that one instead of following it.
        const delegatePubKeyPromise = config.delegateProvider
            ?.getDelegateInfo()
            .then((info) => toXOnly(hex.decode(info.pubkey), "delegate key"))
            .catch(() => undefined);

        // The cache is NOT written here but after construction validates the response
        // (saveValidatedArkInfoSnapshot in create()), so a bad live response can't poison it.
        const {
            info,
            source: serverInfoSource,
            lastOnlineAt: serverInfoLastOnlineAt,
        } = await resolveArkInfo(arkProvider, walletRepository);

        // `info` reused, so `getInfo` is fetched once and the network gate also applies to a cached
        // snapshot (the operator's last answer). The emulator it resolves is unused here.
        const resolvedService = config.service
            ? await resolveOperator(config.service, { arkProvider, info })
            : undefined;
        if (!indexerProvider) {
            if (!resolvedService) throw new Error("indexerProvider is unresolved");
            indexerProvider = resolvedService.indexerProvider;
        }

        const network = networkFromOperatorInfo(info);

        // Identity/operator network mismatch means wrong derivation path → wrong keys → fund loss.
        if ("descriptor" in config.identity) {
            const descriptor = config.identity.descriptor as string;
            const identityIsMainnet = !descriptor.includes("tpub");
            const serverIsMainnet = info.network === "bitcoin";
            if (identityIsMainnet && !serverIsMainnet) {
                throw new Error(
                    `Network mismatch: identity uses mainnet derivation (coin type 0) ` +
                        `but the operator is on ${info.network}. ` +
                        `Create identity with { isMainnet: false } to use testnet derivation.`,
                );
            }
            if (!identityIsMainnet && serverIsMainnet) {
                throw new Error(
                    `Network mismatch: identity uses testnet derivation (coin type 1) ` +
                        `but the operator is on mainnet. ` +
                        `Create identity with { isMainnet: true } or omit isMainnet (defaults to mainnet).`,
                );
            }
        }

        const onchainProvider =
            typeof config.onchainProvider === "function"
                ? config.onchainProvider(info.network as NetworkName)
                : config.onchainProvider || defaultOnchainProvider(info.network as NetworkName);

        if (config.exitTimelock) {
            const { value, type } = config.exitTimelock;
            if ((value < 512n && type !== "blocks") || (value >= 512n && type !== "seconds")) {
                throw new Error("invalid exitTimelock");
            }
        }

        const arkdExitTimelock = toTimelock(info.unilateralExitDelay);

        const exitTimelock: RelativeTimelock = config.exitTimelock ?? arkdExitTimelock;

        const walletContractTimelocks = config.exitTimelock
            ? [exitTimelock]
            : dedupeTimelocks([
                  arkdExitTimelock,
                  ...(info.network === "bitcoin"
                      ? [toTimelock(MAINNET_UNILATERAL_EXIT_DELAY)]
                      : []),
              ]);

        if (config.boardingTimelock) {
            const { value, type } = config.boardingTimelock;
            if ((value < 512n && type !== "blocks") || (value >= 512n && type !== "seconds")) {
                throw new Error("invalid boardingTimelock");
            }
        }

        const boardingTimelock: RelativeTimelock =
            config.boardingTimelock ?? toTimelock(info.boardingExitDelay);

        const serverPubKey = toXOnly(hex.decode(info.signerPubkey), "operator signer key");

        const delegatePubKey = await delegatePubKeyPromise;

        const offchainOptions = {
            pubKey,
            serverPubKey,
            csvTimelock: exitTimelock,
        };
        const offchainTapscript = !delegatePubKey
            ? new DefaultVtxo.Script(offchainOptions)
            : new DelegateVtxo.Script({ ...offchainOptions, delegatePubKey });
        // Via the `boarding` handler so this matches the `boarding` contract the contract manager
        // later persists from the same params.
        const boardingTapscript = BoardingContractHandler.createScript({
            pubKey: hex.encode(pubKey),
            serverPubKey: hex.encode(serverPubKey),
            csvTimelock: timelockToSequence(boardingTimelock).toString(),
        });

        return {
            arkProvider,
            indexerProvider,
            onchainProvider,
            network,
            networkName: info.network as NetworkName,
            serverPubKey,
            offchainTapscript,
            boardingTapscript,
            dustAmount: info.dust,
            walletRepository,
            contractRepository,
            info,
            serverInfoSource,
            serverInfoLastOnlineAt,
            delegateProvider: config.delegateProvider,
            executorProvider: config.executorProvider,
            walletContractTimelocks,
        };
    }

    /**
     * Create a readonly wallet for querying balances, addresses, and history.
     *
     * @param config - Readonly wallet configuration
     * @returns A readonly wallet instance
     */
    static create<T extends ReadonlyWallet>(
        this: { prototype: T },
        config: ReadonlyWalletConfig,
    ): Promise<T>;
    // Without this overload a subclass could not narrow the return type of its own `create`.
    static create(config: ReadonlyWalletConfig): Promise<ReadonlyWallet>;
    static async create(config: ReadonlyWalletConfig): Promise<ReadonlyWallet> {
        const birthday = config.birthday && birthdaySeconds(config.birthday);
        const pubkey = await config.identity.xOnlyPublicKey();
        if (!pubkey) {
            throw new Error("Invalid configured public key");
        }

        const setup = await ReadonlyWallet.setupWalletConfig(config, pubkey);

        const wallet = new this(
            config.identity,
            setup.network,
            setup.onchainProvider,
            setup.arkProvider,
            setup.indexerProvider,
            setup.serverPubKey,
            setup.offchainTapscript,
            setup.boardingTapscript,
            setup.dustAmount,
            setup.walletRepository,
            setup.contractRepository,
            setup.delegateProvider,
            config.watcherConfig,
            setup.walletContractTimelocks,
            setup.executorProvider,
        );
        wallet.vtxoSyncOverlapMs = config.vtxoSyncOverlapMs;
        wallet.intentRepository = config.storage?.intentRepository;
        wallet.lazyInitialization = config.lazyInitialization ?? false;
        wallet.virtualTxRepository = config.storage?.virtualTxRepository;
        wallet.exitDataCapture = config.storage?.exitDataCapture;
        wallet._serverInfoSource = setup.serverInfoSource;
        // Construction validated the live response (network, signer, address
        // params); only now is it safe to refresh the cached snapshot.
        if (setup.serverInfoSource === "live") {
            const now = Date.now();
            await saveValidatedArkInfoSnapshot(setup.walletRepository, setup.info, now);
            wallet._serverInfoLastOnlineAt = now;
        } else {
            wallet._serverInfoLastOnlineAt = setup.serverInfoLastOnlineAt;
        }
        wallet.refreshDeprecatedSigners(setup.info);
        await wallet.loadBirthday(birthday, pubkey);
        wallet._operatorBoardingTimelock = toTimelock(setup.info.boardingExitDelay);
        return wallet;
    }

    /**
     * Get the pkScript hex for the wallet's primary offchain address.
     * For the full wallet-owned script set registered in ContractManager, use getWalletScripts().
     */
    get defaultContractScript(): string {
        return hex.encode(this.offchainTapscript.pkScript);
    }

    /**
     * Returns the Arkade address to receive at: the delegated twin of the current receive key
     * while its executor renewal watch is live, so the executor renews what lands here while the
     * wallet is offline; the wallet's own address otherwise. See
     * {@link IExecutorManager.registerRenewal}.
     *
     * The answer changes without a receipt when a watch registers or ends, and when the operator
     * signer rotates: see {@link IReadonlyWallet.getAddress} for keeping what holds it bound.
     */
    async getAddress(): Promise<string> {
        // Both read before the first await: a rotation in between must not mix two epochs.
        const serverPubKey = this.operatorPubkey;
        const tapscript = await this.destinationTapscript(serverPubKey);
        return tapscript.address(this.network.hrp, serverPubKey).encode();
    }

    /**
     * Where receives go under `serverPubKey`: the live executor renewal watch of the receive key
     * (the delegated twin), else `own`. With `amount`, a twin the executor cannot renew it at
     * (`maxFee + dust` or less) gives way to `own`. Fail-open: a lookup must not fail a receive.
     *
     * Callers read `own` and `serverPubKey` before their first await, then pass them here.
     */
    protected async destinationTapscript(
        serverPubKey: Bytes,
        own: DefaultVtxo.Script | DelegateVtxo.Script = this.offchainTapscript,
        amount?: bigint,
    ): Promise<DefaultVtxo.Script | DelegateVtxo.Script> {
        try {
            const twin = await receiveTwin(
                (filter) => collectContracts(this.contractRepository, filter),
                hex.encode(own.options.pubKey),
                toXOnlySignerHex(hex.encode(serverPubKey)),
            );
            if (twin && (amount === undefined || this.renews(twin, amount))) return twin.script;
        } catch (e) {
            console.warn("Unable to inspect executor renewal watches", e);
        }
        return own;
    }

    /** Whether the executor can renew `amount` at `watch`: not for `maxFee + dust` or less. */
    protected renews(watch: DelegatedContractWatch, amount: bigint): boolean {
        return amount > BigInt(watch.contract.params.maxFee) + this.dustAmount;
    }

    /**
     * Returns the onchain boarding address used to move funds into Arkade: with an executor
     * configured and a boarding watch registered, the delegated boarding address, whose deposits
     * the executor boards into the wallet's renewal contract while the wallet is offline.
     */
    async getBoardingAddress(): Promise<string> {
        return (
            (await this.delegatedBoardingAddress()) ??
            this.boardingTapscript.onchainAddress(this.network)
        );
    }

    /**
     * The live boarding watch of the displayed boarding key and current operator, see
     * {@link delegatedExecutorContracts}. A rotated key without one shows its own address.
     */
    private async delegatedBoardingAddress(): Promise<string | undefined> {
        if (!this.executorProvider) return undefined;
        const server = toXOnlySignerHex(hex.encode(this._operatorPubkey));
        const displayed = hex.encode(this._boardingTapscript.options.pubKey);
        const live = (await this.delegatedExecutorContracts("boarding")).find(
            (c) => c.live && c.signer === server && c.owner === displayed,
        );
        return live?.script.onchainAddress(this.network);
    }

    /**
     * The executor contracts of this wallet's keys, most recently registered first: the
     * identity's, or one its `signingDescriptor` derives. Read from the contract repository, not
     * the contract manager: a boarding or renewal read must not start its indexer sync. Reads
     * follow registrations made through any wallet front-end.
     */
    protected delegatedExecutorContracts(
        template: ExecutorDefault,
    ): Promise<DelegatedContractWatch[]> {
        return delegatedContracts(
            this.identity,
            (filter) => collectContracts(this.contractRepository, filter),
            template,
        );
    }

    /** Encoded tap trees of the live boarding watches, whose deposits the executor boards. */
    protected async liveDelegatedBoardingTrees(): Promise<Set<string>> {
        return new Set(
            (await this.delegatedExecutorContracts("boarding"))
                .filter((c) => c.live)
                .map((c) => hex.encode(c.script.encode())),
        );
    }

    /**
     * @internal The wallet's own boarding address, never the delegated one: where the boarding
     * sweeps send coins, so a deposit swept off a delegated address does not land on it again.
     */
    ownBoardingAddress(): string {
        return this.boardingTapscript.onchainAddress(this.network);
    }

    /**
     * Return the wallet's combined onchain and offchain balances.
     */
    async getBalance(): Promise<WalletBalance> {
        const [boardingUtxos, snapshot] = await Promise.all([
            this.getBoardingUtxos(),
            // The bucketer drops every spent coin and the gate reads contracts only.
            this.contractSnapshot(undefined, { unspentOnly: true }),
        ]);
        return this.balanceFromSnapshot(boardingUtxos, snapshot);
    }

    /** Cached balance; inspect connection state and boarding.loaded before displaying zeros. */
    async getStoredBalance(): Promise<WalletBalance> {
        const [boardingUtxos, snapshot] = await Promise.all([
            this.getStoredBoardingUtxos(),
            this.contractSnapshotStored(),
        ]);
        const balance = await this.balanceFromSnapshot(boardingUtxos, snapshot);
        balance.boarding.loaded = this.boardingLoaded;
        return balance;
    }

    private async balanceFromSnapshot(
        boardingUtxos: ExtendedCoin[],
        snapshot: ContractWithVtxos[],
    ): Promise<WalletBalance> {
        // Explicit, not the default filter: the default drops unrolled coins,
        // and `computeOffchainBalance` cannot report a bucket it never sees.
        const vtxos = filterSnapshotVtxos(
            snapshot,
            { withRecoverable: true, withUnrolled: true },
            this._pendingSpendOutpoints,
        );

        // `settled`/`preconfirmed`/`total` and the `assets` rollup count every VTXO
        // the wallet owns, including escrowed and intent-locked ones; `available`
        // and `availableAssets` count only what generic spending would pick, so
        // nothing reported as available can be refused by `send`.
        const offchain = computeOffchainBalance(
            vtxos,
            await this.balanceCapabilities(snapshot, vtxos),
        );

        return toWalletBalance(boardingUtxos, offchain);
    }

    /**
     * Return virtual outputs tracked by the wallet, including escrowed, locked and
     * awaiting-recovery funds. Coin selection must use {@link getSpendableVtxos}: feeding this
     * into `settle({ inputs })` or `send({ selectedVtxos })` bypasses the generic-spending gate.
     *
     * @param filter - Optional flags controlling whether recoverable or unrolled VTXOs are included
     */
    async getVtxos(filter?: GetVtxosFilter): Promise<NormalizedExtendedVirtualCoin[]> {
        return filterSnapshotVtxos(
            // Only an unrolled coin is returned spent, so no other read needs spent rows.
            await this.contractSnapshot(undefined, { unspentOnly: !filter?.withUnrolled }),
            filter,
            this._pendingSpendOutpoints,
        );
    }

    /** Cached VTXOs; may be empty before the first sync. Never use for coin selection. */
    async getStoredVtxos(filter?: GetVtxosFilter): Promise<NormalizedExtendedVirtualCoin[]> {
        return filterSnapshotVtxos(
            await this.contractSnapshotStored(),
            filter,
            this._pendingSpendOutpoints,
        );
    }

    /**
     * @internal The stored VTXOs {@link reserveVtxos} holds, minus any being spent: for renewal,
     * which skips them, to report the ones it would have renewed. No sync.
     */
    async getHeldVtxos(): Promise<NormalizedExtendedVirtualCoin[]> {
        if (this._heldOutpoints.size === 0) return [];
        return (await this.getStoredVtxos()).filter((vtxo) =>
            this._heldOutpoints.has(`${vtxo.txid}:${vtxo.vout}`),
        );
    }

    /** @inheritdoc */
    async getSpendableVtxos(
        filter?: GetSpendableVtxosFilter,
    ): Promise<NormalizedExtendedVirtualCoin[]> {
        const snapshot = await this.contractSnapshot(filter, {
            unspentOnly: !filter?.withUnrolled,
        });
        const vtxos = filterSnapshotVtxos(snapshot, filter, this._pendingSpendOutpoints);
        const { gated, pendingRecovery } = this.spendabilityView(snapshot);
        const selectable = vtxos.filter(
            (vtxo) =>
                !isGatedVtxo(vtxo, gated) &&
                !pendingRecovery.has(`${vtxo.txid}:${vtxo.vout}`) &&
                !this._heldOutpoints.has(`${vtxo.txid}:${vtxo.vout}`),
        );
        const locked = await this.lockedOutpoints();
        const unlocked = selectable.filter((coin) => !locked.has(`${coin.txid}:${coin.vout}`));
        // Only coins that will come back: the gate is structural and the scan runs every poll.
        logExcludedVtxos("getSpendableVtxos", vtxos, [
            outpointExclusion(pendingRecovery, PENDING_RECOVERY_REASON),
            outpointExclusion(this._heldOutpoints, "is held by reserveVtxos"),
            outpointExclusion(
                omittedOutpoints(selectable, unlocked),
                "is locked by an in-flight settlement intent",
            ),
        ]);
        return unlocked;
    }

    /**
     * Debug-log any explicit input generic selection would have excluded. Explicit-input APIs stay
     * ungated on purpose (naming an outpoint *is* the intent, and is how an escrowed deposit is
     * recovered), so this only makes the crossing visible — notably
     * `settle({ inputs: await wallet.getVtxos() })`. Never throws. Public for worker and plugins.
     */
    async logUngatedInputs(
        source: string,
        inputs: readonly { txid: string; vout: number; script?: string }[],
    ): Promise<void> {
        try {
            // Pure repository reads so this can't slow or fail a spend (hence not
            // `spendabilityView`, whose snapshot syncs).
            const manager = await this.getContractManager();
            const contracts = await manager.getContracts();
            const locked = await this.lockedOutpoints();
            logExcludedVtxos(source, inputs, [
                gateExclusion(gatedContracts(contracts)),
                this.expiredSignerExclusion(contracts),
                outpointExclusion(locked, "is locked by an in-flight settlement intent"),
            ]);
        } catch {
            // diagnostics only
        }
    }

    /**
     * Past-cutoff-signer contracts as a script-level exclusion: the `pendingRecovery` answer for a
     * caller-supplied input without a synced snapshot (a swept outpoint is unspendable anyway).
     */
    private expiredSignerExclusion(contracts: readonly Contract[]): VtxoExclusion {
        if (this._deprecatedSigners.size === 0) return () => undefined;
        const signerSet = {
            active: toXOnlySignerHex(hex.encode(this.offchainTapscript.options.serverPubKey)),
            deprecated: this._deprecatedSigners,
        };
        const expired = new Set(
            contracts
                .filter((contract) => {
                    const serverPubKey = contract.params.serverPubKey;
                    if (typeof serverPubKey !== "string") return false;
                    try {
                        return (
                            classifyAgainstSignerSet(serverPubKey, signerSet).status === "EXPIRED"
                        );
                    } catch {
                        // One malformed row must not suppress every other input's diagnostics.
                        return false;
                    }
                })
                .map((contract) => contract.script),
        );
        return (vtxo) =>
            vtxo.script !== undefined && expired.has(vtxo.script)
                ? PENDING_RECOVERY_REASON
                : undefined;
    }

    /** Spending must stop when persisted ownership cannot be read. */
    protected async lockedOutpoints(): Promise<Set<string>> {
        if (!this.intentRepository) return new Set();
        const locked = await this.intentRepository.getLockedVtxoOutpoints();
        return new Set(locked.map((o) => `${o.txid}:${o.vout}`));
    }

    /**
     * One contract+VTXO read (which may sync against the indexer). Callers needing several views
     * derive them all from one snapshot so they answer about the same instant.
     */
    protected async contractSnapshot(
        filter?: GetSpendableVtxosFilter,
        options?: { unspentOnly?: boolean },
    ): Promise<ContractWithVtxos[]> {
        const contractManager = await this.getContractManager();
        const scope: GetContractsFilter | undefined = filter?.watchedOnly
            ? { watch: ["watched", "awaiting-funds"] }
            : undefined;
        let query = scope;
        if (filter?.genericallySpendableOnly) {
            const scripts = (await contractManager.getContracts(scope))
                .filter(isContractGenericallySpendable)
                .map((contract) => contract.script);
            if (scripts.length === 0) {
                if (filter.requireSynced) {
                    throw new Error("No generically spendable contracts to sync");
                }
                return [];
            }
            query = { ...scope, script: scripts };
        }
        return offchainSnapshot(
            await contractManager.getContractsWithVtxos(query, undefined, {
                maxSyncAgeMs: filter?.maxSyncAgeMs,
                unspentOnly: options?.unspentOnly,
                requireSynced: filter?.requireSynced,
            }),
        );
    }

    protected async contractSnapshotStored(): Promise<ContractWithVtxos[]> {
        const contractManager = await this.getContractManager();
        return offchainSnapshot(await contractManager.getStoredContractsWithVtxos());
    }

    /**
     * The two exclusion sets the gate is made of, derived from one snapshot so
     * {@link getSpendableVtxos} and the balance answer about the same instant.
     */
    private spendabilityView(snapshot: readonly ContractWithVtxos[]): {
        gated: GatedContracts;
        pendingRecovery: ReadonlySet<string>;
    } {
        return {
            gated: gatedFrom(snapshot),
            pendingRecovery: this.selectPendingRecovery(snapshot),
        };
    }

    /** The capability probes {@link computeOffchainBalance} needs, over one snapshot. */
    private async balanceCapabilities(
        snapshot: readonly ContractWithVtxos[],
        vtxos: readonly NormalizedExtendedVirtualCoin[],
    ): Promise<BalanceCapabilities> {
        const { gated, pendingRecovery } = this.spendabilityView(snapshot);
        // Offline-first and fails open — see {@link spendableVtxosExcludingLocked}.
        const unlocked = new Set(
            (await spendableVtxosExcludingLocked([...vtxos], this.intentRepository)).map(
                (vtxo) => `${vtxo.txid}:${vtxo.vout}`,
            ),
        );
        return {
            now: { timestamp: new Date() },
            isPendingRecovery: (vtxo) => pendingRecovery.has(`${vtxo.txid}:${vtxo.vout}`),
            isGenericallySpendable: (vtxo) => !isGatedVtxo(vtxo, gated),
            isUnlocked: (vtxo) => unlocked.has(`${vtxo.txid}:${vtxo.vout}`),
            isReserved: (vtxo) => this._heldOutpoints.has(`${vtxo.txid}:${vtxo.vout}`),
            dustCarrier: getDustAmount(this),
        };
    }

    /**
     * Outpoints of not-yet-swept VTXOs whose deprecated signer is past its cutoff (EXPIRED) —
     * unspendable until they recover; excluded by {@link getBalance} and {@link getSpendableVtxos}.
     * Takes a fresh (syncing) snapshot; callers that hold one or must not sync use
     * {@link pendingRecoveryOutpointsIn}.
     */
    async pendingRecoveryOutpoints(): Promise<Set<string>> {
        if (this._deprecatedSigners.size === 0) return new Set();
        return this.selectPendingRecovery(await this.contractSnapshot());
    }

    /** {@link pendingRecoveryOutpoints} over a caller-held snapshot; no I/O of its own. */
    pendingRecoveryOutpointsIn(snapshot: PendingRecoverySnapshot): Set<string> {
        return this.selectPendingRecovery(snapshot);
    }

    private selectPendingRecovery(snapshot: PendingRecoverySnapshot): Set<string> {
        if (this._deprecatedSigners.size === 0) return new Set();
        return selectPendingRecoveryOutpoints(snapshot, {
            active: toXOnlySignerHex(hex.encode(this.offchainTapscript.options.serverPubKey)),
            deprecated: this._deprecatedSigners,
        });
    }

    /**
     * Return wallet transaction history derived from Arkade state and boarding transactions.
     */
    async getTransactionHistory(): Promise<ArkTransaction[]> {
        const [fullSnapshot, { boardingTxs, commitmentsToIgnore }] = await Promise.all([
            this.contractSnapshot(),
            this.getBoardingTxs(),
        ]);
        // Recovery-only coins are escrowed for their own isolated settlement, as in the balance.
        // Counting them here would show swept voucher coins as received before any sats arrive,
        // and hide the settlement that recovers them behind a refresh-shaped net of zero.
        const snapshot = fullSnapshot.filter(({ contract }) => !isRecoveryOnlyContract(contract));
        const allVtxos = snapshot.flatMap((_) => _.vtxos);

        // Best-effort: a retryable indexer failure yields a partial map, not a
        // failed read; terminal failures still propagate.
        const resolveTxCreatedAt = (txids: string[]) =>
            fetchVtxoCreatedAtByTxid(this.indexerProvider, txids);

        // Gate from the same snapshot; see `buildTransactionHistory`'s `gatedScripts` for why.
        return buildTransactionHistory(
            allVtxos,
            boardingTxs,
            commitmentsToIgnore,
            resolveTxCreatedAt,
            gatedFrom(snapshot),
        );
    }

    /**
     * Wallet history grouped by registered activity resolvers. With no resolver match,
     * rows bucket by transaction key so send/change pairs stay together.
     */
    async getActivityHistory(): Promise<Activity[]> {
        return buildActivities(await this.getTransactionHistory(), this.activity.all());
    }

    /**
     * Clear the global VTXO sync cursor, forcing a full re-bootstrap on next sync.
     * Useful for recovery after indexer reprocessing or debugging.
     */
    async clearSyncCursor(): Promise<void> {
        await clearSyncCursor(this.walletRepository);
    }

    /**
     * Wipe all locally persisted wallet data (VTXOs, UTXOs, history, sync
     * cursor, contracts, intents). Create a fresh wallet instance afterward.
     * Intents are kept while any may still be held by arkd, so a later
     * reconciliation can release them with their stored proofs.
     */
    async clear(): Promise<void> {
        try {
            await this.dispose();
        } finally {
            await Promise.all([
                this.walletRepository.clear(),
                this.contractRepository.clear(),
                this.clearIntents(),
            ]);
        }
    }

    private async clearIntents(): Promise<void> {
        const intentRepository = this.intentRepository;
        if (!intentRepository) return;
        const released = await releaseIntents({
            ...this.intentReconciliationConfig(),
            intentRepository,
        });
        if (released) {
            await intentRepository.clear();
        } else {
            console.warn("clear: kept intents that could not be released from the server");
        }
    }
    /**
     * On-chain (P2TR) addresses of every boarding tapscript this wallet uses, current plus
     * historical rotated, so deposits at old addresses still surface; {@link getBoardingAddress}
     * stays single-valued.
     */
    async getBoardingAddresses(): Promise<string[]> {
        const tapscripts = await this.getBoardingTapscripts(this.watchedBoardingSigners());
        return tapscripts.map((t) => t.onchainAddress(this.network));
    }

    /** Transaction history across the wallet's boarding addresses (current + historical). */
    async getBoardingTxs(): Promise<{
        boardingTxs: ArkTransaction[];
        commitmentsToIgnore: Set<string>;
    }> {
        const utxos: NormalizedVirtualCoin[] = [];
        const commitmentsToIgnore = new Set<string>();
        const tapscripts = await this.getBoardingTapscripts(this.watchedBoardingSigners());
        const exits = await this.unrolledExitOutpoints(tapscripts);

        // One in-flight promise per provider call. A sequential cache never overlapped the
        // round trips, and two outputs of one tx would each refetch `/outspends`.
        const getOne = this.onchainProvider.getTxOutspend?.bind(this.onchainProvider);
        const listInflight = new Map<
            string,
            ReturnType<typeof this.onchainProvider.getTxOutspends>
        >();
        const oneInflight = new Map<string, Promise<{ spent: boolean; txid?: string }>>();
        const outspendOf = (txid: string, index: number) => {
            if (getOne) {
                const key = `${txid}:${index}`;
                let pending = oneInflight.get(key);
                if (!pending) {
                    pending = getOne(txid, index);
                    oneInflight.set(key, pending);
                }
                return pending;
            }
            let pending = listInflight.get(txid);
            if (!pending) {
                pending = this.onchainProvider.getTxOutspends(txid);
                listInflight.set(txid, pending);
            }
            return pending.then((statuses) => statuses[index]);
        };

        // Address histories are independent. Merge in tapscript order so a wallet with several
        // boarding addresses still reports them in the same order as a sequential scan, and so
        // the first address's failure is still the one thrown.
        const historyResults = await Promise.allSettled(
            tapscripts.map(async (tapscript) => {
                const boardingAddress = tapscript.onchainAddress(this.network);
                return {
                    boardingAddress,
                    scriptHex: hex.encode(tapscript.pkScript),
                    txs: await this.onchainProvider.getTransactions(boardingAddress),
                };
            }),
        );
        const histories = historyResults.map((result) => {
            if (result.status === "rejected") throw result.reason;
            return result.value;
        });

        const outputs: {
            txid: string;
            vout: number;
            value: number;
            confirmed: boolean;
            blockTime: number;
            scriptHex: string;
            commitmentFromVin: string | undefined;
            spentStatus: Promise<{ spent: boolean; txid?: string } | undefined>;
        }[] = [];
        for (const { boardingAddress, scriptHex, txs } of histories) {
            // Spender (commitment) txid from this address history's vins. It is the primary
            // source: the explorer is asked only for outputs no listed tx spends. It is also
            // what recovers the spender where `/outspends` answers `{spent:true}` WITHOUT the
            // txid (e.g. mempool.arkade.sh), which would double-count the resulting VTXO as a
            // phantom receive.
            const commitmentByOutpoint = new Map<string, string>();
            for (const tx of txs) {
                for (const input of tx.vin ?? []) {
                    commitmentByOutpoint.set(`${input.txid}:${input.vout}`, tx.txid);
                }
            }

            for (const tx of txs) {
                for (let i = 0; i < tx.vout.length; i++) {
                    const vout = tx.vout[i];
                    if (vout.scriptpubkey_address !== boardingAddress) continue;
                    if (exits.has(`${tx.txid}:${i}`)) continue;
                    const commitmentFromVin = commitmentByOutpoint.get(`${tx.txid}:${i}`);
                    outputs.push({
                        txid: tx.txid,
                        vout: i,
                        value: vout.value,
                        confirmed: tx.status.confirmed,
                        blockTime: tx.status.block_time,
                        scriptHex,
                        commitmentFromVin,
                        // The address history already names the spender; the explorer would
                        // repeat it.
                        spentStatus: commitmentFromVin
                            ? Promise.resolve(undefined)
                            : outspendOf(tx.txid, i),
                    });
                }
            }
        }

        const spentResults = await Promise.allSettled(outputs.map((output) => output.spentStatus));
        for (const [i, output] of outputs.entries()) {
            const spentResult = spentResults[i];
            if (spentResult.status === "rejected") throw spentResult.reason;
            const spentStatus = spentResult.value;
            // `||` (not `??`): the request runs only when the vin lookup found nothing, and
            // `||` turns the electrum provider's `txid: ""` sentinel for an unspent output into
            // `undefined`. With `??` every unspent electrum output would count as spent.
            const commitmentTxid = spentStatus?.txid || output.commitmentFromVin;
            const spent = Boolean(spentStatus?.spent) || commitmentTxid !== undefined;

            if (spent && commitmentTxid) {
                commitmentsToIgnore.add(commitmentTxid);
            }

            const boardingFacts = {
                isSpent: spent,
                isSwept: false,
                isPreconfirmed: false,
                commitmentTxIds: spent && commitmentTxid ? [commitmentTxid] : [],
            };
            utxos.push({
                txid: output.txid,
                vout: output.vout,
                value: output.value,
                status: {
                    confirmed: output.confirmed,
                    block_time: output.blockTime,
                },
                isUnrolled: true,
                ...boardingFacts,
                spentBy: "",
                createdAt: output.confirmed ? new Date(output.blockTime * 1000) : new Date(0),
                script: output.scriptHex,
            });
        }

        const unconfirmedTxs: ArkTransaction[] = [];
        const confirmedTxs: ArkTransaction[] = [];

        for (const utxo of utxos) {
            const tx: ArkTransaction = {
                key: {
                    boardingTxid: utxo.txid,
                    commitmentTxid: utxo.commitmentTxIds[0] ?? "",
                    arkTxid: "",
                },
                amount: utxo.value,
                type: TxType.TxReceived,
                settled: utxo.isSpent,
                createdAt: utxo.status.block_time
                    ? new Date(utxo.status.block_time * 1000).getTime()
                    : 0,
            };

            if (!utxo.status.block_time) {
                unconfirmedTxs.push(tx);
            } else {
                confirmedTxs.push(tx);
            }
        }

        return {
            boardingTxs: [...unconfirmedTxs, ...confirmedTxs],
            commitmentsToIgnore,
        };
    }

    /**
     * Every boarding tapscript whose UTXOs belong to this wallet (rotation spreads them over
     * several addresses), deduplicated by scriptPubKey. Includes `default` rows that a boarding
     * script coalesced onto (scope `both`), at their own historical delay.
     *
     * @param allowedSigners - x-only operator keys whose persisted boarding rows are included;
     *   defaults to the current signer (the foreign-ASP guard). Migration widens it to old signers.
     *   The baseline and current display tapscript are included regardless.
     */
    protected async getBoardingTapscripts(
        allowedSigners?: Set<string>,
    ): Promise<DefaultVtxo.Script[]> {
        const byScript = new Map<string, DefaultVtxo.Script>();
        const add = (s: DefaultVtxo.Script) => byScript.set(hex.encode(s.pkScript), s);

        const currentServerPubKey = this.boardingTapscript.options.serverPubKey;
        const currentServerSigner = toXOnlySignerHex(hex.encode(currentServerPubKey));
        const signers = new Set([currentServerSigner, ...(allowedSigners ?? [])]);
        const boardingCsv =
            this.boardingTapscript.options.csvTimelock ?? DefaultVtxo.Script.DEFAULT_TIMELOCK;
        // Index-0 baseline boarding (identity x-only key) is in scope for every queried signer.
        const baselinePubkey = await this.identity.xOnlyPublicKey();
        for (const signer of signers) {
            add(
                new DefaultVtxo.Script({
                    pubKey: baselinePubkey,
                    serverPubKey: hex.decode(signer),
                    csvTimelock: boardingCsv,
                }),
            );
        }
        // Current display boarding tapscript (may be a rotated index).
        add(this.boardingTapscript);
        // A boarding script that coalesced onto a `default` row widens it to `both`: that row is a
        // boarding address at its own historical delay, for any signer and key. Rows from before
        // widening carry no marker, so only the baseline key under a deprecated signer is read.
        const baselinePubkeyHex = toXOnlySignerHex(hex.encode(baselinePubkey));
        const allowed = signers;
        const boardingContracts = await collectContracts(this.contractRepository, {
            type: ["boarding", "default"],
        });
        for (const c of boardingContracts) {
            try {
                // Only allowed servers, else a previous ASP's row emits a spurious script and
                // wasted provider calls on every read. Both sides x-only, so compressed keys match.
                const serverSigner = toXOnlySignerHex(c.params.serverPubKey);
                if (!allowed.has(serverSigner)) continue;
                if (
                    c.type === "default" &&
                    scopeOf(c) !== "both" &&
                    (serverSigner === currentServerSigner ||
                        toXOnlySignerHex(c.params.pubKey) !== baselinePubkeyHex)
                ) {
                    continue;
                }
                add(
                    c.type === "default"
                        ? DefaultContractHandler.createScript(c.params)
                        : BoardingContractHandler.createScript(c.params),
                );
            } catch (e) {
                // Skip a malformed row rather than abort fund discovery, but
                // surface it so repo corruption is detectable.
                console.warn("Skipping malformed boarding contract", c.script, e);
            }
        }
        // Deposits at the executor's boarding addresses are the wallet's until boarded: shown, and
        // exited through the owner's leaf if the executor never boards them.
        for (const c of await this.delegatedExecutorContracts("boarding")) {
            if (allowed.has(c.signer)) add(c.script);
        }
        return [...byScript.values()];
    }

    /**
     * Fetch and cache onchain inputs (UTXOs) received at the boarding addresses
     * of the given signer set, grouped per boarding address so the caller keeps
     * the address↔signer association that {@link ExtendedCoin} cannot carry
     * (it retains only the encoded leaves/tapTree the spend needs, not the
     * `DefaultVtxo.Script` and its `serverPubKey`/CSV delay).
     *
     * Per group: `getCoins` (a failure throws), then `ContractManager.syncOnchain`,
     * then the fetched coins minus stored-spent outpoints → {@link extendCoinWithTapscript}.
     * It does not call `getInfo()`; the caller supplies the allowed signer set.
     *
     * @param allowedSigners - x-only-hex operator keys whose boarding addresses to
     *   fetch (passed through to {@link getBoardingTapscripts}).
     * @param skipFailedSigners - x-only-hex server keys whose address lookups may fail: that
     *   address is left out of the result and its cache untouched, instead of failing the whole
     *   fetch. A lookup under any other signer still rejects.
     */
    async getBoardingUtxosForSigners(
        allowedSigners: Set<string>,
        skipFailedSigners?: ReadonlySet<string>,
    ): Promise<BoardingUtxoGroup[]> {
        // Before the fetch: a clear() landing during it disposes this manager, so its sync writes
        // nothing, where resolving it afterwards would build a new one on the wiped repositories.
        const manager = await this.getContractManager();
        const candidates = await this.getBoardingTapscripts(allowedSigners);
        const results = await Promise.all(
            candidates.map((t) => this.fetchBoardingCoins(t, skipFailedSigners)),
        );
        // A skipped address is left out entirely, so its stored state is untouched.
        const tapscripts = candidates.filter((_, i) => results[i] !== undefined);
        const fetched = results.filter((coins) => coins !== undefined);
        const scripts = tapscripts.map((t) => hex.encode(t.pkScript));
        try {
            await manager.syncOnchain(scripts, new Map(scripts.map((s, i) => [s, fetched[i]])));
        } catch (e) {
            console.warn("Onchain boarding sync failed; using fetched coins", e);
        }
        const contracts = new Map(
            (await collectContracts(this.contractRepository, { script: scripts })).map((c) => [
                c.script,
                c,
            ]),
        );
        return Promise.all(
            tapscripts.map(async (tapscript, i) => {
                const contract = contracts.get(scripts[i]);
                // The fetch is the coin list; stored rows only veto spent (incl. pending) outpoints,
                // and an unrolled VTXO: a unilateral exit lands on its own address, which a `both`
                // row shares with boarding, and re-boarding it would undo the exit.
                const spent = new Set(
                    contract
                        ? (await getVtxosForContract(this.walletRepository, contract))
                              .filter((v) => isVtxoSpent(v) || isUnrolledExit(v))
                              .map(vtxoOutpoint)
                        : [],
                );
                const utxos = fetched[i]
                    .filter((c) => !spent.has(vtxoOutpoint(c)))
                    .map((utxo) => extendCoinWithTapscript(tapscript, utxo));
                return {
                    tapscript,
                    // x-only regardless of how the tapscript's key was stored.
                    serverPubKey: toXOnlySignerHex(hex.encode(tapscript.options.serverPubKey)),
                    // Per-row CSV delay decoded from THIS tapscript's exit leaf —
                    // not the wallet's current boarding timelock, which a signer
                    // rotation may have changed.
                    csvTimelock: CSVMultisigTapscript.decode(hex.decode(tapscript.exitScript))
                        .params.timelock,
                    coins: utxos,
                };
            }),
        );
    }

    /** Outpoints of VTXOs unrolled onto these addresses, which history must not read as deposits. */
    private async unrolledExitOutpoints(tapscripts: DefaultVtxo.Script[]): Promise<Set<string>> {
        const contracts = await collectContracts(this.contractRepository, {
            script: tapscripts.map((t) => hex.encode(t.pkScript)),
        });
        const vtxos = await Promise.all(
            contracts.map((c) => getVtxosForContract(this.walletRepository, c)),
        );
        return new Set(vtxos.flat().filter(isUnrolledExit).map(vtxoOutpoint));
    }

    /** `undefined` when a lookup under one of `skipFailedSigners` failed or timed out. */
    private async fetchBoardingCoins(
        tapscript: DefaultVtxo.Script,
        skipFailedSigners?: ReadonlySet<string>,
    ): Promise<Coin[] | undefined> {
        const address = tapscript.onchainAddress(this.network);
        const serverPubKey = toXOnlySignerHex(hex.encode(tapscript.options.serverPubKey));
        if (!skipFailedSigners?.has(serverPubKey)) return this.onchainProvider.getCoins(address);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            return await Promise.race([
                this.onchainProvider.getCoins(address),
                new Promise<never>((_, reject) => {
                    timer = setTimeout(
                        () =>
                            reject(
                                new Error(
                                    `Boarding address lookup timed out after ${READ_TIMEOUT_MS}ms`,
                                ),
                            ),
                        READ_TIMEOUT_MS,
                    );
                }),
            ]);
        } catch (e) {
            console.warn(`Skipping boarding address ${address}: lookup failed`, e);
            return undefined;
        } finally {
            if (timer !== undefined) clearTimeout(timer);
        }
    }

    /**
     * Fetch and cache boarding UTXOs at current and historical boarding addresses, each annotated
     * with its own address's tapscript so spends use the right per-index leaves. Current-signer
     * only: old-signer inputs would make a plain `settle()` the operator must reject, so their
     * recovery goes through the deprecated-signer migration API.
     */
    async getBoardingUtxos(): Promise<ExtendedCoin[]> {
        return (await this.currentSignerBoardingGroups()).flatMap((g) => g.coins);
    }

    private async currentSignerBoardingGroups(): Promise<BoardingUtxoGroup[]> {
        const currentOnly = new Set([
            toXOnlySignerHex(hex.encode(this.boardingTapscript.options.serverPubKey)),
        ]);
        const groups = await this.getBoardingUtxosForSigners(currentOnly);
        this.boardingLoaded = true;
        return groups;
    }

    /**
     * Whether a boarding address's exit delay is shorter than the operator's current one. A
     * delay of the other unit counts as short: it cannot be compared, and a wrong guess here
     * fails every settle that includes the coin, where the sweep still recovers it.
     */
    private hasShortDelay(csv: RelativeTimelock): boolean {
        const current =
            this._operatorBoardingTimelock ??
            this.boardingTapscript.options.csvTimelock ??
            DefaultVtxo.Script.DEFAULT_TIMELOCK;
        return csv.type !== current.type || csv.value < current.value;
    }

    /**
     * @internal {@link getBoardingUtxos} minus those an in-flight settle is spending, an
     * unresolved intent locks, a live executor watch leaves to the executor or an exit delay
     * below the operator's current one makes unsettleable, for SDK picks. `getBoardingUtxos`
     * still lists them: callers that mirror it (the worker's cache and broadcasts, balances) must
     * not see a settle's inputs vanish, and then stay gone if it fails.
     */
    async getSelectableBoardingUtxos(): Promise<ExtendedCoin[]> {
        const [groups, locked, delegated] = await Promise.all([
            this.currentSignerBoardingGroups(),
            this.lockedOutpoints(),
            this.liveDelegatedBoardingTrees(),
        ]);
        const utxos = groups
            .filter((g) => !this.hasShortDelay(g.csvTimelock))
            .flatMap((g) => g.coins);
        return excludeUnselectable(
            delegated.size === 0
                ? utxos
                : utxos.filter((u) => !delegated.has(hex.encode(u.tapTree))),
            this._pendingSpendOutpoints,
            locked,
        );
    }

    /**
     * @internal {@link getSelectableBoardingUtxos} for every boarding address history shows,
     * current and deprecated signers, grouped by signer. The periodic settle takes the current
     * signer's groups except `delegated` and `shortDelay` ones; the boarding sweep takes them all: a unilateral
     * exit needs no operator, so it recovers coins that `settle` must not take.
     */
    async getSelectableBoardingUtxoGroups(): Promise<BoardingUtxoGroup[]> {
        // A deprecated signer's address is recovery-only, so a failed lookup waits for the next
        // poll rather than aborting the settle and renewal that share it.
        const [groups, locked, delegated] = await Promise.all([
            this.getBoardingUtxosForSigners(
                this.watchedBoardingSigners(),
                new Set(this._deprecatedSigners.keys()),
            ),
            this.lockedOutpoints(),
            this.liveDelegatedBoardingTrees(),
        ]);
        // A superset of what `getBoardingUtxos` fetches, so the balance flag stays accurate.
        this.boardingLoaded = true;
        return groups.map((group) => ({
            ...group,
            coins: excludeUnselectable(group.coins, this._pendingSpendOutpoints, locked),
            ...(delegated.size > 0 && delegated.has(hex.encode(group.tapscript.encode()))
                ? { delegated: true as const }
                : {}),
            ...(this.hasShortDelay(group.csvTimelock) ? { shortDelay: true as const } : {}),
        }));
    }

    /** Boarding coins from the store, no network call; pending and confirmed spends excluded. */
    async getStoredBoardingUtxos(): Promise<ExtendedCoin[]> {
        const currentOnly = new Set([
            toXOnlySignerHex(hex.encode(this.boardingTapscript.options.serverPubKey)),
        ]);
        const tapscripts = await this.getBoardingTapscripts(currentOnly);
        const scripts = tapscripts.map((t) => hex.encode(t.pkScript));
        const contracts = new Map(
            (await collectContracts(this.contractRepository, { script: scripts })).map((c) => [
                c.script,
                c,
            ]),
        );
        const perScript = await Promise.all(
            tapscripts.map(async (tapscript, i) => {
                const contract = contracts.get(scripts[i]);
                if (!contract) return [];
                const rows = await getVtxosForContract(this.walletRepository, contract, {
                    unspentOnly: true,
                });
                return onchainRows(contract, rows).map((v) =>
                    extendCoinWithTapscript(tapscript, v),
                );
            }),
        );
        return perScript.flat();
    }

    /**
     * Subscribe to onchain and offchain notifications for newly received funds.
     *
     * The onchain watcher tracks every boarding address (current + historical) and re-subscribes
     * automatically when boarding rotates after subscribing, so deposits to a fresh address fire
     * within the same session.
     *
     * @param eventCallback - Callback invoked when matching funds are detected
     * @returns A function that stops the subscriptions
     */
    async notifyIncomingFunds(eventCallback: (coins: IncomingFunds) => void): Promise<() => void> {
        const cm = this.indexerProvider ? await this.getContractManager() : undefined;
        const arkAddress = await this.getAddress();

        let onchainStopFunc: (() => void) | undefined;
        let indexerStopFunc: (() => void) | undefined;
        let boardingRotationStopFunc: (() => void) | undefined;
        let stopped = false;
        let watchedSet: string | undefined;

        // (Re)subscribe to the CURRENT boarding-address set, serialized on one chain so a burst of
        // rotations can't interleave teardown/setup and leak a watcher.
        let onchainChain: Promise<void> = Promise.resolve();
        const subscribeOnchain = (): Promise<void> => {
            onchainChain = onchainChain
                .then(async () => {
                    if (stopped || !this.onchainProvider) return;

                    const boardingAddresses = await this.getBoardingAddresses();
                    if (boardingAddresses.length === 0) return;
                    const boardingAddressSet = new Set(boardingAddresses);
                    // a rotation is announced twice: by the contract it saves, then the wallet
                    const setKey = [...boardingAddressSet].sort().join(",");
                    if (setKey === watchedSet) return;

                    // Subscribe-then-swap: a throw leaves the old watcher live (stale set, not
                    // none), and there's no blind window where a deposit could be seeded as
                    // "already known" and never reported. A just-derived address can't have
                    // prior funds, so no reconciliation fetch is needed.
                    const previousStop = onchainStopFunc;
                    const stop = await this.onchainProvider.watchAddresses(
                        boardingAddresses,
                        (txs) => {
                            // Per matching vout, not first match per tx: one tx can pay
                            // several of our boarding addresses.
                            const coins: Coin[] = txs.flatMap((tx) => {
                                const { txid, status } = tx;
                                const matched: Coin[] = [];
                                tx.vout.forEach((v: any, vout: number) => {
                                    if (boardingAddressSet.has(v.scriptpubkey_address)) {
                                        matched.push({
                                            txid,
                                            vout,
                                            value: Number(v.value),
                                            status,
                                        });
                                    }
                                });
                                return matched;
                            });

                            eventCallback({
                                type: "utxo",
                                coins,
                            });
                        },
                    );

                    // `stopFunc` ran during the await and already stopped the previous watcher;
                    // only the fresh one needs tearing down.
                    if (stopped) {
                        stop();
                        return;
                    }

                    // Brief overlap is fine: at worst a duplicate notification, never a miss.
                    onchainStopFunc = stop;
                    watchedSet = setKey;
                    previousStop?.();
                })
                .catch((e) => {
                    console.warn("Failed to (re)subscribe boarding-funds watcher", e);
                });
            return onchainChain;
        };

        // Registered BEFORE the initial subscribe so a rotation landing during setup still queues
        // a re-subscribe instead of leaving the watcher on the stale set.
        boardingRotationStopFunc = this.onBoardingRotation(() => {
            void subscribeOnchain();
        });

        await subscribeOnchain();

        if (cm && arkAddress) {
            // Share the ContractWatcher's single subscription instead of
            // opening a second SSE stream.
            // Serialized: parallel `annotateVtxos` could deliver e.g. `vtxo_spent` before its
            // matching `vtxo_received`.
            let annotationQueue: Promise<void> = Promise.resolve();

            indexerStopFunc = cm.onContractEvent((event) => {
                if (!isContractVtxoEvent(event)) {
                    return;
                }
                if (!WALLET_CONTRACT_TYPES.includes(event.contract.type)) {
                    return;
                }
                // its coins are UTXOs, reported by the boarding watcher above
                if (scopeOf(event.contract) === "onchain") {
                    return;
                }

                // `event.vtxos` carries placeholder tapscript fields from
                // the watcher; `annotateVtxos` fills them in.
                annotationQueue = annotationQueue.then(async () => {
                    try {
                        const annotated = await cm.annotateVtxos(event.vtxos);
                        eventCallback({
                            type: "vtxo",
                            newVtxos: event.type === "vtxo_received" ? annotated : [],
                            spentVtxos: event.type === "vtxo_spent" ? annotated : [],
                        });
                    } catch (error) {
                        console.warn(
                            "Dropping subscription update after annotation failed; next sync will reconcile:",
                            error,
                        );
                    }
                });
            });
        }

        const stopFunc = () => {
            // Flag first so any in-flight (re)subscribe on `onchainChain` tears
            // its fresh watcher down instead of leaking it.
            stopped = true;
            boardingRotationStopFunc?.();
            onchainStopFunc?.();
            onchainStopFunc = undefined;
            indexerStopFunc?.();
        };

        return stopFunc;
    }

    /** Fetch Arkade transaction ids that are still pending final settlement. */
    async fetchPendingTxs(): Promise<string[]> {
        // get non-swept virtual outputs, rely on the indexer only in case DB doesn't have the right state
        const scripts = await this.getWalletScripts();
        const vtxos = await getAllNormalizedVtxos(this.indexerProvider, scripts);
        return vtxos
            .filter(
                (vtxo) =>
                    (vtxo.isSpent || (vtxo.isPreconfirmed && !vtxo.isSwept)) &&
                    vtxo.arkTxId !== undefined,
            )
            .map((_) => _.arkTxId!);
    }

    // ========================================================================
    // Multi-script support (default + delegate addresses)
    // ========================================================================

    /**
     * Get all pkScript hex strings for the wallet's own addresses
     * (default, delegate and executor, current and historical).
     */
    async getWalletScripts(): Promise<string[]> {
        const manager = await this.getContractManager();
        const contracts = await manager.getContracts({
            type: [...WALLET_CONTRACT_TYPES],
        });
        return contracts.map((c) => c.script);
    }

    /**
     * Build a map of scriptHex → VtxoScript for all wallet contracts,
     * so virtual outputs can be extended with the correct tapscript per contract.
     */
    async getScriptMap(): Promise<Map<string, DefaultVtxo.Script | DelegateVtxo.Script>> {
        const map = new Map<string, DefaultVtxo.Script | DelegateVtxo.Script>();

        const manager = await this.getContractManager();
        const contracts = await manager.getContracts({
            type: [...WALLET_CONTRACT_TYPES],
        });
        for (const contract of contracts) {
            if (map.has(contract.script)) continue;
            // boarding deposits are onchain, not virtual outputs
            if (contract.type === "executor" && contract.params.template !== "renewal") continue;
            const handler = contractHandlers.get(contract.type);
            if (handler) {
                const script = handler.createScript(contract.params) as
                    | DefaultVtxo.Script
                    | DelegateVtxo.Script;
                if (
                    contract.type === "executor" &&
                    hex.encode(script.pkScript) !== contract.script
                ) {
                    console.warn(
                        "Skipping delegated contract that no longer derives from its params",
                        contract.script,
                    );
                    continue;
                }
                map.set(contract.script, script);
            }
        }

        return map;
    }

    // ========================================================================
    // Contract Management
    // ========================================================================

    /**
     * Get the ContractManager, which manages the wallet's own receive contracts and external ones
     * (Boltz swaps, HTLCs, …) with resilient multi-contract watching.
     *
     * @example
     * ```typescript
     * const manager = await wallet.getContractManager();
     *
     * // Create a contract for a Boltz swap
     * const contract = await manager.createContract({
     *   label: "Boltz Swap",
     *   type: "arkade",
     *   params: { ... },
     *   script: swapScript,
     *   address: swapAddress,
     * });
     *
     * // Start watching for events (includes wallet's default address)
     * const stop = await manager.onContractEvent((event) => {
     *   console.log(`${event.type} on ${event.contractScript}`);
     * });
     * ```
     */
    async getContractManager(): Promise<ContractManager> {
        if (this._contractManager) {
            return this._contractManager;
        }

        if (this._contractManagerInitializing) {
            return this._contractManagerInitializing;
        }

        this._contractManagerInitializing = this.initializeContractManager();

        try {
            const manager = await this._contractManagerInitializing;
            this._contractManager = manager;
            return manager;
        } catch (error) {
            // Clear the initializing promise so subsequent calls can retry
            this._contractManagerInitializing = undefined;
            throw error;
        } finally {
            this._contractManagerInitializing = undefined;
        }
    }

    /**
     * HD look-ahead configuration for the contract manager. Readonly wallets
     * have no descriptor provider, hence no watermark to look ahead of.
     * @see Wallet.lookAheadConfig
     */
    protected lookAheadConfig(): ContractManagerConfig["lookAhead"] {
        return undefined;
    }

    /** Readonly wallets never settle, so they neither release nor own batch registrations. */
    protected intentReconciliationConfig(): ContractManagerConfig["intentReconciliation"] {
        return undefined;
    }

    private async initializeContractManager(): Promise<ContractManager> {
        // When a virtualTxRepository is configured, capture each received VTXO's
        // unilateral-exit branch and prune it on spend (both best-effort).
        const virtualTxRepository = this.virtualTxRepository;
        let onVtxosPersisted: ContractManagerConfig["onVtxosPersisted"];
        let onVtxosSpent: ContractManagerConfig["onVtxosSpent"];
        if (virtualTxRepository) {
            const capture = this.exitDataCapture;
            const resolver = createExitChainResolver({
                indexer: this.indexerProvider,
                repository: virtualTxRepository,
                extraSources: capture?.sources,
            });
            onVtxosPersisted = async (_contract, vtxos) => {
                // Each branch is its own read and write. Shared ancestors merge inside the
                // repository, so the captures do not have to wait on each other.
                await Promise.all(
                    vtxos.map((v) => {
                        if (v.isSpent) return undefined;
                        return captureExitBranch({
                            resolver,
                            repository: virtualTxRepository,
                            vtxo: { txid: v.txid, vout: v.vout },
                            value: v.value,
                            mode: capture?.mode ?? DEFAULT_EXIT_CAPTURE_MODE,
                            minExitWorthSats:
                                capture?.minExitWorthSats ?? DEFAULT_MIN_EXIT_WORTH_SATS,
                        }).catch(() => {
                            // capture is best-effort
                        });
                    }),
                );
            };
            onVtxosSpent = (vtxos) => pruneExitBranches(virtualTxRepository, vtxos);
        }
        // The baseline pubkey is not an input to construction. Asking during create overlaps
        // the identity round trip with indexer hydration instead of paying it afterwards.
        const baselinePubkeyPromise = this.identity.xOnlyPublicKey();
        void baselinePubkeyPromise.catch(() => undefined);
        const manager = await ContractManager.create({
            lazyInitialization: this.lazyInitialization,
            indexerProvider: this.indexerProvider,
            contractRepository: this.contractRepository,
            walletRepository: this.walletRepository,
            intentRepository: this.intentRepository,
            intentReconciliation: this.intentReconciliationConfig(),
            onVtxosPersisted,
            onVtxosSpent,
            watcherConfig: this.watcherConfig,
            vtxoSyncOverlapMs: this.vtxoSyncOverlapMs,
            lookAhead: this.lookAheadConfig(),
            // Without it every height-typed CLTV reads as unsatisfied, and seconds-typed timelocks
            // would be judged against the host clock. @see ContractManagerConfig.chainTip
            chainTip: async () => {
                const { height, time } = await this.onchainProvider.getChainTip();
                return { height, time };
            },
            onchainProvider: this.onchainProvider,
            network: this.network,
            onOnchainContractCreated: () => this.notifyBoardingRotation(),
        });
        try {
            // Baseline always-active contracts: `walletContractTimelocks` × {default, delegate}, bound
            // to INDEX 0 (identity x-only key) as the permanent fallback set. Rotated display
            // contracts are single-timelock at the current delay and tagged WALLET_RECEIVE_SOURCE;
            // the matrix is deliberately NOT re-registered at rotated keys (it would expand per boot).
            const baselinePubkey = await baselinePubkeyPromise;
            // The matrix also fans the OPERATOR-signer axis (current + each unpruned deprecated signer), so funds
            // on a rotated-signer contract are watched from boot, not only after restore(). Deduped
            // by scriptHex.
            // Delegate rows fan over the configured key and Arkade's retired ones.
            const delegatePubKeys = delegateDiscoveryKeys({
                delegatePubKey:
                    this.offchainTapscript instanceof DelegateVtxo.Script
                        ? this.offchainTapscript.options.delegatePubKey
                        : undefined,
                retiredDelegatePubKeys: this.retiredDelegateKeys(),
            });
            const baselineSigners = [
                this.offchainTapscript.options.serverPubKey,
                ...this.discoverableDeprecatedSigners(),
            ];
            const seenBaselineScripts = new Set<string>();
            const baseline: CreateContractParams[] = [];
            for (const serverPubKey of baselineSigners) {
                for (const csvTimelock of this.walletContractTimelocks) {
                    const csvTimelockStr = timelockToSequence(csvTimelock).toString();
                    const defaultScript = new DefaultVtxo.Script({
                        pubKey: baselinePubkey,
                        serverPubKey,
                        csvTimelock,
                    });
                    const defaultScriptHex = hex.encode(defaultScript.pkScript);

                    if (!seenBaselineScripts.has(defaultScriptHex)) {
                        seenBaselineScripts.add(defaultScriptHex);
                        // Persisted before the boarding baseline below, so in the degenerate
                        // equal-delay collision the index-0 row stays `default` (first-wins).
                        baseline.push({
                            type: "default",
                            params: {
                                pubKey: hex.encode(defaultScript.options.pubKey),
                                serverPubKey: hex.encode(serverPubKey),
                                csvTimelock: csvTimelockStr,
                            },
                            script: defaultScriptHex,
                            address: defaultScript.address(this.network.hrp, serverPubKey).encode(),
                            state: "active",
                        });
                    }

                    for (const delegatePubKey of delegatePubKeys) {
                        const delegateScript = new DelegateVtxo.Script({
                            pubKey: baselinePubkey,
                            serverPubKey,
                            delegatePubKey,
                            csvTimelock,
                        });
                        const delegateScriptHex = hex.encode(delegateScript.pkScript);

                        if (seenBaselineScripts.has(delegateScriptHex)) continue;
                        seenBaselineScripts.add(delegateScriptHex);
                        baseline.push({
                            type: "delegate",
                            params: {
                                pubKey: hex.encode(delegateScript.options.pubKey),
                                serverPubKey: hex.encode(serverPubKey),
                                delegatePubKey: hex.encode(delegateScript.options.delegatePubKey),
                                csvTimelock: csvTimelockStr,
                            },
                            script: delegateScriptHex,
                            address: delegateScript
                                .address(this.network.hrp, serverPubKey)
                                .encode(),
                            state: "active",
                        });
                    }
                }
            }

            // Baseline boarding rows, anchored at INDEX 0 (`baselinePubkey`, NOT the possibly-rotated
            // `boardingTapscript`) so baseline deposits stay visible regardless of rotation; the CSV
            // is index-independent. Every deprecated signer, unpruned; only the signer fans, since the
            // boarding CSV is operator-wide. Idempotent (keyed by script); a script colliding with a
            // default one (degenerate equal delays) keeps that type and the manager widens its scope.
            const boardingCsvTimelock =
                this.boardingTapscript.options.csvTimelock ?? DefaultVtxo.Script.DEFAULT_TIMELOCK;
            const boardingSigners = [
                this.offchainTapscript.options.serverPubKey,
                ...[...this._deprecatedSigners.keys()].map((h) => hex.decode(h)),
            ];
            for (const serverPubKey of boardingSigners) {
                const baselineBoarding = new DefaultVtxo.Script({
                    pubKey: baselinePubkey,
                    serverPubKey,
                    csvTimelock: boardingCsvTimelock,
                });
                const boardingScriptHex = hex.encode(baselineBoarding.pkScript);
                baseline.push({
                    type: "boarding",
                    params: {
                        pubKey: hex.encode(baselineBoarding.options.pubKey),
                        serverPubKey: hex.encode(serverPubKey),
                        csvTimelock: timelockToSequence(boardingCsvTimelock).toString(),
                    },
                    script: boardingScriptHex,
                    address: baselineBoarding.address(this.network.hrp, serverPubKey).encode(),
                    state: "active",
                });
            }
            await manager.createContracts(baseline);
        } catch (error) {
            // No caller holds it yet, so nothing else would stop its watcher's stream and polling.
            await manager.dispose().catch(() => undefined);
            throw error;
        }

        // After the baseline registrations, so an upgrade from a build that never
        // persisted the boarding contract still finds its legacy utxos.
        try {
            await migrateLegacyUtxos({
                walletRepository: this.walletRepository,
                contractRepository: this.contractRepository,
                network: this.network,
            });
        } catch (e) {
            console.warn("Legacy utxos migration failed; retrying next boot", e);
        }
        // After the migration, so legacy rows that were already spent are healed.
        try {
            await manager.syncOnchain();
        } catch (e) {
            console.warn("Onchain contract sync failed; continuing with stored coins", e);
        }

        return manager;
    }

    /** Dispose wallet-owned managers and release background resources. */
    async dispose(): Promise<void> {
        const manager =
            this._contractManager ??
            (this._contractManagerInitializing
                ? await this._contractManagerInitializing.catch(() => undefined)
                : undefined);

        await manager?.dispose();
        this._contractManager = undefined;
        this._contractManagerInitializing = undefined;
    }

    /** Async-dispose hook that forwards to `dispose()`. */
    async [Symbol.asyncDispose](): Promise<void> {
        await this.dispose();
    }
}

/**
 * `exit` with the coins a batch has already spent marked unresolved, so that `collabExitOutcome`
 * reads them `pending`: whether the Executor exited one or the wallet took it back was recorded on
 * the row the restore lost.
 */
function markBatchSpends(
    exit: CreateContractParams,
    coins: readonly NormalizedVirtualCoin[],
): CreateContractParams {
    const marks: Record<string, CollabExitRecoveryMark> = {};
    for (const coin of coins) {
        if (coin.script !== exit.script || !coin.settledBy) continue;
        marks[`${coin.txid}:${coin.vout}`] = { restored: coin.settledBy };
    }
    return { ...exit, metadata: { ...exit.metadata, [COLLAB_EXIT_RECOVERY_KEY]: marks } };
}

/**
 * Main wallet implementation for Bitcoin transactions with Arkade protocol support.
 *
 * @example
 * ```typescript
 * // Create a wallet with providers
 * const wallet = await Wallet.create({
 *   identity: MnemonicIdentity.fromMnemonic('abandon abandon...'),
 *   operatorProvider: new RestOperatorProvider(),
 *   onchainProvider: new EsploraProvider()
 * });
 *
 * // Use custom providers and/or URLs (e.g., for Expo/React Native)
 * const wallet = await Wallet.create({
 *   identity: MnemonicIdentity.fromMnemonic('abandon abandon...'),
 *   operatorProvider: new ExpoOperatorProvider('https://arkade.computer'),
 *   indexerProvider: new ExpoIndexerProvider('https://arkade.computer'),
 *   onchainProvider: new EsploraProvider('https://mempool.space/api')
 * });
 *
 * // Get addresses
 * const arkAddress = await wallet.getAddress();
 * const boardingAddress = await wallet.getBoardingAddress();
 *
 * // Send bitcoin
 * const txid = await wallet.send({
 *   address: 'ark1q...',
 *   amount: 50000,
 * });
 * ```
 */
export class Wallet
    extends ReadonlyWallet
    implements IWallet, HDWalletCapable, AddressAllocationCapable
{
    static MIN_FEE_RATE = 1; // sats/vbyte

    override readonly identity: Identity;
    private readonly _delegateManager?: IDelegateManager;
    // the class, not the interface: `registerBoardingAt` is @internal
    private readonly _executorManager?: ExecutorManagerImpl;
    private _vtxoManager?: VtxoManager;
    private _vtxoManagerInitializing?: Promise<VtxoManager>;

    private _walletAssetManager?: IAssetManager;

    /**
     * HD receive rotator; absent for `static` and SingleKey-under-`auto` wallets. Its subscription
     * installs lazily on first `getVtxoManager()` so the contract manager is up first.
     */
    private _receiveRotator?: WalletReceiveRotator;

    /** Unsubscribe for `onServerInfoChanged` (mid-session signer rotation). */
    private _serverInfoUnsub?: () => void;

    /**
     * Tail of the serialized {@link handleServerInfoChanged} chain; {@link dispose} awaits it so an
     * in-flight rotation settles before the contract manager is torn down.
     */
    private _serverInfoInFlight: Promise<void> = Promise.resolve();

    /**
     * React to a mid-session operator info change (`DIGEST_MISMATCH`): refresh deprecated signers
     * first so boarding watch widens immediately, then rotate via {@link rotateServerSigner} only
     * if the active signer changed. Old-signer rows stay active. Never throws into the emit loop.
     */
    private async handleServerInfoChanged(info: {
        signerPubkey: string;
        checkpointTapscript: string;
        // without cutoffDate a past-cutoff signer reads as DUE_NOW
        deprecatedSigners?: readonly { pubkey?: string; cutoffDate?: bigint }[];
        boardingExitDelay?: bigint;
    }): Promise<void> {
        this.refreshDeprecatedSigners(info);
        if (info.boardingExitDelay !== undefined) {
            this._operatorBoardingTimelock = toTimelock(info.boardingExitDelay);
        }
        try {
            const newActive = toXOnlySignerHex(info.signerPubkey);
            const current = toXOnlySignerHex(hex.encode(this.operatorPubkey));
            if (newActive !== current) {
                // Thread the new epoch's checkpoint script through; a bad value throws and is
                // caught below, leaving the wallet on its previous consistent epoch.
                await this.rotateServerSigner(
                    hex.decode(info.signerPubkey),
                    info.checkpointTapscript,
                );
            }
        } catch (e) {
            console.warn("server-signer rotation on info change failed", e);
        }
    }

    /**
     * Await an `onServerInfoChanged` handler still applying a rotation. {@link rotateServerSigner}
     * persists the new signer's rows *before* committing the tapscripts, so a path that refreshes
     * operator info then reads signer-derived state must drain first or it reads torn state and
     * races the handler. Resolves once idle; handler rejections are swallowed (already logged).
     *
     * @internal Invoked by {@link dispose} and the {@link VtxoManager} migration
     * pass; not part of the stable public API.
     */
    async settleServerInfoChanges(): Promise<void> {
        await this._serverInfoInFlight?.catch(() => undefined);
    }

    private _receiveRotatorInstalled = false;

    /** Rotates the boarding address once the executor boards a deposit at it. */
    private _executorBoardUnsub?: () => void;
    private _executorBootInstalled = false;
    private _executorBoardChain: Promise<void> = Promise.resolve();
    private _executorRefreshedAt = 0;
    private _executorBoot?: Promise<void>;
    private _executorRefreshing?: Promise<void>;
    private _collabExitTimer?: ReturnType<typeof setTimeout>;
    /** The running pass of offchain sends, which `dispose` waits for. */
    private _collabExitPass?: Promise<void>;
    /** The running scan for batch recoveries, their batches excluded; `dispose` does not wait. */
    private _collabExitRecovery?: Promise<void>;
    /** What it does wait for: a recovery reading its coins, or between the lock and reservation. */
    private _collabExitSetup?: Promise<unknown>;
    /** Coins already warned about, so a pass every ten minutes does not repeat itself. */
    private readonly _collabExitWarned = new Set<string>();
    /**
     * Set by dispose: a refresh stops between watches, and its queued writes do nothing. Rotations
     * still drain.
     */
    private _executorStopping = false;

    /**
     * Descriptor-aware signer for inputs locked by rotated pubkeys (the rotator's instance).
     * Undefined for static / non-HD wallets, which only sign with the identity.
     */
    private readonly _descriptorProvider?: DescriptorProvider;

    /**
     * Keyring holding foreign private keys imported outside the wallet's
     * derivation tree (see {@link KeyringDescriptorProvider}). Wraps
     * {@link _descriptorProvider} (or a {@link StaticDescriptorProvider}
     * over the wallet identity when there is no HD provider) and is the
     * descriptor provider {@link _signerRouter} actually signs through, so
     * a contract carrying `metadata.signingDescriptor` for an imported key
     * is signable by construction.
     *
     * Kept separate from {@link _descriptorProvider} on purpose: the latter
     * still gates HD boarding/receive rotation (a `!provider` check means
     * "static wallet, no rotation"), and wrapping it with a keyring for
     * every wallet would break that gate. The keyring is orthogonal — it
     * only ever adds foreign signable keys, never receive addresses.
     *
     * Populated for every {@link Wallet.create}d wallet; the constructor's
     * param is optional so the router degrades to {@link _descriptorProvider}
     * if a caller ever omits it.
     */
    private readonly _keyring?: KeyringDescriptorProvider;

    /**
     * The built-in HD provider behind any keyring wrapping, or `undefined` when there is none.
     * Every HD-specific branch goes through this: a wrapped HD provider (a public `walletMode`
     * shape) fails `instanceof HDDescriptorProvider` and would silently take the non-HD path.
     */
    private get _hdProvider(): HDDescriptorProvider | undefined {
        const provider = unwrapKeyring(this._descriptorProvider);
        return provider instanceof HDDescriptorProvider ? provider : undefined;
    }

    /** Per-side width of the HD look-ahead band. @see WalletConfig.lookAheadWindow */
    private readonly _lookAheadWindow: number;

    protected override intentReconciliationConfig(): ContractManagerConfig["intentReconciliation"] {
        return {
            deleteIntent: (intent) => this.arkProvider.deleteIntent(intent),
            isOutpointInFlight: (o) => this._settlingOutpoints.has(`${o.txid}:${o.vout}`),
        };
    }

    /**
     * Watch a band of receive scripts around the HD watermark so payments to an externally-issued
     * address land without a `restore()`. HD only. `candidateDeps` is read at refill time, so a
     * band rebuilt after {@link rotateServerSigner} fans the new signer set.
     */
    protected override lookAheadConfig(): ContractManagerConfig["lookAhead"] {
        const provider = this._hdProvider;
        if (!provider) return undefined;
        return {
            size: this._lookAheadWindow,
            currentWatermark: async () => (await provider.getLastIndexUsed()) ?? -1,
            allocate: () => provider.getNextSigningDescriptor(),
            advanceWatermark: (index) => provider.advanceLastIndexUsed(index),
            materialize: (index) => provider.materializeDescriptorAt(index),
            candidateDeps: () => this.receiveCandidateDeps(),
        };
    }

    /**
     * Every axis an externally issued receive script could use: an issuer sharing the seed (NArk,
     * a merchant backend) picks its own contract type. From cached state (no `getInfo`) to stay
     * synchronous and offline-safe.
     */
    private receiveCandidateDeps(): CandidateDeps {
        return {
            network: { hrp: this.network.hrp },
            serverPubKey: this.offchainTapscript.options.serverPubKey,
            deprecatedSignerPubKeys: this.discoverableDeprecatedSigners(),
            csvTimelocks: this.walletContractTimelocks,
            delegatePubKey:
                this.offchainTapscript instanceof DelegateVtxo.Script
                    ? this.offchainTapscript.options.delegatePubKey
                    : undefined,
            retiredDelegatePubKeys: this.retiredDelegateKeys(),
        };
    }

    private readonly _signerRouter: InputSignerRouter;
    private _emulator?: EmulatorProvider;
    private _cosignMarginBlocks = DEFAULT_COSIGN_MARGIN_BLOCKS;

    /**
     * @internal Sole write path for `offchainTapscript`; called by
     * {@link WalletReceiveRotator.rotate} after the rotated contract is persisted.
     */
    setOffchainTapscriptForRotation(tapscript: DefaultVtxo.Script | DelegateVtxo.Script): void {
        this._offchainTapscript = tapscript;
    }

    /**
     * @internal Sole write path for `boardingTapscript`; called by
     * {@link Wallet.getNewBoardingAddress} after the rotated contract is persisted.
     */
    setBoardingTapscriptForRotation(tapscript: DefaultVtxo.Script): void {
        this._boardingTapscript = tapscript;
        // Harmless at boot: the boot-time restore runs before any subscription exists.
        this.notifyBoardingRotation();
    }

    /**
     * @internal Sole write path for `operatorPubkey`; called by
     * {@link Wallet.rotateServerSigner} after the rotated rows are persisted.
     */
    setOperatorPubkeyForRotation(serverPubKey: Bytes): void {
        this._operatorPubkey = serverPubKey;
    }

    /**
     * Checkpoint output script from the operator's `checkpointTapscript`; pinned at construction,
     * re-sourced only via {@link setServerUnrollScriptForRotation}.
     */
    protected _serverUnrollScript: CSVMultisigTapscript.Type;

    get serverUnrollScript(): CSVMultisigTapscript.Type {
        return this._serverUnrollScript;
    }

    /**
     * @internal Sole write path for `serverUnrollScript`; called by
     * {@link Wallet._doRotateServerSigner} with the rotating `OperatorInfo`'s checkpoint script.
     */
    setServerUnrollScriptForRotation(script: CSVMultisigTapscript.Type): void {
        this._serverUnrollScript = script;
    }

    /**
     * Serializes {@link rotateServerSigner} for static / non-HD wallets so two callers can't both
     * swap the tapscripts; HD wallets use {@link WalletReceiveRotator.runExclusive} instead.
     */
    private _serverRotationChain: Promise<void> = Promise.resolve();

    /**
     * Allocate a *fresh* on-chain boarding address at the next index of the shared HD stream and
     * make it the displayed one (NArk: `GetNextContract(NextContractPurpose.Boarding)`).
     * Persists an `active` `boarding` contract tagged {@link WALLET_RECEIVE_SOURCE} so it is
     * watched, restored at boot and signable per index.
     *
     * A static / `auto` wallet returns {@link getBoardingAddress} unchanged (no index burned). A
     * custom {@link DescriptorProvider} wallet burns an index per call, including via
     * {@link maybeRotateBoardingAfterBoard} on every settle consuming a boarding UTXO; retired
     * addresses stay reachable through {@link getBoardingUtxos}.
     *
     * While an executor boarding watch is live, the new key gets a watch of its own, and this
     * returns its delegated address; if that registration fails or times out, the new key's own
     * address. It waits for the boarding watch, unlike the rotation after a settle, but not for
     * the renewal watch paired with it, which follows on the board chain.
     *
     * @deprecated Use {@link getNewAddresses} — it mints any combination of
     * address types at one shared index, and reports the contract row behind
     * each. Note the difference in display behaviour: this method *swaps* the
     * advertised boarding address, where `getNewAddresses` mints side
     * addresses and leaves {@link getBoardingAddress} alone. It also registers
     * no executor watch: a deposit at its boarding address waits for this
     * wallet's own settle. To keep this method's behaviour, keep calling this
     * method.
     */
    async getNewBoardingAddress(): Promise<string> {
        await this.onBoardChain(() => this.rotateBoarding());
        return this.getBoardingAddress();
    }

    /**
     * Allocate the next boarding key, register its executor boarding watch, then swap the display.
     * Persisted before the swap, so a throw leaves the previous (watched) address displayed. The
     * row is tagged at allocation: a restart before the swap boots on the new key's own address,
     * as after a failed registration. The renewal watch paired with it is queued after the swap:
     * the new address needs only the boarding one, and the old address, just paid, stays shown
     * until then.
     */
    private async rotateBoarding(): Promise<void> {
        const [minted] = await this.allocateAddresses(["boarding"], false, true);
        if (minted?.type !== "boarding" || !minted.allocated) return;
        const extended = await this.extendBoardingWatch(minted.signingDescriptor);
        // A signer rotation during the registration rebuilt the display under the new key: keep it.
        // The minted index stays burned, and the next rotation mints under the new signer.
        if (
            toXOnlySignerHex(hex.encode(minted.tapscript.options.serverPubKey)) ===
            toXOnlySignerHex(hex.encode(this.operatorPubkey))
        ) {
            this.setBoardingTapscriptForRotation(minted.tapscript);
        }
        const executor = this._executorManager;
        if (!extended || !executor) return;
        // Queued, not awaited: from inside a board-chain task it appends to the chain, and the
        // dispose drain waits for it.
        void this.onBoardChain(() =>
            executor.pairRenewalAt(
                minted.signingDescriptor,
                extended.boarding,
                extended.options,
                extended.registration,
            ),
        );
    }

    /**
     * Runs `task` after the rotations queued before it; its failure reaches only its caller. Never
     * call {@link getNewBoardingAddress} from a task: it would wait on itself.
     */
    private onBoardChain<T>(task: () => Promise<T>): Promise<T> {
        const run = this._executorBoardChain.then(task);
        this._executorBoardChain = run.then(
            () => undefined,
            () => undefined,
        );
        return run;
    }

    /**
     * Register the most recently registered live executor boarding watch again for a rotated
     * key, so its deposits are boarded while the wallet is offline too. Not the displayed key's
     * own watch: it may have none, and the parameters are wallet policy. It registers the
     * boarding watch alone and returns it; the renewal watch paired with it, while renewal is on,
     * is the caller's to queue. Best-effort: on failure, undefined, and the key shows its own
     * address, which the wallet boards once online.
     */
    private async extendBoardingWatch(descriptor: string): Promise<
        | {
              boarding: ExecutorWatchRegistration;
              options: DelegationOptions;
              registration: RegistrationOptions;
          }
        | undefined
    > {
        if (!this._executorManager) return undefined;
        const server = toXOnlySignerHex(hex.encode(this.operatorPubkey));
        const watch = (await this.delegatedExecutorContracts("boarding")).find(
            (c) => c.live && c.signer === server,
        );
        if (!watch) return undefined;
        const { options, registration } = extensionOf(watch, this.network);
        try {
            const boarding = await this._executorManager.registerBoardingAt(
                descriptor,
                options,
                registration,
                { pair: false },
            );
            return { boarding, options, registration };
        } catch (e) {
            console.warn("Failed to register an executor watch for the new boarding address", e);
            return undefined;
        }
    }

    /**
     * @internal Register the executor twin of the receive key at `descriptor`, under the params
     * of {@link delegationSource}: none means the app never opted in, and nothing is done.
     * Only the displayed key gets one: look-ahead addresses may have been issued to others and
     * are not delegated. Never throws: on failure the own address is shown until
     * {@link syncReceiveDelegation} registers the twin.
     */
    async registerReceiveTwin(descriptor: string): Promise<void> {
        const executor = this._executorManager;
        if (!executor) return;
        try {
            const watch = this.delegationSource(
                await this.liveRenewalWatches(toXOnlySignerHex(hex.encode(this.operatorPubkey))),
            );
            if (!watch) return;
            const { options, registration } = extensionOf(watch, this.network);
            await executor.registerRenewalAt(descriptor, options, registration);
        } catch (e) {
            console.warn("Failed to register an executor watch for the new receive address", e);
        }
    }

    /**
     * The live renewal watch whose params a twin copies: the displayed boarding key's, which
     * `registerRenewal` registers with the app's params, else the newest.
     */
    private delegationSource(
        watches: DelegatedContractWatch[],
    ): DelegatedContractWatch | undefined {
        const boarding = hex.encode(this._boardingTapscript.options.pubKey);
        return watches.find((w) => w.owner === boarding) ?? watches[0];
    }

    private _receiveSyncFailedAt = 0;

    /**
     * @internal The upkeep of receive delegation for an HD wallet that opted in, run from the poll
     * and at boot, and never throwing:
     * - the receive key never is the displayed boarding key, as a payment at the twin would
     *   rotate boarding: it rotates boarding first, once, when they coincide;
     * - the displayed receive key gets its twin when a rotation could not register one, or a new
     *   one when the app registered renewal with other params since.
     *
     * A failure is not tried again for a few minutes, as the executor may be down.
     */
    private syncReceiveDelegation(): Promise<void> {
        const executor = this._executorManager;
        if (!executor || !this._descriptorProvider) return Promise.resolve();
        return this.onBoardChain(async () => {
            if (
                this._executorStopping ||
                Date.now() - this._receiveSyncFailedAt < EXECUTOR_RECEIVE_RETRY_MS
            ) {
                return;
            }
            const signer = toXOnlySignerHex(hex.encode(this.operatorPubkey));
            const watches = await this.liveRenewalWatches(signer);
            // Never opted in
            if (watches.length === 0) return;
            const key = hex.encode(this.offchainTapscript.options.pubKey);
            if (key === hex.encode(this._boardingTapscript.options.pubKey)) {
                await this.rotateBoarding();
            }
            const source = this.delegationSource(watches)!;
            const twin = watches.find((w) => w.owner === key);
            if (twin && sameDelegation(twin, source)) return;
            const [row] = await (await this.getContractManager()).getContracts({
                script: this.defaultContractScript,
            });
            const descriptor = row?.metadata?.signingDescriptor;
            const { options, registration } = extensionOf(source, this.network);
            await executor.registerRenewalAt(
                typeof descriptor === "string"
                    ? descriptor
                    : await identityDescriptor(this.identity),
                options,
                registration,
            );
        }).catch((e) => {
            this._receiveSyncFailedAt = Date.now();
            console.warn("Failed to keep the receive address under executor delegation", e);
        });
    }

    /**
     * @internal Called when `registerRenewal` succeeds: the receive key and the boarding key it
     * just registered are the same until the sync separates them, so it runs now, not at the
     * next poll.
     */
    onRenewalRegistered(): void {
        void this.syncReceiveDelegation();
    }

    /**
     * Startup work for an executor: refresh its watches (every wallet), then, with a descriptor
     * provider, rotate-on-board. The executor boards a deposit into the renewal contract of its
     * key, so a coin there while that key is displayed means the address was used. Renewals and a
     * delegated coin's change land there too, and the trigger is still correct.
     */
    private async installExecutorBoot(): Promise<void> {
        if (!this._executorManager || this._executorBootInstalled) return;
        const rotates = !!this._descriptorProvider;
        // A static wallet keeps its contract manager lazy: the task below boots it.
        const eager = rotates ? await this.getContractManager() : undefined;
        this._executorBootInstalled = true;
        this._executorStopping = false;
        if (eager) {
            this._executorBoardUnsub = eager.onContractEvent((event) => {
                if (event.type !== "vtxo_received" || !isContractVtxoEvent(event)) return;
                const { type, params } = event.contract;
                if (type !== ExecutorContractHandler.type || params.template !== "renewal") return;
                this.queueExecutorBoardRotation(params.owner);
            });
        }
        // Unawaited, so lazy init stays lazy; dispose waits for it. Off the board chain: the
        // refresh queues its own writes there.
        this._executorBoot = (async () => {
            try {
                const manager = eager ?? (await this.getContractManager());
                await manager.whenBooted?.().catch(() => undefined);
            } catch (e) {
                console.warn("Failed to boot the contracts for the executor refresh", e);
                return;
            }
            // First: a rotation then extends from watches that are still held.
            await this.refreshExecutorWatches();
            // A recovery waits for a batch, and dispose waits for this boot.
            void this.recoverCollabExits();
            await this.reclaimCollabExits();
            if (rotates) await this.onBoardChain(() => this.rotateForExecutorCoinAtBoot());
        })().finally(() => this.scheduleCollabExitPass());
    }

    /**
     * @internal Register again the executor watches the service let lapse, see
     * {@link ExecutorManagerImpl.refreshWatches}; runs at startup for every wallet with an executor
     * and from the poll of the {@link VtxoManager} every cycle. At most once a day, reloads
     * included. Its writes go on the board chain, so they never interleave a rotation's
     * registration, and a rotation waits for one write at most. Concurrent calls share one run.
     * Best-effort: never throws. Never call it from a board chain task: it would wait on itself.
     */
    refreshExecutorWatches(): Promise<void> {
        this._executorRefreshing ??= this.refreshExecutorWatchesNow()
            .then(() => this.syncReceiveDelegation())
            .finally(() => {
                this._executorRefreshing = undefined;
            });
        return this._executorRefreshing;
    }

    /**
     * Looks again {@link COLLAB_EXIT_PASS_INTERVAL_MS} after the last pass ended, until `dispose`.
     * A pass ends with its sends, so a recovery waiting for a batch does not delay the next.
     */
    private scheduleCollabExitPass(): void {
        if (this._executorStopping || this._collabExitTimer) return;
        const timer = setTimeout(() => {
            this._collabExitTimer = undefined;
            void this.recoverCollabExits();
            void this.reclaimCollabExits().finally(() => this.scheduleCollabExitPass());
        }, COLLAB_EXIT_PASS_INTERVAL_MS);
        // Never what keeps a process alive.
        (timer as { unref?: () => void }).unref?.();
        this._collabExitTimer = timer;
    }

    /**
     * @internal One pass of the reclaim loop: sends back offchain each live coin a collab-exit
     * contract holds an hour after funding, unless {@link reserveVtxos} holds it, then stops
     * watching the exits that are over. Never throws.
     */
    reclaimCollabExits(): Promise<void> {
        if (!this._executorManager || this._executorStopping) return Promise.resolve();
        this._collabExitPass ??= runWithCrossInstanceLock(
            COLLAB_EXIT_RECLAIM_LOCK_NAME,
            async () => {
                await this.sendBackCollabExitCoins();
                if (this._executorStopping) return;
                await this.retireFinishedCollabExits();
            },
        )
            .catch((e) =>
                console.warn(
                    "Failed to send back the collab exits the executor did not process",
                    e,
                ),
            )
            .finally(() => {
                this._collabExitPass = undefined;
            });
        return this._collabExitPass;
    }

    /**
     * @internal Settles through a batch each coin that expired or was swept in a collab-exit
     * contract an hour after funding, which an offchain send cannot spend. `settlementConfig:
     * false` only warns, once per coin. Never throws.
     */
    recoverCollabExits(): Promise<void> {
        if (!this._executorManager || this._executorStopping) return Promise.resolve();
        const batches: Promise<void>[] = [];
        this._collabExitRecovery ??= runWithCrossInstanceLock(
            COLLAB_EXIT_RECOVER_LOCK_NAME,
            async () => {
                // The Web Lock can be granted after a dispose.
                if (this._executorStopping) return;
                const read = this.overdueCollabExitCoins();
                this._collabExitSetup = read.catch(() => undefined);
                const coins = await read;
                if (coins.length === 0) return;
                const now = await resolveTimeHeight(this.onchainProvider);
                for (const vtxo of coins.filter((v) => canRecoverOnchain(v, now))) {
                    if (this._executorStopping) return;
                    const outpoint = `${vtxo.txid}:${vtxo.vout}`;
                    if (this.settlementConfig === false) {
                        if (!this._collabExitWarned.has(outpoint)) {
                            this._collabExitWarned.add(outpoint);
                            console.warn(
                                `The collab exit coin ${outpoint} expired or was swept before the ` +
                                    "executor exited it, and settlement is off for this wallet: " +
                                    "take it back with settle({ inputs }).",
                            );
                        }
                        continue;
                    }
                    if (this.isHeld(vtxo)) continue;
                    // The lock goes once a stored intent locks the coin: another tab can release
                    // that intent, and this batch would then never come, nor the lock go.
                    await new Promise<void>((stored) => {
                        const recover = async () => {
                            const manager = await this.getVtxoManager();
                            await manager.recoverCollabExitCoin(vtxo, (params) =>
                                this.settleCollabExitRecovery(params, stored),
                            );
                        };
                        batches.push(
                            recover()
                                .catch((e) => {
                                    if (e === COLLAB_EXIT_DISPOSED) return;
                                    console.warn(
                                        `Failed to recover the collab exit coin ${outpoint}`,
                                        e,
                                    );
                                })
                                .finally(stored),
                        );
                    });
                }
            },
        )
            .catch((e) =>
                console.warn("Failed to recover the collab exits the executor did not process", e),
            )
            .finally(() => {
                this._collabExitRecovery = undefined;
            });
        // Outside the guard: a batch that never comes must not stop the next scans.
        return this._collabExitRecovery.then(async () => {
            await Promise.all(batches);
        });
    }

    private async sendBackCollabExitCoins(): Promise<void> {
        const coins = await this.overdueCollabExitCoins();
        if (coins.length === 0) return;
        const now = await resolveTimeHeight(this.onchainProvider);
        const address = await this.getAddress();
        for (const vtxo of coins.filter((v) => canSpendOffchain(v, now))) {
            if (this._executorStopping) return;
            // Naming a coin skips the hold check of the send: a reservation made since the
            // read above has to be seen here.
            if (this.isHeld(vtxo)) continue;
            try {
                await this.send({
                    recipients: [{ address, amount: vtxo.value }],
                    selectedVtxos: [vtxo],
                });
            } catch (e) {
                console.warn(
                    `Failed to send back the collab exit coin ${vtxo.txid}:${vtxo.vout}`,
                    e,
                );
            }
        }
    }

    /** The collab-exit rows still watched: a retired one holds no unspent coin. */
    private async watchedCollabExits(manager: IContractManager): Promise<Contract[]> {
        return (await manager.getContracts({ type: "arkade", watch: ["watched"] })).filter(
            (c) => typeof c.metadata?.[COLLAB_EXIT_DESTINATION_KEY] === "string",
        );
    }

    /**
     * Stop watching the exits that are over: registered {@link COLLAB_EXIT_WATCH_GRACE_MS} ago and,
     * after a fresh sync, with no unspent coin (an expired, swept or unrolled one is unspent). The
     * row and its coins stay, for history and `collabExitStatus`.
     */
    private async retireFinishedCollabExits(): Promise<void> {
        const manager = await this.getContractManager();
        const settled = () => Date.now() - COLLAB_EXIT_WATCH_GRACE_MS;
        const old = (await this.watchedCollabExits(manager)).filter(
            (c) => collabExitRegisteredAt(c) <= settled(),
        );
        if (old.length === 0) return;
        let rows;
        try {
            // One call for every row, not one sync each through `setContractWatchState`
            rows = await manager.getContractsWithVtxos(
                { script: old.map((c) => c.script) },
                undefined,
                { requireSynced: true },
            );
        } catch (e) {
            console.warn("Failed to sync the collab exits before retiring them", e);
            return;
        }
        for (const { contract, vtxos } of rows) {
            if (this._executorStopping) return;
            if (vtxos.some((v) => !isVtxoSpent(v))) continue;
            try {
                await withCollabExitRows(async () => {
                    // Read again under the lock: a registration since the sync owns the row now.
                    const [row] = await manager.getContracts({ script: contract.script });
                    if (!row || watchStateOf(row) !== "watched") return;
                    if (collabExitRegisteredAt(row) > settled()) return;
                    await manager.setContractWatchState(row.script, "retained");
                    // Its last sync stores what it finds and retires all the same. Read the
                    // repository: a manager read starts a sync that `dispose` does not wait for.
                    const coins = await getVtxosForContract(this.walletRepository, row);
                    if (coins.some((v) => !isVtxoSpent(v))) {
                        await manager.setContractWatchState(row.script, "watched");
                    }
                });
            } catch (e) {
                console.warn(`Failed to stop watching the collab exit ${contract.script}`, e);
            }
        }
    }

    /** The unheld coins the watched collab-exit rows still hold an hour after funding. */
    private async overdueCollabExitCoins(): Promise<NormalizedExtendedVirtualCoin[]> {
        const exits = await this.watchedCollabExits(await this.getContractManager());
        const scripts = new Set(exits.map((c) => c.script));
        if (scripts.size === 0) return [];
        const overdue = Date.now() - COLLAB_EXIT_RECLAIM_AFTER_MS;
        return (await this.getStoredVtxos({ withRecoverable: true })).filter(
            (vtxo) =>
                scripts.has(vtxo.script) &&
                vtxo.createdAt.getTime() <= overdue &&
                !this.isHeld(vtxo),
        );
    }

    private isHeld(vtxo: { txid: string; vout: number }): boolean {
        return this._heldOutpoints.has(`${vtxo.txid}:${vtxo.vout}`);
    }

    private async refreshExecutorWatchesNow(): Promise<void> {
        const executor = this._executorManager;
        if (!executor || this._executorStopping) return;
        if (Date.now() - this._executorRefreshedAt < EXECUTOR_REFRESH_INTERVAL_MS) return;
        const stored = await this.walletRepository.getWalletState().then(
            (state) => state?.settings?.[EXECUTOR_REFRESHED_KEY],
            () => undefined,
        );
        if (typeof stored === "number" && stored <= Date.now()) {
            this._executorRefreshedAt = Math.max(this._executorRefreshedAt, stored);
            if (Date.now() - this._executorRefreshedAt < EXECUTOR_REFRESH_INTERVAL_MS) return;
        }
        // Stamped before the call: an unreachable executor is tried again next interval, not
        // every poll. Stored only once it answered, so a reload retries a failed refresh.
        const at = Date.now();
        this._executorRefreshedAt = at;
        try {
            await executor.refreshWatches({
                write: (task) => this.onBoardChain(task),
                stopped: () => this._executorStopping,
            });
        } catch (e) {
            console.warn("Failed to refresh the executor watches", e);
            return;
        }
        // Cut short: the next start refreshes again.
        if (this._executorStopping) {
            this._executorRefreshedAt = 0;
            return;
        }
        await updateWalletState(this.walletRepository, (state) => ({
            ...state,
            settings: { ...state.settings, [EXECUTOR_REFRESHED_KEY]: at },
        })).catch((e) => console.warn("Failed to store the executor refresh time", e));
    }

    /**
     * Re-checked when it runs: an earlier rotation may have moved the displayed key, and the
     * deposit's own rotation must then not burn another index.
     */
    private queueExecutorBoardRotation(owner: string | undefined): void {
        void this.onBoardChain(async () => {
            const displayed = hex.encode(this._boardingTapscript.options.pubKey);
            if (owner?.slice(2).toLowerCase() !== displayed) return;
            try {
                await this.rotateBoarding();
            } catch (e) {
                console.warn("Failed to rotate boarding address after executor board", e);
            }
        });
    }

    /**
     * A coin that predates the subscription raises no event: a stored one, or one the contract
     * manager's boot sync writes, which is why this runs once that boot has finished. Any coin
     * counts: it proves the key was used. Best-effort: a failed read must not fail the boot.
     */
    private async rotateForExecutorCoinAtBoot(): Promise<void> {
        try {
            const displayed = hex.encode(this._boardingTapscript.options.pubKey);
            const rows = await collectContracts(this.contractRepository, {
                type: [ExecutorContractHandler.type],
            });
            for (const row of rows) {
                if (row.params.template !== "renewal") continue;
                if (row.params.owner?.slice(2).toLowerCase() !== displayed) continue;
                if (!(await hasVtxosForContract(this.walletRepository, row))) continue;
                this.queueExecutorBoardRotation(row.params.owner);
                return;
            }
        } catch (e) {
            console.warn("Failed to look for an executor board at boot", e);
        }
    }

    /**
     * Allocate a *fresh* address of each requested type, all at **one** new HD index. The way to
     * issue a second address before the first is paid ({@link getAddress} only advances on
     * receipt). Each is persisted `active` with its `signingDescriptor`, so it is watched,
     * counted, and signable via {@link signerForDescriptor}; the look-ahead band slides.
     *
     * Rows are deliberately **untagged**: boot adopts the newest {@link WALLET_RECEIVE_SOURCE} row
     * as the display address, and a side address must not become what the wallet advertises.
     * {@link getAddress} and {@link getBoardingAddress} are unchanged.
     *
     * A wallet with no HD stream (`static` / `auto`) returns its persisted display rows, or with
     * `forceNew` throws {@link WalletCannotAllocateAddressError} rather than return a stale one.
     *
     * @example
     * ```typescript
     * const [invoice] = await wallet.getNewAddresses({ forceNew: true });
     * // hand `invoice.address` to Alice, keep the descriptor with the invoice
     * const signer = await wallet.signerForDescriptor(invoice.signingDescriptor);
     * ```
     */
    async getNewAddresses(opts?: GetNewAddressesOptions): Promise<NewAddress[]> {
        const minted = await this.allocateAddresses(
            opts?.types ?? ["default"],
            opts?.forceNew ?? false,
            false,
        );
        return minted.map(({ address, signingDescriptor, contract }) => ({
            address,
            signingDescriptor,
            contract,
        }));
    }

    /**
     * Shared core of {@link getNewAddresses} and {@link getNewBoardingAddress}.
     *
     * @param tagSource - Tag rows {@link WALLET_RECEIVE_SOURCE} so boot adopts them as the display
     * address; only the deprecated boarding allocator passes `true`.
     */
    private async allocateAddresses(
        types: readonly NewAddressType[],
        forceNew: boolean,
        tagSource: boolean,
    ): Promise<AllocatedAddress[]> {
        // Before allocating: an empty request would burn an index no contract row explains.
        if (types.length === 0) {
            throw new Error("getNewAddresses: `types` must name at least one address type");
        }

        const manager = await this.getContractManager();
        const provider = this._descriptorProvider;
        // One allocation for every requested type. The built-in HD provider goes through the
        // contract manager (cross-context serialization + look-ahead band); a custom provider is
        // asked directly, since the manager has no `allocate` hook for it and would answer
        // `undefined` ("declined").
        const descriptor = !provider
            ? undefined
            : this._hdProvider
              ? await manager.getNextSigningDescriptor()
              : await provider.getNextSigningDescriptor();

        if (!descriptor) {
            if (forceNew) {
                throw new WalletCannotAllocateAddressError(
                    provider
                        ? "the descriptor provider declined to allocate an index"
                        : "this wallet has no HD stream (walletMode 'static' / 'auto')",
                );
            }
            // `createContract` is first-wins on script, so this returns the existing rows.
            return this.currentAddresses(manager, types);
        }

        const allocated: AllocatedAddress[] = [];
        try {
            for (const type of types) {
                allocated.push(await this.mintAddress(manager, type, descriptor, tagSource, true));
            }
        } finally {
            // In `finally`: the watermark moved before the first contract was written, so a
            // partial failure must still slide the band. Best-effort: the allocation is committed,
            // so a failed slide must not replace the caller's error or fail the call.
            try {
                await manager.refillLookAhead();
            } catch (e) {
                console.warn("look-ahead refill after address allocation failed", e);
            }
        }
        return allocated;
    }

    /**
     * The wallet's existing display addresses as persisted rows, each minted from the descriptor
     * that owns its display script ({@link displayDescriptor}) so it signs for `address`.
     */
    private async currentAddresses(
        manager: ContractManager,
        types: readonly NewAddressType[],
    ): Promise<AllocatedAddress[]> {
        const out: AllocatedAddress[] = [];
        for (const type of types) {
            const descriptor = await this.displayDescriptor(manager, type);
            out.push(await this.mintAddress(manager, type, descriptor, false, false));
        }
        return out;
    }

    /**
     * The descriptor owning the current display script for `type`, from its persisted row. Not
     * derived from the identity: on a rotated wallet that would pair the address with a signer
     * holding the wrong key. Falls back to the identity's `tr(pubkey)` when no row carries one
     * (static / `auto`; index-0 baselines have no `signingDescriptor`).
     */
    private async displayDescriptor(
        manager: ContractManager,
        type: NewAddressType,
    ): Promise<string> {
        const display = type === "boarding" ? this._boardingTapscript : this.offchainTapscript;
        const [row] = await manager.getContracts({ script: hex.encode(display.pkScript) });
        const persisted = row?.metadata?.signingDescriptor;
        if (typeof persisted === "string") return persisted;
        return identityDescriptor(this.identity);
    }

    /**
     * Build, persist and shape one address of `type` owned by `descriptor`. The descriptor is the
     * sole source of the owner key in both branches, so `address` and `signingDescriptor` can't
     * drift apart.
     */
    private async mintAddress(
        manager: ContractManager,
        type: NewAddressType,
        descriptor: string,
        tagSource: boolean,
        allocated: boolean,
    ): Promise<AllocatedAddress> {
        // Persist before returning: an address the caller hands out but the
        // watcher never saw is one whose payment silently never lands.
        if (type === "boarding") {
            const built = this.buildBoardingContract(
                deriveDescriptorLeafPubKey(descriptor),
                descriptor,
                tagSource,
            );
            const contract = await manager.createContract(built.params);
            return {
                type,
                tapscript: built.tapscript,
                // A boarding row persists the *ark* encoding; re-derive the onchain form.
                address: built.tapscript.onchainAddress(this.network),
                signingDescriptor: descriptor,
                contract,
                allocated,
            };
        }
        const built = buildReceiveContract(
            this.offchainTapscript,
            descriptor,
            this.network.hrp,
            tagSource,
        );
        const contract = await manager.createContract(built.params);
        return {
            type,
            tapscript: built.tapscript,
            // Read back so a coalesced (first-wins) row reports what was actually persisted.
            address: contract.address,
            signingDescriptor: descriptor,
            contract,
            allocated,
        };
    }

    /**
     * Boarding contract owned by `pubKey`, keeping the current tapscript's other options
     * (offchain analogue: {@link buildReceiveContract}).
     */
    private buildBoardingContract(
        pubKey: Bytes,
        descriptor: string,
        tagSource: boolean,
    ): { tapscript: DefaultVtxo.Script; params: CreateContractParams } {
        const tapscript = new DefaultVtxo.Script({
            ...this._boardingTapscript.options,
            pubKey,
        });
        const csvTimelock = tapscript.options.csvTimelock ?? DefaultVtxo.Script.DEFAULT_TIMELOCK;
        return {
            tapscript,
            params: {
                type: "boarding",
                params: {
                    pubKey: hex.encode(pubKey),
                    serverPubKey: hex.encode(tapscript.options.serverPubKey),
                    csvTimelock: timelockToSequence(csvTimelock).toString(),
                },
                script: hex.encode(tapscript.pkScript),
                address: tapscript.address(this.network.hrp, this.operatorPubkey).encode(),
                state: "active",
                metadata: {
                    ...(tagSource && { source: WALLET_RECEIVE_SOURCE }),
                    signingDescriptor: descriptor,
                },
            },
        };
    }

    /**
     * @see HDWalletCapable.getCurrentSigningDescriptor
     */
    async getCurrentSigningDescriptor(): Promise<string | undefined> {
        return this._hdProvider?.getCurrentSigningDescriptor();
    }

    /**
     * @see HDAllocationCapable.getNextSigningDescriptor
     *
     * Every `Wallet` answers, so consumers never branch on wallet shape: HD allocates through the
     * contract manager; otherwise the identity key as `tr(pubkey)`, the same every call.
     */
    async getNextSigningDescriptor(): Promise<string | undefined> {
        if (this._hdProvider) {
            return (await this.getContractManager()).getNextSigningDescriptor();
        }
        return identityDescriptor(this.identity);
    }

    /**
     * @see HDAllocationCapable.advanceSigningDescriptorWatermark
     */
    async advanceSigningDescriptorWatermark(descriptor: string): Promise<void> {
        const provider = this._hdProvider;
        // Nothing to move without an index stream, so nothing to validate.
        if (!provider) return;
        if (!provider.isOurs(descriptor)) {
            throw new Error(`descriptor is not derivable from this wallet: ${descriptor}`);
        }
        // Strict: `signingDescriptorIndex` answers 0 (a legitimate index) for unparseable input.
        const index = strictSigningDescriptorIndex(descriptor);
        if (index === undefined) {
            throw new Error(`descriptor has no trailing child index: ${descriptor}`);
        }
        await (await this.getContractManager()).advanceSigningDescriptorWatermark(index);
    }

    /**
     * @see HDWalletCapable.getUsedSigningDescriptors
     *
     * Union of the watermark band (covers indices allocated for unpersisted things, e.g. swaps)
     * and descriptors persisted on contracts (covers rows a restore scan wrote).
     */
    async getUsedSigningDescriptors(opts?: { lookAhead?: number }): Promise<string[]> {
        const provider = this._hdProvider;
        const descriptors = new Set<string>();
        if (provider) {
            const lastIndexUsed = await provider.getLastIndexUsed();
            const requestedLookAhead = opts?.lookAhead ?? 0;
            if (!Number.isFinite(requestedLookAhead)) {
                throw new Error(
                    `lookAhead must be a finite number (got ${String(requestedLookAhead)})`,
                );
            }
            const lookAhead = Math.min(
                MAX_USED_SIGNING_DESCRIPTORS_LOOK_AHEAD,
                Math.max(0, Math.trunc(requestedLookAhead)),
            );
            // Probing past the watermark must not move it: an index nothing
            // has claimed yet stays available to the next allocation.
            for (let i = 0; i <= (lastIndexUsed ?? -1) + lookAhead; i++) {
                descriptors.add(provider.materializeDescriptorAt(i));
            }
        }
        for (const contract of await collectContracts(this.contractRepository)) {
            // A recovery-only row carries a keyring key outside the HD tree, which
            // `signerForDescriptor` (correctly) refuses as foreign.
            if (isRecoveryOnlyContract(contract)) continue;
            const descriptor = contract.metadata?.signingDescriptor;
            if (typeof descriptor === "string" && descriptor.length > 0) {
                descriptors.add(descriptor);
            }
        }
        return [...descriptors].sort(
            (a, b) => signingDescriptorIndex(a) - signingDescriptorIndex(b),
        );
    }

    /**
     * @see HDWalletCapable.signerForDescriptor
     *
     * Fail-loud: a descriptor this wallet can't sign for throws {@link ForeignDescriptorError}
     * rather than substituting the baseline identity, which would sign with the wrong key.
     */
    async signerForDescriptor(descriptor: string): Promise<Identity> {
        return resolveDescriptorSigner(descriptor, this.identity, this._descriptorProvider);
    }

    /**
     * Mid-session operator signer rotation. A wallet built before the rotation keeps deriving
     * old-signer receive addresses, and a migration output to one yields an output the operator must
     * reject, so receive state is re-derived under the new signer first.
     *
     * Same write-path as {@link WalletReceiveRotator.rotate} with the operator key swapped: build the
     * new tapscripts, register their rows (carrying signing metadata so a descriptor-backed
     * pubkey still signs), and only then commit visible state. Old-signer rows stay `active` for
     * the migration pass to drain. Idempotent; serialized against HD receive rotation.
     *
     * @internal Invoked by the {@link VtxoManager} migration pass; not part of
     * the stable public API.
     */
    async rotateServerSigner(newServerPubKey: Bytes, checkpointTapscript: string): Promise<void> {
        const xonly = toXOnly(newServerPubKey, "operator signer key");

        // Validate the operator-controlled checkpoint script FIRST (the provider defaults it to ""
        // when omitted), as `Wallet.create` does, so a bad rotation is side-effect-free and the
        // wallet stays on its previous consistent epoch. The forfeit pubkey doesn't rotate, so the
        // check pins it to the boot value rather than trusting this response.
        const newServerUnrollScript = assertValidServerUnrollScript(
            checkpointTapscript,
            this.network,
            this.forfeitPubkey,
        );

        // Fast path only; the authoritative re-check is inside `_doRotateServerSigner`.
        if (equalBytes(xonly, this.operatorPubkey)) return;

        if (this._receiveRotator) {
            // Ride the rotator's chain so a concurrent receive rotation can't
            // interleave with the operator key swap.
            await this._receiveRotator.runExclusive(() =>
                this._doRotateServerSigner(xonly, newServerUnrollScript),
            );
            return;
        }

        const run = this._serverRotationChain
            .catch(() => undefined)
            .then(() => this._doRotateServerSigner(xonly, newServerUnrollScript));
        this._serverRotationChain = run.then(
            () => undefined,
            () => undefined,
        );
        return run;
    }

    private async _doRotateServerSigner(
        xonly: Bytes,
        newServerUnrollScript: CSVMultisigTapscript.Type,
    ): Promise<void> {
        // Re-check under the serialization barrier: a prior queued rotation may
        // have already applied this signer.
        if (equalBytes(xonly, this.operatorPubkey)) return;
        const previousSigner = toXOnlySignerHex(hex.encode(this.operatorPubkey));

        const manager = await this.getContractManager();

        // Carry the current rows' signing metadata so a descriptor-backed owner keeps signing.
        // The two scripts are different rows; nothing about one read depends on the other.
        const currentBoardingScript = hex.encode(this._boardingTapscript.pkScript);
        const [offchainRows, boardingRows] = await Promise.all([
            manager.getContracts({ script: this.defaultContractScript }),
            manager.getContracts({ script: currentBoardingScript }),
        ]);
        const [currentOffchainRow] = offchainRows;
        const [currentBoardingRow] = boardingRows;

        // Build the new tapscripts locally, preserving every option but the
        // server key (mirrors `rebuildTapscript`, swapping serverPubKey).
        const newOffchain =
            this.offchainTapscript instanceof DelegateVtxo.Script
                ? new DelegateVtxo.Script({
                      ...this.offchainTapscript.options,
                      serverPubKey: xonly,
                  })
                : new DefaultVtxo.Script({
                      ...this.offchainTapscript.options,
                      serverPubKey: xonly,
                  });
        const newBoarding = new DefaultVtxo.Script({
            ...this._boardingTapscript.options,
            serverPubKey: xonly,
        });

        // Register BEFORE swapping visible state, so a throw never displays an unwatched address.
        const offchainCsv = timelockToSequence(newOffchain.options.csvTimelock).toString();
        const newOffchainScript = hex.encode(newOffchain.pkScript);
        const newOffchainAddress = newOffchain.address(this.network.hrp, xonly).encode();
        if (newOffchain instanceof DelegateVtxo.Script) {
            await manager.createContract({
                type: "delegate",
                params: {
                    pubKey: hex.encode(newOffchain.options.pubKey),
                    serverPubKey: hex.encode(xonly),
                    delegatePubKey: hex.encode(newOffchain.options.delegatePubKey),
                    csvTimelock: offchainCsv,
                },
                script: newOffchainScript,
                address: newOffchainAddress,
                state: "active",
                metadata: currentOffchainRow?.metadata,
            });
        } else {
            await manager.createContract({
                type: "default",
                params: {
                    pubKey: hex.encode(newOffchain.options.pubKey),
                    serverPubKey: hex.encode(xonly),
                    csvTimelock: offchainCsv,
                },
                script: newOffchainScript,
                address: newOffchainAddress,
                state: "active",
                metadata: currentOffchainRow?.metadata,
            });
        }

        const boardingCsv = newBoarding.options.csvTimelock ?? DefaultVtxo.Script.DEFAULT_TIMELOCK;
        await manager.createContract({
            type: "boarding",
            params: {
                pubKey: hex.encode(newBoarding.options.pubKey),
                serverPubKey: hex.encode(xonly),
                csvTimelock: timelockToSequence(boardingCsv).toString(),
            },
            script: hex.encode(newBoarding.pkScript),
            address: newBoarding.address(this.network.hrp, xonly).encode(),
            state: "active",
            metadata: currentBoardingRow?.metadata,
        });

        this.setOffchainTapscriptForRotation(newOffchain);
        this.setBoardingTapscriptForRotation(newBoarding);
        this.setOperatorPubkeyForRotation(xonly);
        // Decoded up front in `rotateServerSigner`, so this commit cannot fail mid-rotation.
        this.setServerUnrollScriptForRotation(newServerUnrollScript);

        // The old band embedded the previous operator key; speculative old-signer entries drop out
        // (persisted ones stay watched). Best-effort: the rotation has already committed.
        try {
            await manager.refillLookAhead();
        } catch (e) {
            console.warn("look-ahead refill after server-signer rotation failed", e);
        }

        if (this._executorManager) {
            const held = await this.liveRenewalWatches(previousSigner).catch(() => []);
            if (held.length > 0) {
                console.warn(
                    "executor delegations stay under the previous operator key, and getAddress() shows the own address: call registerRenewal() again to delegate under the new one",
                );
            }
        }
    }

    /**
     * Serializes `settle`/`send` so VtxoManager's background renewal can't race user
     * transactions for the same inputs. With `concurrentSpending`, and for a collab-exit recovery,
     * only until inputs are reserved.
     */
    private _txLock: Promise<void> = Promise.resolve();
    // Every input (boarding included) of an intent a live settle owns; reconciliation skips them.
    private readonly _settlingOutpoints = new Set<string>();

    /** Coalesces concurrent {@link restore} calls into one scan; cleared on settle. */
    private readonly _restores = new RestoreQueue();

    private _addPendingSpends(inputs: readonly ExtendedCoin[]): void {
        for (const input of inputs) {
            if (isVirtualCoin(input)) {
                this._pendingSpendOutpoints.add(`${input.txid}:${input.vout}`);
            }
        }
    }

    private _removePendingSpends(inputs: readonly ExtendedCoin[]): void {
        for (const input of inputs) {
            if (isVirtualCoin(input)) {
                this._pendingSpendOutpoints.delete(`${input.txid}:${input.vout}`);
            }
        }
    }

    /**
     * Hold VTXOs so no SDK-chosen spend picks them.
     * All-or-nothing: throws {@link VtxoReservedError} if any is held or already being spent.
     *
     * Without `reservationId`: in-memory, for this instance only, and the holder still spends
     * them by naming them. With it and a `vtxoReservationRepository`: durable, as in the worker
     * (see {@link reserveVtxosPersistently}); without a repository it stays in-memory.
     */
    reserveVtxos(outpoints: readonly Outpoint[]): VtxoReservation;
    reserveVtxos(outpoints: readonly Outpoint[], reservationId: string): Promise<VtxoReservation>;
    reserveVtxos(
        outpoints: readonly Outpoint[],
        reservationId?: string,
    ): VtxoReservation | Promise<VtxoReservation> {
        if (reservationId === undefined) return this.holdVtxos(outpoints);
        if (!this.reservationRepository) {
            return new Promise((resolve) => resolve(this.holdVtxos(outpoints)));
        }
        const snapshot = outpoints.map(({ txid, vout }) => ({ txid, vout }));
        return this.reserveVtxosPersistently(snapshot, reservationId).then(() => {
            let releasing: Promise<void> | undefined;
            return {
                // Copies: a caller's edit must not change what release compares.
                outpoints: snapshot.map((outpoint) => ({ ...outpoint })),
                release: () =>
                    (releasing ??= this.releaseVtxoReservation(reservationId, snapshot).catch(
                        (error) => {
                            releasing = undefined;
                            throw error;
                        },
                    )),
            };
        });
    }

    private holdVtxos(outpoints: readonly Outpoint[]): VtxoReservation {
        const keys = outpoints.map((o) => `${o.txid}:${o.vout}`);
        const inFlight = keys.filter((k) => this._pendingSpendOutpoints.has(k));
        if (inFlight.length > 0) throw new VtxoReservedError(inFlight, "in-flight");
        const held = keys.filter((k) => this._heldOutpoints.has(k));
        if (held.length > 0) throw new VtxoReservedError(held, "held");
        for (const k of keys) this._heldOutpoints.add(k);
        let released = false;
        return {
            outpoints: [...outpoints],
            release: () => {
                if (released) return;
                released = true;
                for (const k of keys) this._heldOutpoints.delete(k);
            },
        };
    }

    private reservationRepository?: VtxoReservationRepository;
    /** By id. Two ids name one outpoint only when restored from a store two wallets shared. */
    private persistentReservations = new Map<string, readonly Outpoint[]>();
    private persistentReservedOutpoints = new Set<string>();
    private reservationWrites = new Set<Promise<void>>();
    // Own queue, not the tx lock: a settle holds that for a whole batch round. The pending and
    // held sets already order a hold against a spend.
    private reservationQueue: Promise<void> = Promise.resolve();

    private requireReservationRepository(): VtxoReservationRepository {
        const repository = this.reservationRepository;
        if (!repository) throw new Error("VTXO reservation repository is required");
        if (
            repository.version !== 2 ||
            typeof repository.deleteReservationIfMatches !== "function"
        ) {
            throw new Error(
                "VTXO reservation repository version 2 with atomic release is required",
            );
        }
        return repository;
    }

    private withReservationWrite(fn: () => Promise<void>): Promise<void> {
        const run = this.reservationQueue.then(fn);
        this.reservationQueue = run.catch(() => undefined);
        this.reservationWrites.add(run);
        void run.finally(() => this.reservationWrites.delete(run)).catch(() => undefined);
        return run;
    }

    isVtxoReserved(outpoint: Outpoint): boolean {
        return this._heldOutpoints.has(`${outpoint.txid}:${outpoint.vout}`);
    }

    /** Restored before automatic spending. Reusing an owner id must name the same inputs. */
    async reserveVtxosPersistently(outpoints: readonly Outpoint[], id: string): Promise<void> {
        const repository = this.requireReservationRepository();
        if (typeof id !== "string" || !id) throw new Error("Reservation id is required");
        const snapshot = outpoints.map(({ txid, vout }) => ({ txid, vout }));
        await this.withReservationWrite(async () => {
            const existing = this.persistentReservations.get(id);
            if (existing) {
                if (reservationOutpointSetKey(existing) !== reservationOutpointSetKey(snapshot)) {
                    throw new Error("Reservation id already holds different inputs");
                }
                return;
            }
            // Hold before the first await, so a settle's last check sees it.
            const hold = this.holdVtxos(snapshot);
            for (const { txid, vout } of snapshot)
                this.persistentReservedOutpoints.add(`${txid}:${vout}`);
            try {
                await assertNoIntentLockedInputs(snapshot, this.intentRepository);
                await repository.saveReservation({ id, outpoints: snapshot });
                this.persistentReservations.set(id, snapshot);
            } catch (error) {
                hold.release();
                for (const { txid, vout } of snapshot)
                    this.persistentReservedOutpoints.delete(`${txid}:${vout}`);
                throw error;
            }
        });
    }

    /**
     * The owner must establish settlement or non-submission before releasing a durable hold.
     * With `expected`, releases only while `id` still names those inputs: a stale handle leaves a
     * newer hold under its id alone.
     */
    async releaseVtxoReservation(id: string, expected?: readonly Outpoint[]): Promise<void> {
        const repository = this.requireReservationRepository();
        await this.withReservationWrite(async () => {
            const outpoints = this.persistentReservations.get(id) ?? [];
            if (
                expected &&
                reservationOutpointSetKey(outpoints) !== reservationOutpointSetKey(expected)
            )
                return;
            if (!(await repository.deleteReservationIfMatches(id, expected ?? outpoints))) return;
            this.persistentReservations.delete(id);
            const stillNamed = new Set(
                [...this.persistentReservations.values()]
                    .flat()
                    .map(({ txid, vout }) => `${txid}:${vout}`),
            );
            for (const { txid, vout } of outpoints) {
                const key = `${txid}:${vout}`;
                if (stillNamed.has(key)) continue;
                this._heldOutpoints.delete(key);
                this.persistentReservedOutpoints.delete(key);
            }
        });
    }

    /**
     * @internal For `AssetManager`: reserves what `fn` submits, hiding it from other picks until
     * the submit ends. With `concurrentSpending`, `fn` runs under the wallet lock, released once
     * the inputs are reserved; otherwise `fn` runs unlocked and only the submit takes the lock.
     */
    withSpendLock<T>(fn: (submit: OffchainSubmit) => Promise<T>): Promise<T> {
        const run = (release?: () => void) =>
            fn(async (inputs, outputs) => {
                this._assertNotHeld(inputs);
                if (release) this._assertNotInFlight(inputs);
                this._addPendingSpends(inputs);
                release?.();
                try {
                    // Reserved above: once released, the tail must not queue for the lock again.
                    return await (release
                        ? this._buildAndSubmitOffchainTx(inputs, outputs, this.serverUnrollScript)
                        : this.buildAndSubmitOffchainTx(inputs, outputs));
                } finally {
                    this._removePendingSpends(inputs);
                }
            });
        return this._concurrentSpending ? this._withTxLock(run) : run();
    }

    private _withTxLock<T>(fn: (release: () => void) => Promise<T>): Promise<T> {
        let release!: () => void;
        const lock = new Promise<void>((r) => (release = r));
        const prev = this._txLock;
        this._txLock = lock;
        return prev.then(async () => {
            try {
                return await fn(release);
            } finally {
                release();
            }
        });
    }

    private _assertNotInFlight(inputs: readonly ExtendedCoin[]): void {
        const clashing = coinKeys(inputs).filter((key) => this._pendingSpendOutpoints.has(key));
        if (clashing.length > 0) throw new VtxoReservedError(clashing, "in-flight");
    }

    private _assertNotHeld(inputs: readonly ExtendedCoin[]): void {
        const held = coinKeys(inputs.filter(isVirtualCoin)).filter((key) =>
            this._heldOutpoints.has(key),
        );
        if (held.length > 0) throw new VtxoReservedError(held, "held");
    }

    /**
     * Explicitly recover this wallet's contracts and balance on a fresh repo: a gap-limit scan
     * for HD wallets, the single default pubkey otherwise. Throws on operational failure (a
     * truncated restore is loud), never because of identity/mode. Idempotent.
     *
     * Ordering: scan → advance the HD watermark → inline VTXO pull → pending collab exits → only
     * THEN surface handler errors, so safely-discovered funds are recovered even when one handler
     * failed.
     *
     * With an `executorProvider` that lists the collab-exit template, it also stores again the
     * contracts of collab exits still pending, which do not derive from the seed. To find them it
     * sends the Executor the addresses of the unspent outputs of the wallet's own sends that it
     * holds no contract for, other recipients' included. This step is best-effort: a failure is
     * logged and does not reject `restore()`.
     *
     * @param opts.gapLimit - Consecutive-unused-index window. Default 20. A non-positive /
     * non-integer value throws synchronously.
     * @param opts.ignoreBirthday - Also probe the signers and delegators an aezeed identity's
     * birthday rules out, for funds that look missing. The stored `birthday` never narrows a scan,
     * but the boot baseline and the look-ahead band, including the one this restore refills, stay
     * pruned by both: a later payment under a ruled-out signer needs another such restore, or an
     * earlier `birthday` at create.
     *
     * @note Concurrent calls coalesce onto the running scan and their `gapLimit` is ignored,
     * except that `ignoreBirthday` never joins a pruned scan: it runs once that one settles.
     */
    async restore(opts?: { gapLimit?: number; ignoreBirthday?: boolean }): Promise<void> {
        const ignoreBirthday = opts?.ignoreBirthday === true;
        const gapLimit = opts?.gapLimit ?? 20;
        return this._restores.run(
            ignoreBirthday,
            async () => {
                await this._runRestore(gapLimit, ignoreBirthday);
                await runWalletRestoreHooks(this);
            },
            () => {
                if (!Number.isInteger(gapLimit) || gapLimit <= 0) {
                    throw new Error(
                        `restore: gapLimit must be a positive integer (got ${String(opts?.gapLimit)})`,
                    );
                }
            },
        );
    }

    /**
     * The delegations of the persisted executor contracts, owner aside, so restore finds them at
     * every key: {@link watchExecutorContracts} before `restore()` covers the rotated ones too.
     */
    private async executorWatchTemplates(): Promise<ExecutorWatchTemplate[]> {
        const rows = await collectContracts(this.contractRepository, {
            type: [ExecutorContractHandler.type],
        });
        const boarding = new Map<string, ExecutorWatchTemplate>();
        const renewalOnly = new Map<string, ExecutorWatchTemplate>();
        const boardingBases = new Set<string>();
        for (const row of rows) {
            try {
                const p = ExecutorContractHandler.deserializeParams(row.params);
                const keys = executorKeysOf(p);
                const base = JSON.stringify([keys, p.exitDelay, p.renewalWindow, p.maxFee]);
                const params = {
                    exitDelay: p.exitDelay,
                    renewalWindow: p.renewalWindow,
                    maxFee: p.maxFee,
                };
                if (p.boardingExitDelay === undefined) {
                    renewalOnly.set(base, { keys, params });
                } else {
                    boardingBases.add(base);
                    // boarding rows differing only in their delay are distinct addresses
                    boarding.set(JSON.stringify([base, p.boardingExitDelay]), {
                        keys,
                        params: { ...params, boardingExitDelay: p.boardingExitDelay },
                    });
                }
            } catch (e) {
                console.warn("Skipping malformed delegated contract", row.script, e);
            }
        }
        // a renewal row's delegation is its boarding rows', minus the boarding delay
        const templates = [
            ...boarding.values(),
            ...[...renewalOnly].filter(([base]) => !boardingBases.has(base)).map(([, t]) => t),
        ];
        // A wallet restored from its seed registers the contracts the operator signs alone. What it
        // delegated under the network's emulator sits at the other contract of the same params.
        const emulated = pinnedEmulatorPubkeys(this.network).flatMap((emulatorPubkey) =>
            templates
                .filter(({ keys }) => keys.emulatorPubkey === undefined)
                .map((t) => ({ ...t, keys: { ...t.keys, emulatorPubkey } })),
        );
        const key = (t: ExecutorWatchTemplate) => JSON.stringify([t.keys, t.params]);
        const stored = new Set(templates.map(key));
        return [...templates, ...emulated.filter((t) => !stored.has(key(t)))];
    }

    private async _runRestore(gapLimit: number, ignoreBirthday: boolean): Promise<void> {
        // Keyring foreign keys sit outside the derivation tree the gap scan walks, so only the
        // unwrapped HD provider counts. `instanceof` (inside the getter), not duck-typing: a
        // non-HD provider exposing a same-named method would TypeError mid-scan.
        const provider = this._hdProvider;
        const hd = provider !== undefined;

        // Manager init, the static identity descriptor, and operator info do not use each other.
        const [manager, staticDescriptor, arkInfo, executorWatches] = await Promise.all([
            this.getContractManager(),
            hd ? undefined : identityDescriptor(this.identity),
            this.arkProvider.getInfo(),
            this.executorWatchTemplates(),
        ]);
        const materialize = (index: number): string =>
            hd ? provider.materializeDescriptorAt(index) : staticDescriptor!;

        const delegatePubKey =
            this.offchainTapscript instanceof DelegateVtxo.Script
                ? this.offchainTapscript.options.delegatePubKey
                : undefined;

        // Current and deprecated signers from one fresh snapshot so they're mutually consistent
        // (NArk parity), rather than mixing a stale instance signer with fresh history.
        const currentSignerPubKey = toXOnly(
            hex.decode(arkInfo.signerPubkey),
            "operator signer key",
        );
        // Not `walletBirthday`: the stored one is a creation property, not a limit on a scan.
        const birthday = ignoreBirthday ? undefined : this.identityBirthday;
        const deprecatedSignerPubKeys = arkInfo.deprecatedSigners
            .filter(
                (s) =>
                    !signerRetiredBefore(
                        s.cutoffDate,
                        birthday,
                        pinnedSignerRetiredAt(this.network, s.pubkey),
                    ),
            )
            .map((s) => toXOnly(hex.decode(s.pubkey), "deprecated signer key"));

        const deps: DiscoveryDeps = {
            indexerProvider: this.indexerProvider,
            onchainProvider: this.onchainProvider,
            network: { hrp: this.network.hrp },
            // The boarding P2TR probe needs `bech32`, which `{ hrp }` lacks.
            onchainNetwork: this.network,
            serverPubKey: currentSignerPubKey,
            deprecatedSignerPubKeys,
            csvTimelocks: this.walletContractTimelocks,
            // Boarding-exit CSV, distinct from the unilateral-exit matrix.
            boardingTimelock:
                this.boardingTapscript.options.csvTimelock ?? DefaultVtxo.Script.DEFAULT_TIMELOCK,
            delegatePubKey,
            // Raw hex: the lookup skips malformed signers rather than failing the restore.
            retiredDelegatePubKeys: this.executorProvider
                ? retiredDelegatePubKeys(
                      this.network,
                      [arkInfo.signerPubkey, ...arkInfo.deprecatedSigners.map((s) => s.pubkey)],
                      birthday,
                  )
                : [],
            executorWatches,
        };

        const result = await manager.scanContracts({
            gapLimit,
            hd,
            materialize,
            deps,
        });

        // Advanced even on a truncated scan: a caller that swallows the error
        // below would otherwise be handed an already-funded index as a fresh
        // receive address. See `ScanResult.highestConfirmedUsedIndex`.
        if (hd && result.highestConfirmedUsedIndex >= 0) {
            await manager.advanceSigningDescriptorWatermark(result.highestConfirmedUsedIndex);
        }

        // Leave the wallet watching ahead of the watermark the scan just moved.
        await manager.refillLookAhead();

        // Inline pull BEFORE surfacing handler errors. `after: 0` is load-bearing: otherwise the
        // pull inherits the global cursor (already advanced by the boot reconcile) and recovers
        // only the last OVERLAP_MS of the newly discovered contracts' history.
        await manager.refreshVtxos({ includeInactive: true, after: 0 });
        await this.restoreCollabExits(manager);

        const causes = result.handlerErrors.map((e) =>
            e.error instanceof Error ? e.error : new Error(String(e.error)),
        );

        if (result.truncatedAt !== undefined) {
            throw new AggregateError(
                causes,
                `restore: scan truncated at index ${result.truncatedAt}; indices >= ` +
                    `${result.truncatedAt} are unverified (${result.handlerErrors.length} ` +
                    `discovery handler failure(s)). Retry is safe (idempotent).`,
            );
        }

        // Unreachable via `ContractManager`, which always pairs errors with
        // `truncatedAt`; kept so a third-party `IContractManager` that doesn't
        // still fails loudly.
        if (result.handlerErrors.length > 0) {
            throw new AggregateError(
                causes,
                `restore: ${result.handlerErrors.length} discovery handler(s) failed; ` +
                    `the gap window may have closed early — retry is safe (idempotent).`,
            );
        }
    }

    /**
     * Find the collab-exit coins this wallet funded and the executor has not exited yet, so the
     * reclaim can take them back. Their contracts do not derive from the seed: they are looked for
     * among the unspent outputs of the wallet's own sends. Best-effort: an executor that is down
     * must not fail the rest of the restore, and the next one looks again.
     */
    private async restoreCollabExits(manager: ContractManager): Promise<void> {
        const executor = this._executorManager;
        if (!executor) return;
        try {
            // first: an executor that runs no collab exit is told no address
            if (!(await executor.listsCollabExit())) return;
            const addresses = await this.unknownSendAddresses(manager);
            const exits = await executor.findCollabExits(addresses);
            if (exits.length === 0) return;
            const scripts = exits.map((exit) => exit.script);
            // read first: if this fails nothing is stored, and the next restore looks again
            const coins = await getAllNormalizedVtxos(this.indexerProvider, scripts);
            await manager.createContracts(exits.map((exit) => markBatchSpends(exit, coins)));
            // again: `createContracts` swallows a retryable failure, and later syncs look back 24 h
            await manager.refreshVtxos({ scripts, after: 0 });
        } catch (e) {
            console.warn("Failed to look for collab exits to restore", e);
        }
    }

    /**
     * The addresses of the unspent outputs of the wallet's own sends that it holds no contract for,
     * newest first.
     */
    private async unknownSendAddresses(manager: IContractManager): Promise<string[]> {
        const rows = await manager.getStoredContractsWithVtxos();
        const known = new Set(rows.map(({ contract }) => contract.script));
        const sends = [
            ...new Set(rows.flatMap(({ vtxos }) => vtxos.flatMap((v) => v.arkTxId || []))),
        ];
        const outpoints: Outpoint[] = [];
        for (let i = 0; i < sends.length; i += OUTPOINT_QUERY_CHUNK_SIZE) {
            const txids = sends.slice(i, i + OUTPOINT_QUERY_CHUNK_SIZE);
            for await (const { txs } of indexerPages((pageIndex) =>
                this.indexerProvider.getVirtualTxs(txids, {
                    pageIndex,
                    pageSize: DEFAULT_PAGE_SIZE,
                }),
            )) {
                for (const psbt of txs) {
                    const tx = Transaction.fromPSBT(base64.decode(psbt));
                    for (let vout = 0; vout < tx.outputsLength; vout++) {
                        const { script } = tx.getOutput(vout);
                        const segwit = script && segwitProgram(script);
                        // Arkade addresses are P2TR alone; the anchor is a shorter v1 program
                        if (segwit?.version !== 1 || segwit.program.length !== 32) continue;
                        if (!known.has(hex.encode(script!))) outpoints.push({ txid: tx.id, vout });
                    }
                }
            }
        }
        const unspent: NormalizedVirtualCoin[] = [];
        for (let i = 0; i < outpoints.length; i += OUTPOINT_QUERY_CHUNK_SIZE) {
            const { vtxos } = await getNormalizedVtxos(this.indexerProvider, {
                outpoints: outpoints.slice(i, i + OUTPOINT_QUERY_CHUNK_SIZE),
                pageSize: OUTPOINT_QUERY_CHUNK_SIZE,
            });
            unspent.push(...vtxos.filter((v) => !isVtxoSpent(v)));
        }
        unspent.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        return [...new Set(unspent.map((v) => v.script))].map((script) =>
            new ArkAddress(
                this.operatorPubkey,
                hex.decode(script).subarray(2),
                this.network.hrp,
            ).encode(),
        );
    }

    public readonly settlementConfig: SettlementConfig | false;

    private _concurrentSpending = false;
    private _submitsAwaitingFinalize = 0;
    private pendingTxRecoveryDeferred = false;

    /** @internal */
    get hasDeferredPendingTxRecovery(): boolean {
        return this.pendingTxRecoveryDeferred;
    }

    /** @see WalletConfig.concurrentSpending */
    get concurrentSpending(): boolean {
        return this._concurrentSpending;
    }

    /** Public here; `ReadonlyWallet` keeps it protected so a readonly view can't submit. */
    declare readonly arkProvider: OperatorProvider;

    /**
     * Submits to this wallet's operator, so a plugin needs only the wallet. Not on
     * {@link ReadonlyWallet}: a readonly wallet or `toReadonly()` view must not be able to submit.
     */
    async getSubmitProvider(): Promise<SubmitProvider> {
        const ark = this.arkProvider;
        return {
            submitTx: async (signedArkTx, checkpointTxs) => {
                this.assertNoDeferredPendingTxRecovery();
                return ark.submitTx(signedArkTx, checkpointTxs);
            },
            finalizeTx: (arkTxid, finalCheckpointTxs) =>
                ark.finalizeTx(arkTxid, finalCheckpointTxs),
        };
    }

    /** @deprecated Use {@link getSubmitProvider}. */
    getArkadeBroadcaster(): Promise<SubmitProvider> {
        return this.getSubmitProvider();
    }

    private assertNoDeferredPendingTxRecovery(): void {
        if (this.pendingTxRecoveryDeferred) {
            throw new Error("Pending Arkade transaction recovery is required before sending");
        }
    }

    protected constructor(
        identity: Identity,
        network: Network,
        onchainProvider: OnchainProvider,
        arkProvider: OperatorProvider,
        indexerProvider: IndexerProvider,
        operatorPubkey: Bytes,
        offchainTapscript: DefaultVtxo.Script | DelegateVtxo.Script,
        boardingTapscript: DefaultVtxo.Script,
        serverUnrollScript: CSVMultisigTapscript.Type,
        readonly forfeitOutputScript: Bytes,
        readonly forfeitPubkey: Bytes,
        dustAmount: bigint,
        walletRepository: WalletRepository,
        contractRepository: ContractRepository,
        delegateProvider?: DelegateProvider,
        watcherConfig?: WalletConfig["watcherConfig"],
        settlementConfig?: WalletConfig["settlementConfig"],
        walletContractTimelocks?: RelativeTimelock[],
        receiveRotator?: WalletReceiveRotator,
        descriptorProvider?: DescriptorProvider,
        keyring?: KeyringDescriptorProvider,
        lookAheadWindow?: number,
        /** Overrides for the `batchExpiry` bounds; defaults derive from `network`. */
        protected readonly batchExpiryPolicy?: Partial<BatchExpiryPolicy>,
        /** @see WalletConfig.oneShotSubmit */
        readonly oneShotSubmit: boolean = true,
        executorProvider?: ExecutorProvider,
    ) {
        super(
            identity,
            network,
            onchainProvider,
            arkProvider,
            indexerProvider,
            operatorPubkey,
            offchainTapscript,
            boardingTapscript,
            dustAmount,
            walletRepository,
            contractRepository,
            delegateProvider,
            watcherConfig,
            walletContractTimelocks,
            executorProvider,
        );
        this.identity = identity;

        this.settlementConfig =
            settlementConfig !== undefined ? settlementConfig : { ...DEFAULT_SETTLEMENT_CONFIG };
        this._delegateManager = delegateProvider
            ? new DelegateManagerImpl(delegateProvider, arkProvider, identity)
            : undefined;
        this._executorManager = executorProvider
            ? new ExecutorManagerImpl(executorProvider, this)
            : undefined;
        this._serverUnrollScript = serverUnrollScript;
        this._receiveRotator = receiveRotator;
        this._descriptorProvider = descriptorProvider;
        this._keyring = keyring;
        this._lookAheadWindow = lookAheadWindow ?? DEFAULT_LOOK_AHEAD_WINDOW;
        this._signerRouter = new InputSignerRouter({
            identity,
            contractRepository,
            // Sign through the keyring: it resolves the wrapped base
            // provider's descriptors AND any imported foreign keys. Falls
            // back to the bare base provider when no keyring was supplied.
            descriptorProvider: keyring ?? descriptorProvider,
            boardingPkScript: boardingTapscript.pkScript,
        });
    }

    override get assetManager(): IAssetManager {
        this._walletAssetManager ??= new AssetManager(this);
        return this._walletAssetManager;
    }

    async getVtxoManager(): Promise<VtxoManager> {
        if (this._vtxoManager) {
            return this._vtxoManager;
        }

        if (this._vtxoManagerInitializing) {
            return this._vtxoManagerInitializing;
        }

        this._vtxoManagerInitializing = Promise.resolve(
            new VtxoManager(this, this.settlementConfig),
        );

        try {
            const manager = await this._vtxoManagerInitializing;
            // Install the HD rotator once, AFTER baseline contracts are registered. Cache the
            // manager and flip the flag only after `install()` resolves, or a failing install
            // would silently disable HD rotation for this wallet's lifetime.
            if (this._receiveRotator && !this._receiveRotatorInstalled) {
                try {
                    await this._receiveRotator.install(this);
                } catch (installErr) {
                    await manager.dispose();
                    throw installErr;
                }
                this._receiveRotatorInstalled = true;
            }
            try {
                await this.installExecutorBoot();
            } catch (installErr) {
                await manager.dispose();
                throw installErr;
            }
            this._vtxoManager = manager;
            return manager;
        } finally {
            this._vtxoManagerInitializing = undefined;
        }
    }

    /** Also drops durable holds: a cleared wallet's holds would outlive their owner. */
    override async clear(): Promise<void> {
        try {
            await super.clear();
        } finally {
            const repository = this.reservationRepository;
            for (const { id } of (await repository?.getReservations()) ?? []) {
                await repository!.deleteReservation(id);
            }
        }
    }

    override async dispose(): Promise<void> {
        // First: the VtxoManager's dispose below waits for a poll, which may be refreshing.
        this._executorStopping = true;
        clearTimeout(this._collabExitTimer);
        this._collabExitTimer = undefined;
        await Promise.allSettled([...this.reservationWrites]);
        // Drain an in-flight restore so it can't hit torn-down managers (deadlock-free:
        // _runRestore never calls dispose()).
        await this._restores.pending?.catch(() => undefined);

        this._serverInfoUnsub?.();
        this._serverInfoUnsub = undefined;
        await this.settleServerInfoChanges();

        // Rotator first, so no late `vtxo_received` queues work and in-flight `createContract`
        // finishes before the contract manager goes. Its failure is rethrown at the end so the
        // rest of teardown still runs.
        let rotatorError: unknown;
        try {
            await this._receiveRotator?.dispose();
        } catch (error) {
            rotatorError = error;
        }
        this._executorBoardUnsub?.();
        this._executorBoardUnsub = undefined;
        this._executorBootInstalled = false;

        // Before the drain: it waits for an in-flight poll or settle, the producers of
        // post-board rotations.
        const manager =
            this._vtxoManager ??
            (this._vtxoManagerInitializing
                ? await this._vtxoManagerInitializing.catch(() => undefined)
                : undefined);
        try {
            if (manager) {
                await manager.dispose();
            }
        } catch {
            // best-effort teardown; ensure super.dispose() still runs
        } finally {
            this._vtxoManager = undefined;
            this._vtxoManagerInitializing = undefined;
            // They queue on the chain until they end; never reject.
            await this._executorBoot;
            await this._executorRefreshing;
            // Not a recovery's waits, for the lock or a batch: those must not hold the teardown.
            await this._collabExitPass;
            await this._collabExitSetup;
            this._executorBoot = undefined;
            // A task can queue another while it runs: drain until the chain stops moving. Never
            // rejects, and before the contract manager goes, which a drained rotation writes to.
            let chain: Promise<void>;
            do {
                chain = this._executorBoardChain;
                await chain;
            } while (chain !== this._executorBoardChain);
            await super.dispose();
        }

        if (rotatorError) {
            throw rotatorError;
        }
    }

    /**
     * Create a full wallet and initialize its background managers.
     *
     * @param config - Wallet configuration
     * @returns A wallet ready to query balances and send transactions
     * @example
     * ```typescript
     * const wallet = await Wallet.create({
     *   identity,
     *   operatorProvider: new RestOperatorProvider(),
     * });
     * ```
     */
    static create<T extends Wallet>(this: { prototype: T }, config: WalletConfig): Promise<T>;
    static create(config: WalletConfig): Promise<Wallet>;
    static async create(config: WalletConfig): Promise<Wallet> {
        if (
            config.onchainCosignMarginBlocks !== undefined &&
            (!Number.isInteger(config.onchainCosignMarginBlocks) ||
                config.onchainCosignMarginBlocks < 0)
        ) {
            throw new Error(
                `onchainCosignMarginBlocks must be a non-negative integer (got ${String(config.onchainCosignMarginBlocks)})`,
            );
        }
        // Programmer errors, not operational ones — surface them before any I/O.
        config = normalizeWalletConfigSpellings(config);
        if (
            config.lookAheadWindow !== undefined &&
            (!Number.isInteger(config.lookAheadWindow) || config.lookAheadWindow <= 0)
        ) {
            throw new Error(
                `lookAheadWindow must be a positive integer (got ${String(config.lookAheadWindow)})`,
            );
        }
        const birthday = config.birthday && birthdaySeconds(config.birthday);
        const pubkey = await config.identity.xOnlyPublicKey();
        if (!pubkey) {
            throw new Error("Invalid configured public key");
        }

        const setup = await ReadonlyWallet.setupWalletConfig(config, pubkey);

        // The operator expects forfeited funds at this address.
        const forfeitPubkey = toXOnly(hex.decode(setup.info.forfeitPubkey), "forfeit key");
        const forfeitAddress = Address(setup.network).decode(setup.info.forfeitAddress);
        const forfeitOutputScript = OutScript.encode(forfeitAddress);

        const serverUnrollScript = assertValidServerUnrollScript(
            setup.info.checkpointTapscript,
            setup.network,
            forfeitPubkey,
        );

        // HD boot wiring; `getVtxoManager()` installs the rotator lazily.
        const boot = await WalletReceiveRotator.resolveBoot(config, setup);

        // Wrap the resolved provider (or a static one over the wallet
        // identity, for the common non-HD wallet) with a keyring so
        // `claimCash` can import a foreign signable contract for recovery
        // and the signer router can resolve it. This does NOT feed HD
        // boarding/receive rotation — that still keys off `boot?.provider`
        // below — so a static wallet keeps its single fixed address.
        //
        // A failure here (a corrupt persisted keyring blob fails loud in
        // `parseSettings`) must not brick the wallet: the keyring is an
        // auxiliary recovery feature, and every consumer already degrades
        // without one — the router falls back to the bare provider,
        // `claimCash` reports swept funds as `recovery-failed`, and the
        // recovery pass never throws. Log and boot keyringless instead of
        // making the wallet's own funds unreachable.
        let keyring: KeyringDescriptorProvider | undefined;
        try {
            keyring = await KeyringDescriptorProvider.create(
                boot?.provider ?? (await StaticDescriptorProvider.create(config.identity)),
                setup.walletRepository,
            );
        } catch (error) {
            console.error(
                "Failed to load the keyring; arkcash recovery is unavailable this " +
                    "session. The persisted keyring settings are likely corrupt — " +
                    "in-flight arkcash recoveries stall until they are cleared and " +
                    "the notes re-claimed.",
                error,
            );
        }

        const wallet = new this(
            config.identity,
            setup.network,
            setup.onchainProvider,
            setup.arkProvider,
            setup.indexerProvider,
            setup.serverPubKey,
            boot?.offchainTapscript ?? setup.offchainTapscript,
            setup.boardingTapscript,
            serverUnrollScript,
            forfeitOutputScript,
            forfeitPubkey,
            setup.dustAmount,
            setup.walletRepository,
            setup.contractRepository,
            config.delegateProvider,
            config.watcherConfig,
            config.settlementConfig,
            setup.walletContractTimelocks,
            boot?.rotator,
            boot?.provider,
            keyring,
            config.lookAheadWindow,
            // Pinned at setup rather than refetched per round.
            {
                advertisedVtxoTreeExpiry: setup.info.vtxoTreeExpiry,
                ...(config.minBatchExpirySeconds !== undefined
                    ? { minSeconds: config.minBatchExpirySeconds }
                    : {}),
            },
            config.oneShotSubmit,
            setup.executorProvider,
        );
        wallet.lazyInitialization = config.lazyInitialization ?? false;
        wallet._serverInfoSource = setup.serverInfoSource;
        wallet._emulator = config.emulator;
        wallet._cosignMarginBlocks =
            config.onchainCosignMarginBlocks ?? DEFAULT_COSIGN_MARGIN_BLOCKS;
        // The response cleared construction validation — network/signer in
        // setupWalletConfig plus the checkpoint/forfeit parsing above — so it is
        // now safe to refresh the cached snapshot from live server-info.
        if (setup.serverInfoSource === "live") {
            const now = Date.now();
            await saveValidatedArkInfoSnapshot(setup.walletRepository, setup.info, now);
            wallet._serverInfoLastOnlineAt = now;
        } else {
            wallet._serverInfoLastOnlineAt = setup.serverInfoLastOnlineAt;
        }
        wallet.refreshDeprecatedSigners(setup.info);
        await wallet.loadBirthday(birthday, pubkey);
        wallet._operatorBoardingTimelock = toTimelock(setup.info.boardingExitDelay);
        // Re-derive signer-dependent state when the provider refetches info on DIGEST_MISMATCH.
        // Duck-typed: only RestOperatorProvider implements it.
        {
            const ap = setup.arkProvider as Partial<{
                onServerInfoChanged(
                    cb: (info: {
                        signerPubkey: string;
                        checkpointTapscript: string;
                        deprecatedSigners?: readonly { pubkey?: string; cutoffDate?: bigint }[];
                    }) => void,
                ): () => void;
            }>;
            if (typeof ap.onServerInfoChanged === "function") {
                wallet._serverInfoUnsub = ap.onServerInfoChanged((info) => {
                    wallet._serverInfoInFlight = wallet._serverInfoInFlight
                        .then(() => wallet.handleServerInfoChanged(info))
                        .catch(() => undefined);
                });
            }
        }

        // Restore the latest boarding address. Swapped here, after construction, because the
        // signer router's boarding fallback and the baseline boarding row must anchor to index 0.
        if (boot?.provider) {
            const resolvedBoarding = await resolveBoardingBootTapscript(
                setup.contractRepository,
                setup.serverPubKey,
                setup.boardingTapscript,
            );
            if (resolvedBoarding !== setup.boardingTapscript) {
                wallet.setBoardingTapscriptForRotation(resolvedBoarding);
            }
        }

        wallet.vtxoSyncOverlapMs = config.vtxoSyncOverlapMs;
        wallet.intentRepository = config.storage?.intentRepository;
        wallet.virtualTxRepository = config.storage?.virtualTxRepository;
        wallet.exitDataCapture = config.storage?.exitDataCapture;
        wallet._concurrentSpending = config.concurrentSpending === true;

        wallet.reservationRepository = config.storage?.vtxoReservationRepository;
        try {
            for (const reservation of (await wallet.reservationRepository?.getReservations()) ??
                []) {
                // Only two wallets sharing one store can write an overlap. Hold the union rather
                // than fail every start; a shared outpoint frees when its last owner releases.
                const keys = reservation.outpoints.map(({ txid, vout }) => `${txid}:${vout}`);
                if (keys.some((key) => wallet._heldOutpoints.has(key))) {
                    console.warn(`Reservation ${reservation.id} overlaps another`);
                }
                wallet.persistentReservations.set(
                    reservation.id,
                    reservation.outpoints.map(({ txid, vout }) => ({ txid, vout })),
                );
                for (const key of keys) {
                    wallet._heldOutpoints.add(key);
                    wallet.persistentReservedOutpoints.add(key);
                }
            }
        } catch (error) {
            await wallet.dispose().catch(() => undefined);
            throw error;
        }

        await wallet.getVtxoManager();
        return wallet;
    }

    /**
     * Convert this wallet to a readonly wallet.
     *
     * @returns A readonly wallet with the same configuration but readonly identity
     * @example
     * ```typescript
     * const wallet = await Wallet.create({ identity: MnemonicIdentity.fromMnemonic('abandon abandon...'), ... });
     * const readonlyWallet = await wallet.toReadonly();
     *
     * // Can query balance and addresses
     * const balance = await readonlyWallet.getBalance();
     * const address = await readonlyWallet.getAddress();
     *
     * // But cannot send transactions (type error)
     * // readonlyWallet.send(...); // TypeScript error
     * ```
     */
    async toReadonly(): Promise<ReadonlyWallet> {
        const readonlyIdentity: ReadonlyIdentity = hasToReadonly(this.identity)
            ? await this.identity.toReadonly()
            : this.identity; // Identity extends ReadonlyIdentity, so this is safe

        const readonly = new ReadonlyWallet(
            readonlyIdentity,
            this.network,
            this.onchainProvider,
            this.arkProvider,
            this.indexerProvider,
            this.operatorPubkey,
            this.offchainTapscript,
            this.boardingTapscript,
            this.dustAmount,
            this.walletRepository,
            this.contractRepository,
            this.delegateProvider,
            this.watcherConfig,
            this.walletContractTimelocks,
            this.executorProvider,
        );
        this.copySyncOverlapTo(readonly);
        // Carry the cached deprecated-signer set (with cutoffs) so the clone's
        // boarding watch path and spendability split match the source wallet's.
        (readonly as unknown as { _deprecatedSigners: Map<string, bigint> })._deprecatedSigners =
            new Map(this._deprecatedSigners);
        // The clone shares the repositories and writes its own baseline: it must skip the same rows.
        (readonly as unknown as { _storedBirthday?: Date })._storedBirthday = this._storedBirthday;
        (
            readonly as unknown as { _operatorBoardingTimelock?: RelativeTimelock }
        )._operatorBoardingTimelock = this._operatorBoardingTimelock;
        return readonly;
    }

    /** Returns the delegate manager when delegation support is configured. */
    async getDelegateManager(): Promise<IDelegateManager | undefined> {
        return this._delegateManager;
    }

    /** Returns the executor manager when an executor is configured. */
    async getExecutorManager(): Promise<IExecutorManager | undefined> {
        return this._executorManager;
    }

    /**
     * Settle boarding inputs and/or virtual outputs into a finalized mainnet transaction.
     *
     * `params.inputs` is **ungated** (how an escrowed deposit is recovered by hand), so
     * `settle({ inputs: await wallet.getVtxos() })` bypasses the gate; pass
     * {@link getSpendableVtxos} to settle "whatever is spendable".
     *
     * @param params - Optional settlement inputs and outputs. When omitted, the wallet settles all eligible funds.
     * @param eventCallback - Optional callback invoked for settlement stream events.
     * @param hooks - Optional phases for preparation and intent registration.
     * @returns The finalized Arkade transaction id
     */
    async settle(
        params?: SettleParams,
        eventCallback?: (event: SettlementEvent) => void,
        hooks?: { onPhase?: (phase: "preparing" | "registration_attempt") => void },
    ): Promise<string> {
        return this._withTxLock((release) => {
            hooks?.onPhase?.("preparing");
            const onRegistrationAttempt = hooks?.onPhase
                ? () => hooks.onPhase?.("registration_attempt")
                : undefined;
            return this._settleImpl(
                params,
                eventCallback,
                this._concurrentSpending ? release : undefined,
                onRegistrationAttempt,
            );
        });
    }

    /**
     * The `settle` of a collab-exit recovery: it releases the lock once the inputs are reserved,
     * so the wait for a batch holds up neither a send nor `dispose`. Nothing is registered once
     * `dispose` has begun. `onIntentStored` runs once a stored intent locks the inputs for every
     * other context too, if the wallet stores intents.
     */
    private settleCollabExitRecovery(
        params: SettleParams,
        onIntentStored: () => void,
    ): Promise<string> {
        const assertNotDisposed = () => {
            if (this._executorStopping) throw COLLAB_EXIT_DISPOSED;
        };
        return this._withTxLock((release) => {
            assertNotDisposed();
            let done!: () => void;
            this._collabExitSetup = new Promise<void>((resolve) => (done = resolve));
            const onReserved = () => {
                release();
                done();
            };
            return this._settleImpl(params, undefined, onReserved, () => {
                assertNotDisposed();
                // Without a repository nothing is stored, and another tab would register the coin
                // again, which makes the operator drop this intent.
                if (this.intentRepository) onIntentStored();
            }).finally(done);
        });
    }

    /**
     * Changes the mark of each collab-exit coin on its contract row, by which `collabExitOutcome`
     * tells the wallet's own batch from the executor's: every settle does, a manual one included.
     * A row that cannot be written does not keep the others from being written; the first failure
     * is thrown after them.
     */
    private async editCollabExitRecovery(
        /** The settle's own: asked again after a dispose, the wallet would start a new one. */
        manager: ContractManager,
        coins: readonly ExtendedVirtualCoin[],
        edit: CollabExitMarkEdit,
    ): Promise<void> {
        const scripts = [...new Set(coins.map((c) => c.script))];
        if (scripts.length === 0) return;
        const exits = (await manager.getContracts({ script: scripts })).filter(
            (row) => typeof row.metadata?.[COLLAB_EXIT_DESTINATION_KEY] === "string",
        );
        const failures: unknown[] = [];
        for (const { script } of exits) {
            await withCollabExitRows(async () => {
                // Read under the lock: a registration since the check above may have rewritten it.
                const [row] = await manager.getContracts({ script });
                if (!row) return;
                const stored = row.metadata?.[COLLAB_EXIT_RECOVERY_KEY];
                const marks = {
                    ...(typeof stored === "object" ? stored : undefined),
                } as Record<string, CollabExitRecoveryMark>;
                let changed = false;
                for (const coin of coins) {
                    if (coin.script !== script) continue;
                    const outpoint = `${coin.txid}:${coin.vout}`;
                    const next = edit(marks[outpoint]);
                    if (next === marks[outpoint]) continue;
                    changed = true;
                    if (next === undefined) delete marks[outpoint];
                    else marks[outpoint] = next;
                }
                if (!changed) return;
                await manager.updateContract(script, {
                    metadata: { ...row.metadata, [COLLAB_EXIT_RECOVERY_KEY]: marks },
                });
            }).catch((e) => failures.push(e));
        }
        if (failures.length > 0) throw failures[0];
    }

    private async _settleImpl(
        params?: SettleParams,
        eventCallback?: (event: SettlementEvent) => void,
        onReserved?: () => void,
        onRegistrationAttempt?: () => void,
    ): Promise<string> {
        const picked = params === undefined || isSdkPicked(params);
        if (params?.inputs) {
            await assertNoIntentLockedInputs(
                params.inputs.filter((input): input is ExtendedCoin => typeof input !== "string"),
                this.intentRepository,
            );
            assertNoPersistentReservation(
                params.inputs.filter((input): input is ExtendedCoin => typeof input !== "string"),
                this.persistentReservedOutpoints,
            );
            for (const input of params.inputs) {
                // validate arknotes inputs
                if (typeof input === "string") {
                    try {
                        ArkNote.fromString(input);
                    } catch (e) {
                        throw new Error(`Invalid arknote "${input}"`);
                    }
                }
            }
            void this.logUngatedInputs("settle({ inputs })", params.inputs as ExtendedCoin[]);
        }

        // Read once: `WalletReceiveRotator.rotate` mutates `offchainTapscript` without `_txLock`,
        // and a second read could mismatch `findDestinationOutputIndex` ("no output matches").
        const offchainAddress = await this.getAddress();
        const offchainPkScript = ArkAddress.decode(offchainAddress).pkScript;
        const offchainOutputScript = hex.encode(offchainPkScript);

        // if no params are provided, use all non-expired boarding inputs and offchain virtual outputs as inputs
        // and send all to the offchain address
        if (!params) {
            const { fees, vtxoMaxAmount } = await this.arkProvider.getInfo();
            const estimator = new Estimator(fees.intentFee);

            let amount = 0;

            const confirmedBoarding = (await this.getSelectableBoardingUtxos()).filter(
                (utxo) => utxo.status.confirmed,
            );
            const { expired, unknown } = await classifyBoardingExpiry(
                confirmedBoarding,
                () => this.onchainProvider.getChainTip(),
                this.onchainProvider.getMedianTimePast?.bind(this.onchainProvider),
            );
            const unsettleable = new Set(
                [...expired, ...unknown].map((utxo) => `${utxo.txid}:${utxo.vout}`),
            );
            const boardingUtxos = confirmedBoarding.filter(
                (utxo) => !unsettleable.has(`${utxo.txid}:${utxo.vout}`),
            );

            const filteredBoardingUtxos = [];
            for (const utxo of boardingUtxos) {
                const inputFee = estimator.evalOnchainInput({
                    amount: BigInt(utxo.value),
                });
                if (inputFee.satoshis >= utxo.value) {
                    // skip if fees are greater than the boarding input value
                    continue;
                }

                filteredBoardingUtxos.push(utxo);
                amount += utxo.value - inputFee.satoshis;
            }

            const vtxos = await this.getSpendableVtxos({
                withRecoverable: true,
                genericallySpendableOnly: true,
            });

            // Cap to the operator's registration size limit (MAX_VTXOS_PER_SETTLEMENT) and per-output
            // ceiling (vtxoMaxAmount; -1 = none), highest value first, counting only economic
            // VTXOs so an uneconomic prefix can't starve the rest. Boarding inputs are uncapped
            // but count toward the amount. Overflow settles on the next call.
            const filteredVtxos = [];
            for (const vtxo of byValueDescending(vtxos)) {
                if (filteredVtxos.length >= MAX_VTXOS_PER_SETTLEMENT) {
                    break;
                }
                const inputFee = estimator.evalOffchainInput(toOffchainInputFeeParams(vtxo));
                if (inputFee.satoshis >= vtxo.value) {
                    // skip if fees are greater than the virtual output value
                    continue;
                }

                const net = vtxo.value - inputFee.satoshis;
                // Skip, don't stop: a smaller VTXO can still fit. Compared post output fee,
                // which is what the operator actually receives.
                if (vtxoMaxAmount >= 0n) {
                    const projectedAmount = BigInt(amount + net);
                    const projectedOutputFee = estimator.evalOffchainOutput({
                        amount: projectedAmount,
                        script: offchainOutputScript,
                    });
                    if (projectedAmount - BigInt(projectedOutputFee.satoshis) > vtxoMaxAmount) {
                        continue;
                    }
                }

                filteredVtxos.push(vtxo);
                amount += net;
            }

            const inputs = [...filteredBoardingUtxos, ...filteredVtxos];
            if (inputs.length === 0) {
                throw new Error("No inputs found");
            }

            const output = {
                address: offchainAddress,
                amount: BigInt(amount),
            };

            const outputFee = estimator.evalOffchainOutput({
                amount: output.amount,
                script: offchainOutputScript,
            });

            output.amount -= BigInt(outputFee.satoshis);

            if (isSubdust(output.amount, this.dustAmount)) {
                throw new Error("Output amount is below dust limit");
            }

            params = {
                inputs,
                outputs: [output],
            };
        }

        params = {
            ...params,
            inputs: await refreshSweptStateOfExpiredInputs(this, params.inputs),
        };
        this._assertNotInFlight(params.inputs);

        const onchainOutputIndexes: number[] = [];
        const outputs: TransactionOutput[] = [];
        let hasOffchainOutputs = false;

        let recipientContext: RecipientArkadeAddressContext | undefined;
        for (const [index, output] of params.outputs.entries()) {
            let script: Bytes | undefined;

            // decode only: a binding failure must surface as its own error,
            // not fall through to the onchain branch
            let arkAddress: ArkAddress | undefined;
            try {
                arkAddress = ArkAddress.decode(output.address);
            } catch {
                arkAddress = undefined;
            }

            if (arkAddress) {
                recipientContext ??= this.recipientAddressContext();
                assertRecipientArkadeAddress(output.address, arkAddress, recipientContext);
                script = arkAddress.pkScript;
                hasOffchainOutputs = true;
            } else {
                const addr = Address(this.network).decode(output.address);
                script = OutScript.encode(addr);
                onchainOutputIndexes.push(index);
            }

            outputs.push({
                amount: output.amount,
                script,
            });
        }

        // if some of the inputs hold assets, build the asset packet and append as output
        // in the proof tx, there is a "fake" input at index 0
        // so the real coin indices are offset by +1
        const assetInputs = new Map<number, Asset[]>();
        for (let i = 0; i < params.inputs.length; i++) {
            if ("assets" in params.inputs[i]) {
                const assets = (params.inputs[i] as unknown as VirtualCoin).assets;
                if (assets && assets.length > 0) {
                    assetInputs.set(i + 1, assets);
                }
            }
        }

        let outputAssets: Asset[] | undefined;

        const assetOutputIndex = findDestinationOutputIndex(outputs, offchainPkScript);

        if (assetInputs.size > 0) {
            if (assetOutputIndex === -1) {
                throw new Error("Cannot assign assets: no output matches the destination address");
            }
            // collect all input assets and assign them to the destination output
            const allAssets = new Map<string, bigint>();
            for (const [, assets] of assetInputs) {
                for (const asset of assets) {
                    const existing = allAssets.get(asset.assetId) ?? 0n;
                    allAssets.set(asset.assetId, existing + asset.amount);
                }
            }

            outputAssets = [];
            for (const [assetId, amount] of allAssets) {
                outputAssets.push({ assetId, amount });
            }
        }

        const recipients: Recipient[] = params.outputs.map((output, i) => ({
            address: output.address,
            amount: Number(output.amount),
            assets: i === assetOutputIndex ? outputAssets : undefined,
        }));

        if (outputAssets && outputAssets.length > 0) {
            const assetPacket = createAssetPacket(assetInputs, recipients);
            outputs.push(Extension.create([assetPacket]).txOut());
        }

        // session holds the state of the musig2 signing process of the virtual output tree
        let session: SignerSession | undefined;
        const signingPublicKeys: string[] = [];
        if (hasOffchainOutputs) {
            session = this.identity.signerSession();
            signingPublicKeys.push(hex.encode(await session.getPublicKey()));
        }

        // SDK picks were read through the contract manager, so they already carry the tweaks.
        if (!picked) {
            params = { ...params, inputs: await withOperatorKeyTweaks(this, params.inputs) };
        }

        const [intent, deleteIntent] = await Promise.all([
            this.makeRegisterIntentSignature(
                params.inputs,
                outputs,
                onchainOutputIndexes,
                signingPublicKeys,
            ),
            this.makeDeleteIntentSignature(params.inputs),
        ]);

        // Client-side key: the proof's txid (NArk parity).
        // Falls back to a deterministic outpoint digest if the special
        // intent PSBT can't be decoded — keeps persistence resilient.
        let intentTxId: string;
        try {
            intentTxId = Transaction.fromPSBT(base64.decode(intent.proof)).id;
        } catch {
            intentTxId = params.inputs
                .map((i) => `${i.txid}:${i.vout}`)
                .sort()
                .join("|");
        }

        // Last check before anything leaves the wallet: `updateDbAfterSettle` re-annotates these
        // inputs only after the batch finalized. After the cheap local validation, before the
        // intent; arknotes and boarding inputs carry no vtxo script.
        const settleInputVtxos = params.inputs.filter(isVirtualCoin);
        const contractManager = await this.getContractManager();
        await contractManager.assertAnnotatable(settleInputVtxos);
        // Immature timelocks otherwise register fine and are refused by the operator, unhelpfully.
        // Only certain handlers answer, so a no-op for ordinary coins.
        await contractManager.assertSpendableNow?.(settleInputVtxos, async () =>
            hex.encode(await this.identity.xOnlyPublicKey()),
        );

        // After the last await before the inputs go pending, so a hold placed during signing is
        // caught; a throw here leaves nothing pending, so the holder can spend them.
        await assertNoIntentLockedInputs(params.inputs, this.intentRepository);
        assertNoPersistentReservation(params.inputs, this.persistentReservedOutpoints);
        if (picked) this._assertNotHeld(params.inputs);
        // Hide the inputs from concurrent getVtxos() callers before the intent registers, and
        // claim them before the first persist so reconciliation never races this settle.
        this._addPendingSpends(params.inputs);
        const boardingKeys = onReserved
            ? coinKeys(params.inputs.filter((i) => !isVirtualCoin(i)))
            : [];
        for (const key of boardingKeys) this._pendingSpendOutpoints.add(key);
        const settlingKeys = params.inputs.map((i) => `${i.txid}:${i.vout}`);
        for (const key of settlingKeys) this._settlingOutpoints.add(key);
        onReserved?.();
        const topics = [
            ...signingPublicKeys,
            ...params.inputs.map((input) => `${input.txid}:${input.vout}`),
        ];

        const abortController = new AbortController();
        let stream: AsyncIterableIterator<SettlementEvent> | undefined;
        // Set just before registering: a failure earlier has no batch registration to delete.
        let registering = false;
        let recoveryProofStored = false;
        // Names this attempt's entry on the collab-exit rows. Not the proof txid: two settles of
        // the same inputs to the same onchain outputs can share that.
        const attemptId = getRandomId();
        // Set just before Batch.join: from then on a batch may commit although the join fails.
        let joining = false;
        // The batch that took the intent. Once arkd reports it failed, at any step, no batch
        // settles the inputs: arkd settles no coin with a batch it reported failed, and never
        // queues a started batch's intents again.
        let batchId: string | undefined;
        let batchFailed = false;
        // Set once Batch.join returns: the batch is committed on-chain and no
        // local cleanup failure may cancel it. Authoritative in memory even if
        // the hook's terminal repo write failed, which repo state can't tell us.
        let committedTxid: string | undefined;

        try {
            await this.persistIntentSnapshot(
                intentTxId,
                "waiting_to_submit",
                intent,
                deleteIntent,
                params.inputs,
                undefined,
                true,
            );
            recoveryProofStored = true;
            // After the intent is stored, so a mark never lacks one, and before registering.
            await this.editCollabExitRecovery(
                contractManager,
                settleInputVtxos,
                collabExitMark.begin(attemptId, intentTxId),
            );
            stream = this.arkProvider.getEventStream(abortController.signal, topics);
            // Subscribe before safeRegisterIntent can trigger operator-side batch events.
            const primedStream = Batch.prime(stream);

            onRegistrationAttempt?.();
            registering = true;
            const intentId = await this.safeRegisterIntent(intent, params.inputs);

            await this.persistIntentSnapshot(
                intentTxId,
                "waiting_for_batch",
                intent,
                deleteIntent,
                params.inputs,
                { registrationId: intentId },
            );

            // SDK-owned intent persistence runs from the awaited batch hooks;
            // the caller's eventCallback stays purely observational.
            const handler = wrapHandlerWithIntentPersistence(
                this.createBatchHandler(intentId, params.inputs, recipients, session),
                { intentRepository: this.intentRepository, intentTxId },
            );

            const tracked: Batch.Handler = {
                ...handler,
                onBatchStarted: async (event) => {
                    const result = await handler.onBatchStarted(event);
                    if (!result.skip) batchId = event.id;
                    return result;
                },
                onBatchFailed: async (event) => {
                    if (event.id === batchId) batchFailed = true;
                    // Throws: without it `join` would carry on past the failure.
                    await handler.onBatchFailed?.(event);
                },
            };

            joining = true;
            const commitmentTxid = await Batch.join(primedStream, tracked, {
                abortController,
                skipVtxoTreeSigning: !hasOffchainOutputs,
                // async so a synchronous throw becomes a rejection Batch.join
                // swallows, keeping the observational callback off the stream path.
                eventCallback:
                    eventCallback &&
                    (async (event) => {
                        await eventCallback(event);
                    }),
            });
            committedTxid = commitmentTxid;

            // Bookkeeping only: the batch is committed, so a failed write must not fail the settle.
            await this.editCollabExitRecovery(
                contractManager,
                settleInputVtxos,
                collabExitMark.commit(commitmentTxid),
            ).catch((e) =>
                console.warn(`Failed to record the collab exit recovery ${commitmentTxid}`, e),
            );
            await this.updateDbAfterSettle(contractManager, params.inputs, commitmentTxid);

            await this.maybeRotateBoardingAfterBoard(params.inputs);

            return commitmentTxid;
        } catch (error) {
            if (committedTxid !== undefined) {
                // Committed, then a local step threw: the settlement stands, never cancel it.
                // Re-persist success in case the hook's write failed (no-op if it landed).
                await this.persistIntentSnapshot(
                    intentTxId,
                    "batch_succeeded",
                    intent,
                    deleteIntent,
                    params.inputs,
                    { commitmentTransactionId: committedTxid },
                );
                throw error;
            }
            // Failed deletion leaves the durable input locks for reconciliation to retry.
            const inputIds = params.inputs.map((i) => `${i.txid}:${i.vout}`).join(",");
            let released = !registering;
            // Whether no batch can have settled the inputs. Only `Batch.join` signs for one, so
            // before it the answer is yes whatever the delete says, as after our batch was
            // reported failed, since arkd settles no coin with such a batch. Otherwise only a
            // delete that worked says so: "no matching intents" is also what a batch that took
            // it answers.
            let unspent = !joining || batchFailed;
            if (registering) {
                try {
                    await this.arkProvider.deleteIntent(deleteIntent);
                    released = true;
                    unspent = true;
                } catch (e) {
                    if (isNoMatchingIntentsError(e)) {
                        released = true;
                    } else {
                        console.warn(
                            `Failed to delete intent after settle failure for inputs [${inputIds}]; intent may linger on server and cause 'duplicated input' on next settle`,
                            e,
                        );
                    }
                }
            }
            // Takes off only what this attempt listed, so a partial `begin` goes too.
            if (unspent) {
                await this.editCollabExitRecovery(
                    contractManager,
                    settleInputVtxos,
                    collabExitMark.abandon(attemptId),
                ).catch((e) =>
                    console.warn("Failed to clear the record of a failed collab exit recovery", e),
                );
            }
            if (released && recoveryProofStored) {
                await this.persistIntentSnapshot(
                    intentTxId,
                    "cancelled",
                    intent,
                    deleteIntent,
                    params.inputs,
                    {
                        cancellationReason: error instanceof Error ? error.message : String(error),
                    },
                );
            }
            throw error;
        } finally {
            // Clear first so a synchronous handler firing from abort() never sees stale state.
            this._removePendingSpends(params.inputs);
            for (const key of boardingKeys) this._pendingSpendOutpoints.delete(key);
            for (const key of settlingKeys) this._settlingOutpoints.delete(key);
            // abort() covers a started generator; return() also releases one that never ran.
            abortController.abort();
            await stream?.return?.().catch(() => {});
        }
    }

    /**
     * Rotate-on-board: the boarding analogue of {@link WalletReceiveRotator}'s L2 rotation.
     * Boarding has no on-chain receive event (the watcher sees only the L2 indexer), so a settle
     * consuming a boarding UTXO (a non-VTXO, non-arknote input) is the trigger. No-op without a
     * descriptor provider. Best-effort: the settle has committed, so failures are only logged.
     *
     * With an executor the rotation runs in the background, as its watch is a network round the
     * settle (and the tx lock it holds) must not wait on. The old key's delegated address stays
     * displayed, still watched, until the new watch exists: the brief reuse is intended.
     */
    private async maybeRotateBoardingAfterBoard(inputs: SettleParams["inputs"]): Promise<void> {
        if (!this._descriptorProvider) return;
        const consumedBoarding = inputs.some(
            (input) => typeof input !== "string" && !isVirtualCoin(input),
        );
        if (!consumedBoarding) return;
        const rotation = this.onBoardChain(async () => {
            try {
                await this.rotateBoarding();
            } catch (e) {
                console.warn("Failed to rotate boarding address after board", e);
            }
        });
        if (!this._executorManager) await rotation;
    }

    private async handleSettlementFinalizationEvent(
        event: BatchFinalizationEvent,
        inputs: SettleParams["inputs"],
        forfeitOutputScript: Bytes,
        expectedRecipients: Recipient[],
        connectorsGraph?: TxTree,
        validatedCommitmentTxid?: string,
    ) {
        // the signed forfeits transactions to submit
        const signedForfeits: string[] = [];

        let settlementPsbt = Transaction.fromPSBT(base64.decode(event.commitmentTx));
        assertFinalCommitmentMatchesValidated(
            settlementPsbt,
            validatedCommitmentTxid,
            "settlement finalization",
        );

        // No validated txid ⇒ tree signing never ran (onchain-only settle), so check recipients
        // here, before any signature (boarding or forfeit) is handed over.
        if (!validatedCommitmentTxid && expectedRecipients.length > 0) {
            validateBatchRecipientsWithoutTree(settlementPsbt, expectedRecipients, this.network);
        }
        let hasBoardingUtxos = false;

        let connectorIndex = 0;

        const connectorsLeaves = connectorsGraph?.leaves() || [];

        for (const input of inputs) {
            // boarding input, we need to sign the settlement tx
            if (!isVirtualCoin(input)) {
                let matched = false;
                for (let i = 0; i < settlementPsbt.inputsLength; i++) {
                    const settlementInput = settlementPsbt.getInput(i);

                    if (!settlementInput.txid || settlementInput.index === undefined) {
                        throw new Error(
                            "The server returned incomplete data. No settlement input found in the PSBT",
                        );
                    }
                    const inputTxId = hex.encode(settlementInput.txid);
                    if (inputTxId !== input.txid) continue;
                    if (settlementInput.index !== input.vout) continue;
                    // input found in the settlement tx, sign it
                    settlementPsbt.updateInput(i, {
                        tapLeafScript: [input.forfeitTapLeafScript],
                        sighashType: SigHash.DEFAULT,
                    });
                    const script = settlementPsbt.getInput(i).witnessUtxo?.script;
                    if (!script) {
                        throw new Error(
                            "The server returned incomplete data. Settlement input is missing witnessUtxo.script",
                        );
                    }
                    settlementPsbt = await this._signerRouter.sign(settlementPsbt, [
                        { index: i, lookupScript: script },
                    ]);
                    // The signer router silently skips inputs it can't resolve,
                    // which would leave this boarding input unsigned and cause
                    // arkd to reject it as "not a wallet script". Fail early.
                    if (!settlementPsbt.getInput(i).tapScriptSig?.length) {
                        throw new Error(await this.unsignableBoardingInputError(input, script));
                    }
                    hasBoardingUtxos = true;
                    matched = true;
                    break;
                }

                // Else the forfeits settle and this input is left behind. Arknotes spend no
                // commitment input, so they're exempt.
                if (!matched && !(input instanceof ArkNote)) {
                    throw new Error(
                        `boarding input ${input.txid}:${input.vout} is not an input of the commitment tx`,
                    );
                }

                continue;
            }

            if (!requiresForfeit(input) || isSubdust({ value: input.value }, this.dustAmount)) {
                // swept, unrolled or subdust coin, we don't need to create a forfeit tx
                continue;
            }

            if (connectorsLeaves.length === 0) {
                throw new Error("connectors not received");
            }

            if (connectorIndex >= connectorsLeaves.length) {
                throw new Error("not enough connectors received");
            }

            const connectorLeaf = connectorsLeaves[connectorIndex];
            const connectorTxId = connectorLeaf.id;
            const connectorOutput = connectorLeaf.getOutput(0);
            if (!connectorOutput) {
                throw new Error("connector output not found");
            }

            const connectorAmount = connectorOutput.amount;
            const connectorPkScript = connectorOutput.script;

            if (!connectorAmount || !connectorPkScript) {
                throw new Error("invalid connector output");
            }

            connectorIndex++;

            let forfeitTx = buildForfeitTx(
                [
                    {
                        txid: input.txid,
                        index: input.vout,
                        witnessUtxo: {
                            amount: BigInt(input.value),
                            script: VtxoScript.decode(input.tapTree).pkScript,
                        },
                        sighashType: SigHash.DEFAULT,
                        tapLeafScript: [input.forfeitTapLeafScript],
                    },
                    {
                        txid: connectorTxId,
                        index: 0,
                        witnessUtxo: {
                            amount: connectorAmount,
                            script: connectorPkScript,
                        },
                    },
                ],
                forfeitOutputScript,
            );

            // do not sign the connector input
            forfeitTx = await this._signerRouter.sign(forfeitTx, [
                {
                    index: 0,
                    lookupScript: VtxoScript.decode(input.tapTree).pkScript,
                },
            ]);

            signedForfeits.push(base64.encode(forfeitTx.toPSBT()));
        }

        if (signedForfeits.length > 0 || hasBoardingUtxos) {
            await this.arkProvider.submitSignedForfeitTxs(
                signedForfeits,
                hasBoardingUtxos ? base64.encode(settlementPsbt.toPSBT()) : undefined,
            );
        }
    }

    // Best-effort: every enrichment is guarded so a secondary failure can't
    // mask the original signing error.
    private async unsignableBoardingInputError(
        input: { txid: string; vout: number },
        script: Bytes,
    ): Promise<string> {
        const scriptHex = hex.encode(script);
        let unresolvedAddress = "<undecodable>";
        try {
            unresolvedAddress = Address(this.network).encode(OutScript.decode(script));
        } catch {}
        let recognized = "<unavailable>";
        try {
            const current = await this.getBoardingAddress();
            const all = await this.getBoardingAddresses();
            recognized = `current=${current}; all=[${all.join(", ")}]`;
        } catch {}
        return (
            `failed to sign boarding input ${input.txid}:${input.vout}: ` +
            `signer did not recognize script ${scriptHex} (${unresolvedAddress}); ` +
            `would have reached arkd unsigned and been rejected as "not a wallet script". ` +
            `Recognized boarding addresses: ${recognized}. ` +
            `Likely a rotated boarding address with a missing contract row.`
        );
    }

    /**
     * Create a batch event handler for settlement flows.
     *
     * @param intentId - The intent ID.
     * @param inputs - Inputs used by the intent.
     * @param expectedRecipients - Expected recipients to validate in the virtual output tree.
     * @param session - Optional musig2 signing session. When omitted, signing steps are skipped.
     */
    createBatchHandler(
        intentId: string,
        inputs: ExtendedCoin[],
        expectedRecipients: Recipient[],
        session?: SignerSession,
    ): Batch.Handler {
        let sweepTapTreeRoot: Uint8Array | undefined;
        // Assigned only after the tree it commits to has been validated, so it
        // always names a commitment tx this handler has checked.
        let validatedCommitmentTxid: string | undefined;
        return {
            onBatchStarted: async (event: BatchStartedEvent): Promise<{ skip: boolean }> => {
                const utf8IntentId = new TextEncoder().encode(intentId);
                const intentIdHash = sha256(utf8IntentId);
                const intentIdHashStr = hex.encode(intentIdHash);

                // check if our intent ID hash matches any in the event
                const skip = !event.intentIdHashes.includes(intentIdHashStr);

                if (skip) {
                    return { skip };
                }

                if (!this.arkProvider) {
                    throw new Error("Operator provider not configured");
                }

                // Bound the expiry before confirming, so a rejected round is
                // never confirmed to the operator.
                const timelock = assertValidBatchExpiry(
                    event.batchExpiry,
                    resolveBatchExpiryPolicy(this.network, this.batchExpiryPolicy),
                );

                await this.arkProvider.confirmRegistration(intentId);

                const sweepTapscript = CSVMultisigTapscript.encode({
                    timelock,
                    pubkeys: [this.forfeitPubkey],
                }).script;

                sweepTapTreeRoot = tapLeafHash(sweepTapscript);

                return { skip: false };
            },
            onTreeSigningStarted: async (
                event: TreeSigningStartedEvent,
                vtxoTree: TxTree,
            ): Promise<{ skip: boolean }> => {
                if (!session) {
                    return { skip: true };
                }
                if (!sweepTapTreeRoot) {
                    throw new Error("Sweep tap tree root not set");
                }

                const xOnlyPublicKeys = event.cosignersPublicKeys.map((k) =>
                    hex.encode(toXOnly(hex.decode(k), "cosigner key")),
                );
                const signerPublicKey = await session.getPublicKey();
                const xonlySignerPublicKey = toXOnly(signerPublicKey, "signer key");

                if (!xOnlyPublicKeys.includes(hex.encode(xonlySignerPublicKey))) {
                    // not a cosigner, skip the signing
                    return { skip: true };
                }

                // validate the unsigned virtual output tree
                const commitmentTx = Transaction.fromPSBT(
                    base64.decode(event.unsignedCommitmentTx),
                );
                validateVtxoTxGraph(vtxoTree, commitmentTx, sweepTapTreeRoot);

                // validate that all expected receivers are in the virtual output tree with correct amounts and assets
                if (expectedRecipients && expectedRecipients.length > 0) {
                    validateBatchRecipients(
                        commitmentTx,
                        vtxoTree.leaves(),
                        expectedRecipients,
                        this.network,
                    );
                }

                const sharedOutput = commitmentTx.getOutput(0);
                if (!sharedOutput?.amount) {
                    throw new Error("Shared output not found");
                }

                validatedCommitmentTxid = commitmentTx.id;

                await session.init(vtxoTree, sweepTapTreeRoot, sharedOutput.amount);

                const pubkey = hex.encode(await session.getPublicKey());
                const nonces = await session.getNonces();

                await this.arkProvider.submitTreeNonces(event.id, pubkey, nonces);

                return { skip: false };
            },
            onTreeNonces: async (event: TreeNoncesEvent): Promise<{ fullySigned: boolean }> => {
                if (!session) {
                    return { fullySigned: true }; // Signing complete (no signing needed)
                }

                const { hasAllNonces } = await session.aggregatedNonces(event.txid, event.nonces);

                // wait to receive and aggregate all nonces before sending signatures
                if (!hasAllNonces) return { fullySigned: false };

                const signatures = await session.sign();
                const pubkey = hex.encode(await session.getPublicKey());

                await this.arkProvider.submitTreeSignatures(event.id, pubkey, signatures);
                return { fullySigned: true };
            },
            onBatchFinalization: async (
                event: BatchFinalizationEvent,
                _?: TxTree,
                connectorTree?: TxTree,
            ): Promise<void> => {
                if (!this.forfeitOutputScript) {
                    throw new Error("Forfeit output script not set");
                }

                if (connectorTree) {
                    validateConnectorsTxGraph(event.commitmentTx, connectorTree);
                }

                await this.handleSettlementFinalizationEvent(
                    event,
                    inputs,
                    this.forfeitOutputScript,
                    expectedRecipients,
                    connectorTree,
                    validatedCommitmentTxid,
                );
            },
        };
    }

    /**
     * Signing jobs keyed by each input's own `witnessUtxo.script`; inputs without one
     * (cosigner/connector) are silently omitted.
     */
    private inputSigningJobsFromWitnessUtxos(
        tx: Transaction,
        indexes?: number[],
    ): InputSigningJob[] {
        const candidateIndexes = indexes ?? Array.from({ length: tx.inputsLength }, (_, i) => i);
        const jobs: InputSigningJob[] = [];
        for (const index of candidateIndexes) {
            const script = tx.getInput(index).witnessUtxo?.script;
            if (script) jobs.push({ index, lookupScript: script });
        }
        return jobs;
    }

    /**
     * Persists before registration; later snapshots are best effort.
     * Preserves fields the event reducer already wrote.
     */
    private async persistIntentSnapshot(
        intentTxId: string,
        state: BatchRegistrationState,
        intent: SignedProof<Proof.RegisterMessage>,
        deleteIntent: SignedProof<Proof.DeleteMessage>,
        inputs: ExtendedCoin[],
        patch?: Partial<BatchRegistration>,
        required = false,
    ): Promise<void> {
        const repo = this.intentRepository;
        if (!repo) return;
        try {
            const now = Date.now();
            let existing: BatchRegistration | undefined = (
                await collectBatchRegistrations(repo, { proofTxIds: [intentTxId] })
            )[0];
            if (required && existing) {
                if (!isTerminalBatchRegistrationState(existing.state)) {
                    throw new Error(
                        `Settlement proof ${intentTxId} already has a pending registration`,
                    );
                }
                existing = undefined;
            }
            // Terminal is sticky: a later step throwing into settle()'s catch passes "cancelled",
            // which must not clobber a `batch_succeeded` whose money already moved.
            if (existing && isTerminalBatchRegistrationState(existing.state)) {
                return;
            }
            await repo.saveBatchRegistration({
                ...(existing ?? {}),
                proofTxId: intentTxId,
                registerProof: intent.proof,
                registerProofMessage: Proof.encodeMessage(intent.message),
                deleteProof: deleteIntent.proof,
                deleteProofMessage: Proof.encodeMessage(deleteIntent.message),
                proofInputs: inputs.map((i) => ({
                    txid: i.txid,
                    vout: i.vout,
                })),
                partialForfeits: existing?.partialForfeits ?? [],
                createdAt: existing?.createdAt ?? now,
                updatedAt: now,
                state,
                ...patch,
            });
        } catch (e) {
            if (required) throw e;
            console.error(`Failed to persist intent ${intentTxId} (state=${state})`, e);
        }
    }

    async signInputsByWitnessScript(tx: Transaction): Promise<Transaction> {
        const signed = await this._signerRouter.sign(
            tx,
            this.inputSigningJobsFromWitnessUtxos(tx),
            {
                onUnknownScript: "sign",
            },
        );
        return signed as Transaction;
    }

    async signOnchainBoardingTx(tx: Transaction): Promise<Transaction> {
        const signed = await this._signerRouter.sign(tx, this.inputSigningJobsFromWitnessUtxos(tx));
        return signed as Transaction;
    }

    /** @see IWallet.cosignOnchainTx */
    async cosignOnchainTx(
        psbt: string | Transaction,
        options?: CosignOnchainOptions,
    ): Promise<string> {
        const validUntil = captureSendDeadline(options?.validUntil);
        let handedToProvider = false;
        const submission = {
            validUntil,
            beforeSubmit: () => {
                handedToProvider = true;
            },
        };
        try {
            assertSendDeadline(validUntil);
            const tx =
                typeof psbt === "string" ? SdkTransaction.fromPSBT(base64.decode(psbt)) : psbt;
            return await this._withTxLock(async () => {
                await (await this.getContractManager()).syncOnchain();
                return this._cosignOnchainTxImpl(tx, submission);
            });
        } catch (error) {
            if (validUntil === undefined) throw error;
            if (!handedToProvider) {
                if (error instanceof SendDeadlineExceededError) throw error;
                throw new OnchainCosignNotSubmittedError(error);
            }
            if (
                error instanceof SendDeadlineExceededError ||
                error instanceof OnchainCosignNotSubmittedError
            ) {
                throw new OnchainCosignAmbiguousError(error.message, { cause: error });
            }
            throw error;
        }
    }

    /** @see IWallet.sendOnchain */
    async sendOnchain(params: SendOnchainParams): Promise<string> {
        if (params.sweepTo && params.outputs.length > 0) {
            throw new Error("sendOnchain: sweepTo requires empty outputs");
        }
        if (!params.sweepTo && params.outputs.length === 0) {
            throw new OnchainCosignPreflightError("no outputs and no sweepTo");
        }
        const build = async (sync: boolean) => {
            try {
                return await this._buildOnchainSpend(params, sync);
            } catch (e) {
                if (e instanceof OnchainCosignPreflightError) throw e;
                const reason = e instanceof Error ? e.message : String(e);
                throw new OnchainCosignPreflightError(reason, { cause: e });
            }
        };
        // A spend the coins cannot fund fails here instead of queueing behind a settle.
        await build(true);
        // No second sync: the wallet's own spends while this waited are already stored.
        return this._withTxLock(async () => this._cosignOnchainTxImpl(await build(false)));
    }

    /**
     * Whether {@link sendOnchain} could build this spend now: the same preflight, signing and
     * submitting nothing. With no stored onchain coin it answers without a network call.
     * @internal
     */
    async canSendOnchain(params: SendOnchainParams): Promise<boolean> {
        if (params.sweepTo ? params.outputs.length > 0 : params.outputs.length === 0) return false;
        try {
            if ((await this.onchainCoins(await this.getContractManager())).length === 0) {
                return false;
            }
            await this._buildOnchainSpend(params, true);
            return true;
        } catch {
            return false;
        }
    }

    private async _buildOnchainSpend(
        { outputs, inputs, sweepTo }: SendOnchainParams,
        sync: boolean,
    ): Promise<Transaction> {
        const manager = await this.getContractManager();
        const named = inputs && new Set(inputs.map(vtxoOutpoint));
        if (sync && named) {
            // Scoped, so the VtxoManager sweep does not repeat its full sync; still needed
            // because an indexer-written unrolled row carries no confirmation height.
            const owners = (await this.onchainCoins(manager))
                .filter(({ coin }) => named.has(vtxoOutpoint(coin)))
                .map(({ contract }) => contract.script);
            if (owners.length > 0) await manager.syncOnchain([...new Set(owners)]);
        } else if (sync) {
            await manager.syncOnchain();
        }
        const [tip, locked, delegated] = await Promise.all([
            this.onchainProvider.getChainTip(),
            this.lockedOutpoints(),
            this.liveDelegatedBoardingTrees(),
        ]);
        const dropped = new Map<string, string>();
        const candidates = (await this.onchainCoins(manager))
            .filter(({ coin, contract, script }) => {
                if (named) return named.has(vtxoOutpoint(coin));
                // a live watch's deposits are the executor's to board
                return (
                    isContractGenericallySpendable(contract) &&
                    !delegated.has(hex.encode(script.encode()))
                );
            })
            .filter(({ coin, contract }) => {
                const key = vtxoOutpoint(coin);
                // arkd refuses to cosign an input queued for a batch.
                if (locked.has(key) || this._pendingSpendOutpoints.has(key)) {
                    dropped.set(key, `${key} is locked by an in-flight settlement`);
                    return false;
                }
                try {
                    assertCosignable(coin, exitCsvOf(contract), tip, this._cosignMarginBlocks);
                    return true;
                } catch (e) {
                    if (e instanceof OnchainCosignPreflightError) {
                        dropped.set(vtxoOutpoint(coin), e.reason);
                    }
                    return false;
                }
            })
            .sort((a, b) => b.coin.value - a.coin.value);
        if (named) {
            const found = new Set(candidates.map(({ coin }) => vtxoOutpoint(coin)));
            const reasons = [...named]
                .filter((o) => !found.has(o))
                .map((o) => dropped.get(o) ?? `${o} is not a known unspent onchain coin`);
            if (reasons.length > 0) throw new OnchainCosignPreflightError(reasons.join("; "));
        }
        const feeRate = await providerFeeRate(this.onchainProvider);
        const tx = new SdkTransaction({ version: 2 });

        if (sweepTo) {
            // The largest first; whatever exceeds arkd's input cap waits for the next sweep.
            const swept = candidates.slice(0, MAX_COSIGN_INPUTS);
            for (const { coin } of swept) {
                tx.addInput({ txid: hex.decode(coin.txid), index: coin.vout });
            }
            const total = swept.reduce((sum, { coin }) => sum + coin.value, 0);
            const amount = total - estimateOnchainCosignFee(swept.length, 1, feeRate);
            if (swept.length === 0 || amount < Number(this.dustAmount)) {
                throw new OnchainCosignPreflightError("nothing to sweep");
            }
            tx.addOutputAddress(sweepTo, BigInt(amount), this.network);
            return tx;
        }

        for (const o of outputs) tx.addOutputAddress(o.address, BigInt(o.amount), this.network);
        const want = outputs.reduce((sum, o) => sum + o.amount, 0);
        let have = 0;
        let fee = 0;
        for (const { coin } of candidates.slice(0, MAX_COSIGN_INPUTS)) {
            tx.addInput({ txid: hex.decode(coin.txid), index: coin.vout });
            have += coin.value;
            fee = estimateOnchainCosignFee(tx.inputsLength, outputs.length + 1, feeRate);
            if (have >= want + fee) break;
        }
        if (have < want + fee || tx.inputsLength === 0) {
            const cap =
                candidates.length > MAX_COSIGN_INPUTS ? ` in ${MAX_COSIGN_INPUTS} inputs` : "";
            throw new OnchainCosignPreflightError(
                `insufficient onchain funds${cap}: have ${have}, need ${want + fee}`,
            );
        }
        const change = have - want - fee;
        if (change >= Number(this.dustAmount)) {
            tx.addOutputAddress(await this.getBoardingAddress(), BigInt(change), this.network);
        }
        return tx;
    }

    private async _cosignOnchainTxImpl(
        tx: Transaction,
        submission?: Pick<OnchainSpendDeps, "validUntil" | "beforeSubmit">,
    ): Promise<string> {
        const manager = await this.getContractManager();
        const tip = await this.onchainProvider.getChainTip();
        const owned = new Map(
            (await this.onchainCoins(manager)).map((c) => [vtxoOutpoint(c.coin), c]),
        );
        const emulated = emulatorInputIndexes(tx);
        const arkInputs = new Set<number>();
        const ownedIndexes: number[] = [];
        const spent: Outpoint[] = [];
        let inSum = 0n;

        for (let i = 0; i < tx.inputsLength; i++) {
            const input = tx.getInput(i);
            const outpoint = { txid: hex.encode(input.txid!), vout: input.index! };
            const mine = owned.get(vtxoOutpoint(outpoint));
            if (!mine) {
                if (!input.witnessUtxo) {
                    throw new OnchainCosignPreflightError(
                        `input ${i} (${vtxoOutpoint(outpoint)}) has no witnessUtxo`,
                    );
                }
                inSum += input.witnessUtxo.amount;
                continue;
            }
            const { coin, contract, script } = mine;
            const path = contractHandlers.get(contract.type)!.selectPath(script, contract, {
                collaborative: true,
                currentTime: Date.now(),
                blockHeight: tip.height,
                vtxo: coin,
            });
            if (!path) {
                throw new OnchainCosignPreflightError(
                    `no collaborative path for ${vtxoOutpoint(outpoint)}`,
                );
            }
            assertCosignable(coin, exitCsvOf(contract), tip, this._cosignMarginBlocks);
            prepareOwnedInput(tx, { index: i, coin, path, tapTree: script.encode() });
            if (!emulated.has(i)) arkInputs.add(i);
            ownedIndexes.push(i);
            spent.push(outpoint);
            inSum += BigInt(coin.value);
        }
        let outSum = 0n;
        for (let i = 0; i < tx.outputsLength; i++) outSum += tx.getOutput(i).amount ?? 0n;
        if (outSum > inSum) throw new Error(`outputs ${outSum} exceed inputs ${inSum}`);

        // Includes deprecated keys past their cutoff, which the operator no longer signs with; the
        // emulator can't sign them either, so routing one to the operator only changes the refusal.
        const operated = operatorCosignedInputs(tx, [
            this._operatorPubkey,
            ...[...this._deprecatedSigners.keys()].map((k) => hex.decode(k)),
        ]);
        const viaOperator = emulated.size > 0 && operated.size === emulated.size;
        if ((arkInputs.size > 0 || viaOperator) && tx.inputsLength > MAX_COSIGN_INPUTS) {
            throw new OnchainCosignPreflightError(
                `${tx.inputsLength} inputs exceed arkd's limit of ${MAX_COSIGN_INPUTS}`,
            );
        }
        if (operated.size > 0 && !viaOperator) {
            throw new OnchainCosignPreflightError(
                "inputs that need the emulator and inputs the operator cosigns itself cannot share a transaction; spend them separately",
            );
        }
        if (emulated.size > 0 && !viaOperator) await attachPrevoutTxs(tx, this.onchainProvider);
        const signed = (await this._signerRouter.sign(
            tx,
            this.inputSigningJobsFromWitnessUtxos(tx, ownedIndexes),
            { onUnknownScript: "sign" },
        )) as Transaction;
        if (viaOperator) assertOperatorPacketSignatures(signed, operated);
        const markPending = async (txid: string) => {
            try {
                // The preflight tip: a fresh fetch failing here would leave the spend unmarked.
                await manager.markOnchainSpendPending(spent, txid, { height: tip.height });
            } catch (e) {
                console.error(`cosignOnchainTx: ${txid} broadcast but not marked pending`, e);
            }
        };
        // In flight, as a settle's boarding inputs are: SDK picks skip them until the store marks them.
        const held = spent.map(vtxoOutpoint);
        for (const key of held) this._pendingSpendOutpoints.add(key);
        try {
            let txid: string;
            try {
                txid = await submitOnchainSpend(signed, arkInputs, {
                    arkProvider: this.arkProvider,
                    emulator: this._emulator,
                    onchainProvider: this.onchainProvider,
                    viaOperator,
                    ...submission,
                });
            } catch (e) {
                // Segwit txids ignore witnesses, so the unsigned id is the one arkd may have broadcast.
                if (e instanceof OnchainCosignAmbiguousError || isCosignRejectedAfterSigning(e)) {
                    await markPending(signed.id);
                }
                throw e;
            }
            await markPending(txid);
            return txid;
        } finally {
            for (const key of held) this._pendingSpendOutpoints.delete(key);
        }
    }

    /** Boarding outpoints the automatic cosign sweep should renew now (never unrolled exits); excludes coins an intent has locked. */
    async getOnchainSweepInputs(): Promise<Outpoint[]> {
        const manager = await this.getContractManager();
        await manager.syncOnchain();
        const [tip, locked, coins] = await Promise.all([
            this.onchainProvider.getChainTip(),
            this.lockedOutpoints(),
            this.onchainCoins(manager),
        ]);
        const boardingCsv =
            this.boardingTapscript.options.csvTimelock ?? DefaultVtxo.Script.DEFAULT_TIMELOCK;
        return coins
            .filter(
                ({ coin, contract }) =>
                    !locked.has(vtxoOutpoint(coin)) &&
                    needsOnchainSweep(coin, contract, boardingCsv, tip, this._cosignMarginBlocks),
            )
            .slice(0, MAX_COSIGN_INPUTS)
            .map(({ coin }) => ({ txid: coin.txid, vout: coin.vout }));
    }

    /** Unspent onchain coins from the store; the onchain rows are kept fresh by syncOnchain, not the indexer. */
    private async onchainCoins(
        manager: ContractManager,
    ): Promise<{ coin: ExtendedContractVtxo; contract: Contract; script: VtxoScript }[]> {
        const snapshot = await manager.getContractsWithVtxos(undefined, undefined, {
            maxSyncAgeMs: Number.MAX_SAFE_INTEGER,
            unspentOnly: true,
        });
        return snapshot.flatMap(({ contract, vtxos }) => {
            const handler = contractHandlers.get(contract.type);
            const coins = vtxos.filter((v) => v.isUnrolled && !isVtxoSpent(v));
            if (!handler || coins.length === 0) return [];
            const script = handler.createScript(contract.params);
            return coins.map((coin) => ({ coin, contract, script }));
        });
    }

    async safeRegisterIntent(
        intent: SignedIntent<Intent.RegisterMessage>,
        inputs: ExtendedCoin[],
    ): Promise<string> {
        try {
            return await this.arkProvider.registerIntent(intent);
        } catch (error) {
            // catch the "already registered by another intent" error
            if (
                error instanceof ArkError &&
                error.code === 0 &&
                error.message.includes("duplicated input")
            ) {
                // Delete over the caller's own inputs, not getVtxos(): boarding UTXOs are the
                // most common "duplicated input" trigger and getVtxos() misses them.
                const deleteIntent = await this.makeDeleteIntentSignature(inputs);
                await this.arkProvider.deleteIntent(deleteIntent);

                // try again
                return this.arkProvider.registerIntent(intent);
            }

            throw error;
        }
    }

    async makeRegisterIntentSignature(
        coins: ExtendedCoin[],
        outputs: TransactionOutput[],
        onchainOutputsIndexes: number[],
        cosignerPubKeys: string[],
        validAt?: number,
    ): Promise<SignedProof<Proof.RegisterMessage>> {
        const message: Proof.RegisterMessage = {
            type: "register",
            onchain_output_indexes: onchainOutputsIndexes,
            valid_at: validAt ? Math.floor(validAt) : 0,
            expire_at: 0,
            cosigners_public_keys: cosignerPubKeys,
        };

        const proof = Proof.create(message, coins, outputs);
        const signedProof = await this._signerRouter.sign(proof, intentProofJobs(coins));

        return {
            proof: base64.encode(signedProof.toPSBT()),
            message,
        };
    }

    async makeDeleteIntentSignature(
        coins: ExtendedCoin[],
    ): Promise<SignedProof<Proof.DeleteMessage>> {
        const message: Proof.DeleteMessage = {
            type: "delete",
            expire_at: 0,
        };

        const proof = Proof.create(message, coins, []);
        const signedProof = await this._signerRouter.sign(proof, intentProofJobs(coins));

        return {
            proof: base64.encode(signedProof.toPSBT()),
            message,
        };
    }

    async makeGetPendingTxIntentSignature(
        coins: ExtendedVirtualCoin[],
    ): Promise<SignedProof<Proof.GetPendingTxMessage>> {
        const message: Proof.GetPendingTxMessage = {
            type: "get-pending-tx",
            expire_at: 0,
        };

        const proof = Proof.create(message, coins, []);
        const signedProof = await this._signerRouter.sign(proof, intentProofJobs(coins));

        return {
            proof: base64.encode(signedProof.toPSBT()),
            message,
        };
    }

    /**
     * Finalizes pending transactions by retrieving them from the operator and finalizing each one.
     * Skips the operator check entirely when no send was interrupted (no pending tx flag set).
     * @param vtxos - Optional list of virtual outputs to use instead of retrieving them from the operator
     * @returns Array of transaction IDs that were finalized
     */
    async finalizePendingTxs(
        vtxos?: ExtendedVirtualCoin[],
    ): Promise<{ finalized: string[]; pending: string[] }> {
        return this.finalizePendingTxsImpl(vtxos);
    }

    /** @internal */
    async deferPendingTxRecovery(): Promise<boolean> {
        this.pendingTxRecoveryDeferred = await this.hasPendingTxFlag();
        return this.pendingTxRecoveryDeferred;
    }

    /** @internal */
    async resumeDeferredPendingTxs(isCurrent: () => boolean): Promise<void> {
        // Outside the lock: a failure here never reached the operator, so it must not
        // reach the unfencing below either.
        const info = await this.getOperatorInfo({ requireLive: true });
        if (info.network !== this.network.name) {
            throw new Error("Operator network changed while recovering pending transactions");
        }
        await this._withTxLock(async () => {
            if (!isCurrent()) return;
            try {
                // A stale local candidate list can miss the inputs of the interrupted send.
                await this.finalizePendingTxsImpl(undefined, { info, isCurrent });
            } catch (error) {
                // One pass against a reachable operator is enough; `hasPendingTx` keeps
                // what it left for the next startup, as a live boot would. Only a
                // transient failure is worth another tick, so only it keeps the fence.
                if (!isTransientOperatorError(error) && isCurrent()) {
                    this.pendingTxRecoveryDeferred = false;
                }
                throw error;
            }
            if (isCurrent()) this.pendingTxRecoveryDeferred = false;
        });
    }

    private async finalizePendingTxsImpl(
        vtxos?: ExtendedVirtualCoin[],
        recovery?: { info: OperatorInfo; isCurrent: () => boolean },
    ): Promise<{ finalized: string[]; pending: string[] }> {
        const isCurrent = recovery?.isCurrent ?? (() => true);
        const hasPending = await this.hasPendingTxFlag();
        if (!hasPending || !isCurrent()) {
            // Nothing left to recover, so nothing to block sends for.
            if (!hasPending && isCurrent()) this.pendingTxRecoveryDeferred = false;
            return { finalized: [], pending: [] };
        }

        if (!vtxos || vtxos.length === 0) {
            const scriptMap = await this.getScriptMap();
            if (!isCurrent()) return { finalized: [], pending: [] };
            const allExtended: ExtendedVirtualCoin[] = [];

            const fetchedVtxos = await getAllNormalizedVtxos(this.indexerProvider, [
                ...scriptMap.keys(),
            ]);

            for (const vtxo of fetchedVtxos) {
                const vtxoScript = scriptMap.get(vtxo.script);
                if (!vtxoScript) continue;

                // Recovery proves ownership of historical outputs, swept included, but
                // subdust and exited outputs sink the whole proof — as in claimCash.
                if (recovery) {
                    if (isSubdust(vtxo, this.dustAmount) || vtxo.isUnrolled) continue;
                } else if (!vtxo.isSpent && !(vtxo.isPreconfirmed && !vtxo.isSwept)) {
                    continue;
                }

                allExtended.push({
                    ...vtxo,
                    forfeitTapLeafScript: vtxoScript.forfeit(),
                    proofTapLeafScript: vtxoScript.forfeit(),
                    tapTree: vtxoScript.encode(),
                });
            }

            if (allExtended.length === 0) {
                // Without a proof input, there is no operator response to clear the flag.
                return { finalized: [], pending: [] };
            }

            vtxos = allExtended;
        }
        const batches: ExtendedVirtualCoin[][] = [];
        for (let i = 0; i < vtxos.length; i += MAX_INPUTS_PER_PROOF) {
            batches.push(vtxos.slice(i, i + MAX_INPUTS_PER_PROOF));
        }

        const unrollCandidates = this.checkpointUnrollCandidates(
            recovery?.info ?? (await this.arkProvider.getInfo()),
        );
        if (!isCurrent()) return { finalized: [], pending: [] };
        // Checked against every VTXO of this run, not the chunk that produced
        // the proof: a pending tx spends whatever the interrupted send did, and
        // its inputs can straddle two chunks.
        const checkpointInputs = vtxos.map((vtxo) => ({
            ...vtxo,
            tapLeafScript: vtxo.forfeitTapLeafScript,
        }));

        // Track seen arkTxids so parallel batches don't finalize the same tx twice
        const seen = new Set<string>();

        const results = await Promise.allSettled(
            batches.map(async (batch) => {
                const batchFinalized: string[] = [];
                const batchPending: string[] = [];

                const intent = await this.makeGetPendingTxIntentSignature(batch);
                if (!isCurrent()) return { finalized: batchFinalized, pending: batchPending };
                const pendingTxs = await this.arkProvider.getPendingTxs(intent);

                for (const pendingTx of pendingTxs) {
                    if (!isCurrent()) break;
                    if (seen.has(pendingTx.arkTxid)) continue;
                    seen.add(pendingTx.arkTxid);

                    batchPending.push(pendingTx.arkTxid);
                    try {
                        const context = `pending tx ${pendingTx.arkTxid}`;
                        const checkpointTxs = pendingTx.signedCheckpointTxs.map((c) => {
                            const tx = Transaction.fromPSBT(base64.decode(c));
                            assertAllowedSighashTypes(tx);
                            return tx;
                        });
                        // Registered by an earlier process, so checkpoints are rebuilt, not
                        // recalled; a mismatch stays pending for the next init.
                        const localCheckpoints = assertCheckpointsMatchInputs(
                            checkpointTxs,
                            checkpointInputs,
                            unrollCandidates,
                            context,
                        );
                        // Rebuilding proves the checkpoint is ours to co-sign, not that anybody
                        // asked for it. An unbacked entry is stuck on the operator regardless,
                        // so failing closed here costs nothing the other entries need.
                        if (!pendingTx.finalArkTx) {
                            throw new ServerResponseMismatchError(
                                `${context}: no final ark tx to bind the checkpoints to`,
                            );
                        }
                        const finalArkTx = Transaction.fromPSBT(
                            base64.decode(pendingTx.finalArkTx),
                        );
                        if (finalArkTx.id !== pendingTx.arkTxid) {
                            throw new ServerResponseMismatchError(
                                `${context}: final ark tx is ${finalArkTx.id}`,
                            );
                        }
                        assertArkTxSignedOverCheckpoints(finalArkTx, localCheckpoints, context);
                        const checkpointJobs = checkpointTxs.map((tx) =>
                            this.inputSigningJobsFromWitnessUtxos(tx),
                        );
                        const identity = this.identity;
                        const batchEligible =
                            isBatchSignable(identity) &&
                            (await this._signerRouter.canBatch(...checkpointJobs));
                        if (!isCurrent()) break;

                        let finalCheckpoints: string[];
                        if (batchEligible) {
                            // These already carry the operator's sig, which signMultiple preserves
                            // (BatchSignableIdentity contract), so no merge step unlike the send
                            // path's combineTapscriptSigs.
                            const requests = checkpointTxs.map((tx, i) => ({
                                tx,
                                inputIndexes: checkpointJobs[i].map((j) => j.index),
                            }));
                            const signed = await identity.signMultiple(requests);
                            if (signed.length !== requests.length) {
                                throw new Error(
                                    `signMultiple returned ${signed.length} transactions, expected ${requests.length}`,
                                );
                            }
                            finalCheckpoints = signed.map((tx) => base64.encode(tx.toPSBT()));
                        } else {
                            finalCheckpoints = await Promise.all(
                                checkpointTxs.map(async (tx, i) => {
                                    const signedCheckpoint = await this._signerRouter.sign(
                                        tx,
                                        checkpointJobs[i],
                                    );
                                    return base64.encode(signedCheckpoint.toPSBT());
                                }),
                            );
                        }

                        if (!isCurrent()) break;
                        await this.arkProvider.finalizeTx(pendingTx.arkTxid, finalCheckpoints);
                        batchFinalized.push(pendingTx.arkTxid);
                    } catch (error) {
                        // In recovery a transient failure means the operator went away
                        // mid-pass; swallowing it would unfence sends on a pass that never
                        // reached a conclusion. A live boot still reports it as pending.
                        if (recovery && isTransientOperatorError(error)) throw error;
                        console.error(
                            `Failed to finalize transaction ${pendingTx.arkTxid}:`,
                            error,
                        );
                    }
                }

                return {
                    finalized: batchFinalized,
                    pending: batchPending,
                };
            }),
        );

        const finalized: string[] = [];
        const pending: string[] = [];
        // Settled, not raced: failing out while a sibling batch is still signing would
        // release the tx lock, and the next pass could finalize that tx a second time.
        for (const result of results) {
            if (result.status === "rejected") throw result.reason;
            finalized.push(...result.value.finalized);
            pending.push(...result.value.pending);
        }

        // Only clear the flag if every discovered pending tx was finalized;
        // if any failed, keep it so recovery retries on next startup.
        if (finalized.length === pending.length && isCurrent()) {
            await this.setPendingTxFlag(false, isCurrent);
            if (isCurrent()) this.pendingTxRecoveryDeferred = false;
        }

        return { finalized, pending };
    }

    /**
     * Operator unroll scripts a pending checkpoint may have been built under: configured, current,
     * and one per deprecated signer — else a pre-rotation tx would stay pending forever.
     */
    private checkpointUnrollCandidates(info: OperatorInfo): CSVMultisigTapscript.Type[] {
        const current = assertValidServerUnrollScript(
            info.checkpointTapscript,
            this.network,
            this.forfeitPubkey,
        );
        const candidates = [this._serverUnrollScript, current];
        for (const deprecated of signerSetFromInfo(info).deprecated.keys()) {
            candidates.push(
                CSVMultisigTapscript.encode({
                    ...current.params,
                    pubkeys: [hex.decode(deprecated)],
                }),
            );
        }

        const seen = new Set<string>();
        return candidates.filter((candidate) => {
            const script = hex.encode(candidate.script);
            if (seen.has(script)) return false;
            seen.add(script);
            return true;
        });
    }

    private async hasPendingTxFlag(): Promise<boolean> {
        const state = await this.walletRepository.getWalletState();
        return state?.settings?.hasPendingTx === true;
    }

    private async setPendingTxFlag(value: boolean, isCurrent = () => true): Promise<void> {
        await updateWalletState(this.walletRepository, (state) =>
            isCurrent()
                ? { ...state, settings: { ...state.settings, hasPendingTx: value } }
                : state,
        );
    }

    /**
     * Create an ArkadeCash bearer instrument: sends `amount` to a DefaultVtxo controlled by a fresh
     * key and returns the encoded token, claimable via `claimCash()` without sharing an address.
     *
     * Short-lived: it carries a private key, so hand it over and claim it promptly. Unclaimed past
     * its batch expiry it is swept, and `claimCash` recovers it through a settlement.
     *
     * @param amount - Positive whole sats. Below dust mints an OP_RETURN output, which
     * `claimCash` recovers only together with some of the claiming wallet's own coins.
     * @returns The encoded arkadeCash string (e.g., "arkadecash1...")
     */
    async createCash(amount: number): Promise<string> {
        // A bare `amount <= 0` guard would let NaN and fractional amounts through,
        // and `send` itself defaults every falsy amount to a dust send.
        if (!Number.isSafeInteger(amount) || amount <= 0) {
            throw new Error(
                `Invalid ArkadeCash amount ${amount}: must be a positive whole number of sats`,
            );
        }

        // Derive HRP: ark→arkadecash, tark→tarkadecash
        const cashHrp = this.network.hrp.replace(/ark$/, "arkadecash");

        const cash = ArkadeCash.generate(
            this.operatorPubkey,
            this.offchainTapscript.options.csvTimelock,
            cashHrp,
        );
        const address = cash.address(this.network.hrp).encode();
        const cashStr = cash.toString();

        try {
            await this.send({ address, amount });
        } catch (error) {
            // The note may already be funded; see ArkadeCashCreateError.
            throw new ArkadeCashCreateError(cashStr, error);
        }

        return cashStr;
    }

    /**
     * Claim an ArkadeCash bearer instrument: sweep what can be swept, recover what
     * was swept by the operator, report the rest.
     *
     * Every spendable VTXO at the arkadeCash address is swept to this wallet in
     * its own offchain transaction, signed with the key carried by the arkadeCash
     * string. An output the operator already swept at batch expiry cannot move
     * through the thin sweep — only a settlement can lift it — so it is
     * **imported** as a signable `default` contract (the arkadeCash key is filed
     * in the keyring) and handed to the wallet's own recovery machinery, which
     * settles it back on the normal retry cadence. That import is the only
     * thing `claimCash` persists, and the key is purged once recovery
     * completes. A subdust output is imported the same way, and settles once
     * this wallet can add enough of its own coins to clear dust. Anything
     * neither sweepable nor recoverable — already claimed, exited or
     * asset-bearing — is returned in `unclaimed` with a per-VTXO reason and
     * otherwise ignored.
     *
     * The arkadeCash string is the recovery token: a claim interrupted between
     * submit and finalize is completed by simply re-running `claimCash`, which
     * drains any pending arkadeCash transaction at the operator before sweeping.
     * The import is idempotent, so re-running is always safe.
     *
     * @param cashStr - The encoded arkadeCash string (e.g., "arkadecash1...")
     * @returns What was swept instantly, what was imported for recovery, and
     * what was left behind. The shape is open: further buckets may be added.
     */
    async claimCash(cashStr: string): Promise<ArkadeCashClaimResult> {
        const cash = ArkadeCash.fromString(cashStr);

        // The cash script holds its issuer's signer: another operator can't find or spend it, so
        // refuse before querying. A deprecated signer is the same operator after a rotation, so
        // accept it: even after the cutoff, the swept VTXO is still recovered below.
        const info = await this.arkProvider.getInfo();
        const signerSet = signerSetFromInfo(info);
        const signer = classifyAgainstSignerSet(hex.encode(cash.serverPubKey), signerSet);
        if (signer.status === "UNKNOWN_SIGNER") {
            throw new ArkadeCashOperatorMismatchError(signer.signerPubKey, signerSet.active);
        }

        const cashScript = cash.vtxoScript;
        const cashPkScript = hex.encode(cashScript.pkScript);

        // Unfiltered: the operator's state filters are mutually exclusive and would hide states
        // reported here. P2TR only: the indexer rejects OP_RETURN query scripts and reports
        // subdust under the P2TR key, so subdust is told apart by value.
        const scripts = [cashPkScript];
        let vtxos = await this.fetchAllVtxos(scripts);

        if (vtxos.length === 0) {
            throw new Error("No VTXOs found for this arkadeCash");
        }

        const myPkScript = ArkAddress.decode(await this.getAddress()).pkScript;
        let { spendable, recoverable, unclaimed } = this.classifyCashVtxos(vtxos);
        let swept = 0;
        const claims: ArkadeCashTx[] = [];
        // Drain a previously registered but unfinalized sweep, keyed to the cash key so
        // finalizePendingTxs can't reach it. Not gated on `spendable`: a registered sweep marks
        // its input `already-spent`. Subdust is excluded (the proof's P2TR pkScript would be a lie
        // for an OP_RETURN outpoint and sink the whole proof), as are exited outputs (onchain).
        const drainable = vtxos.filter(
            (vtxo) => !isSubdust(vtxo, this.dustAmount) && !vtxo.isUnrolled,
        );
        if (drainable.length > 0) {
            let drained = {
                count: 0,
                swept: 0,
                claimed: new Set<string>(),
                claims: [] as ArkadeCashTx[],
            };
            try {
                drained = await this.finalizePendingCashTxs(
                    cash,
                    drainable,
                    cashScript,
                    myPkScript,
                );
            } catch (error) {
                // Must not sink a claim that can still sweep; held VTXOs fail and are reported.
                console.error("Failed to drain pending arkadeCash txs:", error);
            }
            claims.push(...drained.claims);
            if (drained.count > 0) {
                // Re-read, or we'd re-sweep an outpoint the drain just spent.
                vtxos = await this.fetchAllVtxos(scripts);
                ({ spendable, recoverable, unclaimed } = this.classifyCashVtxos(vtxos));

                // Drained-to-us outpoints now read as spent but were claimed by this call;
                // ones a drained tx paid to someone else stay reported.
                swept += drained.swept;
                unclaimed = unclaimed.filter(
                    (vtxo) => !drained.claimed.has(`${vtxo.txid}:${vtxo.vout}`),
                );
            }
        }

        if (spendable.length > 0) {
            const serverUnrollScript = assertValidServerUnrollScript(
                info.checkpointTapscript,
                this.network,
                this.forfeitPubkey,
            );

            // One tx per VTXO: a rejected input dents only its own sweep, and each output stays
            // within the operator's per-output ceiling.
            for (const vtxo of spendable) {
                try {
                    const registeredTxid = await signAndSubmitOffchainTx({
                        identity: cash.identity,
                        provider: this.arkProvider,
                        inputs: [
                            {
                                txid: vtxo.txid,
                                vout: vtxo.vout,
                                value: vtxo.value,
                                tapLeafScript: cashScript.forfeit(),
                                tapTree: cashScript.encode(),
                            },
                        ],
                        outputs: [{ script: myPkScript, amount: BigInt(vtxo.value) }],
                        serverUnrollScript,
                        verifyServerSignatures: { serverPubkey: cash.serverPubKey },
                        oneShot: this.oneShotSubmit,
                    });
                    claims.push({ txid: registeredTxid, amount: vtxo.value });
                    swept += vtxo.value;
                } catch (error) {
                    console.error(
                        `Failed to sweep arkadeCash VTXO ${vtxo.txid}:${vtxo.vout}:`,
                        error,
                    );
                    unclaimed.push(cashReport(vtxo, "sweep-failed"));
                }
            }
        }

        // Swept and subdust outputs can only move through a settlement, so import the
        // arkadeCash key as a signable contract and let the wallet's recovery
        // machinery settle it back. All recoverable VTXOs share the one arkadeCash
        // script, so a single import covers them.
        const recovering: ArkadeCashRecoveringVtxo[] = [];
        if (recoverable.length > 0) {
            try {
                await this.importArkadeCashForRecovery(
                    cash,
                    cashScript,
                    cash.address(this.network.hrp),
                );
                for (const vtxo of recoverable) {
                    recovering.push({
                        txid: vtxo.txid,
                        vout: vtxo.vout,
                        value: vtxo.value,
                        kind: isSubdust(vtxo, this.dustAmount) ? "subdust" : "swept",
                    });
                }
                // Kick recovery promptly rather than waiting for the poll loop.
                // Non-blocking: recovery is a full settlement (a batch round)
                // retried on the wallet's normal cadence, so claimCash must not
                // await it. A kick failure is harmless — the poll loop retries.
                void this.kickImportedRecovery();
            } catch (error) {
                // The import is local (keyring + contract writes) and rarely
                // fails; if it does, report the funds rather than dropping them
                // silently. They stay recoverable in principle by re-running.
                console.error("Failed to import swept arkadeCash for recovery:", error);
                for (const vtxo of recoverable) {
                    unclaimed.push(cashReport(vtxo, "recovery-failed"));
                }
            }
        }

        return {
            claims,
            swept,
            recovering: {
                amount: recovering.reduce((total, vtxo) => total + vtxo.value, 0),
                vtxos: recovering,
            },
            unclaimed: {
                amount: unclaimed.reduce((total, vtxo) => total + vtxo.value, 0),
                vtxos: unclaimed,
            },
        };
    }

    /**
     * Import an arkadeCash instrument as a signable, recovery-only contract so the
     * wallet's own recovery machinery can settle its operator-swept outputs back.
     *
     * Two writes, both idempotent so a re-run (or a resumed claim) is safe:
     * - the arkadeCash private key is filed in the keyring, returning its
     *   `tr(<pubkey>)` descriptor;
     * - a `default` contract for the arkadeCash script is registered carrying that
     *   descriptor as `metadata.signingDescriptor` (so the signer router can
     *   sign the swept inputs) and `metadata.recoveryOnly` (so the contract is
     *   settled in its own isolated intent, never bundled into the wallet's own
     *   renewal/recovery — a persistently rejected input then dents only its
     *   own recovery, never the wallet's funds).
     *
     * A row may already exist at the script WITHOUT the recovery flags — the
     * public `createContract` surface lets a consumer register the cash
     * address (e.g. to watch a note it issued) — and `createContract`'s
     * same-type idempotency keeps such a row as-is. It is then promoted:
     * presenting the bearer key IS the authorization to claim, and left
     * unflagged the row would feed unsignable swept VTXOs into the wallet's
     * own settles while being invisible to both the isolated recovery pass
     * and `removeRecoveryContract`'s purge.
     */
    private async importArkadeCashForRecovery(
        cash: ArkadeCash,
        cashScript: DefaultVtxo.Script,
        cashAddress: ArkAddress,
    ): Promise<void> {
        if (!this._keyring) {
            throw new Error("Cannot import arkadeCash for recovery: wallet has no keyring");
        }
        // Whether the key is already filed decides whether a failed contract
        // write may purge it below. Read BEFORE the import, which is idempotent
        // and would otherwise erase the distinction. Reads this instance's mirror,
        // so a sibling context importing the same note concurrently can have its
        // key purged; re-running `claimCash` re-imports it.
        const preExisting = this._keyring.hasKey(`tr(${hex.encode(cash.publicKey)})`);
        const descriptor = await this._keyring.importKey(cash.privateKey);

        try {
            const manager = await this.getContractManager();
            const contract = await manager.createContract({
                type: "default",
                params: {
                    pubKey: hex.encode(cash.publicKey),
                    serverPubKey: hex.encode(cash.serverPubKey),
                    csvTimelock: timelockToSequence(cash.csvTimelock).toString(),
                },
                script: hex.encode(cashScript.pkScript),
                address: cashAddress.encode(),
                state: "active",
                metadata: {
                    signingDescriptor: descriptor,
                    recoveryOnly: true,
                },
            });

            if (!isRecoveryOnlyContract(contract)) {
                // Pre-existing unflagged row: promote it, preserving unrelated
                // consumer metadata until the row's post-recovery deletion. The
                // descriptor is overwritten unconditionally — we hold the actual
                // key, whatever the old row claimed. `state: "active"` mirrors the
                // fresh-import path so an inactive row cannot dodge the recovery
                // pass.
                await manager.updateContract(contract.script, {
                    state: "active",
                    metadata: {
                        ...contract.metadata,
                        signingDescriptor: descriptor,
                        recoveryOnly: true,
                    },
                });
            }
        } catch (error) {
            // Compensate: the two writes aren't atomic (separate repositories),
            // and a key with no contract row naming it is unreachable — nothing
            // walks the keyring, so it would sit at rest forever. Only purge a
            // key THIS call filed: on a re-claim the row from the successful
            // claim still needs it. Best-effort — a failed purge just leaves the
            // pre-fix residue, and the caller's error is what matters.
            if (!preExisting) {
                await this._keyring.deleteKey(descriptor).catch((purgeError) => {
                    console.error(
                        "Failed to purge the arkadeCash key after a failed import:",
                        purgeError,
                    );
                });
            }
            throw error;
        }
    }

    /** Best-effort, non-blocking trigger of the isolated imported-recovery pass. */
    private async kickImportedRecovery(): Promise<void> {
        try {
            const manager = await this.getVtxoManager();
            await manager.recoverImportedContracts();
        } catch (error) {
            console.error("Failed to kick imported arkadeCash recovery:", error);
        }
    }

    /**
     * Retire a contract imported for recovery once its funds have been settled
     * back: purge the keyring key that backed it, then delete the contract row.
     * Ends the key-at-rest window opened by {@link importArkadeCashForRecovery}.
     *
     * Scoped to recovery-only contracts as a safety guard — it will not touch a
     * regular wallet contract — and idempotent: a second call (the contract
     * already gone) is a no-op. Invoked by the isolated recovery pass in
     * `VtxoManager` (see its `RecoveryContractCapableWallet` capability).
     *
     * The write order is load-bearing; do not swap it. The two repositories
     * cannot be written atomically, so one of them leaks on a partial failure.
     * Purging the key first leaves a contract row with a dangling descriptor:
     * visible, harmless, and retried to completion by the next recovery pass
     * (its VTXOs read back spent, so nothing is signed). The reverse leaves an
     * unencrypted key that nothing references — the descriptor lived only in
     * the row just deleted — so no retry can ever find it, breaking the
     * purge-on-completion bound that justifies storing it in the clear.
     */
    async removeRecoveryContract(script: string): Promise<void> {
        const manager = await this.getContractManager();
        const [contract] = await manager.getContracts({ script });
        if (!contract || !isRecoveryOnlyContract(contract)) return;

        const descriptor = contract.metadata?.signingDescriptor;
        if (typeof descriptor === "string" && this._keyring) {
            await this._keyring.deleteKey(descriptor);
        }
        await manager.deleteContract(script);
    }

    /**
     * Correlate an imported voucher's settlement with the voucher record. This
     * is deliberately kept on wallet state rather than being inferred from the
     * generic recovery row, which has no safe public correlation key. The
     * imported contract carries no cash id, so its script is the join key:
     * the script is the voucher id.
     */
    async correlateArkadeCashRecovery(
        cashId: string,
        txid: string,
        amount: number,
        outcome = "recovered",
    ): Promise<void> {
        // The whole read-modify-write runs inside the state update, which
        // serializes it across callers and contexts. A failure propagates to
        // the recovery pass, which logs it; it must never write a snapshot.
        await updateWalletState(this.walletRepository, (state) => {
            const raw = state.settings?.arkadeCashRecovery;
            const entries: unknown[] = Array.isArray(raw) ? raw : [];
            const index = entries.findIndex(
                (entry) => isArkadeCashRecord(entry) && entry.id === cashId,
            );
            const previous = index >= 0 ? (entries[index] as ArkadeCashRecord) : undefined;
            if (previous?.claims.some((claim) => claim.txid === txid)) return state;
            const next = mergeArkadeCashRecord(previous, {
                id: cashId,
                action: "claimed",
                outcome,
                createdAt: Math.floor(Date.now() / 1000),
                issues: [],
                claims: [{ txid, amount }],
            });
            // Entries that aren't records of this shape are left as they are.
            const updated = [...entries];
            if (index >= 0) updated[index] = next;
            else updated.push(next);
            return { ...state, settings: { ...state.settings, arkadeCashRecovery: updated } };
        });
    }

    /**
     * Split the VTXOs at an arkadeCash address into three buckets: the ones the
     * thin sweep can move (`spendable`), the swept or subdust ones that must go
     * through a recovery settlement (`recoverable`), and the ones that can
     * only be reported (`unclaimed`).
     */
    private classifyCashVtxos(vtxos: NormalizedVirtualCoin[]): {
        spendable: NormalizedVirtualCoin[];
        recoverable: NormalizedVirtualCoin[];
        unclaimed: ArkadeCashUnclaimedVtxo[];
    } {
        const spendable: NormalizedVirtualCoin[] = [];
        const recoverable: NormalizedVirtualCoin[] = [];
        const unclaimed: ArkadeCashUnclaimedVtxo[] = [];

        for (const vtxo of vtxos) {
            if (isVtxoSpent(vtxo)) {
                unclaimed.push(cashReport(vtxo, "already-spent"));
            } else if (vtxo.isUnrolled) {
                // Before the dust/swept checks: no offchain spend reaches it whatever its state.
                unclaimed.push(cashReport(vtxo, "exited"));
            } else if (vtxo.assets && vtxo.assets.length > 0) {
                // The thin sweep builds a BTC-only output, which would burn the
                // assets. Checked before the subdust and swept cases, and the
                // recovery pass skips asset VTXOs too, so one never rides the
                // recovery import.
                unclaimed.push(cashReport(vtxo, "has-assets"));
            } else if (vtxo.isSwept || isSubdust(vtxo, this.dustAmount)) {
                // Swept at batch expiry, or subdust (no spendable leaf): only a
                // settlement can move them, so the caller imports these as a
                // signable contract for the wallet's recovery machinery.
                //
                // Bare `isSwept`, not a recovery capability: this branch is
                // about sweptness alone, not about past-expiry coins.
                recoverable.push(vtxo);
            } else {
                spendable.push(vtxo);
            }
        }

        return { spendable, recoverable, unclaimed };
    }

    /** Read every page of an unfiltered VTXO query for the given scripts. */
    private async fetchAllVtxos(scripts: string[]): Promise<NormalizedVirtualCoin[]> {
        const all: NormalizedVirtualCoin[] = [];
        const seen = new Set<string>();

        for await (const { vtxos } of indexerPages((pageIndex) =>
            getNormalizedVtxos(this.indexerProvider, {
                scripts,
                pageIndex,
                pageSize: 100,
            }),
        )) {
            for (const vtxo of vtxos) {
                const outpoint = `${vtxo.txid}:${vtxo.vout}`;
                if (seen.has(outpoint)) continue;
                seen.add(outpoint);
                all.push(vtxo);
            }
        }
        return all;
    }

    /**
     * Complete sweeps a previous `claimCash` registered but never finalized: a thin
     * {@link finalizePendingTxs} signed with the arkadeCash key. A drained tx pays whoever
     * registered it, so finalizing is still right, but only value paid to `myPkScript` counts.
     *
     * @param vtxos - VTXOs at the cash contract's own pkScript, spent included; any other
     * outpoint (subdust above all) would invalidate the proof.
     * @returns Txs finalized, sats paid to this wallet, and the outpoints consumed to pay it.
     */
    private async finalizePendingCashTxs(
        cash: ArkadeCash,
        vtxos: VirtualCoin[],
        cashScript: DefaultVtxo.Script,
        myPkScript: Bytes,
    ): Promise<{ count: number; swept: number; claimed: Set<string>; claims: ArkadeCashTx[] }> {
        const result = {
            count: 0,
            swept: 0,
            claimed: new Set<string>(),
            claims: [] as ArkadeCashTx[],
        };

        const inputs = vtxos.map((vtxo) => ({
            ...vtxo,
            forfeitTapLeafScript: cashScript.forfeit(),
            proofTapLeafScript: cashScript.forfeit(),
            tapTree: cashScript.encode(),
        }));
        if (inputs.length === 0) return result;

        const identity = cash.identity;

        // Chunked to the operator's MAX_INPUTS_PER_PROOF; deduped by arkTxid since a tx can
        // surface under two chunks.
        const seenTxids = new Set<string>();
        const pendingTxs: PendingTx[] = [];
        for (let i = 0; i < inputs.length; i += MAX_INPUTS_PER_PROOF) {
            const batch = inputs.slice(i, i + MAX_INPUTS_PER_PROOF);
            const message: Proof.GetPendingTxMessage = { type: "get-pending-tx", expire_at: 0 };
            const proof = Proof.create(message, batch, []);
            // All inputs incl. index 0 (BIP-322 toSpend, mirroring input 1) are cash inputs;
            // explicit indexes surface a failure instead of shipping a half-signed proof.
            const signedProof = await identity.sign(
                proof,
                Array.from({ length: batch.length + 1 }, (_, j) => j),
            );
            const batchPending = await this.arkProvider.getPendingTxs({
                proof: base64.encode(signedProof.toPSBT()),
                message,
            });
            for (const pendingTx of batchPending) {
                if (seenTxids.has(pendingTx.arkTxid)) continue;
                seenTxids.add(pendingTx.arkTxid);
                pendingTxs.push(pendingTx);
            }
        }

        if (pendingTxs.length === 0) return result;

        const myPkScriptHex = hex.encode(myPkScript);
        const unrollCandidates = this.checkpointUnrollCandidates(await this.arkProvider.getInfo());

        for (const pendingTx of pendingTxs) {
            try {
                // These checkpoints already carry the operator's signature; the
                // arkadeCash key adds its own share in place.
                const checkpointTxs = pendingTx.signedCheckpointTxs.map((checkpoint) => {
                    const tx = Transaction.fromPSBT(base64.decode(checkpoint));
                    assertAllowedSighashTypes(tx);
                    return tx;
                });
                assertCheckpointsMatchInputs(
                    checkpointTxs,
                    inputs.map((input) => ({
                        ...input,
                        tapLeafScript: input.forfeitTapLeafScript,
                    })),
                    unrollCandidates,
                    `pending arkadeCash tx ${pendingTx.arkTxid}`,
                );
                const finalCheckpoints = await Promise.all(
                    checkpointTxs.map(async (checkpoint) =>
                        base64.encode((await identity.sign(checkpoint)).toPSBT()),
                    ),
                );
                await this.arkProvider.finalizeTx(pendingTx.arkTxid, finalCheckpoints);
                result.count++;

                const paidToMe = this.arkTxAmountPaidTo(pendingTx.finalArkTx, myPkScriptHex);
                if (paidToMe === 0) continue;
                result.claims.push({ txid: pendingTx.arkTxid, amount: paidToMe });

                // The ark tx spends the checkpoints; the cash VTXOs are the checkpoints' inputs.
                result.swept += paidToMe;
                for (const checkpoint of checkpointTxs) {
                    for (let i = 0; i < checkpoint.inputsLength; i++) {
                        const input = checkpoint.getInput(i);
                        if (!input.txid) continue;
                        result.claimed.add(`${hex.encode(input.txid)}:${input.index}`);
                    }
                }
            } catch (error) {
                console.error(
                    `Failed to finalize pending arkadeCash tx ${pendingTx.arkTxid}:`,
                    error,
                );
            }
        }

        return result;
    }

    /** Sum the outputs of an ark tx PSBT that pay the given scriptPubKey. */
    private arkTxAmountPaidTo(arkTxPsbt: string, pkScriptHex: string): number {
        const arkTx = Transaction.fromPSBT(base64.decode(arkTxPsbt));
        let total = 0;
        for (let i = 0; i < arkTx.outputsLength; i++) {
            const output = arkTx.getOutput(i);
            if (!output.script || output.amount === undefined) continue;
            if (hex.encode(output.script) === pkScriptHex) total += Number(output.amount);
        }
        return total;
    }

    /**
     * Send BTC and/or assets to one or more recipients, passed either as
     * variadic `Recipient`s or as a single `SendParams` object — the latter
     * also carries the virtual outputs to spend.
     *
     * @param args - Recipients, or a `SendParams` object
     * @returns Promise resolving to the Arkade transaction ID
     * @see SendParams
     *
     * @example
     * ```typescript
     * const txid = await wallet.send({
     *     address: 'ark1q...',
     *     amount: 1000, // (optional, default to dust) btc amount to send to the output
     *     assets: [{ assetId: 'abc123...', amount: 50n }] // (optional) list of assets to send
     * });
     *
     * // choosing the inputs as well as the outputs
     * const txid = await wallet.send({
     *     recipients: [{ address: 'ark1q...', amount: 1000 }],
     *     selectedVtxos: mine, // spent as given, nothing added
     * });
     * ```
     */
    async send(...args: [SendParams] | [Recipient, ...Recipient[]]): Promise<string> {
        const params = asSendParams(args);
        const validUntil = captureSendDeadline(params.validUntil);
        const inputExpiryFloor = captureInputExpiryFloor(params.inputExpiryFloor);
        assertSendDeadline(validUntil);
        return this._withTxLock((release) =>
            this._sendImpl(
                params,
                validUntil,
                inputExpiryFloor,
                this._concurrentSpending ? release : undefined,
            ),
        );
    }

    private async _sendImpl(
        { recipients: args, selectedVtxos, maxChangeFee }: SendParams,
        validUntil?: number,
        inputExpiryFloor?: InputExpiryFloor,
        onReserved?: () => void,
    ): Promise<string> {
        assertSendDeadline(validUntil);
        if (args.length === 0) {
            // The variadic tuple type rules out `send()`; only a JS caller gets here.
            throw new Error("At least one receiver is required");
        }
        if (selectedVtxos && selectedVtxos.length === 0) {
            // Distinct from `undefined`, which means "choose for me": a caller that
            // meant to name inputs and named none is not asking the wallet to pick.
            throw new Error("send({ selectedVtxos }): no inputs");
        }
        if (
            maxChangeFee !== undefined &&
            (!Number.isSafeInteger(maxChangeFee) || maxChangeFee < 0)
        ) {
            throw new Error("send({ maxChangeFee }): expected a non-negative safe integer");
        }
        if (selectedVtxos) {
            await assertNoIntentLockedInputs(selectedVtxos, this.intentRepository);
            if (inputExpiryFloor) selectedVtxos = selectedVtxos.map(normalizeVtxo);
            if (
                inputExpiryFloor &&
                selectedVtxos.some((coin) => !meetsInputExpiryFloor(coin, inputExpiryFloor))
            ) {
                throw new Error("send({ selectedVtxos }): input expiry floor not met");
            }
            // Naming inputs skips the generic-spending gate, as on `settle({ inputs })`.
            void this.logUngatedInputs("send({ selectedVtxos })", selectedVtxos);
        }

        // Snapshot synchronously before any `await`: receive rotation and `rotateServerSigner`
        // swap the tapscript, operator key and unroll script without `_txLock`, so the change
        // output, its VTXO metadata and the checkpoints must all derive from one epoch.
        const offchainTapscript = this.offchainTapscript;
        const serverPubKey = this.operatorPubkey;
        const serverUnrollScript = this.serverUnrollScript;

        // validate recipients and populate undefined amount with dust amount
        const recipients = validateRecipients(
            args,
            Number(this.dustAmount),
            this.recipientAddressContext(serverPubKey),
        );

        // Empty when the caller named inputs: that path never reaches for a coin it wasn't given.
        // Otherwise the accessor excludes escrowed, past-cutoff-signer and intent-locked coins.
        let virtualCoins: NormalizedExtendedVirtualCoin[] = [];
        if (!selectedVtxos) {
            virtualCoins = await this.getSpendableVtxos({
                withRecoverable: false,
                genericallySpendableOnly: true,
            });
            if (inputExpiryFloor) {
                virtualCoins = virtualCoins.filter((coin) =>
                    meetsInputExpiryFloor(coin, inputExpiryFloor),
                );
            }
        }

        // keep track of asset changes
        const assetChanges = new Map<string, bigint>();

        let selectedCoins: ExtendedVirtualCoin[] = selectedVtxos ? [...selectedVtxos] : [];
        let btcAmountToSelect = 0;

        for (const recipient of recipients) {
            btcAmountToSelect += Math.max(recipient.amount, Number(this.dustAmount));
        }

        if (selectedVtxos) {
            // Every asset on a named input must leave on an output: fold them all in, then draw
            // the recipients' amounts back off.
            for (const coin of selectedCoins) {
                for (const asset of coin.assets ?? []) {
                    const existing = assetChanges.get(asset.assetId) ?? 0n;
                    assetChanges.set(asset.assetId, existing + asset.amount);
                }
            }
            for (const recipient of recipients) {
                for (const asset of recipient.assets) {
                    const remaining = (assetChanges.get(asset.assetId) ?? 0n) - asset.amount;
                    if (remaining < 0n) {
                        throw new Error(
                            `send({ selectedVtxos }): inputs are short ${-remaining} of asset ${asset.assetId}`,
                        );
                    }
                    if (remaining === 0n) {
                        assetChanges.delete(asset.assetId);
                    } else {
                        assetChanges.set(asset.assetId, remaining);
                    }
                }
            }
        } else {
            // Index asset candidates once. A wallet with many VTXOs and several
            // asset recipients must not scan the full inventory for each asset
            // or linearly search every already-selected input on each pass.
            const coinsByAsset = new Map<string, NormalizedExtendedVirtualCoin[]>();
            for (const coin of virtualCoins) {
                for (const assetId of new Set(coin.assets?.map((asset) => asset.assetId))) {
                    const coins = coinsByAsset.get(assetId) ?? [];
                    coins.push(coin);
                    coinsByAsset.set(assetId, coins);
                }
            }
            const selectedOutpoints = new Set<string>();
            // select assets
            for (const recipient of recipients) {
                if (!recipient.assets) {
                    continue;
                }
                for (const receiverAsset of recipient.assets) {
                    let amountToSelect = receiverAsset.amount;

                    // check if existing change covers the needed amount
                    const existingChange = assetChanges.get(receiverAsset.assetId) ?? 0n;
                    if (existingChange >= amountToSelect) {
                        assetChanges.set(receiverAsset.assetId, existingChange - amountToSelect);
                        if (assetChanges.get(receiverAsset.assetId) === 0n) {
                            assetChanges.delete(receiverAsset.assetId);
                        }
                        continue;
                    }
                    if (existingChange > 0n) {
                        amountToSelect -= existingChange;
                        assetChanges.delete(receiverAsset.assetId);
                    }

                    const availableCoins = (coinsByAsset.get(receiverAsset.assetId) ?? []).filter(
                        (coin) => !selectedOutpoints.has(vtxoOutpoint(coin)),
                    );

                    const { selected, totalAssetAmount } = selectCoinsWithAsset(
                        availableCoins,
                        receiverAsset.assetId,
                        amountToSelect,
                    );

                    for (const coin of selected) {
                        selectedCoins.push(coin);
                        selectedOutpoints.add(vtxoOutpoint(coin));
                        // asset coins contain btc, subtract from total amount to select
                        btcAmountToSelect -= coin.value;
                        // coin may contain other assets, add them to asset changes
                        if (coin.assets) {
                            for (const a of coin.assets) {
                                if (a.assetId === receiverAsset.assetId) {
                                    continue;
                                }
                                const existing = assetChanges.get(a.assetId) ?? 0n;
                                assetChanges.set(a.assetId, existing + a.amount);
                            }
                        }
                    }

                    const assetChangeAmount = totalAssetAmount - amountToSelect;
                    if (assetChangeAmount > 0n) {
                        const existing = assetChanges.get(receiverAsset.assetId) ?? 0n;
                        assetChanges.set(receiverAsset.assetId, existing + assetChangeAmount);
                    }
                }
            }

            // select remaining btc
            if (btcAmountToSelect > 0) {
                const availableCoins = virtualCoins.filter(
                    (coin) => !selectedOutpoints.has(vtxoOutpoint(coin)),
                );
                const { inputs: btcCoins } = selectVirtualCoins(availableCoins, btcAmountToSelect);

                // some coins may contain assets, add them to asset changes
                for (const coin of btcCoins) {
                    if (coin.assets) {
                        for (const asset of coin.assets) {
                            const existing = assetChanges.get(asset.assetId) ?? 0n;
                            assetChanges.set(asset.assetId, existing + asset.amount);
                        }
                    }
                }

                selectedCoins = [...selectedCoins, ...btcCoins];
                for (const coin of btcCoins) selectedOutpoints.add(vtxoOutpoint(coin));
            }
        }

        let totalBtcSelected = selectedCoins.reduce((sum, c) => sum + c.value, 0);

        // build tx outputs
        const outputs: TransactionOutput[] = recipients.map((recipient) => ({
            script: recipient.script,
            amount: BigInt(recipient.amount),
            // Already checked against the recipient address in `validateRecipients`.
            ...(recipient.tapTree ? { tapTree: toBIP371TapTree(recipient.tapTree) } : {}),
        }));

        const totalBtcOutput = outputs.reduce((sum, o) => sum + Number(o.amount), 0);
        let changeAmount = totalBtcSelected - totalBtcOutput;

        if (changeAmount < 0) {
            // Only reachable with caller-selected inputs: generic selection either
            // covers the outputs or throws while it is still selecting.
            throw new Error(
                `send({ selectedVtxos }): inputs total ${totalBtcSelected} sats, outputs need ${totalBtcOutput}`,
            );
        }

        if (selectedVtxos && assetChanges.size > 0 && changeAmount < Number(this.dustAmount)) {
            // Asset change needs a change output at or above dust, and this path
            // may not reach for a coin the caller did not name.
            throw new Error(
                `send({ selectedVtxos }): ${changeAmount} sats of change cannot carry ` +
                    `${assetChanges.size} asset change(s), needs ${this.dustAmount}`,
            );
        }

        const info =
            changeAmount > 0 || assetChanges.size > 0
                ? await this.arkProvider.getInfo()
                : undefined;
        const vtxoMinAmount = info?.vtxoMinAmount ?? 0n;
        const canPayChangeAsFee = () =>
            assetChanges.size === 0 &&
            changeAmount > 0 &&
            BigInt(changeAmount) < vtxoMinAmount &&
            (maxChangeFee === undefined || changeAmount <= maxChangeFee);
        if (selectedVtxos && changeAmount > 0 && BigInt(changeAmount) < vtxoMinAmount) {
            if (canPayChangeAsFee()) {
                changeAmount = 0;
            } else {
                throw new Error(
                    `send({ selectedVtxos }): ${changeAmount} sats of change is below ` +
                        `the operator minimum of ${vtxoMinAmount} sats`,
                );
            }
        }

        const selectedOutpoints = new Set(selectedCoins.map(vtxoOutpoint));
        // A positive change output must meet the operator's VTXO minimum.
        // Asset change also needs at least dust to carry the asset packet.
        // Adding a BTC coin can introduce assets, so recheck after each selection.
        while (
            !selectedVtxos &&
            ((changeAmount > 0 && BigInt(changeAmount) < vtxoMinAmount) ||
                (assetChanges.size > 0 && BigInt(changeAmount) < this.dustAmount))
        ) {
            const minimumChange =
                assetChanges.size > 0 && this.dustAmount > vtxoMinAmount
                    ? this.dustAmount
                    : vtxoMinAmount;
            const availableCoins = virtualCoins.filter(
                (coin) => !selectedOutpoints.has(vtxoOutpoint(coin)),
            );
            let extraCoins: ExtendedVirtualCoin[];
            try {
                ({ inputs: extraCoins } = selectVirtualCoins(
                    availableCoins,
                    Number(minimumChange) - changeAmount,
                ));
            } catch (error) {
                if (!(error instanceof Error) || error.message !== "Insufficient funds") {
                    throw error;
                }
                // If the balance cannot produce valid change, an exact BTC-only
                // subset can still pay without a change output.
                if (recipients.every((r) => r.assets.length === 0)) {
                    const plainCoins = virtualCoins.filter((coin) => !coin.assets?.length);
                    const exact = plainCoins.find((coin) => coin.value === totalBtcOutput);
                    let exactCoins = exact ? [exact] : undefined;
                    if (!exactCoins) {
                        const byAmount = new Map<number, NormalizedExtendedVirtualCoin>();
                        for (const coin of plainCoins) {
                            const partner = byAmount.get(totalBtcOutput - coin.value);
                            if (partner) {
                                exactCoins = [partner, coin];
                                break;
                            }
                            byAmount.set(coin.value, coin);
                        }
                    }
                    if (exactCoins) {
                        selectedCoins = exactCoins;
                        assetChanges.clear();
                        totalBtcSelected = totalBtcOutput;
                        changeAmount = 0;
                        break;
                    }
                }
                if (canPayChangeAsFee()) {
                    changeAmount = 0;
                    break;
                }
                throw new Error(`Cannot form minimum change amount of ${minimumChange} sats`);
            }

            for (const coin of extraCoins) {
                if (coin.assets) {
                    for (const asset of coin.assets) {
                        const existing = assetChanges.get(asset.assetId) ?? 0n;
                        assetChanges.set(asset.assetId, existing + asset.amount);
                    }
                }
            }

            selectedCoins = [...selectedCoins, ...extraCoins];
            for (const coin of extraCoins) selectedOutpoints.add(vtxoOutpoint(coin));
            totalBtcSelected += extraCoins.reduce((sum, c) => sum + c.value, 0);
            changeAmount = totalBtcSelected - totalBtcOutput;
        }

        // build change receiver with BTC change and all asset changes
        let changeReceiver: Recipient | undefined;
        let changeIndex = 0;
        let change: ChangeDestination | undefined;
        if (changeAmount > 0) {
            const changeTapscript = await this.changeTapscriptFor(
                selectedCoins,
                changeAmount,
                serverPubKey,
                offchainTapscript,
            );
            const changeAddress = changeTapscript.address(this.network.hrp, serverPubKey);
            change = { tapscript: changeTapscript, address: changeAddress.encode() };
            const changeAssets: Asset[] = [];
            for (const [assetId, amount] of assetChanges) {
                if (amount > 0n) {
                    changeAssets.push({ assetId, amount });
                }
            }

            changeIndex = outputs.length;
            outputs.push({
                script:
                    BigInt(changeAmount) < this.dustAmount
                        ? changeAddress.subdustPkScript
                        : changeAddress.pkScript,
                amount: BigInt(changeAmount),
            });

            changeReceiver = {
                address: change.address,
                amount: changeAmount,
                assets: changeAssets.length > 0 ? changeAssets : undefined,
            };
        }

        // create asset packet only if there are assets involved
        const assetInputs = selectedCoinsToAssetInputs(selectedCoins);
        const hasAssets =
            assetInputs.size > 0 || recipients.some((r) => r.assets && r.assets.length > 0);

        // collect custom extension packets from recipients
        const customExtPackets: ExtensionPacket[] = [];
        for (const r of args) {
            if (r.extensions) {
                for (const ext of r.extensions) {
                    customExtPackets.push({
                        type: () => ext.type,
                        serialize: () => ext.payload,
                    });
                }
            }
        }

        const allExtPackets: ExtensionPacket[] = [];
        if (hasAssets) {
            allExtPackets.push(createAssetPacket(assetInputs, recipients, changeReceiver));
        }
        allExtPackets.push(...customExtPackets);

        if (allExtPackets.length > 0) {
            outputs.push(Extension.create(allExtPackets).txOut());
        }

        const sentAmount = recipients.reduce((sum, r) => sum + r.amount, 0);

        // Here, not at registration: the wait for the lock may have outlasted the grace.
        if (this._executorManager) await this.watchPaidCollabExits(recipients);

        return this._submitOffchainSpend(
            selectedCoins,
            outputs,
            {
                sentAmount,
                changeAmount: BigInt(changeAmount),
                changeVout: changeReceiver ? changeIndex : 0,
                offchainTapscript,
                serverPubKey,
                serverUnrollScript,
                changeAssets: changeReceiver?.assets,
                change,
            },
            onReserved,
            !selectedVtxos,
            { validUntil },
        );
    }

    /** Watch again each collab exit among `recipients`, before it is funded. */
    private async watchPaidCollabExits(recipients: readonly Recipient[]): Promise<void> {
        const manager = await this.getContractManager();
        const script = recipients.map((r) => hex.encode(ArkAddress.decode(r.address).pkScript));
        const paid = (await manager.getContracts({ script })).filter(
            (c) => typeof c.metadata?.[COLLAB_EXIT_DESTINATION_KEY] === "string",
        );
        for (const { script } of paid) {
            await withCollabExitRows(async () => {
                const [row] = await manager.getContracts({ script });
                if (row) await watchCollabExit(manager, row);
            });
        }
    }

    /**
     * Change follows its inputs: a send spending a coin at a live renewal watch returns the change
     * to that contract, so the executor keeps renewing it. Otherwise it goes where receives go.
     * Fail-open: a send must not fail over a delegation lookup.
     */
    private async changeTapscriptFor(
        inputs: ExtendedVirtualCoin[],
        changeAmount: number,
        serverPubKey: Bytes,
        own: DefaultVtxo.Script | DelegateVtxo.Script,
    ): Promise<DefaultVtxo.Script | DelegateVtxo.Script> {
        try {
            const live = await this.liveRenewalWatches(toXOnlySignerHex(hex.encode(serverPubKey)));
            for (const coin of inputs) {
                const watch = live.find((w) => w.contract.script === coin.script);
                if (!watch) continue;
                return this.renews(watch, BigInt(changeAmount)) ? watch.script : own;
            }
        } catch (e) {
            console.warn("Unable to inspect executor renewal watches", e);
            return own;
        }
        return this.destinationTapscript(serverPubKey, own, BigInt(changeAmount));
    }

    /** The live executor renewal watches under `signer`, the operator's x-only key. */
    private async liveRenewalWatches(signer: string): Promise<DelegatedContractWatch[]> {
        return (await this.delegatedExecutorContracts("renewal")).filter(
            (w) => w.live && w.signer === signer,
        );
    }

    /**
     * @internal Where the wallet's own renewals pay `amount`: {@link getAddress}, except for
     * `maxFee + dust` or less, which the executor cannot renew, and when any of `inputScripts`
     * sits at a live renewal contract, whatever the reason: the executor had its chance at that
     * coin, and paying it back there only repeats the miss. Both pay the wallet's own address.
     * Fail-open: a renewal must not fail over a delegation lookup.
     *
     * {@link VtxoManager} does not ask for a renewal of a coin that carries assets: `settle()`
     * places assets only at {@link getAddress}, which that renewal pays whatever the rules above say.
     */
    async renewalAddress(amount: bigint, inputScripts: readonly string[] = []): Promise<string> {
        // Both read before the first await: a rotation in between must not mix two epochs.
        const own = this.offchainTapscript;
        const serverPubKey = this.operatorPubkey;
        const addressOf = (tapscript: DefaultVtxo.Script | DelegateVtxo.Script) =>
            tapscript.address(this.network.hrp, serverPubKey).encode();
        if (inputScripts.length > 0) {
            try {
                const live = await this.liveRenewalWatches(
                    toXOnlySignerHex(hex.encode(serverPubKey)),
                );
                if (live.some((w) => inputScripts.includes(w.contract.script))) {
                    return addressOf(own);
                }
            } catch (e) {
                console.warn("Unable to inspect executor renewal watches", e);
                return addressOf(own);
            }
        }
        return addressOf(await this.destinationTapscript(serverPubKey, own, amount));
    }

    /**
     * Shared submit/persist tail of `send` and {@link sendSelectedVtxosToSelf}; callers own coin
     * selection, outputs and the synchronous epoch snapshot.
     */
    private async _submitOffchainSpend(
        inputs: ExtendedVirtualCoin[],
        outputs: TransactionOutput[],
        persist: {
            sentAmount: number;
            changeAmount: bigint;
            changeVout: number;
            offchainTapscript: DefaultVtxo.Script | DelegateVtxo.Script;
            serverPubKey: Bytes;
            serverUnrollScript: CSVMultisigTapscript.Type;
            changeAssets?: Asset[];
            recordSentHistory?: boolean;
            /** Where the change went; `offchainTapscript` when absent. */
            change?: ChangeDestination;
        },
        onReserved?: () => void,
        picked = false,
        options?: { validUntil?: number },
    ): Promise<string> {
        await assertNoIntentLockedInputs(inputs, this.intentRepository);
        assertNoPersistentReservation(inputs, this.persistentReservedOutpoints);
        if (picked) this._assertNotHeld(inputs);
        this._assertNotInFlight(inputs);
        this._addPendingSpends(inputs);
        onReserved?.();
        try {
            const { arkTxid, signedCheckpointTxs } = await this._buildAndSubmitOffchainTx(
                inputs,
                outputs,
                persist.serverUnrollScript,
                options,
            );

            await this.updateDbAfterOffchainTx(
                inputs,
                arkTxid,
                signedCheckpointTxs,
                persist.sentAmount,
                persist.changeAmount,
                persist.changeVout,
                persist.offchainTapscript,
                persist.serverPubKey,
                persist.changeAssets,
                persist.recordSentHistory ?? true,
                persist.change,
            );

            return arkTxid;
        } finally {
            this._removePendingSpends(inputs);
        }
    }

    /**
     * @internal Migration primitive for {@link VtxoManager}: spend the wallet's own
     * deprecated-signer VTXOs into one full-value output on the *active* signer, via the Ark send
     * path (not `settle`) so arkd builds checkpoints against the active epoch. No boarding inputs.
     * The caller must already be on the active signer and have sized the batch. Preserves all
     * input assets; records no `TxSent` history.
     */
    async sendSelectedVtxosToSelf(
        inputs: ExtendedVirtualCoin[],
        now?: TimeHeight,
    ): Promise<string> {
        if (inputs.length === 0) {
            throw new Error("sendSelectedVtxosToSelf: no inputs");
        }
        return this._withTxLock(async (release) => {
            // Snapshot the signer epoch synchronously before any `await` (see `_sendImpl`).
            const offchainTapscript = this.offchainTapscript;
            const serverPubKey = this.operatorPubkey;
            const serverUnrollScript = this.serverUnrollScript;
            const arkAddress = offchainTapscript.address(this.network.hrp, serverPubKey);

            // May be legacy-shaped (status object only), which would read `undefined` for every
            // canonical fact and wrongly fail the expiry check below.
            const normalizedInputs = inputs.map(normalizeVtxo);

            // Only spendable, batch-expiry-bearing VTXOs migrate cooperatively: recoverable ones
            // take the recovery settle path, and the DB update persists the output only when an
            // input expiry exists. `now` lets a multi-VTXO pass agree with its own gate.
            const at = now ?? (await resolveTimeHeight(this.onchainProvider));
            for (const input of normalizedInputs) {
                if (!canSpendOffchain(input, at)) {
                    throw new Error(
                        `sendSelectedVtxosToSelf: input ${input.txid}:${input.vout} is not cooperatively spendable`,
                    );
                }
                if (input.expiresAt === undefined && input.expiresAtHeight === undefined) {
                    throw new Error(
                        `sendSelectedVtxosToSelf: input ${input.txid}:${input.vout} has no batch expiry`,
                    );
                }
            }

            const total = normalizedInputs.reduce((sum, c) => sum + BigInt(c.value), 0n);

            const outputs: TransactionOutput[] = [
                {
                    script:
                        total < this.dustAmount ? arkAddress.subdustPkScript : arkAddress.pkScript,
                    amount: total,
                },
            ];

            // Every input asset routes to the single self output (index 0).
            const assetInputs = selectedCoinsToAssetInputs(normalizedInputs);
            let selfAssets: Asset[] | undefined;
            if (assetInputs.size > 0) {
                const totals = new Map<string, bigint>();
                for (const [, assets] of assetInputs) {
                    for (const a of assets) {
                        totals.set(a.assetId, (totals.get(a.assetId) ?? 0n) + a.amount);
                    }
                }
                selfAssets = [...totals].map(([assetId, amount]) => ({ assetId, amount }));
                const selfReceiver: Recipient = {
                    address: arkAddress.encode(),
                    amount: Number(total),
                    assets: selfAssets,
                };
                const packet = createAssetPacket(assetInputs, [], selfReceiver);
                outputs.push(Extension.create([packet]).txOut());
            }

            return this._submitOffchainSpend(
                normalizedInputs,
                outputs,
                {
                    sentAmount: 0,
                    changeAmount: total,
                    changeVout: 0,
                    offchainTapscript,
                    serverPubKey,
                    changeAssets: selfAssets,
                    recordSentHistory: false,
                    serverUnrollScript,
                },
                this._concurrentSpending ? release : undefined,
            );
        });
    }

    /**
     * Build an offchain transaction from the given inputs and outputs,
     * sign it, submit to the operator provider, and finalize.
     *
     * Signs whatever it is handed, ungated — see {@link settle} for the trade.
     *
     * @returns The Arkade transaction id and operator-signed checkpoint PSBTs (for bookkeeping)
     */
    async buildAndSubmitOffchainTx(
        inputs: ExtendedVirtualCoin[],
        outputs: TransactionOutput[],
        serverUnrollScript: CSVMultisigTapscript.Type = this.serverUnrollScript,
        options?: { validUntil?: number },
    ): Promise<{ arkTxid: string; signedCheckpointTxs: string[] }> {
        const validUntil = captureSendDeadline(options?.validUntil);
        assertSendDeadline(validUntil);
        return this._withTxLock(async () => {
            // Reservation writes don't take the tx lock, so mark the inputs in-flight for a hold
            // to refuse. Inputs a caller already claimed (withSpendLock) stay its own.
            const claimed = inputs.filter(
                ({ txid, vout }) => !this._pendingSpendOutpoints.has(`${txid}:${vout}`),
            );
            this._addPendingSpends(claimed);
            try {
                return await this._buildAndSubmitOffchainTx(inputs, outputs, serverUnrollScript, {
                    validUntil,
                });
            } finally {
                this._removePendingSpends(claimed);
            }
        });
    }

    private async _buildAndSubmitOffchainTx(
        inputs: ExtendedVirtualCoin[],
        outputs: TransactionOutput[],
        serverUnrollScript: CSVMultisigTapscript.Type,
        options?: { validUntil?: number },
    ): Promise<{ arkTxid: string; signedCheckpointTxs: string[] }> {
        this.assertNoDeferredPendingTxRecovery();
        await assertNoIntentLockedInputs(inputs, this.intentRepository);
        assertNoPersistentReservation(inputs, this.persistentReservedOutpoints);
        const validUntil = captureSendDeadline(options?.validUntil);
        assertSendDeadline(validUntil);
        void this.logUngatedInputs("buildAndSubmitOffchainTx", inputs);
        // Before anything is signed or submitted: the tx would build fine from
        // the tapscripts stored on each coin, and only `updateDbAfterOffchainTx`
        // would fail — after the broadcast. @see IContractManager.assertAnnotatable
        await (await this.getContractManager()).assertAnnotatable(inputs);
        inputs = await withOperatorKeyTweaks(this, inputs);
        const offchainTx = buildOffchainTx(
            inputs.map((input) => {
                return {
                    ...input,
                    tapLeafScript: input.forfeitTapLeafScript,
                };
            }),
            outputs,
            serverUnrollScript,
        );

        // arkTx inputs spend checkpoint outputs, so their `witnessUtxo.script` is the checkpoint
        // pkScript; route by the source VTXO scripts instead (positionally aligned to `inputs`).
        const arkTxJobs = inputs.map((input, index) => ({
            index,
            lookupScript: VtxoScript.decode(input.tapTree).pkScript,
        }));
        const identity = this.identity;
        const signer: OffchainTxSigner = {
            signArkTx: async (arkTx, checkpoints) => {
                const checkpointJobs = checkpoints.map((c) =>
                    this.inputSigningJobsFromWitnessUtxos(c),
                );

                // All inputs on the baseline key ⇒ sign all N+1 PSBTs in one popup; the user-signed
                // checkpoints are returned for `submitOffchainTx` to merge onto the operator's.
                const batchEligible =
                    isBatchSignable(identity) &&
                    (await this._signerRouter.canBatch(arkTxJobs, ...checkpointJobs));

                if (batchEligible) {
                    // Clone so a misbehaving provider can't mutate the originals before submitTx.
                    const requests = [
                        {
                            tx: arkTx.clone(),
                            inputIndexes: arkTxJobs.map((j) => j.index),
                        },
                        ...checkpoints.map((c, i) => ({
                            tx: c.clone(),
                            inputIndexes: checkpointJobs[i].map((j) => j.index),
                        })),
                    ];
                    const signed = await identity.signMultiple(requests);
                    if (signed.length !== requests.length) {
                        throw new Error(
                            `signMultiple returned ${signed.length} transactions, expected ${requests.length}`,
                        );
                    }
                    const [firstSignedTx, ...signedCheckpoints] = signed;
                    return { arkTx: firstSignedTx, userSignedCheckpoints: signedCheckpoints };
                }

                return { arkTx: await this._signerRouter.sign(arkTx, arkTxJobs) };
            },
            signCheckpoint: (checkpoint) =>
                this._signerRouter.sign(
                    checkpoint,
                    this.inputSigningJobsFromWitnessUtxos(checkpoint),
                ),
        };

        let awaitingFinalize = false;
        try {
            return await submitOffchainTx(
                this.arkProvider,
                offchainTx,
                signer,
                {
                    // Mark pending before submitting — if we crash between submit and
                    // finalize, the next init recovers via finalizePendingTxs.
                    beforeSubmit: async () => {
                        const ownsPendingFlag =
                            validUntil !== undefined && !(await this.hasPendingTxFlag());
                        this._submitsAwaitingFinalize++;
                        awaitingFinalize = true;
                        await this.setPendingTxFlag(true);
                        try {
                            assertSendDeadline(validUntil);
                        } catch (error) {
                            this._submitsAwaitingFinalize--;
                            awaitingFinalize = false;
                            // An overlapping submit still needs the flag if this process dies.
                            if (ownsPendingFlag && this._submitsAwaitingFinalize === 0) {
                                try {
                                    await this.setPendingTxFlag(false);
                                } catch (clearError) {
                                    console.error(
                                        "Failed to clear pending tx flag after deadline expiry:",
                                        clearError,
                                    );
                                }
                            }
                            throw error;
                        }
                    },
                    afterFinalize: async () => {
                        this._submitsAwaitingFinalize--;
                        awaitingFinalize = false;
                        // An overlapping submit still needs the flag if this process dies.
                        if (this._submitsAwaitingFinalize > 0) return;
                        try {
                            await this.setPendingTxFlag(false);
                        } catch (error) {
                            console.error("Failed to clear pending tx flag:", error);
                        }
                    },
                },
                {
                    // Deprecated keys too: a vtxo built before a rotation is still
                    // spent under the signer its leaf names.
                    verifyServerSignatures: {
                        serverPubkey: this._operatorPubkey,
                        deprecatedServerPubkeys: [...this._deprecatedSigners.keys()].map((h) =>
                            hex.decode(h),
                        ),
                    },
                    oneShot: this.oneShotSubmit,
                },
            );
        } finally {
            if (awaitingFinalize) this._submitsAwaitingFinalize--;
        }
    }

    // Mark inputs spent and save change. `offchainTapscript`/`serverPubKey` are the caller's epoch
    // snapshot, so the record matches what the operator saw even if a rotation lands mid-flight.
    private async updateDbAfterOffchainTx(
        inputs: VirtualCoin[],
        arkTxid: string,
        signedCheckpointTxs: string[],
        sentAmount: number,
        changeAmount: bigint,
        changeVout: number,
        offchainTapscript: DefaultVtxo.Script | DelegateVtxo.Script,
        serverPubKey: Bytes,
        changeAssets?: Asset[],
        // False for self-transfer migrations: a `TxSent` row would show a phantom outflow.
        recordSentHistory: boolean = true,
        change?: ChangeDestination,
    ): Promise<void> {
        const primaryAddress = offchainTapscript.address(this.network.hrp, serverPubKey).encode();
        const changeTapscript = change?.tapscript ?? offchainTapscript;

        try {
            const spentVtxos: ExtendedVirtualCoin[] = [];
            const commitmentTxIds = new Set<string>();
            let batchExpiry: number = Number.MAX_SAFE_INTEGER;

            if (inputs.length !== signedCheckpointTxs.length) {
                console.warn(
                    `updateDbAfterOffchainTx: inputs length (${inputs.length}) differs from signedCheckpointTxs length (${signedCheckpointTxs.length})`,
                );
            }

            // Keyed by spent outpoint, never position: `submitTx` may return checkpoints in any
            // order, and positional pairing would attribute each VTXO to another's checkpoint.
            const checkpointIdByOutpoint = new Map<string, string>();
            for (const encoded of signedCheckpointTxs) {
                const checkpoint = Transaction.fromPSBT(base64.decode(encoded));
                for (let i = 0; i < checkpoint.inputsLength; i++) {
                    const input = checkpoint.getInput(i);
                    if (!input.txid) continue;
                    checkpointIdByOutpoint.set(
                        `${hex.encode(input.txid)}:${input.index}`,
                        checkpoint.id,
                    );
                }
            }

            const cm = await this.getContractManager();
            const annotatedInputs = await cm.annotateVtxos(inputs);
            for (const vtxo of annotatedInputs) {
                const spentFacts = { ...vtxo, isSpent: true };
                const spentBy = checkpointIdByOutpoint.get(`${vtxo.txid}:${vtxo.vout}`);
                spentVtxos.push({
                    ...spentFacts,
                    ...(spentBy ? { spentBy } : {}),
                    arkTxId: arkTxid,
                });

                for (const id of vtxo.commitmentTxIds) {
                    commitmentTxIds.add(id);
                }
                const vtxoExpiry = vtxo.expiresAt?.getTime();
                if (vtxoExpiry) {
                    batchExpiry = Math.min(batchExpiry, vtxoExpiry);
                }
            }

            const createdAt = Date.now();

            // Only save a change virtual output for preconfirmed coins (those with a batchExpiry).
            // Inputs without a batchExpiry are already settled/unrolled and don't need tracking.
            let changeVtxo: NormalizedExtendedVirtualCoin | undefined;
            if (changeAmount > 0n && batchExpiry !== Number.MAX_SAFE_INTEGER) {
                const changeFacts = {
                    isSpent: false,
                    isSwept: false,
                    isPreconfirmed: true,
                    commitmentTxIds: Array.from(commitmentTxIds),
                    expiresAt: new Date(batchExpiry),
                };
                changeVtxo = {
                    txid: arkTxid,
                    vout: changeVout,
                    createdAt: new Date(createdAt),
                    forfeitTapLeafScript: changeTapscript.forfeit(),
                    proofTapLeafScript: changeTapscript.forfeit(),
                    isUnrolled: false,
                    tapTree: changeTapscript.encode(),
                    value: Number(changeAmount),
                    ...changeFacts,
                    spentBy: "",
                    status: {
                        confirmed: false,
                    },
                    assets: changeAssets,
                    script: hex.encode(changeTapscript.pkScript),
                };
            }

            // Route spent rows to their owning contract bucket (inputs may span contracts).
            const contracts = await cm.getContracts();
            const addrByScript = new Map(contracts.map((c) => [c.script, c.address]));

            const spentByScript = new Map<string, ExtendedVirtualCoin[]>();
            for (const v of spentVtxos) {
                if (!v.script) {
                    throw new Error(
                        `Wallet.updateDbAfterOffchainTx: spent VTXO ${v.txid}:${v.vout} has no script`,
                    );
                }
                const arr = spentByScript.get(v.script) ?? [];
                arr.push(v);
                spentByScript.set(v.script, arr);
            }

            for (const [script, vtxos] of spentByScript) {
                // Fail loudly rather than record ownership against the wrong contract.
                validateVtxosForScript(vtxos, script, "Wallet.updateDbAfterOffchainTx");
                const targetAddr = addrByScript.get(script);
                if (!targetAddr) {
                    throw new Error(
                        `Wallet.updateDbAfterOffchainTx: no contract owns script ${script}`,
                    );
                }
                await saveVtxosForContract(
                    this.walletRepository,
                    { script, address: targetAddr },
                    vtxos,
                );
            }

            // Change goes to the primary script, or to the renewal contract its inputs sat at.
            if (changeVtxo) {
                await saveVtxosForContract(
                    this.walletRepository,
                    { script: changeVtxo.script!, address: change?.address ?? primaryAddress },
                    [changeVtxo],
                );
            }

            if (recordSentHistory) {
                await this.walletRepository.saveTransactions(primaryAddress, [
                    {
                        key: {
                            boardingTxid: "",
                            commitmentTxid: "",
                            arkTxid: arkTxid,
                        },
                        amount: sentAmount,
                        type: TxType.TxSent,
                        settled: false,
                        createdAt,
                    },
                ]);
            }
        } catch (e) {
            console.warn("error saving offchain tx to repository", e);
            throw e;
        }
    }

    // mark virtual outputs as spent/settled, remove boarding inputs
    private async updateDbAfterSettle(
        /** The settle's own: asked again after a dispose, the wallet would start a new one. */
        cm: ContractManager,
        inputs: ExtendedCoin[],
        commitmentTxid: string,
    ): Promise<void> {
        try {
            const spentVtxos: ExtendedVirtualCoin[] = [];
            const inputArkTxIds = new Set<string>();
            // Scripts of the settled boarding inputs, which may sit on rotated-away addresses.
            const boardingScripts = new Set<string>();
            const boardingOutpoints: Outpoint[] = [];

            const vtxoInputs = inputs.filter(isVirtualCoin);
            const annotatedVtxos = await cm.annotateVtxos(vtxoInputs);
            const annotatedByKey = new Map(annotatedVtxos.map((v) => [`${v.txid}:${v.vout}`, v]));
            for (const input of inputs) {
                if (isVirtualCoin(input)) {
                    // virtual output = mark it settled
                    const outpoint = `${input.txid}:${input.vout}`;
                    const vtxo = annotatedByKey.get(outpoint);
                    if (!vtxo) {
                        // A gap means the settled row would be silently lost.
                        throw new Error(`missing annotation for virtual coin ${outpoint}`);
                    }
                    if (vtxo.arkTxId) {
                        inputArkTxIds.add(vtxo.arkTxId);
                    }
                    const settledFacts = { ...vtxo, isSpent: true };
                    spentVtxos.push({
                        ...settledFacts,
                        settledBy: commitmentTxid,
                    });
                } else {
                    let pkScript: Uint8Array;
                    try {
                        pkScript = VtxoScript.decode(input.tapTree).pkScript;
                    } catch {
                        pkScript = this.boardingTapscript.pkScript;
                    }
                    boardingScripts.add(hex.encode(pkScript));
                    boardingOutpoints.push({ txid: input.txid, vout: input.vout });
                }
            }

            if (spentVtxos.length > 0) {
                // Route settled rows to their owning contract bucket.
                const contracts = await cm.getContracts();
                const addrByScript = new Map(contracts.map((c) => [c.script, c.address]));

                const byScript = new Map<string, ExtendedVirtualCoin[]>();
                for (const v of spentVtxos) {
                    if (!v.script) {
                        throw new Error(
                            `Wallet.updateDbAfterSettle: spent VTXO ${v.txid}:${v.vout} has no script`,
                        );
                    }
                    const arr = byScript.get(v.script) ?? [];
                    arr.push(v);
                    byScript.set(v.script, arr);
                }

                for (const [script, vtxos] of byScript) {
                    validateVtxosForScript(vtxos, script, "Wallet.updateDbAfterSettle");
                    const targetAddr = addrByScript.get(script);
                    if (!targetAddr) {
                        throw new Error(
                            `Wallet.updateDbAfterSettle: no contract owns script ${script}`,
                        );
                    }
                    await saveVtxosForContract(
                        this.walletRepository,
                        { script, address: targetAddr },
                        vtxos,
                    );
                }
            }

            if (boardingScripts.size > 0) {
                // An explorer that has not seen the commitment yet still lists these as
                // unspent; the pending mark vetoes them until the sync sees the spend.
                try {
                    await cm.markOnchainSpendPending(boardingOutpoints, commitmentTxid, {
                        skipUnknown: true,
                    });
                } catch (e) {
                    console.warn("Settled boarding inputs not marked pending", e);
                }
                try {
                    await cm.syncOnchain([...boardingScripts]);
                } catch (e) {
                    console.warn("Onchain boarding sync after settle failed", e);
                }
            }
        } catch (e) {
            console.warn("error updating repository after settle", e);
            throw e;
        }
    }
}

/** Earliest expiry first, then largest value: the order {@link selectVirtualCoins} spends in. */
export function bySelectionOrder(
    a: NormalizedExtendedVirtualCoin,
    b: NormalizedExtendedVirtualCoin,
): number {
    const expiryA = a.expiresAt?.getTime() || Number.MAX_SAFE_INTEGER;
    const expiryB = b.expiresAt?.getTime() || Number.MAX_SAFE_INTEGER;
    if (expiryA !== expiryB) {
        return expiryA - expiryB; // Earlier expiry first
    }

    return b.value - a.value; // Larger amount first
}

/**
 * Select virtual outputs to reach a target amount, prioritizing those closer to expiry
 * @param coins List of virtual outputs to select from
 * @param targetAmount Target amount to reach in satoshis
 * @returns Selected virtual outputs and change amount
 */
export function selectVirtualCoins(
    coins: ExtendedVirtualCoin[],
    targetAmount: number,
): {
    inputs: ExtendedVirtualCoin[];
    changeAmount: bigint;
} {
    // Normalized once up front rather than per comparison, which would be O(n log n)
    // normalizations.
    const sortedCoins = coins.map(normalizeVtxo).sort(bySelectionOrder);

    const selectedCoins: ExtendedVirtualCoin[] = [];
    let selectedAmount = 0;

    for (const coin of sortedCoins) {
        selectedCoins.push(coin);
        selectedAmount += coin.value;

        if (selectedAmount >= targetAmount) {
            break;
        }
    }

    if (selectedAmount === targetAmount) {
        return { inputs: selectedCoins, changeAmount: 0n };
    }

    if (selectedAmount < targetAmount) {
        throw new Error("Insufficient funds");
    }

    const changeAmount = BigInt(selectedAmount - targetAmount);

    return {
        inputs: selectedCoins,
        changeAmount,
    };
}

/**
 * Raised when a wait is cancelled through its `AbortSignal` or `timeoutMs`. `name` is
 * `"AbortError"`, so DOM and SDK aborts can be handled identically.
 */
export class AbortError extends Error {
    constructor(message = "Operation aborted") {
        super(message);
        this.name = "AbortError";
    }
}

/**
 * A VTXO named for a spend or a hold is held, or already being spent by another operation.
 * Match on `name`, not `instanceof`: only the name survives the service-worker boundary.
 */
export class VtxoReservedError extends Error {
    readonly name = "VtxoReservedError";

    constructor(
        readonly outpoints: readonly string[],
        readonly holder: "in-flight" | "held",
    ) {
        super(
            `${outpoints.join(", ")} ${holder === "held" ? "held by reserveVtxos" : "already being spent by another operation"}`,
        );
    }
}

/** A hold excluding its inputs from automatic selection. */
export interface VtxoReservation {
    readonly outpoints: readonly Outpoint[];
    /** Idempotent. */
    release(): void | Promise<void>;
}

/** @internal Submits an Arkade transaction for {@link Wallet.withSpendLock}'s caller. */
export type OffchainSubmit = (
    inputs: ExtendedVirtualCoin[],
    outputs: TransactionOutput[],
) => Promise<{ arkTxid: string; signedCheckpointTxs: string[] }>;

/** Options for {@link waitForIncomingFunds}. */
export interface WaitForIncomingFundsOptions {
    /**
     * Cancels the wait. On abort the underlying subscription is stopped and
     * the returned promise rejects — with the signal's `reason` when the
     * caller supplied an `Error`, otherwise an {@link AbortError}.
     */
    signal?: AbortSignal;

    /**
     * Cancels the wait after this many milliseconds, rejecting with an
     * {@link AbortError}. Equivalent to passing an `AbortSignal.timeout`
     * signal, without requiring that API on the target platform.
     */
    timeoutMs?: number;
}

/**
 * Surface an abort reason like `fetch`: a caller's `Error` as-is, else an {@link AbortError}
 * (not every target runtime exposes the platform `DOMException` as an `Error`).
 */
function abortReason(signal: AbortSignal): unknown {
    const { reason } = signal as AbortSignal & { reason?: unknown };
    if (reason instanceof Error) return reason;
    return new AbortError(typeof reason === "string" ? reason : undefined);
}

/**
 * Wait for incoming funds to the wallet.
 *
 * Keeps live network watchers open until it settles. **Cancel it if you won't await it to
 * completion** (`signal` / `timeoutMs`): a `Promise.race` against a timer abandons the loser
 * without stopping its watchers, and in a loop stacks subscriptions until the process exits.
 *
 * @param wallet - The wallet to wait for incoming funds
 * @param options - Cancellation options; see {@link WaitForIncomingFundsOptions}
 * @returns A promise that resolves the next new coins received by the wallet's address
 * @throws {AbortError} If cancelled via `signal` or `timeoutMs`
 * @example
 * ```typescript
 * // Wake early on a deposit, but give up after 30s and release the watchers.
 * try {
 *   const funds = await waitForIncomingFunds(wallet, { timeoutMs: 30_000 })
 * } catch (e) {
 *   if ((e as Error).name !== "AbortError") throw e
 * }
 * ```
 */
export async function waitForIncomingFunds(
    wallet: NotifiesIncomingFunds,
    options?: WaitForIncomingFundsOptions,
): Promise<IncomingFunds> {
    const { signal, timeoutMs } = options ?? {};

    if (signal?.aborted) throw abortReason(signal);

    let stopFunc: (() => void) | undefined;
    let settled = false;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;

    // The stop handle comes from the caller's implementation, so it may throw. A broken
    // stop() must not keep the promise from settling, and it must not be silent.
    const stopSafely = (stop: () => void) => {
        try {
            stop();
        } catch (e) {
            console.warn("waitForIncomingFunds teardown failed", e);
        }
    };

    return new Promise<IncomingFunds>((resolve, reject) => {
        // One teardown path for every exit, so nothing outlives the promise.
        const settle = (deliver: () => void) => {
            if (settled) return;
            settled = true;

            if (timeoutId !== undefined) clearTimeout(timeoutId);
            if (onAbort) signal?.removeEventListener("abort", onAbort);
            if (stopFunc) stopSafely(stopFunc);
            deliver();
        };

        const cancel = (reason: unknown) => settle(() => reject(reason));

        if (signal) {
            onAbort = () => cancel(abortReason(signal));
            // No `{ once: true }`: `settle` already removes it on every exit.
            signal.addEventListener("abort", onAbort);
        }

        if (timeoutMs !== undefined) {
            timeoutId = setTimeout(
                () => cancel(new AbortError(`waitForIncomingFunds timed out after ${timeoutMs}ms`)),
                timeoutMs,
            );
        }

        try {
            wallet
                .notifyIncomingFunds((funds: IncomingFunds) => {
                    // Skip purely outgoing events (empty `newVtxos` / `coins`), or a self-send's spent
                    // half could resolve this before its `vtxo_received` arrives.
                    const hasFunds =
                        funds.type === "utxo" ? funds.coins.length > 0 : funds.newVtxos.length > 0;
                    if (settled || !hasFunds) return;

                    settle(() => resolve(funds));
                })
                .then((stop) => {
                    stopFunc = stop;
                    // May have settled before the handle arrived; don't leak it.
                    if (settled) stopSafely(stop);
                })
                .catch((error) => {
                    // Else a caller whose providers are down hangs forever on an unhandled rejection.
                    cancel(error);
                });
        } catch (error) {
            // notifyIncomingFunds threw synchronously, before returning its promise.
            // Route it through cancel so the timeout and abort listener are cleaned up too.
            cancel(error);
        }
    });
}
