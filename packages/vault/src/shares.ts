const MAX_FEE_BPS = 1000;
const BPS = 10_000n;

export function unsigned(value: bigint, field: string) {
    if (typeof value !== "bigint" || value < 0n) throw new Error(`Invalid vault ${field}`);
}

/** Preserve a signed deficit while valuing residual holders at no less than zero. */
export function vaultBalance(backing: bigint, liabilities: bigint) {
    unsigned(backing, "backing");
    unsigned(liabilities, "liabilities");
    const equity = backing - liabilities;
    return { equity, residual: equity > 0n ? equity : 0n, shortfall: equity < 0n ? -equity : 0n };
}

/** Floor only once. Zero residual value is valid even for a nonempty claim. */
export function vaultProRata(total: bigint, units: bigint, supply: bigint): bigint {
    unsigned(total, "value");
    unsigned(units, "units");
    unsigned(supply, "supply");
    if (!supply || units > supply) throw new Error("Vault units exceed available supply");
    return (total * units) / supply;
}

/** Whole basis points, at most 1,000 each. Both fees stay in the vault. */
export interface TokenVaultFees {
    depositFeeBps: number;
    withdrawalFeeBps: number;
}

function assertFeeBps(bps: number): void {
    if (!Number.isInteger(bps) || bps < 0 || bps > MAX_FEE_BPS) {
        throw new Error("Vault fee must be between 0 and 1,000 whole basis points");
    }
}

/** Validate and copy the fees pinned by the vault constructor. */
export function validateTokenVaultFees(fees: TokenVaultFees): TokenVaultFees {
    if (!fees || typeof fees !== "object") throw new Error("Vault fee policy is missing");
    assertFeeBps(fees.depositFeeBps);
    assertFeeBps(fees.withdrawalFeeBps);
    return { depositFeeBps: fees.depositFeeBps, withdrawalFeeBps: fees.withdrawalFeeBps };
}

function assertPosition(navSats: bigint, supply: bigint): void {
    if (typeof navSats !== "bigint" || typeof supply !== "bigint" || navSats <= 0n || supply <= 0n)
        throw new Error("An active vault requires positive NAV and share supply");
}

function fee(amountSats: bigint, bps: number): bigint {
    assertFeeBps(bps);
    return (amountSats * BigInt(bps) + BPS - 1n) / BPS;
}

/**
 * Quote a deposit using vault NAV in sats, excluding the control token's carrier.
 * The fee rounds up and the share mint rounds down. The contract still checks capacity,
 * input funding, and the subscriber's minimum share amount.
 */
export function quoteVaultDeposit(
    navSats: bigint,
    supply: bigint,
    depositSats: bigint,
    depositFeeBps = 0,
) {
    assertPosition(navSats, supply);
    if (depositSats <= 0n) throw new Error("Vault deposit must be positive");
    const feeSats = fee(depositSats, depositFeeBps);
    const mintedShares = ((depositSats - feeSats) * supply) / navSats;
    return {
        feeSats,
        mintedShares,
        nextSupply: supply + mintedShares,
        nextNavSats: navSats + depositSats,
    };
}

/**
 * Quote a share burn against vault NAV in sats, excluding the control token's carrier.
 * The gross value rounds down and the fee rounds up. The last burn pays the entire NAV.
 * A partial burn can round to a zero payout. Check the contract's redemption bounds.
 */
export function quoteVaultWithdrawal(
    navSats: bigint,
    supply: bigint,
    burnShares: bigint,
    withdrawalFeeBps = 0,
) {
    assertPosition(navSats, supply);
    if (burnShares < 0n || burnShares > supply)
        throw new Error("Vault share burn exceeds the outstanding supply");
    const grossSats = (burnShares * navSats) / supply;
    const configuredFee = fee(grossSats, withdrawalFeeBps);
    const feeSats = burnShares === supply ? 0n : configuredFee;
    const payoutSats = grossSats - feeSats;
    return {
        feeSats,
        grossSats,
        payoutSats,
        nextSupply: supply - burnShares,
        nextNavSats: navSats - payoutSats,
    };
}

/**
 * Estimate what a holder gets for burning each lot in order at the supplied NAV, which excludes
 * pending stakes. If a lot rounds down to nothing, the fee, payout and profit are undefined. The
 * cost and profit are undefined too if any lot has no `costSats`.
 */
export function quoteVaultPosition(
    navSats: bigint,
    supply: bigint,
    lots: readonly { shares: bigint; costSats?: bigint }[],
    withdrawalFeeBps = 0,
) {
    assertPosition(navSats, supply);
    assertFeeBps(withdrawalFeeBps);
    let shares = 0n;
    let costSats: bigint | undefined = 0n;
    for (const lot of lots) {
        if (!lot || typeof lot.shares !== "bigint" || lot.shares <= 0n)
            throw new Error("Vault lot requires positive shares");
        shares += lot.shares;
        const cost = lot.costSats;
        if (cost !== undefined && (typeof cost !== "bigint" || cost < 0n))
            throw new Error("Vault lot cost must be nonnegative bigint sats");
        costSats = cost === undefined || costSats === undefined ? undefined : costSats + cost;
    }
    if (shares > supply) throw new Error("Vault lots exceed the outstanding supply");

    let remainingNav = navSats;
    let remainingSupply = supply;
    let feeSats: bigint | undefined = 0n;
    let payoutSats: bigint | undefined = 0n;
    for (const lot of lots) {
        const quote = quoteVaultWithdrawal(
            remainingNav,
            remainingSupply,
            lot.shares,
            withdrawalFeeBps,
        );
        if (quote.payoutSats === 0n) {
            feeSats = undefined;
            payoutSats = undefined;
            break;
        }
        feeSats += quote.feeSats;
        payoutSats += quote.payoutSats;
        remainingNav = quote.nextNavSats;
        remainingSupply = quote.nextSupply;
    }
    return {
        shares,
        ownershipPpm: (shares * 1_000_000n) / supply,
        grossSats: (shares * navSats) / supply,
        feeSats,
        payoutSats,
        costSats,
        pnlSats:
            payoutSats === undefined || costSats === undefined ? undefined : payoutSats - costSats,
    };
}

/**
 * Compare the equity per display share of two verified vault positions.
 * Pass positive NAV excluding the control carrier and unsettled stakes. Prices are in
 * millionths of a sat. The signed change is in parts per million of the opening price.
 * Values truncate toward zero. Direction reflects the exact change before rounding.
 */
export function vaultSharePerformance(
    opening: { navSats: bigint; supply: bigint },
    current: { navSats: bigint; supply: bigint },
    unitsPerShare: bigint,
) {
    assertPosition(opening?.navSats, opening?.supply);
    assertPosition(current?.navSats, current?.supply);
    if (typeof unitsPerShare !== "bigint" || unitsPerShare <= 0n)
        throw new Error("A display share requires a positive number of units");

    const million = 1_000_000n;
    const openingValue = opening.navSats * current.supply;
    const difference = current.navSats * opening.supply - openingValue;
    const direction: -1 | 0 | 1 = difference < 0n ? -1 : difference > 0n ? 1 : 0;
    return {
        openingMicrosats: (opening.navSats * unitsPerShare * million) / opening.supply,
        currentMicrosats: (current.navSats * unitsPerShare * million) / current.supply,
        changePpm: (difference * million) / openingValue,
        direction,
    };
}
