import { describe, it, expect, vi, afterEach } from "vitest";
import {
    classifyContractSigner,
    classifyAgainstSignerSet,
    signerSetFromInfo,
    isCooperativelyMigratable,
    signerRetiredBefore,
    toXOnlySignerHex,
} from "../src/wallet/signerRotation";
import type { OperatorInfo, DeprecatedSigner } from "../src/providers/ark";
import { RestOperatorProvider } from "../src/providers/ark";
import { jsonResponse } from "./helpers/response";

const ACTIVE = "aa".repeat(32);
const DEPRECATED_A = "bb".repeat(32);
const DEPRECATED_B = "cc".repeat(32);
const UNKNOWN = "dd".repeat(32);

// Minimal OperatorInfo carrying only the fields the classifier reads. A missing
// cutoffDate at a call site means "no cutoff" — normalized to the `0n` sentinel
// arkd advertises (non-nullable field), which classifies DUE_NOW.
function makeInfo(
    signerPubkey: string,
    deprecatedSigners: { pubkey: string; cutoffDate?: bigint }[] = [],
): OperatorInfo {
    const normalized: DeprecatedSigner[] = deprecatedSigners.map((s) => ({
        pubkey: s.pubkey,
        cutoffDate: s.cutoffDate ?? 0n,
    }));
    return { signerPubkey, deprecatedSigners: normalized } as unknown as OperatorInfo;
}

const NOW = 1_700_000_000; // fixed reference Unix time (seconds)

describe("signerRotation - classification", () => {
    it("classifies signers when a provider omits deprecated signers", () => {
        const info = { signerPubkey: ACTIVE } as OperatorInfo;
        expect(classifyContractSigner(ACTIVE, info, NOW).status).toBe("CURRENT");
        expect(classifyContractSigner(DEPRECATED_A, info, NOW).status).toBe("UNKNOWN_SIGNER");
    });

    it("classifies the active signer as current", () => {
        const info = makeInfo(ACTIVE, [{ pubkey: DEPRECATED_A, cutoffDate: BigInt(NOW + 1000) }]);
        const cls = classifyContractSigner(ACTIVE, info, NOW);
        expect(cls.status).toBe("CURRENT");
        expect(cls.signerPubKey).toBe(ACTIVE);
        expect(cls.cutoffDate).toBeUndefined();
    });

    it("classifies a deprecated signer with a future cutoff as migratable", () => {
        const cutoff = BigInt(NOW + 3600);
        const info = makeInfo(ACTIVE, [{ pubkey: DEPRECATED_A, cutoffDate: cutoff }]);
        const cls = classifyContractSigner(DEPRECATED_A, info, NOW);
        expect(cls.status).toBe("MIGRATABLE");
        expect(cls.cutoffDate).toBe(cutoff);
        expect(cls.secondsUntilCutoff).toBe(3600);
    });

    it("classifies a deprecated signer with no cutoff as dueNow", () => {
        const info = makeInfo(ACTIVE, [{ pubkey: DEPRECATED_A }]);
        const cls = classifyContractSigner(DEPRECATED_A, info, NOW);
        expect(cls.status).toBe("DUE_NOW");
        expect(cls.cutoffDate).toBeUndefined();
        expect(cls.secondsUntilCutoff).toBeUndefined();
    });

    it("classifies a deprecated signer whose cutoff has passed as expired", () => {
        const cutoff = BigInt(NOW - 10);
        const info = makeInfo(ACTIVE, [{ pubkey: DEPRECATED_A, cutoffDate: cutoff }]);
        const cls = classifyContractSigner(DEPRECATED_A, info, NOW);
        expect(cls.status).toBe("EXPIRED");
        expect(cls.secondsUntilCutoff).toBe(-10);
    });

    it("treats the exact cutoff instant as expired (window closed)", () => {
        const cutoff = BigInt(NOW);
        const info = makeInfo(ACTIVE, [{ pubkey: DEPRECATED_A, cutoffDate: cutoff }]);
        const cls = classifyContractSigner(DEPRECATED_A, info, NOW);
        expect(cls.status).toBe("EXPIRED");
        expect(cls.secondsUntilCutoff).toBe(0);
    });

    it("classifies an unadvertised signer as unknownSigner", () => {
        const info = makeInfo(ACTIVE, [{ pubkey: DEPRECATED_A, cutoffDate: BigInt(NOW + 1) }]);
        const cls = classifyContractSigner(UNKNOWN, info, NOW);
        expect(cls.status).toBe("UNKNOWN_SIGNER");
        expect(cls.cutoffDate).toBeUndefined();
    });

    it("normalizes a compressed (33-byte) deprecated signer to x-only for comparison", () => {
        const compressed = "03" + DEPRECATED_A; // 33-byte compressed form
        const info = makeInfo(ACTIVE, [{ pubkey: compressed }]);
        const cls = classifyContractSigner(DEPRECATED_A, info, NOW);
        // The contract stores the x-only key; the signer set must still match it.
        expect(cls.status).toBe("DUE_NOW");
        expect(cls.signerPubKey).toBe(DEPRECATED_A);
    });

    it("builds a signer set that dedupes/normalizes and supports multiple deprecated signers", () => {
        const info = makeInfo("02" + ACTIVE, [
            { pubkey: DEPRECATED_A, cutoffDate: BigInt(NOW + 100) },
            { pubkey: DEPRECATED_B },
        ]);
        const signerSet = signerSetFromInfo(info);
        expect(signerSet.active).toBe(ACTIVE);
        expect(signerSet.deprecated.size).toBe(2);
        expect(classifyAgainstSignerSet(DEPRECATED_A, signerSet, NOW).status).toBe("MIGRATABLE");
        expect(classifyAgainstSignerSet(DEPRECATED_B, signerSet, NOW).status).toBe("DUE_NOW");
    });

    it("exposes a cooperative-migratability predicate", () => {
        expect(isCooperativelyMigratable("MIGRATABLE")).toBe(true);
        expect(isCooperativelyMigratable("DUE_NOW")).toBe(true);
        expect(isCooperativelyMigratable("EXPIRED")).toBe(false);
        expect(isCooperativelyMigratable("UNKNOWN_SIGNER")).toBe(false);
        expect(isCooperativelyMigratable("CURRENT")).toBe(false);
    });

    it("rejects malformed signer key lengths", () => {
        expect(() => toXOnlySignerHex("aabb")).toThrow(/invalid signer pubkey length/);
    });

    it("rejects malformed compressed signer key prefixes", () => {
        expect(() => toXOnlySignerHex("00" + "aa".repeat(32))).toThrow(/signer key/);
    });
});

describe("signerRetiredBefore", () => {
    const DAY = 86_400;
    const BORN = 1_700_000_000;
    const birthday = new Date(BORN * 1000);

    it("retires a signer whose cutoff passed over 30 days before the birthday", () => {
        expect(signerRetiredBefore(BigInt(BORN - 31 * DAY), birthday)).toBe(true);
        expect(signerRetiredBefore((BORN - 31 * DAY) as unknown as bigint, birthday)).toBe(true);
    });

    it("keeps a signer whose cutoff falls within 30 days of the birthday, or after it", () => {
        expect(signerRetiredBefore(BigInt(BORN - 30 * DAY), birthday)).toBe(false);
        expect(signerRetiredBefore(BigInt(BORN + DAY), birthday)).toBe(false);
    });

    it("fails open without an advertised cutoff or a usable birthday", () => {
        expect(signerRetiredBefore(0n, birthday)).toBe(false);
        expect(signerRetiredBefore(1n, undefined)).toBe(false);
        expect(signerRetiredBefore(1n, new Date(Number.NaN))).toBe(false);
    });

    it("fails open for a birthday in the future, minted under a wrong clock", () => {
        expect(signerRetiredBefore(1n, new Date(Date.now() + 60_000))).toBe(false);
        expect(signerRetiredBefore(0n, new Date(Date.now() + 60_000), 1)).toBe(false);
    });

    describe("with a pinned retirement date", () => {
        it("retires a signer pinned before the birthday, whatever its cutoff", () => {
            expect(signerRetiredBefore(0n, birthday, BORN - 1)).toBe(true);
            expect(signerRetiredBefore(BigInt(BORN + DAY), birthday, BORN - 1)).toBe(true);
        });

        it("applies no margin to the pinned date, and keeps the signer at equality", () => {
            expect(signerRetiredBefore(0n, birthday, BORN)).toBe(false);
            expect(signerRetiredBefore(0n, birthday, BORN + 1)).toBe(false);
        });

        it("still applies the cutoff test when the pinned date does not retire it", () => {
            expect(signerRetiredBefore(BigInt(BORN - 31 * DAY), birthday, BORN)).toBe(true);
        });

        it("fails open without a usable birthday", () => {
            expect(signerRetiredBefore(0n, undefined, 1)).toBe(false);
            expect(signerRetiredBefore(0n, new Date(Number.NaN), 1)).toBe(false);
        });
    });
});

describe("RestOperatorProvider.getInfo - deprecated signer parsing", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    const stubInfo = (body: Record<string, unknown>) => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => jsonResponse(body, { statusText: "OK" })),
        );
    };

    it("defaults a missing cutoffDate to the 0n sentinel (never undefined)", async () => {
        // arkd advertises cutoffDate as a non-nullable field, so the SDK models
        // it as always-present. A genuinely missing field defaults to 0n.
        stubInfo({
            signerPubkey: ACTIVE,
            deprecatedSigners: [{ pubkey: DEPRECATED_A }],
        });
        const info = await new RestOperatorProvider("http://localhost:7070").getInfo();
        expect(info.deprecatedSigners).toHaveLength(1);
        expect(info.deprecatedSigners[0].pubkey).toBe(DEPRECATED_A);
        expect(info.deprecatedSigners[0].cutoffDate).toBe(0n);
    });

    it("parses a real (non-zero) cutoffDate as a bigint", async () => {
        stubInfo({
            signerPubkey: ACTIVE,
            deprecatedSigners: [{ pubkey: DEPRECATED_A, cutoffDate: 1_700_000_000 }],
        });
        const info = await new RestOperatorProvider("http://localhost:7070").getInfo();
        expect(info.deprecatedSigners[0].cutoffDate).toBe(1_700_000_000n);
    });

    it("parses a zero cutoffDate as 0n and classifies DUE_NOW", async () => {
        // arkd's grpc-gateway marshals an UNSET cutoff_date as "0" over REST
        // (EmitUnpopulated), and arkd's "no cutoff" sentinel is 0 too — so a real
        // rotated server reports `cutoffDate: "0"`. The SDK keeps it as 0n (never
        // undefined); the classifier maps 0n to DUE_NOW (not EXPIRED at epoch).
        stubInfo({
            signerPubkey: ACTIVE,
            deprecatedSigners: [{ pubkey: DEPRECATED_A, cutoffDate: "0" }],
        });
        const info = await new RestOperatorProvider("http://localhost:7070").getInfo();
        expect(info.deprecatedSigners[0].cutoffDate).toBe(0n);

        const cls = classifyContractSigner(DEPRECATED_A, info, NOW);
        expect(cls.status).toBe("DUE_NOW");
        expect(cls.cutoffDate).toBeUndefined();
    });

    it("defaults deprecatedSigners to an empty array when absent", async () => {
        stubInfo({ signerPubkey: ACTIVE });
        const info = await new RestOperatorProvider("http://localhost:7070").getInfo();
        expect(info.deprecatedSigners).toEqual([]);
    });
});
