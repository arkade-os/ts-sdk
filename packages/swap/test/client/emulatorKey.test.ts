import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hex } from "@scure/base";
import { createSwapClient } from "../../src/client/client";
import { QuoteVerificationFailed } from "../../src/client/errors";
import type { QuoteInput } from "../../src/client/quote";
import { UNIFIED_HTLC_V1 } from "../../src/rfq-contract";
import {
    ARK_INFO,
    BITCOIN_PAYOUT_ADDRESS,
    EMULATOR_PUBKEY,
    EMULATOR_PUBKEY_HEX,
    OPERATOR_PUBKEY,
    PAYMENT_HASH,
    assetCard,
    clockAt,
    feedServing,
    hdWallet,
    invoiceFor,
    lightningCard,
    onchainCard,
    solverFor,
    solverTransport,
    type SolverAnswer,
    stubFeeEstimate,
} from "./fixtures";

const NOW = 1_700_000_000;
const CLOCK = clockAt(NOW);
// Compressed, as the operator reports it: the request must still name the x-only key.
const INFO = { ...ARK_INFO, signerPubkey: `02${hex.encode(OPERATOR_PUBKEY)}` };

const HTLC_ROUTES: [string, () => QuoteInput][] = [
    ["arkade -> lightning", () => ({ to: invoiceFor(PAYMENT_HASH, CLOCK) })],
    ["lightning -> arkade", () => ({ via: "lightning", amount: 5_000n, amountOn: "give" })],
    [
        "arkade -> onchain",
        () => ({ to: BITCOIN_PAYOUT_ADDRESS, amount: 100_000n, amountOn: "give" }),
    ],
];
const assetInput = (): QuoteInput => ({
    give: "BTC",
    take: "USD",
    amount: 10_000n,
    amountOn: "give",
});

const clientOn = async (over: { override?: string; answer?: SolverAnswer } = {}) => {
    const transport = solverTransport(over.answer ?? solverFor(CLOCK));
    const client = createSwapClient({
        wallet: await hdWallet({ info: INFO }),
        discovery: { snapshot: [lightningCard, onchainCard, assetCard] },
        ...(over.override === undefined ? {} : { emulatorPubkey: over.override }),
        transportFor: () => transport,
        fetchImpl: feedServing().fetch,
    });
    return { client, sent: transport.sent };
};

beforeEach(() => {
    stubFeeEstimate();
    vi.useFakeTimers();
    vi.setSystemTime(NOW * 1000);
});

afterEach(() => {
    vi.useRealTimers();
});

describe("quote() emulator keys", () => {
    it.each(HTLC_ROUTES)(
        "%s: omits the emulator key on unified requests",
        async (_route, input) => {
            const { client, sent } = await clientOn({ override: EMULATOR_PUBKEY_HEX });
            await client.quote(input());
            expect(sent[0]?.contract_versions).toEqual([UNIFIED_HTLC_V1]);
            expect(sent[0]?.profile).not.toHaveProperty("emulator_pubkey");
        },
    );

    it("names the operator's x-only key or the override on an asset swap", async () => {
        const byDefault = await clientOn();
        await byDefault.client.quote(assetInput());
        expect(byDefault.sent[0].profile).toHaveProperty(
            "emulator_pubkey",
            hex.encode(OPERATOR_PUBKEY),
        );

        const own = await clientOn({ override: EMULATOR_PUBKEY_HEX });
        await own.client.quote(assetInput());
        expect(own.sent[0].profile).toHaveProperty("emulator_pubkey", hex.encode(EMULATOR_PUBKEY));
    });

    it("refuses an asset swap solver that derives on another key", async () => {
        const honest = solverFor(CLOCK);
        const answer: SolverAnswer = (payload) =>
            honest({
                ...payload,
                profile: {
                    ...(payload.profile as object),
                    emulator_pubkey: hex.encode(EMULATOR_PUBKEY),
                },
            });
        const { client } = await clientOn({ answer });
        await expect(client.quote(assetInput())).rejects.toBeInstanceOf(QuoteVerificationFailed);
    });
});
