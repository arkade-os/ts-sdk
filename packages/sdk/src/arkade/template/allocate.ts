import type { CompiledTemplate } from "./compile.js";
import type { ByteTemplate } from "./expression.js";
import { fail, type TemplateSource } from "./types.js";

/** Satoshis per output; assets per output then burn (hex id → amount); new units per issue and output. */
export interface Allocation {
    sats: bigint[];
    assets: Map<string, bigint>[];
    minted: bigint[][];
}

/** 21 million bitcoin in satoshis. */
export const MAX_AMOUNT = 21n * 10n ** 14n;
const ASSET_ID = /^[0-9a-f]{68}$/;

const ineligible = (message: string): never => fail("build", "ineligible", message);
const unaffordable = (message: string): never => fail("build", "unaffordable", message);

/**
 * Balances every input on its own, as the Executor allocates: the copies of `each` outputs draw
 * from their coin first, then the other outputs and the fee, which `fees.from` pays. Every output
 * holds at least `dust`. `amount` resolves a fixed draw, given its output's first input.
 */
export async function allocate(
    t: CompiledTemplate,
    sources: TemplateSource[],
    fee: bigint,
    dust: bigint,
    cap: bigint,
    amount: (b: ByteTemplate, slot: number) => Promise<bigint>,
): Promise<Allocation> {
    if (fee > 0n && !t.fee) unaffordable(`the template pays no fee, asked ${fee}`);
    if (t.fee && fee > cap) unaffordable(`fee ${fee} exceeds the cap ${cap}`);
    const a: Allocation = {
        sats: t.outputs.map(() => 0n),
        assets: [...t.outputs, ...t.burns].map(() => new Map()),
        minted: [],
    };

    /** Serves `slot`'s draws of each copies, or of the other outputs and the fee; returns what is left. */
    const routeSats = async (slot: number, held: bigint, copies: boolean) => {
        let left = held;
        const mine = (each: number, from: number) =>
            from === slot && (copies ? each >= 0 : each < 0);
        for (const [k, o] of t.outputs.entries()) {
            for (const draw of o.draws) {
                if (!mine(o.each, draw.from) || !draw.amount) continue;
                const n = await amount(draw.amount, o.from);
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

    // ponytail: one coin per input, so an `each` output has one copy; upgrade = several sources
    // per input, which only a trigger match produces.
    for (const [slot, s] of sources.entries()) {
        const name = t.inputs[slot].name;
        if (s.amount > MAX_AMOUNT) ineligible(`input "${name}" holds more than 21e14 satoshis`);
        for (const { id } of s.assets ?? []) {
            if (!ASSET_ID.test(id)) {
                ineligible(
                    `input "${name}" holds an asset id that is not 34 bytes of lowercase hex`,
                );
            }
        }
        await routeSats(slot, await routeSats(slot, s.amount, true), false);
    }
    for (const [k, o] of t.outputs.entries()) {
        if (a.sats[k] < dust) {
            unaffordable(`output "${o.name}" holds ${a.sats[k]}, minimum ${dust}`);
        }
    }
    return a;
}
