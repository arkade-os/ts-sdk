import { describe, expect, it } from "vitest";
import {
    MAX_TOKEN_VAULT_FEE_BPS,
    quoteVaultDeposit,
    quoteVaultWithdrawal,
    validateTokenVaultFees,
} from "../src/token-vault";

describe("token vault quotes", () => {
    it("rounds the deposit fee up and the share mint down", () => {
        expect(quoteVaultDeposit(10_001n, 100_000n, 1_003n, 150)).toEqual({
            feeSats: 16n,
            mintedShares: 9_869n,
            nextSupply: 109_869n,
            nextNavSats: 11_004n,
        });
    });

    it("charges a rounded fee against the floored gross payout", () => {
        expect(quoteVaultWithdrawal(10_013n, 100_000n, 9_997n, 123)).toEqual({
            feeSats: 13n,
            grossSats: 1_000n,
            payoutSats: 987n,
            nextSupply: 90_003n,
            nextNavSats: 9_026n,
        });
    });

    it("pays every remaining sat of NAV on the final share burn", () => {
        expect(quoteVaultWithdrawal(10_013n, 100_000n, 100_000n, MAX_TOKEN_VAULT_FEE_BPS)).toEqual({
            feeSats: 0n,
            grossSats: 10_013n,
            payoutSats: 10_013n,
            nextSupply: 0n,
            nextNavSats: 0n,
        });
    });

    it.each([0, 1, 150, MAX_TOKEN_VAULT_FEE_BPS])(
        "preserves remaining shareholders' NAV per unit at %i bps",
        (bps) => {
            const nav = 80_030n;
            const supply = 51_033_000n;
            const amount = 10_001n;
            const deposit = quoteVaultDeposit(nav, supply, amount, bps);
            expect(deposit.nextNavSats * supply).toBeGreaterThanOrEqual(nav * deposit.nextSupply);
            const withdrawal = quoteVaultWithdrawal(
                deposit.nextNavSats,
                deposit.nextSupply,
                deposit.mintedShares,
                bps,
            );
            expect(withdrawal.payoutSats).toBeLessThanOrEqual(amount);
            expect(withdrawal.nextNavSats * deposit.nextSupply).toBeGreaterThanOrEqual(
                deposit.nextNavSats * withdrawal.nextSupply,
            );
        },
    );

    it("returns exact zero-fee quotes and preserves zero after rounding", () => {
        expect(quoteVaultDeposit(10n, 10n, 1n).mintedShares).toBe(1n);
        expect(quoteVaultWithdrawal(10n, 10n, 1n).payoutSats).toBe(1n);
        expect(quoteVaultDeposit(10n, 10n, 1n, 1).mintedShares).toBe(0n);
        expect(quoteVaultWithdrawal(10n, 10n, 1n, 1).payoutSats).toBe(0n);
        expect(quoteVaultWithdrawal(10n, 10n, 0n, 1).nextSupply).toBe(10n);
    });

    it("keeps share arithmetic exact beyond Number.MAX_SAFE_INTEGER", () => {
        const nav = 100_000n;
        const supply = BigInt(Number.MAX_SAFE_INTEGER) + 1_777n;
        const quote = quoteVaultDeposit(nav, supply, 10_000n, 1000);
        expect(quote.mintedShares).toBe((supply * 9n) / 100n);
        expect(quote.nextSupply).toBe(supply + (supply * 9n) / 100n);
    });

    it("validates and copies the fee policy", () => {
        const policy = { depositFeeBps: 0, withdrawalFeeBps: MAX_TOKEN_VAULT_FEE_BPS };
        const fees = validateTokenVaultFees(policy);
        expect(fees).toEqual(policy);
        expect(fees).not.toBe(policy);
        for (const invalid of [-1, 1.5, 1001, Number.NaN]) {
            expect(() => validateTokenVaultFees({ ...policy, depositFeeBps: invalid })).toThrow();
            expect(() =>
                validateTokenVaultFees({ ...policy, withdrawalFeeBps: invalid }),
            ).toThrow();
        }
    });

    it("rejects unusable positions, invalid amounts, and invalid fees on final redemption", () => {
        expect(() => quoteVaultDeposit(10n, 0n, 1n)).toThrow();
        expect(() => quoteVaultDeposit(10n, 10n, 0n)).toThrow();
        expect(() => quoteVaultWithdrawal(0n, 10n, 1n)).toThrow();
        expect(() => quoteVaultWithdrawal(10n, 10n, -1n)).toThrow();
        expect(() => quoteVaultWithdrawal(10n, 10n, 11n)).toThrow();
        expect(() => quoteVaultWithdrawal(10n, 10n, 10n, 1001)).toThrow();
    });
});
