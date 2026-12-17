/**
 * Pure vault accounting in caller-selected base units. No wallet, signer, price
 * feed or indexer is implicit. Validate committed terms and asset identity first.
 */
import { quoteVaultWithdrawal } from "./token-vault";

export {
    quoteVaultDeposit,
    quoteVaultWithdrawal,
    traceVaultLineage,
    pinVaultLineage,
} from "./token-vault";
export * from "./vault-transition";
export * from "./vault-queue";

function unsigned(value: bigint, field: string) {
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

/** Bounded mode allows independent token burns. Redemption still needs a matched counter burn. */
export function assertVaultSupply({
    issued,
    accounted,
    mode,
}: {
    issued: bigint;
    accounted: bigint;
    mode: "exact" | "bounded";
}): void {
    unsigned(issued, "issued supply");
    unsigned(accounted, "accounted supply");
    if (mode === "exact" ? issued !== accounted : mode !== "bounded" || issued > accounted)
        throw new Error("Vault supply disagrees with accounting");
}

/** Supply must be checked against the trusted asset ID and issuance record by the adapter. */
export function assertVaultControl({ supply, held }: { supply: bigint; held: bigint }): void {
    if (supply !== 1n || held !== 1n) throw new Error("Missing or non-singleton vault control");
}

/**
 * The valuation may be attested. Never silently substitute the available reserve for NAV.
 * `floorSats` stays in the reserve, such as the operator's dust limit for its continuation.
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
