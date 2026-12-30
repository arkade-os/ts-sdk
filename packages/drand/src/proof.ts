import { isRound, type DrandChain } from "./chain";

/** A verified round. Both strings are lowercase hex. */
export interface DrandProof {
    round: number;
    signature: string;
    /** SHA-256 digest of the signature's bytes. */
    randomness: string;
}

/** A proof as an application stores it or sends it on. */
export interface DrandProofRecord {
    version: 1;
    chainHash: string;
    round: number;
    signature: string;
}

/**
 * Copy the known fields of `value` if it has the form of a record of `round` on `chain`. This does
 * not verify the signature.
 */
export function parseDrandProofRecord(
    chain: DrandChain,
    round: number,
    value: unknown,
): DrandProofRecord | undefined {
    const record = value as Partial<DrandProofRecord> | null | undefined;
    const signature = record?.signature;
    if (
        !isRound(round) ||
        record?.version !== 1 ||
        record.chainHash !== chain.chainHash ||
        record.round !== round ||
        typeof signature !== "string" ||
        signature.length !== 2 * chain.signatureBytes ||
        !/^[a-f0-9]+$/i.test(signature)
    )
        return;
    return { version: 1, chainHash: chain.chainHash, round, signature };
}
