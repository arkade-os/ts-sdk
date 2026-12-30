import {
    quoteVaultDeposit,
    quoteVaultWithdrawal,
    validateTokenVaultFees,
    type TokenVaultFees,
} from "@arkade-os/vault";

/** One vault output. NAV excludes the control's carrier and the stakes of a funded batch. */
export interface TokenVaultActivityState {
    navSats: bigint;
    supply: bigint;
    lockedStakeSats: bigint;
}

export interface TokenVaultActivityEvent {
    index: number;
    kind: "seed" | "deposit" | "withdrawal" | "admission" | "settlement" | "renewal";
    /** Settlement uses the signed change in pool equity. A pool loss is negative. */
    amountSats: bigint;
    feeSats: bigint;
    /** A liquidity event carries newly locked stakes if it also admitted a batch. */
    stakeSats: bigint;
    payoutSats: bigint;
}

export interface TokenVaultActivityOptions {
    /** Enable only for a verified vault whose contract supports atomic liquidity and admission. */
    atomicLiquidity?: boolean;
}

function activityEvent(
    index: number,
    previous: TokenVaultActivityState,
    next: TokenVaultActivityState,
    fees: TokenVaultFees,
    atomicLiquidity: boolean,
): TokenVaultActivityEvent {
    const navChange = next.navSats - previous.navSats;
    const supplyChange = next.supply - previous.supply;
    const before = previous.lockedStakeSats;
    const after = next.lockedStakeSats;
    const event = { index, amountSats: 0n, feeSats: 0n, stakeSats: 0n, payoutSats: 0n };
    if (navChange === 0n && supplyChange === 0n && before === after)
        return { ...event, kind: "renewal" };
    if (supplyChange === 0n) {
        if (before === 0n && after > 0n && navChange === 0n)
            return { ...event, kind: "admission", amountSats: after, stakeSats: after };
        if (before > 0n && after === 0n && navChange <= before)
            return {
                ...event,
                kind: "settlement",
                amountSats: navChange,
                stakeSats: before,
                payoutSats: before - navChange,
            };
    } else if (before === 0n && (after === 0n || atomicLiquidity)) {
        if (supplyChange > 0n && navChange > 0n) {
            const quote = quoteVaultDeposit(
                previous.navSats,
                previous.supply,
                navChange,
                fees.depositFeeBps,
            );
            if (quote.nextSupply === next.supply)
                return {
                    ...event,
                    kind: "deposit",
                    amountSats: navChange,
                    feeSats: quote.feeSats,
                    stakeSats: after,
                };
        }
        if (supplyChange < 0n && navChange < 0n) {
            const quote = quoteVaultWithdrawal(
                previous.navSats,
                previous.supply,
                -supplyChange,
                fees.withdrawalFeeBps,
            );
            if (quote.nextNavSats === next.navSats)
                return {
                    ...event,
                    kind: "withdrawal",
                    amountSats: quote.payoutSats,
                    feeSats: quote.feeSats,
                    stakeSats: after,
                };
        }
    }
    throw new Error(`Invalid vault activity transition at index ${index}`);
}

/**
 * Reconcile a sequence of verified vault positions, one event per position.
 * A mixed admission reports the cash flow as its liquidity event and the new
 * locked stake separately. Stakes and payouts contribute to P&L at settlement.
 */
export function summarizeVaultActivity(
    states: readonly TokenVaultActivityState[],
    fees: TokenVaultFees,
    options: TokenVaultActivityOptions = {},
) {
    const policy = validateTokenVaultFees(fees);
    const first = states[0];
    if (!first || first.lockedStakeSats !== 0n)
        throw new Error("Vault activity must begin at an idle bootstrap");
    for (const { navSats, supply, lockedStakeSats } of states) {
        if (
            typeof navSats !== "bigint" ||
            typeof supply !== "bigint" ||
            typeof lockedStakeSats !== "bigint" ||
            lockedStakeSats < 0n
        )
            throw new Error("Invalid vault activity state");
        if (navSats <= 0n || supply <= 0n)
            throw new Error("An active vault requires positive NAV and share supply");
    }
    const initialSats = first.navSats;
    const events: TokenVaultActivityEvent[] = [
        {
            index: 0,
            kind: "seed",
            amountSats: initialSats,
            feeSats: 0n,
            stakeSats: 0n,
            payoutSats: 0n,
        },
    ];
    let depositsSats = 0n,
        withdrawalsSats = 0n,
        feesSats = 0n,
        stakedSats = 0n,
        paidSats = 0n;
    for (let index = 1; index < states.length; index++) {
        const event = activityEvent(
            index,
            states[index - 1],
            states[index],
            policy,
            options.atomicLiquidity === true,
        );
        events.push(event);
        feesSats += event.feeSats;
        if (event.kind === "deposit") depositsSats += event.amountSats;
        if (event.kind === "withdrawal") withdrawalsSats += event.amountSats;
        if (event.kind === "settlement") {
            stakedSats += event.stakeSats;
            paidSats += event.payoutSats;
        }
    }
    return {
        initialSats,
        depositsSats,
        withdrawalsSats,
        feesSats,
        stakedSats,
        paidSats,
        gamePnlSats: stakedSats - paidSats,
        lockedStakeSats: states[states.length - 1].lockedStakeSats,
        events,
    };
}

export type TokenVaultActivityTotals = Omit<ReturnType<typeof summarizeVaultActivity>, "events">;

/**
 * Check a remote summary against the NAV of the same active vault output.
 * The caller must match the output identity and check the history separately.
 * Fees already affect cash flows. Pending stakes do not contribute to profits.
 */
export function assertVaultActivityTotals(totals: TokenVaultActivityTotals, navSats: bigint): void {
    const { initialSats, depositsSats, withdrawalsSats, stakedSats, paidSats, gamePnlSats } =
        totals;
    if (
        [
            initialSats,
            depositsSats,
            withdrawalsSats,
            stakedSats,
            paidSats,
            totals.feesSats,
            totals.lockedStakeSats,
            navSats,
        ].some((amount) => typeof amount !== "bigint" || amount < 0n) ||
        initialSats === 0n ||
        navSats === 0n
    )
        throw new Error("Invalid vault activity amounts");
    if (gamePnlSats !== stakedSats - paidSats || (stakedSats === 0n && paidSats > 0n))
        throw new Error("Vault profit does not match settled stakes and payouts");
    if (initialSats + depositsSats - withdrawalsSats + gamePnlSats !== navSats)
        throw new Error("Vault activity does not match current equity");
}
