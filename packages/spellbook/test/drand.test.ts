import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
    createDrandVerifier,
    EvmnetProofUnavailableError,
    QuicknetProofUnavailableError,
    verifyStoredDrandProof,
} from "../src/drand";
import { drandClock, parseDrandProofRecord } from "../src/drand-clock";
import published from "./fixtures/drand.json";

const draws = [
    {
        chain: "quicknet",
        ...published.quicknet[0],
        unavailable: QuicknetProofUnavailableError,
    },
    {
        chain: "evmnet",
        ...published.evmnet[0],
        unavailable: EvmnetProofUnavailableError,
    },
] as const;

it.each(draws)(
    "binds $chain verification, randomness and draw derivation to the same signature",
    async ({ chain, round, signature }) => {
        const verifier = createDrandVerifier(chain);
        const chainHash = drandClock(chain).chainHash;
        const record = { version: 1, chainHash, round, signature };
        const forged = { ...record, signature: "00".repeat(verifier.signatureBytes) };
        expect(parseDrandProofRecord(chain, round, forged)).toEqual(forged);
        expect(verifyStoredDrandProof(chain, round, forged)).toBeUndefined();
        expect(verifier.verify(round, signature)).toBe(true);
        const proof = await verifier.readRound(round, {
            fetch: async () => {
                throw new Error("offline");
            },
        });
        expect(proof).toEqual(verifyStoredDrandProof(chain, round, record));
        const bytes = Buffer.from(signature, "hex");
        expect(proof.randomness).toBe(createHash("sha256").update(bytes).digest("hex"));
        const domain = Uint8Array.of(1, 2),
            ticket = Uint8Array.of(3, 4);
        const expected = createHash("sha256")
            .update(domain)
            .update(bytes)
            .update(ticket)
            .update(Uint8Array.of(5))
            .digest();
        expect(verifier.deriveDraw(signature, domain, ticket, 5)).toEqual(new Uint8Array(expected));
    },
);

it.each(draws)(
    "reports the $chain proof error on a failed lookup",
    async ({ chain, round, unavailable }) => {
        const verifier = createDrandVerifier(chain);
        const fetch = async () => new Response(null, { status: 503 });
        await expect(verifier.readRound(round, { fetch })).rejects.toBeInstanceOf(unavailable);
    },
);
