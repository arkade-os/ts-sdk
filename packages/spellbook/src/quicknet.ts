import { bls12_381 } from "@noble/curves/bls12-381.js";
import { equalBytes, hexToBytes } from "@noble/curves/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { createBeaconProtocol, parseBeaconSignature } from "./beacon-proof";
import { QUICKNET, QUICKNET_RELAYS, timeOfRound } from "./quicknet-clock";
import { isRound } from "./quicknet-round";

export {
    QUICKNET,
    QUICKNET_RELAYS,
    futureRound,
    quicknetOrderTiming,
    roundAt,
    timeOfRound,
} from "./quicknet-clock";

export type {
    BeaconFetchOptions as QuicknetFetchOptions,
    BeaconProof as QuicknetBeacon,
    BeaconProofRecord as QuicknetProofRecord,
    BeaconProofStore as QuicknetProofStore,
    BeaconReadOptions as QuicknetReadOptions,
    BeaconVerifier as QuicknetVerifier,
    BeaconWaitOptions as QuicknetWaitOptions,
} from "./beacon-proof";

const domain = "BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_";
const groupKey = bls12_381.G2.Point.fromBytes(hexToBytes(QUICKNET.publicKey));

function signatureBytes(signature: string | Uint8Array): Uint8Array {
    return parseBeaconSignature(signature, 48, "Quicknet");
}

export class QuicknetProofUnavailableError extends Error {
    constructor(
        readonly round: number,
        cause: unknown,
    ) {
        super(`No verified Quicknet proof for round ${round}`, { cause });
        this.name = "QuicknetProofUnavailableError";
    }
}

export function verifyQuicknet(round: number, signature: string | Uint8Array): boolean {
    if (!isRound(round) || round > QUICKNET.maximumRound) return false;
    try {
        const proof = signatureBytes(signature);
        const point = bls12_381.G1.Point.fromBytes(proof);
        if (point.is0() || !equalBytes(point.toBytes(true), proof)) return false;
        const message = new Uint8Array(8);
        new DataView(message.buffer).setBigUint64(0, BigInt(round));
        const bls = bls12_381.shortSignatures;
        return bls.verify(point, bls.hash(sha256(message), domain), groupKey);
    } catch {
        return false;
    }
}

export const {
    randomness: quicknetRandomness,
    deriveDraw: deriveQuicknetDraw,
    verifyStoredProof: verifyStoredQuicknetProof,
    waitForRound: waitForQuicknetRound,
    fetchRound,
    createVerifier: createQuicknetVerifier,
} = createBeaconProtocol({
    name: "Quicknet",
    chainHash: QUICKNET.chainHash,
    relays: QUICKNET_RELAYS,
    timeOfRound,
    signatureBytes,
    verify: verifyQuicknet,
    UnavailableError: QuicknetProofUnavailableError,
});
