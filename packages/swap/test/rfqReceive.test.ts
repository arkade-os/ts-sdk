/**
 * The receive-direction RFQ surface: `lightning:BTC->arkade:BTC`.
 *
 * The test that matters most is the golden one, same as the send leg's: the
 * role-inverted covenant compiled here must be byte-identical to the
 * reference solver's, or the trader would verify against a tree the solver
 * never builds and refuse every swap. The pinned bytes were produced by the
 * reference implementation's `CovenantSwapScript` with the roles mapped
 * exactly as its receive corridors build them (`receiver` = the trader's
 * payout key, `client` = the solver).
 */
import { describe, expect, it } from "vitest";
import { hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { ripemd160 } from "@noble/hashes/legacy.js";

import {
    ArkAddress,
    ArkadeContractHandler,
    SingleKey,
    provisionClaimSecret,
    type IWallet,
} from "@arkade-os/sdk";
import {
    AddressMismatch,
    LIGHTNING_RECEIVE_PAIR,
    assertReceivable,
    deriveLightningReceive,
    lightningReceiveRequest,
    lightningReceiveContract,
    verifyReceiveInvoice,
    type InvoiceFacts,
    type RfqQuote,
} from "../src/rfq";
import { UNIFIED_HTLC_V1 } from "../src/rfq-contract";
import { createRfqSwapRecord, rebuildRfqSwap } from "../src/rfqRecord";
import { preimageForSwapRecord } from "../src/store";
import {
    rfqClaimDestinationOf,
    rfqClaimSecretOf,
    rfqSecretsProfile,
    rfqSignerOf,
} from "../src/rfqProfileParts";
import { unifiedLightningReceive } from "./e2e/unifiedLightningLockup";

const key = (fill: number): Uint8Array => schnorr.getPublicKey(new Uint8Array(32).fill(fill));
const p2tr = (program: Uint8Array): Uint8Array => Uint8Array.from([0x51, 0x20, ...program]);

const RFQ_ID = "a1".repeat(32);
const PREIMAGE = new Uint8Array(32).fill(7);
const PAYMENT_HASH = hex.encode(sha256(PREIMAGE));

const OPERATOR_PUBKEY = key(3);
const SOLVER = key(1);
const EMULATOR_PUBKEY = key(9);
const TRADER_PAYOUT_PUBKEY = key(13);
const SOLVER_REFUND_PK_SCRIPT = p2tr(key(8));
const PAYOUT_ADDRESS = new ArkAddress(OPERATOR_PUBKEY, key(21), "tark").encode();

const NOW = Math.floor(Date.now() / 1000);
const VALID_UNTIL = NOW + 3600;
const REFUND_LOCKTIME = NOW + 2 * 3600;

describe("lightningReceiveContract", () => {
    // The reference solver's fixture, roles inverted: sender (VHTLC) = key(1)
    // (the solver), receiver = key(13) (the trader's payout key), server =
    // key(3), emulator = key(9), covenant refund destination = p2tr(key(8))
    // (the solver's own on these legs), claim payout = p2tr(key(5)) (the
    // trader's), preimage hash = ripemd160(sha256(0x07 * 32)), locktime
    // 1_800_000_000, CSV 4096s / 4096s / 8192s — the two-signature tier sits
    // level with the claim, the solo refund carries the headroom.
    //
    // PROVENANCE: generated from the solver's own `CovenantSwapScript` with the
    // roles inverted, at lightning-swap-service `b9fc3fe` (merged `c904d44`),
    // and validated by first reproducing the pre-change pin `5120f683cdac…`.
    // See the longer note in `rfq.test.ts` before regenerating — recomputing
    // this from the package itself would make the assertion circular.
    //
    // `legacy: "preTimelockedRefund"` because that solver predates the
    // timelocked non-interactive refund leaf — the pin is its eight-leaf
    // output, and this marker reproduces that shape byte for byte. The
    // default full suite is one leaf longer.
    const script = () =>
        lightningReceiveContract({
            solverPubkey: SOLVER,
            refundLocktime: 1_800_000_000,
            operatorPubkey: OPERATOR_PUBKEY,
            paymentHash: PAYMENT_HASH,
            claimDelay: 4096,
            emulatorPubkey: EMULATOR_PUBKEY,
            solverRefundPkScript: SOLVER_REFUND_PK_SCRIPT,
            payoutPubkey: TRADER_PAYOUT_PUBKEY,
            payoutPkScript: p2tr(key(5)),
            legacy: "preTimelockedRefund",
        });

    it("is byte-identical to the reference solver's role-inverted script — golden scriptPubKey", () => {
        expect(hex.encode(script().pkScript)).toBe(
            "5120a7a178e3751648bfbcca49731d98d103c805812e2cb6d7a89563eacb3a5dc415",
        );
    });

    it("puts the trader in the receiver role and the solver in the sender role, leaf for leaf", () => {
        const compiled = script();
        const hash160 = hex.encode(ripemd160(sha256(PREIMAGE)));

        // claim: preimage (length-checked) + the TRADER (receiver) + server
        expect(compiled.claimScript).toBe(
            `82012088a914${hash160}876920${hex.encode(TRADER_PAYOUT_PUBKEY)}ad20${hex.encode(OPERATOR_PUBKEY)}ac`,
        );
        // collaborative refund: solver(sender) + trader + server
        expect(compiled.refundScript).toBe(
            `20${hex.encode(SOLVER)}ad20${hex.encode(TRADER_PAYOUT_PUBKEY)}ad20${hex.encode(OPERATOR_PUBKEY)}ac`,
        );
        // refundWithoutReceiver: solver + server, CLTV(refundLocktime) — the
        // solver's own recourse on these legs
        expect(compiled.refundWithoutReceiverScript.includes("b175")).toBe(true);
        expect(
            compiled.refundWithoutReceiverScript.endsWith(
                `20${hex.encode(SOLVER)}ad20${hex.encode(OPERATOR_PUBKEY)}ac`,
            ),
        ).toBe(true);
        // unilateralClaim: preimage + the trader alone, CSV(4096s)
        expect(compiled.unilateralClaimScript).toBe(
            `82012088a914${hash160}876903080040b27520${hex.encode(TRADER_PAYOUT_PUBKEY)}ac`,
        );
        // the two non-interactive leaves pin to the right destinations:
        // nonInteractiveRefund = server + trader(receiver) + emulator-tweaked
        // key, pinned to the solver's refund destination; nonInteractiveClaim
        // carries the server + the trader's payout pin.
        expect(compiled.nonInteractiveClaimScript).toContain(hex.encode(OPERATOR_PUBKEY));
        expect(compiled.nonInteractiveRefundScript).toContain(hex.encode(OPERATOR_PUBKEY));
        expect(compiled.nonInteractiveRefundScript).toContain(hex.encode(TRADER_PAYOUT_PUBKEY));
    });
});

describe("receive request builders", () => {
    it("builds the lightning receive request", () => {
        expect(
            lightningReceiveRequest({
                rfqId: RFQ_ID,
                paymentHash: PAYMENT_HASH,
                payoutAddress: "tark1q...",
                payoutPubkey: TRADER_PAYOUT_PUBKEY,
                amount: 5_000,
                amountSide: "to",
            }),
        ).toEqual({
            v: 1,
            type: "rfq_request",
            rfq_id: RFQ_ID,
            pair: LIGHTNING_RECEIVE_PAIR,
            amount_side: "to",
            amount: 5_000,
            profile: {
                payment_hash: PAYMENT_HASH,
                payout_address: "tark1q...",
                payout_pubkey: hex.encode(TRADER_PAYOUT_PUBKEY),
            },
        });
    });
});

/** A quote whose covenant fields derive the lockup the maker will derive. */
const SOLO_REFUND_DELAY = Math.ceil((REFUND_LOCKTIME - NOW) / 512) * 512;

const receiveQuote = (
    payload: Record<string, unknown>,
    over: { from?: number; to?: number; profile?: Record<string, unknown> } = {},
): RfqQuote => {
    const profile = (payload as { profile: Record<string, unknown> }).profile;
    const to = over.to ?? 4_950;
    const contract = unifiedLightningReceive(
        {
            solverPubkey: SOLVER,
            refundLocktime: REFUND_LOCKTIME,
            operatorPubkey: OPERATOR_PUBKEY,
            paymentHash: profile.payment_hash as string,
            claimDelay: 4096,
            solverRefundPkScript: SOLVER_REFUND_PK_SCRIPT,
            payoutPubkey: hex.decode(profile.payout_pubkey as string),
            payoutPkScript: ArkAddress.decode(PAYOUT_ADDRESS).pkScript,
            refundWithoutReceiverDelay: SOLO_REFUND_DELAY,
        },
        to,
    );
    return {
        v: 1,
        type: "rfq_quote",
        rfq_id: payload.rfq_id as string,
        pair: (payload as { pair?: string }).pair ?? LIGHTNING_RECEIVE_PAIR,
        contract_version: UNIFIED_HTLC_V1,
        from_amount: over.from ?? 5_000,
        to_amount: to,
        solver_pubkey: hex.encode(SOLVER),
        valid_until: VALID_UNTIL,
        refund_locktime: REFUND_LOCKTIME,
        profile: {
            payment_hash: profile.payment_hash as string | undefined,
            invoice: "lnbcrt49u1p...",
            lockup_address: contract.address("tark", OPERATOR_PUBKEY).encode(),
            solver_refund_pk_script: hex.encode(SOLVER_REFUND_PK_SCRIPT),
            amount: String(to),
            refund_without_receiver_delay: SOLO_REFUND_DELAY,
            ...over.profile,
        },
    };
};

describe("deriveLightningReceive", () => {
    const request = () =>
        lightningReceiveRequest({
            rfqId: RFQ_ID,
            paymentHash: PAYMENT_HASH,
            payoutAddress: PAYOUT_ADDRESS,
            payoutPubkey: TRADER_PAYOUT_PUBKEY,
            amount: 5_000,
            amountSide: "to",
        });

    it("verifies the solver's lockup against the local derivation", () => {
        const quote = receiveQuote(request());
        const derived = deriveLightningReceive(
            {
                quote,
                paymentHash: PAYMENT_HASH,
                payoutPubkey: TRADER_PAYOUT_PUBKEY,
                payoutAddress: PAYOUT_ADDRESS,
                operatorPubkey: OPERATOR_PUBKEY,
                emulatorPubkey: EMULATOR_PUBKEY,
                claimDelay: 4096,
                hrp: "tark",
                now: NOW,
            },
            UNIFIED_HTLC_V1,
        );
        expect(derived.address).toBe(quote.profile.lockup_address);
        expect(derived.invoice).toBe("lnbcrt49u1p...");
        expect(derived.refundLocktime).toBe(REFUND_LOCKTIME);
    });

    it("refuses to fund a mismatched lockup address", () => {
        const quote = receiveQuote(request(), { profile: { lockup_address: "tark1qwrong" } });
        expect(() =>
            deriveLightningReceive(
                {
                    quote,
                    paymentHash: PAYMENT_HASH,
                    payoutPubkey: TRADER_PAYOUT_PUBKEY,
                    payoutAddress: PAYOUT_ADDRESS,
                    operatorPubkey: OPERATOR_PUBKEY,
                    emulatorPubkey: EMULATOR_PUBKEY,
                    claimDelay: 4096,
                    hrp: "tark",
                    now: NOW,
                },
                UNIFIED_HTLC_V1,
            ),
        ).toThrow(AddressMismatch);
    });

    it("refuses a quote missing a binding field", () => {
        const quote = receiveQuote(request(), { profile: { solver_refund_pk_script: undefined } });
        expect(() =>
            deriveLightningReceive(
                {
                    quote,
                    paymentHash: PAYMENT_HASH,
                    payoutPubkey: TRADER_PAYOUT_PUBKEY,
                    payoutAddress: PAYOUT_ADDRESS,
                    operatorPubkey: OPERATOR_PUBKEY,
                    emulatorPubkey: EMULATOR_PUBKEY,
                    claimDelay: 4096,
                    hrp: "tark",
                    now: NOW,
                },
                UNIFIED_HTLC_V1,
            ),
        ).toThrow(/missing a binding field/);
    });
});

describe("deriveLightningReceive — the two lockup shapes", () => {
    // Nothing on the wire says whether a quote's covenant carries the
    // timelocked non-interactive refund leaf, so the derivation builds BOTH
    // shapes and keeps the one the quote's own `lockup_address` matches.
    // These pin WHICH candidate each shape of quoting solver gets.
    const request = () =>
        lightningReceiveRequest({
            rfqId: RFQ_ID,
            paymentHash: PAYMENT_HASH,
            payoutAddress: PAYOUT_ADDRESS,
            payoutPubkey: TRADER_PAYOUT_PUBKEY,
            amount: 5_000,
            amountSide: "to",
        });

    const derive = (quote: RfqQuote) =>
        deriveLightningReceive({
            quote,
            paymentHash: PAYMENT_HASH,
            payoutPubkey: TRADER_PAYOUT_PUBKEY,
            payoutAddress: PAYOUT_ADDRESS,
            operatorPubkey: OPERATOR_PUBKEY,
            emulatorPubkey: EMULATOR_PUBKEY,
            claimDelay: 4096,
            hrp: "tark",
        });

    const contractParams = {
        solverPubkey: SOLVER,
        refundLocktime: REFUND_LOCKTIME,
        operatorPubkey: OPERATOR_PUBKEY,
        paymentHash: PAYMENT_HASH,
        claimDelay: 4096,
        emulatorPubkey: EMULATOR_PUBKEY,
        solverRefundPkScript: SOLVER_REFUND_PK_SCRIPT,
        payoutPubkey: TRADER_PAYOUT_PUBKEY,
        payoutPkScript: ArkAddress.decode(PAYOUT_ADDRESS).pkScript,
    };
    const fullSuite = lightningReceiveContract(contractParams);
    const legacySuite = lightningReceiveContract({
        ...contractParams,
        legacy: "preTimelockedRefund",
    });
    const fullAddress = fullSuite.address("tark", OPERATOR_PUBKEY).encode();
    const legacyAddress = legacySuite.address("tark", OPERATOR_PUBKEY).encode();

    it("a nine-leaf-quoting solver matches the FULL-suite candidate, not the legacy one", () => {
        // The two shapes must actually differ, or the assertions below prove nothing.
        expect(fullAddress).not.toBe(legacyAddress);
        expect(fullSuite.scripts).toHaveLength(9);

        const quote = receiveQuote(request(), { profile: { lockup_address: fullAddress } });
        const derived = derive(quote);

        expect(derived.address).toBe(fullAddress);
        expect(derived.contractParams.legacy).toBeUndefined();
        // The kept script IS the full-suite build — the timelocked refund
        // leaf present, every byte matching the independent derivation.
        expect(derived.script.nonInteractiveRefundWithoutReceiverScript).toBeDefined();
        expect(hex.encode(derived.script.pkScript)).toBe(hex.encode(fullSuite.pkScript));
    });

    it("an eight-leaf-quoting solver matches the LEGACY candidate", () => {
        const quote = receiveQuote(request(), { profile: { lockup_address: legacyAddress } });
        const derived = derive(quote);

        expect(derived.address).toBe(legacyAddress);
        // ...and the matched shape travels in contractParams, so a record
        // persisted from it rebuilds the lockup the solver actually funded.
        expect(derived.contractParams.legacy).toBe("preTimelockedRefund");
        expect(derived.script.nonInteractiveRefundWithoutReceiverScript).toBeUndefined();
        expect(derived.script.scripts).toHaveLength(8);
        expect(hex.encode(derived.script.pkScript)).toBe(hex.encode(legacySuite.pkScript));
    });

    it("a quote matching NEITHER shape throws AddressMismatch carrying both candidates", () => {
        const quote = receiveQuote(request(), { profile: { lockup_address: "tark1qwrong" } });
        const mismatch = ((): unknown => {
            try {
                derive(quote);
                return undefined;
            } catch (error) {
                return error;
            }
        })();
        expect(mismatch).toBeInstanceOf(AddressMismatch);
        // Newest first — the full suite, then the legacy rebuild.
        expect((mismatch as AddressMismatch).derived).toEqual([fullAddress, legacyAddress]);
    });
});

const INVOICE_EXPIRES_AT = NOW + 600;

describe("verifyReceiveInvoice", () => {
    const quote = receiveQuote(
        lightningReceiveRequest({
            rfqId: RFQ_ID,
            paymentHash: PAYMENT_HASH,
            payoutAddress: PAYOUT_ADDRESS,
            payoutPubkey: TRADER_PAYOUT_PUBKEY,
            amount: 5_000,
            amountSide: "from",
        }),
        { from: 5_000, to: 4_950 },
    );
    const verify = (facts: Partial<InvoiceFacts>, decode?: () => InvoiceFacts) =>
        verifyReceiveInvoice({
            invoice: "lnbcrt49u1p...",
            decode:
                decode ??
                ((raw) => ({
                    raw,
                    paymentHash: PAYMENT_HASH,
                    amountSats: 5_000,
                    expiresAt: INVOICE_EXPIRES_AT,
                    ...facts,
                })),
            paymentHash: PAYMENT_HASH,
            quote,
        });

    it("takes the earlier of the invoice expiry and valid_until", () => {
        expect(verify({}).payDeadline).toBe(INVOICE_EXPIRES_AT);
        expect(verify({ expiresAt: VALID_UNTIL + 600 }).payDeadline).toBe(VALID_UNTIL);
    });

    it("refuses an invoice on another payment hash", () => {
        expect(() => verify({ paymentHash: "ff".repeat(32) })).toThrow(
            expect.objectContaining({ reason: "invoice_hash_mismatch" }),
        );
    });

    it("refuses an amountless invoice and one repricing the quote", () => {
        expect(() => verify({ amountSats: 0 })).toThrow(
            expect.objectContaining({ reason: "invoice_amount_mismatch" }),
        );
        expect(() => verify({ amountSats: 5_001 })).toThrow(
            expect.objectContaining({ reason: "invoice_amount_mismatch" }),
        );
    });

    // NaN fails every comparison, so an unchecked one would sail through both
    // this function's expiry arithmetic and assertReceivable's two gates.
    it("refuses a non-finite expiry, which would disarm every gate downstream", () => {
        for (const expiresAt of [NaN, Infinity, -Infinity]) {
            expect(() => verify({ expiresAt })).toThrow(
                expect.objectContaining({ reason: "invoice_undecodable" }),
            );
        }
        expect(() => verify({ amountSats: NaN })).toThrow(
            expect.objectContaining({ reason: "invoice_amount_mismatch" }),
        );
    });

    // The wire is JSON: `valid_until` is typed number here but nothing
    // typechecks the solver's payload, and it is the other operand of the min.
    it("refuses a quote whose valid_until is not a finite number", () => {
        const malformed = { ...quote, valid_until: "soon" as unknown as number };
        expect(() =>
            verifyReceiveInvoice({
                invoice: "lnbcrt49u1p...",
                decode: (raw) => ({
                    raw,
                    paymentHash: PAYMENT_HASH,
                    amountSats: 5_000,
                    expiresAt: INVOICE_EXPIRES_AT,
                }),
                paymentHash: PAYMENT_HASH,
                quote: malformed,
            }),
        ).toThrow(expect.objectContaining({ reason: "quote_malformed" }));
    });

    it("blames the solver for an undecodable invoice", () => {
        expect(() =>
            verify({}, () => {
                throw new Error("bad checksum");
            }),
        ).toThrow(
            expect.objectContaining({
                reason: "invoice_undecodable",
                // the decoder's own cause is surfaced, not swallowed
                message: expect.stringContaining("bad checksum"),
            }),
        );
    });
});

describe("assertReceivable", () => {
    const quote = (over: Partial<RfqQuote> = {}): RfqQuote =>
        ({
            v: 1,
            type: "rfq_quote",
            rfq_id: RFQ_ID,
            pair: LIGHTNING_RECEIVE_PAIR,
            from_amount: 5_000,
            to_amount: 4_950,
            solver_pubkey: hex.encode(SOLVER),
            valid_until: VALID_UNTIL,
            refund_locktime: REFUND_LOCKTIME,
            profile: {},
            ...over,
        }) as RfqQuote;

    it("passes a live quote whose refund leaves room to claim", () => {
        assertReceivable({ quote: quote(), payDeadline: INVOICE_EXPIRES_AT, now: NOW });
    });

    it("refuses once the pay deadline has passed", () => {
        expect(() => assertReceivable({ quote: quote(), payDeadline: NOW, now: NOW })).toThrow(
            expect.objectContaining({ reason: "quote_expired" }),
        );
    });

    // In the flow, deriveLightningReceive
    // refuses the missing binding field first — but this is exported, so the
    // standalone call has to hold its own.
    it("refuses a quote carrying no refund_locktime", () => {
        expect(() =>
            assertReceivable({
                quote: quote({ refund_locktime: undefined }),
                payDeadline: INVOICE_EXPIRES_AT,
                now: NOW,
            }),
        ).toThrow(expect.objectContaining({ reason: "missing_refund_locktime" }));
    });

    // Measured from the pay deadline, not from now: the payer can pay at the
    // last moment and the claim window is what remains after that. Both sides
    // of the floor are pinned, so a `<` that slips to `<=` fails here.
    it("refuses when a last-moment payment would leave no claim window", () => {
        expect(() =>
            assertReceivable({
                quote: quote({ refund_locktime: INVOICE_EXPIRES_AT + 1_799 }),
                payDeadline: INVOICE_EXPIRES_AT,
                now: NOW,
            }),
        ).toThrow(expect.objectContaining({ reason: "claim_window_too_short" }));
        assertReceivable({
            quote: quote({ refund_locktime: INVOICE_EXPIRES_AT + 1_800 }),
            payDeadline: INVOICE_EXPIRES_AT,
            now: NOW,
        });
    });

    it("applies maxPayAmount to from_amount only when given", () => {
        assertReceivable({
            quote: quote(),
            payDeadline: INVOICE_EXPIRES_AT,
            now: NOW,
            maxPayAmount: 5_000,
        });
        expect(() =>
            assertReceivable({
                quote: quote(),
                payDeadline: INVOICE_EXPIRES_AT,
                now: NOW,
                maxPayAmount: 4_999,
            }),
        ).toThrow(expect.objectContaining({ reason: "price_too_high" }));
    });

    it("refuses a non-positive quoted amount", () => {
        for (const over of [{ to_amount: 0 }, { to_amount: -1 }, { from_amount: 0 }]) {
            expect(() =>
                assertReceivable({ quote: quote(over), payDeadline: INVOICE_EXPIRES_AT, now: NOW }),
            ).toThrow(expect.objectContaining({ reason: "non_positive_amount" }));
        }
    });

    // Each of these would otherwise delete the gate it belongs to rather than
    // fail it: every comparison against a non-finite number is false.
    it("refuses a non-finite input instead of silently dropping its gate", () => {
        expect(() => assertReceivable({ quote: quote(), payDeadline: NaN, now: NOW })).toThrow(
            expect.objectContaining({ reason: "quote_malformed" }),
        );
        expect(() =>
            assertReceivable({
                quote: quote({ refund_locktime: NaN }),
                payDeadline: INVOICE_EXPIRES_AT,
                now: NOW,
            }),
        ).toThrow(expect.objectContaining({ reason: "quote_malformed" }));
        expect(() =>
            assertReceivable({
                quote: quote(),
                payDeadline: INVOICE_EXPIRES_AT,
                now: NOW,
                maxPayAmount: NaN,
            }),
        ).toThrow(expect.objectContaining({ reason: "invalid_gate_input" }));
        expect(() =>
            assertReceivable({
                quote: quote(),
                payDeadline: INVOICE_EXPIRES_AT,
                now: NOW,
                minClaimWindowSeconds: NaN,
            }),
        ).toThrow(expect.objectContaining({ reason: "invalid_gate_input" }));
        // a NaN clock would leave `now >= payDeadline` false and pass an
        // expired quote through
        expect(() =>
            assertReceivable({ quote: quote(), payDeadline: INVOICE_EXPIRES_AT, now: NaN }),
        ).toThrow(expect.objectContaining({ reason: "invalid_gate_input" }));
    });
});

const staticWallet = (): IWallet =>
    ({
        identity: SingleKey.fromHex(
            "ce66c68f8875c0c98a502c666303dc183a21600130013c06f9d1edf60207abf2",
        ),
        getAddress: async () => PAYOUT_ADDRESS,
    }) as unknown as IWallet;

/**
 * The claim secret is corridor state, and a static wallet's half of it is the
 * public per-swap salt — the only stored input to P on that arm.
 */
describe("a static wallet's receive record hands P back", () => {
    const EXPECTED_AMOUNT = 4_950;

    const receiveRecord = async () => {
        const wallet = staticWallet();
        const secrets = await provisionClaimSecret(wallet);
        const paymentHash = hex.encode(secrets.paymentHash);
        const lockup = unifiedLightningReceive(
            {
                solverPubkey: SOLVER,
                refundLocktime: REFUND_LOCKTIME,
                operatorPubkey: OPERATOR_PUBKEY,
                paymentHash,
                claimDelay: 4096,
                solverRefundPkScript: SOLVER_REFUND_PK_SCRIPT,
                payoutPubkey: secrets.pubkey,
                payoutPkScript: ArkAddress.decode(PAYOUT_ADDRESS).pkScript,
                refundWithoutReceiverDelay: 8192,
            },
            EXPECTED_AMOUNT,
        );
        const record = createRfqSwapRecord(
            {
                kind: "lightning_receive",
                lockupAddress: lockup.address("tark", OPERATOR_PUBKEY).encode(),
                contractVersion: UNIFIED_HTLC_V1,
                profile: {
                    ...rfqSecretsProfile(secrets, paymentHash),
                    expectedAmount: EXPECTED_AMOUNT,
                    payoutAddress: PAYOUT_ADDRESS,
                },
            },
            {
                kind: "lightning_receive",
                rfqId: RFQ_ID,
                state: "pending",
                lockupPkScript: lockup.pkScript,
                paymentHash,
                refundLocktime: REFUND_LOCKTIME,
                expectedAmount: EXPECTED_AMOUNT,
                createdAt: 1,
                updatedAt: 1,
            },
        );
        return { wallet, secrets, paymentHash, lockup, record };
    };

    it("stores the salt, stores no preimage, and re-derives P through the record", async () => {
        const { wallet, secrets, paymentHash, lockup, record } = await receiveRecord();
        // the arm this test exists for: one repeating key, so uniqueness comes
        // from a salt rather than from the descriptor
        expect(secrets.mustPersistPreimage).toBe(false);
        expect(secrets.preimageSalt).toHaveLength(32);

        const hashlock = record.profile.hashlock as {
            preimageHex?: string;
            preimageSaltHex?: string;
        };
        expect(hashlock.preimageSaltHex).toBe(hex.encode(secrets.preimageSalt!));
        expect(hashlock.preimageHex).toBeUndefined();

        const { program, args, keys } = lockup;
        rebuildRfqSwap(record, ArkadeContractHandler.serializeParams({ program, args, ...keys }));
        const recovered = await preimageForSwapRecord(wallet, rfqClaimSecretOf(record)!);
        expect(hex.encode(sha256(recovered))).toBe(paymentHash);
    });

    it("throws rather than reading a lost payment hash back unverified", async () => {
        // `preimageForSwapRecord` checks only `if (record.paymentHash …)`, so a
        // projection missing it does not fail — it claims with an unverified
        // preimage. That is why the reader validates and this asserts on the
        // throw rather than on a wrong P.
        const { record } = await receiveRecord();
        const { paymentHash: _dropped, ...rest } = record.profile.hashlock as Record<
            string,
            unknown
        >;

        expect(() =>
            rfqClaimSecretOf({ ...record, profile: { ...record.profile, hashlock: rest } }),
        ).toThrow(expect.objectContaining({ reason: "malformed-record" }));
        for (const paymentHash of ["d4".repeat(31), "not hex"]) {
            expect(() =>
                rfqClaimSecretOf({
                    ...record,
                    profile: { ...record.profile, hashlock: { ...rest, paymentHash } },
                }),
            ).toThrow(expect.objectContaining({ reason: "malformed-record" }));
        }
    });

    it("throws on an emptied signer rather than reporting no local refund", async () => {
        // `senderIdentityForSwapRecord` turns a missing descriptor into a
        // permanent `no-secrets` refusal the manager acts on, so an emptied
        // `signer` must not reach it as one.
        const { record } = await receiveRecord();
        expect(rfqSignerOf(record)?.signingDescriptor).toBeDefined();
        expect(() =>
            rfqSignerOf({ ...record, profile: { ...record.profile, signer: {} } }),
        ).toThrow(/signingDescriptor/);
    });

    it("reads the claim destination off the corridor, and refuses a wrong-shaped one", async () => {
        const { record } = await receiveRecord();
        expect(rfqClaimDestinationOf(record)).toBe(PAYOUT_ADDRESS);
        expect(() =>
            rfqClaimDestinationOf({ ...record, profile: { ...record.profile, payoutAddress: 7 } }),
        ).toThrow(/claim destination is unusable/);
    });

    it("answers undefined for a leg that claims nothing", async () => {
        // `lightning_send` registers no `claimDestination`, the same way it
        // registers no `claimSecret`: P belongs to the payee. Read off the kind
        // rather than off the key, so a stray `payoutAddress` on a leg we never
        // claim cannot be mistaken for one.
        const { record } = await receiveRecord();
        expect(rfqClaimDestinationOf({ ...record, kind: "lightning_send" })).toBeUndefined();
    });
});
