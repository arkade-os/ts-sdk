/** When to renew a coin. Times are Unix milliseconds. */
export type RenewalSchedule =
    | { kind: "time"; expiresAt: number; opensAt: number; fallbackAt: number }
    | { kind: "height"; expiresAtHeight: number }
    | { kind: "unknown" };

/**
 * When a coin's renewal opens, and when the application should do it itself if nobody else has.
 * `expiresAt` is in Unix milliseconds. A coin that expires at a block height has no time here, and
 * a missing, invalid or contradictory expiry is "unknown".
 */
export function renewalSchedule({
    expiresAt,
    expiresAtHeight,
    beforeExpirySeconds,
    fallbackDelaySeconds,
}: {
    expiresAt: number | null;
    expiresAtHeight?: number | null;
    beforeExpirySeconds: number;
    fallbackDelaySeconds: number;
}): RenewalSchedule {
    const leadMs = beforeExpirySeconds * 1000;
    if (
        !Number.isSafeInteger(beforeExpirySeconds) ||
        !Number.isSafeInteger(leadMs) ||
        !Number.isSafeInteger(fallbackDelaySeconds) ||
        fallbackDelaySeconds < 0 ||
        fallbackDelaySeconds >= beforeExpirySeconds
    ) {
        throw new RangeError("Invalid renewal timing policy");
    }

    if (expiresAtHeight != null) {
        return expiresAt === null && Number.isSafeInteger(expiresAtHeight) && expiresAtHeight > 0
            ? { kind: "height", expiresAtHeight }
            : { kind: "unknown" };
    }
    if (
        expiresAt === null ||
        !Number.isSafeInteger(expiresAt) ||
        expiresAt > 8_640_000_000_000_000 ||
        expiresAt < leadMs
    ) {
        return { kind: "unknown" };
    }
    const opensAt = expiresAt - leadMs;
    return { kind: "time", expiresAt, opensAt, fallbackAt: opensAt + fallbackDelaySeconds * 1000 };
}
