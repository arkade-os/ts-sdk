/** A verified, prefunded request. The adapter binds id to its outpoint and owner. */
export interface VaultRedemption {
    readonly id: string;
    readonly shares: bigint;
    /** Minimum for the entire order, prorated upward for a partial fill. */
    readonly minimumSats: bigint;
    readonly partial: boolean;
    readonly expiresAt: number;
}

export interface VaultLiquidity {
    readonly navSats: bigint;
    readonly cashSats: bigint;
    readonly supply: bigint;
}

export type VaultDecision<T extends VaultRedemption> =
    | { order: T; action: "wait" | "refund" }
    | { order: T; action: "fill"; burnShares: bigint; payoutSats: bigint; returnShares: bigint };

/**
 * Plan one ordered batch for a fee-free vault with a verified total NAV and a
 * smaller cash reserve. Reprice each fill against the previous projected state.
 * Partial fills return all unburned shares to their original owner. Neither
 * expiry nor an unreachable minimum blocks later independent orders.
 * Time is Unix seconds. This does not sign, submit, or authorize a spend.
 * `floorSats` stays in the cash output, such as the operator's dust limit for a
 * reserve that continues as one coin. NAV excludes it.
 */
export function planVaultRedemptions<T extends VaultRedemption>(
    initial: VaultLiquidity,
    orders: readonly T[],
    now: number,
    { floorSats = 0n }: { floorSats?: bigint } = {},
): { decisions: VaultDecision<T>[]; next: VaultLiquidity } {
    let { navSats, cashSats, supply } = initial;
    if (
        typeof navSats !== "bigint" ||
        typeof cashSats !== "bigint" ||
        typeof supply !== "bigint" ||
        typeof floorSats !== "bigint" ||
        navSats <= 0n ||
        supply <= 0n ||
        floorSats < 0n ||
        cashSats < floorSats ||
        cashSats - floorSats > navSats ||
        !Number.isSafeInteger(now) ||
        now < 0
    )
        throw new RangeError("Invalid vault liquidity or clock");
    const seen = new Set<string>();
    let committed = 0n;
    const decisions: VaultDecision<T>[] = [];
    for (const order of orders) {
        const { id, shares, minimumSats, partial, expiresAt } = order;
        if (
            typeof id !== "string" ||
            !id.trim() ||
            seen.has(id) ||
            typeof shares !== "bigint" ||
            shares <= 0n ||
            typeof minimumSats !== "bigint" ||
            minimumSats < 0n ||
            typeof partial !== "boolean" ||
            !Number.isSafeInteger(expiresAt) ||
            expiresAt <= 0
        )
            throw new RangeError("Duplicate or invalid vault redemption");
        seen.add(id);
        committed += shares;
        if (committed > initial.supply) throw new Error("Vault orders exceed issued shares");
        if (now >= expiresAt) {
            decisions.push({ order, action: "refund" });
            continue;
        }
        let burnShares = shares;
        const payable = cashSats - floorSats;
        if ((shares * navSats) / supply > payable) {
            const limit = partial ? (payable * supply) / navSats : 0n;
            const gross = (limit * navSats) / supply;
            burnShares = (gross * supply + navSats - 1n) / navSats;
        }
        const payoutSats = (burnShares * navSats) / supply;
        if (payoutSats === 0n || payoutSats * shares < minimumSats * burnShares) {
            decisions.push({ order, action: "wait" });
            continue;
        }
        decisions.push({
            order,
            action: "fill",
            burnShares,
            payoutSats,
            returnShares: shares - burnShares,
        });
        navSats -= payoutSats;
        cashSats -= payoutSats;
        supply -= burnShares;
    }
    return { decisions, next: { navSats, cashSats, supply } };
}
