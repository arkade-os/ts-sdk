import { assertVaultParticipants } from "./vault-transition";
import { isTransactionId, type Outpoint, sameOutpoint, validVout } from "./outpoint";

type Head = { outpoint: Outpoint; navSats: bigint };

function uniqueOutput(seen: Set<string>, point: Outpoint): boolean {
    if (!point || !isTransactionId(point.txid) || !validVout(point.vout)) return false;
    const key = `${point.txid}:${point.vout}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
}

/**
 * Aggregate verified control heads, including parked slots. Supply belongs to the treasury.
 * Pass each head's committed NAV excluding its carrier and any unsettled inputs. The expected
 * slot count comes from the vault policy, independently of the heads returned by the index.
 * Pass a verified snapshot for arithmetic alone. For a live quote, supply a fresh read of
 * the unspent outpoints in control order (treasury first) to reject stale history tips.
 * The caller must verify lineage and read the complete set from one consistent view.
 */
export function elasticEquity(
    treasury: (Head & { supply: bigint; activeCount?: number }) | null | undefined,
    slots: readonly (Head | null | undefined)[],
    slotCount: number,
    unspent?: readonly Outpoint[],
) {
    const seen = new Set<string>();
    if (
        !treasury ||
        typeof treasury.supply !== "bigint" ||
        treasury.supply <= 0n ||
        typeof treasury.navSats !== "bigint" ||
        treasury.navSats <= 0n ||
        !uniqueOutput(seen, treasury.outpoint) ||
        !Number.isSafeInteger(slotCount) ||
        slotCount < 1 ||
        slots.length !== slotCount ||
        (unspent !== undefined &&
            (!Array.isArray(unspent) ||
                unspent.length !== slotCount + 1 ||
                !sameOutpoint(treasury.outpoint, unspent[0])))
    )
        return;
    let active = 0;
    let navSats = treasury.navSats;
    for (const [index, slot] of slots.entries()) {
        if (
            !slot ||
            typeof slot.navSats !== "bigint" ||
            slot.navSats < 0n ||
            !uniqueOutput(seen, slot.outpoint) ||
            (unspent !== undefined && !sameOutpoint(slot.outpoint, unspent[index + 1]))
        )
            return;
        if (slot.navSats > 0n) active++;
        navSats += slot.navSats;
    }
    if (active !== treasury.activeCount) return;
    return { navSats, supply: treasury.supply };
}

export interface ElasticMove<T> {
    lane: number;
    before: T;
    after: T;
}

type Step<T> = { txid: string; time: number; moves: ElasticMove<T>[] };

/**
 * Replay verified lineages from a common activation, in caller-supplied control order.
 * A shared transaction advances all its controls together. Timestamps only break ties
 * between independent transactions whose predecessors have all been replayed.
 * Decode the participating lane indices from the actual spending transaction.
 * Inferring them from the histories would silently accept one half of a split.
 */
export function orderElasticMoves<T>(
    histories: readonly (readonly T[])[],
    coinFor: (entry: T) => Outpoint & { createdAt?: Date },
    participantsFor: (txid: string, entry: T) => readonly number[],
): ElasticMove<T>[][] {
    if (!histories.length) throw new Error("Missing vault histories");
    const seen = new Set<string>();
    const steps = new Map<string, Step<T>>();
    let activation: string | undefined;
    const paths: Step<T>[][] = [];
    for (const [lane, history] of histories.entries()) {
        if (!history?.length) throw new Error("Missing vault history");
        const path: Step<T>[] = [];
        paths.push(path);
        for (const [i, after] of history.entries()) {
            const coin = coinFor(after);
            if (!uniqueOutput(seen, coin)) throw new Error("Invalid or duplicate vault output");
            const { txid } = coin;
            activation ??= txid;
            if (i === 0) {
                if (txid !== activation) throw new Error("Vault activations disagree");
                continue;
            }
            let step = steps.get(txid);
            if (!step) {
                step = { txid, time: coin.createdAt?.getTime() || 0, moves: [] };
                steps.set(txid, step);
            }
            if (txid === activation || step.moves.at(-1)?.lane === lane)
                throw new Error("Repeated transaction in vault history");
            step.moves.push({ lane, before: history[i - 1], after });
            path.push(step);
        }
    }
    for (const step of steps.values()) {
        const participants = participantsFor(step.txid, step.moves[0].after);
        if (
            !Array.isArray(participants) ||
            participants.some((i) => !Number.isSafeInteger(i) || i < 0 || i >= paths.length)
        )
            throw new Error("Invalid vault participants");
        assertVaultParticipants(
            participants.map(String),
            step.moves.map((m) => String(m.lane)),
        );
    }
    const cursor = paths.map(() => 0);
    const ordered: ElasticMove<T>[][] = [];
    while (ordered.length < steps.size) {
        let next: Step<T> | undefined;
        for (const [i, path] of paths.entries()) {
            const step = path[cursor[i]];
            if (!step || step.moves[0].lane !== i) continue;
            if (step.moves.some(({ lane }) => paths[lane][cursor[lane]] !== step)) continue;
            if (
                !next ||
                step.time < next.time ||
                (step.time === next.time && step.txid < next.txid)
            )
                next = step;
        }
        if (!next) throw new Error("Vault histories disagree on spend order");
        ordered.push(next.moves);
        for (const { lane } of next.moves) cursor[lane]++;
    }
    return ordered;
}
