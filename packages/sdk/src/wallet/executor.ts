import { hex } from "@scure/base";
import { Address, OutScript, ScriptNum } from "@scure/btc-signer";
import { equalBytes } from "@scure/btc-signer/utils.js";
import type { IWallet, VirtualCoin } from ".";
import {
    ExecutorRequestError,
    type ExecutorContractKeys,
    type ExecutorDelegation,
    type ExecutorInfo,
    type ExecutorProvider,
    type ExecutorTemplate,
} from "../providers/executor";
import { isRetryableProviderError } from "../providers/availability";
import type { CreateContractParams, IContractManager } from "../contracts/contractManager";
import { watchStateOf, type Contract } from "../contracts/types";
import type { ContractFilter } from "../repositories/contractRepository";
import {
    evenOwnerKey,
    ExecutorContractHandler,
    executorContractParams,
    executorKeysOf,
} from "../contracts/handlers/executor";
import { ArkadeContractHandler } from "../contracts/handlers/arkade";
import { serializeArkadeContractParams, type ArkadeProgramScript } from "../arkade/program";
import { deriveDescriptorLeafPubKey, identityDescriptor } from "../identity/descriptor";
import {
    type Network,
    networkFromOperatorInfo,
    resolveEmulatorPubkey,
    trustedEmulatorOverride,
} from "../networks";
import { ArkAddress } from "../script/address";
import {
    COLLAB_EXIT_TEMPLATE_ID,
    collabExitContract,
    DEFAULT_TEMPLATE_IDS,
    type ExecutorDefault,
    type DelegationParams,
    defaultTemplateId,
    defaultVariables,
} from "../script/executor/executorTemplate";
import { timeoutSignal } from "../utils/fetch";
import { timelockToSequence } from "../utils/timelock";
import { withWebLock } from "../utils/webLock";
import { newestWalletReceiveContract } from "./walletReceiveRotator";
import { toXOnlySignerHex } from "./signerRotation";
import { isVtxoSpent } from "./vtxo";

/**
 * Bounds a registration or a refresh's status read, neither with a `fetch` deadline of its own;
 * the local setup after the service answers is not covered.
 */
export const EXECUTOR_REQUEST_TIMEOUT_MS = 30_000;

/** `supportsCollabExit` runs on every onchain route: a dead executor must not hold it for long. */
const COLLAB_EXIT_PROBE_TIMEOUT_MS = 5_000;

/** How many addresses `findCollabExits` asks the executor about at a time. */
const COLLAB_EXIT_LOOKUPS = 4;

/** How long a yes from `supportsCollabExit` is believed before the executor is asked again. */
export const COLLAB_EXIT_SUPPORT_TTL_MS = 5 * 60_000;

/** Metadata key: the service's status of a delegated watch. */
export const DELEGATION_STATUS_KEY = "delegationStatus";
/** Metadata key: the watch's expiry, in unix seconds; 0 or absent when it has none. */
export const DELEGATION_EXPIRES_KEY = "delegationExpiresAt";
/** Metadata key: when the watch was last registered, in unix milliseconds. */
export const DELEGATION_REGISTERED_KEY = "delegationRegisteredAt";
/**
 * The status of a contract row the SDK watches but did not register with the service: the local
 * companion of a registration, such as the renewal contract a boarding watch boards into.
 */
export const DELEGATION_LOCAL_STATUS = "local";
/** Metadata key: the onchain address a collab-exit contract pays, which marks its row. */
export const COLLAB_EXIT_DESTINATION_KEY = "collabExitDestination";
/**
 * Metadata key: the coins the wallet's own batches spend, a {@link CollabExitRecoveryMark} by
 * outpoint.
 */
export const COLLAB_EXIT_RECOVERY_KEY = "collabExitRecovery";
/**
 * The commitment txid once a batch of the wallet's own spent the coin. Until then
 * `{ [attemptId]: proofTxId }`, one entry per settle still running or unresolved.
 */
export type CollabExitRecoveryMark = string | Record<string, string>;
/** Changes one outpoint's mark: returns it as is to leave it, `undefined` to remove it. */
export type CollabExitMarkEdit = (
    mark: CollabExitRecoveryMark | undefined,
) => CollabExitRecoveryMark | undefined;

/** The changes a settle makes to the mark of a coin it spends. */
export const collabExitMark = {
    /** Before registering: lists this attempt. A commitment already recorded stays. */
    begin:
        (attemptId: string, proofTxId: string): CollabExitMarkEdit =>
        (mark) =>
            typeof mark === "string" ? mark : { ...mark, [attemptId]: proofTxId },
    /** The batch ended: its txid replaces whatever was listed. */
    commit:
        (commitmentTxid: string): CollabExitMarkEdit =>
        () =>
            commitmentTxid,
    /** No batch of this attempt can have spent the coin: takes off its own entry, no other. */
    abandon:
        (attemptId: string): CollabExitMarkEdit =>
        (mark) => {
            if (typeof mark !== "object" || !(attemptId in mark)) return mark;
            const { [attemptId]: _, ...others } = mark;
            return Object.keys(others).length > 0 ? others : undefined;
        },
};
/** Metadata key: when the contract was last registered, in unix ms. Absent: `createdAt`. */
export const COLLAB_EXIT_REGISTERED_KEY = "collabExitRegisteredAt";
/** How long a registration stays watched while unfunded: no lock covers that gap. */
export const COLLAB_EXIT_WATCH_GRACE_MS = 10 * 60 * 1000;
const COLLAB_EXIT_ROWS_LOCK_NAME = "arkade-collab-exit-rows";

/** When a collab-exit row was last registered, in unix milliseconds. */
export function collabExitRegisteredAt(contract: Pick<Contract, "metadata" | "createdAt">): number {
    const at = contract.metadata?.[COLLAB_EXIT_REGISTERED_KEY];
    return typeof at === "number" && Number.isFinite(at) ? at : contract.createdAt;
}

/**
 * Watch the collab exit of `row` and start its grace over, ahead of a payment to it: the wallet may
 * have stopped watching it. Call under {@link withCollabExitRows}.
 */
export async function watchCollabExit(manager: IContractManager, row: Contract): Promise<void> {
    if (watchStateOf(row) !== "watched") {
        await manager.setContractWatchState(row.script, "watched");
    }
    // `updateContract` replaces the metadata: keep the recovery record beside it
    await manager.updateContract(row.script, {
        metadata: { ...row.metadata, [COLLAB_EXIT_REGISTERED_KEY]: Date.now() },
    });
}

let collabExitRowsChain: Promise<unknown> = Promise.resolve();

/**
 * Run `fn` alone among the read-modify-writes of the collab-exit rows. The Web Lock covers tabs
 * and workers; the promise chain covers Node and React Native, which have none.
 */
export function withCollabExitRows<T>(fn: () => Promise<T>): Promise<T> {
    // `.then(task, task)`: a failed predecessor must not cancel its successors
    const result = collabExitRowsChain.then(
        () => withWebLock(COLLAB_EXIT_ROWS_LOCK_NAME, fn),
        () => withWebLock(COLLAB_EXIT_ROWS_LOCK_NAME, fn),
    );
    collabExitRowsChain = result.then(
        () => undefined,
        () => undefined,
    );
    return result;
}

/**
 * `exited`: the executor paid the destination. `returned`: the wallet spent the coin itself, taking
 * it back; a manual `settle({ inputs, outputs })` chooses its own outputs though, so it can have
 * paid the recipient. `pending`: the coin is unspent, or its spend cannot be told apart.
 */
export type CollabExitOutcome = "pending" | "exited" | "returned";

/** The outcome of an exit and the txid that ended it: the batch for `exited`, the return for `returned`. */
export interface CollabExitStatus {
    status: CollabExitOutcome;
    txid?: string;
}

/**
 * The outcome of the coin a payment funded. Offchain, only the wallet's `collabSpend` can spend it.
 * The executor's exit and the wallet's recovery both spend it in a batch, so the row's recovery
 * record tells them apart. An incomplete record reads as `pending`: a wrong `returned` invites
 * paying twice.
 */
export function collabExitOutcome(
    coin: Pick<VirtualCoin, "txid" | "vout" | "settledBy" | "arkTxId">,
    contract: Pick<Contract, "metadata">,
): CollabExitStatus {
    if (!coin.settledBy) {
        return coin.arkTxId ? { status: "returned", txid: coin.arkTxId } : { status: "pending" };
    }
    const marks = contract.metadata?.[COLLAB_EXIT_RECOVERY_KEY];
    const recorded: unknown =
        typeof marks === "object" && marks !== null
            ? (marks as Record<string, unknown>)[`${coin.txid}:${coin.vout}`]
            : undefined;
    if (recorded === undefined) return { status: "exited", txid: coin.settledBy };
    return recorded === coin.settledBy
        ? { status: "returned", txid: coin.settledBy }
        : { status: "pending" };
}

/** How a delegated watch was registered, persisted on its contract row. */
export interface ExecutorWatchMetadata {
    /** The template the service registered. */
    template: ExecutorDefault;
    /** The service's status of the watch. */
    status: string;
    /** The watch's expiry, in unix seconds; 0 or absent when it has none. */
    expiresAt?: number;
}

/** A watch both sides derived: the address to fund and what restores it. */
export interface ExecutorWatchRegistration {
    /** The delegated address: onchain for boarding, an Arkade address for renewal. */
    address: string;
    templateId: string;
    /** The template's variables, canonical hex. */
    variables: Record<string, string>;
    /** The executor's keys the wallet's delegated contracts are derived from. */
    keys: ExecutorContractKeys;
    /** The parameters the contracts were derived from, exit delays resolved. */
    params: DelegationParams;
    /** The service's answer; absent when the stored watch answered and the service was not asked. */
    delegation?: ExecutorDelegation;
}

/**
 * The parameters a caller chooses. The exit delays default to the operator's, as BIP 68
 * sequences.
 */
export type DelegationOptions = Pick<DelegationParams, "renewalWindow" | "maxFee"> &
    Partial<Pick<DelegationParams, "exitDelay" | "boardingExitDelay">>;

export interface RegistrationOptions {
    /** The watch's expiry, in unix seconds. */
    expiresAt?: number;
    /**
     * Register the contract a standalone emulator co-signs under this key: only an executor that
     * runs that emulator takes it. Its holder, with the operator, can move the delegated coins.
     * Without it the operator's key alone signs for the function with Arkade Script.
     */
    emulatorPubkey?: string;
}

export interface CollabExitRegistration {
    address: string;
    templateId: string;
    variables: Record<string, string>;
    delegation: ExecutorDelegation;
}

/** What the manager needs of a wallet: its key, its operator and its contracts. */
export type DelegatedWallet = Pick<
    IWallet,
    "identity" | "getAddress" | "getContractManager" | "getOperatorInfo"
> & {
    /** The displayed receive tapscript, whose key a refresh keeps alive. */
    readonly offchainTapscript?: { readonly options: { readonly pubKey: Uint8Array } };
    /** Called once `registerRenewal` has succeeded; its errors are ignored. */
    onRenewalRegistered?(): void;
};

/** What the wallet's own address and a receive twin share. */
type AddressParts = Pick<ArkAddress, "hrp" | "serverPubKey">;

// Not `getOperatorInfo().signerPubkey`: between a signer rotation and the wallet's migration the
// live signer is not the wallet's, and a watch address commits to the wallet's.
async function addressParts(wallet: Pick<DelegatedWallet, "getAddress">): Promise<AddressParts> {
    return ArkAddress.decode(await wallet.getAddress());
}

export interface DelegatedContractWatch {
    contract: Contract;
    owner: string;
    script: ReturnType<typeof ExecutorContractHandler.createScript>;
    signer: string;
    live: boolean;
}

/** A read of the wallet's contract rows: repositories, never the manager's indexer sync. */
export type ContractReader = (filter?: ContractFilter) => Promise<Contract[]>;

// Building a script takes milliseconds and every poll reads all watches, rotated-off keys included.
// Capped first-in first-out: it spans every wallet in the process, and an HD wallet adds a row per
// receipt.
const SCRIPT_CACHE_LIMIT = 512;
const scriptCache = new Map<string, DelegatedContractWatch["script"]>();

function cachedScript(params: Record<string, string>): DelegatedContractWatch["script"] {
    const key = JSON.stringify(Object.entries(params).sort(([a], [b]) => (a < b ? -1 : 1)));
    let script = scriptCache.get(key);
    if (!script) {
        script = ExecutorContractHandler.createScript(params);
        if (scriptCache.size >= SCRIPT_CACHE_LIMIT) {
            scriptCache.delete(scriptCache.keys().next().value!);
        }
        scriptCache.set(key, script);
    }
    return script;
}

/** Rows that predate the registration time, or were restored, order by when they were created. */
function registeredAt(contract: Contract): number {
    const at = contract.metadata?.[DELEGATION_REGISTERED_KEY];
    return typeof at === "number" ? at : contract.createdAt;
}

/**
 * The wallet-owned executor watches of one template, most recently registered first. A watch is
 * the wallet's when its owner is the identity key, or one the row's `signingDescriptor` derives;
 * it is live while the service reported it active and it has not expired.
 */
export async function delegatedContracts(
    identity: Pick<IWallet["identity"], "xOnlyPublicKey">,
    getContracts: ContractReader,
    template: ExecutorDefault,
): Promise<DelegatedContractWatch[]> {
    const rows = (await getContracts({ type: ["executor"] }))
        .filter((c) => c.params.template === template)
        .sort((a, b) => registeredAt(b) - registeredAt(a));
    // Before the identity read, which can be a round trip for a remote signer.
    if (rows.length === 0) return [];
    const identityKey = hex.encode(await identity.xOnlyPublicKey());
    const now = Math.floor(Date.now() / 1000);
    const watches: DelegatedContractWatch[] = [];
    for (const contract of rows) {
        try {
            const owner = contract.params.owner?.slice(2).toLowerCase();
            const descriptor = contract.metadata?.signingDescriptor;
            const held =
                owner === identityKey ||
                (typeof descriptor === "string" &&
                    hex.encode(deriveDescriptorLeafPubKey(descriptor)) === owner);
            if (!held || owner === undefined) continue;
            const watch = watchOf(contract, owner, now);
            if (watch) watches.push(watch);
        } catch (e) {
            console.warn("Skipping malformed delegated contract", contract.script, e);
        }
    }
    return watches;
}

/** `contract` as a watch of `owner`, or undefined when its script is not the one its params derive. */
function watchOf(
    contract: Contract,
    owner: string,
    now: number,
): DelegatedContractWatch | undefined {
    const script = cachedScript(contract.params);
    if (hex.encode(script.pkScript) !== contract.script) return undefined;
    const expiresAt = contract.metadata?.[DELEGATION_EXPIRES_KEY];
    return {
        contract,
        owner,
        script,
        signer: toXOnlySignerHex(contract.params.serverPubKey),
        live:
            contract.metadata?.[DELEGATION_STATUS_KEY] === "active" &&
            !(typeof expiresAt === "number" && expiresAt > 0 && expiresAt <= now),
    };
}

// Capped like the script cache: it spans every wallet in the process.
const warnedStatusless = new Set<string>();

/**
 * The delegated twin of a receive key: its renewal watch under `signer` while the service holds
 * it, the most recently registered when there are several. Both keys are x-only hex.
 *
 * Takes no identity: a watch is the key's own when its owner is the key. Rows are filtered by
 * owner before any script is built, so keys the wallet rotated off cost nothing. Read on every
 * call, as the page and the service worker both write rows.
 */
export async function receiveTwin(
    getContracts: ContractReader,
    owner: string,
    signer: string,
): Promise<DelegatedContractWatch | undefined> {
    const rows = (await getContracts({ type: ["executor"] }))
        .filter(
            (c) =>
                c.params.template === "renewal" &&
                c.params.owner?.slice(2).toLowerCase() === owner &&
                c.params.serverPubKey !== undefined &&
                toXOnlySignerHex(c.params.serverPubKey) === signer,
        )
        .sort((a, b) => registeredAt(b) - registeredAt(a));
    const now = Math.floor(Date.now() / 1000);
    for (const contract of rows) {
        const watch = watchOf(contract, owner, now);
        if (watch?.live) return watch;
    }
    for (const contract of rows) {
        if (contract.metadata?.[DELEGATION_STATUS_KEY] === undefined) warnStatusless(contract);
    }
    return undefined;
}

/** A restored watch has no status, so the wallet cannot tell the service still holds it. */
function warnStatusless(contract: Contract): void {
    if (warnedStatusless.has(contract.script)) return;
    if (warnedStatusless.size >= SCRIPT_CACHE_LIMIT) {
        warnedStatusless.delete(warnedStatusless.values().next().value!);
    }
    warnedStatusless.add(contract.script);
    console.warn(
        `executor renewal watch ${contract.address} has no delegation status, as after a restore: the wallet shows its own address until registerRenewal() confirms it`,
    );
}

/**
 * Make the wallet's contract manager watch, as its own, the renewal contract of its key and, when
 * params has a boarding exit delay, its boarding contract: derived locally from the key, the
 * params and the service's keys, so a restored wallet finds its delegated coins without asking
 * the service. Idempotent.
 *
 * `descriptor` names the owner key, the identity's by default. Called before `restore()`, it
 * also lets an HD wallet find the watches of its rotated keys.
 *
 * `registered` carries the service's answer for the template it registered: that row becomes the
 * live delegation, the others stay local companions of it (watched, never delegated to). Without
 * it (a restore) the rows carry no status.
 */
export async function watchExecutorContracts(
    wallet: Pick<DelegatedWallet, "identity" | "getAddress" | "getContractManager">,
    keys: ExecutorContractKeys,
    params: DelegationParams,
    registered?: ExecutorWatchMetadata,
    descriptor?: string,
): Promise<Contract[]> {
    return watchContractsUnder(addressParts(wallet), wallet, keys, params, registered, descriptor);
}

/** {@link watchExecutorContracts} with the wallet's hrp and operator key in hand. */
async function watchContractsUnder(
    address: AddressParts | Promise<AddressParts>,
    wallet: Pick<DelegatedWallet, "identity" | "getContractManager">,
    keys: ExecutorContractKeys,
    params: DelegationParams,
    registered?: ExecutorWatchMetadata,
    descriptor?: string,
): Promise<Contract[]> {
    const [owner, { hrp, serverPubKey }, manager] = await Promise.all([
        descriptor === undefined
            ? wallet.identity.compressedPublicKey()
            : ownerKey(wallet.identity, descriptor),
        address,
        wallet.getContractManager(),
    ]);
    // the identity's key needs no descriptor to sign
    const signing =
        descriptor === undefined ||
        equalBytes(owner.subarray(1), await wallet.identity.xOnlyPublicKey())
            ? undefined
            : descriptor;
    const templates: ExecutorDefault[] =
        params.boardingExitDelay === undefined ? ["renewal"] : ["renewal", "boarding"];
    const contracts: Contract[] = [];
    for (const template of templates) {
        const serialized = executorContractParams(template, owner, keys, params);
        const script = ExecutorContractHandler.createScript(serialized);
        contracts.push(
            await manager.createContract({
                type: ExecutorContractHandler.type,
                params: serialized,
                script: hex.encode(script.pkScript),
                address: script.address(hrp, serverPubKey).encode(),
                // boarding deposits are onchain coins, stored by the onchain sync
                scope: template === "boarding" ? "onchain" : "offchain",
                label: template === "renewal" ? "Delegated renewal" : "Delegated boarding",
                metadata: metadataFor(template, registered, signing),
            }),
        );
    }
    return contracts;
}

function metadataFor(
    template: ExecutorDefault,
    registered: ExecutorWatchMetadata | undefined,
    signingDescriptor: string | undefined,
): Record<string, string | number> | undefined {
    const signing: Record<string, string> =
        signingDescriptor === undefined ? {} : { signingDescriptor };
    if (registered === undefined) {
        return signingDescriptor === undefined ? undefined : signing;
    }
    if (registered.template !== template) {
        return { ...signing, [DELEGATION_STATUS_KEY]: DELEGATION_LOCAL_STATUS };
    }
    return statusMetadata(signing, registered.status, registered.expiresAt);
}

/**
 * The compressed owner key of `descriptor`. The identity's keeps its own parity, so its rows and
 * the service's registration stay the ones made before descriptors; the scripts take the x-only
 * key, so any other parity derives the same address.
 */
export async function ownerKey(
    identity: Pick<IWallet["identity"], "compressedPublicKey">,
    descriptor: string,
): Promise<Uint8Array> {
    const xOnly = deriveDescriptorLeafPubKey(descriptor);
    const own = await identity.compressedPublicKey();
    return equalBytes(own.subarray(1), xOnly) ? own : evenOwnerKey(xOnly);
}

/**
 * The descriptor of the displayed boarding address: the newest one the wallet rotated to, as
 * boot resolves it, else the identity's.
 */
async function boardingDescriptor(
    wallet: Pick<IWallet, "identity" | "getContractManager">,
    serverPubKey: string,
): Promise<string> {
    const manager = await wallet.getContractManager();
    const rows = await manager.getContracts({ type: "boarding", state: "active" });
    const descriptor = newestWalletReceiveContract(rows, serverPubKey)?.metadata?.signingDescriptor;
    return typeof descriptor === "string" ? descriptor : identityDescriptor(wallet.identity);
}

/**
 * The key a held watch's row is registered under: its row's descriptor, else the identity's —
 * a held row without one is the identity key's.
 */
function watchDescriptor(
    watch: DelegatedContractWatch,
    identity: Pick<IWallet["identity"], "xOnlyPublicKey">,
): Promise<string> {
    const descriptor = watch.contract.metadata?.signingDescriptor;
    return typeof descriptor === "string"
        ? Promise.resolve(descriptor)
        : identityDescriptor(identity);
}

/** `updateContract` replaces metadata, so the previous expiry must not outlive a status without one. */
function statusMetadata(
    metadata: Record<string, unknown>,
    status: string,
    expiresAt: number | undefined,
    registeredAtMs: number = Date.now(),
): Record<string, string | number> {
    const { [DELEGATION_EXPIRES_KEY]: _stale, ...rest } = metadata;
    return {
        ...(rest as Record<string, string | number>),
        [DELEGATION_STATUS_KEY]: status,
        [DELEGATION_REGISTERED_KEY]: registeredAtMs,
        ...(expiresAt !== undefined ? { [DELEGATION_EXPIRES_KEY]: expiresAt } : {}),
    };
}

/**
 * What registering the SAME contract as `watch` again takes: its own params and expiry, and its
 * own emulator key when it has one, which the address commits to, so registering refuses an
 * executor that no longer holds it. For a new key use {@link extensionOf}.
 */
export function reRegistrationOf(watch: DelegatedContractWatch): {
    options: DelegationOptions;
    registration: RegistrationOptions;
} {
    const p = ExecutorContractHandler.deserializeParams(watch.contract.params);
    const expiresAt = watch.contract.metadata?.[DELEGATION_EXPIRES_KEY];
    return {
        options: {
            renewalWindow: p.renewalWindow,
            maxFee: p.maxFee,
            exitDelay: p.exitDelay,
            boardingExitDelay: p.boardingExitDelay,
        },
        registration: {
            expiresAt: typeof expiresAt === "number" && expiresAt > 0 ? expiresAt : undefined,
            emulatorPubkey: executorKeysOf(p).emulatorPubkey,
        },
    };
}

/**
 * What registering a NEW key under `watch`'s params takes: as {@link reRegistrationOf}, except
 * that a stored emulator key the network pins or has retired is dropped, so the new key registers
 * the contract the operator alone co-signs instead of carrying the emulator forward. An app's own
 * override stays.
 */
export function extensionOf(
    watch: DelegatedContractWatch,
    network: Network,
): { options: DelegationOptions; registration: RegistrationOptions } {
    const { options, registration } = reRegistrationOf(watch);
    return {
        options,
        registration: {
            ...registration,
            emulatorPubkey:
                registration.emulatorPubkey === undefined
                    ? undefined
                    : trustedEmulatorOverride(network, registration.emulatorPubkey),
        },
    };
}

/** Whether two watches register with the same options and emulator key, whatever their owners. */
export function sameDelegation(a: DelegatedContractWatch, b: DelegatedContractWatch): boolean {
    const p = ExecutorContractHandler.deserializeParams(a.contract.params);
    const q = ExecutorContractHandler.deserializeParams(b.contract.params);
    return (
        p.renewalWindow === q.renewalWindow &&
        p.maxFee === q.maxFee &&
        p.exitDelay === q.exitDelay &&
        p.boardingExitDelay === q.boardingExitDelay &&
        executorKeysOf(p).emulatorPubkey === executorKeysOf(q).emulatorPubkey
    );
}

function trustedEmulator(network: Network, emulatorPubkey: string | undefined): string | undefined {
    return emulatorPubkey === undefined
        ? undefined
        : resolveEmulatorPubkey(network, emulatorPubkey);
}

/** The script of `owner`'s renewal contract under `keys` and `params`. */
function renewalScript(
    owner: Uint8Array,
    keys: ExecutorContractKeys,
    params: DelegationParams,
): string {
    const script = ExecutorContractHandler.createScript(
        executorContractParams("renewal", owner, keys, params),
    );
    return hex.encode(script.pkScript);
}

/**
 * The wallet steps in at half the window (vtxo-manager's deferToExecutor), which must leave a
 * 60s settlement poll plus a batch round of about 30s; a shorter window is swept before it acts.
 */
const MIN_RENEWAL_WINDOW = 180;

/**
 * Why a window is unusable, if it is. One as long as the coin's life makes every renewed coin due
 * again at once, each round paying up to maxFee. Block-typed expiries (regtest only) have no
 * fixed duration.
 */
function renewalWindowFault(
    renewalWindow: number,
    lifetime: bigint | undefined,
): string | undefined {
    if (!(renewalWindow >= MIN_RENEWAL_WINDOW)) return `must be at least ${MIN_RENEWAL_WINDOW}s`;
    if (lifetime !== undefined && lifetime >= 512n && renewalWindow >= lifetime) {
        return `must be shorter than the operator's VTXO expiry of ${lifetime}s`;
    }
    return undefined;
}

/** Refuses a delegation unless its one input is at `address`, onchain or offchain as `onchain`. */
function assertDelegatedInput(
    delegation: ExecutorDelegation,
    what: string,
    address: string,
    onchain: boolean,
): void {
    const [input] = delegation.inputs;
    if (delegation.inputs.length !== 1 || !input || Boolean(input.onchain) !== onchain) {
        throw new Error(
            `executor's ${what} delegation has ${delegation.inputs.length} inputs, expected one ${onchain ? "onchain" : "offchain"} input`,
        );
    }
    // bech32 is case-insensitive, and the service may answer in upper case
    if (input.address.toLowerCase() !== address) {
        throw new Error(
            `executor derived a different address: expected ${address}, got ${input.address}`,
        );
    }
}

/** An operator delay as a BIP 68 sequence: below 512 it counts blocks, else seconds. */
function delaySequence(delay: bigint): number {
    return Number(timelockToSequence({ value: delay, type: delay < 512n ? "blocks" : "seconds" }));
}

/** `options` with the exit delays it leaves out set to the operator's. */
function resolveParams(
    options: DelegationOptions,
    operator: Pick<RegistrationContext["operator"], "unilateralExitDelay" | "boardingExitDelay">,
    template: ExecutorDefault,
): DelegationParams {
    return {
        renewalWindow: options.renewalWindow,
        maxFee: options.maxFee,
        exitDelay: options.exitDelay ?? delaySequence(operator.unilateralExitDelay),
        ...(template === "boarding"
            ? {
                  boardingExitDelay:
                      options.boardingExitDelay ?? delaySequence(operator.boardingExitDelay),
              }
            : {}),
    };
}

/**
 * Registers executor watches. Renewal keeps renewal-contract coins alive while the wallet is
 * offline; boarding moves onchain deposits into the corresponding renewal contract.
 */
export interface IExecutorManager {
    getInfo(options?: { signal?: AbortSignal }): Promise<ExecutorInfo>;
    /** The default template ids; throws unless the service lists them as active. */
    defaultTemplates(): Promise<Record<ExecutorDefault, string>>;
    /**
     * Watch the displayed boarding address's key: the executor boards every deposit there
     * into the wallet's renewal contract, a virtual output the wallet spends and renews as its
     * own. The wallet watches both contracts. Without `expiresAt` the watch has no deadline of
     * its own, but the executor expires one that never receives a coin after an idle window: the
     * wallet registers it again while it is online. Registering again returns the existing watch
     * unchanged, from the stored row when it is the key's newest live watch under the same params:
     * the executor is not asked, and `delegation` is absent. An HD wallet registers a new watch
     * each time it rotates the boarding address.
     *
     * The address derives from the key, `params`, the operator's exit delays when `params` omits
     * them, and the executor's keys: registering again on a restored wallet finds the same watch
     * only while none of them changed, and only with the `emulatorPubkey` it was registered under.
     * The returned `keys` and `params` restore it regardless, through
     * {@link watchExecutorContracts}.
     *
     * Params may change between calls: the new ones register a new watch, and the earlier watches
     * stay live and keep boarding the deposits already sent to them. The boarding address follows
     * the most recently registered watch, so registering older params again moves it back.
     *
     * A boarding watch pays into the renewal contract of its own params. While renewal is on, that
     * is, while the wallet has any live renewal watch under the current operator, this also
     * registers renewal under `params` and `options`, unless that contract already has one. That registration is best-effort: a failure is logged and never
     * undoes the boarding watch. {@link registerRenewal} retries it.
     */
    registerBoarding(
        params: DelegationOptions,
        options?: RegistrationOptions,
    ): Promise<ExecutorWatchRegistration>;
    /**
     * Register the renewal watch, like {@link registerBoarding} idempotent, so apps call it at
     * startup. `params` is the displayed boarding key's: that registration comes first, is
     * returned, and its failure throws at once, before any other key is tried.
     *
     * It then covers every live boarding watch under the current operator, each under its own
     * params, which is where its coins sit: the displayed key's earlier watches, and each earlier
     * rotated key's. A key whose renewal watch is already live, as stored, is not asked again.
     * A watch under an emulator key the executor does not hold, or with a window under 180s or not
     * shorter than the operator's VTXO expiry, cannot be registered: it is skipped with a warning,
     * and the wallet renews its coins itself. The others are all tried before a failure is thrown,
     * and the error names the keys that failed, so a retry covers the rest.
     * `expiresAt` applies to every watch registered.
     *
     * This is the opt-in to receiving under delegation. While the displayed receive key's renewal
     * watch is live, `getAddress()` answers that contract, the key's delegated twin, so the
     * executor renews what lands there while the wallet is offline: payments, change, `settle()`
     * outputs, renewals and swap payouts and refunds all follow it. The wallet's own address
     * answers when there is no live twin. The address changes once, the first time a twin is live:
     * apps that store the output of `getAddress()` must not keep it. An HD wallet registers one
     * twin per receive key; an older twin stays live, so a payment to an address the wallet showed
     * earlier is still renewed. Look-ahead addresses and `getNewAddresses` are not delegated, and
     * are covered from the wallet's own first renewal of what lands there.
     *
     * The executor sees the amount and time of every receipt at a twin, and with an HD wallet it
     * can link the addresses of one wallet. It can delay a renewal, not spend.
     *
     * A send's change returns to the live renewal contract of its first delegated input, else goes
     * to `getAddress()`. The wallet's own renewals pay to `getAddress()`, unless the amount is
     * `maxFee + dust` or less. A renewal spending a coin at a live renewal contract pays to the
     * wallet's own address instead: the executor missed that coin, so paying it back repeats the
     * miss. A renewal of a coin that carries assets is the exception to both: `settle()` places
     * assets only at `getAddress()`, so it pays that address, whatever the amount and wherever the
     * coin sat. Under an executor that keeps failing, a coin alternates: one fallback renewal out,
     * one ordinary renewal back in.
     */
    registerRenewal(
        params: DelegationOptions,
        options?: RegistrationOptions,
    ): Promise<ExecutorWatchRegistration>;
    /** Whether the executor lists `collab_exit` active. A `true` is cached for a few minutes. */
    supportsCollabExit(): Promise<boolean>;
    /**
     * Register a collaborative exit to `destination`, a segwit address, that the executor runs in
     * its next batch. While open, the wallet takes back a coin the executor has not exited an hour
     * after it was funded; one that expired or was swept needs a batch, so that is skipped when
     * `settlementConfig` is `false`.
     *
     * Call it before every funding: an address from an earlier call may no longer be watched.
     */
    registerCollabExit(
        destination: string,
        options: { maxFee: number; exitDelay?: number },
    ): Promise<CollabExitRegistration>;
    /**
     * What became of the coin `fundingTxid` paid to the collab-exit contract at `address`, for an
     * app that lost the payment's handle: the `txid` and `contractAddress` of its result. The
     * returned `txid` is the batch that exited the coin, or the transaction that took it back.
     * Reports the first coin `fundingTxid` paid to the contract: the rail pays it one.
     * Throws when the wallet holds no such contract.
     */
    collabExitStatus(address: string, fundingTxid: string): Promise<CollabExitStatus>;
}

/** What a public call reads once, however many keys it registers, and only when it needs it. */
interface CallReads {
    /** A repository read, or a round trip to the service worker. */
    address(): Promise<AddressParts>;
    /** Asks the service. */
    context(): Promise<RegistrationContext>;
}

interface RegistrationContext {
    info: ExecutorInfo;
    operator: Awaited<ReturnType<DelegatedWallet["getOperatorInfo"]>>;
    network: ReturnType<typeof networkFromOperatorInfo>;
    hrp: string;
    serverPubKey: Uint8Array;
    /** The wallet's operator key, x-only hex. */
    server: string;
}

/** The contract row of a collab exit paying `destination`. */
function collabExitRow(
    script: ArkadeProgramScript,
    address: string,
    destination: string,
): CreateContractParams {
    return {
        type: ArkadeContractHandler.type,
        params: serializeArkadeContractParams({
            program: script.program,
            args: script.args,
            operatorKey: script.keys.operatorKey,
        }),
        script: hex.encode(script.pkScript),
        address,
        label: "Delegated collaborative exit",
        metadata: { [COLLAB_EXIT_DESTINATION_KEY]: destination },
    };
}

/** Client-side watch registration with an executor. */
export class ExecutorManagerImpl implements IExecutorManager {
    constructor(
        readonly executorProvider: ExecutorProvider,
        readonly wallet: DelegatedWallet,
    ) {}

    getInfo(options?: { signal?: AbortSignal }): Promise<ExecutorInfo> {
        return this.executorProvider.getInfo(options);
    }

    async defaultTemplates(): Promise<Record<ExecutorDefault, string>> {
        const ids = { ...DEFAULT_TEMPLATE_IDS };
        const templates = await this.executorProvider.listTemplates();
        const active = new Set(templates.filter((t) => t.status === "active").map((t) => t.id));
        const missing = Object.entries(ids).filter(([, id]) => !active.has(id));
        if (missing.length > 0) {
            throw new Error(
                `executor does not list the default templates ${missing.map(([n, id]) => `${n} ${id}`).join(", ")}`,
            );
        }
        return ids;
    }

    registerBoarding(
        options: DelegationOptions,
        registration?: RegistrationOptions,
    ): Promise<ExecutorWatchRegistration> {
        return this.registerBoardingAt(undefined, options, registration);
    }

    // Expires, and a failed registration clears it: a yes that outlives an outage routes a send that
    // then fails.
    private collabExitSupportedAt: number | undefined;

    async supportsCollabExit(): Promise<boolean> {
        const at = this.collabExitSupportedAt;
        if (at !== undefined && Date.now() - at < COLLAB_EXIT_SUPPORT_TTL_MS) return true;
        const supported = (await this.collabExitTemplate())?.status === "active";
        if (supported) this.collabExitSupportedAt = Date.now();
        return supported;
    }

    /**
     * @internal Whether the executor lists `collab_exit`, at any status: it disables a template
     * after repeated failures, which is when exits are stuck, and keeps their delegations.
     */
    async listsCollabExit(): Promise<boolean> {
        return (await this.collabExitTemplate()) !== undefined;
    }

    private async collabExitTemplate(): Promise<ExecutorTemplate | undefined> {
        const templates = await this.executorProvider.listTemplates({
            signal: timeoutSignal(COLLAB_EXIT_PROBE_TIMEOUT_MS),
        });
        return templates.find((t) => t.id === COLLAB_EXIT_TEMPLATE_ID);
    }

    async registerCollabExit(
        destination: string,
        options: { maxFee: number; exitDelay?: number },
    ): Promise<CollabExitRegistration> {
        try {
            return await this.registerCollabExitOnce(destination, options);
        } catch (e) {
            // the next route asks the executor again, and falls to `onchain` if it stays silent
            this.collabExitSupportedAt = undefined;
            throw e;
        }
    }

    async collabExitStatus(address: string, fundingTxid: string): Promise<CollabExitStatus> {
        const script = hex.encode(ArkAddress.decode(address).pkScript);
        const manager = await this.wallet.getContractManager();
        const [row] = await manager.getStoredContractsWithVtxos({ script });
        if (typeof row?.contract.metadata?.[COLLAB_EXIT_DESTINATION_KEY] !== "string") {
            throw new Error(`the wallet holds no collab exit contract at ${address}`);
        }
        const coin = row.vtxos.find((v) => v.txid === fundingTxid && v.script === script);
        if (!coin) return { status: "pending" };
        // Read again, after the coins: a settle marks the row before it registers, so only a row
        // read once a batch spend is visible is sure to carry that batch's mark.
        const [marked] = await manager.getContracts({ script });
        return marked ? collabExitOutcome(coin, marked) : { status: "pending" };
    }

    private async registerCollabExitOnce(
        destination: string,
        options: { maxFee: number; exitDelay?: number },
    ): Promise<CollabExitRegistration> {
        if (!Number.isSafeInteger(options.maxFee) || options.maxFee < 0) {
            throw new Error(`maxFee ${options.maxFee} must be a non-negative integer`);
        }
        const { info, operator, network, hrp, serverPubKey } = await this.lazyReads().context();
        const { script, variables } = collabExitContract(
            { batchCosignerPubkey: info.batchCosignerPubkey, operatorPubkey: info.operatorPubkey },
            await this.wallet.identity.compressedPublicKey(),
            OutScript.encode(Address(network).decode(destination)),
            {
                maxFee: options.maxFee,
                exitDelay: options.exitDelay ?? delaySequence(operator.unilateralExitDelay),
            },
        );
        const address = script.address(hrp, serverPubKey).encode();
        const delegation = await this.executorProvider.registerDelegation(
            COLLAB_EXIT_TEMPLATE_ID,
            variables,
            { signal: timeoutSignal(EXECUTOR_REQUEST_TIMEOUT_MS) },
        );
        assertDelegatedInput(delegation, "collab exit", address, false);
        if (delegation.status !== "active") {
            throw new Error(`executor collab exit ${address} is ${delegation.status}`);
        }
        const manager = await this.wallet.getContractManager();
        // `createContract` returns an existing row untouched, so a payment to a destination the
        // wallet stopped watching must watch it again, and must not be retired before it is funded.
        await withCollabExitRows(async () => {
            const row = await manager.createContract(collabExitRow(script, address, destination));
            await watchCollabExit(manager, row);
        });
        return { address, templateId: COLLAB_EXIT_TEMPLATE_ID, variables, delegation };
    }

    /**
     * @internal The collab-exit contracts at `addresses`, for a wallet restored from its seed: the
     * destination and fee cap they derive from are held by the executor alone. Its answers are not
     * trusted: a contract is returned only if this wallet's key derives its address. Stores nothing.
     * An address the executor fails to answer for is skipped; once it cannot be reached, the rest
     * are not asked. The lookups share one deadline, so the likeliest addresses go first.
     */
    async findCollabExits(addresses: string[]): Promise<CreateContractParams[]> {
        const found: CreateContractParams[] = [];
        if (addresses.length === 0) return found;
        const context = await this.lazyReads().context();
        const signal = timeoutSignal(EXECUTOR_REQUEST_TIMEOUT_MS);
        let unreachable = false;
        for (let i = 0; i < addresses.length && !unreachable; i += COLLAB_EXIT_LOOKUPS) {
            await Promise.all(
                addresses.slice(i, i + COLLAB_EXIT_LOOKUPS).map(async (address) => {
                    try {
                        const row = await this.findCollabExit(context, address, signal);
                        if (row) found.push(row);
                    } catch (e) {
                        unreachable ||= isRetryableProviderError(e);
                        console.warn(`Failed to look for a collab exit at ${address}`, e);
                    }
                }),
            );
        }
        return found;
    }

    private async findCollabExit(
        { info, network, hrp, serverPubKey }: RegistrationContext,
        address: string,
        signal: AbortSignal | undefined,
    ): Promise<CreateContractParams | undefined> {
        const variables = await this.collabExitVariables(address, signal);
        if (!variables) return undefined;
        const int = (name: string) => Number(ScriptNum().decode(hex.decode(variables[name])));
        const payout = hex.decode(variables.dest_script);
        const { script } = collabExitContract(
            { batchCosignerPubkey: info.batchCosignerPubkey, operatorPubkey: info.operatorPubkey },
            await this.wallet.identity.compressedPublicKey(),
            payout,
            { maxFee: int("max_fee"), exitDelay: int("exit_delay") },
        );
        if (script.address(hrp, serverPubKey).encode() !== address) return undefined;
        const destination = Address(network).encode(OutScript.decode(payout));
        return collabExitRow(script, address, destination);
    }

    /** The variables of the collab exit the executor holds at `address`, if it holds one. */
    private async collabExitVariables(
        address: string,
        signal: AbortSignal | undefined,
    ): Promise<Record<string, string> | undefined> {
        const read = () => this.executorProvider.getDelegation(address, { signal });
        try {
            const { delegation } = await read().catch((e) => {
                // once more: the rate gate holds the request until the cooldown is over
                if (e instanceof ExecutorRequestError && e.status === 429) return read();
                throw e;
            });
            return delegation.templateId === COLLAB_EXIT_TEMPLATE_ID
                ? delegation.variables
                : undefined;
        } catch (e) {
            if (e instanceof ExecutorRequestError && e.status === 404) return undefined;
            throw e;
        }
    }

    async registerRenewal(
        options: DelegationOptions,
        registration: RegistrationOptions = {},
    ): Promise<ExecutorWatchRegistration> {
        const reads = this.lazyReads();
        // Resolved once: a rotation during the call must not change which key is the displayed one.
        const displayed = await this.displayedDescriptor(await this.operatorSigner(reads));
        const first =
            (await this.storedWatch(reads, displayed, options, registration, "renewal")) ??
            (await this.registerAt(
                await reads.context(),
                displayed,
                options,
                registration,
                "renewal",
            ));
        const [server, { vtxoTreeExpiry }] = await Promise.all([
            this.operatorSigner(reads),
            this.wallet.getOperatorInfo(),
        ]);
        const registered = new Set([
            renewalScript(hex.decode(first.variables.owner), first.keys, first.params),
        ]);
        // A live one needs no registration: the refresh revives it if the service let it lapse.
        const live = new Set(
            (await this.heldWatches("renewal"))
                .filter((w) => w.live && w.signer === server)
                .map((w) => w.contract.script),
        );
        const failed = new Set<string>();
        for (const watch of await this.heldWatches("boarding")) {
            if (!watch.live || watch.signer !== server) continue;
            try {
                // Its coins sit in the contract its own params and keys derive.
                const p = ExecutorContractHandler.deserializeParams(watch.contract.params);
                const keys = executorKeysOf(p);
                const fault = renewalWindowFault(p.renewalWindow, vtxoTreeExpiry);
                if (fault) {
                    console.warn(
                        `Skipping the held key ${watch.owner}: its watch's renewalWindow ${p.renewalWindow}s ${fault}`,
                    );
                    continue;
                }
                const contract = renewalScript(p.owner, keys, p);
                if (registered.has(contract) || live.has(contract)) continue;
                // Never registrable, and a held boarding watch ends only once it lapses: failing
                // would repeat at every startup. The wallet renews the coins itself.
                if (
                    keys.emulatorPubkey !== undefined &&
                    keys.emulatorPubkey !==
                        (await reads.context()).info.emulatorPubkey?.toLowerCase()
                ) {
                    console.warn(
                        `Skipping the held key ${watch.owner}: its watch uses an emulator key the executor does not hold`,
                    );
                    continue;
                }
                registered.add(contract);
                // Stamped as its boarding watch, not now: registering it must not make it the
                // receive twin.
                await this.registerAt(
                    await reads.context(),
                    await watchDescriptor(watch, this.wallet.identity),
                    reRegistrationOf(watch).options,
                    { expiresAt: registration.expiresAt, emulatorPubkey: keys.emulatorPubkey },
                    "renewal",
                    registeredAt(watch.contract),
                );
            } catch (e) {
                console.warn(`Renewal watch for the held key ${watch.owner} failed`, e);
                failed.add(watch.owner);
            }
        }
        if (failed.size > 0) {
            throw new Error(
                `executor renewal registration failed for the keys ${[...failed].join(", ")}`,
            );
        }
        try {
            this.wallet.onRenewalRegistered?.();
        } catch {
            // Best-effort: the poll does the same work.
        }
        return first;
    }

    /** @internal The renewal watch of `descriptor`'s key alone, under the params of `options`. */
    async registerRenewalAt(
        descriptor: string,
        options: DelegationOptions,
        registration: RegistrationOptions = {},
    ): Promise<ExecutorWatchRegistration> {
        const reads = this.lazyReads();
        return (
            (await this.storedWatch(reads, descriptor, options, registration, "renewal")) ??
            (await this.registerAt(
                await reads.context(),
                descriptor,
                options,
                registration,
                "renewal",
            ))
        );
    }

    /**
     * @internal {@link registerBoarding} for `descriptor`'s key; the displayed one by default.
     * `pair: false` returns once the boarding watch exists: {@link pairRenewalAt} is the caller's.
     */
    async registerBoardingAt(
        descriptor: string | undefined,
        options: DelegationOptions,
        registration: RegistrationOptions = {},
        { pair = true }: { pair?: boolean } = {},
    ): Promise<ExecutorWatchRegistration> {
        const reads = this.lazyReads();
        const key =
            descriptor ?? (await this.displayedDescriptor(await this.operatorSigner(reads)));
        const boarding =
            (await this.storedWatch(reads, key, options, registration, "boarding")) ??
            (await this.registerAt(await reads.context(), key, options, registration, "boarding"));
        if (pair) await this.pairRenewalAt(key, boarding, options, registration, reads);
        return boarding;
    }

    /**
     * @internal The renewal watch `boarding` pays into, when renewal is on. Best-effort: it never
     * throws, and never undoes the boarding watch.
     */
    async pairRenewalAt(
        descriptor: string,
        boarding: ExecutorWatchRegistration,
        options: DelegationOptions,
        registration: RegistrationOptions = {},
        /** The caller's, when pairing is part of its call. */
        reads: CallReads = this.lazyReads(),
    ): Promise<void> {
        try {
            await this.pairRenewal(reads, descriptor, boarding, options, registration);
        } catch (e) {
            console.warn("Failed to register the executor renewal watch paired with boarding", e);
        }
    }

    /**
     * Register again the live watches the executor no longer holds. It expires a client delegation
     * that never held a coin after an idle window, and reports no deadline for it: the row stays
     * live, and the wallet keeps advertising an address nobody watches. Registering an expired
     * watch again revives it at the same address, keeping its registration time: only an explicit
     * registration moves the boarding address. One that cannot be revived stops being live, and
     * the wallet boards its deposits itself. A failing watch leaves the others to be tried.
     *
     * Only a watch the wallet still needs is revived: the displayed boarding and receive keys', the
     * most recently registered other key's, and a renewal watch whose contract holds an unspent
     * coin, which the executor must keep renewing while the wallet is offline. A lapsed watch of
     * any other key ends instead: it never held a coin, or none is left, and reviving it would
     * repeat for every rotation, forever.
     *
     * The status reads run as called; only the writes go through `write`, so a caller that orders
     * them with its rotations holds those back for one write, never for the whole refresh.
     * `stopped` ends the refresh between watches, and turns a write still queued into a no-op.
     *
     * Throws when a live watch is held and the executor or the operator cannot be reached; a
     * wallet with none reaches neither.
     * @internal
     */
    async refreshWatches({
        write = (task) => task(),
        stopped = () => false,
    }: {
        write?: (task: () => Promise<void>) => Promise<void>;
        stopped?: () => boolean;
    } = {}): Promise<void> {
        const held = {
            boarding: (await this.heldWatches("boarding")).filter((w) => w.live),
            renewal: (await this.heldWatches("renewal")).filter((w) => w.live),
        };
        if (!held.boarding.length && !held.renewal.length) return;
        const context = await this.lazyReads().context();
        for (const template of ["boarding", "renewal"] as const) {
            for (const watch of held[template]) {
                if (stopped()) return;
                if (watch.signer !== context.server) continue;
                try {
                    const status = await this.serviceStatus(context, template, watch);
                    if (status === "active") continue;
                    await write(async () => {
                        if (!stopped()) await this.settleLapsed(context, template, watch, status);
                    });
                } catch (e) {
                    console.warn(
                        `Failed to refresh the executor ${template} watch`,
                        watch.owner,
                        e,
                    );
                }
            }
        }
    }

    /** What the executor says of `watch`; an unknown watch is a lost one, so "expired". */
    private async serviceStatus(
        context: RegistrationContext,
        template: ExecutorDefault,
        watch: DelegatedContractWatch,
    ): Promise<string> {
        const address =
            template === "boarding"
                ? watch.script.onchainAddress(context.network)
                : watch.script.address(context.hrp, context.serverPubKey).encode();
        try {
            const details = await this.executorProvider.getDelegation(address, {
                signal: timeoutSignal(EXECUTOR_REQUEST_TIMEOUT_MS),
            });
            return details.delegation.status;
        } catch (e) {
            // Any other failure says nothing of the watch.
            if (!(e instanceof ExecutorRequestError) || e.status !== 404) throw e;
            return "expired";
        }
    }

    /** Revive a lapsed watch, or end it when its key is no longer in use. */
    private async settleLapsed(
        context: RegistrationContext,
        template: ExecutorDefault,
        lapsed: DelegatedContractWatch,
        status: string,
    ): Promise<void> {
        // Re-read: a rotation may have run while the service was asked.
        const watch = (await this.heldWatches(template)).find(
            (w) => w.contract.script === lapsed.contract.script,
        );
        if (!watch?.live) return;
        if (
            !(await this.keyInUse(watch.owner, context.server)) &&
            !(template === "renewal" && (await this.holdsCoin(watch.contract)))
        ) {
            await this.endWatch(watch, status);
            return;
        }
        const { options, registration } = reRegistrationOf(watch);
        try {
            await this.registerAt(
                context,
                await watchDescriptor(watch, this.wallet.identity),
                options,
                registration,
                template,
                registeredAt(watch.contract),
            );
        } catch (e) {
            // Whatever failed, the service said it no longer holds the watch: stop advertising it.
            await this.endWatch(watch, status);
            throw e;
        }
    }

    /** Record the service's `status`, so the watch stops being live and is no longer shown. */
    private async endWatch(watch: DelegatedContractWatch, status: string): Promise<void> {
        const manager = await this.wallet.getContractManager();
        await manager.updateContract(watch.contract.script, {
            metadata: statusMetadata(
                watch.contract.metadata ?? {},
                status,
                undefined,
                registeredAt(watch.contract),
            ),
        });
    }

    /** Whether `contract` holds an unspent, unswept coin, as stored. */
    private async holdsCoin(contract: Contract): Promise<boolean> {
        const manager = await this.wallet.getContractManager();
        const [stored] = await manager.getStoredContractsWithVtxos({ script: contract.script });
        return (stored?.vtxos ?? []).some((v) => !isVtxoSpent(v) && !v.isSwept);
    }

    /**
     * The displayed boarding key, the displayed receive key, and the most recently registered
     * other key with a live watch, whose params a rotation copies when the displayed key has no
     * watch.
     */
    private async keyInUse(owner: string, server: string): Promise<boolean> {
        const displayed = await ownerKey(
            this.wallet.identity,
            await this.displayedDescriptor(server),
        );
        const displayedOwner = hex.encode(displayed.subarray(1));
        const receiveOwner = this.wallet.offchainTapscript
            ? hex.encode(this.wallet.offchainTapscript.options.pubKey)
            : undefined;
        if (owner === displayedOwner || owner === receiveOwner) return true;
        const others = [
            ...(await this.heldWatches("boarding")),
            ...(await this.heldWatches("renewal")),
        ]
            .filter(
                (w) =>
                    w.live &&
                    w.signer === server &&
                    w.owner !== displayedOwner &&
                    w.owner !== receiveOwner,
            )
            .sort((a, b) => registeredAt(b.contract) - registeredAt(a.contract));
        return others[0]?.owner === owner;
    }

    /**
     * A boarding watch pays into the renewal contract of its own params, so while renewal is on,
     * meaning any live renewal watch under the operator, that contract needs one too, or its
     * boarded coins fall back to the wallet.
     */
    private async pairRenewal(
        reads: CallReads,
        descriptor: string,
        boarding: ExecutorWatchRegistration,
        options: DelegationOptions,
        registration: RegistrationOptions,
    ): Promise<void> {
        const contract = renewalScript(
            hex.decode(boarding.variables.owner),
            boarding.keys,
            boarding.params,
        );
        const server = await this.operatorSigner(reads);
        const renewals = (await this.heldWatches("renewal")).filter(
            (w) => w.live && w.signer === server,
        );
        if (renewals.length === 0 || renewals.some((w) => w.contract.script === contract)) return;
        await this.registerAt(await reads.context(), descriptor, options, registration, "renewal");
    }

    /**
     * What registering `descriptor`'s key would return, read from the stored watch: the key's
     * newest live one of `template` under the current operator, when it has the same params and
     * the emulator key asked for, or none when none is. The service would answer with it
     * unchanged; a lapsed watch is the refresh's to find. Undefined when the service must be
     * asked: a first registration, a restored row, new params, or older ones registered again to
     * move the boarding address back.
     */
    private async storedWatch(
        reads: CallReads,
        descriptor: string,
        options: DelegationOptions,
        { emulatorPubkey }: RegistrationOptions,
        template: ExecutorDefault,
    ): Promise<ExecutorWatchRegistration | undefined> {
        const [{ hrp, serverPubKey }, owner] = await Promise.all([
            reads.address(),
            ownerKey(this.wallet.identity, descriptor),
        ]);
        const server = hex.encode(serverPubKey);
        const xOnlyOwner = hex.encode(owner.subarray(1));
        const watch = (await this.heldWatches(template)).find(
            (w) => w.live && w.signer === server && w.owner === xOnlyOwner,
        );
        if (!watch) return undefined;
        const operator = await this.wallet.getOperatorInfo();
        const network = networkFromOperatorInfo(operator);
        const params = resolveParams(options, operator, template);
        const p = ExecutorContractHandler.deserializeParams(watch.contract.params);
        const keys = executorKeysOf(p);
        if (
            keys.emulatorPubkey !== trustedEmulator(network, emulatorPubkey) ||
            p.renewalWindow !== params.renewalWindow ||
            p.maxFee !== params.maxFee ||
            p.exitDelay !== params.exitDelay ||
            p.boardingExitDelay !== params.boardingExitDelay ||
            renewalWindowFault(params.renewalWindow, operator.vtxoTreeExpiry) !== undefined
        ) {
            return undefined;
        }
        return {
            address:
                template === "boarding"
                    ? watch.script.onchainAddress(network)
                    : watch.script.address(hrp, serverPubKey).encode(),
            templateId: defaultTemplateId(template, keys),
            variables: defaultVariables(template, owner, params),
            keys,
            params,
        };
    }

    private lazyReads(): CallReads {
        let address: Promise<AddressParts> | undefined;
        let context: Promise<RegistrationContext> | undefined;
        const readAddress = () => (address ??= addressParts(this.wallet));
        return {
            address: readAddress,
            context: () => (context ??= this.registrationContext(readAddress)),
        };
    }

    /** The wallet's operator key, x-only hex: the signer a live watch is registered under. */
    private async operatorSigner(reads: CallReads): Promise<string> {
        return hex.encode((await reads.address()).serverPubKey);
    }

    /**
     * Both templates register the displayed boarding key: boarding moves its deposits in, renewal
     * keeps the renewal contract that receives them alive. It falls back to the identity's, so a
     * static wallet registers its identity key.
     */
    private displayedDescriptor(server: string): Promise<string> {
        return boardingDescriptor(this.wallet, server);
    }

    /** The wallet's watches of `template`, from the repository rows. */
    private heldWatches(template: ExecutorDefault): Promise<DelegatedContractWatch[]> {
        return delegatedContracts(
            this.wallet.identity,
            async (filter) => (await this.wallet.getContractManager()).getContracts(filter),
            template,
        );
    }

    private async registrationContext(address: CallReads["address"]): Promise<RegistrationContext> {
        const [info, operator] = await Promise.all([
            this.executorProvider.getInfo(),
            this.wallet.getOperatorInfo({ requireLive: true }),
        ]);
        if (info.network !== operator.network) {
            throw new Error(
                `executor runs on ${info.network}, the wallet's operator on ${operator.network}`,
            );
        }
        // the watch address commits to the service's operator key, so it must be the wallet's
        const { hrp, serverPubKey } = await address();
        const server = hex.encode(serverPubKey);
        if (info.operatorPubkey.slice(2).toLowerCase() !== server) {
            throw new Error(
                `executor's operator key ${info.operatorPubkey} is not the wallet's operator ${server}`,
            );
        }
        return {
            info,
            operator,
            network: networkFromOperatorInfo(operator),
            hrp,
            serverPubKey,
            server,
        };
    }

    private async registerAt(
        { info, operator, network, hrp, serverPubKey }: RegistrationContext,
        descriptor: string,
        options: DelegationOptions,
        { expiresAt, emulatorPubkey }: RegistrationOptions = {},
        template: ExecutorDefault,
        /** The row's registration time, which picks the displayed address; now by default. */
        registeredAtMs?: number,
    ): Promise<ExecutorWatchRegistration> {
        // The caller's, never the executor's word: holding the emulator key, the executor could sign
        // for the function with Arkade Script itself, past its covenant. Matching addresses cannot
        // show it.
        const emulator = trustedEmulator(network, emulatorPubkey);
        if (emulator !== undefined && info.emulatorPubkey?.toLowerCase() !== emulator) {
            throw new Error(
                `executor's emulator key ${info.emulatorPubkey ?? "(none)"} is not the trusted ${emulator}`,
            );
        }
        const fault = renewalWindowFault(options.renewalWindow, operator.vtxoTreeExpiry);
        if (fault) throw new Error(`renewalWindow ${options.renewalWindow}s ${fault}`);
        const owner = await ownerKey(this.wallet.identity, descriptor);
        const params = resolveParams(options, operator, template);
        const keys: ExecutorContractKeys = {
            batchCosignerPubkey: info.batchCosignerPubkey,
            operatorPubkey: info.operatorPubkey,
            ...(emulator === undefined ? {} : { emulatorPubkey: info.emulatorPubkey }),
        };
        const variables = defaultVariables(template, owner, params);
        const watchScript = ExecutorContractHandler.createScript(
            executorContractParams(template, owner, keys, params),
        );
        const watchAddress =
            template === "boarding"
                ? watchScript.onchainAddress(network)
                : watchScript.address(hrp, serverPubKey).encode();
        const templateId = defaultTemplateId(template, keys);
        // Idempotent on the service (repeating returns the existing watch), so a call aborted
        // with its outcome unknown is safe to repeat.
        const delegation = await this.executorProvider.registerDelegation(templateId, variables, {
            expiresAt,
            signal: timeoutSignal(EXECUTOR_REQUEST_TIMEOUT_MS),
        });
        // The scripts derive from the owner, the params and the operator and emulator keys, not the
        // batch cosigner key: a matching address proves those and commits to the same tapscripts,
        // and says nothing of the batch cosigner key. That is safe while the batch cosigner key is
        // in no leaf; a template that gives it one must check it here. Checked before anything is
        // persisted.
        assertDelegatedInput(delegation, template, watchAddress, template === "boarding");
        const registered: ExecutorWatchMetadata = {
            template,
            status: delegation.status,
            expiresAt: delegation.expiresAt,
        };
        const contracts = await watchContractsUnder(
            { hrp, serverPubKey },
            this.wallet,
            keys,
            params,
            registered,
            descriptor,
        );
        // The row may predate this registration (the service is idempotent, the repository is
        // not): make it carry what the service just said, ended or not, so an ended watch stops
        // being advertised.
        const row = contracts.find((c) => c.params.template === template);
        if (row) {
            const manager = await this.wallet.getContractManager();
            await manager.updateContract(row.script, {
                metadata: statusMetadata(
                    row.metadata ?? {},
                    delegation.status,
                    delegation.expiresAt,
                    registeredAtMs,
                ),
            });
        }
        if (delegation.status !== "active") {
            throw new Error(`executor watch ${watchAddress} is ${delegation.status}`);
        }
        return { address: watchAddress, templateId, variables, keys, params, delegation };
    }
}
