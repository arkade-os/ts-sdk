import type { LiquidityOrder } from "../../src";

export const bank = { phase: "idle", supply: 100_000n, navSats: 100_000n, activeCount: 0 };
export const policy = { depositFeeBps: 50, withdrawalFeeBps: 75 };
export const partialPolicy = { ...policy, partialFill: 1 as const };
export const member = { shares: 100_000n, value: 330n };
export const parked = { phase: "idle", navSats: 0n, ready: true };
export const targets = [true, true, true, true];
export const exit: LiquidityOrder = {
    kind: "withdraw",
    amount: 10_000n,
    minimum: 7_940n,
    expires: 1_800_000_000,
    payout: new Uint8Array(32).fill(1),
    nonce: new Uint8Array(16).fill(2),
};

/** A pool with four games, the last one waiting for its draw, and a consenting withdrawal. */
export const cash = { ...bank, navSats: 20_000n, activeCount: 4 };
export const slots = targets.map((_, i) => ({
    phase: i === 3 ? "funded" : "idle",
    navSats: 20_000n,
    lockedStakeSats: i === 3 ? 500n : 0n,
}));
export const request = { ...exit, partialFill: true as const, minimum: 9_925n };
