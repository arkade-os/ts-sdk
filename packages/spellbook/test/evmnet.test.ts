import { bn254 } from "@noble/curves/bn254.js";
import { bytesToHex, hexToBytes } from "@noble/curves/utils.js";
import { describe, expect, it, vi } from "vitest";
import {
    createEvmnetVerifier,
    EVMNET,
    EvmnetProofUnavailableError,
    evmnetRandomness,
    fetchRound,
    verifyEvmnet,
    verifyStoredEvmnetProof,
    waitForEvmnetRound,
} from "../src/evmnet";
import { evmnetOrderTiming, futureRound, roundAt, timeOfRound } from "../src/evmnet-clock";
import { mapToG1 } from "../src/evmnet-map";
import { QUICKNET } from "../src/quicknet-clock";

const draw = {
    round: 22936000,
    signature:
        "0da66d02924dc2a9ae06fe60b5239afba88d0d839fab40c57f40d0f56336fa220d4619940f87043a239eb80bc266c12606cbc158fc34f2d46f685f393f595f32",
    randomness: "41253a3690000c41f24d91ccd8918c299638b51971831d0c5d5a89b8b9f794a1",
};
const next = {
    round: 22936001,
    signature:
        "283a18ff6478bc340f3d8c80ae3d58b638b5e8b41d822a0c8b0c98b25140d8fa03a040fb491af56a84fd8acd3f0382db6b1d73f36e3bcfedc00f4fd175091201",
    randomness: "5ad52de025db883ffef9c72a6ae63868cfd0492afa34de299e4588db0f1a6e17",
};
const record = {
    version: 1 as const,
    chainHash: EVMNET.chainHash,
    round: draw.round,
    signature: draw.signature,
};

describe("drand EVMnet", () => {
    it("maps both field inputs with a zero SvdW denominator to opposite valid points", () => {
        const { Fp } = bn254.fields;
        const half = Fp.div(1n, 2n);
        const point = mapToG1(half);
        point.assertValidity();
        expect(point.toAffine().y & 1n).toBe(half & 1n);
        expect(mapToG1(Fp.neg(half)).equals(point.negate())).toBe(true);
    });

    it.each([draw, next])(
        "verifies the published round $round",
        ({ round, signature, randomness }) => {
            expect(verifyEvmnet(round, signature)).toBe(true);
            expect(verifyEvmnet(round, hexToBytes(signature))).toBe(true);
            expect(bytesToHex(evmnetRandomness(signature))).toBe(randomness);
        },
    );

    it("rejects a wrong round, infinity and invalid BN254 coordinates", () => {
        expect(verifyEvmnet(next.round, draw.signature)).toBe(false);
        expect(verifyEvmnet(draw.round, "00".repeat(64))).toBe(false);
        expect(verifyEvmnet(draw.round, "ff".repeat(32) + draw.signature.slice(64))).toBe(false);
        expect(verifyEvmnet(draw.round, "00".repeat(31) + "01" + "00".repeat(32))).toBe(false);
        expect(verifyEvmnet(draw.round, draw.signature.slice(0, 96))).toBe(false);
        expect(verifyEvmnet(0, draw.signature)).toBe(false);
        expect(verifyEvmnet(0x80000000, draw.signature)).toBe(false);
        expect(() => evmnetRandomness("")).toThrow(RangeError);
    });

    it("pins the clock to the EVMnet genesis", () => {
        expect(timeOfRound(1)).toBe(1727521075);
        const scheduled = timeOfRound(draw.round);
        expect(roundAt(scheduled - 1)).toBe(draw.round - 1);
        expect(futureRound(scheduled - 1, 0)).toBe(draw.round);
        expect(timeOfRound(next.round)).toBe(scheduled + 3);
        expect(evmnetOrderTiming(draw.round, {}).drawAt).toBe(scheduled);
        expect(() => timeOfRound(0x80000000)).toThrow("Invalid EVMnet round");
    });

    it("verifies the exact stored proof and rejects records from another chain", async () => {
        expect(verifyStoredEvmnetProof(draw.round, record)).toEqual(draw);
        expect(
            verifyStoredEvmnetProof(draw.round, { ...record, chainHash: QUICKNET.chainHash }),
        ).toBeUndefined();
        expect(
            verifyStoredEvmnetProof(next.round, { ...record, round: next.round }),
        ).toBeUndefined();
        const offline = vi.fn<typeof globalThis.fetch>();
        expect(
            await waitForEvmnetRound(draw.round, { proofRecord: record, fetch: offline }),
        ).toEqual(draw);
        expect(offline).not.toHaveBeenCalled();
    });

    it("pins relay paths, checks the signature and stores its chain hash", async () => {
        const fetch = vi.fn<typeof globalThis.fetch>(async () =>
            Response.json({ ...draw, randomness: "untrusted" }),
        );
        const proofStore = {
            load: async () => ({ ...record, chainHash: QUICKNET.chainHash }),
            save: vi.fn(async () => {}),
        };
        const verifier = createEvmnetVerifier();
        const options = { relays: ["https://relay.example/"], fetch, proofStore };
        expect(await verifier.readRound(draw.round, options)).toEqual(draw);
        expect(fetch).toHaveBeenCalledExactlyOnceWith(
            `https://relay.example/${EVMNET.chainHash}/public/${draw.round}`,
            expect.objectContaining({ signal: expect.any(AbortSignal) }),
        );
        expect(proofStore.save).toHaveBeenCalledExactlyOnceWith(record);
        expect(await verifier.readRound(draw.round)).toEqual(draw);
        await expect(
            fetchRound(next.round, {
                ...options,
                fetch: async () => Response.json({ ...draw, round: next.round }),
            }),
        ).rejects.toThrow(EvmnetProofUnavailableError);
    });
});
