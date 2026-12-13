import { hex } from "@scure/base";
import { Packet } from "../../extension/asset/index.js";
import { type EmulatorEntry, EmulatorPacket } from "../../extension/emulator/index.js";
import { Extension, ExtensionNotFoundError, UnknownPacket } from "../../extension/index.js";
import type { ExtensionPacket } from "../../extension/packet.js";
import { BufferWriter } from "../../extension/utils.js";
import { Transaction } from "../../utils/transaction.js";
import { type Allocation, assetPacket, type Resolver } from "./allocate.js";
import type { CompiledTemplate } from "./compile.js";
import { type ByteTemplate, errorText } from "./expression.js";
import { fail, type TemplateSource } from "./types.js";

/** The packet naming the templates that claim outputs. */
const ADVERTISEMENT = 5;

const ineligible = (message: string): never => fail("build", "ineligible", message);

/**
 * Packet 5's body: version 1, then per record its length (u16 LE), template id and output indexes
 * (u16 LE each). Records are ordered by their lowest output and keep their own outputs' order.
 */
export function advertisement(records: { template: Uint8Array; outputs: number[] }[]): Uint8Array {
    const w = new BufferWriter();
    w.writeByte(1);
    const sorted = [...records].sort((x, y) => Math.min(...x.outputs) - Math.min(...y.outputs));
    for (const { template, outputs } of sorted) {
        w.writeUint16LE(template.length + 2 * outputs.length);
        w.write(template);
        for (const o of outputs) w.writeUint16LE(o);
    }
    return w.toBytes();
}

/** A source's extension, undefined without one. */
function sourceExtension(s: TemplateSource): Extension | undefined {
    try {
        return Extension.fromTx(Transaction.fromRaw(hex.decode(s.tx)));
    } catch (error) {
        if (error instanceof ExtensionNotFoundError) return undefined;
        return ineligible(`source ${s.txid}:${s.vout}: malformed extension: ${errorText(error)}`);
    }
}

/**
 * Refuses a source packet that no rule handles, unless `drop`. Asset, emulator and advertisement
 * packets are rebuilt for the spend, so they never count.
 */
function unmatched(sources: TemplateSource[], handled: Set<string>, drop: boolean): void {
    const rebuilt = [Packet.PACKET_TYPE, EmulatorPacket.PACKET_TYPE, ADVERTISEMENT];
    for (const s of sources) {
        for (const p of sourceExtension(s)?.getPackets() ?? []) {
            const type = p.type();
            if (!rebuilt.includes(type) && !drop && !handled.has(`${s.txid}/${type}`)) {
                ineligible(
                    `source ${s.txid}:${s.vout} carries packet ${type} that no rule handles`,
                );
            }
        }
    }
}

/**
 * The extension's packets: assets, the emulator packet when an input runs a covenant, the rules'
 * packets in ascending type, then the advertisement, which names the template's own id for `self`.
 */
export async function extensionPackets(
    t: CompiledTemplate,
    sources: TemplateSource[],
    a: Allocation,
    entries: EmulatorEntry[],
    r: Resolver,
): Promise<ExtensionPacket[]> {
    const packets: ExtensionPacket[] = [];
    const assets = await assetPacket(t, sources, a, r);
    if (assets) packets.push(assets);
    if (entries.length > 0) {
        try {
            packets.push(EmulatorPacket.create(entries));
        } catch (error) {
            ineligible(`emulator packet: ${errorText(error)}`);
        }
    }
    if (!t.packets) {
        if (packets.length > 0) {
            fail("build", "invalid_template", "assets or a covenant need packets");
        }
        unmatched(sources, new Set(), true);
        return packets;
    }

    const emitted = new Map<number, Uint8Array>();
    const handled = new Set<string>();
    for (const rule of t.packets.rules) {
        const s = sources[rule.from];
        handled.add(`${s.txid}/${rule.type}`);
        if (rule.action === "copy") {
            const body = sourceExtension(s)?.getPacketByType(rule.type)?.serialize();
            if (!body) {
                ineligible(
                    `input "${t.inputs[rule.from].name}" has no packet ${rule.type} to copy`,
                );
            }
            emitted.set(rule.type, body as Uint8Array);
        } else if (rule.action === "emit") {
            const body = await r.resolve(rule.data as ByteTemplate, rule.from);
            if (body.length === 0) ineligible(`packet ${rule.type} is empty`);
            emitted.set(rule.type, body);
        }
    }
    unmatched(sources, handled, t.packets.drop);
    for (const type of [...emitted.keys()].sort((x, y) => x - y)) {
        packets.push(new UnknownPacket(type, emitted.get(type) as Uint8Array));
    }

    if (t.packets.adverts.length > 0) {
        const records = t.packets.adverts.map((ad) => ({
            template: ad.self ? hex.decode(t.id) : ad.target,
            outputs: ad.outputs.map((k) => t.outputs[k].index),
        }));
        packets.push(new UnknownPacket(ADVERTISEMENT, advertisement(records)));
    }
    return packets;
}
