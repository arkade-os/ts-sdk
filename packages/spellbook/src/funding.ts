export interface FundingPolicy {
    readonly maxInputs: number;
    readonly minChange: number;
}

function assertSats(value: number, minimum: number, name: string): void {
    if (!Number.isSafeInteger(value) || value < minimum) {
        throw new RangeError(`${name} must be a safe integer of at least ${minimum}`);
    }
}

function checkPolicy({ maxInputs, minChange }: FundingPolicy): void {
    assertSats(maxInputs, 1, "Maximum input count");
    assertSats(minChange, 0, "Minimum change");
}

function addInput(total: number, value: number): number {
    const next = total + value;
    assertSats(next, 1, "Combined input value");
    return next;
}

/**
 * Selects already eligible inputs for a payment in whole sats. Prefers the smallest
 * usable single input, then combines inputs from largest to smallest. Returns an
 * empty array if these candidates cannot cover the amount and any required change.
 */
export function selectFunding<T extends { value: number }>(
    coins: readonly T[],
    amount: number,
    policy: FundingPolicy,
): T[] {
    checkPolicy(policy);
    assertSats(amount, 1, "Payment amount");
    for (const { value } of coins) assertSats(value, 1, "Input value");

    const sorted = [...coins].sort((a, b) => a.value - b.value);
    const covers = (value: number) => value === amount || value - amount >= policy.minChange;
    const single = sorted.find(({ value }) => covers(value));
    if (single) return [single];

    const selected: T[] = [];
    let total = 0;
    for (const coin of sorted.reverse().slice(0, policy.maxInputs)) {
        selected.push(coin);
        total = addInput(total, coin.value);
        if (covers(total)) return selected;
    }
    return [];
}

/** Largest positive payment at or below the cap that the greedy policy can select, or zero. */
export function maxFundingAmount(
    values: readonly number[],
    cap: number,
    policy: FundingPolicy,
): number {
    checkPolicy(policy);
    assertSats(cap, 0, "Payment cap");
    let maximum = 0;
    for (const value of values) {
        assertSats(value, 1, "Input value");
        if (value <= cap) maximum = Math.max(maximum, value);
    }
    if (maximum === cap) return maximum;

    let total = 0;
    for (const value of [...values].sort((a, b) => b - a).slice(0, policy.maxInputs)) {
        total = addInput(total, value);
        maximum = Math.max(maximum, total <= cap ? total : Math.min(cap, total - policy.minChange));
        if (maximum === cap) break;
    }
    return maximum;
}
