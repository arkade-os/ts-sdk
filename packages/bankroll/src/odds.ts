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

export function checkStake(stakeSats: number) {
    if (!Number.isSafeInteger(stakeSats) || stakeSats <= 0) throw new RangeError("Invalid stake");
}

function checkCapacity(sats: number) {
    if (!Number.isSafeInteger(sats) || sats < 0) throw new RangeError("Invalid capacity");
}

function payoutNumerator(stake: bigint, odds: Pick<FixedOdds, "outcomes" | "edgeBps">) {
    return stake * BigInt(odds.outcomes) * BigInt(10000 - odds.edgeBps);
}

export function wagerExposure(stakeSats: number, payoutSats: number) {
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
