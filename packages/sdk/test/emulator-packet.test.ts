import { describe, it, expect } from "vitest";
import { hex } from "@scure/base";
import { deflateSync } from "fflate";
import { EmulatorPacket, type EmulatorEntry } from "../src/extension/emulator";
import fixtures from "./fixtures/emulator_packet.json";
import compressedFixtures from "./fixtures/emulator_packet_compressed.json";

interface RawEntry {
    vin: number;
    script: string;
    witness: string;
}

function decodeEntries(raw: RawEntry[]): EmulatorEntry[] {
    return raw.map((e) => ({
        vin: e.vin,
        script: e.script.length > 0 ? hex.decode(e.script) : new Uint8Array(0),
        witness: e.witness.length > 0 ? hex.decode(e.witness) : undefined,
    }));
}

describe("EmulatorPacket", () => {
    describe("valid", () => {
        for (const f of fixtures.valid) {
            it(f.name, () => {
                const entries = decodeEntries(f.entries);
                const packet = EmulatorPacket.create(entries);

                // serialize and compare to expected encoding
                const serialized = packet.serialize();
                expect(hex.encode(serialized)).toBe(f.encoded);

                // deserialize and compare entries field-by-field
                const deserialized = EmulatorPacket.fromBytes(hex.decode(f.encoded));
                expect(deserialized.entries.length).toBe(entries.length);

                for (let i = 0; i < entries.length; i++) {
                    expect(deserialized.entries[i].vin).toBe(entries[i].vin);
                    expect(hex.encode(deserialized.entries[i].script)).toBe(
                        hex.encode(entries[i].script),
                    );
                    expect(hex.encode(deserialized.entries[i].witness || Buffer.alloc(0))).toBe(
                        hex.encode(entries[i].witness || Buffer.alloc(0)),
                    );
                }
            });
        }
    });

    describe("invalid", () => {
        for (const f of fixtures.invalid) {
            it(f.name, () => {
                if (f.entries) {
                    const entries = decodeEntries(f.entries);
                    expect(() => EmulatorPacket.create(entries)).toThrow(f.expectedError);
                }
                if (f.encoded) {
                    const encoded = f.encoded;
                    expect(() => EmulatorPacket.fromBytes(hex.decode(encoded))).toThrow(
                        f.expectedError,
                    );
                }
            });
        }
    });

    describe("compressed", () => {
        const script = new Uint8Array(9000).map((_, i) => [0x76, 0xa8, 0x75, 0x51, 0x93][i % 5]);

        it("round-trips under packet type 6", () => {
            const packet = EmulatorPacket.create(
                [{ vin: 0, script, witness: new Uint8Array([0x01, 0x01, 0xaa]) }],
                true,
            );
            expect(packet.type()).toBe(EmulatorPacket.COMPRESSED_PACKET_TYPE);

            const data = packet.serialize();
            expect(data.length).toBeLessThan(script.length / 10);

            const decoded = EmulatorPacket.fromBytes(data, true);
            expect(decoded.compressed).toBe(true);
            expect(decoded.entries[0].script).toEqual(script);
            expect(decoded.entries[0].witness).toEqual(new Uint8Array([0x01, 0x01, 0xaa]));
        });

        it("decodes a packet compressed by the Go emulator", () => {
            const encoded =
                "01000026ecc4c1140000080530c6604a248930f3f86f97cd752d00000000000000000000000010ce0f000100";
            const decoded = EmulatorPacket.fromBytes(hex.decode(encoded), true);
            expect(decoded.entries[0].script).toEqual(script);
        });

        it("rejects a script inflating past the cap", () => {
            const bomb = EmulatorPacket.create([
                { vin: 0, script: deflateSync(new Uint8Array(1 << 20)) },
            ]);
            expect(() => EmulatorPacket.fromBytes(bomb.serialize(), true)).toThrow(
                "max emulator script length exceeded",
            );
        });

        // Vectors shared with the emulator, which pin decoding only.
        for (const f of compressedFixtures.valid) {
            it(`decodes fixture: ${f.name}`, () => {
                const decoded = EmulatorPacket.fromBytes(hex.decode(f.encoded), true);
                expect(decoded.entries.length).toBe(f.entries.length);
                f.entries.forEach((e, i) => {
                    const items = e.witness.map((w) => hex.decode(w));
                    const witness = [items.length, ...items.flatMap((w) => [w.length, ...w])];
                    expect(decoded.entries[i].vin).toBe(e.vin);
                    expect(hex.encode(decoded.entries[i].script)).toBe(e.script);
                    expect(Array.from(decoded.entries[i].witness ?? [])).toEqual(witness);
                });
            });
        }

        for (const f of compressedFixtures.invalid) {
            it(`rejects fixture: ${f.name}`, () => {
                expect(() => EmulatorPacket.fromBytes(hex.decode(f.encoded), true)).toThrow();
            });
        }

        it("rejects a packet whose scripts inflate past the total budget", () => {
            const entry = (vin: number) => ({ vin, script: new Uint8Array(10_000) });
            const packet = (n: number) =>
                EmulatorPacket.create(
                    Array.from({ length: n }, (_, i) => entry(i)),
                    true,
                ).serialize();

            const decoded = EmulatorPacket.fromBytes(packet(100), true);
            expect(decoded.entries[0].script).not.toBe(decoded.entries[1].script);
            expect(decoded.entries[99].script.length).toBe(10_000);
            expect(packet(102).length).toBeLessThan(5_000);
            expect(() => EmulatorPacket.fromBytes(packet(102), true)).toThrow(
                "max emulator total entry size exceeded",
            );
        });

        it("rejects a script that is not a DEFLATE stream", () => {
            const plain = EmulatorPacket.create([{ vin: 0, script: script.subarray(0, 64) }]);
            expect(() => EmulatorPacket.fromBytes(plain.serialize(), true)).toThrow();
        });
    });
});
