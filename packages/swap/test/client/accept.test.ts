import { collectSwapRecords } from "../../src/repository";
/**
 * `accept()`: the ordering, the crash windows, and what a duplicate does.
 *
 * The centrepiece is the crash-window matrix. A process kill is not
 * reproducible in a unit test, so each window is reached by making the *next*
 * step fail and then asserting what is durable — which tests the same thing a
 * kill would, since what a kill leaves behind is exactly what the steps before
 * it wrote. The windows, in order: before register, before persist, after
 * persist and before funding, after funding and before the txid, after the txid.
 *
 * Every route is run through them: spot, lightning send and onchain send fund,
 * and the two receives fund nothing and so run the first rows only.
 */
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { hex } from "@scure/base";
import {
    ArkadeContractHandler,
    DefaultVtxo,
    SendDeadlineExceededError,
    VtxoReservedError,
    Wallet,
    type ExtendedVirtualCoin,
} from "@arkade-os/sdk";
import { createSwapClient, type SwapClient } from "../../src/client/client";
import { InMemoryAssetSwapRepository, type AssetSwapRepository } from "../../src/repository";
import {
    AcceptConflict,
    InsufficientFunds,
    MissingCorridorDep,
    QuoteExpired,
} from "../../src/client/errors";
import { OFFER_PACKET_TYPE, decodeOffer, restoreOfferCoverage } from "../../src/offer";
import { offerFactsOf } from "../../src/client/driveRecords";
import { promoteOfferContract, retireOfferContract } from "../../src/coverage";
import { retireUnsubmittedFunding } from "../../src/client/fundingNotSubmitted";
import { requestLightningSend } from "../../src/rfq";
import { createRfqSwapRecord } from "../../src/rfqRecord";
import { rfqSecretsProfile } from "../../src/rfqProfileParts";
import { conflictingFields } from "../../src/client/accept";
import { resolveCorridorBase } from "../../src/client/corridors/deps";
import { corridorSet } from "../../src/client/corridors/registry";
import { walletOperator } from "../../src/refund";
import type { Quote, QuoteInput } from "../../src/client/quote";
import {
    assetSwapIdOf,
    fundingWasNotSubmitted,
    type CorridorSwapRecord,
    type OfferSwapRecord,
} from "../../src/client/record";
import {
    BITCOIN_PAYOUT_ADDRESS,
    EMULATOR_PUBKEY_HEX,
    FUNDING_TXID,
    OPERATOR_PUBKEY,
    PAYMENT_HASH,
    USD_ASSET_ID,
    acceptWallet,
    clockAt,
    feedServing,
    invoiceFor,
    key,
    lightningCard,
    onchainCard,
    solverFor,
    solverTransport,
    spotCard,
    type AcceptWallet,
    stubFeeEstimate,
} from "./fixtures";

const NOW = 1_700_000_000;
const CLOCK = clockAt(NOW);

interface Harness {
    client: SwapClient;
    repository: AssetSwapRepository;
    wallet: AcceptWallet;
}

const setup = async (
    over: Parameters<typeof acceptWallet>[0] & {
        repository?: AssetSwapRepository | undefined;
        omitRepository?: boolean;
        solverClock?: ReturnType<typeof clockAt>;
    } = {},
): Promise<Harness> => {
    const wallet = await acceptWallet(over);
    const repository = over.repository ?? new InMemoryAssetSwapRepository();
    const client = createSwapClient({
        wallet: wallet.wallet,
        ...(over.omitRepository ? {} : { repository }),
        discovery: { snapshot: [lightningCard, onchainCard, spotCard] },
        emulatorPubkey: EMULATOR_PUBKEY_HEX,
        transportFor: () => solverTransport(solverFor(over.solverClock ?? CLOCK)),
        fetchImpl: feedServing().fetch,
    });
    return { client, repository, wallet };
};

/** The four routes, each as the input that resolves to it. */
const ROUTES = {
    spot: (): QuoteInput => ({ give: "BTC", take: "USD", amount: 100_000n, amountOn: "give" }),
    lightningSend: (): QuoteInput => ({ to: invoiceFor(PAYMENT_HASH, CLOCK) }),
    lightningReceive: (): QuoteInput => ({ via: "lightning", amount: 5_000n, amountOn: "give" }),
    onchainSend: (): QuoteInput => ({
        to: BITCOIN_PAYOUT_ADDRESS,
        amount: 100_000n,
        amountOn: "give",
    }),
} as const;

type RouteName = keyof typeof ROUTES;
/** The three that spend from this wallet. */
const FUNDING_ROUTES: RouteName[] = ["spot", "lightningSend", "onchainSend"];
const RECEIVE_ROUTES: RouteName[] = ["lightningReceive"];
const ALL_ROUTES: RouteName[] = [...FUNDING_ROUTES, ...RECEIVE_ROUTES];

const quoteFor = (h: Harness, route: RouteName): Promise<Quote> => h.client.quote(ROUTES[route]());

const evictPreparationFor = async (h: Harness, id: string): Promise<void> => {
    for (let i = 0; i < 64; i++) {
        await quoteFor(h, "spot");
    }
    expect(h.client.preparationOf(id)).toBeUndefined();
};

beforeEach(() => {
    stubFeeEstimate();
    vi.useFakeTimers();
    vi.setSystemTime(NOW * 1000);
});
afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe("accept() — the ordering", () => {
    it.each(ALL_ROUTES)("registers the covenant before persisting, on %s", async (route) => {
        const h = await setup();
        const quote = await quoteFor(h, route);
        // Nothing is registered by quoting: the derivation happened, the row
        // did not.
        expect(h.wallet.contracts).toHaveLength(0);

        await h.client.accept(quote);

        expect(h.wallet.contracts).toHaveLength(1);
        const stored = await h.repository.getSwapRecord(quote.id);
        expect(stored).toBeDefined();
        // The row a rebuild will read is keyed by the script the record names.
        const script =
            stored?.family === "offer"
                ? stored.swapPkScript
                : (stored as CorridorSwapRecord).lockupPkScript;
        expect(h.wallet.contracts[0]?.script).toBe(script);
    });

    it.each(ALL_ROUTES)("keys the record on the quote id, not a txid, on %s", async (route) => {
        const h = await setup();
        const quote = await quoteFor(h, route);
        const swap = await h.client.accept(quote);

        // The public id carries the family tag; the storage key stays bare.
        expect(swap.id).toBe(assetSwapIdOf(swap.family, quote.id));
        const stored = await h.repository.getSwapRecord(quote.id);
        expect(stored?.id).toBe(quote.id);
        // The txid is a field, never the identity — which is what let the
        // record exist before the money did.
        expect(stored?.fundingTxid).not.toBe(stored?.id);
    });

    it.each(FUNDING_ROUTES)("persists before it funds, on %s", async (route) => {
        const h = await setup({ failSend: () => new Error("send exploded") });
        const quote = await quoteFor(h, route);

        await expect(h.client.accept(quote)).rejects.toThrow(/send exploded/);

        // The window the invariant exists for: the record is at rest and no
        // value moved. A retry resumes this record rather than starting over.
        const stored = await h.repository.getSwapRecord(quote.id);
        expect(stored).toBeDefined();
        expect(stored?.fundingTxid).toBeUndefined();
        expect(h.wallet.sent).toHaveLength(0);
    });

    it("funds nothing on a receive, and still persists the invoice", async () => {
        const h = await setup();
        const quote = await quoteFor(h, "lightningReceive");
        const swap = await h.client.accept(quote);

        expect(h.wallet.sent).toHaveLength(0);
        expect(swap.artifact).toEqual({ kind: "invoice", bolt11: expect.any(String) });
        const stored = await h.repository.getSwapRecord(quote.id);
        // Durable before the payer can be shown it: an invoice whose claim
        // secret is only in memory buys a lockup nobody can claim.
        expect(stored?.artifact).toEqual(swap.artifact);
        // And so is what claims it: the descriptor the wallet re-derives P
        // from, in the corridor profile where the claim path already reads it.
        const profile = (stored as CorridorSwapRecord).profile;
        expect(profile.signer).toMatchObject({ signingDescriptor: expect.any(String) });
        expect(profile.hashlock).toMatchObject({ paymentHash: expect.any(String) });
    });

    it("writes the funding txid after the money moves", async () => {
        const h = await setup();
        const quote = await quoteFor(h, "lightningSend");
        const swap = await h.client.accept(quote);

        expect(h.wallet.sent).toHaveLength(1);
        expect(swap.fundingTxid).toBe(FUNDING_TXID);
        expect((await h.repository.getSwapRecord(quote.id))?.fundingTxid).toBe(FUNDING_TXID);
    });

    it("keeps a swap whose funding landed but whose txid could not be stored", async () => {
        const repository = new InMemoryAssetSwapRepository();
        const h = await setup({ repository });
        const quote = await quoteFor(h, "lightningSend");
        // The stamp is best effort: the money has moved, and failing the caller
        // here would report as failed a swap that is already funded.
        vi.spyOn(repository, "saveSwapRecord").mockRejectedValueOnce(new Error("quota exceeded"));

        const swap = await h.client.accept(quote);
        expect(swap.fundingTxid).toBe(FUNDING_TXID);
        expect(h.wallet.sent).toHaveLength(1);
        expect((await repository.getSwapRecord(quote.id))?.fundingTxid).toBeUndefined();
    });

    it("leaves nothing durable when registration fails", async () => {
        const h = await setup({ failRegistration: () => new Error("contract store gone") });
        const quote = await quoteFor(h, "lightningSend");

        await expect(h.client.accept(quote)).rejects.toThrow();
        // The safe point: no record, no funding, and the quote is inert.
        expect(await h.repository.getSwapRecord(quote.id)).toBeUndefined();
        expect(h.wallet.sent).toHaveLength(0);
    });

    it("leaves nothing durable when the record cannot be written", async () => {
        const repository = new InMemoryAssetSwapRepository();
        vi.spyOn(repository, "createSwapRecordIfAbsent").mockRejectedValue(
            new Error("quota exceeded"),
        );
        const h = await setup({ repository });
        const quote = await quoteFor(h, "lightningSend");

        await expect(h.client.accept(quote)).rejects.toThrow(/quota exceeded/);
        // The whole point of the throwing write: funding must not follow a lost
        // record.
        expect(h.wallet.sent).toHaveLength(0);
    });
});

describe("accept() — the offer extension packet", () => {
    it("attaches the packet the covenant commits to", async () => {
        const h = await setup();
        const quote = await quoteFor(h, "spot");
        await h.client.accept(quote);

        const [payment] = h.wallet.sent;
        expect(payment?.extensions).toHaveLength(1);
        expect(payment?.extensions?.[0]?.type).toBe(OFFER_PACKET_TYPE);

        // The packet is the record's own TLV, so the deposit is visible to the
        // solver that priced it. Omitting it throws nowhere and lands the money
        // at a covenant nobody can see, which is the silent loss this asserts
        // against.
        const stored = (await h.repository.getSwapRecord(quote.id)) as OfferSwapRecord;
        expect(hex.encode(payment?.extensions?.[0]?.payload as Uint8Array)).toBe(stored.offerHex);
        expect(decodeOffer(hex.decode(stored.offerHex!)).wantAmount).toBe(quote.take.amount);
    });

    it("records nothing for the default, so the funding is the one above", async () => {
        const h = await setup();
        const quote = await quoteFor(h, "spot");
        await h.client.accept(quote);
        const stored = (await h.repository.getSwapRecord(quote.id)) as OfferSwapRecord;
        expect("attachOfferPacket" in stored).toBe(false);
        expect(h.wallet.sent[0]?.extensions).toHaveLength(1);
    });

    it("funds with no packet when asked, and records that choice", async () => {
        const h = await setup();
        const quote = await quoteFor(h, "spot");
        await h.client.accept(quote, { attachOfferPacket: false });
        const stored = (await h.repository.getSwapRecord(quote.id)) as OfferSwapRecord;
        expect(stored.attachOfferPacket).toBe(false);

        expect(h.wallet.sent).toHaveLength(1);
        expect(h.wallet.sent[0]?.address).toBe(stored.swapAddress);
        expect(h.wallet.sent[0]?.extensions).toBeUndefined();
    });

    it("sends the asset leg as an asset, not as sats", async () => {
        const h = await setup();
        // USD -> BTC: the give leg is the asset, and it rides the dust-sat
        // carrier rather than being spelled as an amount.
        const quote = await h.client.quote({
            give: "USD",
            take: "BTC",
            amount: 10_000n,
            amountOn: "give",
        });
        await h.client.accept(quote);

        const [payment] = h.wallet.sent;
        expect(payment?.assets).toEqual([{ assetId: USD_ASSET_ID, amount: 10_000n }]);
        expect(payment?.amount).toBe(Number(quote.depositCarrierSats));
    });
});

describe("accept() — idempotency by quote id", () => {
    it.each(ALL_ROUTES)("returns the same swap and funds once, on %s", async (route) => {
        const h = await setup();
        const quote = await quoteFor(h, route);

        const first = await h.client.accept(quote);
        const second = await h.client.accept(quote);

        expect(second).toEqual(first);
        expect(h.wallet.sent).toHaveLength(RECEIVE_ROUTES.includes(route) ? 0 : 1);
        expect(await collectSwapRecords(h.repository)).toHaveLength(1);
        // One covenant row, because `createContract` is first-writer-wins and
        // the second accept never reaches a second derivation.
        expect(h.wallet.contracts).toHaveLength(1);
    });

    it("returns the stored invoice, not a second one", async () => {
        const h = await setup();
        const quote = await quoteFor(h, "lightningReceive");
        const first = await h.client.accept(quote);

        // Asserted against the record rather than the quote object: after a
        // restart the quote is gone and the record is the only answer.
        const stored = await h.repository.getSwapRecord(quote.id);
        const second = await h.client.accept(quote);
        expect(second.artifact).toEqual(stored?.artifact);
        expect(second.artifact).toEqual(first.artifact);
    });

    it("keeps a persisted but unstamped record pending rather than funding again", async () => {
        let fail = true;
        const h = await setup({ failSend: () => (fail ? new Error("send exploded") : undefined!) });
        const quote = await quoteFor(h, "lightningSend");
        await expect(h.client.accept(quote)).rejects.toThrow(/send exploded/);

        fail = false;
        const swap = await h.client.accept(quote);

        expect(swap.fundingTxid).toBeUndefined();
        expect(h.wallet.sent).toHaveLength(0);
        expect(await collectSwapRecords(h.repository)).toHaveLength(1);
    });

    it("funds once when two runtimes sharing a store both read no record", async () => {
        const h = await setup();
        const quote = await quoteFor(h, "spot");
        const corridors = corridorSet(
            await resolveCorridorBase({
                wallet: h.wallet.wallet,
                operator: walletOperator(h.wallet.wallet),
                emulatorPubkey: EMULATOR_PUBKEY_HEX,
                requireLive: false,
            }),
        );
        // Two module instances, so two process-local lock maps.
        vi.resetModules();
        const { acceptQuote: first } = await import("../../src/client/accept");
        vi.resetModules();
        const { acceptQuote: second } = await import("../../src/client/accept");
        const read = h.repository.getSwapRecord.bind(h.repository);
        let misses = 0;
        let release = () => {};
        const bothMissed = new Promise<void>((resolve) => (release = resolve));
        vi.spyOn(h.repository, "getSwapRecord").mockImplementation(async (id) => {
            const record = await read(id);
            if (record === undefined && ++misses <= 2) {
                if (misses === 2) release();
                await bothMissed;
            }
            return record;
        });
        const input = {
            quote,
            preparation: h.client.preparationOf(quote.id),
            wallet: h.wallet.wallet,
            repository: h.repository,
            corridors,
            now: NOW,
        };
        const [a, b] = await Promise.all([first(input), second(input)]);
        expect(h.wallet.sent).toHaveLength(1);
        expect(a.id).toBe(b.id);
        expect((await read(quote.id))?.fundingTxid).toBe(FUNDING_TXID);
    });

    it("fails closed when the store refuses the create but holds no record", async () => {
        const h = await setup();
        const quote = await quoteFor(h, "spot");
        vi.spyOn(h.repository, "createSwapRecordIfAbsent").mockResolvedValue(false);
        await expect(h.client.accept(quote)).rejects.toThrow(/was not created/);
        expect(h.wallet.sent).toHaveLength(0);
    });

    it("never resends a funding whose reply was lost, across a restart", async () => {
        const h = await setup();
        const quote = await quoteFor(h, "spot");
        const send = h.wallet.wallet.send.bind(h.wallet.wallet);
        vi.spyOn(h.wallet.wallet, "send").mockImplementationOnce(async (...args) => {
            await send(...args);
            throw new Error("funding reply lost");
        });
        await expect(h.client.accept(quote)).rejects.toThrow("funding reply lost");
        expect((await h.client.accept(quote)).fundingTxid).toBeUndefined();
        await h.client[Symbol.asyncDispose]();

        const restarted = await setup({ repository: h.repository });
        expect((await restarted.client.accept(quote)).fundingTxid).toBeUndefined();
        const stored = (await h.repository.getSwapRecord(quote.id)) as OfferSwapRecord;
        restarted.wallet.deposits.set(stored.swapPkScript, [
            { txid: FUNDING_TXID, value: Number(stored.give.amount) },
        ]);
        expect((await restarted.client.accept(quote)).fundingTxid).toBe(FUNDING_TXID);
        expect(h.wallet.sent).toHaveLength(1);
        expect(restarted.wallet.sent).toHaveLength(0);
        await restarted.client[Symbol.asyncDispose]();
    });

    it("still refuses a quote whose preparation was evicted before it was persisted", async () => {
        const h = await setup();
        const quote = await quoteFor(h, "lightningSend");

        await evictPreparationFor(h, quote.id);

        await expect(h.client.accept(quote)).rejects.toThrow(/re-quote before accepting/);
        expect(await h.repository.getSwapRecord(quote.id)).toBeUndefined();
    });

    it("treats a funding txid appearing where there was none as a benign resume", async () => {
        const h = await setup();
        const quote = await quoteFor(h, "lightningSend");
        await h.client.accept(quote);
        const stored = await h.repository.getSwapRecord(quote.id);

        // The record now carries a txid the quote knows nothing about. §3.2
        // names this a resume rather than a conflict, by name.
        expect(stored?.fundingTxid).toBeDefined();
        vi.setSystemTime((quote.expiresAt + 1) * 1000);
        await expect(h.client.accept(quote)).resolves.toMatchObject({
            id: assetSwapIdOf("rfq", quote.id),
        });
    });
});

describe("accept() — AcceptConflict, one case per compared field", () => {
    /** Accept `quote`, then re-accept a tampered copy of it. */
    const conflictOn = async (
        route: RouteName,
        tamper: (quote: Quote) => Quote,
    ): Promise<readonly string[]> => {
        const h = await setup();
        const quote = await quoteFor(h, route);
        await h.client.accept(quote);
        try {
            await h.client.accept(tamper(quote));
            throw new Error("expected AcceptConflict");
        } catch (error) {
            expect(error).toBeInstanceOf(AcceptConflict);
            return (error as AcceptConflict).fields;
        }
    };

    it("refuses a changed give amount", async () => {
        expect(
            await conflictOn("lightningSend", (q) => ({
                ...q,
                give: { ...q.give, amount: q.give.amount + 1n },
            })),
        ).toContain("give.amount");
    });

    it("refuses a changed take amount", async () => {
        expect(
            await conflictOn("lightningSend", (q) => ({
                ...q,
                take: { ...q.take, amount: q.take.amount + 1n },
            })),
        ).toContain("take.amount");
    });

    it("refuses a changed give asset", async () => {
        const fields = await conflictOn(
            "spot",
            (q) =>
                ({
                    ...q,
                    route: { ...q.route, give: { ...q.route.give, asset: q.route.take.asset } },
                }) as Quote,
        );
        expect(fields).toContain("give.asset");
    });

    it("refuses a changed take asset", async () => {
        const fields = await conflictOn(
            "spot",
            (q) =>
                ({
                    ...q,
                    route: { ...q.route, take: { ...q.route.take, asset: q.route.give.asset } },
                }) as Quote,
        );
        expect(fields).toContain("take.asset");
    });

    it("refuses a changed take instrument", async () => {
        const fields = await conflictOn(
            "onchainSend",
            (q) =>
                ({
                    ...q,
                    route: {
                        ...q.route,
                        take: {
                            ...q.route.take,
                            instrument: { kind: "address", address: "bcrt1qelsewhere" },
                        },
                    },
                }) as Quote,
        );
        expect(fields).toContain("take.instrument");
    });

    it("refuses a changed lock hash", async () => {
        expect(
            await conflictOn("lightningSend", (q) => ({ ...q, lock: { hash: "f".repeat(64) } })),
        ).toContain("lock.hash");
    });

    it("refuses a changed refund locktime", async () => {
        expect(
            await conflictOn("lightningSend", (q) => ({ ...q, refundLocktime: NOW + 999 })),
        ).toContain("refundLocktime");
    });

    it("refuses a changed solver", async () => {
        expect(
            await conflictOn("lightningSend", (q) => ({ ...q, solver: "0".repeat(64) })),
        ).toContain("solver");
    });

    it("refuses a changed registry", async () => {
        const fields = await conflictOn(
            "lightningSend",
            (q) =>
                ({
                    ...q,
                    market: { ...q.market, source: "https://elsewhere.example/regtest.json" },
                }) as Quote,
        );
        expect(fields).toContain("market.source");
    });

    it("refuses a changed route pair", async () => {
        // Repricing the same id against another corridor: the pair is the first
        // thing §3.2 compares, and the one a caller could plausibly reuse an id
        // across.
        const h = await setup();
        const send = await quoteFor(h, "lightningSend");
        await h.client.accept(send);
        const onchain = await quoteFor(h, "onchainSend");
        await expect(h.client.accept({ ...onchain, id: send.id })).rejects.toThrow(AcceptConflict);
    });

    it("does not conflict on a reordered but equal stored instrument", async () => {
        const h = await setup();
        const quote = await quoteFor(h, "lightningSend");
        await h.client.accept(quote);

        const stored = (await h.repository.getSwapRecord(quote.id)) as CorridorSwapRecord;
        const instrument = stored.route.take.instrument;
        if (instrument.kind !== "invoice") throw new Error("expected invoice instrument");

        const reordered: CorridorSwapRecord = {
            ...stored,
            route: {
                ...stored.route,
                take: {
                    ...stored.route.take,
                    instrument: {
                        expiresAt: instrument.expiresAt,
                        ...(instrument.amount === undefined ? {} : { amount: instrument.amount }),
                        paymentHash: instrument.paymentHash,
                        bolt11: instrument.bolt11,
                        kind: "invoice",
                    },
                },
            },
        };

        expect(JSON.stringify(reordered.route.take.instrument)).not.toBe(
            JSON.stringify(stored.route.take.instrument),
        );
        expect(conflictingFields(reordered, quote)).not.toContain("take.instrument");

        await h.repository.saveSwapRecord(reordered);
        await expect(h.client.accept(quote)).resolves.toMatchObject({
            id: assetSwapIdOf("rfq", quote.id),
        });
    });

    it("does not conflict on a field absent from both sides", async () => {
        // A feed-priced quote carries no solver and no lock hash by
        // construction, so "absent" must read as agreement rather than as a
        // difference — otherwise every spot re-accept would conflict.
        const h = await setup();
        const quote = await quoteFor(h, "spot");
        await h.client.accept(quote);
        await expect(h.client.accept(quote)).resolves.toMatchObject({
            id: assetSwapIdOf("offer", quote.id),
        });
    });
});

describe("accept() — the pre-flight and the clock", () => {
    it.each(FUNDING_ROUTES)("refuses an unfundable %s before persisting", async (route) => {
        const h = await setup({ balance: { available: 1, availableAssets: [] } });
        const quote = await quoteFor(h, route);

        await expect(h.client.accept(quote)).rejects.toThrow(InsufficientFunds);
        // Nothing durable, nothing registered, nothing sent: a caller who
        // cannot fund leaves no record behind.
        expect(await h.repository.getSwapRecord(quote.id)).toBeUndefined();
        expect(h.wallet.contracts).toHaveLength(0);
        expect(h.wallet.sent).toHaveLength(0);
    });

    it("runs no balance check on a receive", async () => {
        // The give leg is the payer's invoice, so an empty wallet is the
        // canonical case rather than a refusal — which is why the gate is the
        // instrument and not the asset, both give legs here being BTC.
        const h = await setup({ balance: { available: 0, availableAssets: [] } });
        const quote = await quoteFor(h, "lightningReceive");
        await expect(h.client.accept(quote)).resolves.toMatchObject({
            id: assetSwapIdOf("rfq", quote.id),
        });
    });

    it("refuses an accept past the quote's own expiry", async () => {
        const h = await setup();
        const quote = await quoteFor(h, "lightningSend");
        vi.setSystemTime((quote.expiresAt + 1) * 1000);

        await expect(h.client.accept(quote)).rejects.toThrow(QuoteExpired);
        expect(await h.repository.getSwapRecord(quote.id)).toBeUndefined();
    });

    it("accepts at the last second rather than inheriting the quote-time floor", async () => {
        // `policy.quoteTtlFloorSeconds` is the quote path's question. Applying
        // it here would refuse terms §3.2 still considers acceptable.
        const h = await setup();
        const quote = await quoteFor(h, "lightningSend");
        vi.setSystemTime(quote.expiresAt * 1000);
        await expect(h.client.accept(quote)).resolves.toMatchObject({
            id: assetSwapIdOf("rfq", quote.id),
        });
    });

    it("names the repository when the client was given none", async () => {
        const h = await setup({ omitRepository: true });
        // Quoting works without storage, since it persists nothing.
        const quote = await quoteFor(h, "lightningSend");
        await expect(h.client.accept(quote)).rejects.toThrow(MissingCorridorDep);
        // And it never silently fell back to memory, which is the loss the
        // storage rule forbids.
        expect(h.wallet.sent).toHaveLength(0);
    });
});

describe("accept() — reconcile from evidence before a second funding", () => {
    it("adopts the deposit a crashed accept already made", async () => {
        let fail = true;
        const h = await setup({
            failSend: () => (fail ? new Error("crashed mid-send") : undefined!),
        });
        const quote = await quoteFor(h, "lightningSend");
        await expect(h.client.accept(quote)).rejects.toThrow(/crashed mid-send/);

        // The window: the record is durable, the funding actually landed, and
        // the txid was never written. A blind retry would fund twice.
        const stored = (await h.repository.getSwapRecord(quote.id)) as CorridorSwapRecord;
        h.wallet.deposits.set(stored.lockupPkScript, [
            { txid: "a".repeat(64), value: Number(quote.give.amount) },
        ]);

        fail = false;
        const swap = await h.client.accept(quote);

        expect(swap.fundingTxid).toBe("a".repeat(64));
        expect(h.wallet.sent).toHaveLength(0);
    });

    it("answers a persisted record after expiry without funding when no deposit is found", async () => {
        let fail = true;
        const h = await setup({
            failSend: () => (fail ? new Error("send exploded") : undefined!),
        });
        const quote = await quoteFor(h, "lightningSend");
        await expect(h.client.accept(quote)).rejects.toThrow(/send exploded/);

        await evictPreparationFor(h, quote.id);
        fail = false;
        vi.setSystemTime((quote.expiresAt + 1) * 1000);

        expect((await h.client.accept(quote)).fundingTxid).toBeUndefined();
        expect((await h.repository.getSwapRecord(quote.id))?.fundingTxid).toBeUndefined();
        expect(h.wallet.sent).toHaveLength(0);
    });

    it("reconciles a persisted funding record after preparation eviction", async () => {
        let fail = true;
        const h = await setup({
            failSend: () => (fail ? new Error("crashed mid-send") : undefined!),
        });
        const quote = await quoteFor(h, "lightningSend");
        await expect(h.client.accept(quote)).rejects.toThrow(/crashed mid-send/);

        const stored = (await h.repository.getSwapRecord(quote.id)) as CorridorSwapRecord;
        h.wallet.deposits.set(stored.lockupPkScript, [
            { txid: "e".repeat(64), value: Number(quote.give.amount) },
        ]);
        await evictPreparationFor(h, quote.id);
        vi.setSystemTime((quote.expiresAt + 1) * 1000);

        fail = false;
        const swap = await h.client.accept(quote);

        expect(swap.fundingTxid).toBe("e".repeat(64));
        expect((await h.repository.getSwapRecord(quote.id))?.fundingTxid).toBe("e".repeat(64));
        expect(h.wallet.sent).toHaveLength(0);
    });

    it("does not adopt a deposit for the wrong amount", async () => {
        let fail = true;
        const h = await setup({
            failSend: () => (fail ? new Error("crashed mid-send") : undefined!),
        });
        const quote = await quoteFor(h, "lightningSend");
        await expect(h.client.accept(quote)).rejects.toThrow(/crashed mid-send/);

        const stored = (await h.repository.getSwapRecord(quote.id)) as CorridorSwapRecord;
        // Identical offers derive one address, so a VTXO at the script is not
        // proof it is THIS swap's deposit. Adopting it would attach the money
        // to the wrong record and leave the right one funded twice.
        h.wallet.deposits.set(stored.lockupPkScript, [{ txid: "c".repeat(64), value: 1 }]);

        fail = false;
        const swap = await h.client.accept(quote);
        expect(swap.fundingTxid).toBeUndefined();
        expect(h.wallet.sent).toHaveLength(0);
    });

    it("does not adopt a deposit already stamped on an identical swap", async () => {
        let fail = false;
        const h = await setup({
            failSend: () => (fail ? new Error("crashed mid-send") : undefined!),
        });
        const first = await quoteFor(h, "spot");
        const second = await quoteFor(h, "spot");
        const stampedFirst = await h.client.accept(first);
        expect(stampedFirst.fundingTxid).toBeDefined();

        fail = true;
        await expect(h.client.accept(second)).rejects.toThrow(/crashed mid-send/);
        const a = (await h.repository.getSwapRecord(first.id)) as OfferSwapRecord;
        const b = (await h.repository.getSwapRecord(second.id)) as OfferSwapRecord;
        // Identical offers derive one address: the first one's deposit sits where the second looks.
        expect(b.swapPkScript).toBe(a.swapPkScript);
        h.wallet.deposits.set(a.swapPkScript, [
            { txid: stampedFirst.fundingTxid!, value: Number(second.give.amount) },
        ]);

        fail = false;
        const retried = await h.client.accept(second);

        expect(retried.fundingTxid).toBeUndefined();
        expect((await h.repository.getSwapRecord(second.id))?.fundingTxid).toBeUndefined();
        // only the first swap's send landed; the second is neither adopted nor sent again
        expect(h.wallet.sent).toHaveLength(1);
    });

    it("matches an asset deposit on the asset entry, not the sat carrier", async () => {
        let fail = true;
        const h = await setup({
            failSend: () => (fail ? new Error("crashed mid-send") : undefined!),
        });
        const quote = await h.client.quote({
            give: "USD",
            take: "BTC",
            amount: 10_000n,
            amountOn: "give",
        });
        await expect(h.client.accept(quote)).rejects.toThrow(/crashed mid-send/);

        const stored = (await h.repository.getSwapRecord(quote.id)) as OfferSwapRecord;
        h.wallet.deposits.set(stored.swapPkScript, [
            // The sats are the carrier; the deposit is the asset entry.
            {
                txid: "d".repeat(64),
                value: 330,
                assets: [{ assetId: USD_ASSET_ID, amount: 10_000n }],
            },
        ]);

        fail = false;
        const swap = await h.client.accept(quote);
        expect(swap.fundingTxid).toBe("d".repeat(64));
        expect(h.wallet.sent).toHaveLength(0);
    });
});

describe("accept() — a record written when BTC was slip44:0 on every network", () => {
    // Before BTC's asset part depended on the network, regtest BTC was `arkade:regtest/slip44:0`.
    // A record (and the quote it answers) from then still spells it so; nothing rewrites it.
    const LEGACY_BTC = "arkade:regtest/slip44:0";

    /** A spot BTC -> USD swap left persisted but unfunded, then aged into the old spelling. */
    const legacyUnfunded = async (h: Harness, fail: { on: boolean }): Promise<Quote> => {
        const quote = await quoteFor(h, "spot");
        await expect(h.client.accept(quote)).rejects.toThrow(/send exploded/);
        fail.on = false;

        const stored = (await h.repository.getSwapRecord(quote.id)) as OfferSwapRecord;
        expect(stored.route.give.asset).toBe("arkade:regtest/slip44:1");
        await h.repository.saveSwapRecord({
            ...stored,
            route: { ...stored.route, give: { ...stored.route.give, asset: LEGACY_BTC } },
            give: { ...stored.give, asset: LEGACY_BTC },
        });
        return {
            ...quote,
            route: { ...quote.route, give: { ...quote.route.give, asset: LEGACY_BTC } },
            give: { ...quote.give, asset: LEGACY_BTC },
        } as Quote;
    };

    it("keeps an unstamped legacy record pending without a second send", async () => {
        const fail = { on: true };
        const h = await setup({
            failSend: () => (fail.on ? new Error("send exploded") : undefined!),
        });
        const legacy = await legacyUnfunded(h, fail);

        const swap = await h.client.accept(legacy);

        expect(swap.fundingTxid).toBeUndefined();
        expect(h.wallet.sent).toHaveLength(0);
    });

    it("adopts a crashed first attempt's deposit by its sat value", async () => {
        const fail = { on: true };
        const h = await setup({
            failSend: () => (fail.on ? new Error("send exploded") : undefined!),
        });
        const legacy = await legacyUnfunded(h, fail);
        const stored = (await h.repository.getSwapRecord(legacy.id)) as OfferSwapRecord;
        h.wallet.deposits.set(stored.swapPkScript, [
            { txid: "f".repeat(64), value: Number(legacy.give.amount) },
        ]);

        const swap = await h.client.accept(legacy);

        expect(swap.fundingTxid).toBe("f".repeat(64));
        expect(h.wallet.sent).toHaveLength(0);
    });
});

describe("accept() — what the record carries", () => {
    it("registers the lockup under the type a rebuild reads", async () => {
        const h = await setup();
        const quote = await quoteFor(h, "lightningSend");
        await h.client.accept(quote);

        const [row] = h.wallet.contracts;
        expect(row?.type).toBe(ArkadeContractHandler.type);
        expect(row?.metadata?.contractVersion).toBe("unified-htlc-v1");
        // The row is the only place the covenant tree lives — the record
        // deliberately stores none — so a rebuild reads its params from here.
        expect(Object.keys(row?.params ?? {}).length).toBeGreaterThan(0);
    });

    it("carries the corridor profile the drive pass will hydrate", async () => {
        const h = await setup();
        const quote = await quoteFor(h, "lightningReceive");
        await h.client.accept(quote);

        const stored = (await h.repository.getSwapRecord(quote.id)) as CorridorSwapRecord;
        expect(stored.kind).toBe("lightning_receive");
        expect(stored.profile.signer).toMatchObject({ signingDescriptor: expect.any(String) });
        expect(stored.profile.hashlock).toMatchObject({ paymentHash: stored.lock.hash });
        // The claim value gate's request-time input. Read at claim time it
        // would be whatever the solver funded, which is the attack rather than
        // a check on it.
        expect(stored.profile.expectedAmount).toBe(Number(quote.take.amount));
        expect(stored.profile.payoutAddress).toEqual(expect.any(String));
    });

    it("carries the L1 half of an onchain send, which no covenant row holds", async () => {
        const h = await setup();
        const quote = await quoteFor(h, "onchainSend");
        await h.client.accept(quote);

        const stored = (await h.repository.getSwapRecord(quote.id)) as CorridorSwapRecord;
        expect(stored.kind).toBe("onchain_send");
        expect(stored.profile).toMatchObject({
            claimKey: expect.any(String),
            refundKey: expect.any(String),
            htlcLocktime: expect.any(Number),
            htlcAddress: expect.any(String),
            minConfirmations: expect.any(Number),
        });
    });

    it("writes at most one of the preimage and its salt", async () => {
        const h = await setup();
        const quote = await quoteFor(h, "lightningReceive");
        await h.client.accept(quote);

        const stored = (await h.repository.getSwapRecord(quote.id)) as CorridorSwapRecord;
        const hashlock = stored.profile.hashlock as Record<string, unknown>;
        const both = hashlock.preimageHex !== undefined && hashlock.preimageSaltHex !== undefined;
        expect(both).toBe(false);
    });

    it("carries the market whole, so the swap it answers with needs no fabrication", async () => {
        const h = await setup();
        const quote = await quoteFor(h, "lightningSend");
        const swap = await h.client.accept(quote);

        // Round-tripped through the record, not copied off the quote object:
        // the second accept reads it back off disk.
        const again = await h.client.accept(quote);
        expect(again.market).toEqual(quote.market);
        expect(swap.market).toEqual(quote.market);
    });

    it("stores every amount as a decimal string and reads it back as a bigint", async () => {
        const h = await setup();
        const quote = await quoteFor(h, "lightningSend");
        const swap = await h.client.accept(quote);

        const stored = await h.repository.getSwapRecord(quote.id);
        expect(stored?.give.amount).toBe(quote.give.amount.toString());
        expect(stored?.take.amount).toBe(quote.take.amount.toString());
        // The record survives the two backends that JSON-serialize it.
        expect(() => JSON.stringify(stored)).not.toThrow();
        expect(swap.give.amount).toBe(quote.give.amount);
    });

    it("stamps both timestamps in seconds, the unit the record layer compares", async () => {
        const h = await setup();
        const quote = await quoteFor(h, "lightningSend");
        await h.client.accept(quote);

        const stored = await h.repository.getSwapRecord(quote.id);
        // Milliseconds here would retire a terminal record after ~43 minutes.
        expect(stored?.createdAt).toBe(NOW);
        expect(stored?.updatedAt).toBe(NOW);
    });
});

describe("accept funding constraints", () => {
    const coinFor = (value: bigint): ExtendedVirtualCoin =>
        ({ txid: "c".repeat(64), vout: 1, value: Number(value) }) as ExtendedVirtualCoin;

    it("funds with the captured inputs and change fee limit", async () => {
        const h = await setup({ balance: { available: 0 } });
        const quote = await quoteFor(h, "lightningSend");
        const coin = coinFor(quote.give.amount);
        const options = { selectedVtxos: [coin], maxChangeFee: 0, validUntil: NOW + 30 };
        const original = { ...coin };
        const funding = h.client.accept(quote, options);
        coin.vout = 10;
        options.selectedVtxos.length = 0;
        options.maxChangeFee = 500;

        await funding;
        expect(h.wallet.requests).toEqual([
            expect.objectContaining({
                recipients: [expect.objectContaining({ amount: Number(quote.give.amount) })],
                selectedVtxos: [original],
                maxChangeFee: 0,
                validUntil: NOW + 30,
            }),
        ]);
    });

    /** Fail the next accept's claim, so the record is durable and unsent but nothing was sent. */
    const interruptBeforeSend = (h: Harness) =>
        vi.spyOn(h.repository, "claimSwapFunding").mockRejectedValueOnce(new Error("interrupted"));

    it("recovers an interrupted constrained acceptance only with the same funding constraints", async () => {
        const h = await setup();
        const quote = await quoteFor(h, "lightningSend");
        const coin = coinFor(quote.give.amount);
        const options = { selectedVtxos: [coin], maxChangeFee: 0, validUntil: NOW + 30 };
        interruptBeforeSend(h);
        await expect(h.client.accept(quote, options)).rejects.toThrow("interrupted");
        const restarted = await setup({ repository: h.repository });

        await expect(restarted.client.accept(quote)).rejects.toBeInstanceOf(AcceptConflict);
        await expect(
            restarted.client.accept(quote, { ...options, selectedVtxos: [{ ...coin, vout: 2 }] }),
        ).rejects.toBeInstanceOf(AcceptConflict);
        expect(restarted.wallet.sent).toHaveLength(0);

        const { validUntil, ...sameInputs } = options;
        await restarted.client.accept(quote, sameInputs);
        expect(restarted.wallet.requests[0]).toMatchObject({
            selectedVtxos: [coin],
            maxChangeFee: 0,
            validUntil,
        });
    });

    it("refuses funding options on an external receive", async () => {
        const h = await setup();
        const quote = await quoteFor(h, "lightningReceive");

        await expect(h.client.accept(quote, { maxChangeFee: 0 })).rejects.toThrow(
            "funding options require an Arkade send",
        );
        expect(h.wallet.contracts).toHaveLength(0);
    });

    it("refuses an empty or repeated input selection before persisting", async () => {
        const h = await setup();
        const quote = await quoteFor(h, "lightningSend");
        const coin = coinFor(quote.give.amount);

        await expect(h.client.accept(quote, { selectedVtxos: [] })).rejects.toThrow(
            "selectedVtxos must name at least one input",
        );
        await expect(h.client.accept(quote, { selectedVtxos: [coin, coin] })).rejects.toThrow(
            "selectedVtxos must contain distinct inputs",
        );
        expect(await h.repository.getSwapRecord(quote.id)).toBeUndefined();
        expect(h.wallet.sent).toHaveLength(0);
    });

    it("keeps the earlier recorded funding deadline on a retry", async () => {
        const h = await setup();
        const quote = await quoteFor(h, "lightningSend");
        const options = { selectedVtxos: [coinFor(quote.give.amount)], maxChangeFee: 0 };

        interruptBeforeSend(h);
        await expect(h.client.accept(quote, { ...options, validUntil: NOW + 30 })).rejects.toThrow(
            "interrupted",
        );
        expect((await h.repository.getSwapRecord(quote.id))?.fundingDeadline).toBe(NOW + 30);

        const restarted = await setup({ repository: h.repository });
        await restarted.client.accept(quote, { ...options, validUntil: NOW + 60 });
        expect(restarted.wallet.requests[0]).toMatchObject({ validUntil: NOW + 30 });
    });

    it("retires rather than funds a stored quote past its original expiry", async () => {
        const h = await setup();
        const quote = await quoteFor(h, "lightningSend");
        interruptBeforeSend(h);
        await expect(h.client.accept(quote)).rejects.toThrow("interrupted");
        vi.setSystemTime((quote.expiresAt + 1) * 1000);

        const restarted = await setup({ repository: h.repository });
        const swap = await restarted.client.accept({ ...quote, expiresAt: quote.expiresAt + 60 });
        expect(swap.outcome).toBe("cancelled");
        expect(restarted.wallet.sent).toHaveLength(0);
    });
});

describe("accept funding deadline", () => {
    it("reconciles a funded auction-origin record after its dispatch deadline", async () => {
        const h = await setup();
        const ordinary = await quoteFor(h, "spot");
        const quote: Quote = {
            ...ordinary,
            auction: {
                marketKey: "pair",
                closedAt: NOW,
                winner: {
                    bidder: "a".repeat(64),
                    amount: ordinary.take.amount,
                    amountOn: "take",
                    expiresAt: ordinary.expiresAt,
                },
                losers: [],
            },
        };
        const swap = await h.client.accept(quote);
        vi.setSystemTime((quote.expiresAt + 1) * 1000);
        expect((await h.client.accept(quote)).id).toBe(swap.id);
        expect(h.wallet.sent).toHaveLength(1);
        expect((await h.repository.getSwapRecord(quote.id))?.fundingDeadline).toBe(quote.expiresAt);
        await h.client[Symbol.asyncDispose]();
    });

    it.each(FUNDING_ROUTES)(
        "keeps an auction quote's expiry through slow persistence on %s",
        async (route) => {
            const h = await setup();
            const ordinary = await quoteFor(h, route);
            const quote: Quote = {
                ...ordinary,
                auction: {
                    marketKey: "pair",
                    closedAt: NOW,
                    winner: {
                        bidder: "a".repeat(64),
                        amount: ordinary.take.amount,
                        amountOn: "take",
                        expiresAt: ordinary.expiresAt,
                    },
                    losers: [],
                },
            };
            const create = h.repository.createSwapRecordIfAbsent.bind(h.repository);
            vi.spyOn(h.repository, "createSwapRecordIfAbsent").mockImplementation(
                async (record) => {
                    const created = await create(record);
                    vi.setSystemTime((quote.expiresAt + 1) * 1000);
                    return created;
                },
            );
            let dispatched = 0;
            vi.spyOn(h.wallet.wallet, "send").mockImplementation(async (...args) => {
                const recipient = args[0];
                expect(recipient).toHaveProperty("validUntil", quote.expiresAt);
                const params = recipient as { validUntil?: number };
                if (
                    params.validUntil !== undefined &&
                    params.validUntil <= Math.floor(Date.now() / 1000)
                )
                    throw new SendDeadlineExceededError(params.validUntil);
                dispatched += 1;
                return FUNDING_TXID;
            });
            await expect(h.client.accept(quote)).rejects.toBeInstanceOf(SendDeadlineExceededError);
            expect(dispatched).toBe(0);
            expect((await h.repository.getSwapRecord(quote.id))?.fundingNotSubmitted).toEqual({
                reason: "send_deadline",
                validUntil: quote.expiresAt,
            });
            await h.client[Symbol.asyncDispose]();
        },
    );

    it.each(FUNDING_ROUTES)(
        "preserves the recipient and caps the deadline on %s",
        async (route) => {
            const h = await setup();
            const quote = await quoteFor(h, route);
            const send = vi.spyOn(h.wallet.wallet, "send").mockResolvedValue(FUNDING_TXID);
            await h.client.accept(quote, { validUntil: quote.expiresAt + 100 });
            const sent = send.mock.calls[0]?.[0] as {
                recipients: { address: string; extensions?: unknown[] }[];
                validUntil: number;
                maxChangeFee: number;
            };
            expect(sent.validUntil).toBe(quote.expiresAt);
            expect(sent.maxChangeFee).toBe(0);
            expect(sent.recipients).toHaveLength(1);
            expect(sent.recipients[0]?.address).toBe(h.wallet.contracts[0]?.address);
            if (route === "spot") expect(sent.recipients[0]?.extensions).toHaveLength(1);
            await h.client[Symbol.asyncDispose]();
        },
    );

    it.each([0, -1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1])(
        "refuses invalid deadline %s before writing",
        async (validUntil) => {
            const h = await setup();
            const quote = await quoteFor(h, "spot");
            await expect(h.client.accept(quote, { validUntil })).rejects.toThrow(
                "positive safe integer",
            );
            expect(h.wallet.contracts).toHaveLength(0);
            expect(await collectSwapRecords(h.repository)).toHaveLength(0);
            await h.client[Symbol.asyncDispose]();
        },
    );

    it.each(FUNDING_ROUTES)(
        "persists proven unsent funding and survives restart on %s",
        async (route) => {
            vi.setSystemTime(NOW * 1000 + 537);
            const h = await setup();
            const quote = await quoteFor(h, route);
            const validUntil = NOW + 1;
            const send = vi.spyOn(h.wallet.wallet, "send").mockImplementation(async () => {
                await Promise.resolve();
                vi.setSystemTime((NOW + 2) * 1000);
                throw new SendDeadlineExceededError(validUntil);
            });
            await expect(h.client.accept(quote, { validUntil })).rejects.toBeInstanceOf(
                SendDeadlineExceededError,
            );
            const stored = await h.repository.getSwapRecord(quote.id);
            expect(stored?.fundingTxid).toBeUndefined();
            expect(stored?.fundingNotSubmitted).toEqual({ reason: "send_deadline", validUntil });
            expect(stored?.family === "offer" ? stored.status : stored?.state).toBe(
                route === "spot" ? "cancelled" : "failed",
            );
            expect(h.wallet.watched).toContainEqual([h.wallet.contracts[0]?.script, "retained"]);
            expect((await h.client.accept(quote)).outcome).toBe("cancelled");
            expect(send).toHaveBeenCalledTimes(1);
            await h.client[Symbol.asyncDispose]();
            const restarted = await setup({ repository: h.repository });
            expect(
                (await restarted.client.swaps()).find(
                    (swap) => swap.id === `${stored?.family}:${quote.id}`,
                )?.outcome,
            ).toBe("cancelled");
            expect((await restarted.client.accept(quote, { validUntil })).outcome).toBe(
                "cancelled",
            );
            expect(restarted.wallet.sent).toHaveLength(0);
            await restarted.client[Symbol.asyncDispose]();
        },
    );

    it("keeps a generic funding failure pending and watched without a second send", async () => {
        const h = await setup();
        const quote = await quoteFor(h, "spot");
        const send = vi
            .spyOn(h.wallet.wallet, "send")
            .mockRejectedValueOnce(new Error("provider disconnected"));
        await expect(h.client.accept(quote, { validUntil: NOW + 1 })).rejects.toThrow(
            "provider disconnected",
        );
        const stored = await h.repository.getSwapRecord(quote.id);
        expect(stored?.fundingNotSubmitted).toBeUndefined();
        expect(stored?.family === "offer" && stored.status).toBe("pending");
        expect(h.wallet.watched).not.toContainEqual([h.wallet.contracts[0]?.script, "retained"]);
        send.mockResolvedValue(FUNDING_TXID);
        await h.client.accept(quote, { validUntil: NOW + 2 });
        await h.client.accept(quote, { validUntil: NOW + 2 });
        expect(send).toHaveBeenCalledTimes(1);
        await h.client[Symbol.asyncDispose]();
    });

    it.each([false, true])(
        "reconciles an observed deposit before applying a retry deadline (auction=%s)",
        async (auction) => {
            const h = await setup({ failSend: () => new Error("lost response") });
            const ordinary = await quoteFor(h, "spot");
            const quote: Quote = auction
                ? {
                      ...ordinary,
                      auction: {
                          marketKey: "pair",
                          closedAt: NOW,
                          winner: {
                              bidder: "a".repeat(64),
                              amount: ordinary.take.amount,
                              amountOn: "take",
                              expiresAt: ordinary.expiresAt,
                          },
                          losers: [],
                      },
                  }
                : ordinary;
            await expect(h.client.accept(quote)).rejects.toThrow("lost response");
            const stored = (await h.repository.getSwapRecord(quote.id)) as OfferSwapRecord;
            h.wallet.deposits.set(stored.swapPkScript, [
                { txid: FUNDING_TXID, value: Number(stored.give.amount) },
            ]);
            vi.setSystemTime((quote.expiresAt + 1) * 1000);
            const swap = await h.client.accept(quote, { validUntil: NOW + 1 });
            expect(swap.fundingTxid).toBe(FUNDING_TXID);
            expect(
                (await h.repository.getSwapRecord(quote.id))?.fundingNotSubmitted,
            ).toBeUndefined();
            expect((await h.repository.getSwapRecord(quote.id))?.fundingDeadline).toBe(
                auction ? quote.expiresAt : undefined,
            );
            await h.client[Symbol.asyncDispose]();
        },
    );
});

describe("accept() — funding the quote exactly", () => {
    /** The SDK's own `send` body over one spendable coin, its provider submission stubbed. */
    const sdkSend = (h: Harness, coinValue: number) => {
        const submit = vi.fn().mockResolvedValue(FUNDING_TXID);
        const context = {
            offchainTapscript: new DefaultVtxo.Script({
                pubKey: key(21),
                serverPubKey: OPERATOR_PUBKEY,
                csvTimelock: DefaultVtxo.Script.DEFAULT_TIMELOCK,
            }),
            operatorPubkey: OPERATOR_PUBKEY,
            serverUnrollScript: {},
            network: { hrp: "tark" },
            dustAmount: 330n,
            recipientAddressContext: () => ({
                hrp: "tark",
                signerSet: { active: hex.encode(OPERATOR_PUBKEY), deprecated: new Map() },
            }),
            arkProvider: { getInfo: vi.fn().mockResolvedValue({ vtxoMinAmount: 330n }) },
            getSpendableVtxos: vi.fn().mockResolvedValue([
                {
                    txid: "01".repeat(32),
                    vout: 0,
                    value: coinValue,
                    virtualStatus: { state: "preconfirmed", batchExpiry: 1 },
                },
            ]),
            _submitOffchainSpend: submit,
        };
        const impl = Wallet.prototype as unknown as {
            _sendImpl: (...args: unknown[]) => Promise<string>;
        };
        const send = vi
            .spyOn(h.wallet.wallet, "send")
            .mockImplementation((...args) => impl._sendImpl.apply(context, args));
        return { send, submit };
    };

    it("funds a coin that covers the quote exactly", async () => {
        const h = await setup();
        const quote = await quoteFor(h, "spot");
        const { send, submit } = sdkSend(h, Number(quote.give.amount));
        expect((await h.client.accept(quote)).fundingTxid).toBe(FUNDING_TXID);
        expect(submit).toHaveBeenCalledOnce();
        expect(send.mock.calls[0]?.[0]).toMatchObject({ maxChangeFee: 0 });
        await h.client[Symbol.asyncDispose]();
    });

    it.each([
        [111, "Cannot form minimum change amount of 330 sats"],
        [-1, "Insufficient funds"],
    ])(
        "cancels and retires a funding the SDK refused before submission (coin %s off)",
        async (offset, refusal) => {
            const h = await setup();
            const quote = await quoteFor(h, "spot");
            const { submit } = sdkSend(h, Number(quote.give.amount) + offset);
            await expect(h.client.accept(quote)).rejects.toThrow(refusal);
            expect(submit).not.toHaveBeenCalled();
            const stored = (await h.repository.getSwapRecord(quote.id)) as OfferSwapRecord;
            expect(stored.status).toBe("cancelled");
            expect(stored.fundingNotSubmitted).toEqual({ reason: "send_refused" });
            expect(h.wallet.watched).toContainEqual([stored.swapPkScript, "retained"]);
            expect((await h.client.accept(quote)).outcome).toBe("cancelled");
            await h.client[Symbol.asyncDispose]();

            const restarted = await setup({ repository: h.repository });
            expect((await restarted.client.accept(quote)).outcome).toBe("cancelled");
            expect(restarted.wallet.sent).toHaveLength(0);
            await restarted.client[Symbol.asyncDispose]();
        },
    );

    it.each([
        // How the service-worker client surfaces any worker-side refusal.
        ["a worker-wrapped refusal", new Error(`Send failed: ${new Error("Insufficient funds")}`)],
        ["a reserved input", new VtxoReservedError([`${"01".repeat(32)}:0`], "in-flight")],
    ])("cancels a lightning send refused by %s", async (_, refusal) => {
        const h = await setup();
        const quote = await quoteFor(h, "lightningSend");
        vi.spyOn(h.wallet.wallet, "send").mockRejectedValue(refusal);
        await expect(h.client.accept(quote)).rejects.toBe(refusal);
        const stored = (await h.repository.getSwapRecord(quote.id)) as CorridorSwapRecord;
        expect(stored.state).toBe("failed");
        expect(fundingWasNotSubmitted(stored)).toBe(true);
        await h.client[Symbol.asyncDispose]();
    });
});

describe("accept() — a funding that never started", () => {
    /** An accepted quote whose record is durable and `unsent`: the claim failed before any send. */
    const seedUnsent = async (h: Harness, route: RouteName = "spot"): Promise<Quote> => {
        const quote = await quoteFor(h, route);
        const claim = vi
            .spyOn(h.repository, "claimSwapFunding")
            .mockRejectedValueOnce(new Error("store busy"));
        await expect(h.client.accept(quote)).rejects.toThrow("store busy");
        claim.mockRestore();
        expect(h.wallet.sent).toHaveLength(0);
        expect((await h.repository.getSwapRecord(quote.id))?.fundingSend).toBe("unsent");
        return quote;
    };

    it("funds exactly once on the next accept after a failure before the send", async () => {
        const h = await setup();
        const quote = await seedUnsent(h);
        expect((await h.client.accept(quote)).fundingTxid).toBe(FUNDING_TXID);
        expect((await h.client.accept(quote)).fundingTxid).toBe(FUNDING_TXID);
        expect(h.wallet.sent).toHaveLength(1);
        expect((await h.repository.getSwapRecord(quote.id))?.fundingSend).toBe("claimed");
        await h.client[Symbol.asyncDispose]();
    });

    it("funds an unsent record once from a fresh client after a crash", async () => {
        const h = await setup();
        const quote = await seedUnsent(h);
        await h.client[Symbol.asyncDispose]();
        const restarted = await setup({ repository: h.repository });
        expect((await restarted.client.accept(quote)).fundingTxid).toBe(FUNDING_TXID);
        expect(restarted.wallet.sent).toHaveLength(1);
        await restarted.client[Symbol.asyncDispose]();
    });

    it("sends once when two runtimes resume the same unsent record", async () => {
        const h = await setup();
        const quote = await seedUnsent(h);
        const corridors = corridorSet(
            await resolveCorridorBase({
                wallet: h.wallet.wallet,
                operator: walletOperator(h.wallet.wallet),
                emulatorPubkey: EMULATOR_PUBKEY_HEX,
                requireLive: false,
            }),
        );
        vi.resetModules();
        const { acceptQuote: first } = await import("../../src/client/accept");
        vi.resetModules();
        const { acceptQuote: second } = await import("../../src/client/accept");
        const input = {
            quote,
            wallet: h.wallet.wallet,
            repository: h.repository,
            corridors,
            now: NOW,
        };
        await Promise.all([first(input), second(input)]);
        expect(h.wallet.sent).toHaveLength(1);
        expect((await h.repository.getSwapRecord(quote.id))?.fundingTxid).toBe(FUNDING_TXID);
    });

    it("never resends a record written before the field existed", async () => {
        const h = await setup();
        const quote = await seedUnsent(h);
        const { fundingSend: _, ...legacy } = (await h.repository.getSwapRecord(quote.id))!;
        await h.repository.saveSwapRecord(legacy as typeof legacy & { fundingSend?: undefined });
        expect((await h.client.accept(quote)).fundingTxid).toBeUndefined();
        expect(h.wallet.sent).toHaveLength(0);
        await h.client[Symbol.asyncDispose]();
    });

    it("does not adopt another swap's deposit at an unsent record's script", async () => {
        const h = await setup();
        const quote = await seedUnsent(h);
        const stored = (await h.repository.getSwapRecord(quote.id)) as OfferSwapRecord;
        h.wallet.deposits.set(stored.swapPkScript, [
            { txid: "c".repeat(64), value: Number(stored.give.amount) },
        ]);
        expect((await h.client.accept(quote)).fundingTxid).toBe(FUNDING_TXID);
        expect(h.wallet.sent).toHaveLength(1);
        await h.client[Symbol.asyncDispose]();
    });

    it("retires an unsent record past its expiry on accept", async () => {
        const h = await setup();
        const quote = await seedUnsent(h);
        vi.setSystemTime((quote.expiresAt + 1) * 1000);
        const swap = await h.client.accept(quote);
        expect(swap.outcome).toBe("cancelled");
        const stored = (await h.repository.getSwapRecord(quote.id)) as OfferSwapRecord;
        expect(stored.fundingNotSubmitted).toEqual({ reason: "send_not_started" });
        expect(h.wallet.watched).toContainEqual([stored.swapPkScript, "retained"]);
        expect(h.wallet.sent).toHaveLength(0);
        await h.client[Symbol.asyncDispose]();
    });

    it("stops retrying a lost claim on a drive tick", async () => {
        const h = await setup();
        const quote = await seedUnsent(h);
        await h.client[Symbol.asyncDispose]();
        const restarted = await setup({ repository: h.repository });
        // Another runtime claims and funds it after this one loaded its copy.
        const stored = (await h.repository.getSwapRecord(quote.id)) as OfferSwapRecord;
        await restarted.client.start();
        await h.repository.saveSwapRecord({
            ...stored,
            fundingSend: "claimed",
            fundingTxid: FUNDING_TXID,
        });
        vi.setSystemTime((quote.expiresAt + 1) * 1000);
        const claim = vi.spyOn(h.repository, "claimSwapFunding");
        await vi.advanceTimersByTimeAsync(30_000);
        expect(claim.mock.calls.length).toBeGreaterThan(0);
        const calls = claim.mock.calls.length;
        await vi.advanceTimersByTimeAsync(30_000);
        expect(claim.mock.calls.length).toBe(calls);
        expect(((await h.repository.getSwapRecord(quote.id)) as OfferSwapRecord).status).toBe(
            "pending",
        );
        await restarted.client[Symbol.asyncDispose]();
    });

    it("retires an unsent record past its expiry on a drive tick", async () => {
        const h = await setup();
        const quote = await seedUnsent(h);
        await h.client[Symbol.asyncDispose]();
        vi.setSystemTime((quote.expiresAt + 1) * 1000);
        const restarted = await setup({ repository: h.repository });
        await restarted.client.start();
        await restarted.client.stop();
        const stored = (await h.repository.getSwapRecord(quote.id)) as OfferSwapRecord;
        expect(stored.status).toBe("cancelled");
        expect(stored.fundingNotSubmitted).toEqual({ reason: "send_not_started" });
        expect(restarted.wallet.sent).toHaveLength(0);
        await restarted.client[Symbol.asyncDispose]();
    });
});

describe("asset deposit below dust", () => {
    it.each([
        ["raw", "Asset recipient amount 300 is below dust 330"],
        [
            "worker-wrapped",
            `Send failed: ${new Error("Asset recipient amount 300 is below dust 330")}`,
        ],
    ])("cancels a funding the SDK refused as below dust (%s)", async (_, message) => {
        const h = await setup();
        const quote = await quoteFor(h, "spot");
        vi.spyOn(h.wallet.wallet, "send").mockRejectedValue(new Error(message));
        await expect(h.client.accept(quote)).rejects.toThrow(message);
        const stored = (await h.repository.getSwapRecord(quote.id)) as OfferSwapRecord;
        expect(stored.status).toBe("cancelled");
        expect(stored.fundingNotSubmitted).toEqual({ reason: "send_refused" });
        expect(h.wallet.watched).toContainEqual([stored.swapPkScript, "retained"]);
        await h.client[Symbol.asyncDispose]();
    });
});

describe("unsent funding coverage", () => {
    it("retains a same-script liability including externally funded generic failure after restart", async () => {
        const h = await setup();
        const quote = await quoteFor(h, "lightningSend");
        vi.spyOn(h.wallet.wallet, "send").mockRejectedValue(new SendDeadlineExceededError(NOW + 1));
        await expect(h.client.accept(quote, { validUntil: NOW + 1 })).rejects.toBeInstanceOf(
            SendDeadlineExceededError,
        );
        const stopped = (await h.repository.getSwapRecord(quote.id)) as CorridorSwapRecord;
        const { fundingNotSubmitted: _proof, ...origin } = stopped;
        const liability: CorridorSwapRecord = {
            ...origin,
            id: "external",
            rfqId: "external-rfq",
            fundingTxid: FUNDING_TXID,
        };
        await h.repository.saveSwapRecord(liability);
        h.wallet.watched.length = 0;
        await retireUnsubmittedFunding(h.wallet.wallet, h.repository, stopped);
        expect(h.wallet.watched).toHaveLength(0);
        await h.client[Symbol.asyncDispose]();
        const restarted = await setup({ repository: h.repository });
        expect(
            (await restarted.client.swaps()).find((swap) => swap.id === "rfq:external")?.outcome,
        ).toBe("failed");
        expect(restarted.wallet.watched).not.toContainEqual([stopped.lockupPkScript, "retained"]);
        await restarted.client[Symbol.asyncDispose]();
    });

    it("does not retire before the proof is durable", async () => {
        const h = await setup();
        const quote = await quoteFor(h, "spot");
        const save = h.repository.saveSwapRecord.bind(h.repository);
        const failure = new Error("proof write failed");
        const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
        vi.spyOn(h.repository, "saveSwapRecord").mockImplementation(async (record) => {
            if (record.fundingNotSubmitted) throw failure;
            await save(record);
        });
        const deadline = new SendDeadlineExceededError(NOW + 1);
        vi.spyOn(h.wallet.wallet, "send").mockRejectedValue(deadline);
        await expect(h.client.accept(quote, { validUntil: NOW + 1 })).rejects.toBe(deadline);
        expect(warning).toHaveBeenCalledWith(expect.stringContaining(quote.id), failure);
        const row = (await h.repository.getSwapRecord(quote.id)) as OfferSwapRecord;
        expect(row.status).toBe("pending");
        expect(row.fundingNotSubmitted).toBeUndefined();
        expect(h.wallet.watched).not.toContainEqual([row.swapPkScript, "retained"]);
        await h.client[Symbol.asyncDispose]();
    });

    it("preserves the deadline error and durable proof when retirement fails", async () => {
        const h = await setup();
        const quote = await quoteFor(h, "spot");
        const manager = await h.wallet.wallet.getContractManager();
        const failure = new Error("watch state write failed");
        const setWatch = manager.setContractWatchState.bind(manager);
        vi.spyOn(manager, "setContractWatchState").mockImplementation(async (script, state) => {
            if (state === "retained") throw failure;
            await setWatch(script, state);
        });
        vi.spyOn(h.wallet.wallet, "getContractManager").mockResolvedValue(manager);
        const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
        const deadline = new SendDeadlineExceededError(NOW + 1);
        vi.spyOn(h.wallet.wallet, "send").mockRejectedValue(deadline);
        await expect(h.client.accept(quote, { validUntil: NOW + 1 })).rejects.toBe(deadline);
        const row = (await h.repository.getSwapRecord(quote.id)) as OfferSwapRecord;
        expect(row.fundingNotSubmitted).toEqual({ reason: "send_deadline", validUntil: NOW + 1 });
        expect(row.status).toBe("cancelled");
        expect(h.wallet.watched).not.toContainEqual([row.swapPkScript, "retained"]);
        expect(warning).toHaveBeenCalledWith(expect.stringContaining(row.swapPkScript), failure);
        await h.client[Symbol.asyncDispose]();
    });

    it("validates persisted proof instead of inferring it from failed or absent txid", async () => {
        const h = await setup();
        const quote = await quoteFor(h, "lightningSend");
        vi.spyOn(h.wallet.wallet, "send").mockRejectedValue(new SendDeadlineExceededError(NOW + 1));
        await expect(h.client.accept(quote, { validUntil: NOW + 1 })).rejects.toBeInstanceOf(
            SendDeadlineExceededError,
        );
        const row = (await h.repository.getSwapRecord(quote.id)) as CorridorSwapRecord;
        for (const change of [
            { fundingNotSubmitted: undefined },
            { fundingNotSubmitted: { reason: "other", validUntil: NOW + 1 } },
            { fundingNotSubmitted: { reason: "send_deadline", validUntil: "1700000001" } },
            { fundingNotSubmitted: { reason: "send_deadline", validUntil: 0 } },
            { fundingNotSubmitted: { reason: "send_deadline", validUntil: quote.expiresAt + 1 } },
            { fundingTxid: FUNDING_TXID },
            { state: "pending" },
            { expiresAt: Infinity },
            {
                route: {
                    ...row.route,
                    give: {
                        ...row.route.give,
                        instrument: { kind: "address", address: row.lockupAddress },
                    },
                },
            },
        ]) {
            expect(fundingWasNotSubmitted({ ...row, ...change } as CorridorSwapRecord)).toBe(false);
        }
        expect(fundingWasNotSubmitted(JSON.parse(JSON.stringify(row)) as CorridorSwapRecord)).toBe(
            true,
        );
        await h.client[Symbol.asyncDispose]();
    });
});

it.each(["lightningSend", "onchainSend"] as const)(
    "promotes a corridor contract before sending funding on %s",
    async (route) => {
        const h = await setup();
        const quote = await quoteFor(h, route);
        vi.spyOn(h.wallet.wallet, "send").mockImplementation(async () => {
            expect(h.wallet.watched).toContainEqual([h.wallet.contracts[0]?.script, "watched"]);
            return FUNDING_TXID;
        });
        await h.client.accept(quote, { validUntil: NOW + 1 });
        await h.client[Symbol.asyncDispose]();
    },
);

it.each([false, true])(
    "retains an uncertain submission without another funding attempt (restart %s)",
    async (restart) => {
        const h = await setup();
        const quote = await quoteFor(h, "spot");
        const send = vi
            .spyOn(h.wallet.wallet, "send")
            .mockRejectedValueOnce(new Error("submission outcome unknown"));
        await expect(h.client.accept(quote)).rejects.toThrow("submission outcome unknown");
        if (restart) await h.client[Symbol.asyncDispose]();
        const resumed = restart ? await setup({ repository: h.repository }) : h;
        expect(
            (await resumed.client.accept(quote, { validUntil: NOW + 1 })).fundingTxid,
        ).toBeUndefined();
        expect(send).toHaveBeenCalledTimes(1);
        expect(resumed.wallet.sent).toHaveLength(0);
        const row = (await h.repository.getSwapRecord(quote.id)) as OfferSwapRecord;
        expect(row.status).toBe("pending");
        expect(row.fundingNotSubmitted).toBeUndefined();
        expect(resumed.wallet.watched).not.toContainEqual([row.swapPkScript, "retained"]);
        await resumed.client[Symbol.asyncDispose]();
    },
);

it("publishes a freshly persisted unsent outcome to the current drive", async () => {
    const h = await setup();
    const quote = await quoteFor(h, "spot");
    const outcomes: string[] = [];
    const unsubscribe = h.client.onUpdate((update) => outcomes.push(update.outcome));
    vi.spyOn(h.wallet.wallet, "send").mockRejectedValue(new SendDeadlineExceededError(NOW + 1));
    await expect(h.client.accept(quote, { validUntil: NOW + 1 })).rejects.toBeInstanceOf(
        SendDeadlineExceededError,
    );
    expect(outcomes).toContain("cancelled");
    expect((await h.client.swaps())[0]?.outcome).toBe("cancelled");
    unsubscribe();
    await h.client[Symbol.asyncDispose]();
});

it("keeps a delayed first accept watched when a second identical offer is cancelled", async () => {
    const h = await setup();
    const older = await quoteFor(h, "spot");
    const newer = await quoteFor(h, "spot");
    let release = () => {};
    let entered = () => {};
    const saving = new Promise<void>((resolve) => (entered = resolve));
    const blocked = new Promise<void>((resolve) => (release = resolve));
    const create = h.repository.createSwapRecordIfAbsent.bind(h.repository);
    vi.spyOn(h.repository, "createSwapRecordIfAbsent").mockImplementation(async (record) => {
        if (record.id === older.id) {
            entered();
            await blocked;
        }
        return create(record);
    });
    const send = vi
        .spyOn(h.wallet.wallet, "send")
        .mockRejectedValueOnce(new SendDeadlineExceededError(NOW + 1))
        .mockResolvedValue(FUNDING_TXID);
    const accepting = h.client.accept(older);
    await saving;
    try {
        await expect(h.client.accept(newer, { validUntil: NOW + 1 })).rejects.toBeInstanceOf(
            SendDeadlineExceededError,
        );
        const cancelled = (await h.repository.getSwapRecord(newer.id)) as OfferSwapRecord;
        expect(cancelled.status).toBe("cancelled");
        expect(h.wallet.contracts).toHaveLength(1);
        expect(h.wallet.watched).not.toContainEqual([cancelled.swapPkScript, "retained"]);
        release();
        const funded = await accepting;
        expect(funded.fundingTxid).toBe(FUNDING_TXID);
        expect(send).toHaveBeenCalledTimes(2);
        expect(h.wallet.watched.at(-1)).toEqual([cancelled.swapPkScript, "watched"]);
    } finally {
        release();
        await accepting;
        await h.client[Symbol.asyncDispose]();
    }
});

it("keeps a failed record save watched without pinning another wallet's identical offer", async () => {
    const first = await setup();
    const second = await setup();
    const unsaved = await quoteFor(first, "spot");
    const cancelled = await quoteFor(second, "spot");
    vi.spyOn(first.repository, "createSwapRecordIfAbsent").mockRejectedValue(
        new Error("store offline"),
    );
    await expect(first.client.accept(unsaved)).rejects.toThrow("store offline");
    vi.spyOn(second.wallet.wallet, "send").mockRejectedValue(
        new SendDeadlineExceededError(NOW + 1),
    );
    await expect(second.client.accept(cancelled, { validUntil: NOW + 1 })).rejects.toBeInstanceOf(
        SendDeadlineExceededError,
    );
    const script = first.wallet.contracts[0]?.script;
    expect(second.wallet.contracts[0]?.script).toBe(script);
    expect(first.wallet.watched).toEqual([[script, "watched"]]);
    expect(first.wallet.sent).toHaveLength(0);
    expect(second.wallet.watched.at(-1)).toEqual([script, "retained"]);
    await first.client[Symbol.asyncDispose]();
    await second.client[Symbol.asyncDispose]();
});

it.each(["spot", "lightningSend"] as const)(
    "keeps a newer identical-script issuance after unsent %s funding",
    async (route) => {
        vi.setSystemTime(NOW * 1000 + 537);
        const h = await setup();
        const quote = await quoteFor(h, route);
        vi.spyOn(h.wallet.wallet, "send").mockRejectedValue(new SendDeadlineExceededError(NOW + 1));
        await expect(h.client.accept(quote, { validUntil: NOW + 1 })).rejects.toBeInstanceOf(
            SendDeadlineExceededError,
        );
        const stopped = (await h.repository.getSwapRecord(quote.id))!;
        const script = stopped.family === "offer" ? stopped.swapPkScript : stopped.lockupPkScript;
        await promoteOfferContract(await h.wallet.wallet.getContractManager(), script, Date.now(), {
            coverageId: "newer-quote",
            scope: h.wallet.wallet,
        });
        if (stopped.family === "offer") {
            await restoreOfferCoverage(h.wallet.wallet, [
                { ...offerFactsOf(stopped), status: "pending" },
            ]);
        }
        h.wallet.watched.length = 0;
        await retireUnsubmittedFunding(h.wallet.wallet, h.repository, stopped);
        expect(h.wallet.watched).toEqual([]);
        await h.client[Symbol.asyncDispose]();
    },
);

it("keeps an outstanding legacy Lightning address when the unified lockup was not sent", async () => {
    const h = await setup();
    const quote = await quoteFor(h, "lightningSend");
    let release = () => {};
    const blocked = new Promise<void>((resolve) => (release = resolve));
    const save = vi.spyOn(h.repository, "saveRfqSwap").mockImplementation(async (record) => {
        await blocked;
        await InMemoryAssetSwapRepository.prototype.saveRfqSwap.call(h.repository, record);
    });
    let legacy: Awaited<ReturnType<typeof requestLightningSend>> | undefined;
    let writing: Promise<void> | undefined;
    vi.spyOn(h.wallet.wallet, "send").mockImplementation(async () => {
        vi.setSystemTime(NOW * 1000 + 537);
        legacy = await requestLightningSend(h.wallet.wallet, solverTransport(solverFor(CLOCK)), {
            emulatorPubkey: EMULATOR_PUBKEY_HEX,
            invoice: {
                raw: invoiceFor(PAYMENT_HASH, CLOCK),
                paymentHash: PAYMENT_HASH,
                amountSats: 5_000,
                expiresAt: NOW + 3_540,
            },
        });
        writing = h.repository.saveRfqSwap(
            createRfqSwapRecord(
                {
                    kind: "lightning_send",
                    lockupAddress: legacy.address,
                    profile: rfqSecretsProfile(legacy.secrets, PAYMENT_HASH),
                },
                {
                    kind: "lightning_send",
                    rfqId: legacy.rfqId,
                    state: "pending",
                    lockupPkScript: legacy.swapPkScript,
                    paymentHash: PAYMENT_HASH,
                    refundLocktime: legacy.contractParams.refundLocktime,
                    createdAt: NOW,
                    updatedAt: NOW,
                },
            ),
        );
        vi.setSystemTime((NOW + 2) * 1000);
        throw new SendDeadlineExceededError(NOW + 1);
    });
    try {
        await expect(h.client.accept(quote, { validUntil: NOW + 1 })).rejects.toBeInstanceOf(
            SendDeadlineExceededError,
        );
        const stopped = (await h.repository.getSwapRecord(quote.id)) as CorridorSwapRecord;
        expect(legacy).toBeDefined();
        const legacyScript = hex.encode(legacy!.swapPkScript);
        expect(legacyScript).not.toBe(stopped.lockupPkScript);
        expect(stopped.createdAt * 1000).toBeLessThan(NOW * 1000 + 537);
        expect(save).toHaveBeenCalledTimes(1);
        expect(await h.repository.getRfqSwap(legacy!.rfqId)).toBeUndefined();
        expect(h.wallet.watched).not.toContainEqual([legacyScript, "retained"]);
        release();
        await writing;
        await retireUnsubmittedFunding(h.wallet.wallet, h.repository, stopped);
        await retireUnsubmittedFunding(h.wallet.wallet, h.repository, {
            ...stopped,
            lockupPkScript: legacyScript,
        });
        expect(h.wallet.watched).not.toContainEqual([legacyScript, "retained"]);
    } finally {
        release();
        await writing;
        await h.client[Symbol.asyncDispose]();
    }
});

it("keeps unsent coverage when its fresh repository scan fails", async () => {
    const h = await setup();
    const quote = await quoteFor(h, "spot");
    vi.spyOn(h.wallet.wallet, "send").mockRejectedValue(new SendDeadlineExceededError(NOW + 1));
    await expect(h.client.accept(quote, { validUntil: NOW + 1 })).rejects.toBeInstanceOf(
        SendDeadlineExceededError,
    );
    const stopped = (await h.repository.getSwapRecord(quote.id))!;
    h.wallet.watched.length = 0;
    vi.spyOn(h.repository, "getSwapRecordsPage").mockRejectedValue(
        new Error("record store offline"),
    );
    await retireUnsubmittedFunding(h.wallet.wallet, h.repository, stopped);
    expect(h.wallet.watched).toEqual([]);
    await h.client[Symbol.asyncDispose]();
});

it("retires a successfully fulfilled native offer through its watcher facts", async () => {
    vi.setSystemTime(NOW * 1000 + 537);
    const h = await setup();
    const quote = await quoteFor(h, "spot");
    await h.client.accept(quote);
    const funded = (await h.repository.getSwapRecord(quote.id)) as OfferSwapRecord;
    const settled = { ...funded, status: "fulfilled" as const };
    await h.repository.saveSwapRecord(settled);
    h.wallet.watched.length = 0;
    await retireOfferContract(
        await h.wallet.wallet.getContractManager(),
        [offerFactsOf(settled)],
        settled.swapPkScript,
    );
    expect(h.wallet.watched).toEqual([[settled.swapPkScript, "retained"]]);
    await h.client[Symbol.asyncDispose]();
});

it("retires first-attempt unsent funding under the real millisecond clock", async () => {
    vi.useRealTimers();
    const now = Math.floor(Date.now() / 1000);
    const h = await setup({ solverClock: clockAt(now) });
    const quote = await h.client.quote({ to: invoiceFor(PAYMENT_HASH, clockAt(now)) });
    const validUntil = now + 1;
    let issued = 0;
    vi.spyOn(h.wallet.wallet, "send").mockImplementation(async () => {
        issued = Date.now();
        throw new SendDeadlineExceededError(validUntil);
    });
    await expect(h.client.accept(quote, { validUntil })).rejects.toBeInstanceOf(
        SendDeadlineExceededError,
    );
    const row = await h.repository.getSwapRecord(quote.id);
    expect(issued).toBeGreaterThanOrEqual(row!.createdAt * 1000);
    expect(h.wallet.watched).toContainEqual([h.wallet.contracts[0]?.script, "retained"]);
    await h.client[Symbol.asyncDispose]();
});
