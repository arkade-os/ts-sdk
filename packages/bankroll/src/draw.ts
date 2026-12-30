import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes, hexToBytes } from "@noble/hashes/utils.js";

/**
 * The 32 bytes one ticket settles on: `sha256(domain || signature || ticket || slot)`. Pass the
 * signature of a drand round that you have verified, as hex or bytes, 48 for Quicknet or 64 for EVMnet.
 */
export function deriveDraw(
    signature: string | Uint8Array,
    domain: Uint8Array,
    ticket: Uint8Array,
    slot: number,
): Uint8Array {
    const proof = typeof signature === "string" ? hexToBytes(signature) : signature;
    if (proof.length !== 48 && proof.length !== 64)
        throw new RangeError("A drand signature must be 48 or 64 bytes");
    if (domain.length === 0) throw new RangeError("A draw domain is required");
    if (!Number.isInteger(slot) || slot < 0 || slot > 255)
        throw new RangeError("A draw slot must be an unsigned byte");
    return sha256(concatBytes(domain, proof, ticket, Uint8Array.of(slot)));
}

/** When the index first saw each transaction. A missing or invalid time counts as unknown. */
export interface OrderTimes {
    order?: Date | null;
    admission?: Date | null;
    settlement?: Date | null;
}

function milliseconds(value: Date | null | undefined): number | null {
    const time = value instanceof Date ? value.getTime() : 0;
    return time > 0 ? time : null;
}

const seconds = (ms: number | null) => (ms === null ? null : Math.floor(ms / 1000));

function elapsed(from: number | null, to: number | null): number | null {
    return from !== null && to !== null && to >= from ? seconds(to - from) : null;
}

/**
 * An order's times in Unix seconds, and the whole seconds between them. `drawAt` is when its drand
 * round is due. A duration is null if an end is unknown or the two are out of order.
 */
export function orderTiming(drawAt: number, indexed: OrderTimes) {
    if (!Number.isSafeInteger(drawAt) || drawAt <= 0) throw new RangeError("Invalid draw time");
    const order = milliseconds(indexed.order);
    const admission = milliseconds(indexed.admission);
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
