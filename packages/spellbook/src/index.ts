/**
 * Reusable Arkade Script spells. Each export is one object keyed by package path, so a spell's
 * `files` drop straight into a compile input.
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
import type { CompilerArtifact } from "@arkade-os/sdk/compiler";
import outputsSource from "../lib/outputs.ark";
import forwardSource from "../contracts/forward.ark";
import forwardArtifact from "../contracts/forward.json";

const OUTPUTS = "@arkade-os/spellbook/lib/outputs.ark";
const FORWARD = "@arkade-os/spellbook/contracts/forward.ark";

/**
 * Library with `pays(int i, bytes32 program, int amount) bool`: output `i` pays at least `amount`
 * sats to the v1 witness program `program`.
 */
export const Outputs: { path: string; files: Record<string, string> } = {
    path: OUTPUTS,
    files: { [OUTPUTS]: outputsSource },
};

/**
 * Contract `Forward(pubkey owner, bytes32 receiverScript)`: anyone may forward the coin, with its
 * assets, to `receiverScript`; `owner` exits after the operator's exit delay.
 */
export const Forward: {
    path: string;
    files: Record<string, string>;
    artifact: CompilerArtifact;
    program: arkade.Program;
} = {
    path: FORWARD,
    files: { [FORWARD]: forwardSource, ...Outputs.files },
    /** The committed artifact: its `codeHash` fixes the contract's address. */
    artifact: forwardArtifact as unknown as CompilerArtifact,
    program: arkade.programFromArtifact(forwardArtifact as unknown as CompilerArtifact),
};
