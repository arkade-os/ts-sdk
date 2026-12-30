import { Transaction } from "./utils/transaction";
export { assertNonNegativeMs, assertTimerMs } from "./utils/time";
export {
    createPrfPasskey,
    evaluatePrf,
    mnemonicFromPrf,
    prfSupport,
    DEFAULT_PASSKEY_LABEL,
    PrfUnavailable,
    PasskeyCancelled,
    PasskeyUnconfirmed,
} from "./identity/passkey";
export type { WebAuthnClient, PrfUnavailableReason } from "./identity/passkey";
export type {
    PasskeySource,
    PasskeyMnemonic,
    AezeedOptions,
    AezeedOrigin,
} from "./identity/seedIdentity";
export { isAezeedMnemonic } from "./identity/aezeed";
export { TreeSignerSession } from "./tree/signingSession";
import { SingleKey, ReadonlySingleKey } from "./identity/singleKey";
import {
    SeedIdentity,
    MnemonicIdentity,
    AezeedIdentity,
    ReadonlyDescriptorIdentity,
} from "./identity/seedIdentity";
import type {
    SeedIdentityOptions,
    MnemonicOptions,
    NetworkOptions,
    DescriptorOptions,
} from "./identity/seedIdentity";
import {
    Identity,
    ReadonlyIdentity,
    BatchSignableIdentity,
    SignRequest,
    isBatchSignable,
    DescriptorIdentity,
    isHDDeterministicSignCapable,
    deriveDescriptorLeafPubKey,
    deriveDescriptorLeafCompressedPubKey,
    normalizeToDescriptor,
    parseHDDescriptor,
    identityDescriptor,
    isSigningIdentity,
} from "./identity";
import type {
    DescriptorIdentityOptions,
    DescriptorSigner,
    HDDeterministicSignCapable,
} from "./identity";
import {
    isHDWalletCapable,
    isHDAllocationCapable,
    isAddressAllocationCapable,
    ForeignDescriptorError,
    WalletCannotAllocateAddressError,
    resolveDescriptorSigner,
} from "./wallet/hdWalletCapable";
import {
    ARKADE_SALTED_PREIMAGE_TAG,
    ARKADE_SWAP_PREIMAGE_TAG,
    adoptContractDescriptor,
    buildPreimageMessage,
    buildSaltedPreimageMessage,
    contractPreimage,
    contractSigner,
    isDeterministicSigner,
    isPerArtifactDescriptor,
    provisionClaimSecret,
    provisionRefundKey,
    WalletCannotSignError,
} from "./wallet/contractSecrets";
import type {
    DeterministicSigner,
    ProvisionedClaimSecret,
    ProvisionedKey,
} from "./wallet/contractSecrets";
import type {
    AddressAllocationCapable,
    HDAllocationCapable,
    HDWalletCapable,
} from "./wallet/hdWalletCapable";
import { ArkAddress } from "./script/address";
import { UnifiedHTLC, UnifiedHTLCLegacy } from "./script/contracts/unifiedHtlc";
import { DefaultVtxo } from "./script/default";
import { DelegateVtxo } from "./script/delegate";
import { MessageHandler, RequestEnvelope, ResponseEnvelope, MessageBus } from "./worker/messageBus";
import {
    VtxoScript,
    EncodedVtxoScript,
    TapLeafScript,
    TapTreeCoder,
    getSequence,
    scriptFromTapLeafScript,
} from "./script/base";
import { assembleBtcdTaprootTree } from "./script/taprootTree";
import {
    TxType,
    IWallet,
    IReadonlyWallet,
    OutputIndexer,
    SubmitProvider,
    ArkadeReader,
    ArkadeBroadcaster,
    GetOperatorInfoOptions,
    GetArkadeInfoOptions,
    NormalizedVtxoPage,
    BaseWalletConfig,
    GetNewAddressesOptions,
    NewAddress,
    NewAddressType,
    WalletConfig,
    WalletMode,
    ReadonlyWalletConfig,
    ProviderClass,
    ArkTransaction,
    Coin,
    ExtendedCoin,
    ExtendedVirtualCoin,
    NormalizedExtendedVirtualCoin,
    WalletBalance,
    SendBitcoinParams,
    SettleParams,
    Status,
    Outpoint,
    VirtualCoin,
    TxKey,
    GetVtxosFilter,
    GetSpendableVtxosFilter,
    TapLeaves,
    StorageConfig,
    isSubdust,
    // VTXO capability predicates
    canRecoverOnchain,
    canSpendOffchain,
    canSweepOnchain,
    isVtxoSpent,
    isPastExpiry,
    isVirtualCoin,
    TimeHeight,
    // Asset types
    Asset,
    Recipient,
    SendParams,
    InputExpiryFloor,
    CosignOnchainOptions,
    SendOnchainParams,
    IssuanceParams,
    IssuanceResult,
    ReissuanceParams,
    BurnParams,
    AssetDetails,
    AssetMetadata,
    KnownMetadata,
    IAssetManager,
    IReadonlyAssetManager,
} from "./wallet";
export {
    ActivityRegistry,
    boardingResolver,
    // The reader-compatible bulk read `OutputIndexer`'s doc points at, and the
    // single-shot normalizer it wraps. Exported so a plugin holding only a
    // wallet can follow the doc without re-implementing the chunk/page loop.
    getAllNormalizedVtxos,
    getNormalizedVtxos,
    // Exported for callers that want bounded pages of the other reads, such as
    // virtual txs and chains. `getVtxos` pages itself when no page is named.
    indexerPages,
    toOffchainInputFeeParams,
    collabExitResolver,
    assetMintResolver,
    createDefaultActivityRegistry,
    type Activity,
    type ActivityIntent,
    type GroupMembership,
    type ActivityResolver,
    type TxTag,
} from "./wallet";
export {
    registerWalletRestoreHook,
    type WalletRestoreHook,
} from "./wallet/restoreHooks";
import { Batch } from "./wallet/batch";
import {
    signingDescriptorIndex,
    strictSigningDescriptorIndex,
} from "./wallet/walletReceiveRotator";
import {
    Wallet,
    ReadonlyWallet,
    MAX_USED_SIGNING_DESCRIPTORS_LOOK_AHEAD,
    waitForIncomingFunds,
    AbortError,
    VtxoReservedError,
    type VtxoReservation,
    type WaitForIncomingFundsOptions,
    IncomingFunds,
    NotifiesIncomingFunds,
    selectVirtualCoins,
    BoardingUtxoGroup,
    type ArkadeCashClaimResult,
    type ArkadeCashUnclaimedReason,
    type ArkadeCashUnclaimedVtxo,
    type ArkadeCashVtxoRef,
    type ArkadeCashRecoveringVtxo,
    ArkadeCashCreateError,
    ArkadeCashOperatorMismatchError,
    DescriptorSigningProviderMissingError,
    MissingSigningDescriptorError,
} from "./wallet/wallet";
import { createAssetPacket, selectCoinsWithAsset } from "./wallet/asset";
import { TxTree, TxTreeNode } from "./tree/txTree";
import { SignerSession, TreeNonces, TreePartialSigs } from "./tree/signingSession";
import { DustChangeError, OversizedChangeError, Ramps } from "./wallet/ramps";
import { HDDescriptorProvider } from "./wallet/hdDescriptorProvider";
import { StaticDescriptorProvider } from "./identity/staticDescriptorProvider";
import { KeyringDescriptorProvider } from "./identity/keyringDescriptorProvider";
import type { DescriptorProvider, DescriptorSigningRequest } from "./identity/descriptorProvider";
import { isVtxoExpiringSoon, VtxoManager } from "./wallet/vtxo-manager";
import type {
    IVtxoManager,
    RenewVtxosOptions,
    RenewalSplit,
    RenewalSplitContext,
    SettlementConfig,
    MigrateDeprecatedSignerOptions,
    DeprecatedSignerMigrationReport,
    DeprecatedSignerReport,
    MigrationVtxoRef,
    MigrationLegReport,
    MigrationLegSkipReason,
    MigrationGlobalSkipReason,
} from "./wallet/vtxo-manager";
import {
    classifyContractSigner,
    classifyAgainstSignerSet,
    signerSetFromInfo,
    isCooperativelyMigratable,
    toXOnlySignerHex,
} from "./wallet/signerRotation";
import type { SignerStatus, SignerClassification, SignerSet } from "./wallet/signerRotation";
import {
    ServiceWorkerWallet,
    ServiceWorkerReadonlyWallet,
    DEFAULT_MESSAGE_TIMEOUTS,
} from "./wallet/serviceWorker/wallet";
import type {
    MessageTimeouts,
    ServiceWorkerWalletMode,
    WalletUpdate,
} from "./wallet/serviceWorker/wallet";
import { OnchainWallet } from "./wallet/onchain";
import { setupServiceWorker } from "./worker/browser/utils";
import {
    ESPLORA_URL,
    EsploraProvider,
    OnchainProvider,
    ExplorerTransaction,
} from "./providers/onchain";
import {
    ELECTRUM_TCP_ENDPOINT,
    ELECTRUM_TCP_HOST,
    ELECTRUM_WS_URL,
    ElectrumOnchainProvider,
    WsElectrumChainSource,
    defaultOnchainProvider,
} from "./providers/electrum";
import type {
    ElectrumSocket,
    ElectrumTcpEndpoint,
    TransactionHistory as ElectrumTransactionHistory,
    BlockHeader as ElectrumBlockHeader,
    Unspent as ElectrumUnspent,
} from "./providers/electrum";
import {
    RestOperatorProvider,
    RestArkProvider,
    DigestMismatchError,
    OnchainCosignUnsupportedError,
    OnchainCosignRejectedError,
    OnchainCosignAmbiguousError,
    OperatorProvider,
    ArkProvider,
    SettlementEvent,
    SettlementEventType,
    OperatorInfo,
    ArkadeInfo,
    SignedIntent,
    Output,
    SignedProof,
    TxNotification,
    TxNotificationEvent,
    SweepTxNotification,
    BatchFinalizationEvent,
    BatchFinalizedEvent,
    BatchFailedEvent,
    TreeSigningStartedEvent,
    TreeNoncesEvent,
    BatchStartedEvent,
    TreeTxEvent,
    TreeSignatureEvent,
    ScheduledSession,
    FeeInfo,
} from "./providers/ark";
import { CachingOperatorProvider, CachingArkProvider } from "./providers/cachingArk";
import {
    DelegateProvider,
    DelegateInfo,
    DelegateOptions,
    RestDelegateProvider,
} from "./providers/delegate";
import {
    DelegatedOutput,
    ExecutorArtifact,
    ExecutorDelegation,
    ExecutorDelegationDetails,
    ExecutorInfo,
    ExecutorProvider,
    ExecutorRequestError,
    ExecutorTemplate,
    ExecutorTemplateDetails,
    ExecutorTemplateParam,
    RestExecutorProvider,
} from "./providers/executor";
import { seal as sealTemplateSecret } from "./arkade/template/ecies";
import {
    CLTVMultisigTapscript,
    ConditionCSVMultisigTapscript,
    ConditionMultisigTapscript,
    CSVMultisigTapscript,
    decodeTapscript,
    MultisigTapscript,
    TapscriptType,
    ArkTapscript,
    RelativeTimelock,
} from "./script/tapscript";
import {
    hasBoardingTxExpired,
    buildOffchainTx,
    assertSubmittedArkTxid,
    matchServerCheckpoints,
    verifyTapscriptSignatures,
    assertAllowedSighashTypes,
    claimWithPreimageIdentity,
    signAndSubmitOffchainTx,
    submitViaEmulator,
    ArkTxInput,
    OffchainTx,
    VerifyServerSignatures,
    combineTapscriptSigs,
    isValidArkAddress,
} from "./utils/arkTransaction";
import { getRandomId, assertRecipientArkadeAddress } from "./wallet/utils";
import type { RecipientArkadeAddressContext } from "./wallet/utils";
import {
    VtxoTaprootTree,
    ConditionWitness,
    PrevArkTxField,
    PrevoutTxField,
    OperatorKeyTweak,
    getArkPsbtFields,
    setArkPsbtField,
    ArkPsbtFieldCoder,
    ArkPsbtFieldKey,
    ArkPsbtFieldKeyType,
    CosignerPublicKey,
    VtxoTreeExpiry,
} from "./utils/unknownFields";
import {
    resolvePrevTxs,
    attachPrevArkTxs,
    attachPrevoutTxs,
    withPrevTxs,
    PrevTxUnavailableError,
    type PrevTxSource,
    type RawTxSource,
    type WithPrevTx,
} from "./utils/prevoutTx";
import { Intent, Proof, type IntentCoin, type ProofInput } from "./proof";
import { BIP322 } from "./bip322";
import { ArkNote } from "./arknote";
import { ArkadeCash } from "./arkadeCash";
export type { ArkadeCashRequest, ArkadeCashResponse } from "./arkadeCash/messages";
export type { ArkadeCashRecord, ArkadeCashAction, ArkadeCashTx } from "./arkadeCash/tracker";
export type { ArkadeCashStatus, ArkadeCashStatusReport } from "./arkadeCash/status";
export {
    addArkadeCashRecord,
    arkadeCashId,
    arkadeCashResolver,
    createArkadeCashTracker,
    mergeArkadeCashRecord,
} from "./arkadeCash/tracker";
export { readArkadeCash } from "./arkadeCash/status";
import {
    getNetwork,
    networkFromOperatorInfo,
    networkFromArkadeInfo,
    networks,
    Network,
    NetworkName,
    OperatorNetworkName,
    defaultEmulatorPubkey,
    resolveEmulatorPubkey,
    DEFAULT_ARKADE_EMULATOR_URL,
    OPERATOR_URL,
    BITCOIN_EMULATOR_PUBKEY,
    MUTINYNET_EMULATOR_PUBKEY,
    REGTEST_EMULATOR_PUBKEY,
} from "./networks";
import {
    RestIndexerProvider,
    IndexerProvider,
    IndexerTxType,
    ChainTxType,
    GetVtxosOptions,
    GetUtxosOptions,
    IndexerUtxo,
    PageResponse,
    BatchInfo,
    ChainTx,
    CommitmentTx,
    TxHistoryRecord,
    VtxoChain,
    Tx,
    Vtxo,
    PaginationOptions,
    DEFAULT_VTXO_PAGE_SIZE,
    SubscriptionResponse,
    SubscriptionHeartbeat,
    SubscriptionEvent,
    SubscriptionFilter,
} from "./providers/indexer";
import {
    RestEmulatorProvider,
    type EmulatorProvider,
    type EmulatorInfo,
    type ConnectorTreeNode,
} from "./providers/emulator";
export {
    EventSourceUnavailableError,
    configureEventSource,
    getConfiguredEventSource,
    isEventSourceUnavailableError,
    resolveEventSource,
    type EventSourceCapable,
    type EventSourceFactory,
    type EventSourceLike,
} from "./providers/eventSource";
import type {
    ArkadeBatchInput,
    ArkadeExtendedCoin,
    ArkadeExtendedVirtualCoin,
} from "./arkade/batch";
import { Nonces } from "./musig2/nonces";
import { PartialSig } from "./musig2/sign";
import { AnchorBumper, P2A } from "./utils/anchor";
import { TxWeightEstimator, type VSize } from "./utils/txSizeEstimator";
import { Unroll } from "./wallet/unroll";
import { exitObserverFor, notifyExitObserved } from "./wallet/exitObserver";
import type { OnExitObserved } from "./wallet/exitObserver";
import {
    UnilateralExit,
    createExitChainResolver,
    deserializeExitPackage,
    serializeExitPackage,
} from "./wallet/exit";
import type {
    ExitDelay,
    ExitMode,
    ExitPackage,
    ExitQuote,
    ExitStep,
    ExitTotals,
    ExitVtxoInfo,
    ExitOptions,
    ExecutorEvent,
    ExecutorOptions,
    ExitFeeWallet,
    ExitCaptureMode,
    ExitChainResolver,
    ExitDataSource,
} from "./wallet/exit";
import {
    ArkError,
    ArkErrorName,
    HttpResponseError,
    isArkError,
    maybeArkError,
    ProviderUnavailableError,
    ServerResponseMismatchError,
} from "./providers/errors";
import type { ProviderKind } from "./providers/errors";
import { isRetryableProviderError } from "./providers/availability";
import {
    OnchainCosignNotSubmittedError,
    SendDeadlineExceededError,
    assertSendDeadline,
    captureSendDeadline,
} from "./wallet/sendDeadline";
import type { ServerInfoSource } from "./wallet/arkInfoSnapshot";
import type { ProviderConnectionState } from "./wallet/wallet";
import type { ContractSyncState } from "./contracts/contractManager";
import { validateVtxoTxGraph, validateConnectorsTxGraph } from "./tree/validation";
import {
    validateBatchRecipients,
    assertFinalCommitmentMatchesValidated,
} from "./wallet/validation";
import {
    assertValidBatchExpiry,
    defaultBatchExpiryPolicy,
    resolveBatchExpiryPolicy,
    DEFAULT_MIN_BATCH_EXPIRY_SECONDS,
    REGTEST_MIN_BATCH_EXPIRY_SECONDS,
} from "./wallet/batchExpiry";
import type { BatchExpiryPolicy } from "./wallet/batchExpiry";
import { assertValidServerUnrollScript } from "./wallet/checkpointExitDelay";
import { buildForfeitTx } from "./forfeit";
import { IndexedDBWalletRepository } from "./repositories/indexedDB/walletRepository";
import { IndexedDBContractRepository } from "./repositories/indexedDB/contractRepository";
import { InMemoryWalletRepository } from "./repositories/inMemory/walletRepository";
import { InMemoryContractRepository } from "./repositories/inMemory/contractRepository";
import {
    InMemoryBatchRegistrationRepository,
    InMemoryIntentRepository,
} from "./repositories/inMemory/intentRepository";
import { InMemoryVirtualTxRepository } from "./repositories/inMemory/virtualTxRepository";
import {
    IndexedDBBatchRegistrationRepository,
    IndexedDBIntentRepository,
} from "./repositories/indexedDB/intentRepository";
import { IndexedDBVirtualTxRepository } from "./repositories/indexedDB/virtualTxRepository";
import {
    isTerminalBatchRegistrationState,
    isTerminalIntentState,
    BATCH_REGISTRATION_TERMINAL_STATES,
    INTENT_TERMINAL_STATES,
} from "./repositories/intentRepository";
import type {
    BatchRegistrationRepository,
    BatchRegistrationState,
    IntentRepository,
    BatchRegistration,
    ArkIntent,
    ArkIntentState,
    BatchRegistrationFilter,
    IntentFilter,
    BatchRegistrationPageFilter,
    IntentPageFilter,
} from "./repositories/intentRepository";
import type {
    VirtualTxRepository,
    VirtualTx,
    VtxoBranch,
} from "./repositories/virtualTxRepository";
import { ChainedTxType } from "./repositories/virtualTxRepository";
import type {
    WalletRepository,
    WalletState,
    AtomicWalletState,
    TransactionHistoryPageFilter,
    TransactionHistoryPageCursor,
    ScriptVtxoCursor,
    ScriptVtxoPageOptions,
    StoredVtxo,
} from "./repositories/walletRepository";
import type { ContractRepository, ContractFilter } from "./repositories/contractRepository";
import { DelegateManagerImpl, IDelegateManager } from "./wallet/delegate";
import {
    DELEGATION_EXPIRES_KEY,
    DELEGATION_LOCAL_STATUS,
    DELEGATION_REGISTERED_KEY,
    DELEGATION_STATUS_KEY,
    DelegatedWallet,
    CollabExitRegistration,
    CollabExitOutcome,
    CollabExitStatus,
    DelegationOptions,
    ExecutorManagerImpl,
    ExecutorWatchMetadata,
    ExecutorWatchRegistration,
    IExecutorManager,
    RegistrationOptions,
    watchExecutorContracts,
} from "./wallet/executor";

export * from "./arkfee";
export {
    MAX_PAGE_SIZE,
    assertPageRequest,
    pageResult,
    iteratePages,
    collectPages,
} from "./repositories/page";
export type { PageRequest, PageResult } from "./repositories/page";
export {
    collectVtxos,
    collectUtxos,
    collectScriptVtxos,
    collectTransactionHistory,
    compareOutpoints,
    compareHistoryCursors,
    assertHistoryPageFilter,
    utxoEntries,
    applyWalletStateUpdate,
    pageOutpoints,
    pageTransactionHistory,
} from "./repositories/walletRepository";
export {
    collectContracts,
    contractFilterMatchesNothing,
    pageContracts,
} from "./repositories/contractRepository";
export { watchStateOf } from "./contracts/types";
export { scopeOf } from "./contracts/scope";
export { collectBatchRegistrations, collectIntents } from "./repositories/intentRepository";
export {
    classifyBoardingExpiry,
    decodeBoardingExit,
    type BoardingExpiry,
} from "./utils/arkTransaction";
export type {
    StoredVtxoReservation,
    VtxoReservationRepository,
} from "./repositories/vtxoReservationRepository";
export { IndexedDBVtxoReservationRepository } from "./repositories/indexedDB/vtxoReservationRepository";
export * from "./extension";
export * as asset from "./extension/asset";
export * as arkade from "./arkade";
// Also at the root, so `import { Arkade }` works without the namespace.
export { Arkade } from "./arkade";
export * from "./extension/emulator";

// BIP21 codec (reused by the payment rails) + the modular payment router.
export * from "./utils/bip21";
export * from "./payment";

// Contracts
// Side-effect import: registers the built-in handlers with `contractHandlers`.
// Kept as a bare import so the registration runs even though the named
// re-export path through `./contracts/index.ts` is intentionally avoided
// (the barrel re-exports caused Rollup chunk-circularity warnings in the
// dts emit when combined with tsup's splitting).
import "./contracts/handlers";
import { ContractManager } from "./contracts/contractManager";
import type {
    IContractManager,
    ContractManagerConfig,
    CreateContractParams,
} from "./contracts/contractManager";
import { ContractWatcher } from "./contracts/contractWatcher";
import type {
    ContractWatcherConfig,
    ContractWatcherEventCallback,
} from "./contracts/contractWatcher";
import { contractHandlers } from "./contracts/handlers/registry";
import { DefaultContractHandler } from "./contracts/handlers/default";
import type { DefaultContractParams } from "./contracts/handlers/default";
import { DelegateContractHandler } from "./contracts/handlers/delegate";
import type { DelegateContractParams } from "./contracts/handlers/delegate";
import { isCsvSpendable, isCltvSatisfied } from "./contracts/handlers/helpers";
import { BoardingContractHandler } from "./contracts/handlers/boarding";
import type { BoardingContractParams } from "./contracts/handlers/boarding";
import { ArkadeContractHandler } from "./contracts/handlers/arkade";
import { ExecutorContractHandler } from "./contracts/handlers/executor";
import type { ExecutorContractParams } from "./contracts/handlers/executor";
import type { ArkadeService, OperatorConfig } from "./arkade/service";
import { UnsupportedProgramVersionError, type ArkadeContractParams } from "./arkade/program";
import {
    encodeArkContract,
    decodeArkContract,
    contractFromArkContract,
    contractFromArkContractWithAddress,
    isArkContract,
} from "./contracts/arkcontract";
import type { ParsedArkContract } from "./contracts/arkcontract";
import { hasCandidates, isContractVtxoEvent, isDiscoverable } from "./contracts/types";
import { OnchainCosignPreflightError, isCosignFallback } from "./contracts/onchainSpend";
import {
    isContractGenericallySpendable,
    gatedContracts,
    gateExclusion,
    outpointExclusion,
    outpointReasons,
    logExcludedVtxos,
    UnannotatableInputError,
} from "./contracts/spendability";
import type { ExcludableVtxo, VtxoExclusion } from "./contracts/spendability";
import type {
    Contract,
    ContractVtxo,
    ContractState,
    ContractWatchState,
    ContractScope,
    ContractEvent,
    ContractEventCallback,
    ContractVtxoEvent,
    ContractBalance,
    ContractWithVtxos,
    ContractHandler,
    WatchedScript,
    PathSelection,
    PathContext,
    ExtendedContractVtxo,
    Discoverable,
    DiscoveryDeps,
    DiscoveredContract,
    CandidateDeps,
} from "./contracts/types";
import type { ScanResult, ScanContractsOptions, HandlerError } from "./contracts/contractManager";
import { timelockToSequence, sequenceToTimelock } from "./utils/timelock";
import { toXOnly } from "./utils/keys";
import { buildVersion, sdkVersion, FetchError, READ_TIMEOUT_MS } from "./utils/fetch";
import {
    closeDatabase,
    openDatabase,
    DatabaseUpgradeBlockedError,
    BLOCKED_UPGRADE_TIMEOUT_MS,
} from "./repositories/indexedDB/manager";
import {
    createManagedConnection,
    ConnectionDisposedError,
} from "./repositories/indexedDB/managedConnection";
import {
    promisifyRequest,
    awaitTransaction,
    deleteByIndex,
    getAllByIndexValues,
} from "./repositories/indexedDB/idbUtils";
import type { ManagedConnection } from "./repositories/indexedDB/managedConnection";
import {
    WalletMessageHandler,
    WalletNotInitializedError,
    ReadonlyWalletError,
    DelegateNotConfiguredError,
} from "./wallet/serviceWorker/wallet-message-handler";
import {
    MESSAGE_BUS_INITIALIZING,
    MESSAGE_BUS_NOT_INITIALIZED,
    MessageBusInitializingError,
    MessageBusNotInitializedError,
    ServiceWorkerTimeoutError,
    isMessageBusInitializingError,
    isMessageBusNotInitializedError,
} from "./worker/errors";
import { AssetManager, ReadonlyAssetManager } from "./wallet/asset-manager";

export {
    // Wallets
    Wallet,
    ReadonlyWallet,
    MAX_USED_SIGNING_DESCRIPTORS_LOOK_AHEAD,
    SingleKey,
    ReadonlySingleKey,
    SeedIdentity,
    MnemonicIdentity,
    AezeedIdentity,
    ReadonlyDescriptorIdentity,
    isBatchSignable,
    DescriptorIdentity,
    isHDDeterministicSignCapable,
    isHDWalletCapable,
    isHDAllocationCapable,
    isAddressAllocationCapable,
    ForeignDescriptorError,
    WalletCannotAllocateAddressError,
    resolveDescriptorSigner,
    ARKADE_SALTED_PREIMAGE_TAG,
    ARKADE_SWAP_PREIMAGE_TAG,
    adoptContractDescriptor,
    buildPreimageMessage,
    buildSaltedPreimageMessage,
    contractPreimage,
    contractSigner,
    isDeterministicSigner,
    isPerArtifactDescriptor,
    provisionClaimSecret,
    provisionRefundKey,
    WalletCannotSignError,
    signingDescriptorIndex,
    strictSigningDescriptorIndex,
    deriveDescriptorLeafPubKey,
    deriveDescriptorLeafCompressedPubKey,
    normalizeToDescriptor,
    parseHDDescriptor,
    identityDescriptor,
    isSigningIdentity,
    OnchainWallet,
    Ramps,
    DustChangeError,
    OversizedChangeError,
    VtxoManager,
    classifyContractSigner,
    classifyAgainstSignerSet,
    signerSetFromInfo,
    isCooperativelyMigratable,
    toXOnlySignerHex,
    HDDescriptorProvider,
    StaticDescriptorProvider,
    KeyringDescriptorProvider,
    DelegateManagerImpl,
    RestDelegateProvider,
    ExecutorManagerImpl,
    watchExecutorContracts,
    DELEGATION_EXPIRES_KEY,
    DELEGATION_LOCAL_STATUS,
    DELEGATION_REGISTERED_KEY,
    DELEGATION_STATUS_KEY,
    ExecutorRequestError,
    RestExecutorProvider,
    sealTemplateSecret,
    // Providers
    ESPLORA_URL,
    EsploraProvider,
    ELECTRUM_WS_URL,
    ELECTRUM_TCP_ENDPOINT,
    ELECTRUM_TCP_HOST,
    ElectrumOnchainProvider,
    WsElectrumChainSource,
    defaultOnchainProvider,
    RestOperatorProvider,
    RestArkProvider,
    CachingOperatorProvider,
    CachingArkProvider,
    DigestMismatchError,
    OnchainCosignUnsupportedError,
    OnchainCosignRejectedError,
    OnchainCosignAmbiguousError,
    FetchError,
    READ_TIMEOUT_MS,
    RestIndexerProvider,
    RestEmulatorProvider,
    DEFAULT_VTXO_PAGE_SIZE,
    // Script-related
    ArkAddress,
    DefaultVtxo,
    DelegateVtxo,
    VtxoScript,
    UnifiedHTLC,
    UnifiedHTLCLegacy,
    assembleBtcdTaprootTree,
    scriptFromTapLeafScript,
    // Enums
    TxType,
    IndexerTxType,
    ChainTxType,
    SettlementEventType,
    // Service Worker
    setupServiceWorker,
    MessageBus,
    WalletMessageHandler,
    WalletNotInitializedError,
    ReadonlyWalletError,
    DelegateNotConfiguredError,
    MESSAGE_BUS_INITIALIZING,
    MESSAGE_BUS_NOT_INITIALIZED,
    MessageBusInitializingError,
    MessageBusNotInitializedError,
    ServiceWorkerTimeoutError,
    isMessageBusInitializingError,
    isMessageBusNotInitializedError,
    ServiceWorkerWallet,
    ServiceWorkerReadonlyWallet,
    DEFAULT_MESSAGE_TIMEOUTS,
    // Tapscript
    decodeTapscript,
    MultisigTapscript,
    CSVMultisigTapscript,
    ConditionCSVMultisigTapscript,
    ConditionMultisigTapscript,
    CLTVMultisigTapscript,
    TapTreeCoder,
    // Arkade PSBT fields
    ArkPsbtFieldKey,
    ArkPsbtFieldKeyType,
    setArkPsbtField,
    getArkPsbtFields,
    CosignerPublicKey,
    VtxoTreeExpiry,
    VtxoTaprootTree,
    ConditionWitness,
    PrevArkTxField,
    PrevoutTxField,
    OperatorKeyTweak,
    // Prevout tx resolution (emulator v0.0.7+)
    resolvePrevTxs,
    attachPrevArkTxs,
    attachPrevoutTxs,
    withPrevTxs,
    PrevTxUnavailableError,
    // Utils
    buildOffchainTx,
    assertSubmittedArkTxid,
    matchServerCheckpoints,
    verifyTapscriptSignatures,
    assertAllowedSighashTypes,
    claimWithPreimageIdentity,
    signAndSubmitOffchainTx,
    submitViaEmulator,
    waitForIncomingFunds,
    AbortError,
    VtxoReservedError,
    type VtxoReservation,
    type WaitForIncomingFundsOptions,
    hasBoardingTxExpired,
    combineTapscriptSigs,
    isVtxoExpiringSoon,
    isValidArkAddress,
    // The rotation-aware recipient check: hrp plus `classifyAgainstSignerSet`,
    // refusing an unknown or past-cutoff operator signer. Root-exported because
    // its ingredients already are and a plugin deriving against another
    // operator's address would otherwise hand-roll a `serverPubKey ===` that
    // rejects valid addresses mid-rotation.
    assertRecipientArkadeAddress,
    getRandomId,
    buildVersion,
    sdkVersion,
    // Asset utilities
    createAssetPacket,
    selectCoinsWithAsset,
    selectVirtualCoins,
    // Arknote
    ArkNote,
    // ArkadeCash
    ArkadeCash,
    ArkadeCashCreateError,
    ArkadeCashOperatorMismatchError,
    // Network
    getNetwork,
    networkFromOperatorInfo,
    networkFromArkadeInfo,
    networks,
    defaultEmulatorPubkey,
    resolveEmulatorPubkey,
    DEFAULT_ARKADE_EMULATOR_URL,
    OPERATOR_URL,
    BITCOIN_EMULATOR_PUBKEY,
    MUTINYNET_EMULATOR_PUBKEY,
    REGTEST_EMULATOR_PUBKEY,
    // DB
    closeDatabase,
    openDatabase,
    createManagedConnection,
    DatabaseUpgradeBlockedError,
    ConnectionDisposedError,
    BLOCKED_UPGRADE_TIMEOUT_MS,
    promisifyRequest,
    awaitTransaction,
    deleteByIndex,
    getAllByIndexValues,
    // Repositories
    IndexedDBWalletRepository,
    IndexedDBContractRepository,
    InMemoryWalletRepository,
    InMemoryContractRepository,
    InMemoryBatchRegistrationRepository,
    InMemoryIntentRepository,
    InMemoryVirtualTxRepository,
    IndexedDBBatchRegistrationRepository,
    IndexedDBIntentRepository,
    IndexedDBVirtualTxRepository,
    isTerminalBatchRegistrationState,
    isTerminalIntentState,
    BATCH_REGISTRATION_TERMINAL_STATES,
    INTENT_TERMINAL_STATES,
    ChainedTxType,
    // Proof
    Proof,
    Intent,
    // BIP-322 message signing
    BIP322,
    // TxTree
    TxTree,
    // Anchor
    P2A,
    Unroll,
    UnilateralExit,
    // Exit-observed seam
    exitObserverFor,
    notifyExitObserved,
    type OnExitObserved,
    createExitChainResolver,
    serializeExitPackage,
    deserializeExitPackage,
    Transaction,
    TxWeightEstimator,
    timelockToSequence,
    sequenceToTimelock,
    toXOnly,
    // Errors
    ArkError,
    ArkErrorName,
    isArkError,
    maybeArkError,
    OnchainCosignPreflightError,
    isCosignFallback,
    HttpResponseError,
    ProviderUnavailableError,
    ServerResponseMismatchError,
    OnchainCosignNotSubmittedError,
    SendDeadlineExceededError,
    assertSendDeadline,
    captureSendDeadline,
    isRetryableProviderError,
    DescriptorSigningProviderMissingError,
    MissingSigningDescriptorError,
    // Batch session
    Batch,
    validateVtxoTxGraph,
    validateConnectorsTxGraph,
    validateBatchRecipients,
    assertFinalCommitmentMatchesValidated,
    assertValidBatchExpiry,
    defaultBatchExpiryPolicy,
    resolveBatchExpiryPolicy,
    DEFAULT_MIN_BATCH_EXPIRY_SECONDS,
    REGTEST_MIN_BATCH_EXPIRY_SECONDS,
    type BatchExpiryPolicy,
    assertValidServerUnrollScript,
    buildForfeitTx,
    isSubdust,
    getSequence,
    // VTXO capability predicates
    canRecoverOnchain,
    canSpendOffchain,
    canSweepOnchain,
    isVtxoSpent,
    isPastExpiry,
    isVirtualCoin,
    // Contracts
    ContractManager,
    ContractWatcher,
    contractHandlers,
    DefaultContractHandler,
    DelegateContractHandler,
    BoardingContractHandler,
    ArkadeContractHandler,
    ExecutorContractHandler,
    isContractGenericallySpendable,
    gatedContracts,
    gateExclusion,
    outpointExclusion,
    outpointReasons,
    logExcludedVtxos,
    UnannotatableInputError,
    UnsupportedProgramVersionError,
    encodeArkContract,
    decodeArkContract,
    contractFromArkContract,
    contractFromArkContractWithAddress,
    isArkContract,
    isDiscoverable,
    hasCandidates,
    isContractVtxoEvent,
    // Contract handler authoring helpers (spending-path selection)
    isCsvSpendable,
    isCltvSatisfied,
    // Assets
    ReadonlyAssetManager,
    AssetManager,
};

export type {
    // Types and Interfaces
    RecipientArkadeAddressContext,
    Identity,
    ReadonlyIdentity,
    BatchSignableIdentity,
    SignRequest,
    IWallet,
    IReadonlyWallet,
    OutputIndexer,
    SubmitProvider,
    ArkadeReader,
    ArkadeBroadcaster,
    GetOperatorInfoOptions,
    GetArkadeInfoOptions,
    NormalizedVtxoPage,
    BaseWalletConfig,
    GetNewAddressesOptions,
    NewAddress,
    NewAddressType,
    WalletConfig,
    WalletMode,
    OperatorConfig,
    ArkadeService,
    // Referenced by WalletMode: consumers need these to name or implement
    // a provider they pass to the wallet.
    DescriptorProvider,
    DescriptorSigningRequest,
    ReadonlyWalletConfig,
    ProviderClass,
    ArkTransaction,
    Coin,
    ExtendedCoin,
    ExtendedVirtualCoin,
    NormalizedExtendedVirtualCoin,
    WalletBalance,
    SendBitcoinParams,
    SettleParams,
    Status,
    Outpoint,
    VirtualCoin,
    TimeHeight,
    TxKey,
    TapscriptType,
    ArkTxInput,
    OffchainTx,
    PrevTxSource,
    RawTxSource,
    WithPrevTx,
    ProofInput,
    IntentCoin,
    VerifyServerSignatures,
    TapLeaves,
    IncomingFunds,
    NotifiesIncomingFunds,
    // Identity options
    SeedIdentityOptions,
    MnemonicOptions,
    NetworkOptions,
    DescriptorOptions,
    DescriptorIdentityOptions,
    DescriptorSigner,
    HDDeterministicSignCapable,
    HDWalletCapable,
    HDAllocationCapable,
    AddressAllocationCapable,
    DeterministicSigner,
    ProvisionedClaimSecret,
    ProvisionedKey,
    // Indexer types
    IndexerProvider,
    GetVtxosOptions,
    GetUtxosOptions,
    IndexerUtxo,
    PageResponse,
    BatchInfo,
    ChainTx,
    CommitmentTx,
    TxHistoryRecord,
    Vtxo,
    VtxoChain,
    Tx,
    // Emulator types
    EmulatorProvider,
    EmulatorInfo,
    ConnectorTreeNode,
    // Provider types
    OnchainProvider,
    OperatorProvider,
    ArkProvider,
    SettlementEvent,
    FeeInfo,
    OperatorInfo,
    ArkadeInfo,
    SignedIntent,
    Output,
    SignedProof,
    TxNotification,
    TxNotificationEvent,
    SweepTxNotification,
    ExplorerTransaction,
    ElectrumSocket,
    ElectrumTcpEndpoint,
    ElectrumTransactionHistory,
    ElectrumBlockHeader,
    ElectrumUnspent,
    BatchFinalizationEvent,
    BatchFinalizedEvent,
    BatchFailedEvent,
    TreeSigningStartedEvent,
    TreeNoncesEvent,
    BatchStartedEvent,
    TreeTxEvent,
    TreeSignatureEvent,
    ScheduledSession,
    PaginationOptions,
    SubscriptionResponse,
    SubscriptionHeartbeat,
    SubscriptionEvent,
    SubscriptionFilter,
    // Network types
    Network,
    NetworkName,
    OperatorNetworkName,
    // Script types
    ArkTapscript,
    RelativeTimelock,
    EncodedVtxoScript,
    TapLeafScript,
    // Tree types
    SignerSession,
    TreeNonces,
    TreePartialSigs,
    // Wallet types
    GetVtxosFilter,
    GetSpendableVtxosFilter,
    BoardingUtxoGroup,
    ArkadeCashClaimResult,
    ArkadeCashUnclaimedReason,
    ArkadeCashUnclaimedVtxo,
    ArkadeCashVtxoRef,
    ArkadeCashRecoveringVtxo,
    SettlementConfig,
    IVtxoManager,
    RenewVtxosOptions,
    RenewalSplit,
    RenewalSplitContext,
    MigrateDeprecatedSignerOptions,
    DeprecatedSignerMigrationReport,
    DeprecatedSignerReport,
    MigrationVtxoRef,
    MigrationLegReport,
    MigrationLegSkipReason,
    MigrationGlobalSkipReason,
    SignerStatus,
    SignerClassification,
    SignerSet,
    // Provider availability
    ProviderKind,
    ServerInfoSource,
    ProviderConnectionState,
    ContractSyncState,
    // Asset types
    IReadonlyAssetManager,
    IAssetManager,
    Asset,
    Recipient,
    SendParams,
    InputExpiryFloor,
    CosignOnchainOptions,
    SendOnchainParams,
    IssuanceParams,
    IssuanceResult,
    ReissuanceParams,
    BurnParams,
    AssetDetails,
    AssetMetadata,
    KnownMetadata,
    // Musig2 types
    Nonces,
    PartialSig,
    // Arkade PSBT field coder
    ArkPsbtFieldCoder,
    // TxTree
    TxTreeNode,
    // Anchor
    AnchorBumper,
    VSize,
    // Unilateral exit packages
    ExitCaptureMode,
    ExitChainResolver,
    ExitDataSource,
    ExitDelay,
    ExitMode,
    ExitPackage,
    ExitQuote,
    ExitStep,
    ExitTotals,
    ExitVtxoInfo,
    ExitOptions,
    ExecutorEvent,
    ExecutorOptions,
    ExitFeeWallet,
    // Storage
    StorageConfig,
    // Contract types
    Contract,
    ContractVtxo,
    ContractState,
    ContractWatchState,
    ContractScope,
    ContractEvent,
    ContractEventCallback,
    ContractVtxoEvent,
    ContractBalance,
    ContractWithVtxos,
    ContractHandler,
    IContractManager,
    WatchedScript,
    PathSelection,
    ExtendedContractVtxo,
    PathContext,
    ContractManagerConfig,
    CreateContractParams,
    ContractWatcherConfig,
    ContractWatcherEventCallback,
    ParsedArkContract,
    ExcludableVtxo,
    VtxoExclusion,
    DefaultContractParams,
    DelegateContractParams,
    BoardingContractParams,
    ExecutorContractParams,
    ArkadeContractParams,
    Discoverable,
    DiscoveryDeps,
    DiscoveredContract,
    CandidateDeps,
    ScanResult,
    ScanContractsOptions,
    HandlerError,
    // Service Worker types
    MessageHandler,
    RequestEnvelope,
    ResponseEnvelope,
    MessageTimeouts,
    ServiceWorkerWalletMode,
    WalletUpdate,
    // Arkade types
    ArkadeBatchInput,
    ArkadeExtendedCoin,
    ArkadeExtendedVirtualCoin,
    // Delegate types
    IDelegateManager,
    DelegateProvider,
    DelegateInfo,
    DelegateOptions,
    IExecutorManager,
    ExecutorProvider,
    ExecutorInfo,
    ExecutorDelegation,
    ExecutorDelegationDetails,
    ExecutorTemplate,
    ExecutorTemplateDetails,
    ExecutorTemplateParam,
    ExecutorArtifact,
    DelegatedOutput,
    DelegatedWallet,
    DelegationOptions,
    ExecutorWatchMetadata,
    ExecutorWatchRegistration,
    CollabExitRegistration,
    CollabExitOutcome,
    CollabExitStatus,
    RegistrationOptions,
    // Repositories
    ManagedConnection,
    WalletRepository,
    WalletState,
    AtomicWalletState,
    TransactionHistoryPageFilter,
    TransactionHistoryPageCursor,
    ScriptVtxoCursor,
    ScriptVtxoPageOptions,
    StoredVtxo,
    ContractRepository,
    ContractFilter,
    BatchRegistrationRepository,
    BatchRegistrationState,
    IntentRepository,
    BatchRegistration,
    ArkIntent,
    ArkIntentState,
    BatchRegistrationFilter,
    IntentFilter,
    BatchRegistrationPageFilter,
    IntentPageFilter,
    VirtualTxRepository,
    VirtualTx,
    VtxoBranch,
};

export type {
    DelegationParams,
    ExecutorContractKeys,
    ExecutorDefault,
} from "./script/executor/executorTemplate";
export {
    COLLAB_EXIT_TEMPLATE_ID,
    DELEGATED_BOARDING_ARTIFACT,
    DELEGATED_BOARDING_PROGRAM,
    UNIFIED_CLAIM_LEGACY_TEMPLATE_ID,
    UNIFIED_CLAIM_TEMPLATE_ID,
    UNIFIED_ONCHAIN_CLAIM_LEGACY_TEMPLATE_ID,
    UNIFIED_ONCHAIN_CLAIM_TEMPLATE_ID,
} from "./script/executor/executorTemplate";
export {
    assertClaimDelegation,
    UnifiedClaimDelegationError,
    unifiedClaimDelegation,
    unifiedClaimLegacyDelegation,
} from "./script/executor/unifiedClaim";
