import { sha256 } from "@noble/hashes/sha2.js";
import { hex } from "@scure/base";
import { canonicalJson, parseJson, toJson, type Json } from "./json.js";
import { definitionJson, parseDefinition, type Definition } from "./definition.js";
import { fail } from "./types.js";

export type TemplateType = "proof" | "virtual" | "onchain";
export type SlotType = "offchain" | "onchain";
export type ScalarType =
    | "pubkey"
    | "signature"
    | "bytes"
    | "bytes20"
    | "bytes32"
    | "asset"
    | "int"
    | "bool";
export type Binding = number | boolean | string | { program: string };
/** A literal, or `"<name>"` for an int variable. */
export type IntOrVar = number | string;
export interface Construction {
    definition: { artifact: string } | Definition;
    arguments: Record<string, Binding>;
    taptree?: string;
}
export interface TemplateInput {
    name: string;
    type?: SlotType;
    index?: number;
    sequence?: IntOrVar;
    contract: Construction;
    spend: {
        function: string;
        leaf: string;
        arguments: Binding[];
        witness: Record<string, Binding>;
    };
}
export interface Draw {
    from: string;
    amount?: Binding;
}
export interface Route {
    from?: string;
    issue?: string;
    asset?: string;
    amount?: Binding;
}
export type Locking = string | { from: string } | { contract: Construction };
export interface TemplateOutput {
    name: string;
    type?: SlotType;
    index?: number;
    each?: string;
    value: Draw[];
    valueIsList: boolean;
    locking: Locking;
    assets: Route[];
}
export interface Issue {
    name: string;
    asset?: string;
    control?: string | { issue: string };
    metadata: Record<string, string>;
}
export interface Packets {
    output_index?: number;
    unmatched?: "reject" | "drop";
    rules: { type: number; action: "copy" | "drop" | "emit"; from: string; data?: Binding }[];
    advertise: { template: string; outputs: string[] }[];
}
export interface TriggerRule {
    packet?: number;
    decode?: "tlv" | "records" | "raw";
    all_outputs?: true;
    require?: string[];
    capture?: Record<string, string>;
    group?: string;
    expires_after_seconds: number;
}
export interface Delegation {
    schedule: Record<
        string,
        { immediate?: true; before_expiry_seconds?: IntOrVar; min_confirmations?: number }
    >;
    sealed: { name: string; scheme?: string }[];
    trigger: Record<string, TriggerRule>;
}
export interface TemplateDocument {
    type: TemplateType;
    variables: Record<string, ScalarType>;
    inputs: TemplateInput[];
    outputs: TemplateOutput[];
    fees?: { from: string; max: IntOrVar };
    issues: Issue[];
    burns: Route[];
    locktime?: IntOrVar;
    packets?: Packets;
    delegation?: Delegation;
}
export interface DecodedTemplate {
    document: TemplateDocument;
    canonical: string;
    id: string;
    spendId: string;
    artifactIds: string[];
}

const FORMAT = "template/v1";
const MAX_BYTES = 1 << 20;
const MAX_ENTRIES = 0xffff;
export const MAX_UINT32 = 0xffffffff;
export const NAME = /^[a-z][a-z0-9_]*$/;
const ID_HEX = /^[0-9a-f]{64}$/;
export const NAMED_VAR = /^<([a-z][a-z0-9_]*)>$/;
const TYPES = ["proof", "virtual", "onchain"];
const SLOT_TYPES = ["offchain", "onchain"];
const SCALARS = ["pubkey", "signature", "bytes", "bytes20", "bytes32", "asset", "int", "bool"];
const ACTIONS = ["copy", "drop", "emit"];
const DECODES = ["tlv", "records", "raw"];

const bad = (message: string): never => fail("decode", "invalid_template", message);

type Obj = { [key: string]: Json };
type Read<T> = (value: Json | undefined, path: string) => T;

const isObject = (value: Json | undefined): value is Obj =>
    value !== null && typeof value === "object" && !Array.isArray(value);

/** The members of an object whose keys are all in `keys`. */
function members(value: Json | undefined, path: string, keys: string[]): Obj {
    if (!isObject(value)) return bad(`${path || "document"} must be an object`);
    for (const key of Object.keys(value)) {
        if (!keys.includes(key)) bad(`${path || "document"} has unknown field "${key}"`);
    }
    return value;
}

function required<T>(object: Obj, path: string, key: string, read: Read<T>): T {
    if (!Object.hasOwn(object, key)) return bad(`${path || "document"} misses "${key}"`);
    return read(object[key], `${path}/${key}`);
}

function optional<T>(object: Obj, path: string, key: string, read: Read<T>): T | undefined {
    return Object.hasOwn(object, key) ? read(object[key], `${path}/${key}`) : undefined;
}

const readString: Read<string> = (value, path) =>
    typeof value === "string" && value !== "" ? value : bad(`${path} must be a non-empty string`);

const readBool: Read<boolean> = (value, path) =>
    typeof value === "boolean" ? value : bad(`${path} must be a boolean`);

const readTrue: Read<true> = (value, path) => (value === true ? true : bad(`${path} must be true`));

const readInt: Read<number> = (value, path) =>
    typeof value === "number" ? value : bad(`${path} must be an integer`);

function readList<T>(read: Read<T>): Read<T[]> {
    return (value, path) => {
        if (!Array.isArray(value)) return bad(`${path} must be an array`);
        return value.map((item, i) => read(item, `${path}/${i}`));
    };
}

function readDict<T>(read: Read<T>): Read<Record<string, T>> {
    return (value, path) => {
        if (!isObject(value)) return bad(`${path} must be an object`);
        const out: Record<string, T> = Object.create(null);
        for (const key of Object.keys(value)) out[key] = read(value[key], `${path}/${key}`);
        return out;
    };
}

const readBinding: Read<Binding> = (value, path) => {
    if (typeof value === "number" || typeof value === "boolean" || typeof value === "string") {
        return value;
    }
    if (isObject(value)) {
        const body = members(value, path, ["program"]);
        if (typeof body.program !== "string") return bad(`${path}.program must be a string`);
        return { program: body.program };
    }
    return bad(`${path}: binding must be an integer, boolean, string or program reference`);
};

const readIntOrVar: Read<IntOrVar> = (value, path) => {
    if (typeof value === "number") return value;
    if (typeof value === "string" && NAMED_VAR.test(value)) return value;
    return bad(`${path} must be an integer or an int variable`);
};

function readConstruction(value: Json | undefined, path: string): Construction {
    const body = members(value, path, ["definition", "arguments", "taptree"]);
    const construction: Construction = {
        definition: required(body, path, "definition", readDefinitionRef),
        arguments: optional(body, path, "arguments", readDict(readBinding)) ?? Object.create(null),
    };
    const taptree = optional(body, path, "taptree", readString);
    if (taptree !== undefined) {
        if (!NAMED_VAR.test(taptree)) {
            bad(`taptree must name a bytes variable, got "${taptree}"`);
        }
        construction.taptree = taptree;
    }
    return construction;
}

const readDefinitionRef: Read<Construction["definition"]> = (value, path) => {
    if (isObject(value) && Object.hasOwn(value, "artifact")) {
        const id = members(value, path, ["artifact"]).artifact;
        if (typeof id !== "string" || !ID_HEX.test(id)) return bad(`${path}: bad artifact id`);
        return { artifact: id };
    }
    return parseDefinition(value as Json, "decode");
};

function readInput(value: Json | undefined, path: string): TemplateInput {
    const body = members(value, path, ["name", "type", "index", "sequence", "contract", "spend"]);
    const input: TemplateInput = {
        name: required(body, path, "name", readString),
        contract: required(body, path, "contract", readConstruction),
        spend: required(body, path, "spend", readSpend),
    };
    const type = optional(body, path, "type", readString);
    if (type !== undefined) input.type = type as SlotType;
    const index = optional(body, path, "index", readInt);
    if (index !== undefined) input.index = index;
    const sequence = optional(body, path, "sequence", readIntOrVar);
    if (sequence !== undefined) input.sequence = sequence;
    return input;
}

function readSpend(value: Json | undefined, path: string): TemplateInput["spend"] {
    const body = members(value, path, ["function", "leaf", "arguments", "witness"]);
    return {
        function: required(body, path, "function", readString),
        leaf: required(body, path, "leaf", readString),
        arguments: optional(body, path, "arguments", readList(readBinding)) ?? [],
        witness: optional(body, path, "witness", readDict(readBinding)) ?? Object.create(null),
    };
}

function readDraw(value: Json | undefined, path: string): Draw {
    const body = members(value, path, ["from", "amount"]);
    const draw: Draw = { from: required(body, path, "from", readString) };
    const amount = optional(body, path, "amount", readBinding);
    if (amount !== undefined) draw.amount = amount;
    return draw;
}

function readRoute(value: Json | undefined, path: string): Route {
    const body = members(value, path, ["from", "issue", "asset", "amount"]);
    const route: Route = {};
    for (const key of ["from", "issue", "asset"] as const) {
        const text = optional(body, path, key, readString);
        if (text !== undefined) route[key] = text;
    }
    const amount = optional(body, path, "amount", readBinding);
    if (amount !== undefined) route.amount = amount;
    return route;
}

const readLocking: Read<Locking> = (value, path) => {
    if (typeof value === "string") return value;
    if (!isObject(value)) return bad(`${path} must be a string or an object`);
    const keys = Object.keys(value);
    if (keys.length !== 1) return bad(`${path} has exactly one of from and contract`);
    if (keys[0] === "from") {
        if (typeof value.from !== "string") return bad(`${path}.from must be a string`);
        return { from: value.from };
    }
    if (keys[0] === "contract") {
        return { contract: readConstruction(value.contract, `${path}/contract`) };
    }
    return bad(`${path} has exactly one of from and contract`);
};

function readOutput(value: Json | undefined, path: string): TemplateOutput {
    const body = members(value, path, [
        "name",
        "type",
        "index",
        "each",
        "value",
        "locking",
        "assets",
    ]);
    const draws = required(body, path, "value", (v, p) =>
        Array.isArray(v) ? readList(readDraw)(v, p) : [readDraw(v, p)],
    );
    const output: TemplateOutput = {
        name: required(body, path, "name", readString),
        value: draws,
        valueIsList: Array.isArray(body.value),
        locking: required(body, path, "locking", readLocking),
        assets: optional(body, path, "assets", readList(readRoute)) ?? [],
    };
    const type = optional(body, path, "type", readString);
    if (type !== undefined) output.type = type as SlotType;
    const index = optional(body, path, "index", readInt);
    if (index !== undefined) output.index = index;
    const each = optional(body, path, "each", readString);
    if (each !== undefined) output.each = each;
    return output;
}

function readIssue(value: Json | undefined, path: string): Issue {
    const body = members(value, path, ["name", "asset", "control", "metadata"]);
    const issue: Issue = {
        name: required(body, path, "name", readString),
        metadata: optional(body, path, "metadata", readDict(readString)) ?? Object.create(null),
    };
    const asset = optional(body, path, "asset", readString);
    if (asset !== undefined) issue.asset = asset;
    const control = optional(body, path, "control", (v, p) => {
        if (typeof v === "string") return v;
        return { issue: required(members(v, p, ["issue"]), p, "issue", readString) };
    });
    if (control !== undefined) issue.control = control;
    return issue;
}

function readPackets(value: Json | undefined, path: string): Packets {
    const body = members(value, path, ["output_index", "unmatched", "rules", "advertise"]);
    const packets: Packets = {
        rules:
            optional(
                body,
                path,
                "rules",
                readList((v, p) => {
                    const rule = members(v, p, ["type", "action", "from", "data"]);
                    const out = {
                        type: required(rule, p, "type", readInt),
                        action: required(rule, p, "action", readString) as "copy",
                        from: required(rule, p, "from", readString),
                    } as Packets["rules"][number];
                    const data = optional(rule, p, "data", readBinding);
                    if (data !== undefined) out.data = data;
                    return out;
                }),
            ) ?? [],
        advertise:
            optional(
                body,
                path,
                "advertise",
                readList((v, p) => {
                    const advert = members(v, p, ["template", "outputs"]);
                    return {
                        template: required(advert, p, "template", readString),
                        outputs: required(advert, p, "outputs", readList(readString)),
                    };
                }),
            ) ?? [],
    };
    const outputIndex = optional(body, path, "output_index", readInt);
    if (outputIndex !== undefined) packets.output_index = outputIndex;
    const unmatched = optional(body, path, "unmatched", readString);
    if (unmatched !== undefined) packets.unmatched = unmatched as "drop";
    return packets;
}

function readSchedule(value: Json | undefined, path: string): Delegation["schedule"][string] {
    const body = members(value, path, ["immediate", "before_expiry_seconds", "min_confirmations"]);
    const schedule: Delegation["schedule"][string] = {};
    const immediate = optional(body, path, "immediate", readBool);
    if (immediate !== undefined) schedule.immediate = immediate as true;
    const before = optional(body, path, "before_expiry_seconds", readIntOrVar);
    if (before !== undefined) schedule.before_expiry_seconds = before;
    const confirmations = optional(body, path, "min_confirmations", readInt);
    if (confirmations !== undefined) schedule.min_confirmations = confirmations;
    return schedule;
}

function readTrigger(value: Json | undefined, path: string): TriggerRule {
    const body = members(value, path, [
        "packet",
        "decode",
        "all_outputs",
        "require",
        "capture",
        "group",
        "expires_after_seconds",
    ]);
    const rule: TriggerRule = {
        expires_after_seconds: required(body, path, "expires_after_seconds", readInt),
    };
    const packet = optional(body, path, "packet", readInt);
    if (packet !== undefined) rule.packet = packet;
    const decode = optional(body, path, "decode", readString);
    if (decode !== undefined) rule.decode = decode as "tlv";
    const allOutputs = optional(body, path, "all_outputs", readTrue);
    if (allOutputs !== undefined) rule.all_outputs = allOutputs;
    const require = optional(body, path, "require", readList(readString));
    if (require !== undefined) rule.require = require;
    const capture = optional(body, path, "capture", readDict(readString));
    if (capture !== undefined) rule.capture = capture;
    const group = optional(body, path, "group", readString);
    if (group !== undefined) rule.group = group;
    return rule;
}

function readDelegation(value: Json | undefined, path: string): Delegation {
    const body = members(value, path, ["schedule", "sealed", "trigger"]);
    return {
        schedule: optional(body, path, "schedule", readDict(readSchedule)) ?? Object.create(null),
        sealed:
            optional(
                body,
                path,
                "sealed",
                readList((v, p) => {
                    if (typeof v === "string") return { name: v };
                    const sealed = members(v, p, ["name", "scheme"]);
                    return {
                        name: required(sealed, p, "name", readString),
                        scheme: required(sealed, p, "scheme", readString),
                    };
                }),
            ) ?? [],
        trigger: optional(body, path, "trigger", readDict(readTrigger)) ?? Object.create(null),
    };
}

function readFees(value: Json | undefined, path: string): NonNullable<TemplateDocument["fees"]> {
    const body = members(value, path, ["from", "max"]);
    return {
        from: required(body, path, "from", readString),
        max: required(body, path, "max", readIntOrVar),
    };
}

function readTemplate(root: Obj): TemplateDocument {
    const path = "";
    const body = members(root, path, [
        "format",
        "type",
        "variables",
        "inputs",
        "outputs",
        "fees",
        "issues",
        "burns",
        "locktime",
        "packets",
        "delegation",
    ]);
    const doc: TemplateDocument = {
        type: required(body, path, "type", readString) as TemplateType,
        variables: optional(body, path, "variables", readDict(readString)) ?? Object.create(null),
        inputs: required(body, path, "inputs", readList(readInput)),
        outputs: required(body, path, "outputs", readList(readOutput)),
        issues: optional(body, path, "issues", readList(readIssue)) ?? [],
        burns: optional(body, path, "burns", readList(readRoute)) ?? [],
    };
    const fees = optional(body, path, "fees", readFees);
    if (fees !== undefined) doc.fees = fees;
    const locktime = optional(body, path, "locktime", readIntOrVar);
    if (locktime !== undefined) doc.locktime = locktime;
    const packets = optional(body, path, "packets", readPackets);
    if (packets !== undefined) doc.packets = packets;
    const delegation = optional(body, path, "delegation", readDelegation);
    if (delegation !== undefined) doc.delegation = delegation;
    return doc;
}

function range(n: number, what: string, lo: number, hi: number): void {
    if (n < lo || n > hi) bad(`${what} must be an integer in ${lo}..${hi}, got ${n}`);
}

function rangeOrVar(n: IntOrVar | undefined, what: string, lo: number, hi: number): void {
    if (typeof n === "number") range(n, what, lo, hi);
}

function indexed(what: string, list: { index?: number }[]): void {
    let n = 0;
    for (const entry of list) {
        if (entry.index === undefined) continue;
        if (entry.index < 0) bad(`${what} index must not be negative`);
        n++;
    }
    if (n !== 0 && n !== list.length) bad(`every ${what} states an index or none does`);
}

function checkRoute(route: Route): void {
    const hasFrom = route.from !== undefined;
    if (hasFrom === (route.issue !== undefined))
        bad("an asset route takes from an input or an issue");
    if (route.issue !== undefined && (route.amount === undefined || route.asset !== undefined)) {
        bad("an issue route has an amount and no asset");
    }
    if (hasFrom && route.amount !== undefined && route.asset === undefined) {
        bad("an asset amount needs an asset");
    }
}

function checkTrigger(name: string, rule: TriggerRule, count: number): void {
    if (rule.decode !== undefined) {
        if (!DECODES.includes(rule.decode)) bad("trigger decode must be tlv, records or raw");
        if (rule.packet === undefined) bad("trigger decode goes with packet");
    }
    if (rule.packet !== undefined) range(rule.packet, "trigger packet", 0, 255);
    range(rule.expires_after_seconds, "expires_after_seconds", 1, MAX_UINT32);
    if (rule.require?.length === 0) bad("a trigger rule requires at least one condition");
    if (rule.capture && Object.keys(rule.capture).length === 0) {
        bad("a trigger rule captures at least one variable");
    }
    for (const variable of Object.keys(rule.capture ?? {})) {
        if (!NAME.test(variable)) bad(`bad capture name "${variable}"`);
    }
    if ((rule.group !== undefined) !== count > 1) {
        bad(`trigger "${name}": group goes with several rules and only with several rules`);
    }
}

function checkDelegation(d: Delegation, inputs: TemplateInput[]): void {
    for (const name of [...Object.keys(d.schedule), ...Object.keys(d.trigger)]) {
        if (!inputs.some((input) => input.name === name))
            bad(`delegation names no input "${name}"`);
    }
    for (const schedule of Object.values(d.schedule)) {
        const set = [
            schedule.immediate,
            schedule.before_expiry_seconds,
            schedule.min_confirmations,
        ].filter((field) => field !== undefined).length;
        if (set !== 1) bad("a schedule has exactly one field");
        if ((schedule.immediate as boolean | undefined) === false) bad("immediate must be true");
        rangeOrVar(schedule.before_expiry_seconds, "before_expiry_seconds", 1, MAX_UINT32);
        if (schedule.min_confirmations !== undefined) {
            range(schedule.min_confirmations, "min_confirmations", 1, Number.MAX_SAFE_INTEGER);
        }
    }
    const sealed = new Set<string>();
    for (const { name } of d.sealed) {
        if (!NAME.test(name)) bad(`bad sealed name "${name}"`);
        if (sealed.has(name)) bad(`"${name}" is sealed twice`);
        sealed.add(name);
    }
    const triggers = Object.entries(d.trigger);
    for (const [name, rule] of triggers) checkTrigger(name, rule, triggers.length);
}

function checkTemplate(doc: TemplateDocument): void {
    if (!TYPES.includes(doc.type)) bad(`unknown type "${doc.type}"`);
    for (const [name, type] of Object.entries(doc.variables)) {
        if (!NAME.test(name) || name === "raw") bad(`bad variable name "${name}"`);
        if (!SCALARS.includes(type)) bad(`variable "${name}" has unsupported type "${type}"`);
    }
    if (doc.inputs.length === 0 || doc.outputs.length === 0) {
        bad("a template has at least one input and one output");
    }
    if (Math.max(doc.inputs.length, doc.outputs.length) > MAX_ENTRIES) {
        bad(`a template has at most ${MAX_ENTRIES} inputs or outputs`);
    }
    indexed("input", doc.inputs);
    indexed("output", doc.outputs);
    for (const input of doc.inputs) {
        if (!NAME.test(input.name)) bad(`bad input name "${input.name}"`);
        if (input.type !== undefined && !SLOT_TYPES.includes(input.type)) {
            bad(`unknown slot type "${input.type}"`);
        }
        rangeOrVar(input.sequence, "sequence", 0, MAX_UINT32);
    }
    for (const output of doc.outputs) {
        if (!NAME.test(output.name)) bad(`bad output name "${output.name}"`);
        if (output.type !== undefined && !SLOT_TYPES.includes(output.type)) {
            bad(`unknown slot type "${output.type}"`);
        }
        if (output.value.length === 0) bad(`output "${output.name}" draws from no input`);
        output.assets.forEach(checkRoute);
    }
    for (const issue of doc.issues) {
        if (!NAME.test(issue.name)) bad(`bad issue name "${issue.name}"`);
        if (
            issue.asset !== undefined &&
            (issue.control !== undefined || Object.keys(issue.metadata).length > 0)
        ) {
            bad(`issue "${issue.name}": control and metadata go with a new asset only`);
        }
    }
    for (const burn of doc.burns) {
        checkRoute(burn);
        if (burn.issue !== undefined) bad("a burn takes from an input");
    }
    rangeOrVar(doc.locktime, "locktime", 0, MAX_UINT32);
    rangeOrVar(doc.fees?.max, "fees max", 0, Number.MAX_SAFE_INTEGER);
    if (doc.packets) checkPackets(doc.packets);
    if (doc.delegation) checkDelegation(doc.delegation, doc.inputs);
}

function checkPackets(packets: Packets): void {
    if (packets.output_index !== undefined) {
        range(packets.output_index, "output_index", 0, Number.MAX_SAFE_INTEGER);
    }
    if (packets.unmatched !== undefined && !["reject", "drop"].includes(packets.unmatched)) {
        bad("unmatched must be reject or drop");
    }
    for (const rule of packets.rules) {
        range(rule.type, "rule type", 2, 255);
        if (rule.type === 5) bad("packet type 5 is reserved");
        if (!ACTIONS.includes(rule.action)) bad(`unknown rule action "${rule.action}"`);
        if ((rule.data !== undefined) !== (rule.action === "emit")) {
            bad("data goes with emit and only with emit");
        }
    }
    for (const advert of packets.advertise) {
        if (advert.template !== "self" && !ID_HEX.test(advert.template)) {
            bad(`bad advertisement target "${advert.template}"`);
        }
        if (advert.outputs.length === 0) bad("an advertisement needs outputs");
    }
}

/** Drops what equals its default, so documents differing only in spelling share an id. */
function normalize(doc: TemplateDocument): void {
    const defaultType = doc.type === "onchain" ? "onchain" : "offchain";
    for (const slot of [...doc.inputs, ...doc.outputs]) {
        if (slot.type === defaultType) delete slot.type;
    }
    if (doc.packets?.unmatched === "drop") delete doc.packets.unmatched;
    const delegation = doc.delegation;
    if (!delegation) return;
    for (const rule of Object.values(delegation.trigger)) {
        if (rule.decode === "tlv") delete rule.decode;
    }
    for (const [name, schedule] of Object.entries(delegation.schedule)) {
        if (schedule.immediate !== undefined) delete delegation.schedule[name];
    }
    if (
        Object.keys(delegation.schedule).length === 0 &&
        delegation.sealed.length === 0 &&
        Object.keys(delegation.trigger).length === 0
    ) {
        delete doc.delegation;
    }
}

const defined = (entries: [string, Json | undefined][]): Obj => {
    const out: Obj = Object.create(null);
    for (const [key, value] of entries) if (value !== undefined) out[key] = value;
    return out;
};

const filled = <T>(list: T[], map: (item: T) => Json): Json | undefined =>
    list.length > 0 ? list.map(map) : undefined;

const filledDict = <T>(dict: Record<string, T>, map: (item: T) => Json): Json | undefined => {
    const keys = Object.keys(dict);
    if (keys.length === 0) return undefined;
    const out: Obj = Object.create(null);
    for (const key of keys) out[key] = map(dict[key]);
    return out;
};

const bindingJson = (b: Binding): Json => (typeof b === "object" ? { program: b.program } : b);

const constructionJson = (c: Construction): Json =>
    defined([
        [
            "definition",
            "artifact" in c.definition
                ? { artifact: c.definition.artifact }
                : definitionJson(c.definition as Definition),
        ],
        ["arguments", filledDict(c.arguments, bindingJson)],
        ["taptree", c.taptree],
    ]);

const routeJson = (r: Route): Json =>
    defined([
        ["from", r.from],
        ["issue", r.issue],
        ["asset", r.asset],
        ["amount", r.amount === undefined ? undefined : bindingJson(r.amount)],
    ]);

const drawJson = (d: Draw): Json =>
    defined([
        ["from", d.from],
        ["amount", d.amount === undefined ? undefined : bindingJson(d.amount)],
    ]);

const lockingJson = (l: Locking): Json =>
    typeof l === "string"
        ? l
        : "from" in l
          ? { from: l.from }
          : { contract: constructionJson(l.contract) };

const delegationJson = (d: Delegation): Json =>
    defined([
        [
            "schedule",
            filledDict(d.schedule, (s) =>
                defined([
                    ["immediate", s.immediate],
                    ["before_expiry_seconds", s.before_expiry_seconds],
                    ["min_confirmations", s.min_confirmations],
                ]),
            ),
        ],
        ["sealed", filled(d.sealed, (s) => (s.scheme === undefined ? s.name : { ...s }))],
        [
            "trigger",
            filledDict(d.trigger, (t) =>
                defined([
                    ["packet", t.packet],
                    ["decode", t.decode],
                    ["all_outputs", t.all_outputs],
                    ["require", t.require],
                    ["capture", t.capture && { ...t.capture }],
                    ["group", t.group],
                    ["expires_after_seconds", t.expires_after_seconds],
                ]),
            ),
        ],
    ]);

const packetsJson = (p: Packets): Json =>
    defined([
        ["output_index", p.output_index],
        ["unmatched", p.unmatched],
        [
            "rules",
            filled(p.rules, (r) =>
                defined([
                    ["type", r.type],
                    ["action", r.action],
                    ["from", r.from],
                    ["data", r.data === undefined ? undefined : bindingJson(r.data)],
                ]),
            ),
        ],
        ["advertise", filled(p.advertise, (a) => ({ template: a.template, outputs: a.outputs }))],
    ]);

/** The document as Go's `json.Marshal` writes it: empty collections and defaults omitted. */
function documentJson(doc: TemplateDocument, withDelegation: boolean): Json {
    return defined([
        ["format", FORMAT],
        ["type", doc.type],
        ["variables", filledDict(doc.variables, (type) => type)],
        [
            "inputs",
            doc.inputs.map((input) =>
                defined([
                    ["name", input.name],
                    ["type", input.type],
                    ["index", input.index],
                    ["sequence", input.sequence],
                    ["contract", constructionJson(input.contract)],
                    [
                        "spend",
                        defined([
                            ["function", input.spend.function],
                            ["leaf", input.spend.leaf],
                            ["arguments", filled(input.spend.arguments, bindingJson)],
                            ["witness", filledDict(input.spend.witness, bindingJson)],
                        ]),
                    ],
                ]),
            ),
        ],
        [
            "outputs",
            doc.outputs.map((output) =>
                defined([
                    ["name", output.name],
                    ["type", output.type],
                    ["index", output.index],
                    ["each", output.each],
                    [
                        "value",
                        output.valueIsList ? output.value.map(drawJson) : drawJson(output.value[0]),
                    ],
                    ["locking", lockingJson(output.locking)],
                    ["assets", filled(output.assets, routeJson)],
                ]),
            ),
        ],
        ["fees", doc.fees && { from: doc.fees.from, max: doc.fees.max }],
        [
            "issues",
            filled(doc.issues, (issue) =>
                defined([
                    ["name", issue.name],
                    ["asset", issue.asset],
                    [
                        "control",
                        typeof issue.control === "object"
                            ? { issue: issue.control.issue }
                            : issue.control,
                    ],
                    ["metadata", filledDict(issue.metadata, (text) => text)],
                ]),
            ),
        ],
        ["burns", filled(doc.burns, routeJson)],
        ["locktime", doc.locktime],
        ["packets", doc.packets && packetsJson(doc.packets)],
        [
            "delegation",
            withDelegation && doc.delegation ? delegationJson(doc.delegation) : undefined,
        ],
    ]);
}

const sha = (text: string) => hex.encode(sha256(new TextEncoder().encode(text)));

function artifactIdsOf(doc: TemplateDocument): string[] {
    const ids: string[] = [];
    const add = (c: Construction) => {
        if ("artifact" in c.definition && !ids.includes(c.definition.artifact)) {
            ids.push(c.definition.artifact);
        }
    };
    for (const input of doc.inputs) add(input.contract);
    for (const output of doc.outputs) {
        if (typeof output.locking === "object" && "contract" in output.locking) {
            add(output.locking.contract);
        }
    }
    return ids;
}

/**
 * Reads a `template/v1` document strictly, checks its syntax, normalizes it as the Executor does
 * and derives its ids. Anything relating one part to another is the compiler's job.
 */
export function decodeTemplate(document: string | object): DecodedTemplate {
    let json: Json;
    if (typeof document === "string" && new TextEncoder().encode(document).length > MAX_BYTES) {
        return bad("document exceeds 1 MiB");
    }
    try {
        if (typeof document === "string") {
            json = parseJson(document);
        } else {
            json = toJson(document);
        }
    } catch (error) {
        return bad(error instanceof Error ? error.message : String(error));
    }
    if (!isObject(json)) return bad("document must be an object");
    const format = json.format;
    if (typeof format !== "string" || format === "") {
        return bad("format must be a non-empty string");
    }
    if (format !== FORMAT) {
        return fail("decode", "unsupported_version", `unsupported version "${format}"`);
    }
    const doc = readTemplate(json);
    checkTemplate(doc);
    normalize(doc);
    const canonical = canonicalJson(documentJson(doc, true));
    const spend = canonicalJson(documentJson(doc, false));
    return {
        document: doc,
        canonical,
        id: sha(canonical),
        spendId: sha(spend),
        artifactIds: artifactIdsOf(doc),
    };
}
