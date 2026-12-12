export interface FixedOdds {
    outcomes: number;
    wins: number;
    edgeBps: number;
}

const maxSafeSats = BigInt(Number.MAX_SAFE_INTEGER);

function isBps(value: number) {
    return Number.isInteger(value) && value >= 0 && value <= 10000;
}

function checkOdds({ outcomes, wins, edgeBps }: FixedOdds) {
    if (
        !Number.isSafeInteger(outcomes) ||
        !Number.isSafeInteger(wins) ||
        wins <= 0 ||
        wins > outcomes ||
        !isBps(edgeBps)
    ) {
        throw new RangeError("Invalid odds");
    }
}

function checkStake(stakeSats: number) {
    if (!Number.isSafeInteger(stakeSats) || stakeSats <= 0) throw new RangeError("Invalid stake");
}

function checkCapacity(sats: number) {
    if (!Number.isSafeInteger(sats) || sats < 0) throw new RangeError("Invalid capacity");
}

function payoutNumerator(stake: bigint, odds: Pick<FixedOdds, "outcomes" | "edgeBps">) {
    return stake * BigInt(odds.outcomes) * BigInt(10000 - odds.edgeBps);
}

function wagerExposure(stakeSats: number, payoutSats: number) {
    return Math.max(stakeSats, payoutSats - stakeSats);
}

/** Integer gross payout and conservative reserve for one fixed-odds ticket. */
export function quoteFixedOdds(stakeSats: number, odds: FixedOdds) {
    checkOdds(odds);
    checkStake(stakeSats);
    const payoutSats = Number(
        payoutNumerator(BigInt(stakeSats), odds) / (10000n * BigInt(odds.wins)),
    );
    if (!Number.isSafeInteger(payoutSats)) throw new RangeError("Unsafe payout");
    return { payoutSats, exposureSats: wagerExposure(stakeSats, payoutSats) };
}

/** Largest positive-return stake fitting both the liability budget and remaining capacity. */
export function maxFixedOddsStake(odds: FixedOdds, budgetSats: number, capacitySats: number) {
    checkOdds(odds);
    checkCapacity(budgetSats);
    checkCapacity(capacitySats);
    const denominator = BigInt(odds.wins) * 10000n;
    const profit = payoutNumerator(1n, odds) - denominator;
    if (profit <= 0n) return 0;
    const upper = BigInt(Math.min(budgetSats, capacitySats));
    // floor(stake * profit / denominator) <= budget iff the numerator is below (budget + 1) * denominator.
    const limit = ((BigInt(budgetSats) + 1n) * denominator - 1n) / profit;
    const safePayout = ((maxSafeSats + 1n) * denominator - 1n) / (profit + denominator);
    const reserved = upper < limit ? upper : limit;
    const stake = reserved < safePayout ? reserved : safePayout;
    return stake * profit >= denominator ? Number(stake) : 0;
}

/** Inclusive equity range that can reserve this ticket and hold its stake. */
export function fixedOddsEquityRange(
    stakeSats: number,
    odds: FixedOdds,
    exposureBps: number,
    maxEquitySats: number,
) {
    checkOdds(odds);
    checkStake(stakeSats);
    checkCapacity(maxEquitySats);
    if (!isBps(exposureBps)) throw new RangeError("Invalid exposure rate");
    if (exposureBps === 0 || stakeSats > maxEquitySats) return undefined;

    const stake = BigInt(stakeSats);
    const payout = payoutNumerator(stake, odds) / (10000n * BigInt(odds.wins));
    if (payout <= stake || payout > maxSafeSats) return undefined;
    const profit = payout - stake;
    const exposure = profit > stake ? profit : stake;
    const rate = BigInt(exposureBps);
    const minEquity = (exposure * 10000n + rate - 1n) / rate;
    const maxEquity = BigInt(maxEquitySats) - stake;
    if (minEquity > maxEquity) return undefined;
    return { minEquitySats: Number(minEquity), maxEquitySats: Number(maxEquity) };
}

/** Smallest winning outcome count with a positive safe payout that fits the reserve. */
export function minFixedOddsWins(
    stakeSats: number,
    odds: Pick<FixedOdds, "outcomes" | "edgeBps">,
    budgetSats: number,
    capacitySats: number,
) {
    checkOdds({ ...odds, wins: 1 });
    checkStake(stakeSats);
    checkCapacity(budgetSats);
    checkCapacity(capacitySats);
    if (stakeSats > budgetSats || stakeSats > capacitySats) return undefined;

    const stake = BigInt(stakeSats);
    const budgetPayout = stake + BigInt(budgetSats);
    const maxPayout = budgetPayout < maxSafeSats ? budgetPayout : maxSafeSats;
    const numerator = payoutNumerator(stake, odds);
    // The rounded payout fits when numerator < (maxPayout + 1) * 10000 * wins.
    const wins = numerator / ((maxPayout + 1n) * 10000n) + 1n;
    if (wins > BigInt(odds.outcomes) || numerator < (stake + 1n) * 10000n * wins) return undefined;
    return Number(wins);
}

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
