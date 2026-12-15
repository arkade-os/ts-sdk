import { DRAND_RELAYS } from "./beacon-clock";
import type { BeaconProofRecord } from "./beacon-proof";
import * as evmnet from "./evmnet-clock";
import * as quicknet from "./quicknet-clock";

export type DrandChain = "quicknet" | "evmnet";
export type DrandProofRecord = BeaconProofRecord;

const clocks = {
    quicknet: Object.freeze({
        ...quicknet.QUICKNET,
        signatureBytes: 48,
        relays: DRAND_RELAYS,
        roundAt: quicknet.roundAt,
        timeOfRound: quicknet.timeOfRound,
        futureRound: quicknet.futureRound,
        orderTiming: quicknet.quicknetOrderTiming,
    }),
    evmnet: Object.freeze({
        ...evmnet.EVMNET,
        signatureBytes: 64,
        relays: DRAND_RELAYS,
        roundAt: evmnet.roundAt,
        timeOfRound: evmnet.timeOfRound,
        futureRound: evmnet.futureRound,
        orderTiming: evmnet.evmnetOrderTiming,
    }),
};

export function drandClock(chain: DrandChain) {
    if (chain !== "quicknet" && chain !== "evmnet") throw new RangeError("Unsupported drand chain");
    return clocks[chain];
}

export function drandProofUrl(chain: DrandChain, round: number, relay = DRAND_RELAYS[0]!) {
    const clock = drandClock(chain);
    clock.timeOfRound(round);
    return `${relay.replace(/\/+$/, "")}/${clock.chainHash}/public/${round}`;
}

/** Copy bounded public fields for transport. The signature still needs verification. */
export function parseDrandProofRecord(
    chain: DrandChain,
    round: number,
    value: unknown,
): DrandProofRecord | undefined {
    const clock = drandClock(chain);
    if (!value || typeof value !== "object") return;
    try {
        clock.timeOfRound(round);
        const {
            version,
            chainHash,
            round: recorded,
            signature,
        } = value as Partial<DrandProofRecord>;
        if (
            version !== 1 ||
            chainHash !== clock.chainHash ||
            recorded !== round ||
            typeof signature !== "string" ||
            signature.length !== 2 * clock.signatureBytes ||
            !/^[a-f0-9]+$/i.test(signature)
        ) {
            return;
        }
        return { version, chainHash, round, signature };
    } catch {
        return;
    }
}

function checkedTime(value: number) {
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError("Invalid drand time");
    return value;
}

/** Select the first draw strictly after the lead. The funding lifetime starts at that draw. */
export function drandFundingWindow(
    chain: DrandChain,
    nowMs: number,
    policy: { leadMs: number; minLifetimeSeconds: number },
) {
    const clock = drandClock(chain);
    const after = checkedTime(nowMs) + checkedTime(policy.leadMs);
    if (!Number.isSafeInteger(after)) throw new RangeError("Invalid drand lead time");
    const round = clock.futureRound(Math.floor(after / 1000), 0);
    const expires = clock.timeOfRound(round);
    const minExpiryMs = checkedTime((expires + checkedTime(policy.minLifetimeSeconds)) * 1000);
    return { round, expires, minExpiryMs };
}

/** The opening instant is inclusive and the cutoff is exclusive. */
export function drandAdmissionWindow(
    chain: DrandChain,
    round: number,
    nowMs: number,
    policy: { minLeadMs: number; maxLeadMs: number },
) {
    const expires = drandClock(chain).timeOfRound(round);
    const drawAtMs = checkedTime(expires * 1000);
    const opensAtMs = drawAtMs - checkedTime(policy.maxLeadMs);
    const closesAtMs = drawAtMs - checkedTime(policy.minLeadMs);
    if (opensAtMs >= closesAtMs) throw new RangeError("Empty drand admission window");
    const open = checkedTime(nowMs) >= opensAtMs && nowMs < closesAtMs;
    return { expires, opensAtMs, closesAtMs, open };
}
