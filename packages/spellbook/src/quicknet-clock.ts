import { isRound } from "./quicknet-round";

export const QUICKNET = Object.freeze({
    publicKey:
        "83cf0f2896adee7eb8b5f01fcad3912212c437e0073e911fb90022d3e760183c8c4b450b6a0a6c3ac6a5776a2d1064510d1fec758c921cc22b0e17e63aaf4bcb5ed66304de9cf809bd274ca73bab4af5a6e9c76a4bc09e76eae8991ef5ece45a",
    chainHash: "52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971",
    scheme: "bls-unchained-g1-rfc9380",
    genesis: 1692803367,
    period: 3,
});

export const QUICKNET_RELAYS = Object.freeze([
    "https://api.drand.sh",
    "https://api2.drand.sh",
    "https://api3.drand.sh",
    "https://drand.cloudflare.com",
]);

export function timeOfRound(round: number): number {
    const unixSeconds = QUICKNET.genesis + (round - 1) * QUICKNET.period;
    if (!isRound(round) || !Number.isSafeInteger(unixSeconds))
        throw new RangeError("Invalid Quicknet round");
    return unixSeconds;
}

/**
 * Describe one Quicknet order from verified indexer observations, in whole Unix seconds.
 * Use original order and admission times even if the funded outputs were renewed.
 * The scheduled draw does not establish when the proof first became available.
 * A missing timestamp does not determine the order's settlement status.
 */
export function quicknetOrderTiming(
    round: number,
    indexed: { order?: Date | null; admission?: Date | null; settlement?: Date | null },
) {
    const seconds = (value: Date | null | undefined) => {
        if (!(value instanceof Date)) return null;
        const timestamp = value.getTime() / 1000;
        return Number.isSafeInteger(timestamp) && timestamp > 0 ? timestamp : null;
    };
    const elapsed = (a: number | null, b: number | null) =>
        a !== null && b !== null && b >= a ? b - a : null;
    const orderedAt = seconds(indexed.order);
    const admittedAt = seconds(indexed.admission);
    const drawAt = timeOfRound(round);
    const settledAt = seconds(indexed.settlement);
    return {
        orderedAt,
        admittedAt,
        drawAt,
        settledAt,
        orderToAdmissionSec: elapsed(orderedAt, admittedAt),
        admissionToDrawSec: elapsed(admittedAt, drawAt),
        drawToSettlementSec: elapsed(drawAt, settledAt),
        orderToSettlementSec: elapsed(orderedAt, settledAt),
    };
}

export function roundAt(unixSeconds: number): number {
    if (!Number.isSafeInteger(unixSeconds) || unixSeconds < 0)
        throw new RangeError("Invalid Unix time");
    return Math.max(0, Math.floor((unixSeconds - QUICKNET.genesis) / QUICKNET.period) + 1);
}

export function futureRound(unixSeconds: number, leadSeconds: number): number {
    if (!Number.isSafeInteger(leadSeconds) || leadSeconds < 0)
        throw new RangeError("Invalid Quicknet lead time");
    roundAt(unixSeconds);
    const round = roundAt(unixSeconds + leadSeconds) + 1;
    timeOfRound(round);
    return round;
}
