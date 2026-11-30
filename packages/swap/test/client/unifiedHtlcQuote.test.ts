import { ArkAddress, UnifiedHTLC } from "@arkade-os/sdk";
import { ripemd160 } from "@noble/hashes/legacy.js";
import { hex } from "@scure/base";
import { Address } from "@scure/btc-signer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSwapClient } from "../../src/client/client";
import type { QuoteInput } from "../../src/client/quote";
import { UNIFIED_HTLC_V1 } from "../../src/rfq-contract";
import { SwapRefusal, expectQuote, unilateralRefundWithoutReceiverDelay } from "../../src/rfq";
import {
    ARK_INFO,
    BOARDING_ADDRESS,
    CLAIM_DELAY,
    EMULATOR_PUBKEY_HEX,
    HTLC_REFUND_PUBKEY,
    NETWORK,
    OPERATOR_PUBKEY,
    PAYMENT_HASH,
    RECEIVER_PK_SCRIPT,
    SOLVER_PUBKEY,
    SOLVER_REFUND_PK_SCRIPT,
    clockAt,
    feedServing,
    hdWallet,
    invoiceFor,
    lightningCard,
    onchainCard,
    solverFor,
    solverTransport,
    spotCard,
    type SolverAnswer,
} from "./fixtures";

const NOW = 1_700_000_000;
const CLOCK = clockAt(NOW);
const SEND: QuoteInput = { to: invoiceFor(PAYMENT_HASH, CLOCK) };
const RECEIVE: QuoteInput = { via: "lightning", amount: 5_000n, amountOn: "give" };
const ONCHAIN: QuoteInput = { to: BOARDING_ADDRESS, amount: 100_000n, amountOn: "give" };
const lightningInputs = [
    ["arkade -> lightning", SEND],
    ["lightning -> arkade", RECEIVE],
] as const;
const inputs = [...lightningInputs, ["arkade -> onchain", ONCHAIN]] as const;

const baselineRequest = solverFor(CLOCK);
const seconds = (value: number) => ({ type: "seconds" as const, value: BigInt(value) });
const unifiedHtlcAnswer: SolverAnswer = async (payload) => {
    const profile = payload.profile as Record<string, string>;
    const baseline = await baselineRequest({
        ...payload,
        profile: { ...profile, emulator_pubkey: EMULATOR_PUBKEY_HEX.slice(2) },
    });
    const solverFunds = payload.pair === "lightning:BTC->arkade:BTC";
    const clientAddress = solverFunds ? profile.payout_address : profile.refund_address;
    const clientProgram = ArkAddress.decode(clientAddress!).pkScript.slice(2);
    const amount = BigInt(solverFunds ? baseline.to_amount : baseline.from_amount);
    const soloRefundDelay = solverFunds
        ? unilateralRefundWithoutReceiverDelay(CLAIM_DELAY)
        : Math.ceil((CLOCK.refundLocktime - NOW) / 512) * 512;
    const script = UnifiedHTLC.script({
        rail: "arkade",
        sender: solverFunds ? SOLVER_PUBKEY : hex.decode(profile.client_refund_pubkey!),
        receiver: solverFunds ? hex.decode(profile.payout_pubkey!) : SOLVER_PUBKEY,
        operatorKey: OPERATOR_PUBKEY,
        preimageHash: ripemd160(hex.decode(profile.payment_hash ?? PAYMENT_HASH)),
        refundLocktime: BigInt(CLOCK.refundLocktime),
        claimDelay: seconds(CLAIM_DELAY),
        jointRefundDelay: seconds(CLAIM_DELAY),
        soloRefundDelay: seconds(soloRefundDelay),
        senderScript: solverFunds ? SOLVER_REFUND_PK_SCRIPT.slice(2) : clientProgram,
        receiverScript: solverFunds ? clientProgram : RECEIVER_PK_SCRIPT.slice(2),
        minClaimSat: amount,
        claimFeeCapSat: 0n,
    });
    return {
        ...baseline,
        contract_version: UNIFIED_HTLC_V1,
        profile: {
            ...baseline.profile,
            ...(!solverFunds && { refund_without_receiver_delay: soloRefundDelay }),
            lockup_address: script.address(NETWORK.hrp, OPERATOR_PUBKEY).encode(),
            amount: amount.toString(),
        },
    };
};

const clientWith = async (answer: SolverAnswer, preferUnifiedHtlc = false) => {
    const transport = solverTransport(answer);
    const client = createSwapClient({
        wallet: await hdWallet(),
        discovery: { snapshot: [lightningCard, onchainCard, spotCard] },
        emulatorPubkey: EMULATOR_PUBKEY_HEX,
        transportFor: () => transport,
        fetchImpl: feedServing().fetch,
        policy: { rfq: { preferUnifiedHtlc } },
    });
    return { client, transport };
};

const normalizedRequest = (payload: Record<string, unknown> | undefined) =>
    JSON.stringify({ ...payload, rfq_id: "<rfq>" });

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW * 1000);
});

afterEach(() => {
    vi.useRealTimers();
});

const golden = [
    '{"v":1,"type":"rfq_request","rfq_id":"<rfq>","pair":"arkade:BTC->lightning:BTC","amount_side":"to","profile":{"invoice":"lnbcrt50u1pj48uxypp5fwcxlrjw8fm3t5sp64eap2jzxa3w2hdt6cdzcq3837jke3kjjnsqdq8w3jhxaqxqrrssqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsw60xy","refund_address":"tark1qpf3lesxsy69q0f8yvfnyf7gv7kglfkg83fhaxjyc0zmm0wtrl3n04unvvd002swwz2rnh28lsqp4ngtqunkwzmxwr499zkg8jcpyl6207w25m","client_refund_pubkey":"55355ca83c973f1d97ce0e3843c85d78905af16b4dc531bc488e57212d230116","emulator_pubkey":"56b328b30c8bf5839e24058747879408bdb36241dc9c2e7c619faa12b2920967"}}',
    '{"v":1,"type":"rfq_request","rfq_id":"<rfq>","pair":"lightning:BTC->arkade:BTC","amount_side":"from","amount":"5000","profile":{"payment_hash":"0c3b75057ec6dcf23e5bb3ad0a6f348501f4533532d73414910107270196b867","payout_address":"tark1qpf3lesxsy69q0f8yvfnyf7gv7kglfkg83fhaxjyc0zmm0wtrl3n04unvvd002swwz2rnh28lsqp4ngtqunkwzmxwr499zkg8jcpyl6207w25m","payout_pubkey":"55355ca83c973f1d97ce0e3843c85d78905af16b4dc531bc488e57212d230116","emulator_pubkey":"56b328b30c8bf5839e24058747879408bdb36241dc9c2e7c619faa12b2920967"}}',
    '{"v":1,"type":"rfq_request","rfq_id":"<rfq>","pair":"arkade:BTC->onchain:BTC","amount_side":"from","amount":"100000","profile":{"payment_hash":"0c3b75057ec6dcf23e5bb3ad0a6f348501f4533532d73414910107270196b867","payout_pubkey":"55355ca83c973f1d97ce0e3843c85d78905af16b4dc531bc488e57212d230116","refund_address":"tark1qpf3lesxsy69q0f8yvfnyf7gv7kglfkg83fhaxjyc0zmm0wtrl3n04unvvd002swwz2rnh28lsqp4ngtqunkwzmxwr499zkg8jcpyl6207w25m","client_refund_pubkey":"55355ca83c973f1d97ce0e3843c85d78905af16b4dc531bc488e57212d230116","emulator_pubkey":"56b328b30c8bf5839e24058747879408bdb36241dc9c2e7c619faa12b2920967"}}',
];

describe("unified HTLC Lightning RFQ negotiation", () => {
    it.each(inputs.map(([name, input], i) => [name, input, golden[i]] as const))(
        "keeps the default %s request byte for byte",
        async (_, input, expected) => {
            const { client, transport } = await clientWith(baselineRequest);
            await client.quote(input);
            expect(normalizedRequest(transport.sent[0])).toBe(expected);
        },
    );

    it.each(lightningInputs)("derives the exact unified HTLC for %s", async (_, input) => {
        const { client, transport } = await clientWith(unifiedHtlcAnswer, true);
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
    });

    it.each([undefined, "contract_version_unsupported"] as const)(
        "retries the original request under a fresh id after %s",
        async (errorCode) => {
            const { client, transport } = await clientWith((payload) => {
                if (payload.contract_versions) {
                    throw new SwapRefusal("unsupported_payload", undefined, { errorCode });
                }
                return baselineRequest(payload);
            }, true);
            await expect(client.quote(SEND)).resolves.toBeDefined();
            expect(transport.sent).toHaveLength(2);
            expect(transport.sent[1]?.rfq_id).not.toBe(transport.sent[0]?.rfq_id);
            expect(normalizedRequest(transport.sent[1])).toBe(golden[0]);
        },
    );

    it("does not fall back after an unrelated refusal", async () => {
        const { client, transport } = await clientWith(() => {
            throw new SwapRefusal("unsupported_payload", undefined, {
                errorCode: "unsupported_emulator_pubkey",
            });
        }, true);
        await expect(client.quote(SEND)).rejects.toMatchObject({
            errorCode: "unsupported_emulator_pubkey",
        });
        expect(transport.sent).toHaveLength(1);
    });

    it("does not fall back after an unknown coded refusal", async () => {
        const { client, transport } = await clientWith(
            (payload) =>
                expectQuote(
                    {
                        type: "rfq_refusal",
                        reason: "unsupported_payload",
                        error_code: "new_solver_error",
                    },
                    String(payload.rfq_id),
                ),
            true,
        );
        await expect(client.quote(SEND)).rejects.toBeInstanceOf(SwapRefusal);
        expect(transport.sent).toHaveLength(1);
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
            }, true);
            await expect(client.quote(input)).rejects.toMatchObject({
                actual: expect.stringMatching(/profile.amount/),
            });
        },
    );

    it("refuses a solver that silently ignores a requested contract version", async () => {
        const { client, transport } = await clientWith(async (payload) => {
            const { contract_version: _, ...quote } = await unifiedHtlcAnswer(payload);
            return quote as Awaited<ReturnType<SolverAnswer>>;
        }, true);
        await expect(client.quote(SEND)).rejects.toThrow(/expected unified-htlc-v1/);
        expect(transport.sent).toHaveLength(1);
    });

    it("keeps the baseline onchain request when the Lightning upgrade is opted in", async () => {
        const { client, transport } = await clientWith(baselineRequest, true);
        await client.quote(ONCHAIN);
        expect(transport.sent).toHaveLength(1);
        expect(normalizedRequest(transport.sent[0])).toBe(golden[2]);
    });

    it("refuses an unsolicited unified HTLC version on onchain sends", async () => {
        const { client, transport } = await clientWith(unifiedHtlcAnswer, true);
        await expect(client.quote(ONCHAIN)).rejects.toThrow(/expected the baseline/);
        expect(transport.sent).toHaveLength(1);
    });

    it("refuses a lightning send whose solo refund opens before refund_locktime", async () => {
        const { client } = await clientWith(async (payload) => {
            const quote = await unifiedHtlcAnswer(payload);
            return {
                ...quote,
                profile: { ...quote.profile, refund_without_receiver_delay: CLAIM_DELAY },
            };
        }, true);
        await expect(client.quote(SEND)).rejects.toMatchObject({
            actual: expect.stringMatching(/before refund_locktime/),
        });
    });

    it("refuses a quote with a non-taproot covenant destination", async () => {
        const { client } = await clientWith(async (payload) => {
            const quote = await unifiedHtlcAnswer(payload);
            return {
                ...quote,
                profile: { ...quote.profile, receiver_pk_script: "0014" + "01".repeat(20) },
            };
        }, true);
        await expect(client.quote(SEND)).rejects.toMatchObject({
            actual: expect.stringMatching(/v1 P2TR/),
        });
    });
});

describe("unified HTLC Bitcoin RFQ negotiation", () => {
    const refundDelay = 360_448;
    const claimDelay = refundDelay + 512;
    const maxNetworkFee = 1000n;
    const destination = Address(NETWORK).encode({
        type: "tr",
        pubkey: RECEIVER_PK_SCRIPT.slice(2),
    });
    const input: QuoteInput = { to: destination, amount: 90_000n, amountOn: "take" };

    async function compositeClient(answer: SolverAnswer, feeCap = maxNetworkFee) {
        const transport = solverTransport(answer);
        const client = createSwapClient({
            wallet: await hdWallet({ info: { ...ARK_INFO, boardingExitDelay: 8192n } }),
            discovery: { snapshot: [onchainCard] },
            emulatorPubkey: EMULATOR_PUBKEY_HEX,
            transportFor: () => transport,
            fetchImpl: feedServing().fetch,
            policy: { rfq: { onchainHtlcMaxNetworkFeeSat: feeCap } },
        });
        return { client, transport };
    }

    const compositeQuote: SolverAnswer = async (request) => {
        const profile = request.profile as Record<string, string>;
        const arkade = await unifiedHtlcAnswer(request);
        const fee = BigInt(profile.max_network_fee!);
        const l1 = UnifiedHTLC.script({
            rail: "bitcoin",
            sender: HTLC_REFUND_PUBKEY,
            receiver: hex.decode(profile.payout_pubkey!),
            operatorKey: OPERATOR_PUBKEY,
            preimageHash: ripemd160(hex.decode(profile.payment_hash!)),
            refundLocktime: BigInt(CLOCK.htlcLocktime),
            claimDelay: seconds(claimDelay),
            jointRefundDelay: seconds(refundDelay),
            soloRefundDelay: seconds(refundDelay),
            minExitDelay: seconds(8192),
            senderScript: SOLVER_REFUND_PK_SCRIPT.slice(2),
            receiverScript: hex.decode(profile.payout_pk_script!).slice(2),
            minClaimSat: BigInt(arkade.to_amount) - fee,
            claimFeeCapSat: fee,
        });
        return {
            ...arkade,
            profile: {
                ...arkade.profile,
                htlc_address: l1.onchainAddress(NETWORK),
                htlc_refund_pk_script: hex.encode(SOLVER_REFUND_PK_SCRIPT),
                htlc_refund_delay: refundDelay,
                htlc_claim_delay: claimDelay,
                max_network_fee: profile.max_network_fee,
            },
        };
    };

    it("binds both unified HTLC legs and reports the exact net recipient amount", async () => {
        const { client, transport } = await compositeClient(compositeQuote);
        const quote = await client.quote(input);

        expect(quote.take.amount).toBe(90_000n);
        expect(quote.fee?.amount).toBe(10_000n);
        expect(transport.sent[0]).toMatchObject({
            amount: "91000",
            contract_versions: [UNIFIED_HTLC_V1],
            profile: {
                payout_pk_script: hex.encode(RECEIVER_PK_SCRIPT),
                max_network_fee: "1000",
            },
        });
        expect(transport.sent[0]?.profile).not.toHaveProperty("emulator_pubkey");
        expect(client.preparationOf(quote.id)).toMatchObject({
            contractVersion: UNIFIED_HTLC_V1,
            expectedAmount: 91_000n,
            lockup: { script: { program: { name: "UnifiedHTLC" } } },
            onchainHtlc: {
                maxNetworkFee: "1000",
                boardingExitDelay: 8192,
                refundDelay,
                claimDelay,
            },
            htlc: { covenant: { rail: "bitcoin", claimFeeCapSat: 1000n, minClaimSat: 90_000n } },
        });
        await client[Symbol.asyncDispose]();
    });

    it("drops the composite fields and re-prices the baseline fee after an unsupported version", async () => {
        const { client, transport } = await compositeClient((request) => {
            if (request.contract_versions) throw new SwapRefusal("unsupported_payload");
            return baselineRequest(request);
        });
        const quote = await client.quote(input);

        expect(quote.take.amount).toBe(90_000n);
        expect(transport.sent).toHaveLength(2);
        expect(transport.sent[1]?.rfq_id).not.toBe(transport.sent[0]?.rfq_id);
        expect(transport.sent[1]?.amount).toBe("90152");
        expect(transport.sent[1]).not.toHaveProperty("contract_versions");
        expect(transport.sent[1]?.profile).not.toHaveProperty("payout_pk_script");
        expect(transport.sent[1]?.profile).not.toHaveProperty("max_network_fee");
        await client[Symbol.asyncDispose]();
    });

    it("refuses a shared-version quote that still uses the two-leaf Bitcoin HTLC", async () => {
        const { client, transport } = await compositeClient(unifiedHtlcAnswer);
        await expect(client.quote(input)).rejects.toMatchObject({
            actual: expect.stringMatching(/quoted max_network_fee/),
        });
        expect(transport.sent).toHaveLength(1);
        await client[Symbol.asyncDispose]();
    });

    it("refuses a different contract version on a new quote", async () => {
        const { client, transport } = await compositeClient(async (request) => ({
            ...(await compositeQuote(request)),
            contract_version: "unknown-htlc",
        }));
        await expect(client.quote(input)).rejects.toThrow(/expected unified-htlc-v1/);
        expect(transport.sent).toHaveLength(1);
        await client[Symbol.asyncDispose]();
    });

    it.each([undefined, CLAIM_DELAY])(
        "refuses a combined HTLC quote with Arkade solo-refund delay %s",
        async (delay) => {
            const { client } = await compositeClient(async (request) => {
                const quote = await compositeQuote(request);
                return {
                    ...quote,
                    profile: { ...quote.profile, refund_without_receiver_delay: delay },
                };
            });
            await expect(client.quote(input)).rejects.toMatchObject({
                actual: expect.stringMatching(
                    /refund_without_receiver_delay|before refund_locktime/,
                ),
            });
            await client[Symbol.asyncDispose]();
        },
    );

    it("refuses a fee cap that can relay the baseline claim but cannot relay the covenant claim", async () => {
        const { client } = await compositeClient(compositeQuote, 200n);
        await expect(client.quote(input)).rejects.toThrow(/below the minimum claim budget/);
        await client[Symbol.asyncDispose]();
    });

    it("refuses an L1 address that does not match the negotiated script", async () => {
        const { client } = await compositeClient(async (request) => {
            const quote = await compositeQuote(request);
            return { ...quote, profile: { ...quote.profile, htlc_address: destination } };
        });

        await expect(client.quote(input)).rejects.toMatchObject({ actual: destination });
        await client[Symbol.asyncDispose]();
    });

    it("refuses a non-taproot destination before making the opted-in request", async () => {
        const { client, transport } = await compositeClient(compositeQuote);

        await expect(client.quote(ONCHAIN)).rejects.toThrow(/payout_not_taproot/);
        expect(transport.sent).toHaveLength(0);
        await client[Symbol.asyncDispose]();
    });
});
