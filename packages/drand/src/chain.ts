/** A drand network. Its chain hash commits to the genesis, the period and the group key. */
export interface DrandChain {
    /** Tells chains apart. Do not compare the objects: `import` and `require` load separate ones. */
    readonly chainHash: string;
    /** Unix seconds of round 1. */
    readonly genesis: number;
    /** Seconds between rounds. */
    readonly period: number;
    readonly signatureBytes: number;
}

export const QUICKNET: DrandChain = {
    chainHash: "52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971",
    genesis: 1692803367,
    period: 3,
    signatureBytes: 48,
};

/** Signs on BN254, which is no longer secure. For test funds only. */
export const EVMNET: DrandChain = {
    chainHash: "04f1e9062b8a81f848fded9c12306733282b2727ecced50032187751166ec8c3",
    genesis: 1727521075,
    period: 3,
    signatureBytes: 64,
};

// The Spellbook's drand libraries accept no later round.
const MAX_ROUND = 0x7fff_ffff;

export function isRound(round: number): boolean {
    return Number.isInteger(round) && round >= 1 && round <= MAX_ROUND;
}

export function checkedRound(round: number): number {
    if (!isRound(round)) throw new RangeError("Invalid drand round");
    return round;
}

export function checkedTime(value: number): number {
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError("Invalid drand time");
    return value;
}

/** Unix seconds at which `round` is due. */
export function timeOfRound(chain: DrandChain, round: number): number {
    return chain.genesis + (checkedRound(round) - 1) * chain.period;
}

/** The last round due by `unixSeconds`, or 0 before the first one. */
export function roundAt(chain: DrandChain, unixSeconds: number): number {
    const elapsed = checkedTime(unixSeconds) - chain.genesis;
    return elapsed < 0 ? 0 : checkedRound(Math.floor(elapsed / chain.period) + 1);
}

/** The first round due strictly after `unixSeconds + leadSeconds`. */
export function futureRound(chain: DrandChain, unixSeconds: number, leadSeconds: number): number {
    return checkedRound(roundAt(chain, checkedTime(unixSeconds) + checkedTime(leadSeconds)) + 1);
}
