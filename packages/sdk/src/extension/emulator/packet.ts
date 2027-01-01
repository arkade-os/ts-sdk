import { deflateSync, inflateSync } from "fflate";
import { BufferReader, BufferWriter } from "../utils";
import type { ExtensionPacket } from "../packet";

/**
 * EmulatorEntry represents a single entry in the Emulator Packet,
 * mapping a transaction input to its arkade script and witness data.
 */
export interface EmulatorEntry {
    /** Transaction input index (u16 LE) */
    vin: number;
    /** Arkade Script bytecode */
    script: Uint8Array;
    /** Script witness data (serialized) */
    witness?: Uint8Array;
}

const MAX_SCRIPT_LENGTH = 10_000;
/** Cap on the scripts and witnesses of one compressed packet, as the emulator enforces. */
const MAX_TOTAL_ENTRY_SIZE = MAX_SCRIPT_LENGTH + 1_000_000;

// The spare byte tells an oversized script from one at the cap.
const inflateBuffer = new Uint8Array(MAX_SCRIPT_LENGTH + 1);

function inflateScript(data: Uint8Array): Uint8Array {
    // fflate returns a view of the shared buffer.
    const script = inflateSync(data, { out: inflateBuffer }).slice();
    if (script.length > MAX_SCRIPT_LENGTH) {
        throw new Error(`max emulator script length exceeded, max=${MAX_SCRIPT_LENGTH}`);
    }
    if (endsEarly(data)) {
        throw new Error("unexpected trailing bytes after deflate stream");
    }
    return script;
}

/**
 * fflate ignores bytes after the end of a stream, which the emulator rejects.
 * The last byte of a stream always holds part of it, so a field that still
 * inflates without its last byte ended earlier.
 */
function endsEarly(data: Uint8Array): boolean {
    try {
        inflateSync(data.subarray(0, data.length - 1), { out: inflateBuffer });
        return true;
    } catch {
        return false;
    }
}

function deflateScript(script: Uint8Array): Uint8Array {
    if (script.length > MAX_SCRIPT_LENGTH) {
        throw new Error(`max emulator script length exceeded, max=${MAX_SCRIPT_LENGTH}`);
    }
    const compressed = deflateSync(script, { level: 9 });
    if (compressed.length > MAX_SCRIPT_LENGTH) {
        throw new Error(`compressed script exceeds max length ${MAX_SCRIPT_LENGTH}`);
    }
    return compressed;
}

/**
 * EmulatorPacket implements ExtensionPacket for type 0x01, and for type 0x06
 * when `compressed`: the same layout with each script as a raw DEFLATE stream
 * (RFC 1951). `entries` always hold the uncompressed scripts.
 *
 * Internal wire format (inside TLV payload):
 *   compactSize(entry_count) + for each entry:
 *     u16_le(vin) + compactSize(script_len) + script + compactSize(witness_len) + witness
 *
 * Uses Bitcoin CompactSize encoding for internal length fields.
 */
export class EmulatorPacket implements ExtensionPacket {
    /** PACKET_TYPE is the 1-byte TLV type tag used in the Extension envelope. */
    static readonly PACKET_TYPE = 1;
    static readonly COMPRESSED_PACKET_TYPE = 6;

    private constructor(
        public readonly entries: EmulatorEntry[],
        public readonly compressed: boolean,
    ) {}

    static create(entries: EmulatorEntry[], compressed = false): EmulatorPacket {
        if (entries.length === 0) {
            throw new Error("empty emulator packet");
        }
        for (const entry of entries) {
            if (entry.script.length === 0) {
                throw new Error(`empty script for vin ${entry.vin}`);
            }
        }
        const seen = new Set<number>();
        for (const entry of entries) {
            if (seen.has(entry.vin)) {
                throw new Error(`duplicate vin ${entry.vin}`);
            }
            seen.add(entry.vin);
        }
        return new EmulatorPacket(entries, compressed);
    }

    static fromBytes(data: Uint8Array, compressed = false): EmulatorPacket {
        const reader = new BufferReader(data);

        const entryCount = reader.readCompactSize();
        const entries: EmulatorEntry[] = [];
        let totalSize = 0;

        for (let i = 0; i < entryCount; i++) {
            const vin = reader.readUint16LE();
            const raw = reader.readCompactSlice();
            const script = compressed ? inflateScript(raw) : raw;
            const witness = reader.readCompactSlice();
            if (compressed) {
                // A few bytes of DEFLATE inflate to MAX_SCRIPT_LENGTH, so the
                // packet as a whole needs a budget too.
                totalSize += script.length + witness.length;
                if (totalSize > MAX_TOTAL_ENTRY_SIZE) {
                    throw new Error(
                        `max emulator total entry size exceeded, max=${MAX_TOTAL_ENTRY_SIZE}`,
                    );
                }
            }
            entries.push({ vin, script, witness });
        }

        if (reader.remaining() > 0) {
            throw new Error(`unexpected ${reader.remaining()} trailing bytes`);
        }

        return EmulatorPacket.create(entries, compressed);
    }

    type(): number {
        return this.compressed ? EmulatorPacket.COMPRESSED_PACKET_TYPE : EmulatorPacket.PACKET_TYPE;
    }

    serialize(): Uint8Array {
        const writer = new BufferWriter();

        writer.writeCompactSize(this.entries.length);

        for (const entry of this.entries) {
            writer.writeUint16LE(entry.vin);
            writer.writeCompactSlice(this.compressed ? deflateScript(entry.script) : entry.script);
            writer.writeCompactSlice(entry.witness ?? new Uint8Array(0));
        }

        return writer.toBytes();
    }
}
