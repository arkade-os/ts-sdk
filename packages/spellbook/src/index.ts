/**
 * Reusable Arkade Language spells. Each export is one object whose `files` hold every spell's source,
 * keyed by package path, so they drop straight into a compile input with whatever the spell imports.
 *
 * @example
 * ```ts
 * import { compile } from "@arkade-os/sdk/compiler";
 * import { Forward, Outputs } from "@arkade-os/spellbook";
 *
 * // Library: your source writes `import { Outputs } from "@arkade-os/spellbook/lib/outputs.ark";`
 * await compile({ entry: "contracts/mine.ark", files: { "contracts/mine.ark": src, ...Outputs.files } });
 *
 * // Contract as is: the committed artifact and its program.
 * Forward.program;
 *
 * // `new Forward(...)` in your contract: `import "@arkade-os/spellbook/contracts/forward.ark";`
 * await compile({ entry: "contracts/mine.ark", files: { "contracts/mine.ark": src, ...Forward.files } });
 * ```
 *
 * @module spellbook
 */

import { arkade } from "@arkade-os/sdk";
import outputsSource from "../lib/outputs.ark";
import forwardSource from "../contracts/forward.ark";
import forwardArtifact from "../contracts/forward.json";

const OUTPUTS = "@arkade-os/spellbook/lib/outputs.ark";
const FORWARD = "@arkade-os/spellbook/contracts/forward.ark";

// ponytail: every spell's `files` is the whole book, as the compiler reads only what imports reach
// and the artifact stays the same. Ceiling: each compile input carries every spell's source.
const BOOK: Record<string, string> = { [OUTPUTS]: outputsSource, [FORWARD]: forwardSource };

/**
 * Library with `pays(int i, bytes32 program, int amount) bool`: output `i` pays at least `amount`
 * sats to the v1 witness program `program`.
 */
export const Outputs: { path: string; files: Record<string, string> } = {
    path: OUTPUTS,
    files: BOOK,
};

/**
 * Contract `Forward(pubkey owner, bytes32 receiverScript)`: anyone may forward the coin, with its
 * assets, to `receiverScript`; `owner` exits after the operator's exit delay.
 */
export const Forward: {
    path: string;
    files: Record<string, string>;
    /** The committed artifact: its `codeHash` fixes the contract's address. */
    artifact: arkade.CompilerArtifact;
    program: arkade.Program;
} = {
    path: FORWARD,
    files: BOOK,
    artifact: forwardArtifact as unknown as arkade.CompilerArtifact,
    program: arkade.programFromArtifact(forwardArtifact as unknown as arkade.CompilerArtifact),
};
