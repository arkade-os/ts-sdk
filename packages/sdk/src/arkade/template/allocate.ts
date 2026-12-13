import { hex, utf8 } from "@scure/base";
import {
    AssetGroup,
    AssetId,
    AssetInput,
    AssetOutput,
    AssetRef,
    Metadata,
    Packet,
} from "../../extension/asset/index.js";
import type { CompiledRoute, CompiledTemplate } from "./compile.js";
import { type ByteTemplate, errorText } from "./expression.js";
import { fail, type TemplateSource } from "./types.js";

/** Satoshis per output; assets per output then burn (hex id → amount); new units per issue and output. */
export interface Allocation {
    sats: bigint[];
    assets: Map<string, bigint>[];
    minted: bigint[][];
}

/** Resolves byte templates with an input slot as their context. */
export interface Resolver {
    resolve(b: ByteTemplate, slot: number): Promise<Uint8Array>;
    /** `b` resolved and canonical for `type`; `what` names it in an error. */
    decoded(b: ByteTemplate, type: string, slot: number, what: string): Promise<Uint8Array>;
    amount(b: ByteTemplate, slot: number): Promise<bigint>;
}

/** 21 million bitcoin in satoshis. */
export const MAX_AMOUNT = 21n * 10n ** 14n;
const MAX_UINT64 = 2n ** 64n - 1n;
const ASSET_ID = /^[0-9a-f]{68}$/;

const ineligible = (message: string): never => fail("build", "ineligible", message);
const unaffordable = (message: string): never => fail("build", "unaffordable", message);

function credit(m: Map<string, bigint>, id: string, n: bigint): void {
    if (n === 0n) return;
    const sum = (m.get(id) ?? 0n) + n;
    if (sum > MAX_UINT64) ineligible(`asset ${id} overflows`);
    m.set(id, sum);
}

/** Fixed amounts are served first, then named remainders, then the catch-all. */
const routePass = (r: CompiledRoute) => (r.amount ? 0 : r.asset ? 1 : 2);

/**
 * Balances every input on its own, as the Executor allocates: the copies of `each` outputs draw
 * from their coin first, then the other outputs and the fee, which `fees.from` pays. Each asset an
 * input holds must reach an output or a burn; issues mint into their outputs. Every output holds
 * at least `dust`.
 */
export async function allocate(
    t: CompiledTemplate,
    sources: TemplateSource[],
    fee: bigint,
    dust: bigint,
    cap: bigint,
    r: Resolver,
): Promise<Allocation> {
    if (fee > 0n && !t.fee) unaffordable(`the template pays no fee, asked ${fee}`);
    if (t.fee && fee > cap) unaffordable(`fee ${fee} exceeds the cap ${cap}`);
    const a: Allocation = {
        sats: t.outputs.map(() => 0n),
        assets: [...t.outputs, ...t.burns].map(() => new Map()),
        minted: [],
    };
    // Indexed as `a.assets`; `ctx` is the slot their bindings resolve in.
    const sinks = [
        ...t.outputs.map((o) => ({
            name: `output "${o.name}"`,
            copy: o.each >= 0,
            ctx: o.from,
            routes: o.assets,
        })),
        ...t.burns.map((b) => ({ name: "a burn", copy: false, ctx: b.from, routes: [b] })),
    ];

    /** Serves `slot`'s draws of each copies, or of the other outputs and the fee; returns what is left. */
    const routeSats = async (slot: number, held: bigint, copies: boolean) => {
        let left = held;
        const mine = (each: number, from: number) =>
            from === slot && (copies ? each >= 0 : each < 0);
        for (const [k, o] of t.outputs.entries()) {
            for (const draw of o.draws) {
                if (!mine(o.each, draw.from) || !draw.amount) continue;
                const n = await r.amount(draw.amount, o.from);
                if (n > left) ineligible(`output "${o.name}" draws ${n} of ${left} left`);
                left -= n;
                a.sats[k] += n;
            }
        }
        if (!copies && t.fee?.from === slot) {
            if (fee > left) unaffordable(`input "${t.inputs[slot].name}" cannot pay fee ${fee}`);
            left -= fee;
        }
        for (const [k, o] of t.outputs.entries()) {
            for (const draw of o.draws) {
                if (mine(o.each, draw.from) && !draw.amount) {
                    a.sats[k] += left;
                    left = 0n;
                }
            }
        }
        return left;
    };

    /** Serves `slot`'s asset routes of each copies, or of the rest, out of `held`. */
    const routeAssets = async (slot: number, held: Map<string, bigint>, copies: boolean) => {
        const input = t.inputs[slot].name;
        const named = new Set<string>();
        for (let pass = 0; pass < 3; pass++) {
            for (const [k, sink] of sinks.entries()) {
                for (const route of sink.routes) {
                    if (route.from !== slot || sink.copy !== copies || routePass(route) !== pass) {
                        continue;
                    }
                    const what = `${sink.name} asset`;
                    const id = route.asset
                        ? hex.encode(await r.decoded(route.asset, "asset", sink.ctx, what))
                        : "";
                    if (pass === 0) {
                        const n = await r.amount(route.amount as ByteTemplate, sink.ctx);
                        const has = held.get(id) ?? 0n;
                        if (n > has) {
                            ineligible(
                                `${sink.name} draws ${n} of asset ${id}, input "${input}" holds ${has}`,
                            );
                        }
                        held.set(id, has - n);
                        credit(a.assets[k], id, n);
                    } else if (pass === 1) {
                        if (named.has(id)) {
                            ineligible(`input "${input}" has two remainder routes for asset ${id}`);
                        }
                        named.add(id);
                        credit(a.assets[k], id, held.get(id) ?? 0n);
                        held.delete(id);
                    } else {
                        for (const [key, n] of held) credit(a.assets[k], key, n);
                        held.clear();
                    }
                }
            }
        }
    };

    // ponytail: one coin per input, so an `each` output has one copy; upgrade = several sources
    // per input, which only a trigger match produces.
    for (const [slot, s] of sources.entries()) {
        const name = t.inputs[slot].name;
        if (s.amount > MAX_AMOUNT) ineligible(`input "${name}" holds more than 21e14 satoshis`);
        const held = new Map<string, bigint>();
        for (const { id, amount } of s.assets ?? []) {
            if (!ASSET_ID.test(id)) {
                ineligible(
                    `input "${name}" holds an asset id that is not 34 bytes of lowercase hex`,
                );
            }
            if (amount < 0n) ineligible(`input "${name}" holds a negative amount of asset ${id}`);
            credit(held, id, amount);
        }
        const left = await routeSats(slot, s.amount, true);
        await routeAssets(slot, held, true);
        await routeSats(slot, left, false);
        await routeAssets(slot, held, false);
        for (const [id, n] of held) {
            if (n > 0n) ineligible(`input "${name}" has ${n} of asset ${id} without a route`);
        }
    }
    await mint(t, a, r);
    for (const [k, o] of t.outputs.entries()) {
        if (a.sats[k] < dust) {
            unaffordable(`output "${o.name}" holds ${a.sats[k]}, minimum ${dust}`);
        }
    }
    return a;
}

/** Credits issue routes: more of an existing asset joins that asset, a new one is counted apart. */
async function mint(t: CompiledTemplate, a: Allocation, r: Resolver): Promise<void> {
    a.minted = t.issues.map(() => t.outputs.map(() => 0n));
    for (const [k, o] of t.outputs.entries()) {
        for (const route of o.assets) {
            if (route.issue < 0) continue;
            const issue = t.issues[route.issue];
            const n = await r.amount(route.amount as ByteTemplate, o.from);
            if (!issue.asset) {
                a.minted[route.issue][k] += n;
                if (a.minted[route.issue][k] > MAX_UINT64) {
                    ineligible(`issue "${issue.name}" overflows`);
                }
                continue;
            }
            const what = `issue "${issue.name}" asset`;
            credit(a.assets[k], hex.encode(await r.decoded(issue.asset, "asset", o.from, what)), n);
        }
    }
}

/** The inputs of asset `id`: each source slot that holds some, with what it holds. */
export function assetInputs(sources: TemplateSource[], id: string): AssetInput[] {
    return sources.flatMap((s, slot) => {
        let held = 0n;
        for (const x of s.assets ?? []) if (x.id === id) held += x.amount;
        return held > 0n ? [AssetInput.create(slot, held)] : [];
    });
}

/**
 * The asset packet, undefined when no asset moves: the new issues first in the order listed, then
 * the existing assets by id; inputs at their slot, outputs at their template index.
 */
export async function assetPacket(
    t: CompiledTemplate,
    sources: TemplateSource[],
    a: Allocation,
    r: Resolver,
): Promise<Packet | undefined> {
    const ids = new Set<string>();
    for (const m of a.assets.slice(0, t.outputs.length)) for (const id of m.keys()) ids.add(id);
    for (const s of sources) for (const { id } of s.assets ?? []) ids.add(id);
    const fresh = t.issues.flatMap((issue, j) => (issue.asset ? [] : [j]));
    const groups: AssetGroup[] = [];
    for (const j of fresh) {
        const issue = t.issues[j];
        const control = issue.control?.asset
            ? await r.decoded(issue.control.asset, "asset", 0, `issue "${issue.name}" control`)
            : undefined;
        const values: Uint8Array[] = [];
        for (const m of issue.metadata) values.push(await r.resolve(m.value, 0));
        try {
            const ref = !issue.control
                ? null
                : control
                  ? AssetRef.fromId(AssetId.fromBytes(control))
                  : AssetRef.fromGroupIndex(fresh.indexOf(issue.control.issue));
            const outs = a.minted[j].flatMap((n, k) =>
                n > 0n ? [AssetOutput.create(t.outputs[k].index, n)] : [],
            );
            const metadata = issue.metadata.map((m, i) =>
                Metadata.create(utf8.decode(m.key), values[i]),
            );
            groups.push(AssetGroup.create(null, ref, [], outs, metadata));
        } catch (error) {
            ineligible(`issue "${issue.name}": ${errorText(error)}`);
        }
    }
    for (const id of [...ids].sort()) {
        try {
            const ins = assetInputs(sources, id);
            const outs = t.outputs.flatMap((o, k) => {
                const n = a.assets[k].get(id) ?? 0n;
                return n > 0n ? [AssetOutput.create(o.index, n)] : [];
            });
            groups.push(AssetGroup.create(AssetId.fromString(id), null, ins, outs, []));
        } catch (error) {
            ineligible(`asset ${id}: ${errorText(error)}`);
        }
    }
    if (groups.length === 0) return undefined;
    try {
        return Packet.create(groups);
    } catch (error) {
        return ineligible(`asset packet: ${errorText(error)}`);
    }
}
