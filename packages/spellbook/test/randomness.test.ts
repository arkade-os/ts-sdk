import { compile } from "@arkade-os/compiler";
import { arkade, Transaction } from "@arkade-os/sdk";
import { execute } from "@arkade-os/vm";
import { bls12_381 } from "@noble/curves/bls12-381.js";
import { bn254 } from "@noble/curves/bn254.js";
import { bytesToHex, bytesToNumberBE, hexToBytes, numberToBytesBE } from "@noble/curves/utils.js";
import { describe, expect, it, vi } from "vitest";
import { Evmnet, Quicknet } from "../src";
import { mapToG1, QUICKNET_KEY } from "../src/randomness";
import published from "./fixtures/drand.json";
import evmnetRelease from "./fixtures/evmnet.ark";
import quicknetRelease from "./fixtures/quicknet.ark";

// Any valid x-only key.
const KEY = hexToBytes("79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798");

const g1 = bls12_381.G1.Point;
const signature = g1.fromHex(published.quicknet[0].signature);
// (0, 2) has order 3, so the sum satisfies the pairing. Only a subgroup check refuses it.
const sum = signature.add(g1.fromAffine({ x: 0n, y: 2n })).toAffine();
const shifted = numberToBytesBE(sum.x, 48);
shifted[0] |= sum.y > bls12_381.fields.Fp.ORDER / 2n ? 0xa0 : 0x80;

const unreduced = hexToBytes(published.evmnet[0].signature);
const x = bytesToNumberBE(unreduced.subarray(0, 32)) + bn254.fields.Fp.ORDER;
unreduced.set(numberToBytesBE(x, 32));

const chains = [
    {
        name: "Quicknet",
        spell: Quicknet,
        rounds: published.quicknet,
        genesis: 1692803367,
        source: quicknetRelease,
        malformed: [signature.toBytes(false), g1.ZERO.toBytes(true), shifted],
    },
    {
        name: "EVMnet",
        spell: Evmnet,
        // Between them, these rounds take all three branches of the BN254 map.
        rounds: published.evmnet,
        genesis: 1727521075,
        source: evmnetRelease,
        malformed: [unreduced],
    },
];

describe.each(chains)("$name", ({ spell, rounds, genesis, source, malformed }) => {
    const [draw, other] = rounds;
    const proof = hexToBytes(draw.signature);
    const flipped = proof.slice();
    flipped[proof.length - 1] ^= 1;
    const wrong = [
        hexToBytes(other.signature),
        flipped,
        proof.subarray(1),
        new Uint8Array([...proof, 0]),
        new Uint8Array(),
        new Uint8Array(proof.length),
        ...malformed,
    ];

    it("accepts drand's published signatures, each for its own round", () => {
        expect(spell.verify(draw.round, proof)).toBe(true);
        expect(spell.verify(other.round, hexToBytes(other.signature))).toBe(true);
        expect(spell.verify(other.round, proof)).toBe(false);
    });

    it("rejects every other proof", () => {
        for (const bad of wrong) expect(spell.verify(draw.round, bad)).toBe(false);
    });

    it("gives the answers of the compiled contract", async () => {
        const releases = await contract(source, draw.round);
        expect(await releases(proof)).toBe(true);
        for (const bad of wrong) expect(await releases(bad)).toBe(false);
        const releasesOther = await contract(source, other.round);
        expect(await releasesOther(hexToBytes(other.signature))).toBe(true);
    });

    it("holds a commitment to a round until the round is due", async () => {
        const library = spell === Quicknet ? "Quicknet" : "Evmnet";
        const commits = await contract(
            `pragma arkade ^0.3.0;
import { ${library} } from "${spell.path}";
contract Commit(int round, ScriptPubKey recipient) {
  @allow(output-script-unchecked, "the only unchecked outputs are the zero-value extension and anchor")
  function release() {
    ${library}.requireFuture(round);
    require(tx.numInputs == 1 && tx.numOutputs == 3);
    require(tx.outputs[0].script == recipient && tx.outputs[0].value == tx.inputs[0].value);
    require(tx.outputs[1].value == 0 && tx.outputs[2].value == 0);
  }
}`,
            draw.round,
        );
        const due = spell.timeOfRound(draw.round) * 1000;
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
            vi.setSystemTime(due - 1);
            expect(await commits()).toBe(true);
            expect(await commits.inProof()).toBe(false);
            vi.setSystemTime(due);
            expect(await commits()).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });

    it("bounds rounds and times them as the contract does", () => {
        const last = 0x7fffffff;
        const library = spell.files[spell.path];
        const bound = `round > 0 && round <= ${last}`;
        expect(library).toContain(`return ${genesis} + (round - 1) * 3;`);
        expect(library.match(/round > 0 && round <= \d+/g)).toEqual([bound, bound]);
        expect(spell.timeOfRound(1)).toBe(genesis);
        expect(spell.timeOfRound(last)).toBe(genesis + (last - 1) * 3);
        for (const round of [0, -1, 1.5, NaN, last + 1]) {
            expect(() => spell.timeOfRound(round)).toThrow(RangeError);
            expect(spell.verify(round, proof)).toBe(false);
        }
    });
});

it("pins the Quicknet key the contract pins", () => {
    expect(Quicknet.files[Quicknet.path]).toContain(`0x13${QUICKNET_KEY}`);
});

it("maps the inputs with a zero SvdW denominator to opposite valid points", () => {
    const { Fp } = bn254.fields;
    const half = Fp.inv(2n);
    const point = mapToG1(half);
    point.assertValidity();
    expect(point.toAffine().x).toBe(Fp.neg(half));
    expect(point.toAffine().y & 1n).toBe(half & 1n);
    expect(mapToG1(Fp.neg(half)).equals(point.negate())).toBe(true);
});

/** Compiles `source` for `round`. The result tells whether its script accepts a witness. */
async function contract(source: string, round: number) {
    const { artifact, diagnostics } = await compile({
        entry: "release.ark",
        files: { "release.ark": source, ...Quicknet.files },
    });
    expect(diagnostics).toEqual([]);
    const program = arkade.programFromArtifact(artifact!, { singleOperatorKey: true });
    const script = new arkade.ArkadeProgramScript(
        program,
        {
            round: BigInt(round),
            "recipient.version": 1n,
            "recipient.program": KEY,
            operatorKey: KEY,
        },
        { operatorKey: KEY, emulatorKey: KEY },
    );
    const release = script.functionByName("release")!;
    const tx = new Transaction();
    tx.addInput({ txid: KEY, index: 0 });
    tx.addOutput({ script: new Uint8Array([0x51, 0x20, ...KEY]), amount: 12_000n });
    for (let i = 0; i < 2; i++) tx.addOutput({ script: new Uint8Array([0x6a]), amount: 0n });
    const run = async (witness: Uint8Array[], intentMessage?: string) => {
        const { valid } = await execute({
            script: bytesToHex(release.arkadeScript!),
            stack: witness.map(bytesToHex),
            tx: bytesToHex(tx.unsignedTx),
            inputIndex: 0,
            prevouts: [{ amount: 12_000n, script: bytesToHex(script.pkScript) }],
            leaf: bytesToHex(release.leafScript),
            intentMessage,
        });
        return valid;
    };
    return Object.assign((...witness: Uint8Array[]) => run(witness), {
        inProof: () => run([], '{"type":"register"}'),
    });
}
