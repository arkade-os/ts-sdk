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
    readonly maximumRound: number;
}

export interface OrderTimes {
    order?: Date | null;
    admission?: Date | null;
    settlement?: Date | null;
}

export function createBeaconClock(chain: ChainClock, name: string) {
    function timeOfRound(round: number): number {
        const unixSeconds = chain.genesis + (round - 1) * chain.period;
        if (!isRound(round) || round > chain.maximumRound || !Number.isSafeInteger(unixSeconds))
            throw new RangeError(`Invalid ${name} round`);
        return unixSeconds;
    }

    function orderTiming(round: number, indexed: OrderTimes) {
        const milliseconds = (value: Date | null | undefined) => {
            if (!(value instanceof Date)) return null;
            const timestamp = value.getTime();
            return Number.isSafeInteger(timestamp) && timestamp > 0 ? timestamp : null;
        };
        const seconds = (ms: number | null) => (ms === null ? null : Math.floor(ms / 1000));
        const elapsed = (a: number | null, b: number | null) =>
            a !== null && b !== null && b >= a ? seconds(b - a) : null;
        const order = milliseconds(indexed.order);
        const admission = milliseconds(indexed.admission);
        const drawAt = timeOfRound(round);
        const settlement = milliseconds(indexed.settlement);
        return {
            orderedAt: seconds(order),
            admittedAt: seconds(admission),
            drawAt,
            settledAt: seconds(settlement),
            orderToAdmissionSec: elapsed(order, admission),
            admissionToDrawSec: elapsed(admission, drawAt * 1000),
            drawToSettlementSec: elapsed(drawAt * 1000, settlement),
            orderToSettlementSec: elapsed(order, settlement),
        };
    }

    function roundAt(unixSeconds: number): number {
        if (!Number.isSafeInteger(unixSeconds) || unixSeconds < 0)
            throw new RangeError("Invalid Unix time");
        const round = Math.max(0, Math.floor((unixSeconds - chain.genesis) / chain.period) + 1);
        if (round > chain.maximumRound) throw new RangeError(`Invalid ${name} round`);
        return round;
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
