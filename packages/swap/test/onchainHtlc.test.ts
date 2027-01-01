/** The L1 side of the onchain corridor: fill watching, spend classification, preimage recovery. */
import { describe, expect, it, vi } from "vitest";
import { hex } from "@scure/base";
import { Transaction } from "@scure/btc-signer";
import { schnorr } from "@noble/curves/secp256k1.js";

import {
    LOCKTIME_THRESHOLD,
    ONCHAIN_DUST_SATS,
    awaitOnchainFill,
    classifyOnchainHtlc,
    extractPreimage,
    findClaimedFunding,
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

const UTXO = { txid: "11".repeat(32), vout: 0, amount: 100_000n };
const PAYOUT = Uint8Array.from([0x51, 0x20, ...key(5)]);

const htlc = (refundLocktime = LOCKTIME, version?: "unified-htlc-v2") =>
    covenantOnchainHtlc(
        { paymentHash: PAYMENT_HASH, claimKey: key(1), refundKey: key(3), refundLocktime },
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
        version,
    );

const SPEND_FEE = 400n;
const spendOf = (witness: Uint8Array[]) => l1Spend(UTXO, witness, PAYOUT, SPEND_FEE);

describe("covenantOnchainHtlc", () => {
    it("rejects a refundLocktime outside BIP65's timestamp range, and accepts both bounds", () => {
        expect(() => htlc(LOCKTIME_THRESHOLD - 1)).toThrow(/uint32 timestamp/);
        expect(htlc(LOCKTIME_THRESHOLD).refundLocktime).toBe(LOCKTIME_THRESHOLD);
        expect(() => htlc(2 ** 32)).toThrow(/uint32 timestamp/);
        expect(htlc(0xffffffff).refundLocktime).toBe(0xffffffff);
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
        const utxo = await awaitOnchainFill(chain, htlc(), 2, { pollMs: 1 });
        expect(utxo.amount).toBe(UTXO.amount);
    });

    it("times out with the fill_timeout reason", async () => {
        await expect(
            awaitOnchainFill(fakeChain({}), htlc(), 1, { pollMs: 1, deadline: 1 }),
        ).rejects.toMatchObject({ reason: "fill_timeout" });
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

    it.each([
        ["swept", 99_000n, 99_000n, 0],
        ["claimed", 98_999n, 99_000n, 1],
        ["unfunded", 99_000n, 98_999n, 1],
    ] as const)(
        "classifies a batched v2 spend as %s even with the reversed txid at another input",
        async (expected, first, second, revealedAt) => {
            const funding = { txid: "0123456789abcdef".repeat(4), vout: 3 };
            const reversedTxid = hex.encode(hex.decode(funding.txid).reverse());
            const tx = new Transaction({ allowUnknownInputs: true });
            tx.addOutput({ script: PAYOUT, amount: first });
            tx.addOutput({ script: PAYOUT, amount: second });
            tx.addInput({ txid: reversedTxid, index: funding.vout });
            tx.addInput({ txid: funding.txid, index: funding.vout });
            for (const i of [0, 1]) {
                tx.updateInput(i, {
                    finalScriptWitness: [i === revealedAt ? PREIMAGE : new Uint8Array(64)],
                });
            }
            const phase = await classifyOnchainHtlc(fakeChain({ spend: { txHex: tx.hex } }), {
                htlc: htlc(LOCKTIME, "unified-htlc-v2"),
                minConfirmations: 2,
                funding,
            });
            expect(phase.phase).toBe(expected);
            if (phase.phase === "claimed") expect(phase.preimage).toEqual(PREIMAGE);
            if (phase.phase === "claimed" || phase.phase === "swept")
                expect(phase.txid).toBe(tx.id);
        },
    );

    it("only considers exact funding for a v2 payout, including after a restart", async () => {
        const watched = htlc(LOCKTIME, "unified-htlc-v2");
        const wrong = [-1n, 1n].map((delta, i) => ({
            ...funded(3),
            vout: i + 1,
            amount: UTXO.amount + delta,
        }));
        const input = { htlc: watched, minConfirmations: 2 };
        expect(await classifyOnchainHtlc(fakeChain({ utxos: wrong }), input)).toEqual({
            phase: "unfunded",
        });
        const chain = fakeChain({ utxos: [...wrong, funded(2)], mtp: LOCKTIME - 1 });
        expect(await classifyOnchainHtlc(chain, input)).toEqual({
            phase: "claimable",
            utxo: funded(2),
        });
        expect(await awaitOnchainFill(chain, watched, 2, { pollMs: 1 })).toEqual(funded(2));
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

    it("keeps an exact v2 claim visible beside larger unrelated deposits", async () => {
        const { chain, getSpendingTx } = history(
            [...["31", "32", "33"].map((id) => output(id, UTXO.amount + 1n)), output("22")],
            l1Spend(output("22"), [PREIMAGE], PAYOUT, 1_000n),
        );
        expect(
            await findClaimedFunding(chain, htlc(LOCKTIME, "unified-htlc-v2"), Number(UTXO.amount)),
        ).toEqual(claimed("22"));
        expect(getSpendingTx).toHaveBeenCalledTimes(1);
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
