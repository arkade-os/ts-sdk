import { expect, it } from "vitest";
import { drandAdmissionWindow, drandFundingWindow, QUICKNET, timeOfRound } from "../src";

const round = 50;
const expires = timeOfRound(QUICKNET, round);
const drawMs = expires * 1000;

it("funds the first round after the lead and counts the lifetime from its draw", () => {
    const policy = { leadMs: 2250, minLifetimeSeconds: 104 };
    expect(drandFundingWindow(QUICKNET, drawMs - 2251, policy)).toEqual({
        round,
        expires,
        minExpiryMs: drawMs + 104_000,
    });
    expect(drandFundingWindow(QUICKNET, drawMs - 2250, policy).round).toBe(round + 1);
});

it("admits from the opening instant until just before the cutoff", () => {
    const policy = { minLeadMs: 1100, maxLeadMs: 12000 };
    const admission = (lead: number) =>
        drandAdmissionWindow(QUICKNET, round, drawMs - lead, policy);
    expect(admission(12001).open).toBe(false);
    expect(admission(12000)).toEqual({
        expires,
        open: true,
        opensAtMs: drawMs - 12000,
        closesAtMs: drawMs - 1100,
    });
    expect(admission(1101).open).toBe(true);
    expect(admission(1100).open).toBe(false);
});

it("rejects empty windows and invalid times", () => {
    const admission = { minLeadMs: 1, maxLeadMs: 2 };
    expect(() => drandAdmissionWindow(QUICKNET, round, 0, { ...admission, maxLeadMs: 1 })).toThrow(
        "Empty drand admission window",
    );
    const funding = { leadMs: 0, minLifetimeSeconds: 0 };
    for (const invalid of [-1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER]) {
        expect(() => drandFundingWindow(QUICKNET, invalid, funding)).toThrow(RangeError);
        expect(() => drandFundingWindow(QUICKNET, 5, { ...funding, leadMs: invalid })).toThrow(
            RangeError,
        );
        expect(() =>
            drandFundingWindow(QUICKNET, 5, { ...funding, minLifetimeSeconds: invalid }),
        ).toThrow(RangeError);
    }
    for (const invalid of [-1, 1.5, Infinity, NaN]) {
        expect(() => drandAdmissionWindow(QUICKNET, round, invalid, admission)).toThrow(RangeError);
        expect(() =>
            drandAdmissionWindow(QUICKNET, round, 0, { ...admission, maxLeadMs: invalid }),
        ).toThrow(RangeError);
        expect(() =>
            drandAdmissionWindow(QUICKNET, round, 0, { ...admission, minLeadMs: invalid }),
        ).toThrow(RangeError);
    }
});
