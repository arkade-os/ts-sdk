import { validateTokenVaultFees, type TokenVaultFees } from "@arkade-os/vault";
import {
    bounded,
    countAt,
    incompatibleSeries,
    IneligibleOrder,
    MAX_NAV,
    MAX_SUPPLY,
    MAX_TREASURY,
    MIN_SPLIT,
    quoteElasticLiquidityOrder,
    quoteElasticPartialFill,
    SLOT_COUNT,
    type ElasticCash,
    type LiquidityMember,
    type LiquidityOrder,
} from "./liquidity";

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
 * current heads and requests one idle merge at a time if more cash is needed.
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
            const refills: number[][] = [[]];
            for (const lane of movable) {
                refills.push(...refills.map((lanes) => [...lanes, lane]));
            }
            refills.sort((a, b) => a.length - b.length);
            for (const lanes of refills.slice(1)) {
                const refill = {
                    ...bank,
                    navSats: lanes.reduce(
                        (cash, lane) => cash + slots[lane]!.navSats,
                        bank.navSats,
                    ),
                    activeCount: count - lanes.length,
                };
                try {
                    if (refill.activeCount) {
                        if (!carry) continue;
                        const next = slots.map((s, i) => (lanes.includes(i) ? { navSats: 0n } : s));
                        quoteElasticPartialFill(queue.fees, refill, next, terms, member);
                    } else {
                        if (terms.amount === bank.supply && ready !== SLOT_COUNT) continue;
                        quoteElasticLiquidityOrder(queue.fees, refill, terms, member);
                    }
                    refillLane = lanes[0];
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
