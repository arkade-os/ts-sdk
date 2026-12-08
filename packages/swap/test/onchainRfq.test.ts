/**
 * The onchain corridor's RFQ layer: request shapes, the new funding gates, and
 * the profile the L1 half is stored under.
 */
import { describe, expect, it } from "vitest";
import { hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";

import {
    ARKADE_BTC,
    MAX_MIN_CONFIRMATIONS,
    ONCHAIN_BTC,
    ONCHAIN_CLAIM_MARGIN_SECONDS,
    ONCHAIN_ORDER_MARGIN_SECONDS,
    ONCHAIN_SEND_PAIR,
    assertFundable,
    onchainSendRequest,
    type RfqQuote,
} from "../src/rfq";
import { paymentHashOf } from "../src/onchainHtlc";
import { onchainSendProfile } from "../src/rfqCorridors";
import { InMemoryAssetSwapRepository } from "../src/repository";
import { addAssetSwap, getAssetSwaps, type AssetSwap } from "../src/store";

const key = (fill: number): Uint8Array => schnorr.getPublicKey(new Uint8Array(32).fill(fill));
const p2tr = (program: Uint8Array): Uint8Array => Uint8Array.from([0x51, 0x20, ...program]);

const RFQ_ID = "a1".repeat(32);
const PAYOUT = p2tr(key(21));
const PREIMAGE = new Uint8Array(32).fill(7);
const PAYMENT_HASH = paymentHashOf(PREIMAGE);
const NOW = 1_800_000_000;
const REFUND_LOCKTIME = NOW + 200 * 3600;
const HTLC_LOCKTIME = NOW + 24 * 3600;

describe("pairs", () => {
    it("names the onchain legs", () => {
        expect(ONCHAIN_BTC).toBe("onchain:BTC");
        expect(ONCHAIN_SEND_PAIR).toBe(`${ARKADE_BTC}->${ONCHAIN_BTC}`);
    });
});

describe("request builders", () => {
    it("builds the off-board request", () => {
        expect(
            onchainSendRequest({
                rfqId: RFQ_ID,
                paymentHash: PAYMENT_HASH,
                payoutPubkey: key(5),
                refundAddress: "ark1q...",
                senderPubkey: key(13),
                amount: 100_000,
                amountSide: "to",
            }),
        ).toEqual({
            v: 1,
            type: "rfq_request",
            rfq_id: RFQ_ID,
            pair: "arkade:BTC->onchain:BTC",
            amount_side: "to",
            amount: 100_000,
            profile: {
                payment_hash: PAYMENT_HASH,
                payout_pubkey: hex.encode(key(5)),
                refund_address: "ark1q...",
                client_refund_pubkey: hex.encode(key(13)),
            },
        });
    });
});

describe("assertFundable — onchain gates", () => {
    const quote = (over: Partial<RfqQuote> = {}): RfqQuote => ({
        v: 1,
        type: "rfq_quote",
        rfq_id: RFQ_ID,
        pair: ONCHAIN_SEND_PAIR,
        from_amount: 100_000,
        to_amount: 99_000,
        solver_pubkey: hex.encode(key(1)),
        valid_until: NOW + 900,
        refund_locktime: REFUND_LOCKTIME,
        profile: {},
        ...over,
    });
    const onchain = {
        htlcLocktime: HTLC_LOCKTIME,
        minConfirmations: 2,
    };

    it("passes a well-ordered quote, without requiring an invoice expiry", () => {
        assertFundable({ quote: quote(), now: NOW, onchain });
    });

    it("bounds min_confirmations", () => {
        for (const bad of [0, MAX_MIN_CONFIRMATIONS + 1]) {
            expect(() =>
                assertFundable({
                    quote: quote(),
                    now: NOW,
                    onchain: { ...onchain, minConfirmations: bad },
                }),
            ).toThrow(expect.objectContaining({ reason: "confirmations_out_of_range" }));
        }
    });

    it("refuses a non-positive quoted amount", () => {
        for (const over of [{ to_amount: 0 }, { to_amount: -1 }, { from_amount: 0 }]) {
            expect(() => assertFundable({ quote: quote(over), now: NOW, onchain })).toThrow(
                expect.objectContaining({ reason: "non_positive_amount" }),
            );
        }
    });

    it("requires a safe claim window before the L1 refund leaf opens", () => {
        const tight = NOW + 2 * 600 + ONCHAIN_CLAIM_MARGIN_SECONDS; // exactly the bound
        expect(() =>
            assertFundable({
                quote: quote(),
                now: NOW,
                onchain: { ...onchain, htlcLocktime: tight },
            }),
        ).toThrow(expect.objectContaining({ reason: "claim_window_too_short" }));
    });

    it("enforces timelock order: L1 + margin before the Arkade refund", () => {
        const late = REFUND_LOCKTIME - ONCHAIN_ORDER_MARGIN_SECONDS + 1;
        expect(() =>
            assertFundable({
                quote: quote(),
                now: NOW,
                onchain: { ...onchain, htlcLocktime: late },
            }),
        ).toThrow(expect.objectContaining({ reason: "timelock_order" }));
    });
});

describe("onchainSendProfile", () => {
    it("maps the L1 inputs onto the profile, renames and all", () => {
        const onchainHtlc = {
            serverKey: hex.encode(key(9)),
            payoutPkScript: hex.encode(PAYOUT),
            refundPkScript: hex.encode(p2tr(key(11))),
            refundDelay: 8192,
            claimDelay: 8704,
            maxNetworkFee: "1000",
            boardingExitDelay: 4096,
        };
        expect(
            onchainSendProfile({
                htlc: { address: "bcrt1p-htlc" },
                htlcParams: {
                    paymentHash: PAYMENT_HASH,
                    claimKey: key(5),
                    refundKey: key(11),
                    refundLocktime: HTLC_LOCKTIME,
                },
                l1Network: "regtest",
                minConfirmations: 2,
                expectedAmount: 99_000,
                payoutPkScript: PAYOUT,
                onchainHtlc,
            }),
        ).toEqual({
            claimKey: hex.encode(key(5)),
            refundKey: hex.encode(key(11)),
            htlcLocktime: HTLC_LOCKTIME,
            network: "regtest",
            htlcAddress: "bcrt1p-htlc",
            onchainHtlc,
            minConfirmations: 2,
            expectedAmount: 99_000,
            payoutPkScript: hex.encode(PAYOUT),
        });
    });
});

describe("store — onchain records", () => {
    it("admits a record that carries a payment hash instead of an offer TLV", async () => {
        const repository = new InMemoryAssetSwapRepository();
        const record = {
            id: "l1-swap",
            fromAsset: "btc",
            toAsset: "btc",
            fromAmount: "100000",
            toAmount: "99000",
            swapAddress: "ark1q...",
            swapPkScript: "5120aa",
            fundingTxid: "ff".repeat(32),
            status: "awaiting_fill",
            createdAt: 1,
            pair: ONCHAIN_SEND_PAIR,
            paymentHash: PAYMENT_HASH,
            signingDescriptor: `tr(${"ab".repeat(32)})`,
            preimageHex: hex.encode(PREIMAGE),
            htlcPkScriptHex: "5120bb",
            htlcLocktime: HTLC_LOCKTIME,
        } as unknown as AssetSwap;
        await addAssetSwap(repository, record);
        const swaps = await getAssetSwaps(repository);
        expect(swaps).toHaveLength(1);
        expect(swaps[0]!.paymentHash).toBe(PAYMENT_HASH);
        expect(swaps[0]!.status).toBe("awaiting_fill");
    });
});
