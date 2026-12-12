import { compareBytes, concatBytes } from "@scure/btc-signer/utils.js";
import { hex, utf8 } from "@scure/base";
import type { CompilerArtifact } from "../../compiler.js";
import { withLegacyOperatorLeaves } from "../artifact.js";
import { OP } from "../opcodes.js";
import {
    CHILD_PROGRAM,
    type ContractFunction,
    type Definition,
    type Field,
    flatFields,
    type Leaf,
    opcodeValue,
    PLACEHOLDER,
    readArtifact,
    serviceKey,
} from "./definition.js";
import { checkDelegation } from "./delegation.js";
import {
    type Binding,
    type Construction,
    type DecodedTemplate,
    type IntOrVar,
    type Locking,
    NAMED_VAR,
    type Packets,
    type Route,
    type ScalarType,
    type SlotType,
    type TemplateDocument,
    type TemplateInput,
    type TemplateOutput,
    type TemplateType,
} from "./document.js";
import {
    type ByteTemplate,
    checkExpression,
    encodeInt,
    parseByteTemplate,
    readInt,
    templateNames,
    valueError,
} from "./expression.js";
import { fail } from "./types.js";

// Inputs are referred to by their position in `CompiledTemplate.inputs`, the transaction's order;
// outputs by their position in `CompiledTemplate.outputs`, the document's order.

/** An asset route: `from` and `issue` are -1 when unused, `spec` is the asset as written. */
export interface CompiledRoute {
    from: number;
    issue: number;
    spec?: string;
    asset?: ByteTemplate;
    amount?: ByteTemplate;
}
/** A definition with a binding per flattened constructor field. */
export interface CompiledConstruction {
    definition: Definition;
    args: Map<string, ByteTemplate>;
    /** A bytes variable holding the coin's whole taproot tree. */
    taptree?: string;
}
export interface CompiledInput {
    name: string;
    onchain: boolean;
    contract: CompiledConstruction;
    fn: ContractFunction;
    leaf: Leaf;
    /** The flattened covenant inputs, in ABI order. */
    arguments: { field: Field; value: ByteTemplate }[];
    /** The leaf's witness items that are not signatures. */
    witness: Map<string, ByteTemplate>;
    /** A stated nSequence: a number or an int variable's name. */
    sequence?: number | string;
    /** The other functions whose covenants tweak the operator key in this contract, sorted. */
    unspentCovenants: string[];
}
export interface CompiledOutput {
    name: string;
    /** Its position in the transaction, before an automatic extension is placed. */
    index: number;
    onchain: boolean;
    /** The input of its first draw, the context of its expressions. */
    from: number;
    /** A draw without `amount` takes the input's remainder. */
    draws: { from: number; amount?: ByteTemplate }[];
    locking: { from: number } | { script: ByteTemplate } | { contract: CompiledConstruction };
    assets: CompiledRoute[];
    /** The input it repeats for, -1 without `each`. */
    each: number;
}
export interface CompiledIssue {
    name: string;
    /** An existing asset to mint more of; a new asset without it. */
    asset?: ByteTemplate;
    /** `issue` is another issue's position, or -1 with `asset`. */
    control?: { asset?: ByteTemplate; issue: number };
    metadata: { key: string; value: ByteTemplate }[];
}
export interface CompiledPackets {
    /** -1: after the offchain outputs in a proof, after every output otherwise. */
    index: number;
    /** Unmatched source packets are dropped, not rejected. */
    drop: boolean;
    rules: { type: number; action: "copy" | "drop" | "emit"; from: number; data?: ByteTemplate }[];
    adverts: { self: boolean; target: Uint8Array; outputs: number[] }[];
}
export interface CompiledTemplate {
    id: string;
    spendId: string;
    type: TemplateType;
    document: TemplateDocument;
    variables: Record<string, ScalarType>;
    /** Variables a service receives encrypted. */
    sealed: Set<string>;
    inputs: CompiledInput[];
    outputs: CompiledOutput[];
    issues: CompiledIssue[];
    burns: CompiledRoute[];
    /** `max` is a number or an int variable's name. */
    fee?: { from: number; max: number | string };
    /** A stated nLockTime: a number or an int variable's name. */
    locktime?: number | string;
    /** Absent only for indexed outputs without `packets.output_index`. */
    packets?: CompiledPackets;
    /** The service values the contracts name, in any leaf or covenant. */
    requires: { operator: boolean; emulator: boolean; cosigner: boolean; exitDelay: boolean };
}

const MAX_ARKADE_TWEAKS = 16;
const MAX_UINT16 = 0xffff;
const MAX_ADVERTISEMENT = 520;
const HASH_OPS = ["OP_HASH160", "OP_SHA256", "OP_HASH256", "OP_RIPEMD160"];

const bad = (message: string): never => fail("compile", "invalid_template", message);
const unsupported = (message: string): never => fail("compile", "unsupported", message);

const variable = (text: string): string =>
    NAMED_VAR.exec(text)?.[1] ?? bad(`"${text}" names no variable`);

/** The function in `<key:fn>`, when `token` is `key` tweaked by that function's covenant. */
export const tweakedBy = (token: string, key: string): string | undefined =>
    token.startsWith(`<${key}:`) && token.endsWith(">")
        ? token.slice(key.length + 2, -1)
        : undefined;

const sameAsset = (a: CompiledRoute, b: CompiledRoute) =>
    a.from === b.from && a.issue === b.issue && a.spec === b.spec;

const hasProgram = (b: ByteTemplate) => b.some((piece) => "program" in piece);

function literal(b: ByteTemplate): Uint8Array | undefined {
    const parts: Uint8Array[] = [];
    for (const piece of b) {
        if (!("hex" in piece)) return undefined;
        parts.push(piece.hex);
    }
    return concatBytes(...parts);
}

/** Construction builds the whole tree, so every leaf and covenant counts. */
function requireKeys(def: Definition, requires: CompiledTemplate["requires"]): void {
    for (const fn of def.functions) {
        for (const token of [...(fn.arkade?.asm ?? []), ...fn.leaves.flatMap((l) => l.asm)]) {
            const placeholder = PLACEHOLDER.exec(token)?.[1];
            const key = placeholder === undefined ? undefined : serviceKey(placeholder);
            if (key === "OPERATOR_KEY" || tweakedBy(token, "OPERATOR_KEY") !== undefined) {
                requires.operator = true;
            } else if (key === "BATCH_COSIGNER_KEY") {
                requires.cosigner = true;
            } else if (key === "OPERATOR_EXIT_DELAY") {
                requires.exitDelay = true;
            } else if (tweakedBy(token, "EMULATOR_KEY") !== undefined) {
                requires.emulator = true;
            }
        }
    }
}

/** arkd accepts a leaf naming a covenant-tweaked key only when the spend runs or reveals it. */
function unspentCovenants(def: Definition, spent: string): string[] {
    const names = new Set<string>();
    for (const token of def.functions.flatMap((fn) => fn.leaves.flatMap((l) => l.asm))) {
        const fn = tweakedBy(token, "OPERATOR_KEY");
        if (fn !== undefined && fn !== spent) names.add(fn);
    }
    return [...names].sort();
}

/** Indexed inputs sorted by index, which must fill 0..n-1 once. */
function inTxOrder(inputs: TemplateInput[]): TemplateInput[] {
    if (inputs[0].index === undefined) return inputs;
    const sorted = [...inputs].sort((a, b) => (a.index as number) - (b.index as number));
    if (sorted.some((input, i) => input.index !== i)) {
        bad(`input indexes must fill 0..${sorted.length - 1} once`);
    }
    return sorted;
}

class Compiler {
    private readonly t: CompiledTemplate;
    private readonly doc: TemplateDocument;
    /** Variables some binding names. */
    private readonly named = new Set<string>();

    constructor(
        decoded: DecodedTemplate,
        private readonly artifacts: Map<string, Definition>,
        private readonly rewrite: (def: Definition) => Definition,
    ) {
        this.doc = decoded.document;
        this.t = {
            id: decoded.id,
            spendId: decoded.spendId,
            type: this.doc.type,
            document: this.doc,
            variables: this.doc.variables,
            sealed: new Set(),
            inputs: [],
            outputs: [],
            issues: [],
            burns: [],
            requires: { operator: false, emulator: false, cosigner: false, exitDelay: false },
        };
    }

    compile(): CompiledTemplate {
        const sealed = this.doc.delegation?.sealed ?? [];
        const scheme = sealed.find((entry) => entry.scheme !== undefined)?.scheme;
        if (scheme !== undefined) unsupported(`sealed scheme ${scheme} is not supported`);
        for (const { name } of sealed) {
            if (!Object.hasOwn(this.t.variables, name)) {
                bad(`sealed "${name}" is not a declared variable`);
            }
            this.t.sealed.add(name);
        }
        for (const input of inTxOrder(this.doc.inputs)) this.input(input);
        this.issues();
        for (const output of this.doc.outputs) this.output(output);
        for (const burn of this.doc.burns) this.t.burns.push(this.route(burn));
        this.schedules();
        this.checkPrograms();
        this.checkBalances();
        this.fees();
        this.packets();
        checkDelegation(this.t);
        this.checkPlacement();
        this.confineTaptrees();
        this.locks();
        return this.t;
    }

    private inputIndex(name: string, what: string): number {
        const i = this.t.inputs.findIndex((input) => input.name === name);
        return i >= 0 ? i : bad(`${what} names no input: "${name}"`);
    }

    private intOrVar(value: IntOrVar): number | string {
        if (typeof value === "number") return value;
        const name = variable(value);
        if (this.t.variables[name] !== "int") bad(`"${value}" is not an int variable`);
        return name;
    }

    /** A slot type defaults to the template's and may differ from it only in a proof. */
    private slotType(given: SlotType | undefined): boolean {
        const fallback: SlotType = this.t.type === "onchain" ? "onchain" : "offchain";
        const type = given ?? fallback;
        if (this.t.type !== "proof" && type !== fallback) {
            bad(`${type} slot in a template of type ${this.t.type}`);
        }
        return type === "onchain";
    }

    /** Type-checks literals and lone names now, the rest when built; `type` "" is any bytes. */
    private bind(value: Binding, type: string): ByteTemplate {
        let b: ByteTemplate;
        if (typeof value === "object") {
            return bad(`output program "${value.program}" can only fill a contract argument`);
        } else if (typeof value === "number") {
            if (type !== "int") bad(`an integer cannot fill a ${type} field`);
            b = [{ hex: encodeInt(value) }];
        } else if (typeof value === "boolean") {
            if (type !== "bool") bad(`a boolean cannot fill a ${type} field`);
            b = [{ hex: value ? Uint8Array.of(1) : new Uint8Array() }];
        } else {
            b = parseByteTemplate(value);
        }
        for (const name of templateNames(b)) {
            if (!Object.hasOwn(this.t.variables, name)) bad(`undeclared name "${name}"`);
            this.named.add(name);
        }
        for (const piece of b) if ("expr" in piece) checkExpression(piece.expr, this.t.variables);
        if (type === "") return b;
        const lit = literal(b);
        const error = lit && valueError(type, lit);
        if (error) bad(error);
        const lone = b.length === 1 && "name" in b[0] ? b[0].name : undefined;
        if (lone !== undefined && type !== "bytes" && this.t.variables[lone] !== type) {
            bad(`${this.t.variables[lone]} "${lone}" cannot fill a ${type} field`);
        }
        return b;
    }

    /** A sealed variable appears in a contract argument only under a hash. */
    private scriptBind(value: Binding, type: string): ByteTemplate {
        const b = this.bind(value, type);
        for (const piece of b) {
            const hashed = "expr" in piece && HASH_OPS.includes(piece.expr[piece.expr.length - 1]);
            for (const name of templateNames([piece])) {
                if (this.t.sealed.has(name) && !hashed) {
                    bad(`sealed "${name}" must be hashed in a contract argument`);
                }
            }
        }
        return b;
    }

    private amount(value: Binding): ByteTemplate {
        const b = this.bind(value, "int");
        const lit = literal(b);
        if (lit && (readInt(lit) ?? 0) < 1) bad("an amount must be positive");
        return b;
    }

    private definition(ref: Construction["definition"]): Definition {
        if (!("artifact" in ref)) return this.rewrite(ref);
        return this.artifacts.get(ref.artifact) ?? bad(`artifact ${ref.artifact} not provided`);
    }

    private construction(c: Construction): CompiledConstruction {
        const definition = this.definition(c.definition);
        requireKeys(definition, this.t.requires);
        // ponytail: a contract that builds a child contract is refused; upgrade = build the child
        // from its artifact in `artifacts`, as the spec says.
        if (definition.functions.some((fn) => fn.arkade?.asm.some((t) => CHILD_PROGRAM.test(t)))) {
            unsupported(`contract "${definition.contractName}" builds a child contract`);
        }
        const fields = flatFields(definition, definition.constructorInputs);
        const out: CompiledConstruction = { definition, args: new Map() };
        if (c.taptree !== undefined) {
            out.taptree = variable(c.taptree);
            if (this.t.variables[out.taptree] !== "bytes") {
                bad(`taptree must name a bytes variable, got "${c.taptree}"`);
            }
        }
        for (const field of fields) {
            if (!Object.hasOwn(c.arguments, field.name)) bad(`missing argument "${field.name}"`);
            const value = c.arguments[field.name];
            if (typeof value === "object") {
                if (field.type !== "bytes32") {
                    bad(`output program "${value.program}" cannot fill a ${field.type} field`);
                }
                const k = this.doc.outputs.findIndex((o) => o.name === value.program);
                out.args.set(field.name, [{ program: k }]);
            } else {
                out.args.set(field.name, this.scriptBind(value, field.type));
            }
        }
        if (Object.keys(c.arguments).length !== fields.length) {
            bad(`contract "${definition.contractName}" has arguments outside its constructor`);
        }
        return out;
    }

    private input(s: TemplateInput): void {
        if (this.t.inputs.some((input) => input.name === s.name)) {
            bad(`duplicate input "${s.name}"`);
        }
        const onchain = this.slotType(s.type);
        const contract = this.construction(s.contract);
        const def = contract.definition;
        const fn =
            def.functions.find((f) => f.name === s.spend.function) ??
            bad(`unknown function "${s.spend.function}"`);
        const leaf =
            fn.leaves.find((l) => l.name === s.spend.leaf) ?? bad(`unknown leaf "${s.spend.leaf}"`);
        const cltv = leaf.asm.some((token) => opcodeValue(token) === OP.CHECKLOCKTIMEVERIFY);
        if (this.t.type === "proof" && onchain && cltv) {
            unsupported(
                `leaf "${leaf.name}" needs a locktime, which arkd's commitment transaction does not set`,
            );
        }
        const unspent = unspentCovenants(def, fn.name);
        if (unspent.length > MAX_ARKADE_TWEAKS) {
            unsupported(
                `${unspent.length} covenants tweak arkd's key besides "${fn.name}", a spend reveals at most ${MAX_ARKADE_TWEAKS}`,
            );
        }
        const want = fn.arkade ? flatFields(def, fn.arkade.inputs) : [];
        if (s.spend.arguments.length !== want.length) {
            bad(
                `function "${fn.name}" takes ${want.length} arguments, got ${s.spend.arguments.length}`,
            );
        }
        const args = want.map((field, i) => ({
            field,
            value: this.bind(s.spend.arguments[i], field.type),
        }));
        const witness = new Map<string, ByteTemplate>();
        for (const item of leaf.witness) {
            if (item.type === "signature") {
                // A delegation runs unattended; without one, the parties sign the built tx.
                if (!item.injected && this.doc.delegation) {
                    bad(`leaf "${leaf.name}" needs signature "${item.name}", which nobody injects`);
                }
                continue;
            }
            if (!Object.hasOwn(s.spend.witness, item.name)) {
                bad(`witness item "${item.name}" is not bound`);
            }
            witness.set(item.name, this.bind(s.spend.witness[item.name], item.type));
        }
        if (Object.keys(s.spend.witness).length !== witness.size) {
            bad(`spend binds witness items that are signatures or absent from leaf "${leaf.name}"`);
        }
        this.t.inputs.push({
            name: s.name,
            onchain,
            contract,
            fn,
            leaf,
            arguments: args,
            witness,
            unspentCovenants: unspent,
        });
    }

    private issues(): void {
        const names = new Map<string, number>();
        this.doc.issues.forEach((issue, k) => {
            if (names.has(issue.name)) bad(`duplicate issue "${issue.name}"`);
            names.set(issue.name, k);
        });
        for (const s of this.doc.issues) {
            const issue: CompiledIssue = { name: s.name, metadata: [] };
            if (s.asset !== undefined) issue.asset = this.bind(s.asset, "asset");
            if (typeof s.control === "object") {
                const k = names.get(s.control.issue);
                if (
                    k === undefined ||
                    s.control.issue === s.name ||
                    this.doc.issues[k].asset !== undefined
                ) {
                    bad(`issue "${s.name}": control "${s.control.issue}" names no other new asset`);
                }
                issue.control = { issue: k as number };
            } else if (s.control !== undefined) {
                issue.control = { asset: this.bind(s.control, "asset"), issue: -1 };
            }
            const keys = Object.keys(s.metadata);
            for (const key of keys.sort((a, b) => compareBytes(utf8.decode(a), utf8.decode(b)))) {
                issue.metadata.push({ key, value: this.bind(s.metadata[key], "") });
            }
            this.t.issues.push(issue);
        }
    }

    private output(s: TemplateOutput): void {
        if (this.t.outputs.some((output) => output.name === s.name)) {
            bad(`duplicate output "${s.name}"`);
        }
        const index = s.index ?? this.t.outputs.length;
        if (index > MAX_UINT16) bad(`output "${s.name}" index out of range`);
        const onchain = this.slotType(s.type);
        const draws: CompiledOutput["draws"] = [];
        for (const draw of s.value) {
            const from = this.inputIndex(draw.from, "value");
            if (draws.some((d) => d.from === from)) {
                bad(`output "${s.name}" draws from input "${draw.from}" twice`);
            }
            draws.push(
                draw.amount === undefined ? { from } : { from, amount: this.amount(draw.amount) },
            );
        }
        const locking = this.locking(s.locking);
        if (s.assets.length > 0 && onchain) bad(`output "${s.name}" cannot carry assets`);
        const assets: CompiledRoute[] = [];
        for (const route of s.assets.map((r) => this.route(r))) {
            if (assets.some((r) => sameAsset(r, route))) {
                bad(`output "${s.name}" routes an asset of an input twice`);
            }
            assets.push(route);
        }
        let each = -1;
        if (s.each !== undefined) {
            each = this.inputIndex(s.each, "each");
            if (draws.some((d) => d.from !== each) || assets.some((r) => r.from !== each)) {
                bad(`output "${s.name}" repeats per coin of "${s.each}" and takes from it alone`);
            }
        }
        this.t.outputs.push({
            name: s.name,
            index,
            onchain,
            from: draws[0].from,
            draws,
            locking,
            assets,
            each,
        });
    }

    private locking(s: Locking): CompiledOutput["locking"] {
        if (typeof s === "string") return { script: this.bind(s, "") };
        if ("from" in s) return { from: this.inputIndex(s.from, "locking") };
        const contract = this.construction(s.contract);
        if (contract.taptree !== undefined) {
            bad("a contract checked against a given taptree cannot lock an output");
        }
        return { contract };
    }

    private route(s: Route): CompiledRoute {
        if (s.issue !== undefined) {
            const issue = this.t.issues.findIndex((is) => is.name === s.issue);
            if (issue < 0) bad(`asset route names no issue "${s.issue}"`);
            return { from: -1, issue, amount: this.amount(s.amount as Binding) };
        }
        const from = this.inputIndex(s.from as string, "asset route");
        if (this.t.inputs[from].onchain) bad(`onchain input "${s.from}" carries no assets`);
        const route: CompiledRoute = { from, issue: -1 };
        if (s.asset !== undefined) {
            route.spec = s.asset;
            route.asset = this.bind(s.asset, "asset");
        }
        if (s.amount !== undefined) route.amount = this.amount(s.amount);
        return route;
    }

    /** A schedule fits its input's slot type. */
    private schedules(): void {
        const schedule = this.doc.delegation?.schedule ?? {};
        for (const name of Object.keys(schedule).sort()) {
            const input = this.t.inputs[this.inputIndex(name, "schedule")];
            const s = schedule[name];
            const fits = input.onchain
                ? s.min_confirmations !== undefined
                : s.before_expiry_seconds !== undefined;
            if (!fits) bad(`the schedule of input "${name}" does not fit its slot`);
            if (s.before_expiry_seconds !== undefined) this.intOrVar(s.before_expiry_seconds);
        }
    }

    /** A program binding names a contract output, whose own bindings name no program. */
    private checkPrograms(): void {
        for (const o of this.t.outputs) {
            if ("contract" in o.locking && [...o.locking.contract.args.values()].some(hasProgram)) {
                bad(`output "${o.name}" binds an output program`);
            }
        }
        for (const input of this.t.inputs) {
            for (const [field, b] of input.contract.args) {
                for (const piece of b) {
                    if (!("program" in piece)) continue;
                    const output = this.t.outputs[piece.program];
                    if (!output || !("contract" in output.locking)) {
                        bad(
                            `input "${input.name}": argument "${field}" names no output built from a contract`,
                        );
                    }
                }
            }
        }
    }

    /** One remainder draw per input, one remainder route per input and asset, every issue routed. */
    private checkBalances(): void {
        const { inputs, outputs, issues, burns } = this.t;
        inputs.forEach((input, i) => {
            const n = outputs
                .flatMap((o) => o.draws)
                .filter((d) => d.from === i && !d.amount).length;
            if (n !== 1) bad(`input "${input.name}" needs exactly one remainder draw, has ${n}`);
        });
        const remainders: CompiledRoute[] = [];
        const routed = new Set<number>();
        for (const route of [...outputs.flatMap((o) => o.assets), ...burns]) {
            routed.add(route.issue);
            if (route.amount) continue;
            if (remainders.some((r) => sameAsset(r, route))) {
                bad(`input "${inputs[route.from].name}" has two remainder routes for one asset`);
            }
            remainders.push(route);
        }
        const unrouted = issues.find((_, k) => !routed.has(k));
        if (unrouted) bad(`issue "${unrouted.name}" is routed to no output`);
    }

    private fees(): void {
        const s = this.doc.fees;
        if (!s) return;
        if (this.t.type === "virtual") bad("an offchain template has no fees");
        this.t.fee = { from: this.inputIndex(s.from, "fees"), max: this.intOrVar(s.max) };
    }

    private packets(): void {
        const s: Packets = this.doc.packets ?? { rules: [], advertise: [] };
        const indexed = this.doc.outputs[0].index !== undefined;
        if (s.output_index !== undefined && !indexed) {
            bad("output_index goes with indexed outputs only");
        }
        if (s.output_index === undefined && indexed) {
            if (
                this.t.inputs.some((input) => input.fn.arkade) ||
                s.rules.length ||
                s.advertise.length
            ) {
                bad("indexed outputs place the extension with packets.output_index");
            }
            return;
        }
        if ((s.output_index ?? 0) > MAX_UINT16) bad("output_index out of range");
        const packets: CompiledPackets = {
            index: s.output_index ?? -1,
            drop: s.unmatched !== "reject",
            rules: [],
            adverts: [],
        };
        for (const r of s.rules) {
            const rule: CompiledPackets["rules"][number] = {
                type: r.type,
                action: r.action,
                from: this.inputIndex(r.from, "rule"),
            };
            if (r.data !== undefined) rule.data = this.bind(r.data, "");
            for (const other of packets.rules.filter((o) => o.type === rule.type)) {
                if (other.action === "emit" && rule.action === "emit") {
                    bad(`two emit rules for packet type ${rule.type}`);
                }
                // The extension holds one packet per type: a copy goes only with the same copy or
                // a drop of another input's packet.
                const [copy, rest] = rule.action === "copy" ? [rule, other] : [other, rule];
                if (
                    copy.action === "copy" &&
                    (rest.action === "emit" ||
                        (rest.action === "copy" && rest.from !== copy.from) ||
                        (rest.action === "drop" && rest.from === copy.from))
                ) {
                    bad(`copy conflicts with another rule for packet type ${rule.type}`);
                }
            }
            packets.rules.push(rule);
        }
        for (const advert of s.advertise) {
            packets.adverts.push(this.advert(advert, packets.adverts));
        }
        const size = packets.adverts.reduce((n, a) => n + 34 + 2 * a.outputs.length, 1);
        if (packets.adverts.length > 0 && size > MAX_ADVERTISEMENT) {
            bad(`advertisement of ${size} bytes exceeds ${MAX_ADVERTISEMENT}`);
        }
        this.t.packets = packets;
    }

    private advert(
        s: Packets["advertise"][number],
        previous: CompiledPackets["adverts"],
    ): CompiledPackets["adverts"][number] {
        const { inputs, outputs, type, variables } = this.t;
        const self = s.template === "self";
        const advert = {
            self,
            target: self ? new Uint8Array(32) : hex.decode(s.template),
            outputs: [] as number[],
        };
        for (const name of s.outputs) {
            const k = outputs.findIndex((o) => o.name === name);
            if (k < 0) bad(`advertisement names no output: "${name}"`);
            if ([advert, ...previous].some((a) => a.outputs.includes(k))) {
                bad(`output "${name}" is advertised twice`);
            }
            if (type === "proof" && outputs[k].onchain) {
                bad("an intent advertises only offchain outputs");
            }
            advert.outputs.push(k);
        }
        if (self) {
            if (advert.outputs.length !== inputs.length) {
                bad("advertising self takes one output per input");
            }
            advert.outputs.forEach((k, slot) => {
                if (outputs[k].onchain !== inputs[slot].onchain) {
                    bad(
                        `output "${outputs[k].name}" does not match the type of input "${inputs[slot].name}"`,
                    );
                }
            });
            if (Object.keys(variables).length > 0) {
                bad("a template with variables cannot advertise itself");
            }
        }
        return advert;
    }

    /**
     * Indexes fill 0..n-1 once, laid out as offchain outputs, extension, onchain outputs in a proof.
     * Unindexed outputs take list order and the extension is placed when built.
     */
    private checkPlacement(): void {
        const { outputs, packets, type } = this.t;
        if (packets && packets.index < 0) {
            if (
                type === "proof" &&
                outputs.some((o, k) => k > 0 && outputs[k - 1].onchain && !o.onchain)
            ) {
                bad("a proof template lists its offchain outputs before its onchain ones");
            }
            return;
        }
        const indexes = outputs.map((o) => o.index);
        if (packets) indexes.push(packets.index);
        indexes.sort((a, b) => a - b);
        if (indexes.some((n, i) => n !== i)) {
            bad(`output indexes must fill 0..${indexes.length - 1} once`);
        }
        if (type !== "proof") return;
        const offchain = outputs.filter((o) => !o.onchain).length;
        if (outputs.some((o) => o.onchain === o.index < offchain)) {
            bad("an intent places offchain outputs, the extension, then onchain outputs");
        }
        if (packets && packets.index !== offchain) {
            bad("an intent places its extension after the offchain outputs");
        }
    }

    /** A taptree variable escapes the push size cap, so it fills nothing else. */
    private confineTaptrees(): void {
        for (const { contract } of this.t.inputs) {
            if (contract.taptree !== undefined && this.named.has(contract.taptree)) {
                bad(`taptree variable "${contract.taptree}" is used outside the taptree field`);
            }
        }
    }

    /** arkd derives the locktime and the sequences of a virtual spend itself. */
    private locks(): void {
        const spec = (value: IntOrVar | undefined, what: string) => {
            if (value === undefined) return undefined;
            if (this.t.type === "virtual" || (this.t.type === "proof" && what === "locktime")) {
                unsupported(`${what} in a ${this.t.type} template`);
            }
            return this.intOrVar(value);
        };
        const locktime = spec(this.doc.locktime, "locktime");
        if (locktime !== undefined) this.t.locktime = locktime;
        for (const s of this.doc.inputs) {
            const sequence = spec(s.sequence, "sequence");
            if (sequence !== undefined) {
                this.t.inputs[this.inputIndex(s.name, "sequence")].sequence = sequence;
            }
        }
    }
}

/**
 * Checks a decoded document against its contract definitions as the Executor compiles it. Every
 * artifact is indexed by the id the SDK computes. With `singleOperatorKey: false` each definition
 * reads `<OPERATOR_KEY:f>` beside an emulator; the ids stay the document's.
 */
export function compileTemplate(
    decoded: DecodedTemplate,
    artifacts: (CompilerArtifact | string)[],
    options: { singleOperatorKey: boolean },
): CompiledTemplate {
    const rewrite = (def: Definition) =>
        options.singleOperatorKey ? def : (withLegacyOperatorLeaves(def) as Definition);
    const definitions = new Map<string, Definition>();
    for (const artifact of artifacts) {
        const { id, definition } = readArtifact(artifact, "compile");
        definitions.set(id, rewrite(definition));
    }
    return new Compiler(decoded, definitions, rewrite).compile();
}
