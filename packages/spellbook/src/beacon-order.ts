export const BEACON_TICKET_SIZE = 58;

const PROGRAM_SIZE = 32;
const STAKE_OFFSET = 32;
const CODE_OFFSET = 36;
const DEADLINE_OFFSET = 37;
const ID_OFFSET = 42;
const ID_SIZE = 16;
const MIN_UNIX_SECONDS = 500_000_000;
const MAX_UNIX_SECONDS = 0xffffffff;
const MAX_STAKE_SATS = 0x7fffffff;

export interface BeaconTicket {
    script: Uint8Array;
    stakeSats: number;
    code: number;
    expires: number;
    id: Uint8Array;
}

function checkStake(stakeSats: number): void {
    if (!Number.isInteger(stakeSats) || stakeSats < 1 || stakeSats > MAX_STAKE_SATS) {
        throw new RangeError("Invalid beacon ticket stake");
    }
}

function checkDeadline(expires: number): void {
    if (!Number.isInteger(expires) || expires < MIN_UNIX_SECONDS || expires > MAX_UNIX_SECONDS) {
        throw new RangeError("Invalid beacon ticket deadline");
    }
}

function readFields(ticket: Uint8Array): { stakeSats: number; expires: number } {
    if (!(ticket instanceof Uint8Array) || ticket.length !== BEACON_TICKET_SIZE) {
        throw new RangeError("A beacon ticket must contain 58 bytes");
    }
    const view = new DataView(ticket.buffer, ticket.byteOffset, ticket.byteLength);
    const stakeSats = view.getUint32(STAKE_OFFSET, true);
    checkStake(stakeSats);
    const expires = view.getUint32(DEADLINE_OFFSET, true) + ticket[DEADLINE_OFFSET + 4] * 2 ** 32;
    checkDeadline(expires);
    return { stakeSats, expires };
}

/**
 * Encodes a 32-byte Taproot program, a four-byte little-endian stake, one selection byte,
 * a five-byte little-endian Unix deadline and a caller-supplied 16-byte ticket identifier.
 */
export function encodeBeaconTicket(
    script: Uint8Array,
    stakeSats: number,
    code: number,
    expires: number,
    id: Uint8Array,
): Uint8Array {
    if (
        !(script instanceof Uint8Array) ||
        script.length !== 34 ||
        script[0] !== 0x51 ||
        script[1] !== 0x20
    ) {
        throw new TypeError("A beacon ticket requires a Taproot payout script");
    }
    if (!Number.isInteger(code) || code < 0 || code > 0xff) {
        throw new RangeError("Invalid beacon ticket selection");
    }
    if (!(id instanceof Uint8Array) || id.length !== ID_SIZE) {
        throw new RangeError("A beacon ticket identifier must contain 16 bytes");
    }
    checkStake(stakeSats);
    checkDeadline(expires);
    const ticket = new Uint8Array(BEACON_TICKET_SIZE);
    const view = new DataView(ticket.buffer);
    ticket.set(script.subarray(2), 0);
    view.setUint32(STAKE_OFFSET, stakeSats, true);
    ticket[CODE_OFFSET] = code;
    view.setUint32(DEADLINE_OFFSET, expires, true);
    ticket.set(id, ID_OFFSET);
    return ticket;
}

/**
 * Reads the committed ticket fields. The caller checks selection rules, expiry against a
 * trusted clock, and whether the indexed output has the committed value, script and assets.
 */
export function decodeBeaconTicket(ticket: Uint8Array): BeaconTicket {
    const { stakeSats, expires } = readFields(ticket);
    const script = new Uint8Array(PROGRAM_SIZE + 2);
    script.set([0x51, 0x20]);
    script.set(ticket.subarray(0, PROGRAM_SIZE), 2);
    return {
        stakeSats,
        code: ticket[CODE_OFFSET],
        expires,
        script,
        id: Uint8Array.from(ticket.subarray(ID_OFFSET)),
    };
}

function checkBatchSize(size: number, maxTickets: number): void {
    if (
        !Number.isSafeInteger(maxTickets) ||
        maxTickets < 1 ||
        !Number.isInteger(size) ||
        size < 1 ||
        size > maxTickets
    ) {
        throw new RangeError("Invalid beacon batch size");
    }
}

/** Concatenates validated ticket bytes in their committed slot order. */
export function encodeBeaconBatch(tickets: readonly Uint8Array[], maxTickets: number): Uint8Array {
    checkBatchSize(tickets.length, maxTickets);
    const batch = new Uint8Array(tickets.length * BEACON_TICKET_SIZE);
    for (const [slot, ticket] of tickets.entries()) {
        readFields(ticket);
        batch.set(ticket, slot * BEACON_TICKET_SIZE);
    }
    return batch;
}

/** Splits a committed batch into validated ticket copies in slot order. */
export function decodeBeaconBatch(batch: Uint8Array, maxTickets: number): Uint8Array[] {
    if (!(batch instanceof Uint8Array)) throw new TypeError("A beacon batch requires bytes");
    const count = batch.length / BEACON_TICKET_SIZE;
    checkBatchSize(count, maxTickets);
    return Array.from({ length: count }, (_, slot) => {
        const offset = slot * BEACON_TICKET_SIZE;
        const ticket = batch.subarray(offset, offset + BEACON_TICKET_SIZE);
        readFields(ticket);
        return Uint8Array.from(ticket);
    });
}
