import { OPCODE_VALUES } from "../opcodes.js";
import type { ByteTemplate } from "./expression.js";
import { checkExpression, isContextFree } from "./expression.js";
import type { CompiledTemplate } from "./compile.js";
import { DECIMAL, HEX, opcodeValue } from "./definition.js";
import { NAME, type TriggerRule } from "./document.js";
import { fail } from "./types.js";

const bad = (message: string): never => fail("compile", "invalid_template", message);

const SOURCE = /^(?:raw|tlv:(?:0|[1-9][0-9]?|1[0-9]{2}|2[0-4][0-9]|25[0-5]))$/;
const KEYS = ["SEALING_KEY", "OPERATOR_KEY", "EMULATOR_KEY", "ENCRYPTION_KEY", "SERVER_KEY"];

/** Opcodes that read a coin, the executing input, an expiry, the clock or a signature: the funding transaction has none. */
const REFUSED = new Set<number>([
    ...Object.entries(OPCODE_VALUES)
        .filter(([name]) => name.startsWith("OP_INSPECTINPUTARKADE"))
        .map(([, value]) => value),
    ...[
        "OP_INSPECTINPUTVALUE",
        "OP_INSPECTINPUTSCRIPTPUBKEY",
        "OP_INSPECTINPUTPACKET",
        "OP_PUSHCURRENTINPUTINDEX",
        "OP_PUSHEXPIRY",
        "OP_CHECKTIME",
        "OP_SIGHASH",
        "OP_CHECKSIG",
        "OP_CHECKSIGVERIFY",
        "OP_CHECKSIGADD",
        "OP_INSPECTINTENTMESSAGE",
        "OP_CHECKLOCKTIMEVERIFY",
        "OP_CHECKSEQUENCEVERIFY",
    ].map((name) => opcodeValue(name) as number),
]);

/** A source is a field of the packet the rule decodes. */
function checkSource(rule: TriggerRule, source: string, where: string): void {
    if (!SOURCE.test(source)) bad(`${where}: "${source}" is not a source`);
    if (rule.packet === undefined) bad(`${where}: source "${source}" needs a packet`);
    if ((rule.decode === "raw") !== (source === "raw")) {
        bad(`${where}: source "${source}" does not fit decode ${rule.decode ?? "tlv"}`);
    }
}

/** A `$(…)` trigger expression; `keys` allows variables and service keys, as in `require`. */
function checkTriggerExpression(
    t: CompiledTemplate,
    rule: TriggerRule,
    text: string,
    where: string,
    keys: boolean,
): void {
    const body = text.startsWith("$(") && text.endsWith(")") ? text.slice(2, -1) : undefined;
    if (body === undefined || body === "" || /[$()]|^ | $| {2}/.test(body)) {
        bad(`${where}: "${text}" is not an expression`);
    }
    for (const token of (body as string).split(" ")) {
        if (token === "<output:index>") {
            if (rule.all_outputs && !keys) bad(`${where}: <output:index> with all_outputs`);
        } else if (token === "<raw>" || token.startsWith("<tlv:")) {
            checkSource(rule, token.slice(1, -1), where);
        } else if (token.startsWith("<")) {
            const name = token.replace(/^<!?|>$/g, "");
            if (KEYS.includes(name) && token === `<${name}>`) {
                if (!keys) bad(`${where}: service key ${token} outside require`);
            } else if (!token.endsWith(">") || !NAME.test(name)) {
                bad(`${where}: bad operand "${token}"`);
            } else if (!keys) {
                bad(`${where}: variable ${token} outside require`);
            } else if (!Object.hasOwn(t.variables, name)) {
                bad(`${where}: undeclared name "${name}"`);
            } else if (token.startsWith("<!")) {
                checkExpression([token], t.variables);
            }
        } else if (!DECIMAL.test(token) && !HEX.test(token)) {
            const op = opcodeValue(token);
            if (op === undefined) bad(`${where}: unknown opcode "${token}"`);
            else if (op >= 0x01 && op <= 0x4e) bad(`${where}: push opcode "${token}"`);
            else if (REFUSED.has(op))
                bad(`${where}: ${token} reads outside the funding transaction`);
        }
    }
}

function checkRule(t: CompiledTemplate, name: string, rule: TriggerRule, captured: Set<string>) {
    const where = `trigger "${name}"`;
    if (t.inputs.find((input) => input.name === name)?.onchain !== false) {
        bad(`${where}: a triggered input is offchain`);
    }
    for (const condition of rule.require ?? []) {
        checkTriggerExpression(t, rule, condition, `${where} require`, true);
    }
    for (const [variable, from] of Object.entries(rule.capture ?? {})) {
        const at = `${where} capture "${variable}"`;
        if (!Object.hasOwn(t.variables, variable)) bad(`${at}: undeclared variable`);
        if (captured.has(variable)) bad(`${where}: variable "${variable}" is captured twice`);
        captured.add(variable);
        if (from === "output:taptree") {
            if (t.variables[variable] !== "bytes")
                bad(`${at}: output:taptree fills a bytes variable`);
        } else if (from.startsWith("$(")) {
            checkTriggerExpression(t, rule, from, at, false);
        } else {
            checkSource(rule, from, at);
        }
    }
    if (rule.group !== undefined) {
        const at = `${where} group`;
        if (rule.group.startsWith("$(")) checkTriggerExpression(t, rule, rule.group, at, false);
        else checkSource(rule, rule.group, at);
    }
}

/** Whether a contract's arguments read nothing but the variables, the output programs they name included. */
function argsFree(t: CompiledTemplate, args: Map<string, ByteTemplate>): boolean {
    return [...args.values()].every((b) =>
        b.every((piece) => {
            if ("expr" in piece) return isContextFree(piece.expr);
            if (!("program" in piece)) return true;
            const locking = t.outputs[piece.program].locking;
            return !("contract" in locking) || argsFree(t, locking.contract.args);
        }),
    );
}

/**
 * The rules that relate `delegation` to the compiled template: trigger rules, and the contract
 * arguments a delegated input needs to derive its address from the variables alone.
 */
export function checkDelegation(t: CompiledTemplate): void {
    const delegation = t.document.delegation;
    if (!delegation) return;
    for (const input of t.inputs) {
        if (!argsFree(t, input.contract.args)) {
            bad(
                `input "${input.name}": a delegated input's contract arguments must be context-free`,
            );
        }
    }
    const rules = Object.entries(delegation.trigger).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
    );
    const captured = new Set<string>();
    for (const [name, rule] of rules) checkRule(t, name, rule, captured);
    if (
        rules.some(([, rule]) => rule.all_outputs) &&
        [...t.document.inputs, ...t.document.outputs].some((entry) => entry.index !== undefined)
    ) {
        bad("no entry has an index when a rule sets all_outputs");
    }
}
