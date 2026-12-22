import { vi } from "vitest";
import published from "./fixtures/drand.json";

export { published };

/** Stands in for a curve library: accepts exactly the given published rounds. */
export const verifier = (rounds = published.quicknet) =>
    vi.fn((round: number, proof: Uint8Array) => {
        const signature = Buffer.from(proof).toString("hex");
        return rounds.some((known) => known.round === round && known.signature === signature);
    });
