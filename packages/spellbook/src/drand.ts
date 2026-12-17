import { drandClock, type DrandChain } from "./drand-clock";
import {
    createEvmnetVerifier,
    deriveEvmnetDraw,
    evmnetRandomness,
    verifyStoredEvmnetProof,
} from "./evmnet";
import {
    createQuicknetVerifier,
    deriveQuicknetDraw,
    quicknetRandomness,
    verifyStoredQuicknetProof,
} from "./quicknet";

export type {
    BeaconFetchOptions as DrandFetchOptions,
    BeaconReadOptions as DrandReadOptions,
    BeaconProofRecord as DrandProofRecord,
} from "./beacon-proof";
export type { DrandChain } from "./drand-clock";
export { EvmnetProofUnavailableError } from "./evmnet";
export { QuicknetProofUnavailableError } from "./quicknet";

const protocols = {
    quicknet: {
        create: createQuicknetVerifier,
        deriveDraw: deriveQuicknetDraw,
        randomness: quicknetRandomness,
        verifyStored: verifyStoredQuicknetProof,
    },
    evmnet: {
        create: createEvmnetVerifier,
        deriveDraw: deriveEvmnetDraw,
        randomness: evmnetRandomness,
        verifyStored: verifyStoredEvmnetProof,
    },
};

/** Use Quicknet for production. EVMnet (BN254) is for test funds only. */
export function createDrandVerifier(chain: DrandChain, capacity?: number) {
    const { signatureBytes } = drandClock(chain);
    const { create, deriveDraw, randomness } = protocols[chain];
    return { ...create(capacity), signatureBytes, deriveDraw, randomness };
}

export function verifyStoredDrandProof(chain: DrandChain, round: number, stored: unknown) {
    drandClock(chain);
    return protocols[chain].verifyStored(round, stored);
}
