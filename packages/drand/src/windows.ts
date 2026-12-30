import { checkedTime, futureRound, timeOfRound, type DrandChain } from "./chain";

/**
 * The first round due strictly after `nowMs + leadMs`, and what to require of a coin that funds
 * it: the coin must not expire before `minExpiryMs`, which is `minLifetimeSeconds` after the round
 * is due. `expires` is when the round is due, in Unix seconds.
 */
export function drandFundingWindow(
    chain: DrandChain,
    nowMs: number,
    policy: { leadMs: number; minLifetimeSeconds: number },
): { round: number; expires: number; minExpiryMs: number } {
    const after = checkedTime(nowMs) + checkedTime(policy.leadMs);
    const round = futureRound(chain, Math.floor(after / 1000), 0);
    const expires = timeOfRound(chain, round);
    const minExpiryMs = checkedTime((expires + checkedTime(policy.minLifetimeSeconds)) * 1000);
    return { round, expires, minExpiryMs };
}

/**
 * When to admit an order that settles on `round`: from `maxLeadMs` until `minLeadMs` before the
 * round is due. The opening instant is inclusive and the cutoff is exclusive.
 */
export function drandAdmissionWindow(
    chain: DrandChain,
    round: number,
    nowMs: number,
    policy: { minLeadMs: number; maxLeadMs: number },
): { expires: number; opensAtMs: number; closesAtMs: number; open: boolean } {
    const expires = timeOfRound(chain, round);
    const opensAtMs = expires * 1000 - checkedTime(policy.maxLeadMs);
    const closesAtMs = expires * 1000 - checkedTime(policy.minLeadMs);
    if (opensAtMs >= closesAtMs) throw new RangeError("Empty drand admission window");
    const open = checkedTime(nowMs) >= opensAtMs && nowMs < closesAtMs;
    return { expires, opensAtMs, closesAtMs, open };
}
