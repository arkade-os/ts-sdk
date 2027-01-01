/**
 * Arkade Contract — artifact-driven, high-level covenant API.
 *
 * A contract is a {@link Program}: named functions, each split into a `tapscript` segment
 * enforced on-chain and an `arkadeScript` segment emulated by the co-signing service. Compiler
 * artifacts are normalized into this model, sharing the resolver with hand-written programs.
 * The SDK never interprets scripts; it resolves `$param` placeholders and signers, builds the
 * taproot tree (co-signer key tweaked by the arkade-script hash) and assembles the spend.
 *
 * Compilation lives in {@link ArkadeProgramScript} and is shared with the `"arkade"` contract
 * handler: pass a `contractManager` to {@link Arkade.connect} and call
 * {@link ArkadeContract.register} to persist and watch a contract.
 *
 * Functions are typed from the program's literal shape (`tapscript.inputs: [{ name: "preimage",
 * type: "bytes" }]` → `functions.claim({ tapscript: [preimage: Uint8Array] })`). Each segment's
 * `witness` names its own `inputs`, and the call passes them under that segment's key. For a
 * program stored in a variable use `satisfies Program`; a `: Program` annotation widens the
 * literal type away. Typed `params`
 * descriptors `{ name, type }` make the list authoritative (every param bound, every `$name`
 * declared, values type-checked).
 *
 * A covenant spend needs an `indexer` as well as an `emulator`: the co-signer resolves each
 * input's prevout from the previous ark tx the PSBT carries. Pure tapscript spends need neither.
 *
 * @example
 * ```typescript
 * const htlcProgram = {
 *     version: 1,
 *     name: "htlc", // metadata only — round-tripped, never compiled
 *     params: [
 *         { name: "hash", type: "bytes20" },
 *         { name: "receiver", type: "pubkey" },
 *         { name: "amount", type: "int" },
 *         { name: "operatorKey", type: "pubkey" },
 *     ],
 *     functions: {
 *         claim: {
 *             tapscript: {
 *                 signers: ["$operatorKey"],
 *                 asm: ["HASH160", "$hash", "EQUAL"],
 *                 inputs: [{ name: "preimage", type: "bytes" }],
 *                 witness: ["preimage"],
 *             },
 *             arkadeScript: { asm: payTo, witness: [0] },
 *         },
 *     },
 * } satisfies Program;
 *
 * const arkade = await Arkade.connect({ arkade: ark, emulator, indexer, identity, network });
 * // `operatorKey` is declared in `params`, so it defaults to the client's operator key.
 * const htlc = arkade.contract(htlcProgram, { hash, receiver, amount: 10_000n });
 * // `preimage` is typed Uint8Array; calling `claim()` with no args is a type error.
 * const { txid } = await htlc.functions.claim({ tapscript: [preimage] }).to(receiver, 10_000n).send();
 * ```
 *
 * @module arkade/contract
 */

import { hex } from "@scure/base";
import { DEFAULT_SEQUENCE, RawWitness } from "@scure/btc-signer";
import type { TransactionOutput } from "@scure/btc-signer/psbt.js";
import { equalBytes } from "@scure/btc-signer/utils.js";

import type { Network, NetworkName } from "../networks";
import { DEFAULT_NETWORK, getNetwork, networks } from "../networks";
import { toXOnlySignerHex } from "../wallet/signerRotation";
import type { OperatorInfo, OperatorProvider } from "../providers/ark";
import type { EmulatorProvider } from "../providers/emulator";
import type { IndexerProvider } from "../providers/indexer";
import type { OnchainProvider } from "../providers/onchain";
import type { Identity } from "../identity";
import type { Asset, SubmitProvider, VirtualCoin } from "../wallet";
import { getNormalizedVtxos, isVtxoSpent } from "../wallet";
import {
    CLTVMultisigTapscript,
    ConditionCSVMultisigTapscript,
    CSVMultisigTapscript,
    decodeTapscript,
} from "../script/tapscript";
import type { TapLeafScript } from "../script/base";
import { toXOnly } from "../utils/keys";
import { timelockToSequence } from "../utils/timelock";
import { toTimelock } from "../wallet/timelockPolicy";
import { assertValidServerUnrollScript } from "../wallet/checkpointExitDelay";
import {
    buildOffchainTx,
    submitOffchainTx,
    submitViaEmulator,
    type ArkTxInput,
    type OffchainTxSubmitProvider,
} from "../utils/arkTransaction";
import { ConditionWitness, PrevArkTxField, setArkPsbtField } from "../utils/unknownFields";
import { attachPrevArkTxs, attachPrevoutTxs, PrevTxUnavailableError } from "../utils/prevoutTx";
import { prepareOwnedInput, submitOnchainSpend } from "../contracts/onchainSpend";
import { Transaction } from "../utils/transaction";
import { ANCHOR_PKSCRIPT, CHILD_DUST_AMOUNT } from "../utils/anchor";
import { Extension } from "../extension";
import { EmulatorPacket } from "../extension/emulator";
import type { ExtensionPacket } from "../extension/packet";
import {
    Packet as AssetPacket,
    AssetGroup,
    AssetInput,
    AssetOutput,
    AssetId,
    Metadata,
} from "../extension/asset";
import { ContractManager, type IContractManager } from "../contracts/contractManager";
import {
    isContractVtxoEvent,
    type Contract,
    type ContractEvent,
    type ContractVtxoEvent,
    type ExtendedContractVtxo,
} from "../contracts/types";
import type { ContractRepository } from "../repositories/contractRepository";
import { InMemoryWalletRepository } from "../repositories/inMemory/walletRepository";
import { resolveOperator, type OperatorConfig, type ResolvedOperator } from "./service";
import { instantiatedContracts, rewriteInstantiatedToTweakedOperatorKey } from "./artifact";
import { computeArkadeScriptPublicKey } from "./tweak";
import {
    ArkadeProgramScript,
    assertOperatorKeyTweakLimit,
    declaredParamName,
    deserializeArkadeContractParams,
    serializeArkadeContractParams,
    isPlainOrTweakedOperatorKey,
    toProgramKeys,
    witnessRefToBytes,
    validateParamValue,
    withDeclaredParamNames,
    type ArkadeArgValue,
    type ArkadeFunction,
    type ArkadeParamValue,
    type ArkadeValueType,
    type CompiledProgramFunction,
    type InputDef,
    type LegacyProgramKeys,
    type Program,
    type ProgramKeys,
    type WitnessRef,
} from "./program";

// Re-exported so existing `from "./contract"` importers keep working.
export {
    parseProgram,
    parseArtifact,
    resolveAsm,
    stringifyProgram,
    stringifyArtifact,
    validateProgram,
    SUPPORTED_PROGRAM_VERSION,
    ArkadeProgramScript,
    type ArkadeContractParams,
    type AsmToken,
    type ArkadeParamValue,
    type ArkadeArgValue,
    type ArkadeArgType,
    type ArkadeFunction,
    type ArkadeSegment,
    type CompiledProgramFunction,
    type InputDef,
    type InputRef,
    type Program,
    type ProgramKeys,
    type SignerRef,
    type TweakedSigner,
    type TapscriptSegment,
    type WitnessRef,
} from "./program";

// --- Static typing of contract functions -----------------------------------

/**
 * A scalar or whole struct/array value, flattened to dotted names (`owners.0.key`).
 * Struct fields are checked at runtime so interface types need no index signature.
 */
export type ArkadeNestedValue = ArkadeArgValue | object;

/** The argument tuple of a function, derived from its declared `inputs`. */
type ArgsTuple<I extends readonly InputDef[]> = {
    [K in keyof I]: ArkadeValueType[I[K]["type"]];
};

/**
 * One segment's call arguments, one per source parameter (none when it declares no `inputs`).
 * Dotted input names group into one struct or array argument at runtime; dotted or widened names
 * stay loose.
 */
type SegmentArgs<S> = S extends { inputs: infer I extends readonly InputDef[] }
    ? string extends I[number]["name"]
        ? ArkadeNestedValue[]
        : Extract<I[number]["name"], `${string}.${string}`> extends never
          ? ArgsTuple<I>
          : ArkadeNestedValue[]
    : [];

type WitnessSegment = "tapscript" | "arkadeScript";

/** A function's call argument: one key for each segment that declares non-empty `inputs`. */
type CallArgs<F extends ArkadeFunction> = {
    [K in WitnessSegment as SegmentArgs<F[K]> extends readonly [] ? never : K]: SegmentArgs<F[K]>;
};

/** The call argument of a function of a widened {@link Program}. */
type LooseCallArgs = Partial<Record<WitnessSegment, readonly ArkadeNestedValue[]>>;

/** The call signature arguments for one function: nullary when no segment declares inputs. */
type FnArgs<F extends ArkadeFunction> = keyof CallArgs<F> extends never ? [] : [args: CallArgs<F>];

/** A contract's functions returning `R`: typed per function for a literal program, else loose. */
type FunctionMap<P extends Program, R> = string extends keyof P["functions"]
    ? Record<string, (args?: LooseCallArgs) => R>
    : {
          [K in keyof P["functions"]]: (...args: FnArgs<P["functions"][K]>) => R;
      };

/**
 * The statically-typed `functions` map of a contract: precisely typed per function for a literal
 * program, the loose {@link CallableFunctions} for the widened {@link Program}.
 */
export type ContractFunctions<P extends Program> = FunctionMap<P, ArkadeTransactionBuilder>;

/** The statically-typed `unlock` map of a contract, typed like {@link ContractFunctions}. */
export type ContractUnlockers<P extends Program> = FunctionMap<P, ArkadeUnlocker>;

// --- Spend types -----------------------------------------------------------

/** A spendable coin (VTXO) — outpoint + value. */
export interface Utxo {
    txid: string;
    vout: number;
    value: number;
    /**
     * The coin's scriptPubKey (hex), as {@link ArkadeContract.getUtxos} returns it. When set,
     * `.from()` refuses the coin unless it matches the contract spending it.
     */
    script?: string;
    /**
     * Whether the operator swept the coin's batch, as {@link ArkadeContract.getUtxos} reports it. A
     * swept coin can't be spent offchain, so `.from()` refuses it; recover it into a batch instead.
     */
    isSwept?: boolean;
    /**
     * When a virtual coin's batch expires, as {@link ArkadeContract.getUtxos} reports it. From that
     * moment on, `.from()` refuses the coin. A coin without it, such as an onchain one, is never
     * refused for expiry; height-based expiry isn't checked, since that needs the chain tip.
     */
    expiresAt?: Date;
    /**
     * Assets the coin carries, as {@link ArkadeContract.getUtxos} reports them. arkd refuses an
     * input whose assets the spend does not route, so `send()` needs a `.withAsset()` input or a
     * caller's asset packet for such a coin, and selection without `.from()` skips it otherwise.
     */
    assets?: readonly Asset[];
    /**
     * Raw bytes of the ark tx that created this VTXO, attached as its input's PrevArkTx. Overrides
     * the indexer-resolved value; supply it when the tx isn't indexable yet (a recursive covenant
     * spending an ark tx the caller just built).
     */
    sourceTx?: Uint8Array;
}

/**
 * A contract function bound to its call arguments, from `contract.unlock.<name>(...args)`.
 * Pass it to {@link ArkadeTransactionBuilder.from} to spend coins through that function.
 */
export interface ArkadeUnlocker {
    // `<any>`: a concrete `P` would not assign here.
    readonly contract: ArkadeContract<any>;
    readonly fn: CompiledProgramFunction;
    /** Bound call inputs, by the segment whose witness names them. */
    readonly args: Readonly<Record<WitnessSegment, Record<string, ArkadeArgValue>>>;
}

/**
 * An asset-group transfer attached to a spend: which inputs supply the asset and
 * which outputs receive it. Encoded into the asset Packet alongside the emulator
 * packet in the same OP_RETURN extension.
 */
export interface AssetSpec {
    /** The asset id — serialized hex string or raw bytes. */
    assetId: string | Uint8Array;
    /** Inputs supplying the asset (by transaction input index). */
    inputs: { vin: number; amount: bigint | number }[];
    /** Outputs receiving the asset (by transaction output index). */
    outputs: { vout: number; amount: bigint | number }[];
    /** Optional metadata key/value entries. */
    metadata?: { key: Uint8Array; value: Uint8Array }[];
}

/** Result of a successful spend. */
export interface ArkadeSpendResult {
    txid: string;
    signedArkTx: string;
    signedCheckpointTxs: string[];
}

/** The callable spending paths of a contract. */
export type CallableFunctions = Record<string, (args?: LooseCallArgs) => ArkadeTransactionBuilder>;

// --- Arkade client ---------------------------------------------------------

/** What {@link Arkade} needs from the operator; see {@link ArkadeConnectOptions.arkade}. */
export type PartialOperatorProvider = Pick<OperatorProvider, "getInfo"> &
    Partial<SubmitProvider & Pick<OperatorProvider, "cosignOnchainTx">>;

/** @deprecated Use {@link PartialOperatorProvider}. */
export type ArkadeServerProvider = PartialOperatorProvider;

/** Fields shared by both forms of {@link ArkadeConnectOptions}. */
interface ArkadeConnectCommonOptions {
    /** Onchain provider for onchain spends; defaults to the service's when `service` is used. */
    onchain?: Pick<OnchainProvider, "getRawTransaction" | "broadcastTransaction">;
    /** Signer for paths that require a user signature; optional for watch-only. */
    identity?: Identity;
    /**
     * Network for address derivation. Defaults to the network the operator
     * reports on `getInfo` — or the SDK default when the operator names none.
     */
    network?: Network;
    /**
     * Emulator key for the Arkade Script of new contracts (33-byte compressed hex), instead of
     * the operator's `signerPubkey`.
     */
    emulatorPubkey?: string;
    /**
     * The wallet's contract manager (`wallet.getContractManager()`). Enables
     * {@link ArkadeContract.register} and {@link ArkadeContract.on}, and makes
     * {@link ArkadeContract.getUtxos} read repository-backed state for registered contracts
     * instead of the indexer. Never disposed by {@link Arkade.dispose}.
     */
    contractManager?: IContractManager;
    /** For pure-tapscript spends; a client built for a wallet passes `wallet.oneShotSubmit`.
     * @see WalletConfig.oneShotSubmit */
    oneShotSubmit?: boolean;
}

/**
 * The one-liner form: name the deployment, and `connect` resolves the providers (and, for
 * `{ network: "bitcoin" }`, the emulator).
 */
export interface ArkadeConnectServiceOptions extends ArkadeConnectCommonOptions {
    service: OperatorConfig;
    /**
     * Persist contracts here. The client builds and owns a contract manager over it (with an
     * in-memory VTXO store), enabling {@link ArkadeContract.register} and
     * {@link ArkadeContract.on}; {@link Arkade.dispose} stops it. Exclusive with
     * `contractManager`. Deliberately narrower than the wallet's `StorageConfig`.
     */
    storage?: { contractRepository: ContractRepository };
    arkade?: never;
    emulator?: never;
    indexer?: never;
}

/** The provider form: hand over providers you already hold (e.g. a wallet's). */
export interface ArkadeConnectProviderOptions extends ArkadeConnectCommonOptions {
    /**
     * The operator provider. Only `getInfo` is required (enough to derive, register and
     * inspect contracts); without `submitTx`/`finalizeTx`, `.send()` throws. So a caller already
     * holding `wallet.getOperatorInfo()` can connect without a second `/v1/info` round-trip.
     */
    arkade: PartialOperatorProvider;
    /**
     * The co-signing (introspector/emulator) service. Required only for functions with an
     * `arkadeScript` (covenant paths).
     */
    emulator?: EmulatorProvider;
    /**
     * Indexer — enables `getUtxos`/`getBalance` and coin auto-selection, and
     * resolves the previous ark txs a covenant spend must carry (see
     * {@link attachPrevArkTxs}). Required for covenant spends.
     */
    indexer?: Pick<IndexerProvider, "getVtxos" | "getVirtualTxs">;
    service?: never;
    storage?: never;
}

/** Options for {@link Arkade.connect}: `service` and `arkade` are exclusive. */
export type ArkadeConnectOptions = ArkadeConnectServiceOptions | ArkadeConnectProviderOptions;

/** Event types {@link ArkadeContract.on} reports. */
export type ArkadeContractEventType = "vtxo_received" | "vtxo_spent" | "connection_reset";

/** The event an {@link ArkadeContract.on} handle of type `T` receives. */
export type ArkadeContractEvent<T extends ArkadeContractEventType = ArkadeContractEventType> =
    T extends "connection_reset"
        ? Extract<ContractEvent, { type: "connection_reset" }>
        : Extract<ContractVtxoEvent, { type: T }>;

/** Returned by {@link ArkadeContract.on}. */
export interface ArkadeContractSubscription {
    /** Stop delivery to this handle. Idempotent. */
    off(): void;
}

type EventHandle = {
    type: ArkadeContractEventType;
    callback: (event: ArkadeContractEvent) => void | Promise<void>;
};

export function validateEmulatorPubkey(key: string): string {
    if (!/^0[23][0-9a-f]{64}$/.test(key)) {
        throw new Error(
            `Emulator pubkey override must be 33-byte compressed secp256k1 hex ` +
                `(66 lowercase chars, 02/03 prefix), got ${JSON.stringify(key)}.`,
        );
    }
    return key;
}

/**
 * A connected Arkade client holding the providers and resolved network constants (operator key,
 * co-signer key, checkpoint closure), so creating contracts is synchronous.
 */
export class Arkade {
    readonly arkProvider: PartialOperatorProvider;
    readonly onchain?: Pick<OnchainProvider, "getRawTransaction" | "broadcastTransaction">;
    /** Needed only to spend contracts whose `emulatorKey` the operator does not hold. */
    readonly emulator: EmulatorProvider | undefined;
    readonly network: Network;
    /** The operator's signer key (x-only), from the operator's info. */
    readonly operatorKey: Uint8Array;
    /** Bare protocol delay (blocks below 512, seconds otherwise), resolved only when needed. */
    readonly operatorExitDelay?: bigint;
    /**
     * Emulator key for new contracts' Arkade Script: `emulatorPubkey`, else the operator's
     * `signerPubkey`. Never read from the emulator's own report.
     */
    readonly emulatorKey: Uint8Array;
    /** Every signer key the operator advertises, current and deprecated, as x-only hex. */
    readonly operatorKeys: ReadonlySet<string>;
    readonly checkpoint: CSVMultisigTapscript.Type;
    readonly indexer?: Pick<IndexerProvider, "getVtxos" | "getVirtualTxs">;
    readonly identity?: Identity;
    /** The signing identity's x-only public key, resolved at connect — identifies which inputs the wallet signs. */
    readonly userKey?: Uint8Array;
    /** The contract manager, when contract persistence is wired up (passed in or owned). */
    readonly contractManager?: IContractManager;
    readonly oneShotSubmit?: boolean;
    /** Whether {@link connect} built {@link contractManager}, so {@link dispose} must stop it. */
    private readonly ownsContractManager: boolean;
    /** {@link ArkadeContract.on} handles by contract script (hex). */
    private readonly handles = new Map<string, Set<EventHandle>>();
    /** The single `onContractEvent` subscription fanning out to {@link handles}. */
    private unsubscribeEvents?: () => void;
    private disposed = false;

    private constructor(fields: {
        arkProvider: PartialOperatorProvider;
        onchain?: Pick<OnchainProvider, "getRawTransaction" | "broadcastTransaction">;
        emulator: EmulatorProvider | undefined;
        network: Network;
        operatorKey: Uint8Array;
        operatorExitDelay?: bigint;
        emulatorKey: Uint8Array;
        operatorKeys: ReadonlySet<string>;
        checkpoint: CSVMultisigTapscript.Type;
        indexer?: Pick<IndexerProvider, "getVtxos" | "getVirtualTxs">;
        identity?: Identity;
        userKey?: Uint8Array;
        contractManager?: IContractManager;
        oneShotSubmit?: boolean;
        ownsContractManager?: boolean;
    }) {
        this.arkProvider = fields.arkProvider;
        this.onchain = fields.onchain;
        this.emulator = fields.emulator;
        this.network = fields.network;
        this.operatorKey = fields.operatorKey;
        this.operatorExitDelay = fields.operatorExitDelay;
        this.emulatorKey = fields.emulatorKey;
        this.operatorKeys = fields.operatorKeys;
        this.checkpoint = fields.checkpoint;
        this.indexer = fields.indexer;
        this.identity = fields.identity;
        this.userKey = fields.userKey;
        this.contractManager = fields.contractManager;
        this.oneShotSubmit = fields.oneShotSubmit;
        this.ownsContractManager = fields.ownsContractManager ?? false;
    }

    /** @deprecated Use {@link Arkade.operatorKey}. */
    get serverKey(): Uint8Array {
        return this.operatorKey;
    }

    /** @deprecated Use {@link Arkade.operatorExitDelay}. */
    get serverExitDelay(): bigint | undefined {
        return this.operatorExitDelay;
    }

    /**
     * Whether `emulatorKey` is one of the operator's signer keys, current or deprecated, so the
     * operator itself runs Arkade Script for contracts built on it.
     */
    isOperatorKey(emulatorKey: Uint8Array | undefined): boolean {
        return (
            emulatorKey !== undefined &&
            this.operatorKeys.has(toXOnlySignerHex(hex.encode(emulatorKey)))
        );
    }

    /**
     * Which co-signer runs `fn`'s Arkade Script: the operator when the leaf names a key it holds,
     * tweaked by that script, else the emulator. `"none"` without Arkade Script.
     * @throws If the leaf needs both co-signers, or is invalid, so callers stop before submitting.
     */
    cosignRoute(
        contract: Pick<ArkadeContract, "keys">,
        fn: Pick<CompiledProgramFunction, "name" | "def" | "arkadeScript" | "leafScript">,
    ): "none" | "operator" | "emulator" {
        const script = fn.arkadeScript;
        if (!script) return "none";
        const leafKeys: Uint8Array[] = decodeTapscript(fn.leafScript).params.pubkeys;
        const operatorTweaked = [...this.operatorKeys].some((key) => {
            const tweaked = computeArkadeScriptPublicKey(hex.decode(key), script);
            return leafKeys.some((leafKey) => equalBytes(leafKey, tweaked));
        });
        if (!operatorTweaked) return "emulator";
        if (fn.def.tapscript.emulator !== null && !this.isOperatorKey(contract.keys.emulatorKey)) {
            throw new Error(
                `${fn.name}: the leaf needs the operator's and the emulator's co-signatures, and no submit path collects both`,
            );
        }
        return "operator";
    }

    /**
     * Connect and resolve the operator key, checkpoint closure and emulator key.
     *
     * @example
     * ```typescript
     * const arkade = await Arkade.connect({
     *     service: { network: "bitcoin" },
     *     identity,
     *     storage: { contractRepository },
     * });
     * ```
     */
    static async connect(opts: ArkadeConnectOptions): Promise<Arkade> {
        if (opts.storage && opts.contractManager) {
            throw new Error(
                "Arkade.connect: pass either `storage` or `contractManager`, not both — `storage` builds a second manager over another repository",
            );
        }

        let arkProvider: PartialOperatorProvider;
        let emulator: EmulatorProvider | undefined;
        let indexer: Pick<IndexerProvider, "getVtxos" | "getVirtualTxs"> | undefined;
        let info: OperatorInfo;
        let resolved: ResolvedOperator | undefined;
        if (opts.service) {
            resolved = await resolveOperator(opts.service);
            ({ arkProvider, emulator, info } = resolved);
            indexer = resolved.indexerProvider;
        } else {
            arkProvider = opts.arkade;
            emulator = opts.emulator;
            indexer = opts.indexer;
            info = await opts.arkade.getInfo();
        }

        const operatorKey = toXOnly(hex.decode(info.signerPubkey), "operator signer key");
        // The network the operator reports, so a test network doesn't yield mainnet addresses.
        const network =
            opts.network ??
            (Object.hasOwn(networks, info.network)
                ? getNetwork(info.network as NetworkName)
                : DEFAULT_NETWORK);
        const checkpoint = assertValidServerUnrollScript(
            info.checkpointTapscript,
            network,
            info.forfeitPubkey ? toXOnly(hex.decode(info.forfeitPubkey), "forfeit key") : undefined,
        );

        // A caller-supplied provider may predate `deprecatedSigners`. Keys past their cutoff stay:
        // the operator no longer signs with them, but neither does the emulator, so routing one to
        // the operator only changes whose refusal the caller sees.
        const operatorKeys = new Set(
            [info.signerPubkey, ...(info.deprecatedSigners ?? []).map((s) => s.pubkey)]
                .filter(Boolean)
                .map(toXOnlySignerHex),
        );
        const emulatorKey = hex.decode(
            opts.emulatorPubkey === undefined
                ? info.signerPubkey
                : validateEmulatorPubkey(opts.emulatorPubkey),
        );

        // Up-front so contract instantiation stays synchronous.
        let userKey: Uint8Array | undefined;
        if (opts.identity) {
            userKey = toXOnly(await opts.identity.xOnlyPublicKey(), "identity key");
        }

        let contractManager = opts.contractManager;
        let ownsContractManager = false;
        if (resolved && opts.storage) {
            const { onchainProvider } = resolved;
            contractManager = await ContractManager.create({
                indexerProvider: resolved.indexerProvider,
                contractRepository: opts.storage.contractRepository,
                // Mandatory, and session-scoped: VTXOs are re-read from the indexer on reconnect.
                walletRepository: new InMemoryWalletRepository(),
                // Parity with the wallet-owned manager: without it every height-typed CLTV reads
                // as unsatisfied. @see ContractManagerConfig.chainTip
                chainTip: async () => {
                    const { height, time } = await onchainProvider.getChainTip();
                    return { height, time };
                },
            });
            ownsContractManager = true;
        }

        return new Arkade({
            arkProvider,
            onchain: opts.onchain ?? resolved?.onchainProvider,
            emulator,
            network,
            operatorKey,
            operatorExitDelay: info.unilateralExitDelay,
            emulatorKey,
            operatorKeys,
            checkpoint,
            indexer,
            identity: opts.identity,
            userKey,
            contractManager,
            ownsContractManager,
            oneShotSubmit: opts.oneShotSubmit,
        });
    }

    /**
     * Stop event delivery to every {@link ArkadeContract.on} handle and, when {@link connect}
     * built the contract manager (`storage`), dispose it. A caller-passed manager keeps running.
     */
    dispose(): void {
        this.disposed = true;
        this.unsubscribeEvents?.();
        this.unsubscribeEvents = undefined;
        this.handles.clear();
        if (this.ownsContractManager) this.contractManager?.dispose();
    }

    /**
     * @internal Add a handle for `script`, subscribing to the manager on first use; the last
     * handle's `off()` releases the subscription.
     */
    addEventHandle(manager: IContractManager, script: string, handle: EventHandle): () => void {
        if (this.disposed) throw new Error("ArkadeContract.on: the Arkade client is disposed");
        let set = this.handles.get(script);
        if (!set) {
            set = new Set();
            this.handles.set(script, set);
        }
        set.add(handle);
        if (!this.unsubscribeEvents) {
            this.unsubscribeEvents = manager.onContractEvent((event) => this.dispatch(event));
        }
        return () => {
            const current = this.handles.get(script);
            if (!current) return;
            current.delete(handle);
            if (current.size === 0) this.handles.delete(script);
            if (this.handles.size === 0) {
                this.unsubscribeEvents?.();
                this.unsubscribeEvents = undefined;
            }
        };
    }

    private dispatch(event: ContractEvent): void {
        let targets: EventHandle[];
        if (event.type === "connection_reset") {
            targets = [...this.handles.values()]
                .flatMap((set) => [...set])
                .filter((h) => h.type === "connection_reset");
        } else if (isContractVtxoEvent(event)) {
            targets = [...(this.handles.get(event.contractScript) ?? [])].filter(
                (h) => h.type === event.type,
            );
        } else {
            return; // watch-only activity: not a registered contract
        }
        const report = (error: unknown) =>
            console.error("Error in ArkadeContract event handler:", error);
        // Isolated: a throwing or rejecting handler can't starve its siblings.
        for (const handle of targets) {
            try {
                Promise.resolve(handle.callback(event)).catch(report);
            } catch (error) {
                report(error);
            }
        }
    }

    /**
     * Instantiate a contract from a program and its constructor arguments. `const` inference keeps
     * the program's literal type, so `functions` is strongly typed.
     *
     * Declared `operatorKey`/`user` params default to the client's keys. Compiler
     * artifacts reserve the operator key and exit delay to the connected operator,
     * and the witness program of each contract they instantiate to the derived one
     * (see {@link ArkadeContract}'s constructor). A program built by SDK 0.5.15 or earlier
     * declares `server` and `SERVER_EXIT_DELAY`, and `args` may pass either name.
     * Struct and array params are passed whole by name (see {@link ArkadeNestedValue}).
     * When the emulator key is the operator's own, a function that names the operator key beside
     * the emulator key names the operator key only tweaked by its Arkade Script instead.
     * The result's `program` is that rewritten one, which `register()` stores.
     */
    contract<const P extends Program>(
        program: P,
        args: Record<string, ArkadeNestedValue> = {},
    ): ArkadeContract<P> {
        args = withDeclaredParamNames(program, args);
        const declared = (program.params ?? []).map((p) => p.name);
        const operatorKey = declaredParamName(program, "operatorKey");
        if (operatorKey && args[operatorKey] === undefined) {
            args = { ...args, [operatorKey]: this.operatorKey };
        }
        if (declared.includes("user") && args.user === undefined && this.userKey) {
            args = { ...args, user: this.userKey };
        }
        const exitDelay = declaredParamName(program, "OPERATOR_EXIT_DELAY");
        if (exitDelay) {
            const sequence = exitDelaySequence(this.operatorExitDelay);
            const passed = args[exitDelay];
            if (passed !== undefined && passed !== sequence && passed !== Number(sequence)) {
                throw new Error(
                    `compiler artifact: reserved ${exitDelay} must match the connected operator`,
                );
            }
            args = { ...args, [exitDelay]: sequence };
        }
        const keys = { operatorKey: this.operatorKey, emulatorKey: this.emulatorKey };
        // Only creation rewrites; a restore compiles the stored program, keeping its address.
        const contract = new ArkadeContract(
            this,
            rewriteInstantiatedToTweakedOperatorKey(program, keys),
            args,
        );
        // Throws for a leaf no spend can serve, before the contract is funded.
        for (const fn of contract.vtxoScript.compiled) this.cosignRoute(contract, fn);
        assertOperatorKeyTweakLimit(contract.vtxoScript);
        // A covenant above funds a child's address unchecked, so children pass the same checks.
        for (const { name, script } of linkedContracts.get(contract)!) {
            for (const fn of script.compiled) {
                this.cosignRoute(contract, { ...fn, name: `${name}.${fn.name}` });
            }
            assertOperatorKeyTweakLimit(script, name);
        }
        return contract;
    }

    /**
     * Start a spend with no function of its own: each `.from(coins, contract.unlock.<name>(...))`
     * names the function its coins are spent through.
     */
    transaction(): ArkadeTransactionBuilder {
        return new ArkadeTransactionBuilder(this);
    }
}

// --- Contract --------------------------------------------------------------

/** The contracts each {@link ArkadeContract} instantiates, for the creation checks. */
const linkedContracts = new WeakMap<ArkadeContract<any>, LinkedContract[]>();

/** A resolved, instantiated Arkade contract. */
export class ArkadeContract<P extends Program = Program> {
    /** The compiled taproot tree of spending-path leaves. */
    readonly vtxoScript: ArkadeProgramScript;
    /** Encoded taproot tree (shared spend context for every path). */
    readonly tapTree: Uint8Array;
    /** The signer keys the program was compiled against. */
    readonly keys: ProgramKeys;
    /** Spending paths in declaration order. */
    private readonly compiled: CompiledProgramFunction[];
    /** Constructor bindings by flattened name (`owners.0.key`), as persisted. */
    readonly args: Record<string, ArkadeParamValue>;

    /**
     * Compile `program` with `args` against `keys` (the client's by default). Each contract a
     * compiler artifact instantiates is bound to its witness program, derived with `keys` and the
     * client's exit delay; a value passed for it by hand must match.
     */
    constructor(
        readonly client: Arkade,
        readonly program: P,
        args: Record<string, ArkadeNestedValue> = {},
        keys?: ProgramKeys | LegacyProgramKeys,
    ) {
        this.args = Object.create(null);
        for (const [name, value] of Object.entries(withDeclaredParamNames(program, args))) {
            flattenValue(name, value, this.args);
        }
        this.keys = toProgramKeys(
            keys ?? {
                operatorKey: client.operatorKey,
                userKey: client.userKey,
                emulatorKey: client.emulatorKey,
            },
        );
        linkedContracts.set(
            this,
            instantiate(program, this.args, this.keys, client.operatorExitDelay),
        );
        this.vtxoScript = new ArkadeProgramScript(program, this.args, this.keys);
        this.tapTree = this.vtxoScript.encode();
        this.compiled = this.vtxoScript.compiled;
    }

    /**
     * Rebuild a callable contract from a persisted `"arkade"` row. Compiles with the stored keys,
     * not the client's current ones, so script and address survive a rotation of the operator's signer.
     */
    static fromContract(client: Arkade, contract: Contract): ArkadeContract {
        if (contract.type !== "arkade") {
            throw new Error(
                `ArkadeContract.fromContract: expected contract type 'arkade', got '${contract.type}'`,
            );
        }
        const typed = deserializeArkadeContractParams(contract.params);
        return new ArkadeContract(client, typed.program, typed.args, {
            operatorKey: typed.operatorKey,
            userKey: typed.userKey,
            emulatorKey: typed.emulatorKey,
        });
    }

    /** Resolve the {@link TapLeafScript} for a spending path by its index. */
    leafScript(index: number): TapLeafScript {
        const fn = this.compiled[index];
        if (!fn) throw new Error(`leaf index ${index} out of range`);
        return fn.tapLeafScript;
    }

    /** Arkade funding address. */
    get address(): string {
        return this.vtxoScript.address(this.client.network.hrp, this.keys.operatorKey).encode();
    }

    /** Taproot output script. */
    get pkScript(): Uint8Array {
        return this.vtxoScript.pkScript;
    }

    /**
     * Callable spending paths: `functions.<name>({ tapscript: [...], arkadeScript: [...] })`
     * (see {@link ContractFunctions}).
     */
    get functions(): ContractFunctions<P> {
        const out: CallableFunctions = Object.create(null);
        for (const fn of this.compiled) {
            out[fn.name] = (...callArgs: unknown[]) =>
                new ArkadeTransactionBuilder(this.client, {
                    contract: this,
                    fn,
                    args: bindCall(fn, callArgs),
                });
        }
        return out as unknown as ContractFunctions<P>;
    }

    /** Spending paths bound to their arguments, for `.from(coins, contract.unlock.<name>(...))`. */
    get unlock(): ContractUnlockers<P> {
        const out: Record<string, (...args: unknown[]) => ArkadeUnlocker> = Object.create(null);
        for (const fn of this.compiled) {
            out[fn.name] = (...callArgs: unknown[]) => ({
                contract: this,
                fn,
                args: bindCall(fn, callArgs),
            });
        }
        return out as unknown as ContractUnlockers<P>;
    }

    /**
     * The `createContract` payload (serialized program, args, keys, script, address), for
     * registering through a manager the client does not hold.
     */
    toContractParams(): {
        type: string;
        params: Record<string, string>;
        script: string;
        address: string;
    } {
        return {
            type: "arkade",
            params: serializeArkadeContractParams({
                program: this.program,
                args: this.args,
                operatorKey: this.keys.operatorKey,
                userKey: this.keys.userKey,
                emulatorKey: this.keys.emulatorKey,
            }),
            script: hex.encode(this.pkScript),
            address: this.address,
        };
    }

    /**
     * Persist this contract through the wallet's {@link IContractManager} (stored, watched,
     * counted in balances, re-derivable via the `"arkade"` handler). Idempotent per script.
     */
    async register(options?: {
        label?: string;
        metadata?: Record<string, unknown>;
    }): Promise<Contract> {
        const manager = this.requireManager("register");
        return manager.createContract({
            ...this.toContractParams(),
            label: options?.label,
            metadata: options?.metadata,
        });
    }

    /**
     * Report this contract's activity: `vtxo_received`/`vtxo_spent` for its script, and
     * `connection_reset` when the manager's event stream reconnects. Registers the contract
     * (idempotent) so it is persisted and watched; requires a contract manager (`storage` or
     * `contractManager` on {@link Arkade.connect}).
     *
     * Activity is reported from subscription on — coins that predate it are not replayed. After
     * subscribing, and on every `connection_reset` (the manager re-syncs silently), read stored
     * state with {@link getVtxos}.
     *
     * @example
     * ```typescript
     * const spent = await htlc.on("vtxo_spent", (e) => console.log(e.vtxos));
     * const reset = await htlc.on("connection_reset", async () => reconcile(await htlc.getVtxos()));
     * spent.off();
     * ```
     */
    async on<T extends ArkadeContractEventType>(
        type: T,
        callback: (event: ArkadeContractEvent<T>) => void | Promise<void>,
    ): Promise<ArkadeContractSubscription> {
        const manager = this.requireManager("on");
        // Before registering: the watcher may emit during `register()`, and a handle added after
        // it would miss that.
        const off = this.client.addEventHandle(manager, hex.encode(this.pkScript), {
            type,
            callback: callback as EventHandle["callback"],
        });
        try {
            await this.register();
        } catch (error) {
            off();
            throw error;
        }
        return { off };
    }

    /**
     * Every stored VTXO of this contract, spent ones included (`getUtxos` hides those), as the
     * contract manager last synced them. The recovery read for {@link on}. Empty when the
     * contract is not registered.
     */
    async getVtxos(): Promise<ExtendedContractVtxo[]> {
        const manager = this.requireManager("getVtxos");
        const [withVtxos] = await manager.getContractsWithVtxos({
            script: hex.encode(this.pkScript),
        });
        return withVtxos?.vtxos ?? [];
    }

    private requireManager(method: string): IContractManager {
        const manager = this.client.contractManager;
        if (!manager) {
            throw new Error(
                `ArkadeContract.${method} requires a contract manager on the Arkade client — pass \`storage\` or \`contractManager\` to Arkade.connect`,
            );
        }
        return manager;
    }

    /**
     * Spendable VTXOs locked by this contract: repository-backed when registered with a
     * `contractManager`, otherwise a direct indexer query. Both drop spent and unrolled outputs;
     * only the indexer branch (`spendableOnly`) also drops swept coins.
     */
    async getUtxos(): Promise<VirtualCoin[]> {
        const manager = this.client.contractManager;
        const scriptHex = hex.encode(this.pkScript);
        if (manager) {
            const [registered] = await manager.getContracts({ script: scriptHex });
            if (registered) {
                const [withVtxos] = await manager.getContractsWithVtxos({ script: scriptHex });
                // Not `canSpendOffchain`: that would also drop swept coins, which this returns.
                return (withVtxos?.vtxos ?? []).filter((v) => !isVtxoSpent(v) && !v.isUnrolled);
            }
        }
        if (!this.client.indexer) {
            throw new Error("ArkadeContract.getUtxos: an indexer is required");
        }
        const { vtxos } = await getNormalizedVtxos(this.client.indexer, {
            scripts: [scriptHex],
            spendableOnly: true,
        });
        // Re-checked locally: the operator's `spendableOnly` is not a fact to lean on.
        return vtxos.filter((v) => !isVtxoSpent(v) && !v.isUnrolled);
    }

    /** Total spendable balance (requires an indexer). */
    async getBalance(): Promise<bigint> {
        const utxos = await this.getUtxos();
        return utxos.reduce((sum, u) => sum + BigInt(u.value), 0n);
    }
}

// --- Transaction builder ---------------------------------------------------

/**
 * Fluent builder for a single spend. Obtained from `contract.functions.<name>(...)`, or from
 * `ark.transaction()` with no function of its own; chain `.from()`/`.to()` then `.send()`
 * (broadcast) or `.build()` (assemble only).
 */
export class ArkadeTransactionBuilder {
    private readonly outputs: TransactionOutput[] = [];
    private readonly fundingCoins: ArkTxInput[] = [];
    private readonly assetSpecs: AssetSpec[] = [];
    private readonly extraPackets: ExtensionPacket[] = [];
    private readonly inputs: ContractInput[] = [];
    private changeScript?: Uint8Array;
    private feeSats?: bigint;
    private compressed = false;

    /** @internal */
    constructor(
        private readonly client: Arkade,
        private readonly unlocker?: ArkadeUnlocker,
    ) {}

    /**
     * Spend coins through this builder's function, or through `unlocker`
     * (`other.unlock.<name>(...args)`, same client), which `ark.transaction()` requires. Calls add
     * up; contract coins come first, in call order, then `.fund()` inputs.
     *
     * Every coin's script sees the same outputs: "output 0 pays X" passes once for all of them.
     * For one payment per coin, the contract must check `INSPECTNUMINPUTS` or `PUSHCURRENTINPUTINDEX`.
     */
    from(coins: Utxo | Utxo[], unlocker: ArkadeUnlocker | undefined = this.unlocker): this {
        const list = Array.isArray(coins) ? coins : [coins];
        if (list.length === 0) throw new Error("from(): no coins given");
        if (!unlocker) {
            throw new Error("from(): name the function to spend through: contract.unlock.<name>()");
        }
        const { contract, fn } = unlocker;
        if (contract.client !== this.client) {
            throw new Error(`from(): ${fn.name} belongs to a contract on another Arkade client`);
        }
        const script = hex.encode(contract.pkScript);
        const taken = new Set(this.inputs.map(({ coin: c }) => `${c.txid}:${c.vout}`));
        const now = Date.now();
        for (const coin of list) {
            const outpoint = `${coin.txid}:${coin.vout}`;
            if (coin.script && coin.script !== script) {
                throw new Error(
                    `from(): coin ${outpoint} is not locked by the contract of ${fn.name}`,
                );
            }
            if (taken.has(outpoint))
                throw new Error(`from(): coin ${outpoint} is already an input`);
            const reason = unspendable(coin, now);
            if (reason) {
                throw new Error(
                    `from(): coin ${outpoint} ${reason}; recover it into a batch instead`,
                );
            }
            taken.add(outpoint);
        }
        this.inputs.push(...list.map((coin) => ({ coin, unlocker })));
        return this;
    }

    /**
     * Add extra inputs the caller funds (e.g. a taker's own coins in a swap).
     * These come after the contract coins and are signed with the client identity.
     */
    fund(coins: ArkTxInput[]): this {
        this.fundingCoins.push(...coins);
        return this;
    }

    /** Transfer an asset group: which inputs supply it and which outputs receive it. */
    withAsset(spec: AssetSpec): this {
        this.assetSpecs.push(spec);
        return this;
    }

    /** Add an extension packet; reusing the asset or emulator packet's type fails at build. */
    withPacket(packet: ExtensionPacket): this {
        this.extraPackets.push(packet);
        return this;
    }

    /** Send the arkade script compressed (packet type 6). Needs an emulator that accepts it. */
    compressScript(): this {
        this.compressed = true;
        return this;
    }

    /** Destination for any surplus (inputs − outputs). Required when the spend is not exact. */
    change(script: Uint8Array): this {
        this.changeScript = script;
        return this;
    }

    /** Onchain only: the fee taken out of the surplus; without `.change()` it must equal the surplus. */
    onchainFee(sats: bigint): this {
        this.feeSats = sats;
        return this;
    }

    /** Add an output — `(script, amount)` or a list of outputs. */
    to(script: Uint8Array, amount: bigint): this;
    to(outputs: TransactionOutput[]): this;
    to(scriptOrOutputs: Uint8Array | TransactionOutput[], amount?: bigint): this {
        if (Array.isArray(scriptOrOutputs)) {
            for (const [i, out] of scriptOrOutputs.entries()) {
                // scure's `amount` is optional; a missing one would silently skew the balance math.
                if (out.amount === undefined) {
                    throw new Error(`to(outputs): output ${i} is missing an amount`);
                }
            }
            this.outputs.push(...scriptOrOutputs);
        } else {
            if (amount === undefined) throw new Error("to(script, amount): amount is required");
            this.outputs.push({ script: scriptOrOutputs, amount });
        }
        return this;
    }

    /** Assemble the unsigned ark transaction and its checkpoints. */
    async build(): Promise<{ arkTx: Transaction; checkpoints: Transaction[] }> {
        const { arkTx, checkpoints } = await this.assemble();
        return { arkTx, checkpoints };
    }

    private async assemble(): Promise<{
        arkTx: Transaction;
        checkpoints: Transaction[];
        inputs: ContractInput[];
    }> {
        for (const { fn } of this.unlockers()) {
            if (fn.def.tapscript.csv) {
                throw new Error(
                    `${fn.name}: CSV leaves require an aged onchain output; the offchain builder creates fresh checkpoints — use the wallet's unilateral exit flow`,
                );
            }
        }
        if (this.outputs.length === 0) {
            throw new Error("ArkadeTransactionBuilder: at least one output is required");
        }
        const outputsSum = this.outputs.reduce((s, o) => s + (o.amount ?? 0n), 0n);
        let inputs: ContractInput[] = [...this.inputs];
        if (inputs.length === 0) {
            if (!this.unlocker) {
                throw new Error(
                    "ArkadeTransactionBuilder: add coins with .from(coins, contract.unlock.<name>())",
                );
            }
            inputs = [
                { coin: await this.selectCoin(this.unlocker, outputsSum), unlocker: this.unlocker },
            ];
        }
        const coinsSum = inputs.reduce((s, { coin }) => s + BigInt(coin.value), 0n);

        // Inputs must equal outputs; change takes any surplus (copy keeps `build()` idempotent).
        const outputs = [...this.outputs];
        const fundingSum = this.fundingCoins.reduce((s, f) => s + BigInt(f.value), 0n);
        const surplus = coinsSum + fundingSum - outputsSum;
        if (surplus < 0n) {
            throw new Error(
                `ArkadeTransactionBuilder: insufficient inputs — outputs ${outputsSum} exceed inputs ${coinsSum + fundingSum}`,
            );
        }
        if (surplus > 0n) {
            if (!this.changeScript) {
                throw new Error(
                    `ArkadeTransactionBuilder: ${surplus} sats surplus with no change output — call .change(script)`,
                );
            }
            outputs.push({ script: this.changeScript, amount: surplus });
        }

        const { arkTx, checkpoints } = buildOffchainTx(
            [
                ...inputs.map(({ coin, unlocker }) => ({
                    txid: coin.txid,
                    vout: coin.vout,
                    value: coin.value,
                    tapLeafScript: unlocker.fn.tapLeafScript,
                    tapTree: unlocker.contract.tapTree,
                    operatorKeyTweaks: unlocker.contract.vtxoScript.operatorKeyTweaks(unlocker.fn),
                })),
                ...this.fundingCoins,
            ],
            outputs,
            this.client.checkpoint,
        );

        // Set first: the resolver below skips inputs already carrying the field (the emulator
        // refuses an input bearing two).
        inputs.forEach(({ coin }, i) => {
            if (coin.sourceTx) setArkPsbtField(arkTx, i, PrevArkTxField, coin.sourceTx);
        });

        // Emulator v0.0.7+ requires PrevArkTx on every input. Ark input i spends checkpoint i,
        // which spends inputs[i], so carry the coin's own creating tx, not the checkpoint.
        // arkd-direct spends stay byte-identical.
        if (inputs.some(({ unlocker }) => unlocker.fn.arkadeScript)) {
            const indexer = this.client.indexer;
            if (!indexer) {
                throw new PrevTxUnavailableError(
                    "covenant spends require an `indexer` on the Arkade client to resolve the previous ark tx of each input",
                );
            }
            await attachPrevArkTxs(
                arkTx,
                [...inputs.map(({ coin }) => coin), ...this.fundingCoins].map((c) => c.txid),
                indexer,
            );
        }

        inputs.forEach(({ unlocker }, i) => {
            const condition = (unlocker.fn.def.tapscript.witness ?? []).map((w) =>
                witnessBytes(unlocker, "tapscript", w),
            );
            if (condition.length === 0) return;
            setArkPsbtField(arkTx, i, ConditionWitness, condition);
            setArkPsbtField(checkpoints[i], 0, ConditionWitness, condition);
        });

        // Asset (type 0), emulator (type 1), then caller packets, in one OP_RETURN extension.
        const packets: ExtensionPacket[] = [];
        if (this.assetSpecs.length > 0) {
            packets.push(this.buildAssetPacket());
        }
        const entries = inputs.flatMap(({ unlocker }, vin) => {
            const { arkadeScript, def } = unlocker.fn;
            if (!arkadeScript) return [];
            const stack = (def.arkadeScript?.witness ?? []).map((w) =>
                witnessBytes(unlocker, "arkadeScript", w),
            );
            return [{ vin, script: arkadeScript, witness: RawWitness.encode(stack) }];
        });
        if (entries.length > 0) {
            packets.push(EmulatorPacket.create(entries, this.compressed) as ExtensionPacket);
        }
        packets.push(...this.extraPackets);
        if (packets.length > 0) {
            attachExtension(arkTx, packets);
        }

        return { arkTx, checkpoints, inputs };
    }

    /** Assemble the unsigned onchain spend of a coin sitting at the contract address. */
    async buildOnchain(): Promise<Transaction> {
        if (this.fundingCoins.length > 0) throw new Error("fund() is not supported onchain");
        if (this.assetSpecs.length > 0 || this.extraPackets.length > 0) {
            throw new Error("withAsset() and withPacket() are not supported onchain");
        }
        if (this.outputs.length === 0) {
            throw new Error("ArkadeTransactionBuilder: at least one output is required");
        }
        const onchain = this.client.onchain;
        if (!onchain) {
            throw new Error("onchain spends require an `onchain` provider on the Arkade client");
        }
        if (this.inputs.length !== 1) {
            throw new Error("onchain spends take exactly one coin: call from(coin) once");
        }
        const { coin, unlocker } = this.inputs[0];
        const { contract, fn } = unlocker;
        if (this.client.cosignRoute(contract, fn) === "emulator" && this.operatorSigns(unlocker)) {
            throw new Error(
                "Emulator-cosigned onchain spends require a function without the operator key as a plain signer",
            );
        }
        const outputsSum = this.outputs.reduce((s, o) => s + (o.amount ?? 0n), 0n);
        const surplus = BigInt(coin.value) - outputsSum;
        if (surplus < 0n) throw new Error("ArkadeTransactionBuilder: insufficient input");
        const outputs = [...this.outputs];
        if (this.changeScript) {
            const fee = this.feeSats;
            if (fee === undefined) throw new Error("onchain .change() requires .onchainFee(sats)");
            if (fee > surplus) throw new Error(`onchainFee ${fee} exceeds surplus ${surplus}`);
            const changeAmount = surplus - fee;
            if (changeAmount < BigInt(CHILD_DUST_AMOUNT)) {
                throw new Error(`onchain change ${changeAmount} is below dust`);
            }
            outputs.push({ script: this.changeScript, amount: changeAmount });
        } else if (this.feeSats !== surplus) {
            throw new Error(
                `onchain surplus ${surplus} without .change() must equal .onchainFee() (got ${this.feeSats})`,
            );
        }
        const { sequence, lockTime } = this.leafTimelocks(fn);

        const tx = new Transaction({ version: 2, lockTime });
        tx.addInput({ txid: hex.decode(coin.txid), index: coin.vout, sequence });
        for (const o of outputs) tx.addOutput(o);

        const condition = (fn.def.tapscript.witness ?? []).map((w) =>
            witnessBytes(unlocker, "tapscript", w),
        );
        prepareOwnedInput(tx, {
            index: 0,
            coin: { value: coin.value, script: hex.encode(contract.pkScript) },
            path: {
                leaf: fn.tapLeafScript,
                extraWitness: condition,
                operatorKeyTweaks: contract.vtxoScript.operatorKeyTweaks(fn),
            },
            tapTree: contract.tapTree,
        });
        if (fn.arkadeScript) {
            const stack = (fn.def.arkadeScript?.witness ?? []).map((w) =>
                witnessBytes(unlocker, "arkadeScript", w),
            );
            attachExtension(tx, [
                EmulatorPacket.create(
                    [{ vin: 0, script: fn.arkadeScript, witness: RawWitness.encode(stack) }],
                    this.compressed,
                ) as ExtensionPacket,
            ]);
            await attachPrevoutTxs(tx, onchain);
        }
        return tx;
    }

    /** Build, cosign and broadcast the onchain spend; returns its txid. */
    async sendOnchain(): Promise<string> {
        const tx = await this.buildOnchain();
        const client = this.client;
        const unlocker = this.inputs[0].unlocker;
        const signed = await this.signArk(tx, this.userInputIndexes(this.inputs));
        return submitOnchainSpend(signed, this.operatorSigns(unlocker) ? new Set([0]) : new Set(), {
            arkProvider: client.arkProvider,
            emulator: client.emulator,
            viaOperator: client.cosignRoute(unlocker.contract, unlocker.fn) === "operator",
            onchainProvider: client.onchain!,
        });
    }

    private operatorSigns({ fn }: ArkadeUnlocker): boolean {
        const { operatorKey } = this.client;
        return fn.signerKeys.some((k) => equalBytes(k, operatorKey));
    }

    private leafTimelocks(fn: ArkadeUnlocker["fn"]): { sequence?: number; lockTime: number } {
        const tapscript = decodeTapscript(fn.leafScript);
        if (CLTVMultisigTapscript.is(tapscript)) {
            return {
                sequence: DEFAULT_SEQUENCE - 1,
                lockTime: Number(tapscript.params.absoluteTimelock),
            };
        }
        if (CSVMultisigTapscript.is(tapscript) || ConditionCSVMultisigTapscript.is(tapscript)) {
            return { sequence: timelockToSequence(tapscript.params.timelock), lockTime: 0 };
        }
        return { lockTime: 0 };
    }

    /** Build, submit and return the finalized transaction. */
    async send(): Promise<ArkadeSpendResult> {
        const client = this.client;
        const userKey = client.userKey;
        for (const { contract, fn } of this.unlockers()) {
            // Throws for a leaf needing both co-signers before anything is fetched.
            client.cosignRoute(contract, fn);
            const { operatorKey } = contract.keys;
            if (
                fn.def.tapscript.signers.some(
                    (signer, i) =>
                        typeof signer === "object" &&
                        "tweak" in signer &&
                        !isPlainOrTweakedOperatorKey(fn, operatorKey, fn.signerKeys[i]),
                )
            ) {
                throw new Error(
                    `${fn.name}: covenant-tweaked leaf signing is not supported by Identity; use a signer that supports the covenant tweak with build()`,
                );
            }
            if (
                fn.signerKeys.some(
                    (key) =>
                        !isPlainOrTweakedOperatorKey(fn, operatorKey, key) &&
                        (!userKey || !equalBytes(key, userKey)),
                )
            ) {
                throw new Error(
                    `${fn.name}: external leaf signatures are required; use build() and sign the PSBT with all required signers`,
                );
            }
        }
        const { arkTx, checkpoints, inputs } = await this.assemble();

        const userInputs = this.userInputIndexes(inputs);

        // The operator refuses an input it alone signed; a function with Arkade Script adds the
        // emulator's key.
        const operatorOnly = inputs.find(
            ({ unlocker }, i) => !unlocker.fn.arkadeScript && !userInputs.includes(i),
        );
        if (operatorOnly) {
            throw new Error(
                `${operatorOnly.unlocker.fn.name}: a function with no Arkade Script needs the user's signature, and this one has only the operator's`,
            );
        }
        // arkd refuses an input whose assets the spend does not route.
        inputs.forEach(({ coin }, vin) => {
            if (coin.assets?.length && !this.routesAssetsFrom(vin)) {
                throw new Error(
                    `coin ${coin.txid}:${coin.vout} carries assets; route them with .withAsset() from input ${vin}`,
                );
            }
        });

        const routed = (route: "operator" | "emulator") =>
            inputs.find(
                ({ unlocker }) => client.cosignRoute(unlocker.contract, unlocker.fn) === route,
            );
        const emulated = routed("emulator");
        if (emulated) {
            const operated = routed("operator");
            if (operated) {
                throw new Error(
                    `${emulated.unlocker.fn.name}, ${operated.unlocker.fn.name}: inputs that need the emulator and inputs the operator cosigns itself cannot share a transaction; spend them separately`,
                );
            }
            // Covenant path: the emulator runs the arkade script, adds the remaining
            // co-signatures (incl. the contract checkpoint) and finalizes with arkd.
            if (!client.emulator) {
                throw new Error(
                    `${emulated.unlocker.fn.name}: the operator does not hold this contract's emulator key, so the spend needs an \`emulator\` on the Arkade client`,
                );
            }
            return submitViaEmulator(client.emulator, { arkTx, checkpoints }, client.identity, {
                inputIndexes: userInputs,
            });
        }

        // Straight to the operator: no Arkade Script, or Arkade Script on a key the operator holds.
        const identity = client.identity;
        if (!identity && userInputs.length > 0) {
            throw new Error("a signing identity is required to sign the user's inputs");
        }
        const userCheckpoints = new Set(userInputs.map((i) => checkpoints[i].id));
        // Checked before anything is signed.
        const ark = client.arkProvider;
        if (!ark.submitTx || !ark.finalizeTx) {
            throw new Error(
                "broadcasting requires an `arkade` provider with `submitTx`/`finalizeTx` on the Arkade client",
            );
        }
        const res = await submitOffchainTx(
            ark as OffchainTxSubmitProvider,
            { arkTx, checkpoints },
            {
                signArkTx: async (tx) => ({ arkTx: await this.signArk(tx, userInputs) }),
                signCheckpoint: async (checkpoint) => {
                    if (!userCheckpoints.has(checkpoint.id)) return checkpoint;
                    if (!identity) {
                        throw new Error("a signing identity is required to sign the user's inputs");
                    }
                    return identity.sign(checkpoint, [0]);
                },
            },
            undefined,
            // A checkpoint the operator signs alone stays two-step: no client signature
            // selects one-shot.
            {
                oneShot:
                    !inputs.some(({ unlocker }) => unlocker.fn.arkadeScript) &&
                    client.oneShotSubmit,
            },
        );
        return {
            txid: res.arkTxid,
            // Required by SubmitProvider; RestOperatorProvider.submitTx rejects a response without it.
            signedArkTx: res.finalArkTx!,
            signedCheckpointTxs: res.signedCheckpointTxs,
        };
    }

    /** Sign the client-owned inputs of the ark tx (no-op when there are none). */
    private async signArk(arkTx: Transaction, userInputs: number[]): Promise<Transaction> {
        if (userInputs.length === 0) return arkTx;
        const { identity } = this.client;
        if (!identity) {
            throw new Error("this spend requires an `identity` to sign its user/funding inputs");
        }
        return identity.sign(arkTx, userInputs);
    }

    /** The functions this spend goes through: the `.from()` ones, else this builder's own. */
    private unlockers(): ArkadeUnlocker[] {
        if (this.inputs.length > 0) return this.inputs.map((i) => i.unlocker);
        return this.unlocker ? [this.unlocker] : [];
    }

    /** Indexes of inputs the client owns and must sign (contract inputs + funded inputs). */
    private userInputIndexes(inputs: ContractInput[]): number[] {
        const userKey = this.client.userKey;
        const idxs = inputs.flatMap(({ unlocker }, i) =>
            userKey && unlocker.fn.signerKeys.some((k) => equalBytes(k, userKey)) ? [i] : [],
        );
        for (let i = 0; i < this.fundingCoins.length; i++) idxs.push(inputs.length + i);
        return idxs;
    }

    private async selectCoin(unlocker: ArkadeUnlocker, amount: bigint): Promise<Utxo> {
        const now = Date.now();
        // The selected coin is input 0; an asset coin is taken only if its assets are routed.
        const routed = this.routesAssetsFrom(0);
        const utxos = (await unlocker.contract.getUtxos()).filter(
            (u) => !unspendable(u, now) && (routed || !u.assets?.length),
        );
        if (utxos.length === 0) throw new Error("no spendable coins for this contract");
        // Smallest covering coin, else the largest (the rest may come via `.fund()`).
        const covering = utxos
            .filter((u) => BigInt(u.value) >= amount)
            .sort((a, b) => a.value - b.value);
        if (covering.length > 0) return covering[0];
        return [...utxos].sort((a, b) => b.value - a.value)[0];
    }

    /**
     * Whether input `vin`'s assets are routed: by a `.withAsset()` input, or a caller's asset packet.
     * A caller's packet counts for every input, unread; arkd checks what it actually routes.
     */
    private routesAssetsFrom(vin: number): boolean {
        return (
            this.extraPackets.some((p) => p.type() === AssetPacket.PACKET_TYPE) ||
            this.assetSpecs.some((spec) => spec.inputs.some((i) => i.vin === vin))
        );
    }

    private buildAssetPacket(): ExtensionPacket {
        const groups = this.assetSpecs.map((s) => {
            const id =
                typeof s.assetId === "string"
                    ? AssetId.fromString(s.assetId)
                    : AssetId.fromBytes(s.assetId);
            return AssetGroup.create(
                id,
                null,
                s.inputs.map((i) => AssetInput.create(i.vin, i.amount)),
                s.outputs.map((o) => AssetOutput.create(o.vout, o.amount)),
                (s.metadata ?? []).map((m) => Metadata.create(m.key, m.value)),
            );
        });
        return AssetPacket.create(groups) as ExtensionPacket;
    }
}

/** A contract coin and the function it is spent through. */
interface ContractInput {
    coin: Utxo;
    unlocker: ArkadeUnlocker;
}

// --- helpers ---------------------------------------------------------------

/** Why `coin` can't be spent offchain, if it can't: swept, or a virtual coin past its expiry. */
function unspendable(coin: Utxo, now: number): string | undefined {
    if (coin.isSwept) return "was swept";
    // `new Date()`: a coin restored from JSON carries the expiry as a string.
    if (coin.expiresAt && now >= new Date(coin.expiresAt).getTime()) return "has expired";
    return undefined;
}

function witnessBytes(
    { contract, args }: ArkadeUnlocker,
    segment: WitnessSegment,
    ref: WitnessRef,
): Uint8Array {
    return witnessRefToBytes(ref, args[segment], contract.args);
}

/** The operator's exit delay as the BIP68 sequence `<OPERATOR_EXIT_DELAY>` binds. */
function exitDelaySequence(delay: bigint | undefined): bigint {
    if (delay === undefined || delay <= 0n)
        throw new Error("compiler artifact: the operator must provide a positive exit delay");
    const typed = toTimelock(delay);
    if (typed.type === "seconds" && delay % 512n !== 0n) {
        throw new Error(
            `compiler artifact: the operator's exit delay ${delay}s must be a multiple of 512 seconds`,
        );
    }
    return BigInt(timelockToSequence(typed));
}

/** A contract instantiated by another, compiled, under its program's name. */
interface LinkedContract {
    name: string;
    script: ArkadeProgramScript;
}

/**
 * Bind each contract `program` instantiates, in the flat `args`, to its witness program: the child
 * compiled with `keys` and the operator's exit delay, from only the values its placeholder passes.
 * A value passed by hand must equal it. `programFromArtifact` caps how many children this compiles.
 * Returns every contract compiled, children's children included.
 */
function instantiate(
    program: Program,
    args: Record<string, ArkadeParamValue>,
    keys: Pick<ProgramKeys, "operatorKey" | "emulatorKey">,
    exitDelay: bigint | undefined,
): LinkedContract[] {
    const linked: LinkedContract[] = [];
    const defs = new Map((program.params ?? []).map((def) => [def.name, def]));
    for (const [param, child] of Object.entries(instantiatedContracts(program))) {
        const childArgs: Record<string, ArkadeParamValue> = {
            [declaredParamName(child.program, "operatorKey") ?? "operatorKey"]: keys.operatorKey,
        };
        for (const [name, from] of Object.entries(child.args)) {
            if (typeof from !== "string") {
                childArgs[name] = from;
                continue;
            }
            // Checked as the parent's param, so an error names the value the caller passed.
            const value = Object.hasOwn(args, from) ? args[from] : undefined;
            if (value === undefined) {
                throw new Error(`program parameter '${from}' is declared but not bound in args`);
            }
            validateParamValue(defs.get(from)!, value);
            childArgs[name] = value;
        }
        const delayName = declaredParamName(child.program, "OPERATOR_EXIT_DELAY");
        if (delayName) childArgs[delayName] = exitDelaySequence(exitDelay);
        linked.push(...instantiate(child.program, childArgs, keys, exitDelay));
        const script = new ArkadeProgramScript(child.program, childArgs, keys);
        linked.push({ name: child.program.name ?? param, script });
        const key = script.tweakedPublicKey;
        const passed = args[param];
        if (passed !== undefined && !(passed instanceof Uint8Array && equalBytes(passed, key))) {
            throw new Error(
                `compiler artifact: '${param}' must be the ${child.program.name} witness program derived from its arguments`,
            );
        }
        args[param] = key;
    }
    return linked;
}

/**
 * Flatten `value` into `out` under the compiler's dotted names: a struct field or array index
 * appends `.field` / `.index`, so `owners: [{ key }]` binds `owners.0.key`.
 */
function flattenValue(
    name: string,
    value: ArkadeNestedValue,
    out: Record<string, ArkadeArgValue>,
    ancestors = new Set<object>(),
): void {
    if (typeof value !== "object" || value === null || ArrayBuffer.isView(value)) {
        if (Object.hasOwn(out, name)) throw new Error(`duplicate argument '${name}'`);
        out[name] = value as ArkadeArgValue;
        return;
    }
    if (ancestors.has(value)) throw new Error(`argument '${name}' must not be cyclic`);
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
            if (!Object.hasOwn(value, i))
                throw new Error(`argument '${name}.${i}' is a sparse array element`);
        }
    }
    const entries = Object.entries(value);
    if (entries.length === 0) {
        // A Promise, ArrayBuffer, Map or Date has no own keys: name the type, not emptiness.
        const proto = Object.getPrototypeOf(value);
        if (proto !== Object.prototype && proto !== Array.prototype && proto !== null)
            throw new Error(`argument '${name}' must be bytes, a number, a struct or an array`);
        throw new Error(`argument '${name}' must not be an empty struct or array`);
    }
    ancestors.add(value);
    for (const [key, item] of entries) flattenValue(`${name}.${key}`, item, out, ancestors);
    ancestors.delete(value);
}

/** Bind a call's `{ tapscript, arkadeScript }` arguments to each segment's declared inputs. */
function bindCall(
    { name, def }: CompiledProgramFunction,
    callArgs: unknown[],
): ArkadeUnlocker["args"] {
    const [args = {}] = callArgs;
    const proto = typeof args === "object" && args !== null && Object.getPrototypeOf(args);
    if (
        callArgs.length > 1 ||
        (proto !== Object.prototype && proto !== null) ||
        Object.entries(args as object).some(
            ([key, value]) =>
                (key !== "tapscript" && key !== "arkadeScript") ||
                (value !== undefined && !Array.isArray(value)),
        )
    ) {
        throw new Error(
            `${name}: expected one { arkadeScript?: [...], tapscript?: [...] } argument`,
        );
    }
    const { tapscript = [], arkadeScript = [] } = args as LooseCallArgs;
    return {
        arkadeScript: bindInputs(
            `${name} arkadeScript`,
            def.arkadeScript?.inputs ?? [],
            arkadeScript,
        ),
        tapscript: bindInputs(`${name} tapscript`, def.tapscript.inputs ?? [], tapscript),
    };
}

/**
 * Bind positional call arguments to declared inputs: one argument per source parameter, with a
 * struct or array passed whole and flattened to its dotted input names.
 */
function bindInputs(
    label: string,
    inputs: readonly InputDef[],
    callArgs: readonly ArkadeNestedValue[],
): Record<string, ArkadeArgValue> {
    const declared = new Set<string>();
    for (const def of inputs) {
        if (declared.has(def.name)) throw new Error(`${label}: duplicate input '${def.name}'`);
        declared.add(def.name);
    }
    const params = [...new Set(inputs.map(({ name }) => name.split(".")[0]))];
    if (callArgs.length !== params.length) {
        throw new Error(`${label}: expected ${params.length} argument(s), got ${callArgs.length}`);
    }
    const bound: Record<string, ArkadeArgValue> = Object.create(null);
    params.forEach((param, i) => flattenValue(param, callArgs[i], bound));
    for (const name of Object.keys(bound)) {
        if (!declared.has(name)) throw new Error(`${label}: unexpected input '${name}'`);
    }
    for (const def of inputs) {
        const value = bound[def.name];
        if (value === undefined) throw new Error(`${label}: missing input '${def.name}'`);
        // An empty signature says this key did not sign.
        if (def.type === "signature" && value instanceof Uint8Array && value.length === 0) continue;
        validateParamValue(def, value);
    }
    return bound;
}

/**
 * Attach packets as an Extension OP_RETURN, mutating `tx`. Placement per the on-chain rules:
 * merge into an existing extension, else insert before the P2A anchor, else append.
 */
export function attachExtension(tx: Transaction, newPackets: ExtensionPacket[]): void {
    for (let i = 0; i < tx.outputsLength; i++) {
        const out = tx.getOutput(i);
        if (!out?.script || !Extension.isExtension(out.script)) continue;
        const existing = Extension.fromBytes(out.script);
        const merged = Extension.create([...existing.getPackets(), ...newPackets]);
        tx.updateOutput(i, { script: merged.serialize(), amount: 0n });
        return;
    }

    const ext = Extension.create(newPackets);
    const newOut = ext.txOut();

    const lastIdx = tx.outputsLength - 1;
    const lastOut = tx.getOutput(lastIdx);
    if (lastOut?.script && equalBytes(lastOut.script, ANCHOR_PKSCRIPT)) {
        tx.updateOutput(lastIdx, { script: newOut.script, amount: newOut.amount });
        tx.addOutput({ script: lastOut.script, amount: lastOut.amount ?? 0n });
        return;
    }

    tx.addOutput({ script: newOut.script, amount: newOut.amount });
}
