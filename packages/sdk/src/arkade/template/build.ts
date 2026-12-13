import { hex } from "@scure/base";
import { OP, RawWitness, ScriptNum, TaprootControlBlock } from "@scure/btc-signer";
import { concatBytes, equalBytes } from "@scure/btc-signer/utils.js";
import { Estimator } from "../../arkfee/estimator.js";
import type { FeeAmount, IntentFeeConfig } from "../../arkfee/types.js";
import type { CompilerArtifact } from "../artifact.js";
import type { EmulatorEntry } from "../../extension/emulator/index.js";
import { AssetGroup, AssetId, Packet } from "../../extension/asset/index.js";
import { Extension } from "../../extension/index.js";
import { scriptFromTapLeafScript, type TapLeafScript } from "../../script/base.js";
import { decodeTapscript, TapscriptType } from "../../script/tapscript.js";
import { exitDelaySequence } from "../../utils/timelock.js";
import { Transaction } from "../../utils/transaction.js";
import {
    ConditionWitness,
    OperatorKeyTweak,
    setArkPsbtField,
    VtxoTaprootTree,
} from "../../utils/unknownFields.js";
import { arkadeScriptHash } from "../tweak.js";
import { allocate, assetInputs, MAX_AMOUNT } from "./allocate.js";
import {
    type CompiledConstruction,
    type CompiledInput,
    type CompiledTemplate,
    compileTemplate,
    tweakedBy,
} from "./compile.js";
import { type DerivedContract, deriveContract } from "./contract.js";
import { flatFields, type Leaf, opcodeValue } from "./definition.js";
import { decodeTemplate, MAX_UINT32, NAMED_VAR, type TemplateType } from "./document.js";
import {
    type ByteTemplate,
    type EvalContext,
    errorText,
    evaluate,
    prepare,
    MAX_SCRIPT_NUM,
    readInt,
    type Value,
    valueError,
} from "./expression.js";
import { extensionPackets } from "./packets.js";
import { fail, type TemplateKeys, type TemplateSource } from "./types.js";

/** A compiled template with keys and variables checked against it. */
export interface BoundTemplate {
    template: CompiledTemplate;
    keys: TemplateKeys;
    /** Exactly the declared variables, sealed ones as plaintext. */
    variables: Record<string, Uint8Array>;
}

const unsupported = (message: string): never => fail("bind", "unsupported", message);
const invalid = (message: string): never => fail("bind", "invalid_variables", message);

/**
 * Every service value a contract names is given, every given key is a compressed key, and a given
 * exit delay converts to a sequence.
 */
function checkKeys({ requires }: CompiledTemplate, keys: TemplateKeys): void {
    if (requires.operator && !keys.server) unsupported("missing operator key");
    if (requires.emulator && !keys.emulator) unsupported("missing emulator key");
    if (requires.cosigner && !keys.cosigner) unsupported("missing batch cosigner key");
    if (requires.exitDelay && !keys.exitDelay) unsupported("missing operator exit delay");
    const given = {
        operator: keys.server,
        emulator: keys.emulator,
        "batch cosigner": keys.cosigner,
    };
    for (const [what, key] of Object.entries(given)) {
        const error = key && valueError("pubkey", key);
        if (error) unsupported(`${what} key: ${error}`);
    }
    if (keys.exitDelay !== undefined) {
        try {
            exitDelaySequence(keys.exitDelay);
        } catch (error) {
            unsupported(`operator exit delay: ${errorText(error)}`);
        }
    }
}

/** A copy of each declared variable's value, canonical for its type. */
function checkVariables(
    t: CompiledTemplate,
    variables: Record<string, Uint8Array>,
): Record<string, Uint8Array> {
    const names = Object.keys(t.variables).sort();
    const count = Object.keys(variables).length;
    if (count !== names.length) invalid(`${count} values for ${names.length} variables`);
    const out: Record<string, Uint8Array> = Object.create(null);
    for (const name of names) {
        if (!Object.hasOwn(variables, name)) invalid(`missing "${name}"`);
        const value = variables[name].slice();
        const error = valueError(t.variables[name], value);
        if (error) invalid(`variable "${name}": ${error}`);
        out[name] = value;
    }
    return out;
}

/** The int variables a lead, a lock or the fee cap names fit their range. */
function checkRanges(t: CompiledTemplate, variables: Record<string, Uint8Array>): void {
    const check = (name: number | string | undefined, lo: number, hi: number) => {
        if (typeof name !== "string") return;
        const n = readInt(variables[name]);
        if (n === undefined || n < lo || n > hi) invalid(`"${name}" must be in ${lo}..${hi}`);
    };
    const schedule = t.document.delegation?.schedule;
    for (const input of t.inputs) {
        const lead = schedule?.[input.name]?.before_expiry_seconds;
        if (typeof lead === "string") check(NAMED_VAR.exec(lead)?.[1], 1, MAX_UINT32);
    }
    check(t.locktime, 0, MAX_UINT32);
    for (const input of t.inputs) check(input.sequence, 0, MAX_UINT32);
    check(t.fee?.max, 0, MAX_SCRIPT_NUM);
}

/**
 * Checks keys and variables against a compiled template, as the Executor binds one. A sealed
 * variable is checked as plaintext, the only form the SDK takes.
 */
export function bindTemplate(
    t: CompiledTemplate,
    keys: TemplateKeys,
    variables: Record<string, Uint8Array>,
): BoundTemplate {
    // Copies, so a caller's later write cannot undo a check.
    const copied = {
        server: keys.server?.slice(),
        emulator: keys.emulator?.slice(),
        cosigner: keys.cosigner?.slice(),
        exitDelay: keys.exitDelay,
    } as TemplateKeys;
    checkKeys(t, copied);
    const checked = checkVariables(t, variables);
    checkRanges(t, checked);
    return { template: t, keys: copied, variables: checked };
}

export interface BuildTemplateInput {
    document: string | object;
    artifacts: (CompilerArtifact | string)[];
    keys: TemplateKeys;
    variables: Record<string, Uint8Array>;
    sources: TemplateSource[];
    /** `onchainFeeRate` in sat/vB; `intent` prices a proof as the operator does. */
    fee: { dust: bigint; onchainFeeRate?: number; intent?: IntentFeeConfig };
    singleOperatorKey: boolean;
}

export interface BuiltTemplate {
    type: TemplateType;
    /** The unsigned spend of the sources, in slot order; a proof's message input is not in it. */
    tx: Transaction;
    /** The extension output's position, -1 without one. */
    extension: number;
    fee: bigint;
    /** The positions of a proof's onchain outputs, ascending. */
    onchain: number[];
}

/** A checked source and the script of the output it names. */
interface Source extends TemplateSource {
    script: Uint8Array;
}

interface Spending {
    leaf: Leaf;
    proof: TapLeafScript;
    /** The leaf's non-signature items, bottom of the stack first. */
    witness: Uint8Array[];
    entry?: EmulatorEntry;
}

const FINAL = 0xffffffff;
const LOCKTIME_THRESHOLD = 500_000_000;
const SEQ_DISABLED = 0x80000000;
const SEQ_SECONDS = 1 << 22;
const SEQ_MASK = 0xffff;
const MAX_FEE_ROUNDS = 32;
const LOCK_NUM = ScriptNum(5, true);

const ineligible = (message: string): never => fail("build", "ineligible", message);

const ASSET_ID = /^[0-9a-f]{68}$/;

/**
 * Each source's transaction created its outpoint holding its amount, no outpoint repeats, and
 * its assets have lowercase ids and no negative amount.
 */
function checkSources(sources: TemplateSource[], names: string[]): Source[] {
    const n = names.length;
    if (sources.length !== n) ineligible(`${sources.length} sources for ${n} inputs`);
    return sources.map((s, i) => {
        for (const { id, amount } of s.assets ?? []) {
            if (!ASSET_ID.test(id)) {
                ineligible(
                    `input "${names[i]}" holds an asset id that is not 34 bytes of lowercase hex`,
                );
            }
            if (amount < 0n) {
                ineligible(`input "${names[i]}" holds a negative amount of asset ${id}`);
            }
        }
        let tx: Transaction;
        try {
            tx = Transaction.fromRaw(hex.decode(s.tx));
        } catch (error) {
            return ineligible(`source ${i}: bad transaction: ${errorText(error)}`);
        }
        const inRange = Number.isInteger(s.vout) && s.vout >= 0 && s.vout < tx.outputsLength;
        const out = inRange ? tx.getOutput(s.vout) : undefined;
        if (!out?.script || tx.id !== s.txid || out.amount !== s.amount) {
            return ineligible(`source ${i} is not the output of its transaction`);
        }
        if (sources.slice(0, i).some((o) => o.txid === s.txid && o.vout === s.vout)) {
            ineligible(`source ${i} repeats an outpoint`);
        }
        return { ...s, script: out.script };
    });
}

interface Token {
    op: number;
    data: Uint8Array;
}

/** A script's opcodes with their data, as btcd's tokenizer reads any byte; undefined if truncated. */
function tokens(script: Uint8Array): Token[] | undefined {
    const out: Token[] = [];
    for (let i = 0; i < script.length; ) {
        const op = script[i++];
        // OP_PUSHDATA1, 2 and 4 read their length from the next 1, 2 and 4 bytes.
        const width = op >= OP.PUSHDATA1 && op <= OP.PUSHDATA4 ? 1 << (op - OP.PUSHDATA1) : 0;
        if (i + width > script.length) return undefined;
        let n = op < OP.PUSHDATA1 ? op : 0;
        for (let b = width - 1; b >= 0; b--) n = n * 256 + script[i + b];
        i += width;
        if (i + n > script.length) return undefined;
        out.push({ op, data: script.subarray(i, i + n) });
        i += n;
    }
    return out;
}

/** The highest `<x> OP_CHECKLOCKTIMEVERIFY` and `<x> OP_CHECKSEQUENCEVERIFY` of a leaf. */
function leafLocks(script: Uint8Array): { cltv?: number; csv?: number } {
    const locks: { cltv?: number; csv?: number } = {};
    let prev: Token = { op: OP.OP_0, data: new Uint8Array() };
    for (const token of tokens(script) ?? []) {
        const key =
            token.op === OP.CHECKLOCKTIMEVERIFY
                ? "cltv"
                : token.op === OP.CHECKSEQUENCEVERIFY
                  ? "csv"
                  : undefined;
        const n = key && pushedNum(prev);
        if (key && n !== undefined) locks[key] = Math.max(locks[key] ?? 0, n);
        prev = token;
    }
    return locks;
}

/**
 * The number a token pushes: OP_1 to OP_16 their own, data a minimal Script number of up to 5 bytes
 * in 0..2^32-1, any other opcode 0.
 */
function pushedNum({ op, data }: Token): number | undefined {
    if (op >= OP.OP_1 && op <= OP.OP_16) return op - OP.OP_1 + 1;
    try {
        const n = LOCK_NUM.decode(data);
        return n >= 0n && n <= BigInt(MAX_UINT32) ? Number(n) : undefined;
    } catch {
        return undefined;
    }
}

const isCLTV = (token: string) => opcodeValue(token) === OP.CHECKLOCKTIMEVERIFY;

/**
 * The emulator takes only closures on a leaf naming its key, and arkd takes a locktime only from a
 * CLTV multisig. Returns that locktime.
 */
function checkClosure(
    input: CompiledInput,
    script: Uint8Array,
    type: TemplateType,
): number | undefined {
    const asm = input.leaf.asm;
    const emulated = asm.some(
        (token) =>
            tweakedBy(token, "EMULATOR_KEY") !== undefined ||
            tweakedBy(token, "OPERATOR_KEY") !== undefined ||
            token.startsWith("<TWEAK:"),
    );
    const cltv = type !== "onchain" && asm.some(isCLTV);
    if (!emulated && !cltv) return undefined;
    let closure: ReturnType<typeof decodeTapscript> | undefined;
    try {
        closure = decodeTapscript(script);
    } catch {
        // checked below
    }
    const what = `input "${input.name}": leaf "${input.leaf.name}"`;
    if (cltv && closure?.type !== TapscriptType.CLTVMultisig) {
        fail("build", "unsupported", `${what} is not a CLTV multisig closure`);
    }
    if (!closure) return fail("build", "unsupported", `${what} is not a closure`);
    return cltv ? Number(closure.params.absoluteTimelock) : undefined;
}

/** Whether nSequence `seq` satisfies `<req> OP_CHECKSEQUENCEVERIFY` (BIP 112). */
function acceptsCSV(seq: number, req: number): boolean {
    if ((req & SEQ_DISABLED) !== 0) return true;
    return (
        (seq & SEQ_DISABLED) === 0 &&
        (seq & SEQ_SECONDS) === (req & SEQ_SECONDS) &&
        (seq & SEQ_MASK) >= (req & SEQ_MASK)
    );
}

/** P2TR with a valid key off chain, a script that parses on chain. */
function checkOutputScript(script: Uint8Array, onchain: boolean, name: string): void {
    const what = `output "${name}"`;
    if (onchain) {
        if (script.length === 0 || !tokens(script)) {
            ineligible(`${what}: malformed script of ${script.length} bytes`);
        }
        return;
    }
    if (script.length !== 34 || script[0] !== OP.OP_1 || script[1] !== 32) {
        ineligible(`${what}: an offchain output needs a P2TR script, got ${script.length} bytes`);
    }
    if (valueError("pubkey", concatBytes(Uint8Array.of(2), script.subarray(2)))) {
        ineligible(`${what}: an offchain output needs a valid taproot key`);
    }
}

/** The spend's inputs at their final positions, with no output; a proof's message input first. */
function newDraft(type: TemplateType, sources: Source[], sequences?: number[], lockTime = 0) {
    const tx = new Transaction({ version: type === "virtual" ? 3 : 2, lockTime });
    if (type === "proof") tx.addInput({ txid: new Uint8Array(32), index: 0, sequence: FINAL });
    sources.forEach((s, slot) => {
        tx.addInput({ txid: s.txid, index: s.vout, sequence: sequences?.[slot] ?? FINAL });
    });
    return tx;
}

const lookupIn =
    (t: CompiledTemplate, variables: Record<string, Uint8Array>) =>
    (name: string): Value => ({ type: t.variables[name], raw: variables[name] });

/** Every expression of a compiled template, found by walking it; its source document is skipped. */
function expressions(node: unknown, out: string[][] = []): string[][] {
    if (node instanceof Map) node = [...node.values()];
    if (node === null || typeof node !== "object" || ArrayBuffer.isView(node)) return out;
    if ("expr" in node) out.push((node as { expr: string[] }).expr);
    else {
        for (const [key, value] of Object.entries(node)) {
            if (key !== "document") expressions(value, out);
        }
    }
    return out;
}

/** The assets the sources hold, a group per asset id in id order, inputs at their slot. */
function heldAssets(sources: Source[]): Uint8Array | undefined {
    const ids = new Set(sources.flatMap((s) => (s.assets ?? []).map(({ id }) => id)));
    const groups = [...ids].sort().flatMap((id) => {
        const ins = assetInputs(sources, id);
        return ins.length > 0 ? [AssetGroup.create(AssetId.fromString(id), null, ins, [], [])] : [];
    });
    return groups.length > 0 ? Packet.create(groups).serialize() : undefined;
}

/** The virtual size once signed: 64-byte signatures, the bound items, leaf script and control block. */
function vsize(tx: Transaction, spends: Spending[]): number {
    let witness = 2; // marker and flag
    for (const s of spends) {
        const signatures = s.leaf.witness.filter((w) => w.type === "signature");
        witness += RawWitness.encode([
            ...signatures.map(() => new Uint8Array(64)),
            ...s.witness,
            scriptFromTapLeafScript(s.proof),
            TaprootControlBlock.encode(s.proof[0]),
        ]).length;
    }
    return Math.ceil((tx.unsignedTx.length * 4 + witness) / 4);
}

/** A template bound to keys, variables and sources, as the Executor instantiates one. */
class Instance {
    readonly contracts: DerivedContract[] = [];
    readonly sequences: number[] = [];
    locktime = 0;
    /** The spend's inputs without outputs, as expressions see it; locks are set once resolved. */
    draft: Transaction;

    constructor(
        readonly t: CompiledTemplate,
        readonly keys: TemplateKeys,
        readonly variables: Record<string, Uint8Array>,
        readonly sources: Source[],
    ) {
        this.draft = newDraft(t.type, sources);
    }

    /** The draft input of a slot: a proof's message input comes first. */
    index(slot: number): number {
        return this.t.type === "proof" ? slot + 1 : slot;
    }

    /** What an expression of `slot` reads: the draft, each coin and the slot's expiry. */
    context(slot: number): EvalContext {
        const prevouts: EvalContext["prevouts"] = this.sources.map((s) => ({
            amount: s.amount,
            script: s.script,
            arkTx: hex.decode(s.tx),
        }));
        // A proof's message input holds nothing and shows the first source's script.
        if (this.t.type === "proof") {
            prevouts.unshift({ amount: 0n, script: this.sources[0].script });
        }
        return {
            tx: this.draft,
            inputIndex: this.index(slot),
            prevouts,
            expiry: this.sources[slot].expiry,
            assetPacket: heldAssets(this.sources),
        };
    }

    /** `b`'s pieces concatenated; an expression runs in the VM on the draft. */
    async resolve(b: ByteTemplate, slot: number): Promise<Uint8Array> {
        const parts: Uint8Array[] = [];
        for (const piece of b) {
            if ("hex" in piece) parts.push(piece.hex);
            else if ("name" in piece) parts.push(this.variables[piece.name]);
            else if ("program" in piece) {
                const o = this.t.outputs[piece.program];
                const { contract } = o.locking as { contract: CompiledConstruction };
                const ct = await this.contractOf(contract, o.from, `output "${o.name}"`);
                parts.push(ct.pkScript.subarray(2));
            } else {
                const lookup = lookupIn(this.t, this.variables);
                parts.push(await evaluate(piece.expr, lookup, this.context(slot)));
            }
        }
        return concatBytes(...parts);
    }

    /** `b` resolved, canonical for `type`. */
    async decoded(b: ByteTemplate, type: string, slot: number, what: string): Promise<Uint8Array> {
        const raw = await this.resolve(b, slot);
        const error = valueError(type, raw);
        return error ? ineligible(`${what}: ${error}`) : raw;
    }

    async contractOf(
        c: CompiledConstruction,
        slot: number,
        what: string,
    ): Promise<DerivedContract> {
        const args = new Map<string, Value>();
        for (const f of flatFields(c.definition, c.definition.constructorInputs)) {
            const value = c.args.get(f.name) as ByteTemplate;
            args.set(f.name, {
                type: f.type,
                raw: await this.decoded(value, f.type, slot, `${what}: argument "${f.name}"`),
            });
        }
        const taptree = c.taptree === undefined ? undefined : this.variables[c.taptree];
        return deriveContract(c.definition, args, this.keys, taptree);
    }

    async amount(b: ByteTemplate, slot: number): Promise<bigint> {
        const raw = await this.resolve(b, slot);
        const n = readInt(raw);
        if (n === undefined || n < 1) {
            ineligible(`amount of ${raw.length} bytes is not a positive number`);
        }
        return BigInt(n as number);
    }

    /** A number, or the value of the int variable it names. */
    intValue(spec: number | string): number {
        return typeof spec === "number" ? spec : (readInt(this.variables[spec]) as number);
    }

    feeCap(): bigint {
        return this.t.fee ? BigInt(this.intValue(this.t.fee.max)) : 0n;
    }

    allocate(fee: bigint, dust: bigint) {
        return allocate(this.t, this.sources, fee, dust, this.feeCap(), this);
    }

    /** Each input's contract, checked against its source; then the locks. */
    async instantiate(): Promise<void> {
        const { t } = this;
        const locktimes: (number | undefined)[] = [];
        const csvs: (number | undefined)[] = [];
        for (const [slot, input] of t.inputs.entries()) {
            const ct = await this.contractOf(input.contract, slot, `input "${input.name}"`);
            const leaf = scriptFromTapLeafScript(ct.leaf(input.fn.name, input.leaf.name));
            const { cltv, csv } = leafLocks(leaf);
            locktimes.push(checkClosure(input, leaf, t.type) ?? cltv);
            csvs.push(csv);
            if (!equalBytes(this.sources[slot].script, ct.pkScript)) {
                ineligible(`input "${input.name}": source script differs from the contract`);
            }
            this.contracts.push(ct);
        }
        const domains = new Set(
            locktimes.flatMap((lt) => (lt === undefined ? [] : [lt >= LOCKTIME_THRESHOLD])),
        );
        if (domains.size > 1) {
            fail("build", "unsupported", "locktimes mix block heights and timestamps");
        }
        this.resolveLocks(locktimes, csvs);
        this.draft = newDraft(t.type, this.sources, this.sequences, this.locktime);
    }

    /** nLockTime and every nSequence: a stated value, or the one the spent leaf asks for. */
    resolveLocks(locktimes: (number | undefined)[], csvs: (number | undefined)[]): void {
        const { t } = this;
        let locktime = Math.max(0, ...locktimes.filter((lt) => lt !== undefined));
        if (t.locktime !== undefined) {
            const n = this.intValue(t.locktime);
            const domain = (lt: number) => lt >= LOCKTIME_THRESHOLD;
            if (n < locktime || (locktime > 0 && domain(n) !== domain(locktime))) {
                ineligible(`locktime ${n} is not accepted by the spent leaves`);
            }
            locktime = n;
        }
        this.locktime = locktime;
        for (const [slot, input] of t.inputs.entries()) {
            // arkd rebuilds a virtual transaction and enforces a locktime only on the inputs
            // spent through a CLTV multisig leaf.
            if (t.type === "virtual") {
                this.sequences.push(locktimes[slot] === undefined ? FINAL : FINAL - 1);
                continue;
            }
            const csv = csvs[slot];
            let seq = csv ?? (locktime > 0 ? FINAL - 1 : FINAL);
            if (input.sequence !== undefined) {
                seq = this.intValue(input.sequence);
                if (csv !== undefined && !acceptsCSV(seq, csv)) {
                    ineligible(
                        `input "${input.name}": sequence ${seq} is not accepted by its leaf`,
                    );
                }
            }
            this.sequences.push(seq);
        }
    }

    /** Per input, the spent leaf, its non-signature items and the covenant it runs. */
    async spends(): Promise<Spending[]> {
        const out: Spending[] = [];
        for (const [slot, input] of this.t.inputs.entries()) {
            const ct = this.contracts[slot];
            const witness: Uint8Array[] = [];
            for (const item of input.leaf.witness) {
                if (item.type === "signature") continue;
                const what = `input "${input.name}" witness "${item.name}"`;
                const value = input.witness.get(item.name) as ByteTemplate;
                witness.push(await this.decoded(value, item.type, slot, what));
            }
            // Metadata lists stack items top first; a witness lists them bottom first.
            witness.reverse();
            const spending: Spending = {
                leaf: input.leaf,
                proof: ct.leaf(input.fn.name, input.leaf.name),
                witness,
            };
            const script = ct.covenants.get(input.fn.name);
            if (script) {
                const args: Uint8Array[] = [];
                for (const { field, value } of input.arguments) {
                    const what = `input "${input.name}" argument "${field.name}"`;
                    args.push(await this.decoded(value, field.type, slot, what));
                }
                // The first flattened input ends on top of the stack.
                spending.entry = { vin: slot, script, witness: RawWitness.encode(args.reverse()) };
            }
            out.push(spending);
        }
        return out;
    }

    async outputScripts(): Promise<Uint8Array[]> {
        const out: Uint8Array[] = [];
        for (const o of this.t.outputs) {
            const l = o.locking;
            if ("from" in l) out.push(this.sources[l.from].script);
            else if ("contract" in l) {
                const ct = await this.contractOf(l.contract, o.from, `output "${o.name}"`);
                out.push(ct.pkScript);
            } else {
                const script = await this.resolve(l.script, o.from);
                checkOutputScript(script, o.onchain, o.name);
                out.push(script);
            }
        }
        return out;
    }

    /** What the operator charges a proof's inputs and its outputs at the amounts they receive. */
    async intentFee(scripts: Uint8Array[], fee: BuildTemplateInput["fee"]): Promise<bigint> {
        const { t, sources } = this;
        const estimator = new Estimator(fee.intent ?? {});
        // Each fee rounds up to whole satoshis.
        const add = (sum: bigint, what: string, evaluate: () => FeeAmount): bigint => {
            let f: FeeAmount;
            try {
                f = evaluate();
            } catch (error) {
                return ineligible(`${what}: fee program: ${errorText(error)}`);
            }
            if (Number.isNaN(f.value) || f.value < 0 || f.value > Number(MAX_AMOUNT)) {
                ineligible(`${what}: fee ${f.value} out of range`);
            }
            return sum + BigInt(f.satoshis);
        };
        const date = (unix?: number) => (unix === undefined ? undefined : new Date(unix * 1000));
        let inputs = 0n;
        for (const [slot, s] of sources.entries()) {
            const input = t.inputs[slot];
            inputs = add(inputs, `input "${input.name}"`, () =>
                input.onchain
                    ? estimator.evalOnchainInput({ amount: s.amount })
                    : estimator.evalOffchainInput({
                          amount: s.amount,
                          expiry: date(s.expiry),
                          birth: date(s.createdAt),
                          type: s.swept ? "recoverable" : "vtxo",
                          weight: 0,
                      }),
            );
        }
        let charged = inputs;
        for (let round = 0; round < MAX_FEE_ROUNDS; round++) {
            const a = await this.allocate(charged, fee.dust);
            let next = inputs;
            for (const [k, o] of t.outputs.entries()) {
                const out = { amount: a.sats[k], script: hex.encode(scripts[k]) };
                next = add(next, `output "${o.name}"`, () =>
                    o.onchain
                        ? estimator.evalOnchainOutput(out)
                        : estimator.evalOffchainOutput(out),
                );
            }
            if (next === charged) return charged;
            charged = next;
        }
        return ineligible("the intent fee does not converge");
    }

    /** The stated `output_index`, else after a proof's offchain outputs, else last. */
    extensionIndex(): number {
        const { t } = this;
        if (t.packets && t.packets.index >= 0) return t.packets.index;
        return t.outputs.filter((o) => t.type !== "proof" || !o.onchain).length;
    }

    /** Each output's position; an automatic extension shifts what follows it. */
    positions(extension: number): number[] {
        const auto = this.t.packets !== undefined && this.t.packets.index < 0 && extension >= 0;
        return this.t.outputs.map((o) => (auto && o.index >= extension ? o.index + 1 : o.index));
    }

    async build(fee: BuildTemplateInput["fee"]): Promise<BuiltTemplate> {
        const { t } = this;
        const spends = await this.spends();
        const scripts = await this.outputScripts();
        let charged = t.type === "proof" ? await this.intentFee(scripts, fee) : 0n;
        let a = await this.allocate(charged, fee.dust);

        const entries = spends.flatMap((s) => (s.entry ? [s.entry] : []));
        const packets = await extensionPackets(t, this.sources, a, entries, this);
        if (packets.length === 0 && t.packets && t.packets.index >= 0) {
            ineligible("nothing to write in the extension");
        }
        const extension = packets.length > 0 ? this.extensionIndex() : -1;
        const pos = this.positions(extension);
        const outs: { script: Uint8Array; amount: bigint }[] = [];
        t.outputs.forEach((_, k) => {
            outs[pos[k]] = { script: scripts[k], amount: a.sats[k] };
        });
        if (extension >= 0) {
            try {
                outs[extension] = Extension.create(packets).txOut();
            } catch (error) {
                ineligible(`extension: ${errorText(error)}`);
            }
        }

        const tx = this.packet(outs, spends);
        if (t.type === "onchain") {
            const rate = fee.onchainFeeRate;
            if (rate === undefined) return ineligible("no on-chain fee estimate");
            if (!Number.isFinite(rate) || rate < 0) ineligible(`bad on-chain fee rate ${rate}`);
            const vbytes = vsize(tx, spends);
            const sats = Math.floor(vbytes * rate);
            if (!Number.isSafeInteger(sats)) {
                fail(
                    "build",
                    "unaffordable",
                    `on-chain fee of ${vbytes} vB at ${rate} sat/vB is out of range`,
                );
            }
            charged = BigInt(sats);
            a = await this.allocate(charged, fee.dust);
            t.outputs.forEach((_, k) => tx.updateOutput(pos[k], { amount: a.sats[k] }));
        }
        const onchain =
            t.type === "proof"
                ? pos.filter((_, k) => t.outputs[k].onchain).sort((x, y) => x - y)
                : [];
        return { type: t.type, tx, extension, fee: charged, onchain };
    }

    /** The PSBT: per input its prevout, spent leaf, taptree, bound items and revealed covenants. */
    packet(outs: { script: Uint8Array; amount: bigint }[], spends: Spending[]): Transaction {
        const { t } = this;
        const tx = new Transaction({
            version: t.type === "virtual" ? 3 : 2,
            lockTime: this.locktime,
        });
        this.sources.forEach((s, slot) => {
            const ct = this.contracts[slot];
            tx.addInput({
                txid: s.txid,
                index: s.vout,
                sequence: this.sequences[slot],
                witnessUtxo: { amount: s.amount, script: s.script },
                tapLeafScript: [spends[slot].proof],
            });
            setArkPsbtField(tx, slot, VtxoTaprootTree, ct.tapTree);
            if (spends[slot].witness.length > 0) {
                setArkPsbtField(tx, slot, ConditionWitness, spends[slot].witness);
            }
            const hashes = t.inputs[slot].unspentCovenants.map((fn) =>
                arkadeScriptHash(ct.covenants.get(fn) as Uint8Array),
            );
            if (hashes.length > 0) setArkPsbtField(tx, slot, OperatorKeyTweak, hashes);
        });
        for (const out of outs) tx.addOutput(out);
        return tx;
    }
}

/**
 * Builds the unsigned spend of `sources` from a template, as the Executor builds one: decode,
 * compile, bind, then the sources are checked before anything reads them. One coin per input.
 */
export async function buildTemplate(input: BuildTemplateInput): Promise<BuiltTemplate> {
    const compiled = compileTemplate(decodeTemplate(input.document), input.artifacts, {
        singleOperatorKey: input.singleOperatorKey,
    });
    const { template: t, keys, variables } = bindTemplate(compiled, input.keys, input.variables);
    const instance = new Instance(
        t,
        keys,
        variables,
        checkSources(
            input.sources,
            t.inputs.map((i) => i.name),
        ),
    );
    // Refuses a bad expression before the first one runs, which needs the VM.
    // ponytail: with several defects this can report an expression's before an earlier stage's
    // error; the upgrade is running it after instantiate's first stage.
    for (const expr of expressions(t)) prepare(expr, lookupIn(t, variables));
    await instance.instantiate();
    return instance.build(input.fee);
}
