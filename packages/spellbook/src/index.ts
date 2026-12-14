/**
 * Reusable Arkade Language spells. Each export is one object whose `files` hold every spell's source,
 * keyed by package path, so they drop straight into a compile input with whatever the spell imports.
 *
 * @example
 * ```ts
 * import { compile } from "@arkade-os/sdk/compiler";
 * import { DIA } from "@arkade-os/spellbook";
 *
 * // Your source writes `import { DIA } from "@arkade-os/spellbook/lib/dia.ark";`
 * await compile(
 *     { entry: "contracts/mine.ark", files: { "contracts/mine.ark": src, ...DIA.files } },
 *     { singleOperatorKey: true },
 * );
 * ```
 *
 * @module spellbook
 */

import diaSource from "../lib/dia.ark";

const DIA_PATH = "@arkade-os/spellbook/lib/dia.ark";

// ponytail: every spell's `files` is the whole book, as the compiler reads only what imports reach
// and the artifact stays the same. Ceiling: each compile input carries every spell's source.
const BOOK: Record<string, string> = { [DIA_PATH]: diaSource };

/** Library verifying DIA's signed OracleUpdate intents: see `lib/dia.ark` and the README. */
export const DIA: { path: string; files: Record<string, string> } = {
    path: DIA_PATH,
    files: BOOK,
};
