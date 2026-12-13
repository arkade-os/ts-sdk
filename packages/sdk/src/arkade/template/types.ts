/** @experimental */
export type TemplateStage = "decode" | "compile" | "bind" | "build";

/** @experimental */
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

/** The message of a caught value. */
export const errorText = (error: unknown) =>
    error instanceof Error ? error.message : String(error);

export function fail(stage: TemplateStage, code: TemplateErrorCode, message: string): never {
    throw new TemplateError(stage, code, message);
}

/**
 * 33-byte compressed keys; `exitDelay` is the operator's `unilateralExitDelay` (blocks below 512,
 * else seconds, a multiple of 512).
 * @experimental
 */
export interface TemplateKeys {
    server: Uint8Array;
    emulator?: Uint8Array;
    cosigner?: Uint8Array;
    exitDelay?: bigint;
}

/** @experimental */
export interface TemplateSource {
    txid: string;
    vout: number;
    /** Raw hex of the transaction that created the output. */
    tx: string;
    amount: bigint;
    /** 34-byte asset ids in hex. */
    assets?: { id: string; amount: bigint }[];
    /** Unix seconds. */
    expiry?: number;
    /** Unix seconds. */
    createdAt?: number;
    confirms?: number;
    swept?: boolean;
}
