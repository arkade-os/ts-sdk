/**
 * What a corridor is given, what a caller may replace, and where "overridden to nothing" is refused.
 *
 * Override fields are `T | null` so "absent, use the default" (`undefined`) differs from "disabled,
 * deliberately" (`null`, which {@link resolveCorridorDeps} refuses with {@link MissingCorridorDep}).
 * Exception: the onchain claim fee rate, whose `null` is manual mode. Resolution runs when a route
 * first touches a corridor, never at construction. The operator seam and co-signer key are trust
 * anchors and deliberately NOT overridable.
 */
import {
    ESPLORA_URL,
    arkade,
    getNetwork,
    signerSetFromInfo,
    type ExecutorProvider,
    type OperatorInfo,
    type IWallet,
    type Network,
    type NetworkName,
    type OnchainProvider,
    type SignerSet,
} from "@arkade-os/sdk";
import { chainSourceFrom } from "../../chainSource";
import type { ChainSource } from "../../onchainHtlc";
import { L1_NETWORKS, ONCHAIN_CLAIM_VSIZE } from "../../onchainHtlc";
import type { RfqSwapManagerCallbacks } from "../../swapManager";
import { l1NetworkFromArk, type InvoiceFacts } from "../../rfq";
import type { SwapOperator } from "../../refund";
import type { AssetSwapRepository } from "../../repository";
import type { Corridor } from "../corridor";
import { MissingCorridorDep, OperatorUnreachable } from "../errors";
import { offlineClaimExecutor, type OfflineClaimExecutor } from "../offlineClaim";
import type { Pubkey } from "../primitives";
import { decodeBolt11 } from "./bolt11";
import { esploraChainSource } from "./chainSource";

/**
 * The facts every module reads and no caller replaces. The wallet answers *who and where* (only it
 * can make the live, fail-closed info read — `SwapOperator.getInfo()` takes no options); the
 * operator seam answers *submit and finalize*.
 */
export interface CorridorBase {
    readonly wallet: IWallet;
    readonly operator: SwapOperator;
    /** The network the live operator info named. */
    readonly networkName: NetworkName;
    /** Address parameters for {@link networkName}. */
    readonly network: Network;
    /** The operator's signer set, for the rotation-aware recipient check. */
    readonly signerSet: SignerSet;
    /** Override for the key of the operator's cosigner that emulates Arkade Script, 33-byte
     * compressed hex. Defaults to the operator's signer key. */
    readonly emulatorPubkey?: string;
    /** For hosts without a global `fetch`, and for tests. */
    readonly fetchImpl?: typeof fetch;
    /** The client's storage, here so the arkade override defaults to the same object (records and
     * the markets cache in one store). The override still wins; its `null` still refuses. */
    readonly repository?: AssetSwapRepository;
}

/** The override matrix. An override replaces a dependency inside an implemented corridor; it never
 * enables a route, selects a solver or transport, or alters settlement. */
export interface CorridorOverrides {
    arkade?: {
        /** Where persist-first lands. Defaults to the client's own
         * `repository`, so the two seams are one object; `null` refuses. */
        repository?: AssetSwapRepository | null;
    };
    lightning?: {
        /** Default: the package's own {@link decodeBolt11}. */
        decode?: ((bolt11: string) => InvoiceFacts) | null;
        /** @deprecated A key is ignored: unified receives send no claim packet, so covclaimd cannot
         * claim them. See {@link executor} for claims while the client is offline. `null` still
         * disables the Lightning corridor. */
        covclaimd?: { pubkey: Pubkey } | null;
        /**
         * Opt-in: an Executor that claims a receive while this client is offline. Without it a
         * receive is claimed only while the client runs, before `refund_locktime`. The Executor
         * can open the swap's preimage once registered; see "Offline claims of a unified HTLC" in
         * the SDK README for what that trusts it with. A receive never fails over it:
         * `Swap.offlineClaim` tells whether the Executor took it.
         */
        executor?: { provider: ExecutorProvider };
    };
    onchain?: {
        /**
         * Opt-in: an Executor that claims a withdrawal's Bitcoin HTLC while this client is offline,
         * as {@link CorridorOverrides.lightning.executor} does for a receive. Only a quote asking
         * for one confirmation is delegated: the Executor claims after one, and an earlier claim
         * would reveal the preimage before the depth the quote asked for.
         */
        executor?: { provider: ExecutorProvider };
        /** Default: Esplora at `ESPLORA_URL[network]`. `{ provider }` reads L1 through the caller's
         * own `OnchainProvider` instead, e.g. Electrum: `IWallet` carries none to borrow. */
        chain?: { esploraUrl: string } | { provider: OnchainProvider } | null;
        /** How the trader's L1 claim is built and broadcast. Default: synthesized from
         * {@link claimFeeRateSatVb} when resolvable (see {@link OnchainCorridorDeps.claim}). */
        claim?: OnchainClaim | null;
        /**
         * Floor, sat/vB, for the trader's L1 claim and for the claim budget a quote grosses the take
         * leg up by. A higher live estimate raises the claim's rate, and the budget is priced 50%
         * over that estimate. Default: {@link ONCHAIN_CLAIM_FEE_RATE_SATVB}.
         *
         * `null` selects manual claim mode. Set a Bitcoin claim budget in the RFQ policy to quote
         * in this mode.
         */
        claimFeeRateSatVb?: number | null;
        /** Raise the size used to derive the unified Bitcoin claim fee budget. */
        claimVsize?: number | null;
    };
}

/** Build and broadcast the L1 claim of an `arkade -> onchain` fill (the manager's own type). */
export type OnchainClaim = RfqSwapManagerCallbacks["claimOnchain"];

/**
 * Per-network default L1 claim fee rate, sat/vB — deliberately the RELAY FLOOR: live estimates raise
 * it. Override UPWARD where the chain source gives none: the claim has a consensus deadline
 * (`htlc.refundLocktime`). `Partial`: an absent network means manual mode.
 */
export const ONCHAIN_CLAIM_FEE_RATE_SATVB: Partial<Record<NetworkName, number>> = {
    bitcoin: 1,
    testnet: 1,
    signet: 1,
    mutinynet: 1,
    regtest: 1,
};

/** The arkade corridor's deps. Only the repository is overridable. */
export interface ArkadeCorridorDeps {
    readonly wallet: IWallet;
    readonly operator: SwapOperator;
    readonly networkName: NetworkName;
    readonly network: Network;
    readonly signerSet: SignerSet;
    readonly emulatorPubkey: string | undefined;
    readonly repository: AssetSwapRepository | undefined;
}

/** The lightning corridor's deps. */
export interface LightningCorridorDeps {
    readonly networkName: NetworkName;
    readonly decode: (bolt11: string) => InvoiceFacts;
    readonly executor?: OfflineClaimExecutor;
}

/** The onchain corridor's deps. */
export interface OnchainCorridorDeps {
    readonly networkName: NetworkName;
    readonly chain: ChainSource;
    /** The caller's L1 claim callback, verbatim. The default claim is built in the drive from
     * {@link claimFeeRateSatVb}; with neither, the L1 half reports blocked while the Arkade lockup is
     * still driven and refunded. */
    readonly claim?: OnchainClaim;
    /**
     * The one rate floor both recipient-exact halves share: the quote's gross-up (`claimFeeSats`)
     * and the default claim build, each raised by the live estimate (the gross-up with headroom).
     * `undefined` = manual mode.
     */
    readonly claimFeeRateSatVb?: number;
    /**
     * The configured claim-size estimate. Unified quotes use at least their measured claim size.
     */
    readonly claimVsize?: number;
    readonly executor?: OfflineClaimExecutor;
}

/** Which corridor gets which dep record. */
export interface CorridorDepsByCorridor {
    arkade: ArkadeCorridorDeps;
    lightning: LightningCorridorDeps;
    onchain: OnchainCorridorDeps;
}

/** Any corridor's deps. */
export type CorridorDeps = CorridorDepsByCorridor[Corridor];

/** The `T | null` rule in one place: `null` refuses loudly at the corridor, `undefined` is handed
 * back for the caller to default. */
const refusedIfNull = <T>(
    value: T | null | undefined,
    corridor: Corridor,
    dep: string,
): T | undefined => {
    if (value === null) throw new MissingCorridorDep(corridor, dep);
    return value;
};

/** An onchain fee-policy number, handed back: `null` and `undefined` pass, and
 * only a non-positive or non-finite value refuses. */
const refusedIfMalformed = (value: number | null | undefined, dep: string) => {
    if (value !== undefined && value !== null && !(Number.isFinite(value) && value > 0)) {
        throw new MissingCorridorDep("onchain", dep);
    }
    return value;
};

let covclaimdWarned = false;
const warnCovclaimdIgnored = (): void => {
    if (covclaimdWarned) return;
    covclaimdWarned = true;
    console.warn(
        "[swap] corridors.lightning.covclaimd is deprecated and ignored: no claim packet is sent. " +
            "Configure corridors.lightning.executor to claim a receive while this client is offline",
    );
};

/**
 * A corridor's deps, with `undefined` taking the default and `null` refused. Per corridor, never all
 * three at once: resolving an untouched corridor would turn its deliberate `null` into an error.
 */
export function resolveCorridorDeps<C extends Corridor>(
    corridor: C,
    overrides: CorridorOverrides | undefined,
    base: CorridorBase,
): CorridorDepsByCorridor[C];
export function resolveCorridorDeps(
    corridor: Corridor,
    overrides: CorridorOverrides | undefined,
    base: CorridorBase,
): CorridorDeps {
    switch (corridor) {
        case "arkade": {
            // Still `undefined` when neither is set: arkade is a leg of every route, and quoting
            // persists nothing. `accept()` is what refuses, with this same `MissingCorridorDep`.
            const repository =
                refusedIfNull(overrides?.arkade?.repository, "arkade", "repository") ??
                base.repository;
            return {
                wallet: base.wallet,
                operator: base.operator,
                networkName: base.networkName,
                network: base.network,
                signerSet: base.signerSet,
                emulatorPubkey:
                    base.emulatorPubkey === undefined
                        ? undefined
                        : arkade.validateEmulatorPubkey(base.emulatorPubkey),
                repository,
            };
        }
        case "lightning": {
            const decode =
                refusedIfNull(overrides?.lightning?.decode, "lightning", "bolt11 decoder") ??
                decodeBolt11;
            if (
                refusedIfNull(
                    overrides?.lightning?.covclaimd,
                    "lightning",
                    "covclaimd deployment key",
                ) !== undefined
            ) {
                warnCovclaimdIgnored();
            }
            const executor = overrides?.lightning?.executor;
            return {
                networkName: base.networkName,
                decode,
                ...(executor === undefined
                    ? {}
                    : { executor: offlineClaimExecutor(executor.provider) }),
            };
        }
        case "onchain": {
            const chain = refusedIfNull(overrides?.onchain?.chain, "onchain", "chain source");
            const claim = refusedIfNull(overrides?.onchain?.claim, "onchain", "L1 claim callback");
            // `null` is manual mode (see the override's doc), so `===` rather than `??`: it must not
            // fall through to the table. A non-positive/non-finite rate would misprice both fee-paid
            // halves (or NaN-poison them), so it refuses here at resolution.
            const feeRateOverride = refusedIfMalformed(
                overrides?.onchain?.claimFeeRateSatVb,
                "L1 claim fee rate",
            );
            const claimFeeRateSatVb =
                feeRateOverride === null
                    ? undefined
                    : (feeRateOverride ?? ONCHAIN_CLAIM_FEE_RATE_SATVB[base.networkName]);
            const claimVsize =
                refusedIfMalformed(overrides?.onchain?.claimVsize, "L1 claim vsize") ??
                ONCHAIN_CLAIM_VSIZE;
            const l1Network = l1NetworkFromArk(base.networkName);
            return {
                networkName: base.networkName,
                chain:
                    chain && "provider" in chain
                        ? chainSourceFrom(chain.provider, l1Network)
                        : esploraChainSource({
                              esploraUrl: chain?.esploraUrl ?? ESPLORA_URL[base.networkName],
                              network: L1_NETWORKS[l1Network],
                              fetchImpl: base.fetchImpl,
                          }),
                ...(claim === undefined ? {} : { claim }),
                ...(claimFeeRateSatVb === undefined ? {} : { claimFeeRateSatVb }),
                claimVsize,
                ...(overrides?.onchain?.executor === undefined
                    ? {}
                    : {
                          executor: offlineClaimExecutor(
                              overrides.onchain.executor.provider,
                              "bitcoin",
                          ),
                      }),
            };
        }
    }
}

/**
 * The operator info read, every failure as one typed {@link OperatorUnreachable}. The whole read is
 * wrapped because `requireLive` re-throws the provider's raw error, whose type varies (and across a
 * service-worker boundary is a bare `Error`). Covenant derivations read live, since a snapshot can
 * bind a signer key the operator no longer co-signs for; `resolve()` takes the offline fallback.
 */
export const liveOperatorInfo = async (
    wallet: IWallet,
    opts: { requireLive?: boolean } = {},
): Promise<OperatorInfo> => {
    const requireLive = opts.requireLive ?? true;
    try {
        return await wallet.getOperatorInfo({ requireLive });
    } catch (cause) {
        throw new OperatorUnreachable(
            `the operator info could not be read${requireLive ? " live" : ""}: ${
                cause instanceof Error ? cause.message : String(cause)
            }`,
            { cause },
        );
    }
};

/** @deprecated Use {@link liveOperatorInfo}. */
export const liveArkadeInfo = liveOperatorInfo;

/**
 * The one operator read, made once for all three corridors. `getNetwork` stays fail-closed: an
 * unknown network name is not "unreachable", and resolving it to mainnet params is what it prevents.
 */
export const resolveCorridorBase = async (input: {
    wallet: IWallet;
    operator: SwapOperator;
    emulatorPubkey?: string;
    fetchImpl?: typeof fetch;
    /** The client's storage, threaded so the arkade dep can default to it. */
    repository?: AssetSwapRepository;
    /** Defaults to `true` — see {@link liveOperatorInfo}. */
    requireLive?: boolean;
}): Promise<CorridorBase> => {
    const info = await liveOperatorInfo(input.wallet, { requireLive: input.requireLive });
    const networkName = info.network as NetworkName;
    return {
        wallet: input.wallet,
        operator: input.operator,
        networkName,
        network: getNetwork(networkName),
        signerSet: signerSetFromInfo(info),
        emulatorPubkey: input.emulatorPubkey,
        fetchImpl: input.fetchImpl,
        repository: input.repository,
    };
};
