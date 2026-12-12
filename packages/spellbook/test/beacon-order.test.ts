import { describe, expect, it } from "vitest";
import {
    BEACON_TICKET_SIZE,
    decodeBeaconBatch,
    decodeBeaconTicket,
    encodeBeaconBatch,
    encodeBeaconTicket,
} from "../src/beacon-order";

const program = "0ac7bd9e1b9eb861ce57ec8d911d91142db33b2e7abc1d3e1933a7c3e8ca916e";
const identifier = "86db974319aae26057295fea485ba31d";
const script = Buffer.from("5120" + program, "hex");
const id = Buffer.from(identifier, "hex");
const ticket = Buffer.from(program + "e803000001256c1c6b00" + identifier, "hex");

describe("beacon ticket", () => {
    it("round-trips an existing CoinFlip v1 receipt", () => {
        const stakeSats = 1000;
        const code = 1;
        const expires = 1_797_024_805;
        expect(ticket.length).toBe(BEACON_TICKET_SIZE);
        expect(decodeBeaconTicket(ticket)).toEqual({
            stakeSats,
            code,
            expires,
            script: Uint8Array.from(script),
            id: Uint8Array.from(id),
        });
        expect(Buffer.from(encodeBeaconTicket(script, stakeSats, code, expires, id))).toEqual(
            ticket,
        );
    });

    it("matches an independent field vector with upper-bound values", () => {
        const expected = program + "ffffff7f" + "ff" + "ffffffff00" + "00".repeat(16);
        const encoded = encodeBeaconTicket(
            script,
            0x7fffffff,
            0xff,
            0xffffffff,
            new Uint8Array(16),
        );
        expect(Buffer.from(encoded).toString("hex")).toBe(expected);
        expect(decodeBeaconTicket(encoded)).toEqual({
            stakeSats: 0x7fffffff,
            code: 0xff,
            expires: 0xffffffff,
            script: Uint8Array.from(script),
            id: new Uint8Array(16),
        });
    });

    it("reads a sliced buffer and returns independent copies of the byte fields", () => {
        const encoded = encodeBeaconTicket(
            script,
            1,
            0,
            500_000_000,
            new Uint8Array(16).fill(0x10),
        );
        const container = Buffer.concat([Buffer.of(0xff), encoded, Buffer.of(0xee)]);
        const decoded = decodeBeaconTicket(container.subarray(1, -1));
        container.fill(0);
        expect(decoded).toEqual({
            stakeSats: 1,
            code: 0,
            expires: 500_000_000,
            script: Uint8Array.from(script),
            id: new Uint8Array(16).fill(0x10),
        });
    });

    it("rejects malformed, fractional and overflowing fields", () => {
        const valid = encodeBeaconTicket(script, 1, 0, 500_000_000, new Uint8Array(16));
        for (const stake of [-1, 0, 0.1, NaN, 0x80000000]) {
            expect(() => encodeBeaconTicket(script, stake, 0, 500_000_000, id)).toThrow();
        }
        for (const deadline of [499_999_999, 500_000_000.1, Infinity, 0x100000000]) {
            expect(() => encodeBeaconTicket(script, 1, 0, deadline, id)).toThrow();
        }
        for (const code of [-1, 1.5, 256, NaN]) {
            expect(() => encodeBeaconTicket(script, 1, code, 500_000_000, id)).toThrow();
        }
        expect(() => encodeBeaconTicket(script.subarray(1), 1, 0, 500_000_000, id)).toThrow();
        expect(() => encodeBeaconTicket(script, 1, 0, 500_000_000, new Uint8Array(15))).toThrow();
        expect(() => decodeBeaconTicket(valid.subarray(1))).toThrow();
        const overwideDeadline = valid.slice();
        overwideDeadline[41] = 1;
        expect(() => decodeBeaconTicket(overwideDeadline)).toThrow(/deadline/);
        const negativeStake = valid.slice();
        negativeStake[35] = 0x80;
        expect(() => decodeBeaconTicket(negativeStake)).toThrow(/stake/);
    });
});

describe("beacon batch", () => {
    const first = encodeBeaconTicket(script, 1000, 21, 500_000_001, new Uint8Array(16));
    const second = encodeBeaconTicket(script, 2000, 42, 500_000_002, new Uint8Array(16));

    it("preserves slot order without adding a length prefix", () => {
        const batch = encodeBeaconBatch([second, first], 2);
        expect(Buffer.from(batch)).toEqual(Buffer.concat([second, first]));
        const decoded = decodeBeaconBatch(batch, 2);
        batch.fill(0);
        expect(decoded).toEqual([second, first]);
    });

    it("rejects empty, misaligned, oversized and invalid batches", () => {
        const batch = encodeBeaconBatch([first, second], 2);
        expect(() => decodeBeaconBatch(batch.subarray(1), 2)).toThrow(/batch size/);
        expect(() => decodeBeaconBatch(batch, 1)).toThrow(/batch size/);
        expect(() => encodeBeaconBatch([], 2)).toThrow(/batch size/);
        expect(() => encodeBeaconBatch([first], Infinity)).toThrow(/batch size/);
        expect(() => encodeBeaconBatch([first, new Uint8Array(58)], 2)).toThrow(/stake/);
        batch.fill(0, 58 + 32, 58 + 36);
        expect(() => decodeBeaconBatch(batch, 2)).toThrow(/stake/);
    });
});
