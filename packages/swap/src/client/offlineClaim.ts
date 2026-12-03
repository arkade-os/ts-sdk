/**
 * Offline Lightning receives: at accept the swap's preimage is sealed to the configured Executor
 * and delegated with the SDK's claim template. Nothing here may fail a receive: every Executor
 * failure warns, once per client, and leaves the receive to be claimed online.
 */
import {
    ExecutorRequestError,
    UNIFIED_CLAIM_TEMPLATE_ID,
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
    readonly delegationId?: number;
    /** The Executor will not take this claim; never retried. */
    readonly refused?: true;
}

/** Answers with the Executor's info when it can take a claim now. */
export interface ExecutorProbe {
    (signal: AbortSignal): Promise<ExecutorInfo | undefined>;
    /** Drops a cached success the Executor no longer lives up to, say after a key rotation. */
    forget(): void;
}

/** The configured Executor, as one client holds it. */
export interface OfflineClaimExecutor {
    readonly provider: ExecutorProvider;
    readonly probe: ExecutorProbe;
    /** Warns on the first failure only. */
    readonly warn: (reason: unknown) => void;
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
): ExecutorProbe => {
    let known: ExecutorInfo | undefined;
    let failedAt: number | undefined;
    const probe = async (signal: AbortSignal) => {
        if (known) return known;
        if (recently(failedAt)) return undefined;
        try {
            const [info, templates] = await within(
                signal,
                Promise.all([provider.getInfo(), provider.listTemplates()]),
            );
            if (info.sealingPubkey === undefined)
                throw new Error("the Executor has no sealing key");
            if (
                !templates.some((t) => t.id === UNIFIED_CLAIM_TEMPLATE_ID && t.status === "active")
            ) {
                throw new Error(
                    `the Executor does not list template ${UNIFIED_CLAIM_TEMPLATE_ID} as active`,
                );
            }
            return (known = info);
        } catch (error) {
            failedAt = Date.now();
            warn(error);
            return undefined;
        }
    };
    return Object.assign(probe, {
        forget: () => {
            known = undefined;
        },
    });
};

export const offlineClaimExecutor = (provider: ExecutorProvider): OfflineClaimExecutor => {
    let warned = false;
    const warn = (reason: unknown): void => {
        if (warned) return;
        warned = true;
        console.warn(
            `[swap] offline Lightning claims are off: ${
                reason instanceof Error ? reason.message : String(reason)
            }`,
        );
    };
    return { provider, probe: executorProbe(provider, warn), warn };
};

/** The claim to persist with a new receive, or `undefined` if the Executor cannot take it. */
export const sealExecutorClaim = async (
    executor: OfflineClaimExecutor,
    lockup: UnifiedHTLC.Options & { rail: "arkade" },
    preimage: Uint8Array,
    signal: AbortSignal,
): Promise<ExecutorClaim | undefined> => {
    const info = await executor.probe(signal);
    if (info === undefined) return undefined;
    try {
        const { templateId, variables } = unifiedClaimDelegation(lockup, preimage, info);
        return { templateId, variables };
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
    const { templateId, variables, delegationId, refused } = claim;
    if (typeof templateId !== "string" || !isObject(variables)) return undefined;
    if (Object.values(variables).some((value) => typeof value !== "string")) return undefined;
    if (delegationId !== undefined && !Number.isSafeInteger(delegationId)) return undefined;
    return {
        templateId,
        variables: variables as Record<string, string>,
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
        assertClaimDelegation(delegation, record.lockupPkScript);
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
