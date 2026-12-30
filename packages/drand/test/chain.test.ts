import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { EVMNET, futureRound, QUICKNET, roundAt, timeOfRound } from "../src";

// Published by every relay under `/<chain hash>/info`.
const chains = [
    {
        id: "quicknet",
        chain: QUICKNET,
        publicKey:
            "83cf0f2896adee7eb8b5f01fcad3912212c437e0073e911fb90022d3e760183c8c4b450b6a0a6c3ac6a5776a2d1064510d1fec758c921cc22b0e17e63aaf4bcb5ed66304de9cf809bd274ca73bab4af5a6e9c76a4bc09e76eae8991ef5ece45a",
        groupHash: "f477d5c89f21a17c863a7f937c6a6d15859414d2be09cd448d4279af331c5d3e",
    },
    {
        id: "evmnet",
        chain: EVMNET,
        publicKey:
            "07e1d1d335df83fa98462005690372c643340060d205306a9aa8106b6bd0b3820557ec32c2ad488e4d4f6008f89a346f18492092ccc0d594610de2732c8b808f0095685ae3a85ba243747b1b2f426049010f6b73a0cf1d389351d5aaaa1047f6297d3a4f9749b33eb2d904c9d9ebf17224150ddd7abd7567a9bec6c74480ee0b",
        groupHash: "cd7ad2f0e0cce5d8c288f2dd016ffe7bc8dc88dbb229b3da2b6ad736490dfed6",
    },
];

it.each(chains)("pins the clock that the chain hash of $id commits to", (published) => {
    const { id, chain, publicKey, groupHash } = published;
    const clock = Buffer.alloc(12);
    clock.writeUInt32BE(chain.period);
    clock.writeBigInt64BE(BigInt(chain.genesis), 4);
    const committed = createHash("sha256")
        .update(clock)
        .update(publicKey, "hex")
        .update(groupHash, "hex")
        .update(id)
        .digest("hex");
    expect(chain.chainHash).toBe(committed);
});

it("converts between rounds and Unix seconds and picks a strictly future round", () => {
    const round = 34757129;
    const due = 1797074751;
    expect(timeOfRound(QUICKNET, round)).toBe(due);
    expect(roundAt(QUICKNET, due - 1)).toBe(round - 1);
    expect(roundAt(QUICKNET, due)).toBe(round);
    expect(roundAt(QUICKNET, due + 2)).toBe(round);
    expect(roundAt(QUICKNET, QUICKNET.genesis)).toBe(1);
    expect(roundAt(QUICKNET, QUICKNET.genesis - 1)).toBe(0);
    expect(futureRound(QUICKNET, due - 2, 1)).toBe(round);
    expect(futureRound(QUICKNET, due - 2, 2)).toBe(round + 1);
    expect(futureRound(QUICKNET, 0, 0)).toBe(1);
});

it("rejects rounds outside the contract's range and invalid times", () => {
    const last = 0x7fff_ffff;
    const due = timeOfRound(QUICKNET, last);
    expect(roundAt(QUICKNET, due)).toBe(last);
    expect(futureRound(QUICKNET, due - 1, 0)).toBe(last);
    expect(() => futureRound(QUICKNET, due, 0)).toThrow("Invalid drand round");
    expect(() => roundAt(QUICKNET, due + QUICKNET.period)).toThrow("Invalid drand round");
    for (const round of [0, -1, 1.5, NaN, last + 1])
        expect(() => timeOfRound(QUICKNET, round)).toThrow("Invalid drand round");
    for (const time of [-1, 1.5, NaN, 2 ** 53]) {
        expect(() => roundAt(QUICKNET, time)).toThrow("Invalid drand time");
        expect(() => futureRound(QUICKNET, time, 5)).toThrow("Invalid drand time");
        expect(() => futureRound(QUICKNET, 5, time)).toThrow("Invalid drand time");
    }
});
