import { hash_to_field } from "@noble/curves/abstract/hash-to-curve.js";
import { bls12_381 } from "@noble/curves/bls12-381.js";
import { bn254 } from "@noble/curves/bn254.js";
import { bytesToNumberBE, hexToBytes } from "@noble/curves/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { keccak_256 } from "@noble/hashes/sha3.js";

export const QUICKNET_KEY =
    "83cf0f2896adee7eb8b5f01fcad3912212c437e0073e911fb90022d3e760183c8c4b450b6a0a6c3ac6a5776a2d1064510d1fec758c921cc22b0e17e63aaf4bcb5ed66304de9cf809bd274ca73bab4af5a6e9c76a4bc09e76eae8991ef5ece45a";
const EVMNET_KEY =
    "07e1d1d335df83fa98462005690372c643340060d205306a9aa8106b6bd0b3820557ec32c2ad488e4d4f6008f89a346f18492092ccc0d594610de2732c8b808f0095685ae3a85ba243747b1b2f426049010f6b73a0cf1d389351d5aaaa1047f6297d3a4f9749b33eb2d904c9d9ebf17224150ddd7abd7567a9bec6c74480ee0b";

const isRound = (round: number) => Number.isInteger(round) && round > 0 && round <= 0x7fffffff;

function dueAt(genesis: number, round: number) {
    if (!isRound(round)) throw new RangeError("Invalid drand round");
    return genesis + (round - 1) * 3;
}

/** Unix seconds at which Quicknet signs `round`. Throws outside the contract's range of rounds. */
export const quicknetTimeOfRound = (round: number) => dueAt(1692803367, round);

/** Unix seconds at which EVMnet signs `round`. Throws outside the contract's range of rounds. */
export const evmnetTimeOfRound = (round: number) => dueAt(1727521075, round);

function roundBytes(round: number) {
    const bytes = new Uint8Array(8);
    new DataView(bytes.buffer).setBigUint64(0, BigInt(round));
    return bytes;
}

/** Whether `proof` is Quicknet's 48-byte signature over `round`. Never throws. */
export function verifyQuicknet(round: number, proof: Uint8Array): boolean {
    if (!isRound(round)) return false;
    try {
        const bls = bls12_381.shortSignatures;
        const message = bls.hash(
            sha256(roundBytes(round)),
            "BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_",
        );
        return bls.verify(proof, message, hexToBytes(QUICKNET_KEY));
    } catch {
        return false;
    }
}

const word = (bytes: Uint8Array, i: number) => bytesToNumberBE(bytes.subarray(i * 32, i * 32 + 32));

/** The Shallue-van de Woestijne map to BN254 G1 with z = 1, which noble does not provide. */
export function mapToG1(u: bigint) {
    const { Fp } = bn254.fields;
    const half = (Fp.ORDER - 1n) / 2n;
    const c3 = 0x016789af3a83522eb353c98fc6b36d713d5d8d1cc5dffffffan;
    const c4 = Fp.div(Fp.neg(16n), 3n);
    const uu = Fp.mul(4n, Fp.sqr(u));
    const plus = Fp.add(1n, uu);
    const minus = Fp.sub(1n, uu);
    // Maps a zero denominator to zero, as the contract does. Fp.inv would throw.
    const inverse = Fp.pow(Fp.mul(plus, minus), Fp.ORDER - 2n);
    const delta = Fp.mul(c3, Fp.mul(Fp.mul(u, minus), inverse));
    const equation = (x: bigint) => Fp.add(Fp.mul(Fp.sqr(x), x), 3n);
    const x1 = Fp.sub(half, delta);
    const x2 = Fp.add(half, delta);
    let x = Fp.add(1n, Fp.mul(c4, Fp.sqr(Fp.mul(Fp.sqr(plus), inverse))));
    if (Fp.pow(equation(x1), half) === 1n) x = x1;
    else if (Fp.pow(equation(x2), half) === 1n) x = x2;
    const y = Fp.sqrt(equation(x));
    return bn254.G1.Point.fromAffine({ x, y: (u & 1n) === (y & 1n) ? y : Fp.neg(y) });
}

/** Whether `proof` is EVMnet's 64-byte signature over `round`. Never throws. Test funds only. */
export function verifyEvmnet(round: number, proof: Uint8Array): boolean {
    if (!isRound(round)) return false;
    try {
        if (proof.length !== 64) return false;
        const { G1, G2 } = bn254;
        const { Fp, Fp2, Fp12 } = bn254.fields;
        const [[u0], [u1]] = hash_to_field(keccak_256(roundBytes(round)), 2, {
            DST: "BLS_SIG_BN254G1_XMD:KECCAK-256_SVDW_RO_NUL_",
            p: Fp.ORDER,
            m: 1,
            k: 128,
            expand: "xmd",
            hash: keccak_256,
        });
        const key = hexToBytes(EVMNET_KEY);
        const groupKey = G2.Point.fromAffine({
            x: Fp2.create({ c1: word(key, 0), c0: word(key, 1) }),
            y: Fp2.create({ c1: word(key, 2), c0: word(key, 3) }),
        });
        const signature = G1.Point.fromAffine({ x: word(proof, 0), y: word(proof, 1) });
        // Throws on infinity and on any point, the group key included, that is not valid.
        const paired = bn254.pairingBatch([
            { g1: signature, g2: G2.Point.BASE.negate() },
            { g1: mapToG1(u0).add(mapToG1(u1)), g2: groupKey },
        ]);
        return Fp12.eql(paired, Fp12.ONE);
    } catch {
        return false;
    }
}
