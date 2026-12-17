import { bytesToHex, equalBytes } from "@noble/curves/utils.js";

export { createTxidBatchReader } from "./txid-reader";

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
const MAX_MONEY = 2_100_000_000_000_000n;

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

export interface BeaconAdmissionCheckpoint {
    readonly inputsLength: number;
    getInput(index: number): {
        txid?: Uint8Array;
        index?: number;
        witnessUtxo?: { amount: bigint; script: Uint8Array };
    };
}

function validVout(index: number | undefined): index is number {
    return index !== undefined && Number.isInteger(index) && index >= 0 && index <= 0xffffffff;
}

/**
 * Match the original order outpoint (vout defaults to zero) and ticket bytes.
 * Verify each checkpoint ID against the indexed admission and pass them in slot order.
 */
export function identifyBeaconAdmission(
    tickets: readonly Uint8Array[],
    ticket: Uint8Array,
    orderTxid: Uint8Array,
    orderScript: Uint8Array,
    checkpoints: readonly BeaconAdmissionCheckpoint[],
    orderVout = 0,
): { slot: number; stakeSats: number; code: number } {
    readFields(ticket);
    if (!(orderTxid instanceof Uint8Array) || orderTxid.length !== 32) {
        throw new TypeError("Invalid beacon order transaction ID");
    }
    if (!validVout(orderVout)) throw new RangeError("Invalid beacon order output index");
    if (!(orderScript instanceof Uint8Array) || orderScript.length === 0) {
        throw new TypeError("Invalid beacon order script");
    }
    if (tickets.length === 0 || checkpoints.length !== tickets.length) {
        throw new Error("Invalid beacon admission checkpoint count");
    }

    const seen = new Set<string>();
    let matchingSlot: { slot: number; stakeSats: number; code: number } | undefined;
    for (const [slot, committedTicket] of tickets.entries()) {
        const { stakeSats } = readFields(committedTicket);
        const checkpoint = checkpoints[slot];
        if (checkpoint?.inputsLength !== 1) {
            throw new Error(`Invalid beacon admission checkpoint at slot ${slot}`);
        }
        const { txid, index, witnessUtxo } = checkpoint.getInput(0);
        if (
            !(txid instanceof Uint8Array) ||
            txid.length !== 32 ||
            !validVout(index) ||
            witnessUtxo?.amount !== BigInt(stakeSats) ||
            !(witnessUtxo.script instanceof Uint8Array) ||
            !equalBytes(witnessUtxo.script, orderScript)
        ) {
            throw new Error(`Invalid beacon order input at slot ${slot}`);
        }
        const id = `${bytesToHex(txid)}:${index}`;
        if (seen.has(id)) throw new Error("Duplicate beacon order input");
        seen.add(id);
        if (index === orderVout && equalBytes(txid, orderTxid)) {
            if (!equalBytes(committedTicket, ticket)) {
                throw new Error("Ticket differs from the original order");
            }
            matchingSlot = { slot, stakeSats, code: committedTicket[CODE_OFFSET] };
        }
    }
    if (!matchingSlot) throw new Error("Order is missing from beacon admission");
    return matchingSlot;
}

export interface BeaconSettlementOutput {
    script: Uint8Array;
    amount: bigint;
}

export interface BeaconSettlementSlot {
    ticket: Uint8Array;
    payoutSats: bigint;
}

function checkSats(amount: bigint, field: string): void {
    if (typeof amount !== "bigint" || amount < 0n || amount > MAX_MONEY) {
        throw new RangeError(`Invalid ${field} satoshi amount`);
    }
}

/** Builds the continuation and positive payouts in committed slot order. */
export function planBeaconSettlement(
    funded: BeaconSettlementOutput,
    slots: readonly BeaconSettlementSlot[],
    maxTickets: number,
): BeaconSettlementOutput[] {
    checkBatchSize(slots.length, maxTickets);
    if (!(funded.script instanceof Uint8Array) || funded.script.length === 0) {
        throw new TypeError("Invalid funded vault script");
    }
    checkSats(funded.amount, "funded vault");

    let totalStake = 0n;
    let totalPayout = 0n;
    const payouts: BeaconSettlementOutput[] = [];
    for (const { ticket, payoutSats } of slots) {
        const { script, stakeSats } = decodeBeaconTicket(ticket);
        checkSats(payoutSats, "payout");
        totalStake += BigInt(stakeSats);
        totalPayout += payoutSats;
        if (payoutSats > 0n) payouts.push({ script, amount: payoutSats });
    }
    if (totalStake > funded.amount)
        throw new RangeError("Funded vault cannot cover committed stakes");
    if (totalPayout > funded.amount) throw new RangeError("Funded vault cannot cover payouts");
    return [
        { script: Uint8Array.from(funded.script), amount: funded.amount - totalPayout },
        ...payouts,
    ];
}

/** Checks every continuation and payout output for exact position, amount and script. */
export function assertBeaconSettlement(
    funded: BeaconSettlementOutput,
    slots: readonly BeaconSettlementSlot[],
    maxTickets: number,
    outputs: readonly Partial<BeaconSettlementOutput>[],
): void {
    const expected = planBeaconSettlement(funded, slots, maxTickets);
    if (outputs.length !== expected.length) throw new Error("Invalid settlement output count");
    for (const [index, { amount, script }] of expected.entries()) {
        const output = outputs[index];
        if (
            output?.amount !== amount ||
            !(output.script instanceof Uint8Array) ||
            !equalBytes(output.script, script)
        ) {
            throw new Error(`Invalid settlement output ${index}`);
        }
    }
}
