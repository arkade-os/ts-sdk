/** The RFQ maker module: delay tiers, request builders, quote guards and transports. */
import { describe, expect, it } from "vitest";
import { hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";

import {
    AddressMismatch,
    LIGHTNING_SEND_PAIR,
    MAX_PAIR_LENGTH,
    SOLO_REFUND_HEADROOM_SECONDS,
    SwapRefusal,
    arkadeAssetLeg,
    arkadeSwapRequest,
    assertFundable,
    assertPairLength,
    expectQuote,
    httpTransport,
    lightningSendRequest,
    newRfqId,
    offerTermsFromQuote,
    relayTransport,
    rfqPair,
    unilateralClaimDelay,
    unilateralRefundDelay,
    unilateralRefundWithoutReceiverDelay,
    verifyLockupAddress,
    type RelaySocket,
    type RfqQuote,
} from "../src/rfq";
import { CHF_ID, USD_ID } from "./fixtures";
import { unifiedLightningSend } from "./e2e/unifiedLightningLockup";
import {
    ASSET_SWAP_CONTRACTS,
    ASSET_SWAP_CONTRACT_VERSIONS,
    ASSET_SWAP_DERIVABLE_VERSIONS,
    ASSET_SWAP_V2,
    ASSET_SWAP_DIRECTED_NONCE_V2,
    assetSwapContractVersion,
} from "../src/program";
import { asset } from "@arkade-os/sdk";

const key = (fill: number): Uint8Array => schnorr.getPublicKey(new Uint8Array(32).fill(fill));
const p2tr = (program: Uint8Array): Uint8Array => Uint8Array.from([0x51, 0x20, ...program]);

const RFQ_ID = "a1".repeat(32);

const quoteFixture = (over: Partial<RfqQuote> = {}): RfqQuote => ({
    v: 1,
    type: "rfq_quote",
    rfq_id: RFQ_ID,
    pair: LIGHTNING_SEND_PAIR,
    from_amount: 2100,
    to_amount: 2100,
    solver_pubkey: hex.encode(key(1)),
    valid_until: 1_800_000_900,
    refund_locktime: 1_800_277_200,
    profile: {
        payment_hash: "da".repeat(32),
        lockup_address: "ark1qexample",
        refund_without_receiver_delay: 277_504,
        receiver_pk_script: hex.encode(p2tr(key(1))),
    },
    ...over,
});

describe("unilateralClaimDelay", () => {
    it("rounds the operator's exit delay UP to BIP68 granularity, as the solver does", () => {
        expect(unilateralClaimDelay(4096)).toBe(4096);
        expect(unilateralClaimDelay(4000)).toBe(4096);
        expect(unilateralClaimDelay(604672)).toBe(604672);
    });

    it("rejects a value that is a block count, not seconds", () => {
        expect(() => unilateralClaimDelay(144)).toThrow(/512/);
    });

    it("keeps all three tiers BIP68-encodable at the maximum operator delay", () => {
        // the cap sits SOLO_REFUND_HEADROOM_SECONDS below BIP68's 0xffff * 512
        // ceiling so the solo refund stacked above claimDelay still encodes
        const max = 0xffff * 512 - SOLO_REFUND_HEADROOM_SECONDS;
        const claim = unilateralClaimDelay(max);
        expect(claim).toBe(max);
        expect(unilateralRefundDelay(claim)).toBe(max);
        expect(unilateralRefundWithoutReceiverDelay(claim)).toBe(0xffff * 512);
        // the proof that matters: the full contract compiles, so every CSV
        // leaf's sequence encoded — this threw from inside the tapscript
        // encoder before the cap accounted for the stacked tiers
        expect(() =>
            unifiedLightningSend(
                {
                    solverPubkey: key(1),
                    operatorPubkey: key(3),
                    paymentHash: "da".repeat(32),
                    refundLocktime: 1_800_000_000,
                    claimDelay: claim,
                    senderPubkey: key(13),
                    receiverPkScript: p2tr(key(1)),
                    refundPkScript: p2tr(key(5)),
                },
                2_100,
            ),
        ).not.toThrow();
    });

    it("rejects an operator delay whose solo refund would overflow BIP68", () => {
        expect(() => unilateralClaimDelay(0xffff * 512 - SOLO_REFUND_HEADROOM_SECONDS + 1)).toThrow(
            /BIP68/,
        );
        expect(() => unilateralClaimDelay(0xffff * 512)).toThrow(/BIP68/);
    });
});

describe("requests", () => {
    it("builds the lightning-send request exact-out with the invoice in the profile", () => {
        expect(
            lightningSendRequest({
                rfqId: RFQ_ID,
                invoice: "lnbc...",
                refundAddress: "ark1q...",
                senderPubkey: key(13),
            }),
        ).toEqual({
            v: 1,
            type: "rfq_request",
            rfq_id: RFQ_ID,
            pair: "arkade:BTC->lightning:BTC",
            amount_side: "to",
            profile: {
                invoice: "lnbc...",
                refund_address: "ark1q...",
                client_refund_pubkey: hex.encode(key(13)),
            },
        });
    });

    it("names the asset ids in BTC-to-asset, asset-to-BTC, and asset-to-asset pairs", () => {
        const usd = asset.AssetId.fromString(USD_ID);
        const chf = asset.AssetId.fromString(CHF_ID);
        const makerPkScript = p2tr(key(5));
        const makerPublicKey = key(1);
        const wanting = arkadeSwapRequest({
            rfqId: RFQ_ID,
            wantAsset: usd,
            amount: 5000,
            makerPkScript,
            makerPublicKey,
        }) as Record<string, unknown>;
        expect(wanting.pair).toBe(`arkade:BTC->arkade:${USD_ID}`);
        expect(wanting.amount).toBe("5000");
        expect(wanting.amount_side).toBe("from");

        const offering = arkadeSwapRequest({
            rfqId: RFQ_ID,
            offerAsset: usd,
            amount: 5000n,
            makerPkScript,
            makerPublicKey,
        }) as Record<string, unknown>;
        expect(offering.pair).toBe(`arkade:${USD_ID}->arkade:BTC`);
        expect(offering.amount).toBe("5000");

        const trading = arkadeSwapRequest({
            rfqId: RFQ_ID,
            offerAsset: usd,
            wantAsset: chf,
            amount: 5000n,
            makerPkScript,
            makerPublicKey,
        }) as Record<string, unknown>;
        expect(trading.pair).toBe(`arkade:${USD_ID}->arkade:${CHF_ID}`);
    });

    /** Solvers compare pair strings byte for byte, so an uppercase id reaching
     * the wire is a silent unserved-pair miss. Taking an `AssetId` is the
     * normalisation. */
    it("emits a lowercase leg for an asset id built from uppercase hex", () => {
        const request = arkadeSwapRequest({
            rfqId: RFQ_ID,
            wantAsset: asset.AssetId.fromString(USD_ID.toUpperCase()),
            amount: 1,
            makerPkScript: p2tr(key(5)),
            makerPublicKey: key(1),
        }) as Record<string, unknown>;
        expect(request.pair).toBe(`arkade:BTC->arkade:${USD_ID}`);
    });

    /** ...and the rule that makes it work, pinned to the shared vector rather
     * than to a fixture id. `arkadeAssetLeg` is the eighth site implementing
     * the identity form, and the only one where a case slip is invisible: the
     * leg still builds, still routes, and is simply never served. */
    describe("arkadeAssetLeg, against the shared vector", () => {
        const V = asset.ASSET_ID_VECTORS;
        const drift = (label: string) =>
            `asset id encoding drifted from ASSET_ID_VECTORS (${label})`;

        V.valid.forEach((v) => {
            it(`carries the identity form verbatim -- ${v.label}`, () => {
                const leg = arkadeAssetLeg(asset.AssetId.create(V.txid_hex, v.group_index));
                expect(leg, drift(v.label)).toBe(`arkade:${v.asset_id_hex}`);
                expect(leg.slice("arkade:".length), drift(v.label)).toMatch(/^[0-9a-f]{68}$/);
            });
        });

        V.invalid_identity
            .filter((v) => v.normalizes_to !== undefined)
            .forEach((v) => {
                it(`normalises rather than propagating -- ${v.label}`, () => {
                    expect(arkadeAssetLeg(asset.AssetId.fromString(v.value)), drift(v.label)).toBe(
                        `arkade:${v.normalizes_to}`,
                    );
                });
            });
    });

    it("refuses a directionless BTC-to-BTC request", () => {
        const maker = { makerPkScript: p2tr(key(5)), makerPublicKey: key(1) };
        expect(() => arkadeSwapRequest({ rfqId: RFQ_ID, amount: 1, ...maker })).toThrow(
            /at least one.*not a swap/s,
        );
    });

    /** Refused client-side until the solver stopped answering `exact_out_unsupported`. */
    it("names the leg the caller asked for, so exact-out reaches the solver", () => {
        const exactOut = arkadeSwapRequest({
            rfqId: RFQ_ID,
            wantAsset: asset.AssetId.fromString(USD_ID),
            amountSide: "to",
            amount: 1,
            makerPkScript: p2tr(key(5)),
            makerPublicKey: key(1),
        }) as Record<string, unknown>;
        expect(exactOut.amount_side).toBe("to");

        const exactIn = arkadeSwapRequest({
            rfqId: RFQ_ID,
            wantAsset: asset.AssetId.fromString(USD_ID),
            amount: 1,
            makerPkScript: p2tr(key(5)),
            makerPublicKey: key(1),
        }) as Record<string, unknown>;
        expect(exactIn.amount_side).toBe("from");
    });

    /** Load-bearing against the solver's `.strict()` profile schema: a key it
     * does not declare refuses the whole request. */
    it("sends the trader's covenant position in the profile, and nothing else", () => {
        const makerPkScript = p2tr(key(5));
        const makerPublicKey = key(1);
        const request = arkadeSwapRequest({
            rfqId: RFQ_ID,
            wantAsset: asset.AssetId.fromString(USD_ID),
            amount: 5000,
            makerPkScript,
            makerPublicKey,
        }) as Record<string, unknown>;
        expect(request.profile).toEqual({
            maker_pk_script: hex.encode(makerPkScript),
            maker_public_key: hex.encode(makerPublicKey),
        });
    });

    it("adds contract_versions only when the trader advertises them", () => {
        const base = {
            rfqId: RFQ_ID,
            wantAsset: asset.AssetId.fromString(USD_ID),
            amount: 5000,
            makerPkScript: p2tr(key(5)),
            makerPublicKey: key(1),
        };
        const plain = arkadeSwapRequest(base) as Record<string, unknown>;
        expect("contract_versions" in plain).toBe(false);
        const advertised = arkadeSwapRequest({
            ...base,
            contractVersions: [ASSET_SWAP_DIRECTED_NONCE_V2, ASSET_SWAP_V2],
        }) as Record<string, unknown>;
        expect(advertised.contract_versions).toEqual([ASSET_SWAP_DIRECTED_NONCE_V2, ASSET_SWAP_V2]);
        expect(advertised.profile).toEqual(plain.profile);
    });

    it("resolves a contract version, defaulting to asset-swap-v2", () => {
        expect(assetSwapContractVersion(ASSET_SWAP_V2)).toBe(ASSET_SWAP_V2);
        expect(assetSwapContractVersion(undefined)).toBe(ASSET_SWAP_V2);
        for (const unknown of [
            "asset-swap-v3",
            "asset-swap-v999",
            "asset-swap-directed",
            "asset-swap-directed-nonce",
        ]) {
            expect(() => assetSwapContractVersion(unknown)).toThrow(
                `unknown contract version ${unknown}`,
            );
        }
    });

    it("derives exactly the registered contract versions, and advertises a subset", () => {
        expect([...ASSET_SWAP_DERIVABLE_VERSIONS].sort()).toEqual(
            Object.keys(ASSET_SWAP_CONTRACTS).sort(),
        );
        for (const version of ASSET_SWAP_CONTRACT_VERSIONS) {
            expect(ASSET_SWAP_DERIVABLE_VERSIONS).toContain(version);
        }
        expect(ASSET_SWAP_DERIVABLE_VERSIONS).toContain(ASSET_SWAP_DIRECTED_NONCE_V2);
        expect(assetSwapContractVersion("asset-swap-directed-nonce-v2")).toBe(
            ASSET_SWAP_DIRECTED_NONCE_V2,
        );
    });

    it("mirrors the wire's pair-length cap for asset-to-asset", () => {
        expect(MAX_PAIR_LENGTH).toBe(158);
        const both = rfqPair(
            arkadeAssetLeg(asset.AssetId.fromString(USD_ID)),
            arkadeAssetLeg(asset.AssetId.fromString(CHF_ID)),
        );
        expect(both.length).toBe(152);
        expect(() => assertPairLength("x".repeat(MAX_PAIR_LENGTH + 1))).toThrow(/158/);
        const request = arkadeSwapRequest({
            rfqId: RFQ_ID,
            wantAsset: asset.AssetId.fromString(USD_ID),
            offerAsset: asset.AssetId.fromString(CHF_ID),
            amount: 1,
            makerPkScript: p2tr(key(5)),
            makerPublicKey: key(1),
        }) as Record<string, unknown>;
        expect((request.pair as string).length).toBe(152);
    });
});

describe("guardrails", () => {
    it("verifyLockupAddress refuses on any mismatch", () => {
        const quote = quoteFixture();
        expect(verifyLockupAddress(quote, "ark1qexample")).toBe("ark1qexample");
        expect(() => verifyLockupAddress(quote, "ark1qmine")).toThrow(AddressMismatch);
    });

    it("verifyLockupAddress accepts the matching candidate of an array, and reports every candidate tried", () => {
        const quote = quoteFixture();
        expect(verifyLockupAddress(quote, ["ark1qother", "ark1qexample"])).toBe("ark1qexample");
        const mismatch = ((): unknown => {
            try {
                verifyLockupAddress(quote, ["ark1qmine", "ark1qother"]);
                return undefined;
            } catch (error) {
                return error;
            }
        })();
        expect(mismatch).toBeInstanceOf(AddressMismatch);
        // Never fund past this — the error must carry EVERY candidate tried,
        // so a caller can see both shapes were refused.
        expect((mismatch as AddressMismatch).derived).toEqual(["ark1qmine", "ark1qother"]);
    });

    it("assertFundable gates on invoice expiry, valid_until, and refund headroom", () => {
        const quote = quoteFixture();
        const now = 1_800_000_000;
        assertFundable({ quote, invoiceExpiresAt: now + 3600, now });
        expect(() => assertFundable({ quote, invoiceExpiresAt: now, now })).toThrow(/expired/);
        expect(() =>
            assertFundable({ quote, invoiceExpiresAt: now + 3600, now: quote.valid_until }),
        ).toThrow(/fresh/);
        const short = quoteFixture({ refund_locktime: now + 60 * 60 });
        expect(() => assertFundable({ quote: short, invoiceExpiresAt: now + 7200, now })).toThrow(
            /headroom/,
        );
    });

    it("assertFundable refuses a valid_until it cannot compare against", () => {
        const now = 1_800_000_000;
        // The wire is JSON: `valid_until` is typed number here but nothing
        // typechecks the solver's payload, and `now >= NaN` is false — the
        // expiry gate would pass rather than fail.
        for (const valid_until of [Number.NaN, Number.POSITIVE_INFINITY, "soon", undefined]) {
            const quote = quoteFixture({ valid_until: valid_until as unknown as number });
            const refusal = ((): unknown => {
                try {
                    assertFundable({ quote, invoiceExpiresAt: now + 3600, now });
                    return undefined;
                } catch (error) {
                    return error;
                }
            })();
            expect((refusal as { reason?: string }).reason).toBe("quote_malformed");
        }
    });
});

describe("expectQuote", () => {
    it("exports the refusal vocabulary clients use for typed handling", async () => {
        const publicApi = (await import("../src/index")) as Record<string, unknown>;
        const codes = publicApi.RFQ_REFUSAL_ERROR_CODES as string[] | undefined;
        const recognises = publicApi.isRfqRefusalErrorCode as
            | ((value: unknown) => boolean)
            | undefined;

        expect(codes).toContain("invoice_cltv_too_large");
        expect(recognises?.("invoice_cltv_too_large")).toBe(true);
        expect(recognises?.("backend_exception")).toBe(false);
    });

    it("refuses a quote for a pair other than the one requested, case included", () => {
        const requested = LIGHTNING_SEND_PAIR;
        expect(expectQuote(quoteFixture(), RFQ_ID, requested).to_amount).toBe(2100);
        expect(() =>
            expectQuote(quoteFixture({ pair: "onchain:BTC->arkade:BTC" }), RFQ_ID, requested),
        ).toThrow(/not the requested/);
        expect(() =>
            expectQuote(quoteFixture({ pair: requested.toUpperCase() }), RFQ_ID, requested),
        ).toThrow(/not the requested/);
    });

    it("accepts any pair when the request named none", () => {
        expect(expectQuote(quoteFixture({ pair: "anything" }), RFQ_ID).rfq_id).toBe(RFQ_ID);
    });

    it("still reports a refusal as a refusal, not as a pair mismatch", () => {
        expect(() =>
            expectQuote(
                { v: 1, type: "rfq_refusal", rfq_id: RFQ_ID, reason: "exposure_cap" },
                RFQ_ID,
                LIGHTNING_SEND_PAIR,
            ),
        ).toThrow(SwapRefusal);
    });

    it("surfaces recognised client-safe refusal details", () => {
        const reply = {
            v: 1,
            type: "rfq_refusal",
            rfq_id: RFQ_ID,
            reason: "unsupported_payload",
            error_code: "invoice_cltv_too_large",
            field: "profile.invoice",
            actual: 624,
            limit: 288,
            unit: "blocks",
        };

        let refusal: SwapRefusal | undefined;
        try {
            expectQuote(reply, RFQ_ID);
        } catch (error) {
            refusal = error as SwapRefusal;
        }

        expect(refusal).toMatchObject({
            reason: "unsupported_payload",
            errorCode: "invoice_cltv_too_large",
            field: "profile.invoice",
            actual: 624,
            limit: 288,
            unit: "blocks",
        });
        expect(refusal?.message).toContain("624 blocks, limit 288");
    });

    it("keeps an unrecognised diagnostic generic", () => {
        const reply = {
            v: 1,
            type: "rfq_refusal",
            rfq_id: RFQ_ID,
            reason: "unsupported_payload",
            error_code: "backend_exception",
            field: "internal.stack",
            actual: 624,
            limit: 288,
            unit: "secret",
        };

        let refusal: SwapRefusal | undefined;
        try {
            expectQuote(reply, RFQ_ID);
        } catch (error) {
            refusal = error as SwapRefusal;
        }

        expect(refusal).toMatchObject({
            message: "solver refused: unsupported_payload",
            reason: "unsupported_payload",
        });
        expect(refusal?.errorCode).toBeUndefined();
        expect(refusal?.field).toBeUndefined();
        expect(refusal?.actual).toBeUndefined();
        expect(refusal?.limit).toBeUndefined();
        expect(refusal?.unit).toBeUndefined();
    });
});

describe("httpTransport", () => {
    const jsonResponse = (status: number, body: unknown): Response =>
        new Response(JSON.stringify(body), { status });

    it("returns the quote and correlates by rfq_id", async () => {
        const transport = httpTransport("http://solver", {
            fetchImpl: async () => jsonResponse(201, quoteFixture()),
        });
        const quote = await transport.requestQuote(
            lightningSendRequest({
                rfqId: RFQ_ID,
                invoice: "ln",
                refundAddress: "a",
                senderPubkey: key(13),
            }),
        );
        expect(quote.to_amount).toBe(2100);
    });

    it("throws SwapRefusal with the closed reason on a refusal", async () => {
        const transport = httpTransport("http://solver", {
            fetchImpl: async () =>
                jsonResponse(422, {
                    v: 1,
                    type: "rfq_refusal",
                    rfq_id: RFQ_ID,
                    reason: "exposure_cap",
                }),
        });
        await expect(
            transport.requestQuote(
                lightningSendRequest({
                    rfqId: RFQ_ID,
                    invoice: "ln",
                    refundAddress: "a",
                    senderPubkey: key(13),
                }),
            ),
        ).rejects.toMatchObject({ name: "SwapRefusal", reason: "exposure_cap" });
    });

    it("resolves status, and null on 404", async () => {
        const status = {
            v: 1,
            type: "rfq_status",
            rfq_id: RFQ_ID,
            state: "settled",
            updated_at: 1,
            profile: {},
        };
        const transport = httpTransport("http://solver", {
            fetchImpl: async (url) =>
                String(url).endsWith(`/v1/rfq/${RFQ_ID}`)
                    ? jsonResponse(200, status)
                    : jsonResponse(404, { v: 1, type: "not_found" }),
        });
        expect((await transport.status(RFQ_ID))?.state).toBe("settled");
        expect(await transport.status("ff".repeat(32))).toBeNull();
    });
});

describe("relayTransport", () => {
    it.each([-1, 0.5, NaN, Infinity, 2 ** 31])(
        "rejects invalid timeout %s before opening a socket",
        (timeoutMs) => {
            expect(() =>
                relayTransport("ws://relay", {
                    solverPubkey: "ab".repeat(32),
                    clientPubkey: "cd".repeat(32),
                    timeoutMs,
                }),
            ).toThrow("timeoutMs");
        },
    );

    /** A scripted solver on the other side of a fake socket: subscribes are
     * acknowledged silently; each published rfq_request gets the scripted
     * reply, addressed back like a relay would deliver it. */
    class FakeSocket implements RelaySocket {
        private listeners = new Map<string, ((event: any) => void)[]>();
        constructor(private readonly reply: (payload: any) => unknown) {
            queueMicrotask(() => this.emit("open", {}));
        }
        addEventListener(type: string, listener: (event: any) => void): void {
            this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
        }
        send(data: string): void {
            const frame = JSON.parse(data);
            if (frame.op !== "event") return;
            const payload = this.reply(frame.event.payload);
            queueMicrotask(() =>
                this.emit("message", {
                    data: JSON.stringify({ op: "event", event: { payload } }),
                }),
            );
        }
        close(): void {}
        private emit(type: string, event: unknown): void {
            for (const listener of this.listeners.get(type) ?? []) listener(event);
        }
    }

    const transportWith = (reply: (payload: any) => unknown) =>
        relayTransport("ws://relay", {
            solverPubkey: "ab".repeat(32),
            clientPubkey: "cd".repeat(32),
            WebSocketCtor: class extends FakeSocket {
                constructor() {
                    super(reply);
                }
            } as unknown as new (
                url: string,
            ) => RelaySocket,
            timeoutMs: 1000,
        });

    it("round-trips a quote over the relay framing, correlated by rfq_id", async () => {
        const transport = transportWith((request) => ({
            ...quoteFixture(),
            rfq_id: request.rfq_id,
        }));
        const quote = await transport.requestQuote(
            lightningSendRequest({
                rfqId: newRfqId(),
                invoice: "ln",
                refundAddress: "a",
                senderPubkey: key(13),
            }),
        );
        expect(quote.type).toBe("rfq_quote");
        await transport.close();
    });

    it("delivers refusals as SwapRefusal and answers status requests", async () => {
        const transport = transportWith((request) =>
            request.type === "rfq_status_request"
                ? {
                      v: 1,
                      type: "rfq_status",
                      rfq_id: request.rfq_id,
                      state: "quoted",
                      updated_at: 1,
                      profile: {},
                  }
                : { v: 1, type: "rfq_refusal", rfq_id: request.rfq_id, reason: "unsupported_pair" },
        );
        await expect(
            transport.requestQuote(
                lightningSendRequest({
                    rfqId: newRfqId(),
                    invoice: "ln",
                    refundAddress: "a",
                    senderPubkey: key(13),
                }),
            ),
        ).rejects.toThrow(SwapRefusal);
        expect((await transport.status(newRfqId()))?.state).toBe("quoted");
        await transport.close();
    });
});

describe("offerTermsFromQuote", () => {
    it("binds the quoted to_amount as the offer's wantAmount", () => {
        const wantAsset = asset.AssetId.fromBytes(hex.decode(USD_ID));
        const offerAsset = asset.AssetId.fromBytes(hex.decode(CHF_ID));
        const terms = offerTermsFromQuote(quoteFixture({ to_amount: 12_345 }), { wantAsset });
        expect(terms.wantAmount).toBe(12_345n);
        expect(terms.wantAsset).toBe(wantAsset);
        expect(
            offerTermsFromQuote(quoteFixture({ to_amount: "54321" }), {
                wantAsset,
                offerAsset,
            }),
        ).toEqual({ wantAmount: 54_321n, wantAsset });
        expect(() => offerTermsFromQuote(quoteFixture(), {})).toThrow(/at least one/);
    });
});

/** The max-fee gate: the client's own ceiling on what a quote may charge. */
describe("assertFundable — the max-fee gate", () => {
    const now = 1_800_000_000;
    const fundable = (over: Partial<RfqQuote>, maxFee?: { bps?: number; sats?: number }) =>
        assertFundable({
            quote: quoteFixture({ valid_until: now + 900, refund_locktime: now + 7200, ...over }),
            invoiceExpiresAt: now + 3600,
            now,
            maxFee,
        });

    it("does not gate at all when no ceiling is given", () => {
        expect(() => fundable({ from_amount: 10_000, to_amount: 1 })).not.toThrow();
    });

    const reasonOf = (run: () => unknown): string => {
        try {
            run();
        } catch (error) {
            return (error as { reason?: string }).reason ?? "<threw without a reason>";
        }
        return "<did not throw>";
    };

    it.each([
        ["bps past 100%", { bps: 10_001 }],
        ["negative bps", { bps: -1 }],
        ["fractional bps", { bps: 12.5 }],
        ["negative sats", { sats: -1 }],
        ["fractional sats", { sats: 0.5 }],
    ])("refuses a ceiling that is not a usable bound: %s", (_label, maxFee) => {
        expect(reasonOf(() => fundable({ from_amount: 100_000, to_amount: 99_999 }, maxFee))).toBe(
            "max_fee_out_of_range",
        );
    });

    it("allows the boundary values, so the guard does not become the bug", () => {
        const quote = { from_amount: 100_000, to_amount: 99_999 };
        expect(() => fundable(quote, { bps: 10_000 })).not.toThrow();
        expect(() => fundable(quote, { bps: 0, sats: 1 })).not.toThrow();
        expect(() => fundable(quote, { sats: 0, bps: 1 })).not.toThrow();
    });

    it("refuses a fee above the proportional ceiling", () => {
        expect(() =>
            fundable({ from_amount: 100_000, to_amount: 99_000 }, { bps: 100 }),
        ).not.toThrow();
        expect(() => fundable({ from_amount: 100_000, to_amount: 98_999 }, { bps: 100 })).toThrow(
            /fee/i,
        );
    });

    it("allows a flat network fee on a small swap that a bare percentage would refuse", () => {
        expect(() => fundable({ from_amount: 5_420, to_amount: 5_000 }, { bps: 100 })).toThrow(
            /fee/i,
        );
        expect(() =>
            fundable({ from_amount: 5_420, to_amount: 5_000 }, { bps: 100, sats: 1_000 }),
        ).not.toThrow();
    });

    it("keeps the proportional bound on a large swap, where the absolute one is slack", () => {
        // allowed = max(1_000, 1% of 500_000) = 5_000.
        expect(() =>
            fundable({ from_amount: 500_000, to_amount: 495_000 }, { bps: 100, sats: 1_000 }),
        ).not.toThrow();
        expect(() =>
            fundable({ from_amount: 500_000, to_amount: 494_999 }, { bps: 100, sats: 1_000 }),
        ).toThrow(/fee/i);
    });

    it("refuses to pretend it can gate a cross-asset pair", () => {
        expect(() =>
            fundable(
                { pair: "arkade:BTC->custom:USD", from_amount: 100_000, to_amount: 42 },
                { bps: 100 },
            ),
        ).toThrow(/cross-asset|different assets/i);
    });

    it("refuses a ceiling that names neither bound, rather than tolerating no fee", () => {
        expect(() => fundable({ from_amount: 100_000, to_amount: 99_999 }, {})).toThrow(
            /bps|sats/i,
        );
    });
});

/**
 * Cross-asset: with `R` in to-units per from-unit the fee in FROM units is
 * `(from_amount * R - to_amount) / R`, and the same max() rule applies.
 */
describe("assertFundable — the max-fee gate, cross-asset", () => {
    const now = 1_800_000_000;
    const CROSS = "arkade:BTC->custom:USD";
    const gate = (
        over: Partial<RfqQuote>,
        maxFee?: { bps?: number; sats?: number; referenceRate?: number },
    ) =>
        assertFundable({
            quote: quoteFixture({
                pair: CROSS,
                from_amount: 100_000,
                valid_until: now + 900,
                refund_locktime: now + 7200,
                ...over,
            }),
            invoiceExpiresAt: now + 3600,
            now,
            maxFee,
        });

    it("gates on the spread against the caller's own rate", () => {
        // R = 0.5: 100_000 sats is worth 50_000; 49_500 received = 1_000 sats fee = 1%.
        expect(() => gate({ to_amount: 49_500 }, { bps: 100, referenceRate: 0.5 })).not.toThrow();
        expect(() => gate({ to_amount: 49_499 }, { bps: 100, referenceRate: 0.5 })).toThrow(/fee/i);
    });

    it("still refuses when no rate is supplied — unchanged from before", () => {
        expect(() => gate({ to_amount: 42 }, { bps: 100 })).toThrow(/different assets|rate/i);
    });

    it("refuses a rate that cannot price anything", () => {
        for (const referenceRate of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
            expect(() => gate({ to_amount: 49_500 }, { bps: 100, referenceRate })).toThrow(
                /referenceRate/i,
            );
        }
    });

    // The only case that distinguishes ceil from floor: R = 3, 2_999 short =
    // 999.67 sats, which ceil refuses against a 999-sat ceiling and floor funds.
    it("rounds a fractional cross-asset fee up, not down", () => {
        expect(() => gate({ to_amount: 297_001 }, { sats: 999, referenceRate: 3 })).toThrow(/fee/i);
    });

    it("ignores a rate on a same-asset pair, where the exact fee is already known", () => {
        expect(() =>
            assertFundable({
                quote: quoteFixture({
                    from_amount: 100_000,
                    to_amount: 99_500,
                    valid_until: now + 900,
                    refund_locktime: now + 7200,
                }),
                invoiceExpiresAt: now + 3600,
                now,
                maxFee: { bps: 100, referenceRate: 0.5 },
            }),
        ).not.toThrow();
    });
});

describe("arkade↔arkade wire compat", () => {
    it("encodes bigint amounts as canonical strings", async () => {
        const { canonicalAssetAmount } = await import("../src/rfq");
        expect(canonicalAssetAmount(5000n)).toBe("5000");
        expect(canonicalAssetAmount(5000)).toBe("5000");
        expect(canonicalAssetAmount("5000")).toBe("5000");
        expect(() => canonicalAssetAmount(0)).toThrow(/positive/);
        expect(() => canonicalAssetAmount(0n)).toThrow(/positive/);
        expect(() => canonicalAssetAmount("01")).toThrow(/canonical/);
        expect(() => canonicalAssetAmount(1.5)).toThrow(/safe integer/);
    });

    it("refuses malformed maker keys", async () => {
        const { normalizeMakerPkScript, normalizeMakerPublicKey } = await import("../src/rfq");
        expect(() => normalizeMakerPkScript(key(1))).toThrow(/34 bytes/);
        expect(() => normalizeMakerPublicKey(new Uint8Array(33).fill(2))).toThrow(/x-only/);
        expect(normalizeMakerPublicKey(key(1))).toBe(hex.encode(key(1)));
        expect(normalizeMakerPkScript(p2tr(key(5)))).toBe(hex.encode(p2tr(key(5))));
    });

    it("gates arkade quotes on valid_until only (no timelock)", async () => {
        const { assertArkadeFundable } = await import("../src/rfq");
        const now = 1_800_000_000;
        const base = quoteFixture({
            pair: `arkade:BTC->arkade:${USD_ID}`,
            from_amount: "5000",
            to_amount: "4900",
            valid_until: now + 30,
        });
        expect(() => assertArkadeFundable({ quote: base, now })).not.toThrow();
        expect(() => assertArkadeFundable({ quote: base, now: now + 30 })).toThrow(/lapsed/);
    });

    it("verifyOfferAddress matches both address and script", async () => {
        const { verifyOfferAddress, AddressMismatch: Mismatch } = await import("../src/rfq");
        const derived = { address: "ark1qmine", swapPkScript: p2tr(key(5)) };
        const quote = quoteFixture({
            profile: {
                offer_address: "ark1qmine",
                offer_pk_script: hex.encode(p2tr(key(5))),
            },
        });
        expect(verifyOfferAddress(quote, derived)).toBe(derived);
        expect(() =>
            verifyOfferAddress(quoteFixture({ profile: { offer_address: "ark1qother" } }), derived),
        ).toThrow(Mismatch);
    });

    it("offerTermsFromQuote binds string to_amount as bigint", () => {
        const wantAsset = asset.AssetId.fromBytes(hex.decode(USD_ID));
        const terms = offerTermsFromQuote(quoteFixture({ to_amount: "12345" }), { wantAsset });
        expect(terms.wantAmount).toBe(12_345n);
    });
});
