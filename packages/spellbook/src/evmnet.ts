import { hash_to_field } from "@noble/curves/abstract/hash-to-curve.js";
import { bn254 } from "@noble/curves/bn254.js";
import { bytesToNumberBE, hexToBytes } from "@noble/curves/utils.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { createBeaconProtocol, parseBeaconSignature } from "./beacon-proof";
import { EVMNET, EVMNET_RELAYS, timeOfRound } from "./evmnet-clock";
import { isRound } from "./quicknet-round";

export {
    EVMNET,
    EVMNET_RELAYS,
    evmnetOrderTiming,
    futureRound,
    roundAt,
    timeOfRound,
} from "./evmnet-clock";

export type {
    BeaconFetchOptions as EvmnetFetchOptions,
    BeaconProof as EvmnetBeacon,
    BeaconProofRecord as EvmnetProofRecord,
    BeaconProofStore as EvmnetProofStore,
    BeaconReadOptions as EvmnetReadOptions,
    BeaconVerifier as EvmnetVerifier,
    BeaconWaitOptions as EvmnetWaitOptions,
} from "./beacon-proof";

const { Fp, Fp2, Fp12 } = bn254.fields;
const { G1, G2 } = bn254;
const fieldPrime = Fp.ORDER;
const key = hexToBytes(EVMNET.publicKey);
const publicKey = G2.Point.fromAffine({
    x: Fp2.create({ c1: coordinate(key, 0), c0: coordinate(key, 32) }),
    y: Fp2.create({ c1: coordinate(key, 64), c0: coordinate(key, 96) }),
});
const negativeGenerator = G2.Point.BASE.negate();
const hashSuite = {
    DST: "BLS_SIG_BN254G1_XMD:KECCAK-256_SVDW_RO_NUL_",
    p: fieldPrime,
    m: 1,
    k: 128,
    expand: "xmd",
    hash: keccak_256,
} as const;

// SvdW map for z=1, as used by drand EVMnet and Arkade Heroes' beacon.
const c2 = (fieldPrime - 1n) / 2n;
const c3 = 0x016789af3a83522eb353c98fc6b36d713d5d8d1cc5dffffffan;
const c4 = Fp.div(Fp.neg(16n), 3n);

function coordinate(raw: Uint8Array, offset: number): bigint {
    const n = bytesToNumberBE(raw.subarray(offset, offset + 32));
    if (n >= fieldPrime) throw new RangeError("Invalid EVMnet coordinate");
    return n;
}

function mapToG1(u: bigint) {
    const uu = Fp.mul(4n, Fp.sqr(u));
    const plus = Fp.add(1n, uu);
    const minus = Fp.sub(1n, uu);
    const inverse = Fp.pow(Fp.mul(plus, minus), fieldPrime - 2n);
    const delta = Fp.mul(c3, Fp.mul(Fp.mul(u, minus), inverse));
    const equation = (x: bigint) => Fp.add(Fp.mul(Fp.sqr(x), x), 3n);
    const x1 = Fp.sub(c2, delta);
    const x2 = Fp.add(c2, delta);
    let x = Fp.add(1n, Fp.mul(c4, Fp.sqr(Fp.mul(Fp.sqr(plus), inverse))));
    if (Fp.pow(equation(x1), c2) === 1n) x = x1;
    else if (Fp.pow(equation(x2), c2) === 1n) x = x2;

    const g = equation(x);
    const y = Fp.pow(g, (fieldPrime + 1n) / 4n);
    if (Fp.sqr(y) !== g) throw new Error("EVMnet hash could not be mapped to G1");
    return G1.Point.fromAffine({ x, y: (u & 1n) === (y & 1n) ? y : Fp.neg(y) });
}

function signatureBytes(signature: string | Uint8Array) {
    return parseBeaconSignature(signature, 64, "EVMnet");
}

export class EvmnetProofUnavailableError extends Error {
    constructor(
        readonly round: number,
        cause: unknown,
    ) {
        super(`No verified EVMnet proof for round ${round}`, { cause });
        this.name = "EvmnetProofUnavailableError";
    }
}

export function verifyEvmnet(round: number, signature: string | Uint8Array): boolean {
    if (!isRound(round) || round > EVMNET.maximumRound) return false;
    try {
        const proof = signatureBytes(signature);
        const point = G1.Point.fromAffine({ x: coordinate(proof, 0), y: coordinate(proof, 32) });
        if (point.is0()) return false;
        const roundBytes = new Uint8Array(8);
        new DataView(roundBytes.buffer).setBigUint64(0, BigInt(round));
        const values = hash_to_field(keccak_256(roundBytes), 2, hashSuite);
        const message = mapToG1(values[0]![0]!).add(mapToG1(values[1]![0]!));
        const paired = bn254.pairingBatch([
            { g1: point, g2: negativeGenerator },
            { g1: message, g2: publicKey },
        ]);
        return Fp12.eql(paired, Fp12.ONE);
    } catch {
        return false;
    }
}

export const {
    randomness: evmnetRandomness,
    deriveDraw: deriveEvmnetDraw,
    verifyStoredProof: verifyStoredEvmnetProof,
    waitForRound: waitForEvmnetRound,
    fetchRound,
    createVerifier: createEvmnetVerifier,
} = createBeaconProtocol({
    name: "EVMnet",
    chainHash: EVMNET.chainHash,
    relays: EVMNET_RELAYS,
    timeOfRound,
    signatureBytes,
    verify: verifyEvmnet,
    UnavailableError: EvmnetProofUnavailableError,
});
