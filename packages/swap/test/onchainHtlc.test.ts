/**
 * The L1 side of the onchain corridor. The golden test pins the taproot HTLC
 * byte-for-byte — like the program-artifact goldens, any drift here changes
 * addresses on BOTH sides of a swap and needs coordinated trader/solver
 * deployment (see "Breaking changes" in the README; a mismatch refuses quotes
 * at the compare-only address check, it does not lose funds).
 * The builder tests verify real BIP-341
 * script-path spends end to end: recomputed sighash, valid schnorr signature,
 * preimage recoverable from the witness.
 */
import { describe, expect, it, vi } from "vitest";
import { hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import * as btc from "@scure/btc-signer";

import {
    LOCKTIME_THRESHOLD,
    ONCHAIN_CLAIM_MARGIN_SECONDS,
    ONCHAIN_CLAIM_VSIZE,
    ONCHAIN_DUST_SATS,
    awaitOnchainFill,
    buildHtlcClaim,
    buildHtlcRefund,
    claimOnchainFill,
    classifyOnchainHtlc,
    extractPreimage,
    findClaimedFunding,
    newPreimage,
    nextClaimFeeRate,
    onchainHtlcScript,
    paymentHashOf,
    type ChainSource,
    type ChainUtxo,
} from "../src/onchainHtlc";
import { covenantOnchainHtlc } from "../src/unifiedOnchainHtlc";
import { l1Spend } from "./helpers/l1Spend";

const priv = (fill: number): Uint8Array => new Uint8Array(32).fill(fill);
const key = (fill: number): Uint8Array => schnorr.getPublicKey(priv(fill));

const PREIMAGE = new Uint8Array(32).fill(7);
const PAYMENT_HASH = paymentHashOf(PREIMAGE);
const LOCKTIME = 1_800_000_000;

const legacyHtlc = () =>
    onchainHtlcScript(
        {
            paymentHash: PAYMENT_HASH,
            claimKey: key(1),
            refundKey: key(3),
            refundLocktime: LOCKTIME,
        },
        "bitcoin",
    );

const UTXO = { txid: "11".repeat(32), vout: 0, amount: 100_000n };
const PAYOUT = Uint8Array.from([0x51, 0x20, ...key(5)]);

const htlc = () =>
    covenantOnchainHtlc(
        {
            paymentHash: PAYMENT_HASH,
            claimKey: key(1),
            refundKey: key(3),
            refundLocktime: LOCKTIME,
        },
        {
            serverKey: hex.encode(key(9)),
            payoutPkScript: hex.encode(PAYOUT),
            refundPkScript: hex.encode(Uint8Array.from([0x51, 0x20, ...key(3)])),
            refundDelay: 8192,
            claimDelay: 8704,
            maxNetworkFee: "1000",
            boardingExitDelay: 4096,
        },
        UTXO.amount,
        "bitcoin",
    );

const SPEND_FEE = 400n;
const spendOf = (witness: Uint8Array[]) => l1Spend(UTXO, witness, PAYOUT, SPEND_FEE);

const signWith =
    (fill: number) =>
    async (sighash: Uint8Array): Promise<Uint8Array> =>
        schnorr.sign(sighash, priv(fill));

describe("onchainHtlcScript — golden", () => {
    it("derives the pinned address and scriptPubKey", () => {
        const h = legacyHtlc();
        expect(h.address).toBe("bc1pha7jrk3203ypttdk866vhdjlznzpd92esp0vdlfgw2plmjsxpwwq7wecyt");
        expect(hex.encode(h.pkScript)).toBe(
            "5120bf7d21da2a7c4815adb63eb4cbb65f14c4169559805ec6fd287283fdca060b9c",
        );
    });

    it("compiles the two leaves and control blocks, byte for byte", () => {
        const h = legacyHtlc();
        // SIZE 32 EQUALVERIFY HASH160 <ripemd160(sha256(P))> EQUALVERIFY
        // <claimKey> CHECKSIG — the length gate pins the witness preimage to
        // exactly 32 bytes before it's hashed; the hash itself is the SAME
        // h160 the Arkade leaf commits to — one P unlocks both sides.
        expect(hex.encode(h.leaves.claim)).toBe(
            "82012088a914b566a3eecce809896361988823cd2f423fe800e788" + `20${hex.encode(key(1))}ac`,
        );
        // <locktime> CLTV DROP <refundKey> CHECKSIG — untouched by the claim-side change.
        expect(hex.encode(h.leaves.refund)).toBe(`0400d2496bb17520${hex.encode(key(3))}ac`);
        // NUMS internal key — no key-path spend exists. Both control blocks
        // changed even though only the claim leaf's script did: each control
        // block's merkle path includes the OTHER leaf's hash as a sibling.
        expect(hex.encode(h.controlBlocks.claim)).toBe(
            "c150929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0" +
                "439b655bf27409423fc603101d15f5eeed93bb09bc080a21d1ddeee7bc207202",
        );
        expect(hex.encode(h.controlBlocks.refund)).toBe(
            "c150929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0" +
                "4c0d6c2942558916bf08e1671b9a1392d49d076475da1a7962b194706804d19c",
        );
    });

    it("rejects malformed keys and locktimes", () => {
        expect(() =>
            onchainHtlcScript(
                {
                    paymentHash: PAYMENT_HASH,
                    claimKey: key(1).slice(1),
                    refundKey: key(3),
                    refundLocktime: LOCKTIME,
                },
                "bitcoin",
            ),
        ).toThrow(/x-only/);
        expect(() =>
            onchainHtlcScript(
                {
                    paymentHash: PAYMENT_HASH,
                    claimKey: key(1),
                    refundKey: key(3),
                    refundLocktime: 0,
                },
                "bitcoin",
            ),
        ).toThrow(/positive/);
    });

    it("rejects a refundLocktime outside BIP65's timestamp range, and accepts both bounds", () => {
        // Below BIP65's threshold consensus reads the value as a block height,
        // so the refund leaf would mature at block ~500 million. 500_000_000 is
        // 1985-07-05 — a timestamp, and the last value that is one.
        const params = (refundLocktime: number) => ({
            paymentHash: PAYMENT_HASH,
            claimKey: key(1),
            refundKey: key(3),
            refundLocktime,
        });
        expect(() => onchainHtlcScript(params(499_999_999), "bitcoin")).toThrow(
            /below LOCKTIME_THRESHOLD/,
        );
        expect(onchainHtlcScript(params(LOCKTIME_THRESHOLD), "bitcoin").refundLocktime).toBe(
            LOCKTIME_THRESHOLD,
        );
        expect(() => onchainHtlcScript(params(2 ** 32), "bitcoin")).toThrow(/uint32/);
        expect(onchainHtlcScript(params(0xffffffff), "bitcoin").refundLocktime).toBe(0xffffffff);
    });

    it("rejects a network it cannot build for, rather than defaulting to mainnet", () => {
        // `btc.p2tr` reads an absent network as mainnet, so a garbled value
        // would come back as a valid-looking `bc1p…` address for what was meant
        // to be a regtest HTLC. The output key is network-independent, so the
        // leaves and pkScript would still be right and only the address would
        // lie — the worst shape for this to fail in.
        const params = {
            paymentHash: PAYMENT_HASH,
            claimKey: key(1),
            refundKey: key(3),
            refundLocktime: LOCKTIME,
        };
        expect(() => onchainHtlcScript(params, "signet" as never)).toThrow(/unknown L1 network/);
        expect(() => onchainHtlcScript(params, undefined as never)).toThrow(/unknown L1 network/);
    });
});

describe("buildHtlcClaim", () => {
    it("builds a valid script-path spend whose witness reveals P", async () => {
        const h = legacyHtlc();
        const spend = await buildHtlcClaim({
            htlc: h,
            utxo: UTXO,
            preimage: PREIMAGE,
            payoutPkScript: PAYOUT,
            feeRateSatVb: 2,
            sign: signWith(1),
        });

        const tx = btc.Transaction.fromRaw(hex.decode(spend.txHex), {
            allowUnknownInputs: true,
            allowUnknownOutputs: true,
        });
        expect(tx.id).toBe(spend.txid);
        expect(tx.getOutput(0).amount).toBe(spend.payoutAmount);
        expect(spend.payoutAmount).toBeLessThan(UTXO.amount);
        expect(spend.payoutAmount).toBeGreaterThan(UTXO.amount - 1000n);

        // The signature verifies against the recomputed BIP-341 sighash.
        const witness = tx.getInput(0).finalScriptWitness!;
        expect(witness).toHaveLength(4);
        const sighash = tx.preimageWitnessV1(
            0,
            [h.pkScript],
            btc.SigHash.DEFAULT,
            [UTXO.amount],
            undefined,
            h.leaves.claim,
            0xc0,
        );
        expect(schnorr.verify(witness[0]!, sighash, key(1))).toBe(true);
        expect(hex.encode(witness[1]!)).toBe(hex.encode(PREIMAGE));

        // The published preimage is recoverable — the receipt.
        expect(hex.encode(extractPreimage(spend.txHex, PAYMENT_HASH)!)).toBe(hex.encode(PREIMAGE));
    });

    it("costs what ONCHAIN_CLAIM_VSIZE prices it at, on the widest standard payout", async () => {
        // The rail quotes this fee before the claim exists, so the constant and
        // the builder have to move together. `PAYOUT` is P2TR — the largest
        // standard output script, and the one the constant is sized against, so
        // a rail's estimate never under-charges the recipient's payout.
        const spend = await buildHtlcClaim({
            htlc: legacyHtlc(),
            utxo: UTXO,
            preimage: PREIMAGE,
            payoutPkScript: PAYOUT,
            feeRateSatVb: 1,
            sign: signWith(1),
        });
        expect(UTXO.amount - spend.payoutAmount).toBe(BigInt(ONCHAIN_CLAIM_VSIZE));
    });

    it("refuses a preimage that does not match the HTLC", async () => {
        await expect(
            buildHtlcClaim({
                htlc: legacyHtlc(),
                utxo: UTXO,
                preimage: newPreimage(),
                payoutPkScript: PAYOUT,
                feeRateSatVb: 2,
                sign: signWith(1),
            }),
        ).rejects.toThrow(/does not hash/);
    });

    it("refuses to build below the dust limit", async () => {
        await expect(
            buildHtlcClaim({
                htlc: legacyHtlc(),
                utxo: { ...UTXO, amount: 600n },
                preimage: PREIMAGE,
                payoutPkScript: PAYOUT,
                feeRateSatVb: 2,
                sign: signWith(1),
            }),
        ).rejects.toThrow(/dust/);
    });

    it("rejects a signer that returns the wrong signature size", async () => {
        await expect(
            buildHtlcClaim({
                htlc: legacyHtlc(),
                utxo: UTXO,
                preimage: PREIMAGE,
                payoutPkScript: PAYOUT,
                feeRateSatVb: 2,
                sign: async () => new Uint8Array(63),
            }),
        ).rejects.toThrow(/64-byte/);
    });
});

describe("buildHtlcRefund", () => {
    it("sets nLockTime, enables it via sequence, and signs the refund leaf", async () => {
        const h = legacyHtlc();
        const spend = await buildHtlcRefund({
            htlc: h,
            utxo: UTXO,
            payoutPkScript: PAYOUT,
            feeRateSatVb: 2,
            sign: signWith(3),
        });
        const tx = btc.Transaction.fromRaw(hex.decode(spend.txHex), {
            allowUnknownInputs: true,
            allowUnknownOutputs: true,
        });
        expect(tx.lockTime).toBe(LOCKTIME);
        expect(tx.getInput(0).sequence).toBe(0xfffffffe);
        const witness = tx.getInput(0).finalScriptWitness!;
        expect(witness).toHaveLength(3);
        const sighash = tx.preimageWitnessV1(
            0,
            [h.pkScript],
            btc.SigHash.DEFAULT,
            [UTXO.amount],
            undefined,
            h.leaves.refund,
            0xc0,
        );
        expect(schnorr.verify(witness[0]!, sighash, key(3))).toBe(true);
        // A refund reveals nothing.
        expect(extractPreimage(spend.txHex, PAYMENT_HASH)).toBeNull();
    });
});

describe("extractPreimage", () => {
    it("returns null on garbage", () => {
        expect(extractPreimage("not-hex", PAYMENT_HASH)).toBeNull();
    });
});

/** A scripted ChainSource: a mutable fake standing in for esplora. */
const fakeChain = (state: {
    utxos?: ChainUtxo[];
    spend?: { txHex: string } | null;
    mtp?: number;
}): ChainSource & { broadcasts: string[] } => ({
    broadcasts: [] as string[],
    async getScriptUtxos() {
        return state.utxos ?? [];
    },
    async getSpendingTx() {
        return state.spend ?? null;
    },
    async broadcast(txHex: string) {
        this.broadcasts.push(txHex);
        return "aa".repeat(32);
    },
    async getMtp() {
        return state.mtp ?? 0;
    },
});

describe("awaitOnchainFill", () => {
    it("resolves once a UTXO reaches depth, preferring the largest", async () => {
        const state: { utxos?: ChainUtxo[] } = { utxos: [] };
        const chain = fakeChain(state);
        setTimeout(() => {
            state.utxos = [
                { ...UTXO, amount: 1_000n, confirmations: 2 },
                { ...UTXO, vout: 1, confirmations: 2 },
            ];
        }, 5);
        const utxo = await awaitOnchainFill(chain, legacyHtlc(), 2, { pollMs: 1 });
        expect(utxo.amount).toBe(UTXO.amount);
    });

    it("times out with the fill_timeout reason", async () => {
        await expect(
            awaitOnchainFill(fakeChain({}), legacyHtlc(), 1, { pollMs: 1, deadline: 1 }),
        ).rejects.toMatchObject({ reason: "fill_timeout" });
    });
});

describe("claimOnchainFill", () => {
    it("claims when the window is safe", async () => {
        const chain = fakeChain({});
        const result = await claimOnchainFill(chain, {
            htlc: legacyHtlc(),
            utxo: UTXO,
            preimage: PREIMAGE,
            payoutPkScript: PAYOUT,
            feeRateSatVb: 2,
            sign: signWith(1),
            now: LOCKTIME - ONCHAIN_CLAIM_MARGIN_SECONDS - 60,
        });
        expect(chain.broadcasts).toHaveLength(1);
        expect(result.payoutAmount).toBeGreaterThan(0n);
    });

    it("refuses to publish P into the counterparty's refund window", async () => {
        await expect(
            claimOnchainFill(fakeChain({}), {
                htlc: legacyHtlc(),
                utxo: UTXO,
                preimage: PREIMAGE,
                payoutPkScript: PAYOUT,
                feeRateSatVb: 2,
                sign: signWith(1),
                now: LOCKTIME - ONCHAIN_CLAIM_MARGIN_SECONDS + 1,
            }),
        ).rejects.toMatchObject({ reason: "claim_window_closed" });
    });

    it("re-publishes inside that window once P is already public", async () => {
        const chain = fakeChain({});
        await claimOnchainFill(chain, {
            htlc: legacyHtlc(),
            utxo: UTXO,
            preimage: PREIMAGE,
            payoutPkScript: PAYOUT,
            feeRateSatVb: 2,
            sign: signWith(1),
            now: LOCKTIME - 1,
            republish: true,
        });
        expect(chain.broadcasts).toHaveLength(1);
    });
});

describe("nextClaimFeeRate", () => {
    const rate = (over: Partial<Parameters<typeof nextClaimFeeRate>[0]> = {}) =>
        nextClaimFeeRate({ configuredSatVb: 1, utxoAmount: UTXO.amount, ...over });

    it("takes a live estimate over the agreed floor, and the floor when there is none", () => {
        expect(rate({ estimateSatVb: 12 })).toBe(12);
        expect(rate({ configuredSatVb: 20, estimateSatVb: 12 })).toBe(20);
        expect(rate()).toBe(1);
    });

    it("re-broadcasts at the rate already out there, so the same transaction is rebuilt", () => {
        expect(rate({ lastSatVb: 4, estimateSatVb: 2 })).toBe(4);
    });

    it("re-broadcasts over a risen estimate, which is what drops a claim", () => {
        expect(rate({ lastSatVb: 4, estimateSatVb: 60 })).toBe(60);
    });

    it("bumps by at least half again, and by at least one sat/vB", () => {
        expect(rate({ lastSatVb: 4, bump: true })).toBe(6);
        // 1.5x of 1 rounds to 2 either way; the +1 is what moves a rate halving cannot.
        expect(rate({ lastSatVb: 1, bump: true })).toBe(2);
        expect(rate({ lastSatVb: 4, bump: true, estimateSatVb: 30 })).toBe(30);
    });

    it("never bumps the payout under dust, and never below what is already out there", () => {
        const affordable = Number((UTXO.amount - ONCHAIN_DUST_SATS) / BigInt(ONCHAIN_CLAIM_VSIZE));
        expect(rate({ lastSatVb: 500, bump: true, estimateSatVb: 9_000 })).toBe(affordable);
        expect(rate({ lastSatVb: affordable + 10, bump: true })).toBe(affordable + 10);
    });
});

describe("classifyOnchainHtlc", () => {
    const funded = (confirmations: number): ChainUtxo => ({ ...UTXO, confirmations });

    it("walks every phase from chain state", async () => {
        const h = htlc();
        expect(await classifyOnchainHtlc(fakeChain({}), { htlc: h, minConfirmations: 2 })).toEqual({
            phase: "unfunded",
        });
        expect(
            (
                await classifyOnchainHtlc(fakeChain({ utxos: [funded(1)] }), {
                    htlc: h,
                    minConfirmations: 2,
                })
            ).phase,
        ).toBe("awaiting_confirmations");
        expect(
            (
                await classifyOnchainHtlc(fakeChain({ utxos: [funded(2)], mtp: LOCKTIME - 1 }), {
                    htlc: h,
                    minConfirmations: 2,
                })
            ).phase,
        ).toBe("claimable");
        expect(
            (
                await classifyOnchainHtlc(fakeChain({ utxos: [funded(2)], mtp: LOCKTIME }), {
                    htlc: h,
                    minConfirmations: 2,
                })
            ).phase,
        ).toBe("refundable");
    });

    it("classifies a spent HTLC as claimed (with P) or swept, from the stored outpoint", async () => {
        const h = htlc();
        const claim = spendOf([PREIMAGE]);
        const claimed = await classifyOnchainHtlc(fakeChain({ spend: { txHex: claim.txHex } }), {
            htlc: h,
            minConfirmations: 2,
            funding: { txid: UTXO.txid, vout: UTXO.vout },
        });
        expect(claimed.phase).toBe("claimed");
        if (claimed.phase === "claimed") {
            expect(hex.encode(claimed.preimage)).toBe(hex.encode(PREIMAGE));
            expect(claimed.txid).toBe(claim.txid);
        }

        const refund = spendOf([new Uint8Array(64)]);
        const swept = await classifyOnchainHtlc(fakeChain({ spend: { txHex: refund.txHex } }), {
            htlc: h,
            minConfirmations: 2,
            funding: { txid: UTXO.txid, vout: UTXO.vout },
        });
        expect(swept.phase).toBe("swept");

        // Without the stored outpoint a spent HTLC is indistinguishable from
        // an unfunded one — the reason persisting before funding is mandatory.
        expect(
            (
                await classifyOnchainHtlc(fakeChain({ spend: { txHex: claim.txHex } }), {
                    htlc: h,
                    minConfirmations: 2,
                })
            ).phase,
        ).toBe("unfunded");
    });

    it("classifies a confirmed output ahead of a larger one that has not confirmed", async () => {
        const decoy = { ...UTXO, txid: "22".repeat(32), amount: 1_000_000n, confirmations: 0 };
        const phase = await classifyOnchainHtlc(
            fakeChain({ utxos: [decoy, funded(6)], mtp: LOCKTIME - 1 }),
            { htlc: htlc(), minConfirmations: 2, funding: { txid: UTXO.txid, vout: UTXO.vout } },
        );
        expect(phase).toEqual({ phase: "claimable", utxo: funded(6) });
    });

    it("reads the recorded outpoint's spend past another output at its script", async () => {
        const h = htlc();
        const claim = spendOf([PREIMAGE]);
        const other = { txid: "22".repeat(32), vout: 0, amount: 1_000n, confirmations: 6 };
        const phase = await classifyOnchainHtlc(
            fakeChain({ utxos: [other], spend: { txHex: claim.txHex } }),
            { htlc: h, minConfirmations: 2, funding: { txid: UTXO.txid, vout: UTXO.vout } },
        );
        expect(phase.phase).toBe("claimed");
    });
});

describe("findClaimedFunding", () => {
    const output = (fill: string, amount: bigint = UTXO.amount) => ({
        txid: fill.repeat(32),
        vout: 0,
        amount,
    });
    const found = (fill: string) => ({ ...output(fill), amount: Number(UTXO.amount) });
    const claimed = (fill: string) => expect.objectContaining({ funding: found(fill) });

    const claimSpend = () => spendOf([PREIMAGE]);

    const history = (
        outputs: ReturnType<typeof output>[],
        spend: { txHex: string } | null = null,
    ) => {
        const getSpendingTx = vi.fn(async (_txid: string, _vout: number) => spend);
        const chain: ChainSource = {
            ...fakeChain({}),
            getScriptFundings: async () => outputs,
            getSpendingTx,
        };
        return { chain, getSpendingTx };
    };

    const search = (chain: ChainSource) => findClaimedFunding(chain, htlc(), Number(UTXO.amount));

    it("finds nothing through a source that cannot read the history", async () => {
        const chain = fakeChain({ spend: { txHex: claimSpend().txHex } });
        expect(await search(chain)).toBeUndefined();
    });

    it("names the fill whose spend reveals P, and the claim's rate", async () => {
        const claim = claimSpend();
        const { chain } = history([output("22")], claim);
        expect(await search(chain)).toEqual({
            funding: found("22"),
            txid: claim.txid,
            feeRateSatVb: Number(SPEND_FEE) / claim.vsize,
        });
    });

    it("skips an output below the agreed amount without a lookup", async () => {
        const dust = output("33", ONCHAIN_DUST_SATS);
        const spend = claimSpend();

        const alone = history([dust], spend);
        expect(await search(alone.chain)).toBeUndefined();
        expect(alone.getSpendingTx).not.toHaveBeenCalled();

        const beside = history([dust, output("22")], spend);
        expect(await search(beside.chain)).toEqual(claimed("22"));
        expect(beside.getSpendingTx.mock.calls.map(([txid]) => txid)).toEqual([found("22").txid]);
    });

    it("does not adopt a fill the solver refunded", async () => {
        const refund = spendOf([new Uint8Array(64)]);
        const { chain } = history([output("22")], refund);
        expect(await search(chain)).toBeUndefined();
    });

    it("looks up the spends of only the three largest fills", async () => {
        const { chain, getSpendingTx } = history(
            [1n, 4n, 2n, 3n].map((extra) => output(`4${extra}`, UTXO.amount + extra)),
        );
        expect(await search(chain)).toBeUndefined();
        expect(getSpendingTx.mock.calls.map(([txid]) => txid)).toEqual(
            ["44", "43", "42"].map((fill) => fill.repeat(32)),
        );
    });
});
