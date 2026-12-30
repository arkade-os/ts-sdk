import { hex } from "@scure/base";
import { ScriptNum } from "@scure/btc-signer";
import { hash160 } from "@scure/btc-signer/utils.js";
import { type CompilerArtifact, programFromArtifact } from "../../arkade/artifact";
import { ArkadeProgramScript, type Program } from "../../arkade/program";
import unifiedHtlc from "../contracts/unified-htlc.json";
import unifiedHtlcLegacy from "../contracts/unified-htlc-legacy.json";
import boardDocument from "./board.json";
import collabExitDocument from "./collab_exit.json";
import delegatedCollabExit from "./delegated_collab_exit.json";
import delegatedBoarding from "./delegated_boarding.json";
import delegatedVtxo from "./delegated_vtxo.json";
import emulatorBoardDocument from "./emulator/board.json";
import emulatorDelegatedBoarding from "./emulator/delegated_boarding.json";
import emulatorDelegatedVtxo from "./emulator/delegated_vtxo.json";
import emulatorRenewDocument from "./emulator/renew.json";
import renewDocument from "./renew.json";

/** An executor's keys, which a delegated contract derives from, in compressed hex. */
export interface ExecutorContractKeys {
    batchCosignerPubkey: string;
    operatorPubkey: string;
    /**
     * The standalone emulator that co-signs the function with Arkade Script beside the operator.
     * Absent when the operator's key alone signs for it: the two derive different templates, and
     * so different addresses.
     */
    emulatorPubkey?: string;
}

/** The parameters of a delegation under the default templates. */
export interface DelegationParams {
    /** BIP 68 sequence of the owner's exit from a delegated virtual output, at least the operator's. */
    exitDelay: number;
    /** Seconds before expiry that an executor renews a virtual output. */
    renewalWindow: number;
    /** Satoshis a renewal may cost. */
    maxFee: number;
    /** BIP 68 sequence of the owner's exit from a boarding deposit, at least the operator's. */
    boardingExitDelay?: number;
}

/** A delegation as restore scans for it: an executor's keys and the params, owner aside. */
export interface ExecutorWatchTemplate {
    keys: ExecutorContractKeys;
    params: DelegationParams;
}

/** A default template: renewal holds delegated VTXOs, boarding holds on-chain deposits. */
export type ExecutorDefault = "renewal" | "boarding";

/** The default templates, as the service's templates/ ships them: renew.json and board.json. */
const EXECUTOR_TEMPLATES: Record<ExecutorDefault, object> = {
    renewal: renewDocument,
    boarding: boardDocument,
};

const EMULATOR_TEMPLATES: Record<ExecutorDefault, object> = {
    renewal: emulatorRenewDocument,
    boarding: emulatorBoardDocument,
};

/** The artifacts the bundled templates reference, by the id the service computes for them. */
const EXECUTOR_ARTIFACTS: Record<string, CompilerArtifact> = {
    "99c6dcb6cf489d19d220eeb5c45237ac17d955c2f6c686f2f3d309cabeffce95": delegatedVtxo,
    "3dd58f7fe029c502d792ee0676af2641821e29e387e3e46838bd0fbe02c71d9d": delegatedBoarding,
    faa3249b8a28e999963994e4020e832285351eb7ce3b4821bcb3b4498f5b8ef3: emulatorDelegatedVtxo,
    e3c0fa053fbb529a252a1025e3453a41f01949f4e49d50de7dfe5d3510470ed3: emulatorDelegatedBoarding,
    "93ecb10d6348d22faf884c316a7f5ec0d3ceff0245ad6e142bf62453714b05d7":
        unifiedHtlc as CompilerArtifact,
    f132858ec8e3307b3eee8adef29a18ad32f38aac24df32012187bc1308685762:
        unifiedHtlcLegacy as CompilerArtifact,
    "9e1bb105692f6c8e531d3689bfdc0f4dfa42e961a98a8da934c43f2b1957631d":
        delegatedCollabExit as CompilerArtifact,
};

/** The raw artifact behind {@link DELEGATED_BOARDING_PROGRAM}, including its `codeHash`. */
export const DELEGATED_BOARDING_ARTIFACT: Readonly<CompilerArtifact> = structuredClone(
    delegatedBoarding as CompilerArtifact,
);

/** A boarding program whose `board()` leaf arkd can sign without an owner signature. */
export const DELEGATED_BOARDING_PROGRAM: Program = programFromArtifact(delegatedBoarding, {
    singleOperatorKey: true,
});

/** The ids the service computes for the bundled documents; they change with the bundle. */
export const DEFAULT_TEMPLATE_IDS: Readonly<Record<ExecutorDefault, string>> = {
    renewal: "c5ddd38b46ed6291f7936a75bb8e228dfaceda4e0929d4af3d71b8bf9470ac6d",
    boarding: "da76a9155c5e29919b83d099062d176bf416e3c2449148ca8b13c09268f30fe2",
};

const EMULATOR_TEMPLATE_IDS: Readonly<Record<ExecutorDefault, string>> = {
    renewal: "d78996bc48dca7d9cc6da69bf2ee8d8feaa521c4aa5998c410e3e9ba2dc69297",
    boarding: "2f8b8761c3d98230cbb170814643f591c29f737c0cf68f600f81920024dccbf8",
};

/**
 * The id of `unified_claim.json`: it claims a {@link UnifiedHTLC} on the Arkade rail (BTC or
 * single-group asset) with a sealed preimage. Sealed values are bound to this id.
 */
export const UNIFIED_CLAIM_TEMPLATE_ID =
    "29650e20f3371269ac8ab1731155200cd899b9c4aa79c65ccd1310256141dce9";

/**
 * The id of `unified_onchain_claim.json`: the Bitcoin-rail {@link UnifiedHTLC} claim to any
 * supported destination `scriptPubKey`, after one confirmation and for at most `claim_fee_cap_sat`.
 */
export const UNIFIED_ONCHAIN_CLAIM_TEMPLATE_ID =
    "87050f6cc3eff2a5a11a2c9b2f94e22e9acd64a5130e0153d35b5b324b211a1e";

/**
 * The id of `unified_claim_legacy.json`, the Executor's `0.1.0` Taproot-only Arkade claim template.
 *
 * @deprecated Use {@link UNIFIED_CLAIM_TEMPLATE_ID}.
 */
export const UNIFIED_CLAIM_LEGACY_TEMPLATE_ID =
    "6cfd3cfb725903edc3621a72783edff76ed5c14cf4a16ebef068d9f15c278258";

/**
 * The id of `unified_onchain_claim_legacy.json`, the Executor's `0.1.0` Taproot-only Bitcoin claim template.
 *
 * @deprecated Use {@link UNIFIED_ONCHAIN_CLAIM_TEMPLATE_ID}.
 */
export const UNIFIED_ONCHAIN_CLAIM_LEGACY_TEMPLATE_ID =
    "d968cfdd04fd19572669ba502e4b597953cbcbb5c0790cf1077a32fc13708101";

/** The id of `collab_exit.json`, registered at startup like {@link UNIFIED_CLAIM_TEMPLATE_ID}. */
export const COLLAB_EXIT_TEMPLATE_ID =
    "1f3e30eab4c51ebe51ec8c2160b0fca03db35a596b7488f751e3d4f07ef13522";

export function segwitProgram(
    script: Uint8Array,
): { version: number; program: Uint8Array } | undefined {
    const [op, length] = script;
    const version = op === 0 ? 0 : op >= 0x51 && op <= 0x60 ? op - 0x50 : undefined;
    if (version === undefined || length < 2 || length > 40 || script.length !== length + 2) {
        return undefined;
    }
    return { version, program: script.subarray(2) };
}

/** The contract and variables of `collab_exit.json` paying `destination`, a segwit script. */
export function collabExitContract(
    keys: ExecutorContractKeys,
    owner: Uint8Array,
    destination: Uint8Array,
    params: Pick<DelegationParams, "exitDelay" | "maxFee">,
): { script: ArkadeProgramScript; variables: Record<string, string> } {
    if (keys.emulatorPubkey !== undefined) {
        throw new Error("collab exit has no template for a standalone emulator");
    }
    if (owner.length !== 33) throw new Error("owner must be a compressed public key");
    const segwit = segwitProgram(destination);
    if (!segwit) throw new Error("collab exit pays a segwit output only");
    const variables: Record<string, Value> = {
        owner,
        exit_delay: params.exitDelay,
        dest_version: segwit.version,
        dest_program: segwit.program,
        dest_script: destination,
        max_fee: params.maxFee,
    };
    const doc = collabExitDocument as Template;
    return {
        script: instantiate(doc, doc.inputs[0].contract, variables, keys),
        variables: encodeVariables(variables),
    };
}

export function defaultTemplateId(
    kind: ExecutorDefault,
    keys: Pick<ExecutorContractKeys, "emulatorPubkey">,
): string {
    return (keys.emulatorPubkey === undefined ? DEFAULT_TEMPLATE_IDS : EMULATOR_TEMPLATE_IDS)[kind];
}

export type Construction = {
    definition: CompilerArtifact | { artifact: string };
    arguments: Record<string, string | { program: string }>;
};
export type Template = {
    inputs: { type?: string; contract: Construction }[];
    outputs: { name: string; locking: string | { contract?: Construction } }[];
};
export type Value = number | bigint | Uint8Array;

/** The variables of a default template for owner. */
function variablesOf(
    kind: ExecutorDefault,
    owner: Uint8Array,
    params: DelegationParams,
): Record<string, Value> {
    if (owner.length !== 33) throw new Error("owner must be a compressed public key");
    const variables: Record<string, Value> = {
        owner,
        exit_delay: params.exitDelay,
        renewal_window: params.renewalWindow,
        max_fee: params.maxFee,
    };
    if (kind === "boarding") {
        if (params.boardingExitDelay === undefined) throw new Error("boarding needs an exit delay");
        variables.boarding_exit_delay = params.boardingExitDelay;
    }
    return variables;
}

/** The variables of a default template for owner, in canonical hex. */
export function defaultVariables(
    kind: ExecutorDefault,
    owner: Uint8Array,
    params: DelegationParams,
): Record<string, string> {
    return encodeVariables(variablesOf(kind, owner, params));
}

/** Template variables in the canonical hex an Executor takes. */
export function encodeVariables(variables: Record<string, Value>): Record<string, string> {
    return Object.fromEntries(
        Object.entries(variables).map(([name, v]) => [
            name,
            hex.encode(
                typeof v === "number" || typeof v === "bigint" ? ScriptNum().encode(BigInt(v)) : v,
            ),
        ]),
    );
}

/**
 * The contract of a default template for owner, from the keys and params alone. Leaves are in
 * function order: the one with Arkade Script, owner + operator, then the exit path (owner after
 * CSV). The templates of a standalone emulator declare the one with Arkade Script last.
 */
export function defaultContract(
    kind: ExecutorDefault,
    keys: ExecutorContractKeys,
    owner: Uint8Array,
    params: DelegationParams,
): ArkadeProgramScript {
    const templates = keys.emulatorPubkey === undefined ? EXECUTOR_TEMPLATES : EMULATOR_TEMPLATES;
    const doc = templates[kind] as Template;
    return instantiate(doc, doc.inputs[0].contract, variablesOf(kind, owner, params), keys);
}

/**
 * Build a bundled contract: arguments bind `<variable>`s, `$(<variable> OP_HASH160)` or
 * `{"program": output}`, the witness program of an output locked to another contract. Pubkey
 * bindings are converted to x-only before the shared Arkade compiler derives the scripts.
 */
export function instantiate(
    doc: Template,
    construction: Construction,
    variables: Record<string, Value>,
    keys: ExecutorContractKeys,
): ArkadeProgramScript {
    const def =
        "artifact" in construction.definition
            ? EXECUTOR_ARTIFACTS[construction.definition.artifact]
            : construction.definition;
    if (!def)
        throw new Error(
            `unknown artifact ${(construction.definition as { artifact: string }).artifact}`,
        );
    const operatorKey = hex.decode(keys.operatorPubkey).subarray(1);
    const args: Record<string, Value> = { operatorKey };
    for (const [field, binding] of Object.entries(construction.arguments)) {
        if (typeof binding === "string") {
            const hashed = /^\$\(<(\w+)> OP_HASH160\)$/.exec(binding)?.[1];
            if (hashed === undefined && binding.includes("$(")) {
                throw new Error(`unsupported expression ${binding}`);
            }
            const value = variables[hashed ?? binding.slice(1, -1)];
            if (value === undefined) throw new Error(`missing constructor value ${field}`);
            if (hashed !== undefined && !(value instanceof Uint8Array)) {
                throw new Error(`constructor value ${field} hashes an int`);
            }
            args[field] = hashed === undefined ? value : hash160(value as Uint8Array);
        } else {
            const locking = doc.outputs.find((o) => o.name === binding.program)?.locking;
            const output = typeof locking === "object" ? locking.contract : undefined;
            if (!output) throw new Error(`program ${binding.program} names no contract output`);
            args[field] = instantiate(doc, output, variables, keys).pkScript.subarray(2);
        }
    }
    const emulator = keys.emulatorPubkey;
    const program = programFromArtifact(def, { singleOperatorKey: emulator === undefined });
    // Params rather than constructor inputs: a struct is bound by field, as in `asset.txid`.
    for (const field of program.params ?? []) {
        if (field.name === "operatorKey") continue;
        const value = args[field.name];
        if (value === undefined) throw new Error(`missing constructor value ${field.name}`);
        if (field.type === "pubkey") args[field.name] = (value as Uint8Array).subarray(1);
    }
    return new ArkadeProgramScript(program, args, {
        operatorKey,
        ...(emulator === undefined ? {} : { emulatorKey: hex.decode(emulator) }),
    });
}
