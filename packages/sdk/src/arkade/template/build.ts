import { exitDelaySequence } from "../../utils/timelock.js";
import type { CompiledTemplate } from "./compile.js";
import { NAMED_VAR } from "./document.js";
import { errorText, MAX_SCRIPT_NUM, readInt, valueError } from "./expression.js";
import { fail, type TemplateKeys } from "./types.js";

/** A compiled template with keys and variables checked against it. */
export interface BoundTemplate {
    template: CompiledTemplate;
    keys: TemplateKeys;
    /** Exactly the declared variables, sealed ones as plaintext. */
    variables: Record<string, Uint8Array>;
}

const MAX_UINT32 = 0xffffffff;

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
