import type { ArtifactParameter, ArtifactStruct } from "../artifact.js";
import { flattenFields, NATIVE_STRUCTS } from "../artifact.js";
import { getOpcodeValue, OP } from "../opcodes.js";
import { ARKADE_TYPE_ENCODINGS } from "../program.js";
import type { CompilerArtifact } from "../artifact.js";
import { type Json, jsonId, parseJson, toJson } from "./json.js";
import { errorText, fail, type TemplateStage } from "./types.js";

export interface Field {
    name: string;
    type: string;
}
export interface WitnessItem {
    name: string;
    type: string;
    encoding: string;
    injected?: true;
}
export interface Leaf {
    name: string;
    asm: string[];
    witness: WitnessItem[];
}
export interface ContractFunction {
    name: string;
    arkade?: { inputs: Field[]; asm: string[] };
    leaves: Leaf[];
}
export interface Definition {
    contractName: string;
    constructorInputs: Field[];
    structs: { name: string; fields: Field[] }[];
    functions: ContractFunction[];
}

const MAX_ARRAY = 1024;
export const MAX_SCRIPT_NUM = 2 ** 53 - 1;

/** Whether `n` is beyond the largest script number the SDK encodes. */
export const scriptNumOutOfRange = (n: bigint) =>
    n > BigInt(MAX_SCRIPT_NUM) || n < -BigInt(MAX_SCRIPT_NUM);

/** Whether `op` is a data push (`OP_PUSHBYTES_n` to `OP_PUSHDATA4`). */
export const isPush = (op: number) => op >= 0x01 && op <= 0x4e;
const ENCODINGS = ["schnorr-64", "raw", "raw-20", "raw-32", "scriptnum"];
const METADATA = [
    "formatVersion",
    "source",
    "compiler",
    "updatedAt",
    "fingerprint",
    "codeHash",
    "contracts",
];
const KEY_ALIASES: Record<string, string> = {
    SERVER_KEY: "OPERATOR_KEY",
    COSIGNER_KEY: "BATCH_COSIGNER_KEY",
    ENCRYPTION_KEY: "SEALING_KEY",
    SERVER_EXIT_DELAY: "OPERATOR_EXIT_DELAY",
};
const ARRAY_TYPE = /^([a-z0-9]+)\[([1-9][0-9]*)\]$/;
export const DECIMAL = /^(0|-?[1-9][0-9]*)$/;
export const HEX = /^0x([0-9a-f]{2})+$/;
export const PLACEHOLDER = /^<([^<>]+)>$/;
export const CHILD_PROGRAM = /^<(CONTRACT:[A-Za-z_][A-Za-z0-9_]*\([^()\s]*\))>$/;

/** Names the arkade assembler also takes for these opcodes. */
const OPCODE_ALIASES = new Map([
    ["OP_FALSE", "OP_0"],
    ["OP_TRUE", "OP_1"],
    ["OP_NOP2", "OP_CHECKLOCKTIMEVERIFY"],
    ["OP_NOP3", "OP_CHECKSEQUENCEVERIFY"],
]);

/** The byte of an `OP_` token, aliases included. */
export const opcodeValue = (token: string): number | undefined =>
    token.startsWith("OP_") ? getOpcodeValue(OPCODE_ALIASES.get(token) ?? token) : undefined;

/** Whether `token` is `OP_CHECKLOCKTIMEVERIFY`, aliases included. */
export const isCLTV = (token: string) => opcodeValue(token) === OP.CHECKLOCKTIMEVERIFY;

const isScalar = (type: string) => Object.hasOwn(ARKADE_TYPE_ENCODINGS, type);
export const serviceKey = (name: string) =>
    Object.hasOwn(KEY_ALIASES, name) ? KEY_ALIASES[name] : name;

const invalid = (stage: TemplateStage, message: string): never =>
    fail(stage, "invalid_artifact", message);

type Obj = { [key: string]: Json };

function object(
    stage: TemplateStage,
    value: Json | undefined,
    what: string,
    required: string[],
    optional: string[] = [],
): Obj {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        return invalid(stage, `${what} is not an object`);
    }
    for (const key of required) {
        if (!Object.hasOwn(value, key)) invalid(stage, `${what} misses "${key}"`);
    }
    for (const key of Object.keys(value)) {
        if (!required.includes(key) && !optional.includes(key)) {
            invalid(stage, `${what} has unknown field "${key}"`);
        }
    }
    return value;
}

function name(stage: TemplateStage, value: Json | undefined, what: string): string {
    if (typeof value !== "string" || value === "") {
        return invalid(stage, `${what} must be a non-empty string`);
    }
    return value;
}

function strings(stage: TemplateStage, value: Json | undefined, what: string): string[] {
    if (!Array.isArray(value)) return invalid(stage, `${what} is not an array`);
    return value.map((item) =>
        typeof item === "string" ? item : invalid(stage, `${what} holds a non-string`),
    );
}

function fields(stage: TemplateStage, value: Json | undefined, what: string): Field[] {
    if (!Array.isArray(value)) return invalid(stage, `${what}s is not an array`);
    const seen = new Set<string>();
    return value.map((item) => {
        const entry = object(stage, item, what, ["name", "type"]);
        const field = {
            name: name(stage, entry.name, `${what} name`),
            type: name(stage, entry.type, `${what} type`),
        };
        if (seen.has(field.name)) invalid(stage, `duplicate ${what} "${field.name}"`);
        seen.add(field.name);
        return field;
    });
}

/** A scalar, a bounded array of scalars or a declared struct. */
function validType(type: string, structs: Set<string>): boolean {
    const array = ARRAY_TYPE.exec(type);
    if (array) return Number(array[2]) <= MAX_ARRAY && isScalar(array[1]);
    return isScalar(type) || structs.has(type) || Object.hasOwn(NATIVE_STRUCTS, type);
}

/** The scalar fields of `fields` in place: arrays as `name.0`, structs as `name.field`. */
export function flatFields(
    def: Pick<Definition, "structs">,
    fields: Field[],
    stage: TemplateStage = "compile",
): Field[] {
    try {
        return flattenFields(fields as ArtifactParameter[], def.structs as ArtifactStruct[]);
    } catch (error) {
        return invalid(stage, errorText(error).replace(/^programFromArtifact: /, ""));
    }
}

function parseLeaf(stage: TemplateStage, value: Json): Leaf {
    const leaf = object(stage, value, "leaf", ["name", "asm", "witness"]);
    const items = leaf.witness;
    if (!Array.isArray(items)) return invalid(stage, "witness is not an array");
    const seen = new Set<string>();
    return {
        name: name(stage, leaf.name, "leaf name"),
        asm: strings(stage, leaf.asm, "asm"),
        witness: items.map((raw) => {
            const entry = object(
                stage,
                raw,
                "witness item",
                ["name", "type", "encoding"],
                ["injected"],
            );
            const item: WitnessItem = {
                name: name(stage, entry.name, "witness name"),
                type: entry.type as string,
                encoding: entry.encoding as string,
            };
            if (
                typeof item.type !== "string" ||
                (item.type !== "signature" && !isScalar(item.type))
            ) {
                invalid(stage, `unsupported witness type ${JSON.stringify(entry.type)}`);
            }
            if (typeof item.encoding !== "string" || !ENCODINGS.includes(item.encoding)) {
                invalid(stage, `unsupported witness encoding ${JSON.stringify(entry.encoding)}`);
            }
            if (Object.hasOwn(entry, "injected")) {
                if (typeof entry.injected !== "boolean")
                    invalid(stage, "injected is not a boolean");
                if (entry.injected) item.injected = true;
            }
            if (seen.has(item.name)) invalid(stage, `duplicate witness item "${item.name}"`);
            seen.add(item.name);
            return item;
        }),
    };
}

function parseFunction(stage: TemplateStage, value: Json, structs: Set<string>): ContractFunction {
    const entry = object(stage, value, "function", ["name", "leaves"], ["arkade"]);
    const fn: ContractFunction = { name: name(stage, entry.name, "function name"), leaves: [] };
    if (Object.hasOwn(entry, "arkade")) {
        const cov = object(stage, entry.arkade, "arkade", ["inputs", "asm"]);
        const inputs = fields(stage, cov.inputs, "arkade input");
        for (const input of inputs) {
            if (!validType(input.type, structs)) {
                invalid(stage, `unsupported arkade input type "${input.type}"`);
            }
        }
        fn.arkade = { inputs, asm: strings(stage, cov.asm, "asm") };
    }
    if (!Array.isArray(entry.leaves) || entry.leaves.length === 0) {
        invalid(stage, `function "${fn.name}" needs leaves`);
    }
    const seen = new Set<string>();
    for (const raw of entry.leaves as Json[]) {
        const leaf = parseLeaf(stage, raw);
        if (seen.has(leaf.name)) invalid(stage, `duplicate leaf "${leaf.name}"`);
        seen.add(leaf.name);
        fn.leaves.push(leaf);
    }
    return fn;
}

/** A field can only use a struct declared before it. */
function parseStructs(stage: TemplateStage, value: Json): Definition["structs"] {
    if (!Array.isArray(value)) return invalid(stage, "structs is not an array");
    const declared = new Set<string>();
    const out: Definition["structs"] = [];
    for (const raw of value) {
        const entry = object(stage, raw, "struct", ["name", "fields"]);
        const struct = {
            name: name(stage, entry.name, "struct name"),
            fields: [] as Field[],
        };
        if (out.some((other) => other.name === struct.name)) {
            invalid(stage, `duplicate struct "${struct.name}"`);
        }
        struct.fields = fields(stage, entry.fields, "struct field");
        for (const field of struct.fields) {
            if (!validType(field.type, declared))
                invalid(stage, `unsupported type "${field.type}"`);
        }
        declared.add(struct.name);
        out.push(struct);
    }
    return out;
}

const hasCovenant = (def: Definition, fn: string) =>
    def.functions.some((f) => f.name === fn && f.arkade !== undefined);

/** Covenant inputs reach the VM on the stack and are never placeholders. */
function checkAsm(
    stage: TemplateStage,
    def: Definition,
    tokens: string[],
    names: Map<string, string>,
    covenant: boolean,
): void {
    for (const token of tokens) {
        if (token.startsWith("OP_")) {
            const op = opcodeValue(token);
            if (op === undefined) invalid(stage, `unknown opcode "${token}"`);
            else if (isPush(op)) invalid(stage, `push opcode "${token}"`);
        } else if (DECIMAL.test(token)) {
            const n = BigInt(token);
            if (scriptNumOutOfRange(n)) {
                invalid(stage, `number "${token}" out of range`);
            }
        } else if (HEX.test(token)) {
            continue;
        } else if (CHILD_PROGRAM.test(token)) {
            // ponytail: a child program is only parsed here; building one is refused at compile.
            if (!covenant || names.has(token.slice(1, -1))) {
                invalid(stage, `unsupported child program "${token}"`);
            }
        } else {
            const placeholder = PLACEHOLDER.exec(token)?.[1];
            if (placeholder === undefined) {
                invalid(stage, `unsupported token "${token}"`);
                continue;
            }
            const parts = placeholder.split(":");
            const key = serviceKey(placeholder);
            if (key === "OPERATOR_KEY" || key === "BATCH_COSIGNER_KEY") continue;
            if (key === "OPERATOR_EXIT_DELAY") {
                if (covenant) invalid(stage, `"${token}" outside a leaf`);
            } else if (
                (parts[0] === "EMULATOR_KEY" || parts[0] === "OPERATOR_KEY") &&
                parts.length === 2
            ) {
                if (!hasCovenant(def, parts[1])) {
                    invalid(stage, `"${token}" names no function with arkade`);
                }
            } else if (parts[0] === "TWEAK" && parts.length === 3) {
                if (names.get(parts[1]) !== "pubkey" || !hasCovenant(def, parts[2])) {
                    invalid(stage, `bad tweak "${token}"`);
                }
            } else if (parts.length === 1) {
                if (!names.has(placeholder)) invalid(stage, `unknown placeholder "${token}"`);
            } else {
                invalid(stage, `unsupported placeholder "${token}"`);
            }
        }
    }
}

/** Validates a decoded contract definition (metadata already removed). */
export function parseDefinition(value: Json, stage: TemplateStage): Definition {
    const entry = object(
        stage,
        value,
        "definition",
        ["contractName", "constructorInputs", "functions"],
        ["structs"],
    );
    const def: Definition = {
        contractName: name(stage, entry.contractName, "contractName"),
        constructorInputs: fields(stage, entry.constructorInputs, "constructor input"),
        structs: Object.hasOwn(entry, "structs") ? parseStructs(stage, entry.structs) : [],
        functions: [],
    };
    const structNames = new Set(def.structs.map((struct) => struct.name));
    for (const input of def.constructorInputs) {
        if (!validType(input.type, structNames)) invalid(stage, `unsupported type "${input.type}"`);
    }
    const names = new Map<string, string>();
    for (const field of flatFields(def, def.constructorInputs, stage)) {
        if (names.has(field.name)) invalid(stage, `duplicate constructor field "${field.name}"`);
        if (serviceKey(field.name) === "OPERATOR_EXIT_DELAY") {
            invalid(stage, `constructor field "${field.name}" is reserved`);
        }
        names.set(field.name, field.type);
    }

    if (!Array.isArray(entry.functions) || entry.functions.length === 0) {
        invalid(stage, "functions must be a non-empty array");
    }
    const all = new Set(structNames);
    for (const raw of entry.functions as Json[]) {
        const fn = parseFunction(stage, raw, all);
        if (def.functions.some((other) => other.name === fn.name)) {
            invalid(stage, `duplicate function "${fn.name}"`);
        }
        def.functions.push(fn);
    }
    for (const fn of def.functions) {
        if (fn.arkade) checkAsm(stage, def, fn.arkade.asm, names, true);
        for (const leaf of fn.leaves) checkAsm(stage, def, leaf.asm, names, false);
    }
    return def;
}

/** The form the id commits to: structs always present, `arkade` and `injected` only when set. */
export function definitionJson(def: Definition): Json {
    const fieldList = (list: Field[]): Json => list.map(({ name, type }) => ({ name, type }));
    return {
        contractName: def.contractName,
        constructorInputs: fieldList(def.constructorInputs),
        structs: def.structs.map((struct) => ({
            name: struct.name,
            fields: fieldList(struct.fields),
        })),
        functions: def.functions.map((fn) => ({
            name: fn.name,
            ...(fn.arkade && {
                arkade: { inputs: fieldList(fn.arkade.inputs), asm: fn.arkade.asm },
            }),
            leaves: fn.leaves.map((leaf) => ({
                name: leaf.name,
                asm: leaf.asm,
                witness: leaf.witness.map((item) => ({
                    name: item.name,
                    type: item.type,
                    encoding: item.encoding,
                    ...(item.injected && { injected: true }),
                })),
            })),
        })),
    };
}

/** Parses a compiler artifact, dropping its metadata, and derives its id. */
export function readArtifact(
    artifact: CompilerArtifact | string,
    stage: TemplateStage,
): { id: string; definition: Definition } {
    let json: Json;
    try {
        if (typeof artifact === "string") {
            json = parseJson(artifact);
        } else {
            // The dropped metadata is never read, so it need not be strict JSON.
            const kept = Object.fromEntries(
                Object.entries(artifact).filter(([key]) => !METADATA.includes(key)),
            );
            json = toJson(kept);
        }
    } catch (error) {
        return invalid(stage, errorText(error));
    }
    if (json === null || typeof json !== "object" || Array.isArray(json)) {
        return invalid(stage, "not an object");
    }
    const body: Obj = Object.create(null);
    for (const key of Object.keys(json)) if (!METADATA.includes(key)) body[key] = json[key];
    const definition = parseDefinition(body, stage);
    return { id: jsonId(definitionJson(definition)), definition };
}
