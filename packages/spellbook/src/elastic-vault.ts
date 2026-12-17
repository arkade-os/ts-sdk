import {
    quoteVaultDeposit,
    quoteVaultWithdrawal,
    validateTokenVaultFees,
    type TokenVaultFees,
} from "./token-vault";

export * from "./elastic-history";

export const LIQUIDITY_ORDER_PACKET = 46;
export const LIQUIDITY_ORDER_SIZE = 66;

const SLOT_COUNT = 4;
const MIN_SPLIT = 2500n;
const MAX_NAV = 1_000_000n;
const MAX_TREASURY = 5n * MAX_NAV;
const MAX_SUPPLY = 1_000_000_000_000n;
const MAX_MONEY = 2_100_000_000_000_000n;
const CARRIER = 330n;
/** Fixed bounds enforced by the four-slot ElasticBank and ElasticLiquidity spells. */
export const ELASTIC_VAULT_LIMITS = Object.freeze({
    slotCount: SLOT_COUNT,
    minSplit: MIN_SPLIT,
    maxSlotNav: MAX_NAV,
    maxDepositNav: MAX_NAV,
    maxTreasury: MAX_TREASURY,
    maxSupply: MAX_SUPPLY,
    carrier: CARRIER,
});
const MIN_EXPIRY = 500_000_000;
const MAX_EXPIRY = 0xffffffff;
const PAYOUT = 1;
const AMOUNT = 33;
const MINIMUM = 39;
const EXPIRY = 45;
const NONCE = 50;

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

class IneligibleOrder extends RangeError {}

function bounded(value: bigint, min: bigint, max: bigint, field: string): void {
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

function countAt(bank: ElasticCash) {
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

function incompatibleSeries(policy: { partialFill?: 1 }, order: LiquidityOrder) {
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

/** Split only into a parked slot. A zero target returns its entire idle equity. */
export function quoteElasticScale(
    bank: ElasticCash,
    slot: Pick<ElasticCash, "phase" | "navSats">,
    amount: bigint,
) {
    const count = countAt(bank);
    if (slot.phase !== "idle") throw new Error("A pending slot cannot be resized");
    bounded(slot.navSats, 0n, MAX_NAV, "slot equity");
    const opening = amount !== 0n;
    if (opening) {
        if (slot.navSats !== 0n || count === SLOT_COUNT)
            throw new Error("A split requires a parked slot");
        bounded(amount, MIN_SPLIT, MAX_NAV, "split amount");
        if (amount > bank.navSats / 2n)
            throw new Error("A split can use at most half the treasury cash");
    } else if (!slot.navSats || count === 0) throw new Error("A merge requires an active slot");
    const activeCount = count + (opening ? 1 : -1);
    const bankNav = bank.navSats + slot.navSats - amount;
    // Even if all open slots reach their cap, they must still fit on return.
    if (bankNav + BigInt(activeCount) * MAX_NAV > MAX_TREASURY)
        throw new Error("Insufficient treasury headroom");
    return { bankNav, slotNav: amount, activeCount };
}

export interface ElasticSlot {
    phase: string;
    navSats: bigint;
    /** The caller checked the current head, including its spend and renewal window. */
    ready: boolean;
}

export type ElasticPlan<T> =
    | { action: "wait"; reason: "inconsistent" | "stable" | "busy" | "insufficient" }
    | { action: "fill"; order: T }
    | { action: "scale"; lane: number; amount: bigint; draining: boolean };

export interface ElasticQueue<T extends { order: LiquidityOrder }> {
    fees: TokenVaultFees & { partialFill?: 1 };
    /** In priority order. Return undefined from member for an ineligible request. */
    orders: readonly T[];
    member: (request: T) => LiquidityMember | undefined;
}

/**
 * Plan one spend. Re-read the heads and plan again after each transaction.
 * The queue supplies verified funded orders. Price each request at the projected
 * cash balance after movable slots merge. A partial withdrawal first uses the
 * current heads and only requests one idle merge if cash cannot cover a fill.
 * This projection is for scheduling only. Revalidate the chosen order on the
 * actual treasury input before filling it. Slot indexes are zero-based.
 */
export function planElasticVault<T extends { order: LiquidityOrder } = never>(
    bank: ElasticCash & { supply: bigint },
    slots: readonly (ElasticSlot | undefined)[],
    targets: readonly boolean[],
    queue?: ElasticQueue<T>,
): ElasticPlan<T> {
    const count = countAt(bank);
    bounded(bank.supply, 1n, MAX_SUPPLY, "supply");
    if (slots.length !== SLOT_COUNT || targets.length !== SLOT_COUNT)
        throw new RangeError("Expected four slots and four capacity targets");
    const movable: number[] = [];
    const parked: number[] = [];
    let free = bank.navSats,
        funded = 0,
        missing = 0,
        ready = 0;
    let matches = true;
    for (let lane = 0; lane < SLOT_COUNT; lane++) {
        if (typeof targets[lane] !== "boolean") throw new TypeError("Invalid capacity target");
        const slot = slots[lane];
        if (!slot) {
            matches = false;
            missing++;
            continue;
        }
        bounded(slot.navSats, 0n, MAX_NAV, "slot equity");
        if (Boolean(slot.navSats) !== targets[lane]) matches = false;
        if (slot.navSats) funded++;
        if (slot.ready !== true || slot.phase !== "idle") continue;
        ready++;
        if (slot.navSats) {
            free += slot.navSats;
            movable.push(lane);
        } else if (targets[lane]) parked.push(lane);
    }
    // Reads racing a split/merge can describe different treasury generations.
    if (funded > count || funded + missing < count || free > MAX_TREASURY)
        return { action: "wait", reason: "inconsistent" };
    const projected = { ...bank, navSats: free, activeCount: count - movable.length };
    if (queue) validateTokenVaultFees(queue.fees);
    let refillLane: number | undefined;
    const order = queue?.orders.find((request) => {
        const terms = request.order;
        if (incompatibleSeries(queue.fees, terms)) return false;
        if (terms.partialFill && count) {
            const member = queue.member(request);
            if (!member) return false;
            const carry = slots.every((s): s is ElasticSlot => !!s?.ready);
            if (carry) {
                try {
                    quoteElasticPartialFill(queue.fees, bank, slots, terms, member);
                    return true;
                } catch (error) {
                    if (!(error instanceof IneligibleOrder)) throw error;
                }
            }
            for (const lane of movable) {
                const refill = {
                    ...bank,
                    navSats: bank.navSats + slots[lane]!.navSats,
                    activeCount: count - 1,
                };
                try {
                    if (refill.activeCount) {
                        if (!carry) continue;
                        const next = slots.map((s, i) => (i === lane ? { navSats: 0n } : s));
                        quoteElasticPartialFill(queue.fees, refill, next, terms, member);
                    } else {
                        if (terms.amount === bank.supply && ready !== SLOT_COUNT) continue;
                        quoteElasticLiquidityOrder(queue.fees, refill, terms, member);
                    }
                    refillLane = lane;
                    return true;
                } catch (error) {
                    if (!(error instanceof IneligibleOrder)) throw error;
                }
            }
            return false;
        }
        if (projected.activeCount && !terms.cashOnly) return false;
        // Retirement needs every control input, even those parked before this order.
        if (terms.kind === "withdraw" && terms.amount === bank.supply && ready !== SLOT_COUNT)
            return false;
        const member = queue.member(request);
        if (!member) return false;
        try {
            quoteElasticLiquidityOrder(queue.fees, projected, terms, member);
            return true;
        } catch (error) {
            if (!(error instanceof IneligibleOrder)) throw error;
            return false;
        }
    });
    if (refillLane !== undefined)
        return { action: "scale", lane: refillLane, amount: 0n, draining: true };
    if (order !== undefined && (!movable.length || order.order.partialFill))
        return { action: "fill", order };
    const closing = movable.find((lane) => order !== undefined || !targets[lane]);
    if (closing !== undefined)
        return { action: "scale", lane: closing, amount: 0n, draining: order !== undefined };
    if (!parked.length || count === SLOT_COUNT)
        return { action: "wait", reason: matches ? "stable" : "busy" };
    // Retain a treasury portion and enough headroom to merge even at every slot's cap.
    const portion = bank.navSats / BigInt(parked.length + 1);
    const minimum = bank.navSats + BigInt(count + 1) * MAX_NAV - MAX_TREASURY;
    let amount = portion > MAX_NAV ? MAX_NAV : portion;
    if (amount < MIN_SPLIT) amount = MIN_SPLIT;
    if (amount < minimum) amount = minimum;
    if (amount > MAX_NAV || amount > bank.navSats / 2n)
        return { action: "wait", reason: "insufficient" };
    return { action: "scale", lane: parked[0], amount, draining: false };
}
