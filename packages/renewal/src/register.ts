import { bytesToHex } from "@noble/hashes/utils.js";
import {
    buildExecutorRenewalTemplate,
    type ExecutorRenewalOptions,
    type RenewalArtifact,
} from "./template";

interface RenewalEndpoint {
    getInfo(options?: {
        signal?: AbortSignal;
    }): Promise<{ network: string; operatorPubkey: string }>;
}

/** Pass the SDK's `RestExecutorProvider` for each endpoint, or one shared provider. */
export interface ExecutorRenewalConfig {
    network: string;
    /** Ends the whole attempt. Each request also has a limit of ten seconds. */
    signal?: AbortSignal;
    /** Expected x-only Arkade operator key. */
    operatorKey: Uint8Array;
    /** Where artifacts and templates are uploaded, usually Executor's admin port. */
    registry: RenewalEndpoint & {
        registerArtifact(
            document: object,
            options?: { signal?: AbortSignal },
        ): Promise<{ id: string }>;
        registerTemplate(
            document: object,
            options?: { signal?: AbortSignal },
        ): Promise<{ id: string; status: string }>;
    };
    executor: RenewalEndpoint & {
        registerDelegation(
            templateId: string,
            variables: Record<string, string>,
            options?: { expiresAt?: number; signal?: AbortSignal },
        ): Promise<{
            id: number;
            templateId: string;
            status: string;
            expiresAt?: number;
            inputs: readonly { address: string; script: string }[];
        }>;
    };
}

/** One contract to renew. Watches that share an artifact object upload it once. */
export interface ExecutorRenewalWatch extends ExecutorRenewalOptions {
    artifact: RenewalArtifact;
    contract: {
        address: string;
        pkScript: Uint8Array;
        args: Readonly<Record<string, unknown>>;
    };
}

export interface ExecutorRenewalRegistration {
    id: number;
    templateId: string;
    address: string;
}

/** Incomplete permanent coverage. Only the watches in `registered` are permanent. */
export class ExecutorRenewalConflict extends Error {
    constructor(
        readonly registered: ReadonlyMap<string, ExecutorRenewalRegistration>,
        readonly expiring: ReadonlyMap<string, ExecutorRenewalRegistration & { expiresAt: number }>,
        options?: ErrorOptions,
    ) {
        const messages = Array.from(
            expiring.values(),
            ({ id, expiresAt }) => `Executor's existing renewal ${id} ends at ${expiresAt}`,
        );
        if (options) messages.push("Executor renewal registration stopped early");
        super(messages.join(". "), options);
        this.name = "ExecutorRenewalConflict";
    }
}

// Stops waiting on its own, since a provider may ignore the signal.
async function registrationStep<T>(
    parent: AbortSignal | undefined,
    request: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
    parent?.throwIfAborted();
    const timeout = AbortSignal.timeout(10_000);
    const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;
    const aborted = new Promise<never>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
    });
    return Promise.race([aborted, request(signal)]);
}

/**
 * Register permanent renewals with an Executor. Both endpoints must report the expected network and
 * operator before anything is uploaded. Each delegation must watch the contract you passed and have
 * no end date. Existing end dates raise `ExecutorRenewalConflict` after the other watches have been
 * attempted. Other errors stop the batch immediately. Once any watch has been confirmed, the
 * conflict retains the confirmed registrations and the error that stopped the batch as its cause.
 */
export async function registerExecutorRenewals<K extends string>(
    { network, operatorKey, registry, executor, signal }: ExecutorRenewalConfig,
    watches: Readonly<Record<K, ExecutorRenewalWatch>>,
): Promise<Record<K, ExecutorRenewalRegistration>> {
    const expected = bytesToHex(operatorKey);
    if (!network || operatorKey.length !== 32)
        throw new Error("Missing network or invalid operator key");
    const providers = new Set<RenewalEndpoint>([registry, executor]);
    await Promise.all(
        Array.from(providers, async (provider) => {
            const info = await registrationStep(signal, (step) =>
                provider.getInfo({ signal: step }),
            );
            const key = /^(?:0[23])?([a-f0-9]{64})$/i.exec(info.operatorPubkey)?.[1];
            if (info.network !== network || key?.toLowerCase() !== expected) {
                throw new Error("Executor network or operator mismatch");
            }
        }),
    );

    const artifacts = new Map<RenewalArtifact, string>();
    const registered = new Map<K, ExecutorRenewalRegistration>();
    const expiring = new Map<K, ExecutorRenewalRegistration & { expiresAt: number }>();
    const register = async (name: K) => {
        const watch = watches[name];
        const { artifact, contract } = watch;
        let id = artifacts.get(artifact);
        if (!id) {
            id = (
                await registrationStep(signal, (step) =>
                    registry.registerArtifact(artifact, { signal: step }),
                )
            ).id;
            artifacts.set(artifact, id);
        }
        const document = buildExecutorRenewalTemplate(artifact, id, contract.args, watch);
        const template = await registrationStep(signal, (step) =>
            registry.registerTemplate(document, { signal: step }),
        );
        if (!/^[a-f0-9]{64}$/.test(template.id) || template.status !== "active") {
            throw new Error("Executor renewal template is unavailable");
        }
        const delegation = await registrationStep(signal, (step) =>
            executor.registerDelegation(template.id, {}, { expiresAt: 0, signal: step }),
        );
        const [input] = delegation.inputs;
        if (
            !Number.isSafeInteger(delegation.id) ||
            delegation.id <= 0 ||
            delegation.templateId !== template.id ||
            delegation.status !== "active" ||
            delegation.inputs.length !== 1 ||
            !input ||
            input.address.toLowerCase() !== contract.address.toLowerCase() ||
            input.script.toLowerCase() !== bytesToHex(contract.pkScript)
        ) {
            throw new Error("Executor returned a different renewal contract");
        }
        const { expiresAt = 0 } = delegation;
        if (!Number.isSafeInteger(expiresAt) || expiresAt < 0) {
            throw new Error("Executor returned an invalid renewal end date");
        }
        const registration = {
            id: delegation.id,
            address: contract.address,
            templateId: template.id,
        };
        // Retrying cannot extend an existing watch, but its end date affects only this contract.
        if (expiresAt > 0) expiring.set(name, { ...registration, expiresAt });
        else registered.set(name, registration);
    };
    try {
        for (const name of Object.keys(watches) as K[]) await register(name);
    } catch (cause) {
        if (!registered.size && !expiring.size) throw cause;
        throw new ExecutorRenewalConflict(registered, expiring, { cause });
    }
    if (expiring.size) throw new ExecutorRenewalConflict(registered, expiring);
    return Object.fromEntries(registered) as Record<K, ExecutorRenewalRegistration>;
}
