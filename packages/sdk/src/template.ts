import type { CompilerArtifact } from "./compiler.js";
import { readArtifact } from "./arkade/template/definition.js";
import { decodeTemplate } from "./arkade/template/document.js";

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

/**
 * The id an Executor registers a document under: the SHA-256 of its canonical form, normalized
 * as the Executor does.
 * @experimental
 */
export const templateId = (document: string | object): string => decodeTemplate(document).id;
