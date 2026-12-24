import { bytesToHex } from "@noble/hashes/utils.js";

/** The fields of a compiler artifact that a template needs. */
export interface RenewalArtifact {
    constructorInputs: readonly { name: string; type: string }[];
    structs?: readonly {
        name: string;
        fields: readonly { name: string; type: string }[];
    }[];
    functions: readonly {
        arkade?: { asm: readonly string[] };
        leaves: readonly { asm: readonly string[] }[];
    }[];
}

export interface ExecutorRenewalOptions {
    /** How long before the coin's expiry the Executor renews it. */
    beforeExpirySeconds: number;
    /** Every packet to carry over: 2 to 255, except 5, which Executor reserves. */
    packetTypes: readonly number[];
    /** Renew only a coin whose packet has exactly these bytes. Each type is also a `packetTypes`. */
    packetGuards?: readonly { type: number; value: Uint8Array }[];
    /**
     * Renew only a coin holding these amounts. Another coin at the same script is ineligible,
     * so it cannot count toward the failures that disable the template.
     */
    requiredAssets?: readonly { assetId: string; amount: bigint }[];
}

/** The declared type of a flattened argument, such as `pubkey` for `owners.0.key`. */
function argumentType({ constructorInputs, structs }: RenewalArtifact, name: string) {
    const [param, ...path] = name.split(".");
    let type = constructorInputs.find((input) => input.name === param)?.type ?? "";
    for (const step of path) {
        const fields = structs?.find((struct) => struct.name === type)?.fields;
        const element = /^(.+)\[\d+\]$/.exec(type)?.[1];
        type = element ?? fields?.find((field) => field.name === step)?.type ?? "";
    }
    return type;
}

/** Convert the SDK's bound arguments to the names and scalar encodings Executor expects. */
export function executorRenewalArguments(
    artifact: RenewalArtifact,
    args: Readonly<Record<string, unknown>>,
): Record<string, string | number | boolean> {
    const declared = new Set(artifact.constructorInputs.map((input) => input.name));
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
        const type = argumentType(artifact, name);
        if (value instanceof Uint8Array) {
            // Executor binds a compressed key. 02 selects the even-Y point BIP340 lifts an x-only key to.
            const xOnly = value.length === 32 && type === "pubkey";
            return [name, (xOnly ? "02" : "") + bytesToHex(value)];
        }
        const number = typeof value === "bigint" ? Number(value) : value;
        if (typeof number === "number" && Number.isSafeInteger(number)) {
            // The SDK binds a boolean as 0 or 1, but Executor refuses a number for one.
            return [name, type === "bool" ? number !== 0 : number];
        }
        throw new Error(`Unsupported renewal constructor argument ${name}`);
    });
    return Object.fromEntries(result);
}

/**
 * A zero-fee proof template that spends an artifact's `renew` leaf and keeps the coin's script,
 * value, assets and listed packets. `args` are the contract's bound constructor arguments.
 */
export function buildExecutorRenewalTemplate(
    artifact: RenewalArtifact,
    artifactId: string,
    args: Readonly<Record<string, unknown>>,
    {
        beforeExpirySeconds,
        packetTypes,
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
    for (const { type, value } of packetGuards) {
        if (!unique.has(type) || value.length === 0) {
            throw new Error("Renewal guard needs a listed packet type and nonempty value");
        }
        if (guards.has(type)) throw new Error("Repeated renewal guard");
        guards.set(type, bytesToHex(value));
    }

    // Executor identifies a template by the hash of this document: a changed key order or an added
    // field registers a second template next to the one a running coin has.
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
