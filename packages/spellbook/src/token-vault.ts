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
    if (typeof navSats !== "bigint" || typeof supply !== "bigint" || navSats <= 0n || supply <= 0n)
        throw new Error("An active vault requires positive NAV and share supply");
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

/** Estimate separate lot redemptions in order at the supplied NAV, excluding pending stakes. */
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

export interface IndexedVaultOutput {
    txid: string;
    value: number;
    arkTxId?: string;
    settledBy?: string;
    isPreconfirmed?: boolean;
    commitmentTxIds?: readonly string[];
}

const isTransactionId = (id: unknown): id is string =>
    typeof id === "string" && /^[0-9a-f]{64}$/.test(id);
const isOptionalLink = (id: unknown) => id === undefined || id === "" || isTransactionId(id);
const renewalKey = (commitment: string, value: number) => `${commitment}:${value}`;

/** Order indexed control outputs from bootstrap through the requested head. */
export function traceVaultLineage<T extends IndexedVaultOutput>(
    coins: readonly T[],
    seed: string,
    head: string,
): T[] {
    if (!isTransactionId(seed) || !isTransactionId(head))
        throw new Error("Invalid vault lineage endpoints");

    const outputs = new Map<string, T>();
    const renewals = new Map<string, Set<T>>();
    for (const coin of coins) {
        if (
            !coin ||
            !isTransactionId(coin.txid) ||
            !Number.isSafeInteger(coin.value) ||
            coin.value <= 0 ||
            !isOptionalLink(coin.arkTxId) ||
            !isOptionalLink(coin.settledBy) ||
            (coin.isPreconfirmed !== undefined && typeof coin.isPreconfirmed !== "boolean") ||
            (coin.commitmentTxIds !== undefined &&
                (!Array.isArray(coin.commitmentTxIds) ||
                    !coin.commitmentTxIds.every(isTransactionId)))
        )
            throw new Error("Malformed vault lineage output");
        if (outputs.has(coin.txid)) throw new Error("Duplicate vault lineage output");
        outputs.set(coin.txid, coin);
        if (!coin.isPreconfirmed) {
            for (const commitment of coin.commitmentTxIds ?? []) {
                const key = renewalKey(commitment, coin.value);
                const candidates = renewals.get(key) ?? new Set<T>();
                candidates.add(coin);
                renewals.set(key, candidates);
            }
        }
    }

    const chain: T[] = [];
    const seen = new Set<string>();
    let current = outputs.get(seed);
    while (current) {
        if (seen.has(current.txid)) throw new Error("Circular vault lineage");
        seen.add(current.txid);
        chain.push(current);
        if (current.txid === head) return chain;
        if (!current.isPreconfirmed) {
            for (const commitment of current.commitmentTxIds ?? [])
                renewals.get(renewalKey(commitment, current.value))?.delete(current);
        }
        if (current.arkTxId) {
            current = outputs.get(current.arkTxId);
        } else if (current.settledBy) {
            const candidates = renewals.get(renewalKey(current.settledBy, current.value));
            if (candidates?.size === 0) throw new Error("Circular vault lineage");
            if (candidates && candidates.size > 1) throw new Error("Ambiguous vault renewal");
            current = candidates?.values().next().value;
        } else break;
    }
    throw new Error("Incomplete vault lineage");
}

function incomingLink(previous: IndexedVaultOutput | undefined, current: IndexedVaultOutput) {
    if (!previous) return "seed";
    if (previous.arkTxId) return previous.arkTxId === current.txid ? "spend" : undefined;
    const batch = previous.settledBy;
    if (
        isTransactionId(batch) &&
        previous.value === current.value &&
        !current.isPreconfirmed &&
        Array.isArray(current.commitmentTxIds) &&
        current.commitmentTxIds.includes(batch)
    ) {
        return batch;
    }
    return undefined;
}

/** Pin an already verified, ordered lineage for comparison with a freshly traced chain. */
export function pinVaultLineage(chain: readonly IndexedVaultOutput[]) {
    if (!chain.length) throw new Error("Empty vault lineage");
    const seen = new Set<string>();
    const pinned = Array.from(chain, (coin, i) => {
        const { txid, value } = coin;
        const link = incomingLink(chain[i - 1], coin);
        if (
            !link ||
            seen.has(txid) ||
            !isTransactionId(txid) ||
            !Number.isSafeInteger(value) ||
            value <= 0
        ) {
            throw new Error("Invalid vault lineage prefix");
        }
        seen.add(txid);
        return { txid, value, link };
    });
    return Object.freeze({
        version: 1 as const,
        headTxid: pinned[pinned.length - 1].txid,
        matchesPrefix(next: readonly IndexedVaultOutput[]): boolean {
            return (
                next.length >= pinned.length &&
                pinned.every(({ txid, value, link }, i) => {
                    const coin = next[i];
                    return (
                        coin?.txid === txid &&
                        coin.value === value &&
                        incomingLink(next[i - 1], coin) === link
                    );
                })
            );
        },
    });
}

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
        assertPosition(navSats, supply);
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
