/**
 * Offline claims: at accept the swap's preimage is sealed to the configured Executor and delegated
 * with the SDK's claim template for its rail, the Arkade lockup of a Lightning receive or the
 * Bitcoin HTLC of a withdrawal. Nothing here may fail a swap: every Executor failure warns, once
 * per client and rail, and leaves the swap to be claimed online.
 */
import {
    ExecutorRequestError,
    UNIFIED_CLAIM_TEMPLATE_ID,
    UNIFIED_ONCHAIN_CLAIM_TEMPLATE_ID,
    UNIFIED_ONCHAIN_CLAIM_V2_TEMPLATE_ID,
    UnifiedClaimDelegationError,
    assertClaimDelegation,
    unifiedClaimDelegation,
    type ExecutorInfo,
    type ExecutorProvider,
    type UnifiedHTLC,
} from "@arkade-os/sdk";
import type { AssetSwapRepository } from "../repository";
import type { CorridorSwapRecord } from "./record";

/** The most one accept, or one retry, waits on the Executor. */
const EXECUTOR_BUDGET_MS = 5_000;
/** How long a failed probe or an unanswered registration is believed, so a hanging Executor does
 * not slow every receive. */
const FAILURE_TTL_MS = 60_000;

/** A receive record's `profile.executorClaim`. */
export interface ExecutorClaim {
    /** Stored because the sealed variables are bound to it. */
    readonly templateId: string;
    /** Sealed once and resent verbatim: the Executor keys a delegation by them. */
    readonly variables: Record<string, string>;
    /** What the delegation must watch, when not the record's `lockupPkScript`: a Bitcoin claim
     * watches the HTLC's output script. */
    readonly script?: string;
    readonly delegationId?: number;
    /** The Executor will not take this claim; never retried. */
    readonly refused?: true;
}

/** Answers with the Executor's info when it can take a claim now. */
export interface ExecutorProbe {
    (signal: AbortSignal, templateId?: string): Promise<ExecutorInfo | undefined>;
    /** Drops a cached success the Executor no longer lives up to, say after a key rotation. */
    forget(): void;
}

/** The configured Executor, as one client holds it. */
export interface OfflineClaimExecutor {
    readonly provider: ExecutorProvider;
    readonly probe: ExecutorProbe;
    /** Warns on the first failure only. */
    readonly warn: (reason: unknown) => void;
    /** Warns on the first swap this client chose not to delegate, apart from {@link warn}, so a
     * skip does not hide a later failure. */
    readonly skip: (reason: unknown) => void;
    /** `Date.now()` of the last registration, if it got no answer. */
    unansweredAt?: number;
}

const recently = (at: number | undefined): boolean =>
    at !== undefined && Date.now() - at < FAILURE_TTL_MS;

/** Whether `accept` should leave a registration to the drive rather than wait on it. */
export const registrationStalled = (executor: OfflineClaimExecutor): boolean =>
    recently(executor.unansweredAt);

/** Not `AbortSignal.timeout`, which some React Native runtimes lack. */
export const executorBudget = (): AbortSignal => {
    const controller = new AbortController();
    const timer: unknown = setTimeout(() => controller.abort(), EXECUTOR_BUDGET_MS);
    (timer as { unref?: () => void }).unref?.();
    return controller.signal;
};

/** `work`, abandoned when `signal` aborts: not every provider call takes a signal. */
const within = <T>(signal: AbortSignal, work: Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
        const abort = () => reject(new Error("the Executor did not answer in time"));
        work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
    });

export const executorProbe = (
    provider: ExecutorProvider,
    warn: OfflineClaimExecutor["warn"],
    defaultTemplate: string = UNIFIED_CLAIM_TEMPLATE_ID,
): ExecutorProbe => {
    const known = new Map<string, ExecutorInfo>();
    const failedAt = new Map<string, number>();
    const probe = async (signal: AbortSignal, templateId = defaultTemplate) => {
        if (known.has(templateId)) return known.get(templateId);
        if (recently(failedAt.get(templateId))) return undefined;
        try {
            const [info, templates] = await within(
                signal,
                Promise.all([provider.getInfo(), provider.listTemplates()]),
            );
            if (info.sealingPubkey === undefined)
                throw new Error("the Executor has no sealing key");
            if (!templates.some((t) => t.id === templateId && t.status === "active")) {
                throw new Error(`the Executor does not list template ${templateId} as active`);
            }
            known.set(templateId, info);
            return info;
        } catch (error) {
            failedAt.set(templateId, Date.now());
            warn(error);
            return undefined;
        }
    };
    return Object.assign(probe, {
        forget: () => {
            known.clear();
        },
    });
};

const RAILS = {
    arkade: { label: "Lightning", templateId: UNIFIED_CLAIM_TEMPLATE_ID },
    bitcoin: { label: "Bitcoin", templateId: UNIFIED_ONCHAIN_CLAIM_TEMPLATE_ID },
} as const;

/** One per rail: each probes its own template and warns on its own. */
export const offlineClaimExecutor = (
    provider: ExecutorProvider,
    rail: UnifiedHTLC.Options["rail"] = "arkade",
): OfflineClaimExecutor => {
    const { label, templateId } = RAILS[rail];
    const once = (prefix: string) => {
        let warned = false;
        return (reason: unknown): void => {
            if (warned) return;
            warned = true;
            const message = reason instanceof Error ? reason.message : String(reason);
            console.warn(`[swap] offline ${label} claims ${prefix}: ${message}`);
        };
    };
    const warn = once("are off");
    return {
        provider,
        probe: executorProbe(provider, warn, templateId),
        warn,
        skip: once("skip a swap"),
    };
};

/** The claim to persist with a new swap, or `undefined` if the Executor cannot take it. */
export const sealExecutorClaim = async (
    executor: OfflineClaimExecutor,
    lockup: UnifiedHTLC.Options,
    preimage: Uint8Array,
    signal: AbortSignal,
): Promise<ExecutorClaim | undefined> => {
    const info = await executor.probe(
        signal,
        lockup.rail === "bitcoin" && lockup.payoutPkScript !== undefined
            ? UNIFIED_ONCHAIN_CLAIM_V2_TEMPLATE_ID
            : undefined,
    );
    if (info === undefined) return undefined;
    try {
        const { templateId, variables, script } = unifiedClaimDelegation(lockup, preimage, info);
        return { templateId, variables, ...(lockup.rail === "bitcoin" ? { script } : {}) };
    } catch (error) {
        executor.probe.forget();
        executor.warn(error);
        return undefined;
    }
};

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null;

/** Lenient, because every swap read comes through here: a malformed claim reads as none. */
export const executorClaimOf = (
    profile: Record<string, unknown> | undefined,
): ExecutorClaim | undefined => {
    const claim = profile?.executorClaim;
    if (!isObject(claim)) return undefined;
    const { templateId, variables, script, delegationId, refused } = claim;
    if (typeof templateId !== "string" || !isObject(variables)) return undefined;
    if (script !== undefined && typeof script !== "string") return undefined;
    if (Object.values(variables).some((value) => typeof value !== "string")) return undefined;
    if (delegationId !== undefined && !Number.isSafeInteger(delegationId)) return undefined;
    return {
        templateId,
        variables: variables as Record<string, string>,
        ...(script === undefined ? {} : { script }),
        ...(delegationId === undefined ? {} : { delegationId: delegationId as number }),
        ...(refused === true ? { refused } : {}),
    };
};

/** The claim still waiting to be registered. */
export const pendingExecutorClaim = (record: CorridorSwapRecord): ExecutorClaim | undefined => {
    const claim = executorClaimOf(record.profile);
    return claim?.delegationId === undefined && !claim?.refused ? claim : undefined;
};

/** The HTTP status the Executor answered a failed request with, if it answered. */
const statusOf = (error: unknown): number | undefined =>
    error instanceof ExecutorRequestError ? error.status : undefined;

/** A 4xx other than a timeout or a rate limit will answer the same next time. */
const isRefusal = (error: unknown): boolean => {
    if (error instanceof UnifiedClaimDelegationError) return true;
    const status = statusOf(error) ?? 0;
    return status >= 400 && status < 500 && status !== 408 && status !== 429;
};

/**
 * Registers `record`'s pending claim and writes the outcome onto the record as it now stands.
 * `undefined` when nothing was recorded, which leaves the claim to a retry.
 */
export const registerExecutorClaim = async (
    executor: OfflineClaimExecutor,
    repository: AssetSwapRepository,
    record: CorridorSwapRecord,
    signal: AbortSignal,
): Promise<CorridorSwapRecord | undefined> => {
    const claim = pendingExecutorClaim(record);
    // A budget spent before asking says nothing about the Executor.
    if (!claim || signal.aborted) return undefined;
    let outcome: ExecutorClaim;
    try {
        const delegation = await within(
            signal,
            executor.provider.registerDelegation(claim.templateId, claim.variables, { signal }),
        );
        executor.unansweredAt = undefined;
        assertClaimDelegation(delegation, claim.script ?? record.lockupPkScript, claim.templateId);
        outcome = { ...claim, delegationId: delegation.id };
    } catch (error) {
        executor.warn(error);
        const answered = isRefusal(error) || statusOf(error) !== undefined;
        executor.unansweredAt = answered ? undefined : Date.now();
        if (!isRefusal(error)) return undefined;
        executor.probe.forget();
        outcome = { ...claim, refused: true };
    }
    try {
        const fresh = await repository.getSwapRecord(record.id);
        if (fresh?.family !== "rfq") return undefined;
        const updated = { ...fresh, profile: { ...fresh.profile, executorClaim: outcome } };
        await repository.saveSwapRecord(updated);
        return updated;
    } catch (error) {
        console.warn(`[swap] could not store the Executor claim of ${record.id}`, error);
        return undefined;
    }
};
