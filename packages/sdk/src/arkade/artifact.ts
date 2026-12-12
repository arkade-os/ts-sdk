/**
 * Read the JSON `arkadec` writes into a {@link Program}: `$param` placeholders,
 * @scure opcode names, and one structured tapleaf per compiler leaf.
 */

import { hex } from "@scure/base";
import { sha256 } from "@scure/btc-signer/utils.js";

import { sequenceToCanonicalTimelock } from "../utils/timelock";
import { ARKADE_OPS } from "./script";
import {
    SUPPORTED_PROGRAM_VERSION,
    ARKADE_TYPE_ENCODINGS,
    rewriteToTweakedOperatorKey,
    stringifyProgram,
    validateParamValue,
    type ArkadeArgType,
    type ArkadeParamValue,
    type ArkadeFunction,
    type AsmToken,
    type InputDef,
    type Program,
    type ProgramKeys,
    type SignerRef,
    type SourceRange,
    type TapscriptSegment,
    type WitnessRef,
} from "./program";

export interface ArtifactParameter {
    name: string;
    type: string;
}

export interface ArtifactStruct {
    name: string;
    fields: ArtifactParameter[];
}

export interface ArtifactWitnessElement {
    name: string;
    type: string;
    encoding?: string;
    injected?: boolean;
}

export interface ArtifactLeaf {
    name: string;
    witness?: ArtifactWitnessElement[];
    asm: string[];
}

export interface ArtifactCovenant {
    inputs: ArtifactParameter[];
    asm: string[];
}

export interface ArtifactGroup {
    name: string;
    arkade?: ArtifactCovenant;
    leaves: ArtifactLeaf[];
}

/** The JSON `arkadec` writes, in the shape {@link programFromArtifact} reads. */
export interface CompilerArtifact {
    formatVersion?: number;
    contractName: string;
    constructorInputs: ArtifactParameter[];
    structs?: ArtifactStruct[];
    functions: ArtifactGroup[];
    /** The `codeHash` of each contract this one instantiates with `new`, by contract name. */
    contracts?: Record<string, string>;
    /** `sha256:<hex>` of the fields that determine the scripts. The SDK recomputes it instead. */
    codeHash?: string;
    fingerprint?: string;
}

/** @deprecated Use {@link CompilerArtifact}. */
export type ContractArtifact = CompilerArtifact;

/** What {@link programFromArtifact} reads besides the artifact. */
export interface ProgramFromArtifactOptions {
    /** The build's debug file: each covenant segment then carries its `sourceMap`. */
    debug?: ContractDebugInfo;
    /**
     * The artifact of every contract instantiated with `new`, directly or through another one, in
     * any order. Each must match the `codeHash` its parent pins in `contracts`. That hash covers the
     * fields in arkadec's order, so an artifact re-serialized with reordered keys (as Postgres
     * `jsonb` does) is refused: keep the JSON arkadec wrote. At most 256 instantiations, with
     * programs of at most 1,048,576 characters in all, are read, counting a child once per path
     * that reaches it.
     */
    contracts?: readonly CompilerArtifact[];
    /**
     * Read `<OPERATOR_KEY:f>` as the operator key tweaked by `f` alone, arkd's single co-signer. A leaf
     * that also names the plain `<OPERATOR_KEY>` keeps both where they stand, unlike
     * `Arkade.contract()`'s rewrite of the default read, which merges them into one signer.
     * Omission uses `false`. Switching modes can change the derived Taproot address, so keep the
     * original mode for issued addresses.
     */
    singleOperatorKey?: boolean;
}

/** A contract a program instantiates; each constructor param is a parent param or a literal. */
export interface Instantiation {
    program: Program;
    args: Record<string, string | ArkadeParamValue>;
}

const INSTANTIATED = Symbol("instantiated contracts");

/**
 * @internal The contracts `program` instantiates, keyed by the `bytes32` param that holds each
 * one's witness program. In memory only: no serializer writes it, so a restored program has none.
 */
export function instantiatedContracts(program: Program): Record<string, Instantiation> {
    return (program as { [INSTANTIATED]?: Record<string, Instantiation> })[INSTANTIATED] ?? {};
}

/** {@link rewriteToTweakedOperatorKey} for `program` and each contract it instantiates. */
export function rewriteInstantiatedToTweakedOperatorKey<P extends Program>(
    program: P,
    keys: ProgramKeys,
): P {
    const tweaked = rewriteToTweakedOperatorKey(program, keys);
    if (tweaked === program) return program;
    const children = Object.entries(instantiatedContracts(program));
    if (children.length === 0) return tweaked;
    return {
        ...tweaked,
        [INSTANTIATED]: Object.fromEntries(
            children.map(([name, child]) => [
                name,
                { ...child, program: rewriteInstantiatedToTweakedOperatorKey(child.program, keys) },
            ]),
        ),
    };
}

/** The compiler's debug file: each covenant's source map, keyed by spend group. */
export interface ContractDebugInfo {
    formatVersion: number;
    /** The {@link CompilerArtifact.fingerprint} of the build that wrote it. */
    artifactFingerprint?: string;
    functions: Record<string, { sourceMap: SourceRange[] }>;
}

const ASSET_GROUP_RECORD: [string, string][] = [
    ["type", "int"],
    ["index", "int"],
    ["amount", "int"],
];

/**
 * Native result structs, in the field order the compiler flattens them.
 * @internal
 */
export const NATIVE_STRUCTS: Record<string, [string, string][]> = {
    AssetId: [
        ["txid", "bytes32"],
        ["gidx", "int"],
    ],
    Outpoint: [
        ["txid", "bytes32"],
        ["vout", "int"],
    ],
    ECPoint: [
        ["x", "int"],
        ["y", "int"],
    ],
    ScriptPubKey: [
        ["program", "bytes"],
        ["version", "int"],
    ],
    AssetEntry: [
        ["assetId", "AssetId"],
        ["amount", "int"],
    ],
    AssetLookup: [
        ["amount", "int"],
        ["found", "bool"],
    ],
    AssetGroupInput: ASSET_GROUP_RECORD,
    AssetGroupOutput: ASSET_GROUP_RECORD,
    G2Point: [
        ["xC1", "int"],
        ["xC0", "int"],
        ["yC1", "int"],
        ["yC0", "int"],
    ],
};

const HASH_OPCODES = new Set(["OP_SHA256", "OP_HASH160", "OP_HASH256", "OP_RIPEMD160"]);

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNamed(value: unknown): value is ArtifactParameter {
    return (
        isRecord(value) &&
        typeof value.name === "string" &&
        value.name.length > 0 &&
        typeof value.type === "string" &&
        value.type.length > 0
    );
}

/** `true` when `value` is an arkadec artifact rather than a Program. */
export function isCompilerArtifact(value: unknown): value is CompilerArtifact {
    if (!isRecord(value) || typeof value.contractName !== "string") return false;
    if (!Array.isArray(value.constructorInputs)) return false;
    if (value.structs !== undefined && !Array.isArray(value.structs)) return false;
    if (!Array.isArray(value.functions) || value.functions.length === 0) return false;
    return value.functions.every(
        (group) =>
            isRecord(group) &&
            typeof group.name === "string" &&
            group.name.length > 0 &&
            Array.isArray(group.leaves) &&
            group.leaves.length > 0,
    );
}

/** @deprecated Use {@link isCompilerArtifact}. */
export const isContractArtifact = isCompilerArtifact;

function fail(detail: string): never {
    throw new Error(`programFromArtifact: ${detail}`);
}

// Also checks the 1-based `start`/`end` against 0 only: positions are display-only, and a bad one
// must not fail every `compile()`.
const isPair = (value: unknown): value is [number, number] =>
    Array.isArray(value) && value.length === 2 && value.every((n) => Number.isInteger(n) && n >= 0);

/** The source maps of `debug`, keyed by spend group; refuses a file from another build. */
function sourceMaps(
    artifact: CompilerArtifact,
    debug: ContractDebugInfo,
): Map<string, SourceRange[]> {
    if (!isRecord(debug) || !isRecord(debug.functions)) fail("debug file needs a functions object");
    if (debug.formatVersion !== 1) {
        fail(`unsupported debug format version ${debug.formatVersion}; expected 1`);
    }
    // A map from another build names the wrong statements, so an unverifiable pairing is refused too.
    if (artifact.fingerprint === undefined || debug.artifactFingerprint !== artifact.fingerprint) {
        fail(
            `debug file fingerprint ${debug.artifactFingerprint ?? "(missing)"} does not match the artifact's ${artifact.fingerprint ?? "(missing)"}`,
        );
    }
    const maps = new Map<string, SourceRange[]>();
    for (const [name, entry] of Object.entries(debug.functions)) {
        const asm = artifact.functions.find((group) => isRecord(group) && group.name === name)
            ?.arkade?.asm;
        if (!Array.isArray(asm)) fail(`debug file maps no covenant '${name}'`);
        if (!isRecord(entry) || !Array.isArray(entry.sourceMap)) {
            fail(`debug file: covenant '${name}' needs a sourceMap array`);
        }
        const copies = entry.sourceMap.map((range) => {
            if (
                !isRecord(range) ||
                !isPair(range.asm) ||
                !isPair(range.start) ||
                !isPair(range.end) ||
                range.asm[0] > range.asm[1] ||
                range.asm[1] > asm.length ||
                (range.message !== undefined && typeof range.message !== "string")
            ) {
                fail(
                    `debug file: covenant '${name}' has a malformed range ${JSON.stringify(range)}`,
                );
            }
            return { ...range, asm: [...range.asm], start: [...range.start], end: [...range.end] };
        });
        maps.set(name, copies as SourceRange[]);
    }
    return maps;
}

function claim(seen: Set<string>, name: string, kind: string): void {
    if (seen.has(name)) fail(`duplicate ${kind} '${name}'`);
    seen.add(name);
}

function inputDef(name: string, type: string): InputDef {
    return { name, type: argType(type) };
}

function argType(arkType: string): ArkadeArgType {
    if (!Object.hasOwn(ARKADE_TYPE_ENCODINGS, arkType)) fail(`unknown type '${arkType}'`);
    return arkType as ArkadeArgType;
}

/** `int[2][3]` → `["int[3]", 2]`: the first size is the outermost. */
function arrayParts(type: string): [string, number] {
    const [, base, size, inner] = /^([^[\]]+)\[(\d+)\]((?:\[\d+\])*)$/.exec(type) ?? [];
    const length = Number(size);
    return Number.isSafeInteger(length) && length > 0 ? [base + inner, length] : [type, 0];
}

// One budget per artifact read, and one for the layouts of all of `contracts` as written, charged
// per generated name and per array type parsed: nesting and struct fan-out multiply.
const MAX_LAYOUT_CHARS = 1 << 18;

function flatten(
    param: ArtifactParameter,
    structs: Map<string, ArtifactStruct>,
    budget: { left: number },
    stack: string[] = [],
): InputDef[] {
    if (!isNamed(param)) fail("parameter needs a name and a type");

    budget.left -= param.name.length + (param.type.includes("[") ? param.type.length : 0);
    if (budget.left < 0) fail(`layouts exceed ${MAX_LAYOUT_CHARS} name characters`);
    const [element, length] = arrayParts(param.type);
    if (budget.left < length) fail(`layouts exceed ${MAX_LAYOUT_CHARS} name characters`);
    if (length > 0) {
        return Array.from({ length }, (_, index) =>
            flatten({ name: `${param.name}.${index}`, type: element }, structs, budget, stack),
        ).flat();
    }
    if (param.type.includes("[") || param.type.includes("]")) {
        fail(`invalid array type '${param.type}'`);
    }

    if (Object.hasOwn(NATIVE_STRUCTS, param.type)) {
        return NATIVE_STRUCTS[param.type].flatMap(([field, type]) =>
            flatten({ name: `${param.name}.${field}`, type }, structs, budget, stack),
        );
    }

    const declared = structs.get(param.type);
    if (declared) {
        if (stack.includes(param.type)) fail(`recursive struct layout '${param.type}'`);
        return declared.fields.flatMap((field) =>
            flatten({ name: `${param.name}.${field.name}`, type: field.type }, structs, budget, [
                ...stack,
                param.type,
            ]),
        );
    }

    return [inputDef(param.name, param.type)];
}

/**
 * The scalars of `fields` in place, arrays by index and structs in field order, against a fresh
 * layout budget.
 * @internal
 */
export function flattenFields(fields: ArtifactParameter[], structs: ArtifactStruct[]): InputDef[] {
    const byName = new Map(structs.map((struct) => [struct.name, struct] as const));
    const budget = { left: MAX_LAYOUT_CHARS };
    return fields.flatMap((field) => flatten(field, byName, budget));
}

/** Artifact opcodes are `OP_`-prefixed; @scure keeps that prefix only on OP_0..OP_16. */
function opcodeToken(token: string): AsmToken {
    const base = token.slice(3);
    const name = base === "0" || /^([1-9]|1[0-6])$/.test(base) ? token : base;
    if (!Object.hasOwn(ARKADE_OPS, name)) {
        fail(`opcode '${token}' is not in this SDK's table`);
    }
    return name as AsmToken;
}

/** `SingleSig(<sellerPk>,<exit>)` → `contract_SingleSig_sellerPk_exit`. */
function instantiationParam(body: string): string {
    return `contract_${body.replace(/[^A-Za-z0-9]+/g, "_")}`.replace(/_+$/, "");
}

function asmToken(token: string, instantiations: Map<string, string>): AsmToken {
    if (token.startsWith("OP_")) return opcodeToken(token);

    if (token.startsWith("<") && token.endsWith(">")) {
        const inner = token.slice(1, -1);
        if (inner.startsWith("CONTRACT:")) {
            const body = inner.slice("CONTRACT:".length);
            const name = instantiationParam(body);
            const seen = instantiations.get(name);
            if (seen !== undefined && seen !== body) {
                fail(`instantiations '${seen}' and '${body}' both map to parameter '${name}'`);
            }
            instantiations.set(name, body);
            return `$${name}`;
        }
        if (inner.startsWith("VTXO:")) {
            fail(`'${token}' is not a placeholder; the compiler emits <CONTRACT:…>`);
        }
        if (
            inner.startsWith("EMULATOR_KEY:") ||
            inner === "OPERATOR_KEY" ||
            inner.startsWith("OPERATOR_KEY:")
        ) {
            fail(`${token} is a signer role and cannot appear in a covenant`);
        }
        return `$${inner}`;
    }

    if (token.startsWith("0x")) return hex.decode(token.slice(2));
    try {
        return BigInt(token);
    } catch {
        fail(`unrecognized assembly token '${token}'`);
    }
}

const digest = (text: string) => `sha256:${hex.encode(sha256(new TextEncoder().encode(text)))}`;

/**
 * The `codeHash` arkadec writes: SHA-256 of the compact JSON of every field but the five dropped
 * here, in the artifact's own key order, and the artifact parsed back from that JSON, so what is
 * read is exactly what was hashed. 0.1.0 and 0.1.1 hash the fields as written, 0.2.0 the copy
 * {@link canonical} renames.
 * ponytail: the as-written hash only reads parents compiled by 0.1.0 and 0.1.1; drop it with them.
 */
function codeHashes(
    artifact: CompilerArtifact,
    budget: { left: number },
): { hashes: string[]; read: CompilerArtifact; unhashed?: string } {
    const { source, compiler, updatedAt, fingerprint, codeHash, ...scripts } =
        artifact as CompilerArtifact & Record<string, unknown>;
    const text = JSON.stringify(scripts);
    const hashes = [digest(text)];
    let unhashed: string | undefined;
    try {
        hashes.push(digest(JSON.stringify(canonical(JSON.parse(text), budget))));
    } catch (error) {
        // A copy that does not rename one-to-one matches only an as-written pin.
        unhashed = String(error instanceof Error ? error.message : error).replace(
            /^programFromArtifact: /,
            "",
        );
    }
    return { hashes, read: JSON.parse(text), unhashed };
}

/**
 * arkadec's canonical copy, renamed in place: every identifier becomes `$` and its position, each
 * `<CONTRACT:Name(…)>` names its child by `codeHash`, and `contracts` goes. `readArtifact` refuses
 * the duplicate names that would rename two alike.
 */
function canonical(artifact: CompilerArtifact, budget: { left: number }): CompilerArtifact {
    const structs = artifact.structs ?? [];
    const structNames = new Map(structs.map((struct, k) => [struct.name, `$${k}`] as const));
    const groups = new Map(artifact.functions.map((group, g) => [group.name, `$${g}`] as const));
    const pins = artifact.contracts ?? {};
    const retype = (type: string) => {
        const base = type.split("[", 1)[0];
        return (structNames.get(base) ?? base) + type.slice(base.length);
    };
    // Only identifiers: another name could read as something else under the same copy, such as
    // `EMULATOR_KEY:f` as the emulator, or a leaf named `0` ahead of the others in the tree.
    const name = (item: { name: string }, index: number) => {
        if (typeof item.name !== "string" || !/^[A-Za-z]\w*$/.test(item.name)) {
            fail(`codeHash: '${item.name}' is not an identifier`);
        }
        item.name = `$${index}`;
    };
    const rename = (item: ArtifactParameter, i: number) => {
        name(item, i);
        item.type = retype(item.type);
    };
    const layout = (budget: { left: number }) => {
        const byName = new Map(structs.map((struct) => [struct.name, struct] as const));
        return artifact.constructorInputs.flatMap((input) => flatten(input, byName, budget));
    };
    const before = layout(budget);
    structs.forEach((struct, k) => {
        name(struct, k);
        struct.fields.forEach(rename);
    });
    artifact.constructorInputs.forEach((input, i) => {
        if (input.name === "OPERATOR_KEY" || input.name === "OPERATOR_EXIT_DELAY") {
            fail(`codeHash: constructor input '${input.name}' is reserved`);
        }
        rename(input, i);
    });
    // Renaming keeps the layout, so `before` already bounds this one: the list pays once.
    const after = layout({ left: MAX_LAYOUT_CHARS });
    const paths = new Map(before.map((input, i) => [input.name, after[i].name] as const));

    const known = (names: Map<string, string>, name: string) =>
        names.get(name) ?? fail(`codeHash: unknown name '${name}'`);
    const placeholder = (token: string) =>
        token.startsWith("<") && token.endsWith(">")
            ? `<${known(paths, token.slice(1, -1))}>`
            : token;
    const token = (token: string): string => {
        if (!token.startsWith("<") || !token.endsWith(">")) return token;
        const inner = token.slice(1, -1);
        if (inner === "OPERATOR_KEY" || inner === "OPERATOR_EXIT_DELAY") return token;
        if (inner.startsWith("OPERATOR_KEY:")) {
            return `<OPERATOR_KEY:${known(groups, inner.slice("OPERATOR_KEY:".length))}>`;
        }
        const tweak = /^TWEAK:([^:]*):(.*)$/s.exec(inner);
        if (tweak) return `<TWEAK:${known(paths, tweak[1])}:${known(groups, tweak[2])}>`;
        const child = /^CONTRACT:([^(]*)\((.*)\)$/s.exec(inner);
        if (child) {
            const [, name, args] = child;
            const hash = Object.hasOwn(pins, name) ? pins[name] : fail(`unpinned ${name}`);
            const renamed = args.split(",").map((arg) => arg.split(" ").map(placeholder).join(" "));
            return `<CONTRACT:${hash}(${renamed.join(",")})>`;
        }
        return placeholder(token);
    };

    artifact.contractName = "";
    delete artifact.contracts;
    artifact.functions.forEach((group, g) => {
        name(group, g);
        if (group.arkade) {
            group.arkade.inputs.forEach(rename);
            group.arkade.asm = group.arkade.asm.map(token);
        }
        group.leaves.forEach((leaf, l) => {
            name(leaf, l);
            leaf.witness?.forEach(rename);
            leaf.asm = leaf.asm.map(token);
        });
    });
    return artifact;
}

/** A `<CONTRACT:…>` argument: a parent param, by name, or a literal of the child param's type. */
function instantiationArg(
    token: string,
    def: InputDef,
    params: ReadonlySet<string>,
): string | ArkadeParamValue {
    if (token.startsWith("<") && token.endsWith(">")) {
        const name = token.slice(1, -1);
        if (!params.has(name)) {
            fail(`instantiation argument '${token}' is not a constructor parameter`);
        }
        return name;
    }
    const value = token.startsWith("0x")
        ? hex.decode(token.slice(2))
        : token === "true" || token === "false"
          ? BigInt(token === "true")
          : /^\d+$/.test(token)
            ? BigInt(token)
            : fail(`computed instantiation argument '${token}'`);
    validateParamValue(def, value);
    return value;
}

// ponytail: a child reached along several paths is read, and later compiled, once per path, so a
// list that shares children across levels grows exponentially. These cap the expanded tree: its
// children, for the fixed cost of each, and the size of their programs as `stringifyProgram`
// writes them, for the cost that grows with each. Memoize by code hash (and by mapped values when
// compiling) if legitimate trees outgrow them.
const MAX_INSTANTIATIONS = 256;
const MAX_INSTANTIATED_CHARS = 1 << 20;

/** `options.contracts` by code hash, and why any of them has no 0.2.0 one. */
interface Supplied {
    byHash: Map<string, CompilerArtifact>;
    unhashed: string[];
}

/** Budgets shared by every artifact one read reaches, and how all of them read operator keys. */
interface ReadContext {
    links: number;
    chars: number;
    singleOperatorKey: boolean;
}

/** Resolve `<CONTRACT:body>` in `parent` to the supplied artifact its pin names, read in turn. */
function link(
    parent: CompilerArtifact,
    params: ReadonlySet<string>,
    body: string,
    supplied: Supplied,
    tree: ReadContext,
): Instantiation {
    const [, name, list] = body.match(/^([A-Za-z]\w*)\((.*)\)$/) ?? fail(`malformed '${body}'`);
    if (--tree.links < 0) {
        fail(`more than ${MAX_INSTANTIATIONS} instantiated contracts, counted once per path`);
    }
    const pins = parent.contracts;
    const pin = isRecord(pins) && Object.hasOwn(pins, name) ? pins[name] : undefined;
    if (typeof pin !== "string") {
        fail(
            `${parent.contractName} pins no code hash for ${name}; recompile ${parent.contractName} with arkadec 0.1.0 or later`,
        );
    }
    const child = supplied.byHash.get(pin);
    if (child === undefined) {
        const unhashed = supplied.unhashed.length
            ? `; these have no arkadec 0.2.0 code hash: ${supplied.unhashed.join(", ")}`
            : "";
        fail(
            supplied.byHash.size === 0
                ? `${parent.contractName} instantiates ${name}; pass its artifact in \`contracts\``
                : `no artifact in \`contracts\` has the code hash ${parent.contractName} pins for ${name} (${pin}); pass the build it was compiled against${unhashed}`,
        );
    }
    const program = readArtifact(child, undefined, supplied, tree);
    if ((tree.chars -= stringifyProgram(program).length) < 0) {
        fail(
            `instantiated programs exceed ${MAX_INSTANTIATED_CHARS} characters, counted once per path`,
        );
    }
    const structs = new Map((child.structs ?? []).map((struct) => [struct.name, struct] as const));
    const layout = { left: MAX_LAYOUT_CHARS };
    const inputs = child.constructorInputs.flatMap((input) => flatten(input, structs, layout));
    const values = list === "" ? [] : list.split(",");
    if (values.length !== inputs.length) {
        fail(
            `${name} takes ${inputs.length} constructor argument(s); ${parent.contractName} passes ${values.length}`,
        );
    }
    const args: Instantiation["args"] = Object.create(null);
    inputs.forEach((input, i) => {
        args[input.name] = instantiationArg(values[i], input, params);
    });
    return { program, args };
}

function providedWitness(witness: ArtifactWitnessElement[] | undefined): ArtifactWitnessElement[] {
    if (witness === undefined) return [];
    if (!Array.isArray(witness)) fail("leaf witness must be an array");
    return witness.filter((item) => {
        if (!isNamed(item)) fail("witness item needs a name and a type");
        const type = argType(item.type);
        if (item.injected !== undefined && typeof item.injected !== "boolean")
            fail(`witness '${item.name}': injected must be boolean`);
        if (item.injected && item.type !== "signature")
            fail(`witness '${item.name}': only infrastructure signatures can be injected`);
        if (item.encoding !== undefined && item.encoding !== ARKADE_TYPE_ENCODINGS[type])
            fail(
                `witness '${item.name}': encoding '${item.encoding}' does not match type '${item.type}'`,
            );
        return !item.injected && item.type !== "signature";
    }) as ArtifactWitnessElement[];
}

/** Every CSV operand is an encoded BIP68 sequence — a literal here, a `$param` when it is bound. */
function csvTimelock(leafName: string, operand: bigint | string): TapscriptSegment["csv"] {
    if (typeof operand === "string") return { type: "sequence", value: operand };
    const timelock = sequenceToCanonicalTimelock(operand);
    if (!timelock) {
        fail(`leaf '${leafName}': CSV literal ${operand} is not a canonical BIP68 sequence`);
    }
    return timelock;
}

/**
 * Reads `<OPERATOR_KEY:f>` as the `f`-tweaked emulator key, preceded by the server key arkd requires
 * in every non-CSV leaf unless the leaf already holds it.
 * ponytail: temporary until arkd and the emulator move to the single operator key. Deleting it
 * changes the Program, and so the address, of every 0.1.0 artifact read through it.
 */
function legacyOperatorLeaf(asm: string[]): string[] {
    const skipServer = asm.includes("OP_CHECKSEQUENCEVERIFY") || asm.includes("<OPERATOR_KEY>");
    const server = skipServer ? [] : ["<OPERATOR_KEY>", "OP_CHECKSIGVERIFY"];
    return asm.flatMap((token) =>
        token.startsWith("<OPERATOR_KEY:")
            ? [...server, token.replace("OPERATOR_KEY:", "EMULATOR_KEY:")]
            : [token],
    );
}

/** `artifact` with every leaf spelled out as `singleOperatorKey: false` reads it. */
export function withLegacyOperatorLeaves(artifact: CompilerArtifact): CompilerArtifact {
    return {
        ...artifact,
        functions: artifact.functions.map((group) => ({
            ...group,
            leaves: group.leaves.map((leaf) => ({ ...leaf, asm: legacyOperatorLeaf(leaf.asm) })),
        })),
    };
}

/** `condition? · timelock? · N-of-N`. Anything else is refused. */
function parseLeaf(
    leaf: ArtifactLeaf,
    hasCovenant: boolean,
    instantiations: Map<string, string>,
    extras: ArtifactWitnessElement[],
    singleOperatorKey: boolean,
    group: string,
): TapscriptSegment {
    const asm = singleOperatorKey ? leaf.asm : legacyOperatorLeaf(leaf.asm);
    let index = 0;

    let condition: AsmToken[] | undefined;
    const hashIndex =
        asm[0] === "OP_SIZE" && (asm[1] === "20" || asm[1] === "32") && asm[2] === "OP_EQUALVERIFY"
            ? 3
            : 0;
    if (HASH_OPCODES.has(asm[hashIndex]) && asm[hashIndex + 2] === "OP_EQUAL") {
        if (asm[hashIndex + 3] !== "OP_VERIFY")
            fail(`leaf '${leaf.name}': hash condition must end in OP_VERIFY`);
        // The SDK appends VERIFY when it builds the closure.
        condition = asm.slice(0, hashIndex + 3).map((token) => asmToken(token, instantiations));
        index = hashIndex + 4;
    }

    let csv: TapscriptSegment["csv"];
    let cltv: TapscriptSegment["cltv"];
    if (asm.length >= index + 3 && asm[index + 2] === "OP_DROP") {
        // rc.1 names the exit delay SERVER_EXIT_DELAY.
        const operand =
            asm[index] === "<SERVER_EXIT_DELAY>"
                ? "$OPERATOR_EXIT_DELAY"
                : asm[index].startsWith("<") && asm[index].endsWith(">")
                  ? `$${asm[index].slice(1, -1)}`
                  : BigInt(asm[index]);
        if (asm[index + 1] === "OP_CHECKSEQUENCEVERIFY") csv = csvTimelock(leaf.name, operand);
        else if (asm[index + 1] === "OP_CHECKLOCKTIMEVERIFY") cltv = operand;
        else fail(`leaf '${leaf.name}': unexpected timelock opcode ${asm[index + 1]}`);
        index += 3;
    }

    const signers: SignerRef[] = [];
    let emulator: string | undefined;
    let emulatorIndex: number | undefined;
    let operatorTweaked = false;
    while (index < asm.length) {
        const key = asm[index];
        const terminator = asm[index + 1];
        const last = terminator === "OP_CHECKSIG";
        if (last !== (index + 2 === asm.length)) {
            fail(`leaf '${leaf.name}': only the final signer must end in OP_CHECKSIG`);
        }
        if (!last && terminator !== "OP_CHECKSIGVERIFY") {
            fail(`leaf '${leaf.name}': expected CHECKSIG after '${key}', found '${terminator}'`);
        }
        if (!key.startsWith("<") || !key.endsWith(">")) {
            fail(`leaf '${leaf.name}': unsupported key operand '${key}'`);
        }
        const inner = key.slice(1, -1);
        if (inner === "OPERATOR_KEY") signers.push("$operatorKey");
        else if (inner.startsWith("OPERATOR_KEY:")) {
            if (!hasCovenant) fail(`leaf '${leaf.name}': ${key} needs a covenant`);
            // The checks the default read makes on the `<EMULATOR_KEY:f>` it rewrites this to.
            if (operatorTweaked || emulator !== undefined) {
                fail(`leaf '${leaf.name}': duplicate emulator signer`);
            }
            operatorTweaked = true;
            const fn = inner.slice("OPERATOR_KEY:".length);
            if (fn !== group) {
                fail(`leaf '${leaf.name}': emulator covenant '${fn}' must match group '${group}'`);
            }
            signers.push({ tweak: "$operatorKey", fn });
        } else if (inner.startsWith("TWEAK:")) {
            const [, base, fn] = inner.match(/^TWEAK:([^:]+):([^:]+)$/) ?? [];
            if (!base || !fn) fail(`leaf '${leaf.name}': malformed tweak '${key}'`);
            signers.push({ tweak: `$${base}`, fn });
        } else if (inner.startsWith("EMULATOR_KEY:")) {
            if (!hasCovenant) fail(`leaf '${leaf.name}': ${key} needs a covenant`);
            if (emulator !== undefined || operatorTweaked) {
                fail(`leaf '${leaf.name}': duplicate emulator signer`);
            }
            emulator = inner.slice("EMULATOR_KEY:".length);
            emulatorIndex = signers.length;
        } else signers.push(`$${inner}`);
        index += 2;
    }

    const constructorTweak = signers.some((signer) => typeof signer !== "string");
    if (hasCovenant && emulator === undefined && !constructorTweak) {
        fail(
            `leaf '${leaf.name}': covenant leaf must sign with the emulator or a tweaked constructor key`,
        );
    }
    if (signers.length === 0 && emulator === undefined)
        fail(`leaf '${leaf.name}': at least one named signer is required`);

    return {
        signers,
        ...(emulator !== undefined ? { emulator } : hasCovenant ? { emulator: null } : {}),
        ...(emulatorIndex !== undefined ? { emulatorIndex } : {}),
        ...(condition ? { asm: condition } : {}),
        ...(csv ? { csv } : {}),
        ...(cltv !== undefined ? { cltv } : {}),
        ...(extras.length > 0
            ? {
                  inputs: extras.map((item) => inputDef(item.name, item.type)),
                  witness: extras.map((item) => item.name as WitnessRef),
              }
            : {}),
    };
}

/**
 * Adds `operatorKey`, and one `bytes32` param per `<CONTRACT:Name(…)>` placeholder, which an
 * `ArkadeContract` binds to that contract's witness program when it is built. Each `Name` needs its
 * artifact in `options.contracts` and its pin in the artifact's own `contracts`, or this throws.
 * With the build's `debug` file, passed bare or as `debug`, each covenant segment also carries its
 * `sourceMap`.
 *
 * `<OPERATOR_KEY>` reads as the `operatorKey` param and `<OPERATOR_EXIT_DELAY>` as the
 * `OPERATOR_EXIT_DELAY` param. Programs built by SDK 0.5.15 and earlier name them `server` and
 * `SERVER_EXIT_DELAY`, and args may pass either name. `<OPERATOR_KEY:f>` reads as the operator
 * key followed by the emulator key tweaked by `f`'s Arkade Script, or the tweaked emulator key
 * alone in a function with a CSV, when `singleOperatorKey` is `false`.
 */
export function programFromArtifact(
    artifact: CompilerArtifact,
    options: ProgramFromArtifactOptions & { singleOperatorKey: boolean },
): Program;
/** @deprecated Pass `singleOperatorKey` explicitly. Use `false` to preserve legacy derivation. */
export function programFromArtifact(
    artifact: CompilerArtifact,
    options?: ProgramFromArtifactOptions | ContractDebugInfo,
): Program;
export function programFromArtifact(
    artifact: CompilerArtifact,
    options?: ProgramFromArtifactOptions | ContractDebugInfo,
): Program {
    const {
        debug,
        contracts = [],
        singleOperatorKey = false,
    }: ProgramFromArtifactOptions = options && "functions" in options
        ? { debug: options }
        : (options ?? {});
    const supplied: Supplied = { byHash: new Map(), unhashed: [] };
    // ponytail: one budget for the whole list, charged in list order, so its layouts cost what one
    // artifact's may; an artifact whose layout does not fit what is left matches only as-written
    // pins. Resolve placeholder paths without expanding layouts if legitimate lists outgrow it.
    const layouts = { left: MAX_LAYOUT_CHARS };
    for (const child of contracts) {
        if (!isCompilerArtifact(child)) fail("each of `contracts` must be an arkadec artifact");
        const { hashes, read, unhashed } = codeHashes(child, layouts);
        for (const hash of hashes) supplied.byHash.set(hash, read);
        if (unhashed !== undefined) supplied.unhashed.push(`${child.contractName} (${unhashed})`);
    }
    return readArtifact(artifact, debug, supplied, {
        links: MAX_INSTANTIATIONS,
        chars: MAX_INSTANTIATED_CHARS,
        singleOperatorKey,
    });
}

function readArtifact(
    artifact: CompilerArtifact,
    debug: ContractDebugInfo | undefined,
    supplied: Supplied,
    tree: ReadContext,
): Program {
    if (!isCompilerArtifact(artifact)) {
        fail(
            "expected a complete arkadec artifact with contractName, constructorInputs, and non-empty functions",
        );
    }
    if (artifact.formatVersion !== undefined && artifact.formatVersion !== 1) {
        fail(`unsupported artifact format version ${artifact.formatVersion}; expected 1`);
    }
    const maps = debug === undefined ? undefined : sourceMaps(artifact, debug);

    const structs = artifact.structs ?? [];
    const structNames = new Set<string>();
    for (const struct of structs) {
        if (!isRecord(struct) || typeof struct.name !== "string" || !Array.isArray(struct.fields)) {
            fail("struct needs a name and fields array");
        }
        const fields = new Set<string>();
        for (const field of struct.fields) {
            if (!isNamed(field)) fail(`struct '${struct.name}': field needs a name and type`);
            claim(fields, field.name, "struct field");
        }
        if (
            Object.hasOwn(ARKADE_TYPE_ENCODINGS, struct.name) ||
            Object.hasOwn(NATIVE_STRUCTS, struct.name)
        ) {
            fail(`struct name '${struct.name}' shadows a built-in type`);
        }
        claim(structNames, struct.name, "struct");
    }
    const structsByName = new Map(structs.map((struct) => [struct.name, struct] as const));
    const budget = { left: MAX_LAYOUT_CHARS };
    // rc.1 reserved SERVER_KEY for the server key; 0.1.0 frees it, and a constructor input of
    // that name is then an ordinary key.
    const serverRole = !artifact.constructorInputs.some(
        (input) => isNamed(input) && input.name === "SERVER_KEY",
    );
    const roles = (asm: string[]) =>
        serverRole
            ? asm.map((token) => (token === "<SERVER_KEY>" ? "<OPERATOR_KEY>" : token))
            : asm;

    const instantiations = new Map<string, string>();
    const functions: Record<string, ArkadeFunction> = Object.create(null);
    const groups = new Set<string>();
    const leafNames = new Set<string>();

    for (const group of artifact.functions) {
        claim(groups, group.name, "spend group");
        if (
            group.arkade !== undefined &&
            (!isRecord(group.arkade) ||
                !Array.isArray(group.arkade.inputs) ||
                !Array.isArray(group.arkade.asm) ||
                !group.arkade.asm.every((t) => typeof t === "string"))
        ) {
            fail(`group '${group.name}': covenant needs inputs and string assembly arrays`);
        }
        const covenantInputs = (group.arkade?.inputs ?? []).flatMap((input) =>
            flatten(input, structsByName, budget),
        );
        const sourceMap = maps?.get(group.name);
        const arkadeScript = group.arkade
            ? {
                  asm: roles(group.arkade.asm).map((token) => asmToken(token, instantiations)),
                  ...(covenantInputs.length > 0 ? { inputs: covenantInputs } : {}),
                  // Covenant witness is reverse declaration order.
                  witness: covenantInputs.map((field) => field.name as WitnessRef).reverse(),
                  ...(sourceMap ? { sourceMap } : {}),
              }
            : undefined;

        const covenantNames = new Set<string>();
        for (const input of covenantInputs) claim(covenantNames, input.name, "covenant input");
        for (const leaf of group.leaves) {
            if (
                !isRecord(leaf) ||
                typeof leaf.name !== "string" ||
                leaf.name.length === 0 ||
                !Array.isArray(leaf.asm) ||
                leaf.asm.length === 0 ||
                !leaf.asm.every((t) => typeof t === "string")
            ) {
                fail(`group '${group.name}': leaf needs a name and non-empty string assembly`);
            }
            const name = leaf.name;
            claim(leafNames, name, "function name");
            const extras = providedWitness(leaf.witness);
            for (const input of extras) {
                if (leaf.asm.includes(`<${input.name}>`)) {
                    fail(
                        `leaf '${leaf.name}': call input '${input.name}' is a script operand; it must be a constructor binding to derive a fixed Taproot tree`,
                    );
                }
            }
            const witnessNames = new Set<string>();
            for (const item of leaf.witness ?? []) claim(witnessNames, item.name, "leaf witness");
            const tapscript = parseLeaf(
                { ...leaf, asm: roles(leaf.asm) },
                group.arkade !== undefined,
                instantiations,
                extras,
                tree.singleOperatorKey,
                group.name,
            );
            if (
                tapscript.emulator !== undefined &&
                tapscript.emulator !== null &&
                tapscript.emulator !== group.name
            ) {
                fail(
                    `leaf '${leaf.name}': emulator covenant '${tapscript.emulator}' must match group '${group.name}'`,
                );
            }
            const signatures = (leaf.witness ?? [])
                .filter((item) => item.type === "signature" && !item.injected)
                .map((item) => inputDef(item.name, item.type));
            if (signatures.length > 0) tapscript.signatures = signatures;
            functions[name] = {
                group: group.name,
                tapscript,
                ...(arkadeScript ? { arkadeScript } : {}),
            };
        }
    }

    // The SDK binds the operator key and exit delay. Their names in SDK 0.5.15 and earlier stay
    // reserved too, because args may still pass them.
    const reserved = ["operatorKey", "OPERATOR_EXIT_DELAY", "server", "SERVER_EXIT_DELAY"];
    for (const input of artifact.constructorInputs) {
        if (isNamed(input) && reserved.includes(input.name)) {
            fail(`constructor input '${input.name}' is reserved by the SDK; rename it`);
        }
    }
    const params: InputDef[] = [
        ...artifact.constructorInputs.flatMap((input) => flatten(input, structsByName, budget)),
        { name: "operatorKey", type: "pubkey" },
        ...(Object.values(functions).some(
            (fn) => fn.tapscript.csv?.value === "$OPERATOR_EXIT_DELAY",
        )
            ? [{ name: "OPERATOR_EXIT_DELAY", type: "int" as const }]
            : []),
        ...[...instantiations.keys()].map((name) => ({
            name,
            type: "bytes32" as const,
        })),
    ];
    const paramNames = new Set<string>();
    for (const param of params) claim(paramNames, param.name, "program parameter");
    const linked: Record<string, Instantiation> = Object.create(null);
    for (const [name, body] of instantiations) {
        linked[name] = link(artifact, paramNames, body, supplied, tree);
    }

    return {
        version: SUPPORTED_PROGRAM_VERSION,
        name: artifact.contractName,
        params,
        functions,
        ...(instantiations.size > 0 ? { [INSTANTIATED]: linked } : {}),
    };
}
