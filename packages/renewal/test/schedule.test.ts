import { describe, expect, it } from "vitest";
import { renewalSchedule } from "../src";

describe("renewalSchedule", () => {
    const policy = { beforeExpirySeconds: 7200, fallbackDelaySeconds: 600 };

    it("computes time-based renewal and fallback in Unix milliseconds", () => {
        const expiresAt = 1_797_500_000_000;
        expect(renewalSchedule({ ...policy, expiresAt, expiresAtHeight: null })).toEqual({
            kind: "time",
            expiresAt,
            opensAt: expiresAt - 7_200_000,
            fallbackAt: expiresAt - 6_600_000,
        });
        expect(
            renewalSchedule({ ...policy, expiresAt: 7_200_000, fallbackDelaySeconds: 0 }),
        ).toEqual({
            kind: "time",
            expiresAt: 7_200_000,
            opensAt: 0,
            fallbackAt: 0,
        });
    });

    it("returns the block height without assuming a timestamp", () => {
        expect(renewalSchedule({ ...policy, expiresAt: null, expiresAtHeight: 950_000 })).toEqual({
            kind: "height",
            expiresAtHeight: 950_000,
        });
    });

    it.each([null, 0, -1, 7_199_999, 7_200_000.1, NaN, Infinity, 8_640_000_000_000_001])(
        "returns unknown for expiry %s",
        (expiresAt) => {
            expect(renewalSchedule({ ...policy, expiresAt })).toEqual({ kind: "unknown" });
        },
    );

    it.each([0, -1, 2.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
        "returns unknown for height %s",
        (expiresAtHeight) => {
            expect(renewalSchedule({ ...policy, expiresAt: null, expiresAtHeight })).toEqual({
                kind: "unknown",
            });
        },
    );

    it("returns unknown when both expiry units are supplied", () => {
        expect(
            renewalSchedule({ ...policy, expiresAt: 1_797_500_000_000, expiresAtHeight: 950_000 }),
        ).toEqual({ kind: "unknown" });
    });

    it.each([
        { beforeExpirySeconds: 0 },
        { beforeExpirySeconds: -1 },
        { beforeExpirySeconds: 7200.5 },
        { beforeExpirySeconds: Number.MAX_SAFE_INTEGER },
        { fallbackDelaySeconds: -1 },
        { fallbackDelaySeconds: 600.5 },
        { fallbackDelaySeconds: 7200 },
        { fallbackDelaySeconds: 7201 },
        { fallbackDelaySeconds: Infinity },
    ])("rejects invalid policy %j", (override) => {
        expect(() => renewalSchedule({ ...policy, ...override, expiresAt: null })).toThrow(
            RangeError,
        );
    });
});
