export type TemplateStage = "decode" | "compile" | "bind" | "build";

export type TemplateErrorCode =
    | "invalid_template"
    | "invalid_artifact"
    | "unsupported_version"
    | "invalid_variables"
    | "unsupported"
    | "ineligible"
    | "unaffordable";

/** @experimental */
export class TemplateError extends Error {
    override readonly name = "TemplateError";

    constructor(
        readonly stage: TemplateStage,
        readonly code: TemplateErrorCode,
        message: string,
    ) {
        super(`${stage}: ${message}`);
    }
}

export function fail(stage: TemplateStage, code: TemplateErrorCode, message: string): never {
    throw new TemplateError(stage, code, message);
}
