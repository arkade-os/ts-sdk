/** Raised only before provider submission, so callers can release an unsent reservation. */
export class SendDeadlineExceededError extends Error {
    constructor(validUntil: number) {
        super(`Send deadline ${validUntil} expired before provider submission`);
        this.name = "SendDeadlineExceededError";
    }
}

/** A timed onchain spend failed before it could be sent to a provider. */
export class OnchainCosignNotSubmittedError extends Error {
    constructor(cause: unknown) {
        super(cause instanceof Error ? cause.message : String(cause), { cause });
        this.name = "OnchainCosignNotSubmittedError";
    }
}

export function captureSendDeadline(value: unknown, required = false): number | undefined {
    if (value === undefined && !required) return undefined;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
        throw new TypeError("validUntil must be a positive safe integer UNIX timestamp in seconds");
    }
    return value;
}

export function assertSendDeadline(validUntil?: number): void {
    if (validUntil !== undefined && Date.now() / 1000 >= validUntil) {
        throw new SendDeadlineExceededError(validUntil);
    }
}
