import { bytesToHex } from "@noble/hashes/utils.js";

export type RenewalSchedule =
    | { kind: "time"; expiresAt: number; opensAt: number; fallbackAt: number }
    | { kind: "height"; expiresAtHeight: number }
    | { kind: "unknown" };

export function renewalSchedule({
    expiresAt,
    expiresAtHeight,
    beforeExpirySeconds,
    fallbackDelaySeconds,
}: {
    expiresAt: number | null;
    expiresAtHeight?: number | null;
    beforeExpirySeconds: number;
    fallbackDelaySeconds: number;
}): RenewalSchedule {
    const leadMs = beforeExpirySeconds * 1000;
    if (
        !Number.isSafeInteger(beforeExpirySeconds) ||
        beforeExpirySeconds <= 0 ||
        !Number.isSafeInteger(leadMs) ||
        !Number.isSafeInteger(fallbackDelaySeconds) ||
        fallbackDelaySeconds < 0 ||
        fallbackDelaySeconds >= beforeExpirySeconds
    ) {
        throw new RangeError("Invalid renewal timing policy");
    }

    if (expiresAtHeight != null) {
        return expiresAt === null && Number.isSafeInteger(expiresAtHeight) && expiresAtHeight > 0
            ? { kind: "height", expiresAtHeight }
            : { kind: "unknown" };
    }
    if (
        expiresAt === null ||
        !Number.isSafeInteger(expiresAt) ||
        expiresAt <= 0 ||
        expiresAt > 8_640_000_000_000_000 ||
        expiresAt < leadMs
    ) {
        return { kind: "unknown" };
    }
    const opensAt = expiresAt - leadMs;
    return { kind: "time", expiresAt, opensAt, fallbackAt: opensAt + fallbackDelaySeconds * 1000 };
}

export interface RenewalArtifact {
    constructorInputs: readonly { name: string; type?: string }[];
    functions: readonly {
        arkade?: { asm: readonly string[] };
        leaves: readonly { asm: readonly string[] }[];
    }[];
}

export interface ExecutorRenewalOptions {
    beforeExpirySeconds: number;
    packetTypes: readonly number[];
    /** Renew only when this input packet equals these bytes, and carry the packet forward. */
    packetGuard?: { type: number; value: Uint8Array };
    /** Additional packet checks must all match the same input. */
    packetGuards?: readonly { type: number; value: Uint8Array }[];
    /**
     * Renew only a coin holding these amounts. Another coin at the same script is ineligible,
     * so it cannot count toward the failures that disable the template.
     */
    requiredAssets?: readonly { assetId: string; amount: bigint }[];
}

/** Convert the SDK's bound arguments to the names and scalar encodings Executor expects. */
export function executorRenewalArguments(
    artifact: RenewalArtifact,
    args: Readonly<Record<string, unknown>>,
): Record<string, string | number | boolean> {
    const declared = new Set(artifact.constructorInputs.map((input) => input.name));
    const pubkeys = new Set(
        artifact.constructorInputs
            .filter((input) => /^pubkey(\[\d+\])?$/.test(input.type ?? ""))
            .map((input) => input.name),
    );
    const bindings = new Map(
        Object.entries(args).filter(([name]) => declared.has(name.split(".")[0])),
    );
    for (const fn of artifact.functions) {
        for (const token of [...(fn.arkade?.asm ?? []), ...fn.leaves.flatMap((leaf) => leaf.asm)]) {
            if (!token.startsWith("<CONTRACT:") || !token.endsWith(">")) continue;
            const name = token.slice(1, -1);
            const instantiation = name.slice("CONTRACT:".length);
            const param = `contract_${instantiation.replace(/[^A-Za-z0-9]+/g, "_")}`.replace(
                /_+$/,
                "",
            );
            const linked = Object.hasOwn(args, param) ? args[param] : undefined;
            if (!(linked instanceof Uint8Array) || linked.length !== 32) {
                throw new Error(`Missing renewal contract binding ${name}`);
            }
            bindings.set(name, linked);
        }
    }
    const result = Array.from(bindings, ([name, value]): [string, string | number | boolean] => {
        if (value instanceof Uint8Array) {
            // Executor binds a compressed key. 02 selects the even-Y point BIP340 lifts an x-only key to.
            const xOnly = value.length === 32 && pubkeys.has(name.split(".")[0]);
            return [name, (xOnly ? "02" : "") + bytesToHex(value)];
        }
        if (
            typeof value === "boolean" ||
            (typeof value === "number" && Number.isSafeInteger(value))
        ) {
            return [name, value];
        }
        if (
            typeof value === "bigint" &&
            value >= BigInt(Number.MIN_SAFE_INTEGER) &&
            value <= BigInt(Number.MAX_SAFE_INTEGER)
        ) {
            return [name, Number(value)];
        }
        throw new Error(`Unsupported renewal constructor argument ${name}`);
    });
    return Object.fromEntries(result);
}

/** Build a zero-fee proof template for an artifact with a `renew` function and leaf. */
export function buildExecutorRenewalTemplate(
    artifact: RenewalArtifact,
    artifactId: string,
    args: Readonly<Record<string, unknown>>,
    {
        beforeExpirySeconds,
        packetTypes,
        packetGuard,
        packetGuards = [],
        requiredAssets = [],
    }: ExecutorRenewalOptions,
) {
    if (!/^[0-9a-f]{64}$/.test(artifactId)) throw new Error("Invalid Executor artifact ID");
    if (!Number.isSafeInteger(beforeExpirySeconds) || beforeExpirySeconds <= 0) {
        throw new RangeError("Renewal window must be a positive whole number of seconds");
    }
    const required = new Set<string>();
    for (const { assetId, amount } of requiredAssets) {
        if (!/^[0-9a-f]{68}$/.test(assetId) || required.has(assetId)) {
            throw new Error("Invalid or repeated required renewal asset");
        }
        if (amount <= 0n || amount > BigInt(Number.MAX_SAFE_INTEGER)) {
            throw new RangeError("Required renewal asset amount must be a positive safe integer");
        }
        required.add(assetId);
    }

    const unique = new Set<number>();
    for (const type of packetTypes) {
        if (!Number.isInteger(type) || type < 2 || type > 255 || type === 5 || unique.has(type)) {
            throw new RangeError(`Invalid or repeated renewal packet type ${type}`);
        }
        unique.add(type);
    }
    const guards = new Map<number, string>();
    for (const { type, value } of packetGuard ? [packetGuard, ...packetGuards] : packetGuards) {
        if (!unique.has(type) || value.length === 0) {
            throw new Error("Renewal guard needs a listed packet type and nonempty value");
        }
        if (guards.has(type)) throw new Error("Repeated renewal guard");
        guards.set(type, bytesToHex(value));
    }

    return {
        format: "template/v1",
        type: "proof",
        inputs: [
            {
                name: "funds",
                contract: {
                    definition: { artifact: artifactId },
                    arguments: executorRenewalArguments(artifact, args),
                },
                spend: { function: "renew", leaf: "renew" },
            },
        ],
        outputs: [
            {
                name: "renewed",
                value: { from: "funds" },
                locking: { from: "funds" },
                assets: [
                    ...requiredAssets.map(({ assetId, amount }) => ({
                        from: "funds",
                        asset: assetId,
                        amount: Number(amount),
                    })),
                    { from: "funds" },
                ],
            },
        ],
        fees: { from: "funds", max: 0 },
        packets: {
            rules: packetTypes.map((type) =>
                guards.has(type)
                    ? {
                          type,
                          action: "emit",
                          from: "funds",
                          data: `$(${type} OP_PUSHCURRENTINPUTINDEX OP_INSPECTINPUTPACKET OP_VERIFY OP_DUP 0x${guards.get(type)} OP_EQUALVERIFY)`,
                      }
                    : { type, action: "copy", from: "funds" },
            ),
        },
        delegation: { schedule: { funds: { before_expiry_seconds: beforeExpirySeconds } } },
    } as const;
}

interface RenewalEndpoint {
    getInfo(options?: {
        signal?: AbortSignal;
    }): Promise<{ network: string; operatorPubkey: string }>;
}

/** Pass the SDK's RestExecutorProvider for each endpoint, or one shared provider. */
export interface ExecutorRenewalConfig {
    network: string;
    signal?: AbortSignal;
    /** Expected x-only Arkade operator key. */
    operatorKey: Uint8Array;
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
            inputs: readonly { address: string; script: string }[];
        }>;
    };
}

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

async function registrationStep<T>(
    parent: AbortSignal | undefined,
    request: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
    parent?.throwIfAborted();
    const timeout = AbortSignal.timeout(10_000);
    const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;
    signal.throwIfAborted();
    let cancel!: () => void;
    const aborted = new Promise<never>((_, reject) => {
        cancel = () => reject(signal.reason);
        signal.addEventListener("abort", cancel, { once: true });
    });
    try {
        const result = await Promise.race([aborted, request(signal)]);
        signal.throwIfAborted();
        return result;
    } finally {
        signal.removeEventListener("abort", cancel);
    }
}

/**
 * Provision permanent proof renewals. Both endpoints must match the pinned operator
 * before any upload. Reuse an artifact object for multiple guarded templates.
 * Registration is idempotent on Executor, not atomic. Retry the full set on failure.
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
            input.address !== contract.address ||
            input.script !== bytesToHex(contract.pkScript)
        ) {
            throw new Error("Executor returned a different renewal contract");
        }
        registrations.push([
            name,
            { id: delegation.id, address: input.address, templateId: template.id },
        ]);
    }
    return Object.fromEntries(registrations) as Record<K, ExecutorRenewalRegistration>;
}

/** Indexer fields needed to trace same-script, full-value Executor renewals. */
export interface RenewalCoin {
    txid: string;
    vout: number;
    value: number;
    script: string;
    commitmentTxIds?: readonly string[];
    isPreconfirmed?: boolean;
    settledBy?: string;
    arkTxId?: string;
    assets?: readonly { assetId: string; amount: bigint }[];
}

type RenewalCheck<T> = (candidate: T, current: T) => Promise<boolean> | boolean;
type ProofCheck<T> = (coin: T) => Promise<boolean> | boolean;

function assetSet(coin: RenewalCoin) {
    return (coin.assets ?? [])
        .map(({ assetId, amount }) => assetId + ":" + amount)
        .sort()
        .join(",");
}

/** Index the snapshot once. One batch can contain several unrelated contract outputs. */
async function trace<T extends RenewalCoin>(
    start: T,
    history: readonly T[],
    verify: RenewalCheck<T>,
    isRenewal?: ProofCheck<T>,
): Promise<T | undefined> {
    const advance = isRenewal ?? ((coin: T) => !!coin.settledBy && !coin.arkTxId);
    if (!(await advance(start))) return start;
    const originalAssets = assetSet(start);
    const byCommitment = new Map<string, T[]>();
    for (const candidate of history) {
        if (
            candidate.script !== start.script ||
            candidate.value !== start.value ||
            assetSet(candidate) !== originalAssets
        )
            continue;
        if (isRenewal ? !candidate.settledBy || candidate.arkTxId : candidate.isPreconfirmed)
            continue;
        const ids = isRenewal ? [candidate.settledBy!] : new Set(candidate.commitmentTxIds);
        for (const id of ids) {
            const group = byCommitment.get(id);
            if (group) group.push(candidate);
            else byCommitment.set(id, [candidate]);
        }
    }

    const seen = new Set<string>();
    let coin = start;
    do {
        const point = coin.txid + ":" + coin.vout;
        if (seen.has(point)) throw new Error("Circular renewal history");
        seen.add(point);
        let match: T | undefined;
        const ids = isRenewal ? new Set(coin.commitmentTxIds) : [coin.settledBy!];
        for (const id of ids) {
            for (const candidate of byCommitment.get(id) ?? []) {
                if (!(await verify(candidate, coin))) continue;
                if (match) throw new Error("Ambiguous renewal continuation");
                match = candidate;
            }
        }
        if (!match) return undefined;
        coin = match;
    } while (await advance(coin));
    return coin;
}

/**
 * Follow confirmed proof renewals. The caller must also verify the contract's
 * output and packet commitments. A partially indexed chain returns undefined.
 * An ordinary Ark spend terminates the search, even if it also has a settlement.
 */
export function traceRenewalChain<T extends RenewalCoin>(
    original: T,
    history: readonly T[],
    verifyContinuation: RenewalCheck<T>,
): Promise<T | undefined> {
    return trace(original, history, verifyContinuation);
}

/**
 * Walk from a proof-renewed output back to the original action. Determine proof
 * status from the source transaction, never just from the presence of a batch.
 * Verify contract-specific state for each predecessor. An incomplete index
 * returns undefined and ambiguous or cyclic matches throw, as in traceRenewalChain.
 */
export function traceRenewalOrigin<T extends RenewalCoin>(
    latest: T,
    history: readonly T[],
    isRenewal: ProofCheck<T>,
    verifyPredecessor: RenewalCheck<T>,
): Promise<T | undefined> {
    return trace(latest, history, verifyPredecessor, isRenewal);
}
