import { expect, it, vi } from "vitest";
import {
    drandAdmissionWindow,
    drandClock,
    drandFundingWindow,
    drandProofUrl,
    parseDrandProofRecord,
} from "../src/drand-clock";
import { EVMNET } from "../src/evmnet-clock";
import { QUICKNET } from "../src/quicknet-clock";

vi.mock("../src/evmnet", () => {
    throw new Error("Clock loaded the BN254 verifier");
});
vi.mock("../src/quicknet", () => {
    throw new Error("Clock loaded the BLS verifier");
});

it.each([
    ["quicknet", QUICKNET, 48],
    ["evmnet", EVMNET, 64],
] as const)(
    "pins %s relay paths and copies only the public proof fields",
    (chain, config, size) => {
        const round = 5;
        const clock = drandClock(chain);
        expect(clock.timeOfRound(round)).toBe(config.genesis + 4 * config.period);
        const path = `/${config.chainHash}/public/${round}`;
        expect(drandProofUrl(chain, round)).toBe(clock.relays[0] + path);
        expect(drandProofUrl(chain, round, "https://relay.example///")).toBe(
            "https://relay.example" + path,
        );
        const record = {
            version: 1,
            chainHash: config.chainHash,
            round,
            signature: "AB".repeat(size),
        };
        expect(parseDrandProofRecord(chain, round, { ...record, randomness: "unchecked" })).toEqual(
            record,
        );
        for (const change of [
            { version: 2 },
            { round: 6 },
            { chainHash: "00".repeat(32) },
            { signature: "GG".repeat(size) },
            { signature: record.signature + "00" },
        ]) {
            expect(parseDrandProofRecord(chain, round, { ...record, ...change })).toBeUndefined();
        }
    },
);

it.each(["quicknet", "evmnet"] as const)(
    "uses millisecond precision for %s commitment cutoffs",
    (chain) => {
        const clock = drandClock(chain);
        const round = 50;
        const expires = clock.timeOfRound(round);
        const draw = expires * 1000;
        const funding = { leadMs: 2250, minLifetimeSeconds: 104 };
        expect(drandFundingWindow(chain, draw - 2251, funding)).toEqual({
            round,
            expires,
            minExpiryMs: draw + 104_000,
        });
        expect(drandFundingWindow(chain, draw - 2250, funding).round).toBe(round + 1);
        const policy = { minLeadMs: 1100, maxLeadMs: 12000 };
        const admission = (lead: number) => drandAdmissionWindow(chain, round, draw - lead, policy);
        expect(admission(12001).open).toBe(false);
        expect(admission(12000)).toEqual({
            expires,
            open: true,
            opensAtMs: draw - 12000,
            closesAtMs: draw - 1100,
        });
        expect(admission(1101).open).toBe(true);
        expect(admission(1100).open).toBe(false);
    },
);

it.each(["quicknet", "evmnet"] as const)("respects the %s contract round limit", (chain) => {
    const clock = drandClock(chain);
    const last = 0x7fff_ffff;
    const scheduled = clock.timeOfRound(last);
    expect(clock.roundAt(scheduled)).toBe(last);
    expect(clock.futureRound(scheduled - 1, 0)).toBe(last);
    expect(() => clock.timeOfRound(last + 1)).toThrow(RangeError);
    expect(() => clock.roundAt(scheduled + clock.period)).toThrow(RangeError);
    expect(() =>
        drandFundingWindow(chain, scheduled * 1000, { leadMs: 0, minLifetimeSeconds: 0 }),
    ).toThrow(RangeError);
});

it("rejects unknown chains, invalid timing policies and times outside the safe clock", () => {
    expect(() => drandClock("other" as "quicknet")).toThrow(RangeError);
    expect(() => drandProofUrl("evmnet", EVMNET.maximumRound + 1)).toThrow(RangeError);
    expect(() => drandAdmissionWindow("evmnet", 1, 0, { minLeadMs: 1, maxLeadMs: 1 })).toThrow(
        RangeError,
    );
    const funding = { leadMs: 0, minLifetimeSeconds: 0 };
    for (const invalid of [-1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER]) {
        expect(() => drandFundingWindow("quicknet", invalid, funding)).toThrow(RangeError);
        expect(() => drandFundingWindow("quicknet", 5, { ...funding, leadMs: invalid })).toThrow(
            RangeError,
        );
        expect(() =>
            drandFundingWindow("quicknet", 5, { ...funding, minLifetimeSeconds: invalid }),
        ).toThrow(RangeError);
    }
});
