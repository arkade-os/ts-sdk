/** Vault fees charged in whole basis points. Both fees stay in the vault. */
export interface TokenVaultFees {
    depositFeeBps: number;
    withdrawalFeeBps: number;
}

export const MAX_TOKEN_VAULT_FEE_BPS = 1000;
const BPS = 10_000n;

function assertFeeBps(bps: number): void {
    if (!Number.isInteger(bps) || bps < 0 || bps > MAX_TOKEN_VAULT_FEE_BPS) {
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
    if (navSats <= 0n || supply <= 0n)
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
