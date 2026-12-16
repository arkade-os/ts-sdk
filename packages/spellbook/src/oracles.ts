import { secp256k1 } from "@noble/curves/secp256k1.js";
import { bytesToNumberBE, equalBytes } from "@noble/curves/utils.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { concatBytes } from "@noble/hashes/utils.js";

/** Pack trusted compressed DIA keys and their [from, until) Unix seconds for the constructor. */
export function diaKeyring(entries: readonly { key: Uint8Array; from: bigint; until: bigint }[]) {
    if (!entries.length || entries.length > 12) throw new Error("Expected 1 to 12 DIA keys");
    const data = new Uint8Array(entries.length * 41);
    const view = new DataView(data.buffer);
    entries.forEach(({ key, from, until }, i) => {
        if (key.length !== 33 || !secp256k1.utils.isValidPublicKey(key))
            throw new Error("Invalid compressed DIA key");
        if (from < 0n || until <= from || until > 0xffffffffn)
            throw new Error("Invalid DIA key window");
        data.set(key, i * 41);
        view.setUint32(i * 41 + 33, Number(from), true);
        view.setUint32(i * 41 + 37, Number(until), true);
    });
    return data;
}

/**
 * Convert the inner OCR2 transmit calldata (including selector) to verifyMedian4 arguments.
 * Pin configDigest and the concatenated EVM signer addresses independently. The spell authenticates
 * the report. The caller must enforce its own observation window and replay policy.
 */
export function median4Witness(calldata: Uint8Array, configDigest: Uint8Array, roster: Uint8Array) {
    const data = calldata.subarray(4);
    const word = (i: number) => data.subarray(i * 32, (i + 1) * 32);
    const uint = (i: number) => bytesToNumberBE(word(i));
    if (
        bytesToNumberBE(calldata.subarray(0, 4)) !== 0xb1dc65a4n ||
        data.length < 27 * 32 ||
        data.length > 34 * 32 ||
        !equalBytes(word(0), configDigest) ||
        uint(1) >= 1n << 40n
    )
        throw new Error("Invalid OCR2 transmit context");
    if (roster.length % 20 || roster.length < 200 || roster.length > 520)
        throw new Error("Invalid OCR2 roster");
    // transmit(bytes32[3], bytes report, bytes32[] rs, bytes32[] ss, bytes32 rawVs)
    const count = Number(uint(12));
    const rs = 13 + count;
    const ss = rs + 5;
    if (
        count < 4 ||
        count > roster.length / 20 ||
        data.length !== (ss + 5) * 32 ||
        uint(3) !== 224n ||
        uint(4) !== BigInt(rs * 32) ||
        uint(5) !== BigInt(ss * 32) ||
        uint(7) !== BigInt((count + 5) * 32) ||
        uint(10) !== 128n ||
        uint(rs) !== 4n ||
        uint(ss) !== 4n ||
        word(6).subarray(4).some(Boolean)
    )
        throw new Error("Invalid OCR2 median layout");
    const timestamp = uint(8);
    const price = uint(13 + Math.floor(count / 2));
    if (timestamp === 0n || timestamp > 0xffffffffn || price === 0n || price >= 1n << 191n)
        throw new Error("Unsupported OCR2 timestamp or price");
    const report = data.subarray(8 * 32, rs * 32);
    const message = keccak_256(concatBytes(keccak_256(report), data.subarray(0, 96)));
    const votes = new Uint8Array(4 * 129);
    const seen = new Set<number>();
    for (let i = 0; i < 4; i++) {
        const sig = concatBytes(word(rs + 1 + i), word(ss + 1 + i));
        const compact = secp256k1.Signature.fromBytes(sig);
        const v = word(6)[i];
        if (v > 1 || compact.hasHighS()) throw new Error("Invalid OCR2 signature");
        const key = compact.addRecoveryBit(v).recoverPublicKey(message).toBytes(false).subarray(1);
        const address = keccak_256(key).subarray(12);
        let index = 0;
        while (
            index * 20 < roster.length &&
            !equalBytes(address, roster.subarray(index * 20, (index + 1) * 20))
        )
            index++;
        if (index * 20 === roster.length || seen.has(index))
            throw new Error("Unknown or repeated OCR2 signer");
        seen.add(index);
        votes[i * 129] = index;
        votes.set(key, i * 129 + 1);
        votes.set(sig, i * 129 + 65);
    }
    return { contextTail: data.subarray(32, 96), report, votes, timestamp, price };
}
