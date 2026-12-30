import { hex } from "@scure/base";
import { concatBytes, equalBytes, hash160 } from "@scure/btc-signer/utils.js";
import { seal } from "../../arkade/template/ecies";
import type { ExecutorDelegation, ExecutorInfo } from "../../providers/executor";
import { UnifiedHTLC, UnifiedHTLCLegacy } from "../contracts/unifiedHtlc";
import {
    encodeVariables,
    instantiate,
    type Template,
    UNIFIED_CLAIM_LEGACY_TEMPLATE_ID,
    UNIFIED_CLAIM_TEMPLATE_ID,
    UNIFIED_ONCHAIN_CLAIM_LEGACY_TEMPLATE_ID,
    UNIFIED_ONCHAIN_CLAIM_TEMPLATE_ID,
    type Value,
} from "./executorTemplate";
import unifiedClaim from "./unified_claim.json";
import unifiedClaimLegacy from "./unified_claim_legacy.json";
import unifiedOnchainClaim from "./unified_onchain_claim.json";
import unifiedOnchainClaimLegacy from "./unified_onchain_claim_legacy.json";

const CLAIM_TEMPLATES = {
    arkade: { id: UNIFIED_CLAIM_TEMPLATE_ID, doc: unifiedClaim as Template },
    bitcoin: { id: UNIFIED_ONCHAIN_CLAIM_TEMPLATE_ID, doc: unifiedOnchainClaim as Template },
} as const;

const LEGACY_CLAIM_TEMPLATES = {
    arkade: { id: UNIFIED_CLAIM_LEGACY_TEMPLATE_ID, doc: unifiedClaimLegacy as Template },
    bitcoin: {
        id: UNIFIED_ONCHAIN_CLAIM_LEGACY_TEMPLATE_ID,
        doc: unifiedOnchainClaimLegacy as Template,
    },
} as const;

/** This Executor is not claiming the lockup, which leaves it to the receiver to claim. */
export class UnifiedClaimDelegationError extends Error {
    constructor(message: string, options?: ErrorOptions) {
        super(message, options);
        this.name = "UnifiedClaimDelegationError";
    }
}

const refuse = (message: string, cause?: unknown): never => {
    throw new UnifiedClaimDelegationError(message, { cause });
};

/**
 * The Executor delegation that claims `lockup`, on either rail, while the receiver is offline:
 * pass `templateId`
 * and `variables` to `registerDelegation`, then check the answer with
 * {@link assertClaimDelegation} against `script`, the lockup's own output script in hex.
 *
 * Register without `expiresAt`: an Executor refuses one nearer than its minimum, 24 h by default,
 * and without one the delegation ends once its coin is spent or after the Executor's idle expiry.
 * Each call seals afresh, and the Executor keys a delegation by its variables as sent: to retry a
 * registration, resend the first result's `variables`, or it adds a second delegation.
 *
 * The Executor can open the preimage as soon as the delegation is registered.
 *
 * @throws {UnifiedClaimDelegationError} if this Executor cannot claim this lockup.
 */
export function unifiedClaimDelegation(
    lockup: UnifiedHTLC.Options,
    preimage: Uint8Array,
    executor: ExecutorInfo,
): { templateId: string; variables: Record<string, string>; script: string } {
    const sealingPubkey = checkCommon(lockup, preimage, executor);
    const template = CLAIM_TEMPLATES[lockup.rail];
    try {
        const args = UnifiedHTLC.args(lockup);
        const compressed = (key: Uint8Array) => concatBytes(Uint8Array.of(2), key);
        const variables: Record<string, Value> = {
            sender: compressed(lockup.sender),
            receiver: compressed(lockup.receiver),
            preimage,
            refund_locktime: args.refundLocktime,
            claim_delay: args.claimDelay,
            joint_refund_delay: args.jointRefundDelay,
            solo_refund_delay: args.soloRefundDelay,
            receiver_version: args["receiverScript.version"],
            receiver_program: args["receiverScript.program"],
            ...(lockup.rail === "bitcoin" ? { receiver_script: lockup.receiverScript } : {}),
            sender_version: args["senderScript.version"],
            sender_program: args["senderScript.program"],
            min_claim_sat: args.minClaimSat,
            claim_fee_cap_sat: args.claimFeeCapSat,
            asset_txid: args["asset.txid"],
            asset_gidx: args["asset.gidx"],
            min_asset_amount: args.minAssetAmount,
        };
        return buildDelegation(template, variables, preimage, sealingPubkey, executor, () =>
            UnifiedHTLC.script(lockup),
        );
    } catch (error) {
        if (error instanceof UnifiedClaimDelegationError) throw error;
        return refuse((error as Error).message, error);
    }
}

/**
 * Executor delegation for {@link UnifiedHTLCLegacy}, matching the `0.1.0` Taproot-only templates.
 *
 * @deprecated Use {@link unifiedClaimDelegation} with {@link UnifiedHTLC}.
 */
export function unifiedClaimLegacyDelegation(
    lockup: UnifiedHTLCLegacy.Options,
    preimage: Uint8Array,
    executor: ExecutorInfo,
): { templateId: string; variables: Record<string, string>; script: string } {
    const sealingPubkey = checkCommon(lockup, preimage, executor);
    const template = LEGACY_CLAIM_TEMPLATES[lockup.rail];
    try {
        const args = UnifiedHTLCLegacy.args(lockup);
        const compressed = (key: Uint8Array) => concatBytes(Uint8Array.of(2), key);
        const variables: Record<string, Value> = {
            sender: compressed(lockup.sender),
            receiver: compressed(lockup.receiver),
            preimage,
            refund_locktime: args.refundLocktime,
            claim_delay: args.claimDelay,
            joint_refund_delay: args.jointRefundDelay,
            solo_refund_delay: args.soloRefundDelay,
            receiver_program: lockup.receiverScript,
            sender_program: lockup.senderScript,
            min_claim_sat: args.minClaimSat,
            claim_fee_cap_sat: args.claimFeeCapSat,
            asset_txid: args["asset.txid"],
            asset_gidx: args["asset.gidx"],
            min_asset_amount: args.minAssetAmount,
        };
        return buildDelegation(template, variables, preimage, sealingPubkey, executor, () =>
            UnifiedHTLCLegacy.script(lockup),
        );
    } catch (error) {
        if (error instanceof UnifiedClaimDelegationError) throw error;
        return refuse((error as Error).message, error);
    }
}

function checkCommon(
    lockup: Pick<UnifiedHTLC.Options, "preimageHash" | "operatorKey" | "rail" | "asset">,
    preimage: Uint8Array,
    executor: ExecutorInfo,
): string {
    const { sealingPubkey } = executor;
    if (sealingPubkey === undefined) return refuse("the Executor has no sealing key");
    if (!equalBytes(hash160(preimage), lockup.preimageHash)) {
        return refuse("the preimage does not hash to the lockup's preimageHash");
    }
    if (executor.operatorPubkey.slice(2).toLowerCase() !== hex.encode(lockup.operatorKey)) {
        return refuse("the Executor runs on another operator key than the lockup's");
    }
    if (lockup.rail === "bitcoin" && lockup.asset !== undefined) {
        return refuse("the Executor claims no asset on the Bitcoin rail");
    }
    return sealingPubkey;
}

function buildDelegation(
    template: { id: string; doc: Template },
    variables: Record<string, Value>,
    preimage: Uint8Array,
    sealingPubkey: string,
    executor: ExecutorInfo,
    expectedScript: () => ReturnType<typeof UnifiedHTLC.script>,
) {
    const { doc } = template;
    const derived = instantiate(doc, doc.inputs[0].contract, variables, {
        operatorPubkey: executor.operatorPubkey,
        batchCosignerPubkey: executor.batchCosignerPubkey,
    });
    const script = expectedScript();
    if (!equalBytes(derived.pkScript, script.pkScript)) {
        return refuse("the bundled template derives another script than the lockup's");
    }
    return {
        templateId: template.id,
        variables: encodeVariables({
            ...variables,
            preimage: seal(hex.decode(sealingPubkey), preimage, template.id),
        }),
        script: hex.encode(script.pkScript),
    };
}

/**
 * Throw unless the registered `delegation` is an active claim of `templateId` watching `expected`,
 * as {@link unifiedClaimDelegation} returned them. The Executor has the preimage by then: this only decides
 * whether the receive counts as claimable offline.
 *
 * @throws {UnifiedClaimDelegationError}
 */
export function assertClaimDelegation(
    delegation: ExecutorDelegation,
    expected: string,
    templateId: string = UNIFIED_CLAIM_TEMPLATE_ID,
): void {
    // other templates over the same artifact, a refund's, watch the same script
    if (delegation.templateId !== templateId) {
        refuse(`delegation ${delegation.id} runs template ${delegation.templateId}, not the claim`);
    }
    // a repeated registration answers with the existing delegation, ended or not
    if (delegation.status !== "active") {
        refuse(`delegation ${delegation.id} is ${delegation.status}`);
    }
    const watched = delegation.inputs[0]?.script;
    if (watched !== expected) {
        refuse(`delegation ${delegation.id} watches ${watched ?? "nothing"}, not ${expected}`);
    }
}
