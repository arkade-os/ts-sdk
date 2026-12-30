import { checkStake, wagerExposure } from "./odds";

/** A queued, already validated offer. IDs refer to unique funding outpoints. */
export interface WagerCandidate {
    id: string;
    stakeSats: number;
    exposureSats: number;
}

export interface WagerBatchLimits {
    maxOrders: number;
    capacitySats: number;
    exposureSats: number;
}

function checkedBatchLimits({ maxOrders, capacitySats, exposureSats }: WagerBatchLimits) {
    if (
        !Number.isSafeInteger(maxOrders) ||
        maxOrders < 1 ||
        !Number.isSafeInteger(capacitySats) ||
        capacitySats < 0 ||
        !Number.isSafeInteger(exposureSats) ||
        exposureSats < 0
    ) {
        throw new RangeError("Invalid batch limits");
    }
    return { maxOrders, capacitySats, exposureSats };
}

/**
 * Check trusted fixed-odds quotes against batch limits and report the all-win upper bound.
 * The caller still checks funding, admission and proofs.
 */
export function summarizeWagerBatch(
    tickets: readonly { stakeSats: number; payoutSats: number }[],
    limits: WagerBatchLimits,
) {
    const { maxOrders, capacitySats, exposureSats: budgetSats } = checkedBatchLimits(limits);
    if (tickets.length === 0 || tickets.length > maxOrders) {
        throw new RangeError("Invalid batch size");
    }

    let stakeSats = 0;
    let maxPayoutSats = 0;
    let exposureSats = 0;
    for (const { stakeSats: stake, payoutSats: payout } of tickets) {
        checkStake(stake);
        if (!Number.isSafeInteger(payout) || payout <= stake) {
            throw new RangeError("Invalid winning payout");
        }
        maxPayoutSats += payout;
        // Both running totals are bounded above by the gross payout.
        if (!Number.isSafeInteger(maxPayoutSats)) throw new RangeError("Unsafe batch payout");
        stakeSats += stake;
        exposureSats += wagerExposure(stake, payout);
        if (stakeSats > capacitySats) throw new RangeError("Batch exceeds stake capacity");
        if (exposureSats > budgetSats) throw new RangeError("Batch exceeds exposure budget");
    }
    return {
        count: tickets.length,
        stakeSats,
        maxPayoutSats,
        maxLossSats: maxPayoutSats - stakeSats,
        exposureSats,
    };
}

function batchSelector<T extends WagerCandidate>(limits: WagerBatchLimits) {
    const { maxOrders, capacitySats, exposureSats } = checkedBatchLimits(limits);

    function accumulator() {
        let capacity = capacitySats,
            budget = exposureSats;
        const batch: T[] = [];
        function offer(item: T) {
            if (
                batch.length === maxOrders ||
                item.stakeSats > capacity ||
                item.exposureSats > budget
            )
                return;
            batch.push(item);
            capacity -= item.stakeSats;
            budget -= item.exposureSats;
        }
        return { batch, offer };
    }

    const seen = new Set<string>();
    const prefix: T[] = [];
    const greedy = accumulator();
    let alternative: ReturnType<typeof accumulator> | undefined;
    function optimizePrefix() {
        const first = prefix[0];
        const chosen = [first];
        let best = chosen.slice();
        function visit(from: number, capacity: number, budget: number) {
            if (chosen.length > best.length) best = chosen.slice();
            for (let i = from; i < prefix.length; i++) {
                if (best.length === maxOrders || chosen.length + prefix.length - i <= best.length)
                    break;
                const item = prefix[i];
                if (item.stakeSats > capacity || item.exposureSats > budget) continue;
                chosen.push(item);
                visit(i + 1, capacity - item.stakeSats, budget - item.exposureSats);
                chosen.pop();
            }
        }
        visit(1, capacitySats - first.stakeSats, exposureSats - first.exposureSats);
        const plan = accumulator();
        best.forEach(plan.offer);
        return plan;
    }

    function addPage(page: readonly T[]) {
        for (const item of page) {
            if (typeof item.id !== "string" || !item.id || seen.has(item.id)) {
                throw new RangeError("Expected distinct nonempty order IDs");
            }
            seen.add(item.id);
            if (
                !Number.isSafeInteger(item.stakeSats) ||
                item.stakeSats < 1 ||
                !Number.isSafeInteger(item.exposureSats) ||
                item.exposureSats < item.stakeSats
            ) {
                throw new RangeError("Invalid stake or exposure");
            }
            if (
                greedy.batch.length === maxOrders ||
                item.stakeSats > capacitySats ||
                item.exposureSats > exposureSats
            )
                continue;
            greedy.offer(item);
            if (prefix.length < 16) prefix.push(item);
            else {
                // Both plans can consume the tail incrementally. Retain only IDs for duplicate checks.
                alternative ??= optimizePrefix();
                alternative.offer(item);
            }
        }
        // A full optimized prefix can still lose a tie to a later greedy completion.
        return greedy.batch.length === maxOrders;
    }

    function result() {
        if (
            greedy.batch.length === maxOrders ||
            (!alternative && greedy.batch.length === prefix.length)
        ) {
            return greedy.batch;
        }
        const best = alternative ?? optimizePrefix();
        return best.batch.length > greedy.batch.length ? best.batch : greedy.batch;
    }

    return { addPage, result };
}

/**
 * Preserve the oldest eligible offer and fill as many slots as possible in the
 * first 16 eligible offers, preferring earlier queue positions on ties. For
 * longer queues, fill remaining space in order. Never return fewer orders than
 * a simple queue-order pass. This is a scheduling policy, not a spend check.
 */
export function selectWagerBatch<T extends WagerCandidate>(
    candidates: readonly T[],
    limits: WagerBatchLimits,
): T[] {
    const selector = batchSelector<T>(limits);
    selector.addPage(candidates);
    return selector.result();
}

/**
 * Accept globally ordered pages from one queue snapshot. Validate each consumed
 * page, then close the iterator as soon as the queue-order pass fills every slot.
 * Callers must recheck time-dependent eligibility before submitting a spend.
 */
export async function selectWagerBatchFromPages<T extends WagerCandidate>(
    pages: AsyncIterable<readonly T[]> | Iterable<readonly T[]>,
    limits: WagerBatchLimits,
): Promise<T[]> {
    const selector = batchSelector<T>(limits);
    for await (const page of pages) {
        if (selector.addPage(page)) break;
    }
    return selector.result();
}
