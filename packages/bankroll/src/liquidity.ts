import {
    quoteVaultDeposit,
    quoteVaultWithdrawal,
    validateTokenVaultFees,
    type TokenVaultFees,
} from "@arkade-os/vault";

/** Extension packet that holds an encoded {@link LiquidityOrder}. */
export const LIQUIDITY_ORDER_PACKET = 46;

const LIQUIDITY_ORDER_SIZE = 66;
export const SLOT_COUNT = 4;
export const MIN_SPLIT = 2500n;
export const MAX_NAV = 1_000_000n;
export const MAX_TREASURY = 5n * MAX_NAV;
export const MAX_SUPPLY = 1_000_000_000_000n;
const MAX_MONEY = 2_100_000_000_000_000n;
const CARRIER = 330n;

const MIN_EXPIRY = 500_000_000;
const MAX_EXPIRY = 0xffffffff;

// Byte offsets after the kind.
const PAYOUT = 1;
const AMOUNT = 33;
const MINIMUM = 39;
const EXPIRY = 45;
const NONCE = 50;

/** Bounds that the four-slot bank and liquidity contracts enforce, in sats and share units. */
export const ELASTIC_VAULT_LIMITS = Object.freeze({
    slotCount: SLOT_COUNT,
    minSplit: MIN_SPLIT,
    maxSlotNav: MAX_NAV,
    maxDepositNav: MAX_NAV,
    maxTreasury: MAX_TREASURY,
    maxSupply: MAX_SUPPLY,
    carrier: CARRIER,
});

export interface LiquidityOrder {
    kind: "deposit" | "withdraw";
    /** Explicit consent to redeem against liquid treasury cash only. */
    cashOnly?: true;
    /** Burn only the shares affordable at full pool NAV and return the balance. */
    partialFill?: true;
    payout: Uint8Array;
    amount: bigint;
    minimum: bigint;
    expires: number;
    nonce: Uint8Array;
}

export class IneligibleOrder extends RangeError {}

export function bounded(value: bigint, min: bigint, max: bigint, field: string): void {
    if (typeof value !== "bigint" || value < min || value > max)
        throw new IneligibleOrder(`Invalid liquidity order ${field}`);
}

function validate(order: LiquidityOrder): void {
    if (!order || (order.kind !== "deposit" && order.kind !== "withdraw"))
        throw new IneligibleOrder("Invalid liquidity order kind");
    if (!(order.payout instanceof Uint8Array) || order.payout.length !== 32)
        throw new IneligibleOrder("Invalid liquidity order payout");
    if (!(order.nonce instanceof Uint8Array) || order.nonce.length !== 16)
        throw new IneligibleOrder("Invalid liquidity order nonce");
    if (
        !Number.isInteger(order.expires) ||
        order.expires < MIN_EXPIRY ||
        order.expires > MAX_EXPIRY
    ) {
        throw new IneligibleOrder("Invalid liquidity order expiry");
    }
    const deposit = order.kind === "deposit";
    if (order.cashOnly !== undefined && (deposit || order.cashOnly !== true))
        throw new IneligibleOrder("Invalid cash-only liquidity order");
    if (
        order.partialFill !== undefined &&
        (deposit || order.cashOnly || order.partialFill !== true)
    )
        throw new IneligibleOrder("Invalid partial-fill liquidity order");
    bounded(order.amount, 1n, deposit ? MAX_NAV : MAX_SUPPLY, "amount");
    bounded(order.minimum, 1n, deposit ? MAX_SUPPLY : MAX_TREASURY, "minimum");
}

function writeLE(bytes: Uint8Array, from: number, to: number, value: bigint): void {
    for (let i = from; i < to; i++, value >>= 8n) bytes[i] = Number(value & 255n);
}

function readLE(bytes: Uint8Array, from: number, to: number): bigint {
    let value = 0n;
    for (let i = to - 1; i >= from; i--) value = (value << 8n) | BigInt(bytes[i]);
    return value;
}

export function encodeLiquidityOrder(order: LiquidityOrder): Uint8Array {
    validate(order);
    const bytes = new Uint8Array(LIQUIDITY_ORDER_SIZE);
    bytes[0] = order.kind === "deposit" ? 1 : order.cashOnly ? 3 : order.partialFill ? 4 : 2;
    bytes.set(order.payout, PAYOUT);
    writeLE(bytes, AMOUNT, MINIMUM, order.amount);
    writeLE(bytes, MINIMUM, EXPIRY, order.minimum);
    writeLE(bytes, EXPIRY, NONCE, BigInt(order.expires));
    bytes.set(order.nonce, NONCE);
    return bytes;
}

export function decodeLiquidityOrder(bytes: Uint8Array): LiquidityOrder {
    if (!(bytes instanceof Uint8Array) || bytes.length !== LIQUIDITY_ORDER_SIZE)
        throw new RangeError("Invalid liquidity order size");
    if (bytes[0] !== 1 && bytes[0] !== 2 && bytes[0] !== 3 && bytes[0] !== 4)
        throw new RangeError("Invalid liquidity order kind");
    const order: LiquidityOrder = {
        kind: bytes[0] === 1 ? "deposit" : "withdraw",
        ...(bytes[0] === 3 && { cashOnly: true }),
        ...(bytes[0] === 4 && { partialFill: true }),
        payout: Uint8Array.from(bytes.subarray(PAYOUT, AMOUNT)),
        amount: readLE(bytes, AMOUNT, MINIMUM),
        minimum: readLE(bytes, MINIMUM, EXPIRY),
        expires: Number(readLE(bytes, EXPIRY, NONCE)),
        nonce: Uint8Array.from(bytes.subarray(NONCE)),
    };
    validate(order);
    return order;
}

export interface LiquidityEquity {
    navSats: bigint;
    supply: bigint;
}

export interface LiquidityMember {
    value: bigint;
    shares: bigint;
}

/** Price the LP action at idle equity, before counting the stakes in the new batch. */
export function quoteLiquidityOrder(
    policy: TokenVaultFees,
    state: LiquidityEquity,
    order: LiquidityOrder,
    member: LiquidityMember,
) {
    if (order?.cashOnly) throw new Error("Cash-only exits require an elastic pool");
    if (order?.partialFill) throw new Error("Partial fills require an elastic pool");
    return priceLiquidityOrder(policy, state, order, member, "single");
}

function priceLiquidityOrder(
    policy: TokenVaultFees,
    state: LiquidityEquity,
    order: LiquidityOrder,
    member: LiquidityMember,
    mode: "single" | "elastic",
) {
    validate(order);
    const { depositFeeBps, withdrawalFeeBps } = validateTokenVaultFees(policy);
    const { navSats, supply } = state;
    const maxNav = mode === "elastic" ? MAX_TREASURY : MAX_NAV;
    bounded(navSats, 1n, maxNav, "NAV");
    bounded(supply, 1n, MAX_SUPPLY, "supply");
    bounded(member.value, CARRIER, MAX_MONEY, "input value");
    bounded(member.shares, 0n, supply, "held shares");
    if (order.kind === "deposit") {
        if (member.shares !== 0n)
            throw new IneligibleOrder("Liquidity deposit requires an input without shares");
        const memberSats = member.value - order.amount;
        bounded(memberSats, CARRIER, MAX_MONEY, "deposit change");
        const { nextNavSats, nextSupply, feeSats, mintedShares } = quoteVaultDeposit(
            navSats,
            supply,
            order.amount,
            depositFeeBps,
        );
        bounded(nextNavSats, 1n, MAX_NAV, "resulting NAV");
        bounded(nextSupply, 1n, MAX_SUPPLY, "resulting supply");
        if (mintedShares < order.minimum)
            throw new IneligibleOrder("Liquidity deposit mints fewer than the minimum shares");
        return { nextNavSats, nextSupply, feeSats, memberSats, memberShares: mintedShares };
    }

    if (mode === "single" && order.amount === supply)
        throw new Error("Full redemption requires standalone retirement");
    bounded(order.amount, 1n, member.shares, "share burn");
    const { nextNavSats, nextSupply, feeSats, payoutSats } = quoteVaultWithdrawal(
        navSats,
        supply,
        order.amount,
        withdrawalFeeBps,
    );
    if (payoutSats < order.minimum)
        throw new IneligibleOrder("Liquidity withdrawal pays fewer than the minimum sats");
    if (nextSupply > 0n) bounded(nextNavSats, 1n, maxNav, "remaining NAV");
    const memberSats = member.value + payoutSats;
    bounded(memberSats, CARRIER, MAX_MONEY, "withdrawal output");
    return {
        nextNavSats,
        nextSupply,
        feeSats,
        memberSats,
        memberShares: member.shares - order.amount,
    };
}

export interface ElasticCash {
    phase: string;
    navSats: bigint;
    activeCount?: number;
}

export function countAt(bank: ElasticCash) {
    const n = bank.activeCount;
    if (
        bank.phase !== "idle" ||
        n === undefined ||
        !Number.isInteger(n) ||
        n < 0 ||
        n > SLOT_COUNT
    ) {
        throw new Error("Invalid elastic treasury state");
    }
    bounded(bank.navSats, 1n, MAX_TREASURY, "treasury cash");
    return n;
}

export function incompatibleSeries(policy: { partialFill?: 1 }, order: LiquidityOrder) {
    if (policy.partialFill === 1 && order.cashOnly)
        return "Partial series do not support cash-only exits";
    if (policy.partialFill !== 1 && order.partialFill)
        return "Partial fills require the partial-fill series";
    return undefined;
}

/**
 * Price one funded order against treasury cash. Only an explicit partial cash-only
 * burn can leave funded slots outstanding. The payout minimum excludes the carrier.
 * Check expiry, input ownership and destination separately at transaction time.
 */
export function quoteElasticLiquidityOrder(
    policy: TokenVaultFees & { partialFill?: 1 },
    bank: ElasticCash & { supply: bigint },
    order: LiquidityOrder,
    member: LiquidityMember,
) {
    const count = countAt(bank);
    const mismatch = incompatibleSeries(policy, order);
    if (mismatch) throw new IneligibleOrder(mismatch);
    if (!order.cashOnly && count !== 0)
        throw new Error("Full-value liquidity requires all slots to be parked");
    if (order.cashOnly && order.amount >= bank.supply)
        throw new IneligibleOrder("A cash-only exit must leave shares outstanding");
    return priceLiquidityOrder(policy, bank, order, member, "elastic");
}

/** Quote the same four game inputs the fill will carry. Slot NAV excludes reserves and stakes. */
export function quoteElasticPartialFill(
    policy: TokenVaultFees,
    bank: LiquidityEquity & { activeCount?: number; phase?: string },
    slots: readonly { navSats: bigint }[],
    order: LiquidityOrder,
    member: LiquidityMember,
) {
    validate(order);
    if (!order.partialFill) throw new Error("Missing partial-fill consent");
    const count = countAt({ phase: "idle", ...bank });
    if (!count || slots.length !== SLOT_COUNT)
        throw new Error("Partial fills require four slots with active equity");
    let active = 0;
    let deployed = 0n;
    for (const slot of slots) {
        bounded(slot.navSats, 0n, MAX_NAV, "slot equity");
        if (slot.navSats) active++;
        deployed += slot.navSats;
    }
    if (active !== count) throw new Error("Active slot count disagrees with treasury");
    bounded(bank.supply, 1n, MAX_SUPPLY, "supply");
    bounded(order.amount, 1n, member.shares, "share burn");
    const totalNavSats = bank.navSats + deployed;
    let burnShares = order.amount;
    if ((burnShares * totalNavSats) / bank.supply >= bank.navSats) {
        // Find the greatest affordable gross, then burn the fewest units that realize it.
        const limit = (bank.navSats * bank.supply - 1n) / totalNavSats;
        const gross = (limit * totalNavSats) / bank.supply;
        burnShares = (gross * bank.supply + totalNavSats - 1n) / totalNavSats;
    }
    if (!burnShares) throw new IneligibleOrder("Insufficient treasury cash for a partial fill");
    const minimum = (order.minimum * burnShares + order.amount - 1n) / order.amount;
    const fill = priceLiquidityOrder(
        policy,
        { navSats: totalNavSats, supply: bank.supply },
        { ...order, amount: burnShares, minimum },
        member,
        "elastic",
    );
    return { ...fill, nextNavSats: fill.nextNavSats - deployed, burnShares, totalNavSats };
}
