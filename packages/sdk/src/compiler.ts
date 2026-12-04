/**
 * Compile Arkade source into an SDK {@link Program}. Needs the optional peer
 * `@arkade-os/compiler`, which is loaded on the first {@link compile} call.
 *
 * @module compiler
 */

import type {
    CompileInput,
    CompileOptions,
    CompilerArtifact,
    DebugInfo,
    Diagnostic,
} from "@arkade-os/compiler";

import { programFromArtifact, type ProgramFromArtifactOptions } from "./arkade/artifact";
import type { Program } from "./arkade/program";

export type { CompileInput, CompileOptions, CompilerArtifact, DebugInfo, Diagnostic };

export interface CompileOutput {
    program: Program;
    /** The compiler's artifact, carrying the source bundle, compiler version and fingerprint. */
    artifact: CompilerArtifact;
    /**
     * The artifact of each contract `program` instantiates, which `programFromArtifact` needs to
     * read `artifact` again. Empty with compiler 0.1.x, which does not return them.
     */
    contracts: CompilerArtifact[];
    /** The debug file: each covenant's source map. Absent with `debug: false`. */
    debug?: DebugInfo;
    /** Warnings; errors reject with {@link CompileError}. */
    diagnostics: Diagnostic[];
}

/** The source did not compile. `diagnostics` lists every error and warning. */
export class CompileError extends Error {
    override readonly name = "CompileError";
    constructor(readonly diagnostics: Diagnostic[]) {
        super(
            diagnostics
                .filter((d) => d.severity === "error")
                .map(
                    (d) =>
                        `${d.file}${d.start ? `:${d.start.line}:${d.start.column}` : ""}: ${d.message}`,
                )
                .join("\n") || "compilation failed",
        );
    }
}

const PEER = "@arkade-os/compiler";

/**
 * Compile `input.entry` and its imports from `input.files` into a {@link Program}, linked to the
 * contracts it instantiates. Compiler 0.1.x does not return those: pass their artifacts in
 * `contracts`, as `programFromArtifact` takes them. Any passed with 0.2.0 are merged in.
 */
export async function compile(
    input: CompileInput,
    options?: CompileOptions & Pick<ProgramFromArtifactOptions, "contracts">,
): Promise<CompileOutput> {
    let compiler: typeof import("@arkade-os/compiler");
    try {
        compiler = await import("@arkade-os/compiler");
    } catch (error) {
        // Only a missing peer gets the install hint; anything else keeps its own error.
        const code = (error as { code?: unknown } | null)?.code;
        if (
            (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") &&
            String((error as Error).message).includes(`'${PEER}'`)
        ) {
            throw new Error(
                `@arkade-os/sdk/compiler needs the optional peer ${PEER}: npm install --save-exact ${PEER}`,
                { cause: error },
            );
        }
        throw error;
    }
    const { contracts = [], ...compilerOptions } = options ?? {};
    const result = await compiler.compile(input, compilerOptions);
    if (result.artifact === null) throw new CompileError(result.diagnostics);
    // Compiler 0.1.x returns no `contracts`. The compiler's go first, so passed-in duplicates
    // cannot use up the layout budget `programFromArtifact` shares across the list.
    const children = result.contracts ?? [];
    const debug = result.debug ?? undefined;
    return {
        program: programFromArtifact(result.artifact, {
            debug,
            contracts: [...children, ...contracts],
        }),
        artifact: result.artifact,
        contracts: children,
        ...(debug ? { debug } : {}),
        diagnostics: result.diagnostics,
    };
}
