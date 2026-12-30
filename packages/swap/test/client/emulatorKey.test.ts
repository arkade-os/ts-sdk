import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hex } from "@scure/base";
import { createSwapClient } from "../../src/client/client";
import type { QuoteInput } from "../../src/client/quote";
import { UNIFIED_HTLC_V1 } from "../../src/rfq-contract";
import {
    ARK_INFO,
    BITCOIN_PAYOUT_ADDRESS,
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

const clientOn = async (over: { override?: string } = {}) => {
    const transport = solverTransport(solverFor(CLOCK));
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

    it.each([
        ["no", undefined],
        ["the operator's own", INFO.signerPubkey],
    ])("names no co-signer on an asset swap, with %s override", async (_, override) => {
        const { client, sent } = await clientOn({ override });
        await client.quote(assetInput());
        expect(sent[0]?.profile).not.toHaveProperty("emulator_pubkey");
    });
});
