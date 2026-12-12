import { bls12_381 } from "@noble/curves/bls12-381.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createQuicknetVerifier, verifyQuicknet } from "../src/quicknet";

vi.mock(import("@noble/curves/bls12-381.js"), async (load) => {
    const actual = await load();
    const bls = actual.bls12_381;
    return {
        ...actual,
        bls12_381: {
            ...bls,
            shortSignatures: { ...bls.shortSignatures, verify: vi.fn(bls.shortSignatures.verify) },
        },
    };
});

const check = bls12_381.shortSignatures.verify;
const first = {
    round: 34752452,
    signature:
        "85e83d64a1bfb4f8bf12723554487d114b59d033c223224fdce3bef878e67d50938c996fd2f466cdef9a9bad34a4aa5a",
    randomness: "4436c716e11014fac0c8a91df6e1cdf147a6c3d412cebc0af14f382edc66a9a2",
};
const second = {
    round: 34752450,
    signature:
        "864c8ca2f07b3832d27aa62b1f8a75e2235fe1b797a92e02ff11515ec2fc9958775be99e746a8155e597076e5d480dd1",
};
const third = {
    round: 34752447,
    signature:
        "895e6079542bfbb395bae4503629a51ae989495c90fdd126768af77f6f8d7a7de8284ed756b8f1775c813cd418de3ce2",
};

describe("Quicknet verifier", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it("shares one BLS check across relay reads and equivalent offline proofs", async () => {
        const { verify, fetchRound } = createQuicknetVerifier();
        const fetch = vi.fn(async () => Response.json({ ...first, randomness: "ignored" }));
        const options = { relays: ["https://relay.example"], fetch };
        for (let i = 0; i < 2; i++) {
            await expect(fetchRound(first.round, options)).resolves.toEqual(first);
            expect(verify(first.round, first.signature.toUpperCase())).toBe(true);
            expect(verify(first.round, Buffer.from(first.signature, "hex"))).toBe(true);
        }
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(check).toHaveBeenCalledOnce();
        await expect(
            fetchRound(first.round, {
                ...options,
                signal: AbortSignal.abort(new Error("cancelled")),
            }),
        ).rejects.toThrow("cancelled");
        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it("does not alias caller memory or remember failed checks", () => {
        const { verify } = createQuicknetVerifier(1);
        const input = Buffer.from(first.signature, "hex");
        expect(verify(first.round, input)).toBe(true);
        input.set(Buffer.from(second.signature, "hex"));
        expect(verify(first.round, input)).toBe(false);
        expect(verify(first.round, input)).toBe(false);
        expect(verify(second.round, first.signature)).toBe(false);
        expect(verify(first.round, first.signature)).toBe(true);
        expect(check).toHaveBeenCalledTimes(4);
        expect(verify(first.round, first.signature.slice(2))).toBe(false);
        expect(verify(0, first.signature)).toBe(false);
        expect(verify(first.round, "zz".repeat(48))).toBe(false);
        expect(verify(first.round, Array.from(input) as unknown as Uint8Array)).toBe(false);
    });

    it("evicts the least recently used proof and isolates other consumers", () => {
        const { verify } = createQuicknetVerifier(2);
        for (const proof of [first, second, first, third, first]) {
            expect(verify(proof.round, proof.signature)).toBe(true);
        }
        expect(check).toHaveBeenCalledTimes(3);
        expect(verify(second.round, second.signature)).toBe(true);
        expect(check).toHaveBeenCalledTimes(4);
        expect(createQuicknetVerifier().verify(second.round, second.signature)).toBe(true);
        expect(verifyQuicknet(second.round, second.signature)).toBe(true);
        expect(check).toHaveBeenCalledTimes(6);
    });

    it("rejects a changed relay signature even when its round is warm", async () => {
        const { verify, fetchRound } = createQuicknetVerifier();
        expect(verify(first.round, first.signature)).toBe(true);
        await expect(
            fetchRound(first.round, {
                relays: ["https://relay.example"],
                fetch: async () => Response.json({ ...first, signature: second.signature }),
            }),
        ).rejects.toThrow("No verified Quicknet proof");
        expect(verify(first.round, first.signature)).toBe(true);
        expect(check).toHaveBeenCalledTimes(2);
    });

    it("reuses a verified round offline without sharing mutable results", async () => {
        const { readRound, fetchRound } = createQuicknetVerifier();
        const fetch = vi.fn(async () => Response.json({ ...first, randomness: "unchecked" }));
        const options = { relays: ["https://relay.example"], fetch };
        const online = await readRound(first.round, options);
        expect(online).toEqual(first);
        online.signature = second.signature;
        fetch.mockImplementation(async () => new Response(null, { status: 503 }));
        const offline = await readRound(first.round, options);
        expect(offline).toEqual(first);
        offline.randomness = "changed";
        expect(await readRound(first.round, options)).toEqual(first);
        await expect(
            readRound(first.round, { ...options, signal: AbortSignal.abort(new Error("stop")) }),
        ).rejects.toThrow("stop");
        expect(fetch).toHaveBeenCalledOnce();
        expect(check).toHaveBeenCalledOnce();
        await expect(fetchRound(first.round, options)).rejects.toThrow(
            "No verified Quicknet proof",
        );
        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it("refreshes only verified entries and retries misses after invalid replies", async () => {
        const { readRound, verify } = createQuicknetVerifier(2);
        const fetch = vi.fn(async () => Response.json(first));
        const options = { relays: ["https://relay.example"], fetch };
        const bytes = Buffer.from(first.signature, "hex");
        expect(verify(first.round, bytes)).toBe(true);
        bytes.fill(0);
        expect(verify(second.round, second.signature)).toBe(true);
        expect(await readRound(first.round, options)).toEqual(first);
        expect(verify(third.round, third.signature)).toBe(true);
        expect(verify(first.round, second.signature)).toBe(false);
        expect(await readRound(first.round, options)).toEqual(first);
        expect(fetch).not.toHaveBeenCalled();
        await expect(readRound(second.round, options)).rejects.toThrow(
            "No verified Quicknet proof",
        );
        fetch.mockImplementationOnce(async () => Response.json(second));
        expect(await readRound(second.round, options)).toMatchObject(second);
        expect(fetch).toHaveBeenCalledTimes(2);
        await expect(createQuicknetVerifier().readRound(second.round, options)).rejects.toThrow(
            "No verified Quicknet proof",
        );
        await expect(readRound(0, options)).rejects.toThrow(RangeError);
        expect(fetch).toHaveBeenCalledTimes(3);
    });

    it("requires a bounded positive capacity", () => {
        for (const n of [-1, 0, 0.1, 257, NaN, Infinity]) {
            expect(() => createQuicknetVerifier(n)).toThrow(RangeError);
        }
        expect(() => createQuicknetVerifier(256)).not.toThrow();
    });
});
