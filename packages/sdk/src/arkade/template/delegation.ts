import type { CompiledTemplate } from "./compile.js";

/**
 * The rules that relate `delegation` to the compiled template.
 * ponytail: checks nothing yet, so trigger rules, schedule variables and context-free contract
 * arguments (R11) pass unchecked; upgrade = the spec's Trigger and Validation rules.
 */
export function checkDelegation(_t: CompiledTemplate): void {}
