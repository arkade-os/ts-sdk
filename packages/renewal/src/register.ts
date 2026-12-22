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
 * no end date. Registration is idempotent on Executor, not atomic. Retry the full set on failure.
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
    const registrations: [K, ExecutorRenewalRegistration][] = [];
    // Validate each response before starting the next idempotent write.
    for (const name of Object.keys(watches) as K[]) {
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
            input.address.toLowerCase() !== contract.address.toLowerCase() ||
            input.script.toLowerCase() !== bytesToHex(contract.pkScript)
        ) {
            throw new Error("Executor returned a different renewal contract");
        }
        // Executor returns an active watch unchanged, whoever registered it.
        if (delegation.expiresAt) {
            throw new Error(
                `Executor's existing renewal ${delegation.id} ends at ${delegation.expiresAt}`,
            );
        }
        registrations.push([
            name,
            { id: delegation.id, address: contract.address, templateId: template.id },
        ]);
    }
    return Object.fromEntries(registrations) as Record<K, ExecutorRenewalRegistration>;
}
