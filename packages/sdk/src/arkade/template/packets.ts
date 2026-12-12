import { type EmulatorEntry, EmulatorPacket } from "../../extension/emulator/index.js";
import type { ExtensionPacket } from "../../extension/packet.js";
import type { CompiledTemplate } from "./compile.js";
import { errorText } from "./expression.js";
import { fail } from "./types.js";

/** The extension's packets in ascending type: the emulator packet when an input runs a covenant. */
export function extensionPackets(t: CompiledTemplate, entries: EmulatorEntry[]): ExtensionPacket[] {
    const packets: ExtensionPacket[] = [];
    if (entries.length > 0) {
        try {
            packets.push(EmulatorPacket.create(entries));
        } catch (error) {
            fail("build", "ineligible", `emulator packet: ${errorText(error)}`);
        }
    }
    if (!t.packets && packets.length > 0) {
        fail("build", "invalid_template", "assets or a covenant need packets");
    }
    return packets;
}
