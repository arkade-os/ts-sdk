import { isRound } from "./quicknet-round";

export const DRAND_RELAYS = Object.freeze([
    "https://api.drand.sh",
    "https://api2.drand.sh",
    "https://api3.drand.sh",
    "https://drand.cloudflare.com",
]);

interface ChainClock {
    readonly genesis: number;
    readonly period: number;
    readonly maximumRound?: number;
}

export interface OrderTimes {
    order?: Date | null;
    admission?: Date | null;
    settlement?: Date | null;
}

export function createBeaconClock(chain: ChainClock, name: string) {
    function timeOfRound(round: number): number {
        const unixSeconds = chain.genesis + (round - 1) * chain.period;
        if (
            !isRound(round) ||
            (chain.maximumRound !== undefined && round > chain.maximumRound) ||
            !Number.isSafeInteger(unixSeconds)
        )
            throw new RangeError(`Invalid ${name} round`);
        return unixSeconds;
    }

    function orderTiming(round: number, indexed: OrderTimes) {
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

    function roundAt(unixSeconds: number): number {
        if (!Number.isSafeInteger(unixSeconds) || unixSeconds < 0)
            throw new RangeError("Invalid Unix time");
        return Math.max(0, Math.floor((unixSeconds - chain.genesis) / chain.period) + 1);
    }

    function futureRound(unixSeconds: number, leadSeconds: number): number {
        if (!Number.isSafeInteger(leadSeconds) || leadSeconds < 0)
            throw new RangeError(`Invalid ${name} lead time`);
        roundAt(unixSeconds);
        const round = roundAt(unixSeconds + leadSeconds) + 1;
        timeOfRound(round);
        return round;
    }

    return { timeOfRound, orderTiming, roundAt, futureRound };
}
