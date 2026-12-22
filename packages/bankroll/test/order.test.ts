import { describe, expect, it } from "vitest";
import {
    assertBeaconSettlement,
    BEACON_TICKET_SIZE,
    decodeBeaconBatch,
    decodeBeaconTicket,
    encodeBeaconBatch,
    encodeBeaconTicket,
    identifyBeaconAdmission,
    planBeaconSettlement,
} from "../src";

const program = "0ac7bd9e1b9eb861ce57ec8d911d91142db33b2e7abc1d3e1933a7c3e8ca916e";
const identifier = "86db974319aae26057295fea485ba31d";
const script = Buffer.from("5120" + program, "hex");
const id = Buffer.from(identifier, "hex");
const ticket = Buffer.from(program + "e803000001256c1c6b00" + identifier, "hex");
const notBytes = (bytes: Uint8Array) => Array.from(bytes) as never;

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
        expect(() => decodeBeaconTicket(notBytes(valid))).toThrow(/58 bytes/);
        expect(() => encodeBeaconTicket(script, 1, 0, 500_000_000, notBytes(id))).toThrow(
            /16 bytes/,
        );
    });

    it("refuses a payout script that is not Taproot", () => {
        for (const payout of [
            Buffer.from("5220" + program, "hex"),
            Buffer.from("5121" + program, "hex"),
            Buffer.from("5120" + program + "00", "hex"),
            notBytes(script),
        ])
            expect(() => encodeBeaconTicket(payout, 1, 0, 500_000_000, id)).toThrow(/Taproot/);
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
        expect(() => decodeBeaconBatch(notBytes(batch), 2)).toThrow(/requires bytes/);
        expect(() => encodeBeaconBatch([], 2)).toThrow(/batch size/);
        expect(() => encodeBeaconBatch([first], Infinity)).toThrow(/batch size/);
        expect(() => encodeBeaconBatch([first, new Uint8Array(58)], 2)).toThrow(/stake/);
        batch.fill(0, 58 + 32, 58 + 36);
        expect(() => decodeBeaconBatch(batch, 2)).toThrow(/stake/);
    });
});

describe("beacon admission", () => {
    const first = encodeBeaconTicket(script, 1000, 21, 500_000_001, new Uint8Array(16));
    const second = encodeBeaconTicket(script, 2000, 42, 500_000_002, new Uint8Array(16));
    const firstId = new Uint8Array(32).fill(1);
    const secondId = new Uint8Array(32).fill(2);
    const orderScript = Uint8Array.of(81, 32, ...new Uint8Array(32).fill(3));
    const checkpoint = (
        txid: Uint8Array,
        amount: bigint,
        options: { inputsLength?: number; index?: number; script?: Uint8Array } = {},
    ) => ({
        inputsLength: options.inputsLength ?? 1,
        getInput: () => ({
            txid,
            index: options.index ?? 0,
            witnessUtxo: { amount, script: options.script ?? orderScript },
        }),
    });

    it("uses the checkpoint input to find the slot when two tickets contain identical bytes", () => {
        expect(
            identifyBeaconAdmission([first, first.slice()], first, secondId, orderScript, [
                checkpoint(firstId, 1000n),
                checkpoint(secondId, 1000n),
            ]),
        ).toEqual({ slot: 1, stakeSats: 1000, code: 21 });
    });

    it("matches sibling outputs from one transaction by their exact outpoints", () => {
        const tickets = [first, first];
        const inputs = [checkpoint(firstId, 1000n, { index: 1 }), checkpoint(firstId, 1000n)];
        const find = (vout?: number) =>
            identifyBeaconAdmission(tickets, first, firstId, orderScript, inputs, vout);
        expect(find().slot).toBe(1);
        expect(find(1).slot).toBe(0);
        expect(() => find(2)).toThrow(/missing from beacon admission/);
        expect(() => find(-1)).toThrow(/output index/);
    });

    it("requires the original ticket bytes at the matched checkpoint", () => {
        expect(() =>
            identifyBeaconAdmission([first, second], first, secondId, orderScript, [
                checkpoint(firstId, 1000n),
                checkpoint(secondId, 2000n),
            ]),
        ).toThrow(/differs from the original/);
    });

    it("rejects duplicate or missing order inputs", () => {
        const repeated = checkpoint(firstId, 1000n);
        expect(() =>
            identifyBeaconAdmission([first, first], first, firstId, orderScript, [
                repeated,
                repeated,
            ]),
        ).toThrow(/Duplicate beacon order input/);
        expect(() =>
            identifyBeaconAdmission([first], first, secondId, orderScript, [repeated]),
        ).toThrow(/missing from beacon admission/);
    });

    it("names the malformed part of the order it should find", () => {
        const find = (order: Uint8Array, txid: Uint8Array, script: Uint8Array) => () =>
            identifyBeaconAdmission([first], order, txid, script, [checkpoint(firstId, 1000n)]);
        expect(find(first, firstId, orderScript)()).toMatchObject({ slot: 0 });
        expect(find(first.subarray(1), firstId, orderScript)).toThrow(/58 bytes/);
        for (const txid of [firstId.subarray(1), notBytes(firstId)])
            expect(find(first, txid, orderScript)).toThrow(/order transaction ID/);
        for (const script of [new Uint8Array(), notBytes(orderScript)])
            expect(find(first, firstId, script)).toThrow(/order script/);
    });

    it("checks input count, output index, script and satoshis in every checkpoint", () => {
        const valid = checkpoint(firstId, 1000n);
        const invalidCheckpoints = [
            checkpoint(secondId, 2000n, { inputsLength: 2 }),
            checkpoint(secondId, 2000n, { index: -1 }),
            checkpoint(secondId, 2000n, { index: 1.5 }),
            checkpoint(secondId, 2000n, { index: 0x100000000 }),
            checkpoint(secondId, 2000n, { script }),
            checkpoint(secondId, 2001n),
            checkpoint(secondId.subarray(1), 2000n),
            checkpoint(notBytes(secondId), 2000n),
            checkpoint(secondId, 2000n, { script: notBytes(orderScript) }),
            undefined as never,
        ];
        for (const invalid of invalidCheckpoints) {
            expect(() =>
                identifyBeaconAdmission([first, second], first, firstId, orderScript, [
                    valid,
                    invalid,
                ]),
            ).toThrow(/slot 1/);
        }
        expect(() =>
            identifyBeaconAdmission([first, second], first, firstId, orderScript, [valid]),
        ).toThrow(/checkpoint count/);
        expect(() => identifyBeaconAdmission([], first, firstId, orderScript, [])).toThrow(
            /checkpoint count/,
        );
    });
});

describe("beacon settlement", () => {
    const vaultScript = Uint8Array.of(81, 32, ...new Uint8Array(32).fill(3));
    const funded = { script: vaultScript, amount: 10_000n };
    const first = encodeBeaconTicket(script, 1000, 0, 500_000_001, new Uint8Array(16));
    const secondScript = Uint8Array.of(81, 32, ...new Uint8Array(32).fill(7));
    const second = encodeBeaconTicket(secondScript, 1000, 1, 500_000_001, new Uint8Array(16));
    const third = encodeBeaconTicket(script, 1000, 2, 500_000_001, new Uint8Array(16).fill(2));
    const fourth = encodeBeaconTicket(secondScript, 1000, 3, 500_000_001, new Uint8Array(16));
    const slots = [
        { ticket: first, payoutSats: 1900n },
        { ticket: second, payoutSats: 0n },
        { ticket: third, payoutSats: 2400n },
        { ticket: fourth, payoutSats: 900n },
    ];
    const expected = [
        { script: vaultScript, amount: 4800n },
        { script: Uint8Array.from(script), amount: 1900n },
        { script: Uint8Array.from(script), amount: 2400n },
        { script: secondScript, amount: 900n },
    ];

    it("places the continuation first and skips losses without merging repeated recipients", () => {
        expect(planBeaconSettlement(funded, slots, 6)).toEqual(expected);
        expect(() => assertBeaconSettlement(funded, slots, 6, expected)).not.toThrow();
    });

    it("preserves exact balances and returns independent output scripts", () => {
        const mutableVaultScript = Buffer.from(vaultScript);
        const mutableTicket = Uint8Array.from(first);
        const outputs = planBeaconSettlement(
            { script: mutableVaultScript, amount: 10_000n },
            [{ ticket: mutableTicket, payoutSats: 10_000n }],
            1,
        );
        mutableVaultScript.fill(0);
        mutableTicket.fill(0);
        expect(outputs).toEqual([
            { script: vaultScript, amount: 0n },
            { script: Uint8Array.from(script), amount: 10_000n },
        ]);
        for (const amount of [10_000n, 1000n])
            expect(
                planBeaconSettlement({ ...funded, amount }, [{ ticket: first, payoutSats: 0n }], 1),
            ).toEqual([{ ...funded, amount }]);
    });

    it("rejects a wrong output count, order, script or amount", () => {
        const [vault, firstPayout, thirdPayout, lastPayout] = expected;
        const invalid = [
            expected.slice(1),
            [...expected, { amount: 0n, script: Uint8Array.of(106) }],
            [vault, thirdPayout, firstPayout, lastPayout],
            [{ ...vault, amount: 4801n }, firstPayout, thirdPayout, lastPayout],
            [{ ...vault, script: secondScript }, firstPayout, thirdPayout, lastPayout],
            [vault, { amount: 1900n }, thirdPayout, lastPayout],
            [vault, { script: firstPayout.script }, thirdPayout, lastPayout],
            [vault, { ...firstPayout, script: secondScript }, thirdPayout, lastPayout],
        ];
        for (const outputs of invalid) {
            expect(() => assertBeaconSettlement(funded, slots, 4, outputs)).toThrow(/output/);
        }
    });

    it("rejects malformed or oversized amounts even when the arithmetic would balance", () => {
        const tooLarge = 2_100_000_000_000_001n;
        for (const amount of [-1n, tooLarge, 10_000 as unknown as bigint]) {
            expect(() => planBeaconSettlement({ ...funded, amount }, slots, 4)).toThrow(/satoshi/);
        }
        for (const payoutSats of [-1n, tooLarge, 2.5 as unknown as bigint]) {
            expect(() => planBeaconSettlement(funded, [{ ticket: first, payoutSats }], 1)).toThrow(
                /satoshi/,
            );
        }
        expect(() =>
            planBeaconSettlement(funded, [{ ticket: first, payoutSats: funded.amount + 1n }], 1),
        ).toThrow(/cover payouts/);
        expect(() => planBeaconSettlement({ ...funded, amount: 3999n }, slots, 4)).toThrow(
            /cover committed stakes/,
        );
    });

    it("rejects invalid batches and checks the ticket even when its payout is zero", () => {
        expect(() => planBeaconSettlement(funded, [], 4)).toThrow(/batch size/);
        expect(() => planBeaconSettlement(funded, slots, 3)).toThrow(/batch size/);
        expect(() => planBeaconSettlement(funded, slots, Infinity)).toThrow(/batch size/);
        for (const script of [new Uint8Array(), notBytes(vaultScript)])
            expect(() => planBeaconSettlement({ ...funded, script }, slots, 4)).toThrow(
                /vault script/,
            );
        expect(() =>
            planBeaconSettlement(funded, [{ ticket: first.subarray(1), payoutSats: 0n }], 1),
        ).toThrow(/58 bytes/);
        expect(() =>
            planBeaconSettlement(funded, [{ ticket: new Uint8Array(58), payoutSats: 0n }], 1),
        ).toThrow(/ticket stake/);
    });
});
