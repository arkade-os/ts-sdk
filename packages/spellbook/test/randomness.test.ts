import { compile } from "@arkade-os/compiler";
import { compile as compile3 } from "@arkade-os/compiler-0.3.0";
import { bls12_381 } from "@noble/curves/bls12-381.js";
import { bn254 } from "@noble/curves/bn254.js";
import { bytesToNumberBE, hexToBytes, numberToBytesBE } from "@noble/curves/utils.js";
import { describe, expect, it } from "vitest";
import { Evmnet, Quicknet } from "../src";
import { mapToG1, QUICKNET_KEY } from "../src/randomness";
import published from "./fixtures/drand.json";
import evmnetRelease from "./fixtures/evmnet.ark";
import quicknetRelease from "./fixtures/quicknet.ark";

const chains = [
    { name: "Quicknet", spell: Quicknet, rounds: published.quicknet, genesis: 1692803367 },
    { name: "EVMnet", spell: Evmnet, rounds: published.evmnet, genesis: 1727521075 },
];

describe.each(chains)("$name", ({ spell, rounds, genesis }) => {
    const [draw, other] = rounds;
    const proof = hexToBytes(draw.signature);

    it("accepts drand's published signatures, each for its own round", () => {
        expect(spell.verify(draw.round, proof)).toBe(true);
        expect(spell.verify(other.round, hexToBytes(other.signature))).toBe(true);
        expect(spell.verify(other.round, proof)).toBe(false);
    });

    it("rejects a changed, cut, extended, empty or all-zero proof", () => {
        const flipped = proof.slice();
        flipped[proof.length - 1] ^= 1;
        for (const bad of [
            flipped,
            proof.subarray(1),
            new Uint8Array([...proof, 0]),
            new Uint8Array(),
            new Uint8Array(proof.length),
        ]) {
            expect(spell.verify(draw.round, bad)).toBe(false);
        }
    });

    it("bounds rounds and times them as the contract does", () => {
        const last = 0x7fffffff;
        expect(spell.files[spell.path]).toContain(`return ${genesis} + (round - 1) * 3;`);
        expect(spell.files[spell.path]).toContain(`round > 0 && round <= ${last}`);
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

it("takes only the compressed form of a Quicknet signature, and never infinity", () => {
    const { round, signature } = published.quicknet[0];
    const point = bls12_381.G1.Point.fromHex(signature);
    expect(Quicknet.verify(round, point.toBytes(true))).toBe(true);
    expect(Quicknet.verify(round, point.toBytes(false))).toBe(false);
    expect(Quicknet.verify(round, bls12_381.G1.Point.ZERO.toBytes(true))).toBe(false);
});

it("rejects an EVMnet coordinate that is not reduced", () => {
    const { round, signature } = published.evmnet[0];
    const proof = hexToBytes(signature);
    const x = bytesToNumberBE(proof.subarray(0, 32)) + bn254.fields.Fp.ORDER;
    proof.set(numberToBytesBE(x, 32));
    expect(Evmnet.verify(round, proof)).toBe(false);
});

it("maps the inputs with a zero SvdW denominator to opposite valid points", () => {
    const { Fp } = bn254.fields;
    const half = Fp.inv(2n);
    const point = mapToG1(half);
    point.assertValidity();
    expect(point.toAffine().y & 1n).toBe(half & 1n);
    expect(mapToG1(Fp.neg(half)).equals(point.negate())).toBe(true);
});

it.each([
    ["Quicknet on compiler 0.2", compile, quicknetRelease],
    ["Quicknet on compiler 0.3", compile3, quicknetRelease],
    ["EVMnet on compiler 0.3", compile3, evmnetRelease],
])("compiles a release that verifies %s", async (_, build, source) => {
    const { artifact, diagnostics } = await build({
        entry: "release.ark",
        files: { "release.ark": source, ...Quicknet.files },
    });
    // Compiler 0.2 warns that no key signs the release, which is what these fixtures want.
    expect(diagnostics.filter((d) => d.code !== "unsigned-spend-path")).toEqual([]);
    expect(artifact?.functions.map((fn) => fn.name)).toContain("release");
});
