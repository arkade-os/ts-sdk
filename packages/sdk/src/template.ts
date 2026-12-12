import type { CompilerArtifact } from "./compiler.js";
import { readArtifact } from "./arkade/template/definition.js";

export {
    TemplateError,
    type TemplateErrorCode,
    type TemplateStage,
} from "./arkade/template/types.js";

/**
 * The id an Executor gives an artifact: the SHA-256 of its canonical definition, compiler
 * metadata (`codeHash` and `contracts` included) left out.
 * @experimental
 */
export const artifactId = (artifact: CompilerArtifact | string): string =>
    readArtifact(artifact, "decode").id;
