import { expect, it } from "vitest";
import { EVMNET, parseDrandProofRecord, QUICKNET } from "../src";

it.each([
    ["Quicknet", QUICKNET, 48],
    ["EVMnet", EVMNET, 64],
] as const)("copies only the known fields of each %s record", (_name, chain, bytes) => {
    const round = 5;
    const signature = "aB".repeat(bytes);
    const record = { version: 1, chainHash: chain.chainHash, round, signature };
    expect(parseDrandProofRecord(chain, round, { ...record, randomness: "unchecked" })).toEqual(
        record,
    );
    for (const change of [
        { version: 2 },
        { chainHash: "00".repeat(32) },
        { round: 6 },
        { signature: undefined },
        { signature: "gg".repeat(bytes) },
        { signature: signature + "00" },
    ])
        expect(parseDrandProofRecord(chain, round, { ...record, ...change })).toBeUndefined();
    for (const value of [undefined, null, "{not JSON", 1])
        expect(parseDrandProofRecord(chain, round, value)).toBeUndefined();
    expect(parseDrandProofRecord(chain, 0, { ...record, round: 0 })).toBeUndefined();
});
