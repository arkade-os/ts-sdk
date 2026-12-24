import { quoteVaultWithdrawal, unsigned } from "./shares";

/**
 * Quote a burn at a NAV that may be attested, paid from a separate reserve. Never silently
 * substitute the available reserve for NAV. `floorSats` stays in the reserve, such as the
 * operator's dust limit for its continuation.
 */
export function quoteReserveRedemption(order: {
    navSats: bigint;
    supply: bigint;
    burnShares: bigint;
    cashSats: bigint;
    windowOpen: boolean;
    minimumSats?: bigint;
    floorSats?: bigint;
}) {
    const {
        navSats,
        supply,
        burnShares,
        cashSats,
        windowOpen,
        minimumSats = 0n,
        floorSats = 0n,
    } = order;
    if (windowOpen !== true) throw new Error("Vault redemption window closed");
    unsigned(cashSats, "reserve");
    unsigned(burnShares, "burn");
    unsigned(minimumSats, "minimum");
    unsigned(floorSats, "floor");
    const quote = quoteVaultWithdrawal(navSats, supply, burnShares);
    if (!quote.payoutSats || quote.payoutSats < minimumSats)
        throw new Error("Vault payout below minimum");
    if (quote.payoutSats + floorSats > cashSats) throw new Error("Vault reserve short");
    return { ...quote, nextCashSats: cashSats - quote.payoutSats };
}

/** A verified, prefunded request. Bind `id` to its outpoint and owner. */
export interface VaultRedemption {
    readonly id: string;
    readonly shares: bigint;
    /** Minimum for the entire order, prorated upward for a partial fill. */
    readonly minimumSats: bigint;
    readonly partial: boolean;
    /** Unix seconds. */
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
 * Plan one ordered batch for a fee-free vault whose cash can be smaller than its NAV. Each fill is
 * priced against the state the previous one leaves. A partial fill takes the shares whose exact
 * value the cash covers, burns the fewest that pay the same whole sats and returns the rest to
 * their owner. An expired order is refunded, and one that cannot reach its minimum waits without
 * blocking later orders. `now` is Unix seconds. `floorSats` stays in the cash output, as in
 * `quoteReserveRedemption`, and NAV excludes it.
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
