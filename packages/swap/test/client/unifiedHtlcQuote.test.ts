import { RestExecutorProvider } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import { Address, OutScript } from "@scure/btc-signer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSwapClient } from "../../src/client/client";
import type { QuoteId, QuoteInput } from "../../src/client/quote";
import { onchainSwapRail } from "../../src/payment/onchainSwap";
import { UNIFIED_HTLC_V1, UNIFIED_HTLC_V2 } from "../../src/rfq-contract";
import { SwapRefusal, expectQuote, unilateralRefundWithoutReceiverDelay } from "../../src/rfq";
import {
    ARK_INFO,
    BITCOIN_CLAIM_DELAY,
    BITCOIN_PAYOUT_ADDRESS,
    BITCOIN_REFUND_DELAY,
    BOARDING_ADDRESS,
    CLAIM_DELAY,
    EMULATOR_PUBKEY_HEX,
    NETWORK,
    PAYMENT_HASH,
    RECEIVER_PK_SCRIPT,
    clockAt,
    feedServing,
    hdWallet,
    invoiceFor,
    lightningCard,
    lightningReceiveAnswer,
    onchainCard,
    onchainSendAnswer,
    solverFor,
    solverTransport,
    type SolverAnswer,
    stubFeeEstimate,
} from "./fixtures";

const NOW = 1_700_000_000;
const CLOCK = clockAt(NOW);
const SEND: QuoteInput = { to: invoiceFor(PAYMENT_HASH, CLOCK) };
const RECEIVE: QuoteInput = { via: "lightning", amount: 5_000n, amountOn: "give" };
const ONCHAIN: QuoteInput = { to: BITCOIN_PAYOUT_ADDRESS, amount: 90_000n, amountOn: "take" };
const lightningInputs = [
    ["arkade -> lightning", SEND],
    ["lightning -> arkade", RECEIVE],
] as const;

const unifiedHtlcAnswer = solverFor(CLOCK);

const clientWith = async (
    answer: SolverAnswer,
    options: {
        feeCap?: bigint;
        feeRate?: number | null;
        claimVsize?: number;
        version?: "unified-htlc-v1" | "unified-htlc-v2";
        executor?: boolean;
    } = {},
) => {
    const transport = solverTransport(answer);
    const client = createSwapClient({
        wallet: await hdWallet(),
        discovery: { snapshot: [lightningCard, onchainCard] },
        emulatorPubkey: EMULATOR_PUBKEY_HEX,
        transportFor: () => transport,
        fetchImpl: feedServing().fetch,
        policy: {
            rfq: {
                onchainHtlcMaxNetworkFeeSat: options.feeCap,
                onchainHtlcVersion: options.version,
            },
        },
        corridors: {
            onchain: {
                claimFeeRateSatVb: options.feeRate,
                claimVsize: options.claimVsize,
                executor: options.executor
                    ? { provider: new RestExecutorProvider("https://executor.example") }
                    : undefined,
            },
        },
    });
    return { client, transport };
};

beforeEach(() => {
    stubFeeEstimate();
    vi.useFakeTimers();
    vi.setSystemTime(NOW * 1000);
});

afterEach(() => {
    vi.useRealTimers();
});

describe("unified HTLC Lightning RFQ negotiation", () => {
    it.each(lightningInputs)(
        "derives the exact unified HTLC for %s by default",
        async (_, input) => {
            const { client, transport } = await clientWith(unifiedHtlcAnswer);
            const quote = await client.quote(input);
            expect(transport.sent).toHaveLength(1);
            expect(transport.sent[0]?.contract_versions).toEqual([UNIFIED_HTLC_V1]);
            expect(transport.sent[0]?.profile).not.toHaveProperty("emulator_pubkey");
            expect(transport.sent[0]?.profile).not.toHaveProperty("amount");
            expect(transport.sent[0]?.profile).not.toHaveProperty("claim_packet");
            expect(client.preparationOf(quote.id)).toMatchObject({
                contractVersion: UNIFIED_HTLC_V1,
                lockup: { script: { program: { name: "UnifiedHTLC" } } },
            });
            await client[Symbol.asyncDispose]();
        },
    );

    it.each([undefined, "contract_version_unsupported", "unsupported_emulator_pubkey"] as const)(
        "surfaces unsupported payload %s without a legacy retry",
        async (errorCode) => {
            const refusal = new SwapRefusal("unsupported_payload", undefined, { errorCode });
            const { client, transport } = await clientWith(() => {
                throw refusal;
            });
            await expect(client.quote(SEND)).rejects.toBe(refusal);
            expect(transport.sent).toHaveLength(1);
            await client[Symbol.asyncDispose]();
        },
    );

    it("does not fall back after an unknown coded refusal", async () => {
        const { client, transport } = await clientWith((payload) =>
            expectQuote(
                {
                    type: "rfq_refusal",
                    reason: "unsupported_payload",
                    error_code: "new_solver_error",
                },
                String(payload.rfq_id),
            ),
        );
        await expect(client.quote(SEND)).rejects.toBeInstanceOf(SwapRefusal);
        expect(transport.sent).toHaveLength(1);
        await client[Symbol.asyncDispose]();
    });

    it.each(lightningInputs)(
        "refuses when profile.amount for %s binds the wrong side",
        async (_, input) => {
            const { client } = await clientWith(async (payload) => {
                const quote = await unifiedHtlcAnswer(payload);
                return {
                    ...quote,
                    profile: {
                        ...quote.profile,
                        amount: String(input === RECEIVE ? quote.from_amount : quote.to_amount),
                    },
                };
            });
            await expect(client.quote(input)).rejects.toMatchObject({
                actual: expect.stringMatching(/profile.amount/),
            });
            await client[Symbol.asyncDispose]();
        },
    );

    it("refuses a solver that silently ignores a requested contract version", async () => {
        const { client, transport } = await clientWith(async (payload) => {
            const { contract_version: _, ...quote } = await unifiedHtlcAnswer(payload);
            return quote as Awaited<ReturnType<SolverAnswer>>;
        });
        await expect(client.quote(SEND)).rejects.toThrow(/expected unified-htlc-v1/);
        expect(transport.sent).toHaveLength(1);
        await client[Symbol.asyncDispose]();
    });

    it("refuses a lightning send whose solo refund opens before refund_locktime", async () => {
        const { client } = await clientWith(async (payload) => {
            const quote = await unifiedHtlcAnswer(payload);
            return {
                ...quote,
                profile: { ...quote.profile, refund_without_receiver_delay: CLAIM_DELAY },
            };
        });
        await expect(client.quote(SEND)).rejects.toMatchObject({
            actual: expect.stringMatching(/before refund_locktime/),
        });
        await client[Symbol.asyncDispose]();
    });

    it.each([
        [undefined, /missing profile\.refund_without_receiver_delay/],
        [CLAIM_DELAY + 1, /invalid refund_without_receiver_delay/],
        [unilateralRefundWithoutReceiverDelay(CLAIM_DELAY), /before refund_locktime/],
    ] as const)(
        "refuses a lightning receive with an unsafe solo refund delay of %s",
        async (delay, message) => {
            const { client } = await clientWith((payload) =>
                lightningReceiveAnswer(payload, CLOCK, {
                    refundWithoutReceiverDelay: unilateralRefundWithoutReceiverDelay(CLAIM_DELAY),
                    profile: { refund_without_receiver_delay: delay },
                }),
            );

            await expect(client.quote(RECEIVE)).rejects.toMatchObject({
                actual: expect.stringMatching(message),
            });
            await client[Symbol.asyncDispose]();
        },
    );

    it("refuses a quote with a non-taproot covenant destination", async () => {
        const { client } = await clientWith(async (payload) => {
            const quote = await unifiedHtlcAnswer(payload);
            return {
                ...quote,
                profile: { ...quote.profile, receiver_pk_script: "0014" + "01".repeat(20) },
            };
        });
        await expect(client.quote(SEND)).rejects.toMatchObject({
            actual: expect.stringMatching(/v1 P2TR/),
        });
        await client[Symbol.asyncDispose]();
    });
});

describe("unified HTLC Bitcoin RFQ negotiation", () => {
    it.each([
        ["default", {}, 369n],
        ["configured rate and larger claim size", { feeRate: 2.5, claimVsize: 380 }, 950n],
        ["explicit cap", { feeCap: 1_000n }, 1_000n],
        ["explicit cap with automatic fee disabled", { feeRate: null, feeCap: 1_000n }, 1_000n],
    ] as const)(
        "binds both legs and prices the exact net payout with the %s",
        async (_, options, cap) => {
            const { client, transport } = await clientWith(unifiedHtlcAnswer, options);
            const quote = await client.quote(ONCHAIN);

            expect(quote.take.amount).toBe(90_000n);
            expect(quote.fee?.amount).toBe(10_000n);
            expect(transport.sent[0]).toMatchObject({
                amount: (90_000n + cap).toString(),
                contract_versions: [UNIFIED_HTLC_V1],
                profile: {
                    payout_pk_script: hex.encode(RECEIVER_PK_SCRIPT),
                    max_network_fee: cap.toString(),
                },
            });
            expect(transport.sent[0]?.profile).not.toHaveProperty("emulator_pubkey");
            expect(client.preparationOf(quote.id)).toMatchObject({
                contractVersion: UNIFIED_HTLC_V1,
                expectedAmount: 90_000n + cap,
                lockup: { script: { program: { name: "UnifiedHTLC" } } },
                onchainHtlc: {
                    maxNetworkFee: cap.toString(),
                    boardingExitDelay: Number(ARK_INFO.boardingExitDelay),
                    refundDelay: BITCOIN_REFUND_DELAY,
                    claimDelay: BITCOIN_CLAIM_DELAY,
                },
                htlc: { covenant: { rail: "bitcoin", claimFeeCapSat: cap, minClaimSat: 90_000n } },
            });
            await client[Symbol.asyncDispose]();
        },
    );

    it("adds the claim fee once behind the onchain-swap rail", async () => {
        const { client, transport } = await clientWith(unifiedHtlcAnswer);
        const rail = onchainSwapRail(client, { claimFeeRateSatVb: 1 });

        const quote = await rail.quote(
            { raw: BITCOIN_PAYOUT_ADDRESS, amount: 90_000 },
            { wallet: {} as never, prefs: {} },
        );

        expect(transport.sent[0]).toMatchObject({ amount: "90369" });
        expect(client.preparationOf(quote.meta?.quoteId as QuoteId)).toMatchObject({
            htlc: { covenant: { minClaimSat: 90_000n } },
        });
        expect(quote.amount).toBe(90_000);
        expect(quote.meta).toMatchObject({ claimFeeSats: 369, htlcAmountSats: 90_369 });
        await client[Symbol.asyncDispose]();
    });

    it.each([
        ["a live estimate above the configured rate, with headroom", 1, async () => 2.5, 1_384n],
        [
            "headroom that lifts a lower estimate over the configured rate",
            3,
            async () => 2.5,
            1_384n,
        ],
        ["a configured rate above the estimate and its headroom", 3, async () => 1.5, 1_107n],
        ["a failed fee read", 1, async () => Promise.reject(new Error("offline")), 369n],
        ["an unusable estimate", 1, async () => Number.NaN, 369n],
    ])("budgets the claim from %s", async (_, feeRate, estimate, cap) => {
        stubFeeEstimate().mockImplementation(estimate);
        const { client, transport } = await clientWith(unifiedHtlcAnswer, { feeRate });
        const quote = await client.quote(ONCHAIN);

        expect(quote.take.amount).toBe(90_000n);
        expect(transport.sent[0]).toMatchObject({
            amount: (90_000n + cap).toString(),
            profile: { max_network_fee: cap.toString() },
        });
        expect(client.preparationOf(quote.id)).toMatchObject({
            expectedAmount: 90_000n + cap,
            htlc: { covenant: { claimFeeCapSat: cap } },
        });
        await client[Symbol.asyncDispose]();
    });

    it("does not re-price an explicit cap at the live rate", async () => {
        stubFeeEstimate().mockResolvedValue(2);
        const { client, transport } = await clientWith(unifiedHtlcAnswer, { feeCap: 1_000n });
        await client.quote(ONCHAIN);

        expect(transport.sent[0]).toMatchObject({ profile: { max_network_fee: "1000" } });
        await client[Symbol.asyncDispose]();
    });

    it("refuses an explicit cap the live rate has outgrown", async () => {
        stubFeeEstimate().mockResolvedValue(50);
        const { client, transport } = await clientWith(unifiedHtlcAnswer, { feeCap: 1_000n });

        await expect(client.quote(ONCHAIN)).rejects.toThrow(/below the minimum claim budget/);
        expect(transport.sent[0]).toMatchObject({ profile: { max_network_fee: "1000" } });
        await client[Symbol.asyncDispose]();
    });

    it("does not read the live rate in manual mode", async () => {
        const fee = stubFeeEstimate().mockResolvedValue(50);
        const options = { feeRate: null, feeCap: 1_000n };
        const { client, transport } = await clientWith(unifiedHtlcAnswer, options);
        await client.quote(ONCHAIN);

        expect(fee).not.toHaveBeenCalled();
        expect(transport.sent[0]).toMatchObject({ profile: { max_network_fee: "1000" } });
        await client[Symbol.asyncDispose]();
    });

    it("stops before requesting a Bitcoin quote when no claim fee budget is configured", async () => {
        const { client, transport } = await clientWith(unifiedHtlcAnswer, { feeRate: null });
        await expect(client.quote(ONCHAIN)).rejects.toThrow(/fee|budget/i);
        expect(transport.sent).toHaveLength(0);
        await client[Symbol.asyncDispose]();
    });

    it("surfaces unsupported unified Bitcoin quotes without dropping the fee cap or retrying", async () => {
        const refusal = new SwapRefusal("unsupported_payload", undefined, {
            errorCode: "contract_version_unsupported",
        });
        const { client, transport } = await clientWith(
            () => {
                throw refusal;
            },
            { feeCap: 1_000n },
        );
        await expect(client.quote(ONCHAIN)).rejects.toBe(refusal);
        expect(transport.sent).toHaveLength(1);
        expect(transport.sent[0]).toMatchObject({
            amount: "91000",
            contract_versions: [UNIFIED_HTLC_V1],
            profile: { max_network_fee: "1000" },
        });
        await client[Symbol.asyncDispose]();
    });

    it("refuses a different contract version on a new quote", async () => {
        const { client, transport } = await clientWith(async (request) => ({
            ...(await unifiedHtlcAnswer(request)),
            contract_version: "unknown-htlc",
        }));
        await expect(client.quote(ONCHAIN)).rejects.toThrow(/expected unified-htlc-v1/);
        expect(transport.sent).toHaveLength(1);
        await client[Symbol.asyncDispose]();
    });

    it.each([undefined, CLAIM_DELAY])(
        "refuses a combined HTLC quote with Arkade solo-refund delay %s",
        async (delay) => {
            const { client } = await clientWith(async (request) => {
                const quote = await unifiedHtlcAnswer(request);
                return {
                    ...quote,
                    profile: { ...quote.profile, refund_without_receiver_delay: delay },
                };
            });
            await expect(client.quote(ONCHAIN)).rejects.toMatchObject({
                actual: expect.stringMatching(
                    /refund_without_receiver_delay|before refund_locktime/,
                ),
            });
            await client[Symbol.asyncDispose]();
        },
    );

    it("refuses a fee cap that can relay the baseline claim but cannot relay the covenant claim", async () => {
        const { client } = await clientWith(unifiedHtlcAnswer, { feeCap: 200n });
        await expect(client.quote(ONCHAIN)).rejects.toThrow(/below the minimum claim budget/);
        await client[Symbol.asyncDispose]();
    });

    it("refuses an L1 address that does not match the negotiated script", async () => {
        const { client } = await clientWith(async (request) => {
            const quote = await unifiedHtlcAnswer(request);
            return {
                ...quote,
                profile: { ...quote.profile, htlc_address: BITCOIN_PAYOUT_ADDRESS },
            };
        });

        await expect(client.quote(ONCHAIN)).rejects.toMatchObject({
            actual: BITCOIN_PAYOUT_ADDRESS,
        });
        await client[Symbol.asyncDispose]();
    });

    it.each([
        "0014" + "12".repeat(20),
        "0020" + "34".repeat(32),
        "a914" + "56".repeat(20) + "87",
        "76a914" + "78".repeat(20) + "88ac",
    ])("binds the external Bitcoin destination %s", async (script) => {
        const { client, transport } = await clientWith(unifiedHtlcAnswer);
        const to = Address(NETWORK).encode(OutScript.decode(hex.decode(script)));
        const quote = await client.quote({ ...ONCHAIN, to });
        expect(transport.sent[0]).toMatchObject({
            contract_versions: ["unified-htlc-v2"],
            profile: { payout_pk_script: script },
        });
        expect(client.preparationOf(quote.id)).toMatchObject({
            contractVersion: "unified-htlc-v2",
            htlc: { covenant: { payoutPkScript: hex.decode(script) } },
        });
        expect(quote.take.amount).toBe(90_000n);
        await client[Symbol.asyncDispose]();
    });

    it("refuses a v1 policy for a non-Taproot address before disclosing the quote", async () => {
        const { client, transport } = await clientWith(unifiedHtlcAnswer, {
            version: UNIFIED_HTLC_V1,
        });
        const input = { ...ONCHAIN, to: BOARDING_ADDRESS };
        await expect(client.resolve(input)).rejects.toThrow(/version/);
        await expect(client.quote(input)).rejects.toThrow(/version/);
        expect(transport.sent).toHaveLength(0);
        await client[Symbol.asyncDispose]();
    });

    it.each([UNIFIED_HTLC_V1, UNIFIED_HTLC_V2])(
        "accepts a Taproot solver choosing %s with an Executor and a shared fee budget",
        async (version) => {
            const { client, transport } = await clientWith(
                (payload) => onchainSendAnswer(payload, CLOCK, { serves: [version] }),
                { executor: true },
            );
            const quote = await client.quote(ONCHAIN);
            expect(transport.sent).toHaveLength(1);
            expect(transport.sent[0]).toMatchObject({
                contract_versions: [UNIFIED_HTLC_V2, UNIFIED_HTLC_V1],
                amount: "90369",
                profile: { max_network_fee: "369" },
            });
            expect(client.preparationOf(quote.id)).toMatchObject({
                contractVersion: version,
                htlc: { covenant: { claimFeeCapSat: 369n, minClaimSat: 90_000n } },
            });
            expect(quote.take.amount).toBe(90_000n);
            await client[Symbol.asyncDispose]();
        },
    );

    it("allows exact-fee v2 for a Taproot payout", async () => {
        const { client, transport } = await clientWith(unifiedHtlcAnswer, {
            version: "unified-htlc-v2",
            executor: true,
            feeRate: 2,
        });
        const quote = await client.quote(ONCHAIN);
        expect(transport.sent[0]).toMatchObject({
            contract_versions: ["unified-htlc-v2"],
            profile: { payout_pk_script: hex.encode(RECEIVER_PK_SCRIPT), max_network_fee: "730" },
        });
        expect(quote.take.amount).toBe(90_000n);
        await client[Symbol.asyncDispose]();
    });

    it.each([
        [BOARDING_ADDRESS, undefined],
        [BITCOIN_PAYOUT_ADDRESS, "unified-htlc-v2"],
    ] as const)("refuses a downgrade of %s", async (to, version) => {
        const { client, transport } = await clientWith(
            async (payload) => ({
                ...(await unifiedHtlcAnswer(payload)),
                contract_version: UNIFIED_HTLC_V1,
            }),
            { version, executor: true },
        );
        await expect(client.quote({ ...ONCHAIN, to })).rejects.toThrow(/expected unified-htlc-v2/);
        expect(transport.sent).toHaveLength(1);
        expect(transport.sent[0]?.contract_versions).toEqual([UNIFIED_HTLC_V2]);
        await client[Symbol.asyncDispose]();
    });

    it("orders the exact P2WPKH payout through the v2 payment rail", async () => {
        const script = "0014" + "12".repeat(20);
        const raw = Address(NETWORK).encode(OutScript.decode(hex.decode(script)));
        const { client, transport } = await clientWith(unifiedHtlcAnswer, { feeCap: 1_000n });
        const rail = onchainSwapRail(client, { claimFeeRateSatVb: 1 });
        const quote = await rail.quote(
            { raw, amount: 90_000 },
            { wallet: await hdWallet(), prefs: {} },
        );
        expect(transport.sent[0]).toMatchObject({
            amount: "91000",
            contract_versions: ["unified-htlc-v2"],
            profile: { payout_pk_script: script },
        });
        expect(quote).toMatchObject({
            amount: 90_000,
            fee: 10_000,
            total: 100_000,
            meta: { claimFeeSats: 1_000, htlcAmountSats: 91_000 },
        });
        await client[Symbol.asyncDispose]();
    });
});
