import { collectRfqSwaps, collectSwapRecords } from "../../src/repository";
/**
 * The drive: the record bridge it stands on, the lifecycle, and the stream.
 *
 * The first test in this file is the one that fails outright if the bridge is
 * skipped — `restoreFromRepository` reads `getRfqSwapsPage()`, while `accept()`
 * writes into a keyspace ruled disjoint from it, so without the adapter every
 * v2 swap is invisible to the thing meant to drive it. Everything after it
 * assumes that read works.
 */
import { describe, expect, it, vi } from "vitest";
import { base64, hex } from "@scure/base";

/** The real one derives the covenant against a live operator; what is ours is when it runs. */
const coverage = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => {}));
vi.mock("../../src/offer", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../src/offer")>()),
    restoreOfferCoverage: (...args: unknown[]) => coverage(...args),
}));
const migration = vi.hoisted(() =>
    vi.fn(async (..._args: unknown[]) => ({ migrated: [] as string[], skipped: [] })),
);
vi.mock("../../src/migrateOfferRows", () => ({
    migrateV0OfferRows: (...args: unknown[]) => migration(...args),
}));
import { SingleKey, Transaction, type CreateContractParams } from "@arkade-os/sdk";
import { bindingFromOffer, recordOfferBinding } from "../../src/offer";
import { createSwapDrive, SwapDriveRefusedError, type SwapDrive } from "../../src/client/drive";
import { corridorOutcome, type SwapUpdate } from "../../src/client/outcome";
import {
    LEGACY_SWAP_CONTRACT,
    quoteIdOfSwapId,
    type CorridorSwapRecord,
    type OfferSwapRecord,
    type SwapRecord,
} from "../../src/client/record";
import legacyFixture from "../fixtures/legacy-swap-records.json";
import { RFQ_CONFIGURATION_REFUSAL, RFQ_CONFIGURATION_REFUSALS } from "../../src/swapManager";
import { REFUND_MTP_LAG_SECONDS } from "@arkade-os/swap/protocol";
import { RefundNotLocallyPossibleError } from "../../src/refundBlocked";
import type { AssetSwapRepository } from "../../src/repository";
import { promoteOfferContract } from "../../src/coverage";
import { rfqRecordOf } from "../../src/client/driveRecords";
import { legacyOfferDepositsToAdopt } from "../../src/client/legacyRecords";
import type { RfqSwapRecord } from "../../src/rfqRecord";
import type { AssetSwap } from "../../src/store";
import {
    AFTER,
    BEFORE,
    LOCKUP_OUTPOINT,
    RECOVERY_ROUND,
    OFFER,
    OFFER_ADDRESS,
    OFFER_SCRIPT,
    OPERATOR,
    PAYMENT_HASH,
    PREIMAGE,
    RECEIVE_LOCKUP,
    REFUND_LOCKTIME,
    SEND_LOCKUP,
    addressOf,
    corridorRecord,
    fakeContracts,
    fakeCorridors,
    fakeIndexer,
    fakeOperator,
    fakeWallet,
    memoryRepository,
    offerDeposit,
    offerFunding,
    offerRecord,
    offerSpend,
    type FakeContracts,
    type FakeFunded,
    type FakeVtxo,
    claimSpend,
} from "./driveFixtures";

/** A wallet that can sign the send lockup's refund, and the descriptor naming
 * it. A real `SingleKey`, so `contractSigner` runs its real key comparison
 * rather than a stub's — a fake that always agreed would prove nothing about
 * whether the refund key is resolved through the bridge at all. */
const SENDER = SingleKey.fromRandomBytes();
const SENDER_DESCRIPTOR = `tr(${hex.encode(await SENDER.xOnlyPublicKey())})`;

/** The default record, with a signer this wallet can actually resolve. */
const signable = (over: Partial<CorridorSwapRecord> = {}): CorridorSwapRecord =>
    corridorRecord({
        profile: {
            signer: { signingDescriptor: SENDER_DESCRIPTOR },
            hashlock: { paymentHash: hex.encode(new Uint8Array(32)) },
        },
        ...over,
    });

/** `signable`, but committed to the hash the claim fixture below answers:
 * `signable` defaults `paymentHash` to zeros, which no witness can hash to. */
const settleable = (over: Partial<CorridorSwapRecord> = {}): CorridorSwapRecord =>
    signable({
        profile: {
            signer: { signingDescriptor: SENDER_DESCRIPTOR },
            hashlock: { paymentHash: PAYMENT_HASH },
        },
        ...over,
    });

/** An unspent output at the lockup — the shape `readLockupFate` reads as `open`. */
const unspent = (): FakeVtxo[] => [{ ...LOCKUP_OUTPOINT, spentBy: "" }];
const funded = (over: Partial<FakeFunded> = {}): FakeFunded[] => [
    { ...LOCKUP_OUTPOINT, value: 100_000, ...over },
];

interface Harness {
    readonly drive: SwapDrive;
    readonly repository: AssetSwapRepository;
    readonly contracts: FakeContracts;
    /** Which corridors had their deps resolved. */
    readonly resolved: string[];
    readonly seen: SwapUpdate[];
    readonly recoveries: number[];
    /** Every indexer `getVtxos` read so far. */
    vtxoCalls(): number;
    /** From now on, every indexer read throws. */
    failIndexer(): void;
    outcomes(id: string): string[];
    settle(): Promise<void>;
}

const build = async (
    over: {
        records?: SwapRecord[];
        repository?: AssetSwapRepository;
        /** v1 `rfqSwaps` rows, as a 0.0.x client left them. */
        legacy?: RfqSwapRecord[];
        /** The v1 `rfqSwaps` store throws on read. */
        legacyUnreadable?: boolean;
        mode?: "auto" | "manual" | "readonly";
        now?: number;
        vtxos?: FakeVtxo[];
        funded?: FakeFunded[];
        txs?: { txid: string; psbt: string }[];
        indexerFails?: boolean;
        identity?: unknown;
        chain?: unknown | null;
        claim?: unknown;
        history?: { type: string; arkTxid: string; createdAt: number; commitmentTxid?: string }[];
        contracts?: FakeContracts;
        noVtxoManager?: boolean;
        /** What `recoverVtxos()` does; defaults to returning `RECOVERY_ROUND`. */
        recover?: () => Promise<string>;
        subscribe?: boolean;
        ready?: boolean;
        /** Holds the operator's info read — and so any refund push — open. */
        gate?: Promise<void>;
        /** Holds every indexer `getVtxos` read open. */
        indexerGate?: Promise<void>;
    } = {},
): Promise<Harness> => {
    const repository = over.repository ?? memoryRepository();
    for (const record of over.records ?? []) await repository.saveSwapRecord(record);
    for (const record of over.legacy ?? []) await repository.saveRfqSwap(record);
    if (over.legacyUnreadable) {
        repository.getRfqSwapsPage = () => Promise.reject(new Error("v1 store unreadable"));
    }
    const corridors = fakeCorridors({
        ...(over.chain === undefined ? {} : { chain: over.chain }),
        ...(over.claim === undefined ? {} : { claim: over.claim }),
    });
    const contracts = over.contracts ?? fakeContracts([SEND_LOCKUP, RECEIVE_LOCKUP]);
    contracts.funded.push(...(over.funded ?? []));
    const { wallet, recoveries } = fakeWallet({
        contracts,
        identity: over.identity ?? SENDER,
        ...(over.history === undefined ? {} : { history: over.history }),
        ...(over.noVtxoManager ? { noVtxoManager: true } : {}),
        ...(over.recover === undefined ? {} : { recover: over.recover }),
    });
    const indexerState: Parameters<typeof fakeIndexer>[0] = {
        ...(over.vtxos === undefined ? {} : { vtxos: over.vtxos }),
        ...(over.txs === undefined ? {} : { txs: over.txs }),
        ...(over.indexerFails ? { fail: true } : {}),
        ...(over.indexerGate === undefined ? {} : { gate: over.indexerGate }),
    };
    const indexer = fakeIndexer(indexerState);
    const drive = createSwapDrive({
        wallet,
        repository,
        corridors,
        network: async () => "regtest",
        operator: fakeOperator(over.gate),
        indexer,
        contracts,
        ...(over.mode === undefined ? {} : { mode: over.mode }),
        now: () => over.now ?? BEFORE,
        // Long enough that the timer never re-fires inside a test: every pass
        // these tests observe is one they asked for.
        pollIntervalMs: 10 * 60 * 1000,
    });

    const seen: SwapUpdate[] = [];
    // Subscribed BEFORE the restore, which is the ordering the replay/stream
    // seam is about: a transition that lands between the two must not vanish.
    if (over.subscribe !== false) drive.onUpdate((update) => seen.push(update));
    if (over.ready !== false) {
        await drive.ready;
        await drive.idle();
    }

    return {
        drive,
        repository,
        contracts,
        resolved: corridors.resolved,
        seen,
        recoveries,
        vtxoCalls: () => indexer.vtxoCalls,
        failIndexer: () => {
            indexerState.fail = true;
        },
        // `swap.id` is the tagged public form; these fixtures name the bare
        // quote id, which is what storage and the drive key on.
        outcomes: (id) =>
            seen.filter((u) => quoteIdOfSwapId(u.swap.id) === id).map((u) => u.outcome),
        settle: () => drive.idle(),
    };
};

describe("the record bridge", () => {
    it("finds a v2-accepted swap through the construction restore and drives it", async () => {
        // The one test that fails outright if the bridge is skipped: without it
        // `getRfqSwapsPage()` answers empty and this swap is never seen.
        const record = signable({ fundingTxid: "aa".repeat(32) });
        const h = await build({ records: [record], vtxos: unspent() });

        // The lockup is funded and unspent, before the refund window: the swap
        // is live and the trader's money is at the covenant.
        expect(h.drive.swap("q1")?.outcome).toBe("funded");
        expect(h.outcomes("q1")).toContain("funded");
        await h.drive.dispose();
    });

    it("writes the manager's state back onto the v2 record, not a v1 one", async () => {
        const record = signable({ fundingTxid: "aa".repeat(32) });
        const h = await build({ records: [record], vtxos: unspent() });

        const stored = (await h.repository.getSwapRecord("q1")) as CorridorSwapRecord;
        // Still the v2 record — route, market and obligations intact — with the
        // manager's mutable half merged in.
        expect(stored.family).toBe("rfq");
        expect(stored.market).toEqual(record.market);
        expect(stored.give).toEqual(record.give);
        // And nothing leaked into v1's keyspace, which is ruled disjoint.
        expect(await collectRfqSwaps(h.repository)).toEqual([]);
        await h.drive.dispose();
    });

    it("refunds across the bridge rather than reporting needs_recovery", async () => {
        // The `rfqId -> QuoteId` index is what makes this pass: the manager keys
        // its callbacks on `rfqId`, the store on `QuoteId`, and an unbridged
        // `arkadeRefunder` misses its record and throws the ONE refusal the
        // manager reads as permanent — leaving a funded lockup blocked for its
        // whole refund window.
        const record = signable({ fundingTxid: "aa".repeat(32) });
        const h = await build({
            records: [record],
            // Past the empty-lockup wait, not just past the locktime: inside it
            // the manager holds for a late settlement instead of settling.
            now: AFTER + REFUND_MTP_LAG_SECONDS,
            vtxos: unspent(),
            // An empty lockup: the refunder answers `null` without signing, and
            // the manager settles the swap `refunded`. What is under test is
            // that the record was FOUND, not how the push was built.
            funded: [],
        });

        expect(h.drive.swap("q1")?.outcome).toBe("refunded");
        expect(h.outcomes("q1")).not.toContain("needs_recovery");
        await h.drive.dispose();
    });

    it("keeps v1 retention from deleting a v2 record before ready resolves", async () => {
        // `restoreFromRepository` runs `dropRetired` BEFORE the rebuild. Under
        // v1's thirty-day window a terminal v2 record would be hard-deleted on
        // the way past — settling a retention question M6 has open, by side
        // effect, before the caller ever saw the swap.
        const aged = signable({
            state: "settled",
            fundingTxid: "aa".repeat(32),
            updatedAt: 1,
        });
        const h = await build({ records: [aged], now: AFTER + 400 * 24 * 3600 });

        expect(await h.repository.getSwapRecord("q1")).toBeDefined();
        await h.drive.dispose();
    });
});

describe("the v1 read-through", () => {
    const legacySend = (over: Partial<CorridorSwapRecord> = {}): RfqSwapRecord =>
        rfqRecordOf(signable({ fundingTxid: "aa".repeat(32), ...over }));

    it("adopts a live v1 swap and writes its state onto the v2 record", async () => {
        const legacy = legacySend();
        const h = await build({
            legacy: [legacy],
            now: AFTER + REFUND_MTP_LAG_SECONDS,
            vtxos: unspent(),
            funded: [],
        });

        expect(await h.repository.getRfqSwap(legacy.rfqId)).toEqual(legacy);
        expect(await h.repository.getSwapRecord(legacy.rfqId)).toMatchObject({
            family: "rfq",
            state: "refunded",
        });
        expect(h.outcomes(legacy.rfqId)).toContain("refunded");
        await h.drive.dispose();
    });

    it("drives a live v1 row it cannot adopt in place, in the v1 store", async () => {
        const legacy = legacySend();
        const contracts = fakeContracts([SEND_LOCKUP]);
        const rows = contracts.getContracts;
        // No row while adoption reads, the row once the manager rebuilds.
        let reads = 0;
        contracts.getContracts = (async (filter?: { script?: string }) =>
            reads++ === 0 ? [] : rows(filter)) as typeof rows;
        const h = await build({
            legacy: [legacy],
            contracts,
            now: AFTER + REFUND_MTP_LAG_SECONDS,
            vtxos: unspent(),
            funded: [],
        });

        expect((await h.repository.getRfqSwap(legacy.rfqId))?.state).toBe("refunded");
        expect(await collectSwapRecords(h.repository)).toEqual([]);
        await h.drive.dispose();
    });

    it("lets the v2 record win an rfqId both stores hold", async () => {
        const record = signable({ fundingTxid: "aa".repeat(32) });
        const legacy = { ...rfqRecordOf(record), updatedAt: 1 };
        const h = await build({
            records: [record],
            legacy: [legacy],
            now: AFTER + REFUND_MTP_LAG_SECONDS,
            vtxos: unspent(),
            funded: [],
        });

        expect(h.drive.swap("q1")?.outcome).toBe("refunded");
        expect(await h.repository.getRfqSwap(legacy.rfqId)).toEqual(legacy);
        await h.drive.dispose();
    });

    it("leaves a v1 row undriven behind a terminal v2 record of its rfqId", async () => {
        const record = signable({ fundingTxid: "aa".repeat(32), state: "refunded" });
        const legacy = rfqRecordOf(signable({ fundingTxid: "aa".repeat(32) }));
        const h = await build({
            records: [record],
            legacy: [legacy],
            now: AFTER + REFUND_MTP_LAG_SECONDS,
            vtxos: unspent(),
            funded: [],
        });

        expect(await h.repository.getRfqSwap(legacy.rfqId)).toEqual(legacy);
        await h.drive.dispose();
    });

    it("drives the v2 records when the v1 store cannot be read", async () => {
        const h = await build({
            records: [signable({ fundingTxid: "aa".repeat(32) })],
            legacyUnreadable: true,
            now: AFTER + REFUND_MTP_LAG_SECONDS,
            vtxos: unspent(),
            funded: [],
        });

        await expect(h.drive.ready).resolves.toBeUndefined();
        expect(h.drive.swap("q1")?.outcome).toBe("refunded");
        await h.drive.dispose();
    });

    it("leaves a v1 onchain swap undriven rather than failing it terminally", async () => {
        const legacy = legacySend({ kind: "onchain_send" });
        const h = await build({ legacy: [legacy], chain: null, vtxos: unspent() });

        expect(await h.repository.getRfqSwap(legacy.rfqId)).toEqual(legacy);
        await h.drive.dispose();
    });

    it("restores the other swaps past a live v1 onchain_receive row", async () => {
        const removed = legacySend({ rfqId: "rfq-gone", kind: "onchain_receive" } as never);
        const h = await build({
            records: [signable({ fundingTxid: "aa".repeat(32) })],
            legacy: [removed],
            vtxos: unspent(),
        });

        expect(h.drive.swap("q1")?.outcome).toBe("funded");
        expect(await h.repository.getSwapRecord("rfq-gone")).toBeUndefined();
        await h.drive.dispose();
    });
});

describe("v1 corridor adoption", () => {
    /** A v1 row as 0.0.24 stored it: txids under their `…ArkTxid` names, and a display amount. */
    const v1Row = (
        over: Partial<CorridorSwapRecord> = {},
        stored: Record<string, unknown> = {},
    ): RfqSwapRecord => {
        const { fundingTxid: _, ...row } = rfqRecordOf(corridorRecord(over));
        return {
            ...row,
            amount: 100_000,
            fundingArkTxid: "aa".repeat(32),
            ...stored,
        } as RfqSwapRecord;
    };

    it("adopts a settled send as a restored corridor record", async () => {
        const legacy = v1Row({ state: "settled" }, { lockupSpendArkTxids: ["bb".repeat(32)] });
        const h = await build({ legacy: [legacy] });

        expect(await h.repository.getSwapRecord(legacy.rfqId)).toMatchObject({
            id: legacy.rfqId,
            family: "rfq",
            kind: "lightning_send",
            state: "settled",
            route: {
                give: { corridor: "arkade", asset: "arkade:regtest/slip44:1" },
                take: { corridor: "lightning", asset: "bolt11:regtest/slip44:1" },
            },
            give: { asset: "arkade:regtest/slip44:1", amount: "100000" },
            take: { asset: "bolt11:regtest/slip44:1", amount: "100000" },
            fee: { asset: "arkade:regtest/slip44:1", amount: "0" },
            market: { kind: "restored", backend: "rfq" },
            lockupPkScript: hex.encode(SEND_LOCKUP.pkScript),
            lock: { hash: PAYMENT_HASH },
            refundLocktime: REFUND_LOCKTIME,
            fundingTxid: "aa".repeat(32),
            lockupSpendTxids: ["bb".repeat(32)],
        });
        expect(h.drive.swap(legacy.rfqId)?.outcome).toBe(
            corridorOutcome("lightning_send", "settled"),
        );
        expect(await h.repository.getRfqSwap(legacy.rfqId)).toEqual(legacy);
        await h.drive.dispose();
    });

    it("adopts a settled receive with its claim txid", async () => {
        const base = v1Row({ kind: "lightning_receive", state: "settled" });
        const legacy = {
            ...base,
            profile: { ...base.profile, claimArkTxid: "cc".repeat(32) },
        } as RfqSwapRecord;
        const h = await build({ legacy: [legacy] });

        const record = await h.repository.getSwapRecord(legacy.rfqId);
        expect(record).toMatchObject({
            kind: "lightning_receive",
            route: { give: { corridor: "lightning" }, take: { corridor: "arkade" } },
            profile: { claimTxid: "cc".repeat(32) },
        });
        expect((record as CorridorSwapRecord).profile).not.toHaveProperty("claimArkTxid");
        await h.drive.dispose();
    });

    it("adopts once, and never over another record's id", async () => {
        const held = signable({ id: "q-held", rfqId: "rfq-held", state: "settled" });
        const taken = signable({ id: "rfq-taken", rfqId: "rfq-other", state: "settled" });
        const h = await build({
            records: [held, taken],
            legacy: [
                v1Row({ rfqId: "rfq-held", state: "settled" }),
                v1Row({ rfqId: "rfq-taken", state: "settled" }),
            ],
        });

        expect(await h.repository.getSwapRecord("rfq-held")).toBeUndefined();
        expect(await h.repository.getSwapRecord("rfq-taken")).toEqual(taken);
        await h.drive.dispose();
    });

    it("adopts a terminal row with no contract row, and leaves a live one", async () => {
        const settled = v1Row({ rfqId: "rfq-settled", state: "settled" });
        const live = v1Row({ rfqId: "rfq-live" });
        const h = await build({ legacy: [settled, live], contracts: fakeContracts([]) });

        expect(await h.repository.getSwapRecord("rfq-settled")).toMatchObject({
            refundLocktime: 0,
        });
        expect(await h.repository.getSwapRecord("rfq-live")).toBeUndefined();
        expect(await h.repository.getRfqSwap("rfq-live")).toEqual(live);
        await h.drive.dispose();
    });

    it("hashes the settlement preimage when no payment hash was stored, else skips the row", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const profile = { signer: { signingDescriptor: "tr(deadbeef)" } };
        const h = await build({
            legacy: [
                v1Row({
                    rfqId: "rfq-preimage",
                    state: "settled",
                    profile,
                    settlementPreimageHex: hex.encode(PREIMAGE),
                }),
                v1Row({ rfqId: "rfq-nohash", state: "settled", profile }),
            ],
        });

        expect(await h.repository.getSwapRecord("rfq-preimage")).toMatchObject({
            lock: { hash: PAYMENT_HASH },
        });
        expect(await h.repository.getSwapRecord("rfq-nohash")).toBeUndefined();
        expect(warn).toHaveBeenCalledWith(
            "[swap] could not adopt v1 rfq swap rfq-nohash",
            expect.any(Error),
        );
        warn.mockRestore();
        await h.drive.dispose();
    });

    it("resolves ready when the contract store fails, adopting nothing", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const contracts = fakeContracts([SEND_LOCKUP]);
        contracts.getContracts = (async () => {
            throw new Error("contract store down");
        }) as typeof contracts.getContracts;
        const h = await build({ legacy: [v1Row({ state: "settled" })], contracts });

        await expect(h.drive.ready).resolves.toBeUndefined();
        expect(await collectSwapRecords(h.repository)).toEqual([]);
        warn.mockRestore();
        await h.drive.dispose();
    });

    it("adopts nothing while the contract manager is unavailable, so the next start retries", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const repository = memoryRepository();
        await repository.saveRfqSwap(v1Row({ state: "settled" }));
        const { wallet } = fakeWallet({ contracts: fakeContracts([SEND_LOCKUP]) });
        wallet.getContractManager = async () => {
            throw new Error("contract manager down");
        };
        const drive = createSwapDrive({
            wallet,
            repository,
            corridors: fakeCorridors(),
            network: async () => "regtest",
            operator: fakeOperator(),
            indexer: fakeIndexer({}),
            now: () => BEFORE,
            pollIntervalMs: 10 * 60 * 1000,
        });

        await expect(drive.ready).resolves.toBeUndefined();
        expect(await collectSwapRecords(repository)).toEqual([]);
        warn.mockRestore();
        await drive.dispose();
    });

    it("adopts under readonly", async () => {
        const legacy = v1Row({ state: "settled" });
        const h = await build({ legacy: [legacy], mode: "readonly" });

        expect(await h.repository.getSwapRecord(legacy.rfqId)).toMatchObject({ family: "rfq" });
        await h.drive.dispose();
    });
});

describe("records under a removed contract version", () => {
    const corridor = (legacyFixture.records as unknown as SwapRecord[]).filter(
        (record): record is CorridorSwapRecord => record.family === "rfq",
    );
    const v1Rows = legacyFixture.v1 as unknown as RfqSwapRecord[];
    const recordOf = (id: string): CorridorSwapRecord => corridor.find((r) => r.id === id)!;
    const offers = (legacyFixture.records as unknown as SwapRecord[])
        .filter((record): record is OfferSwapRecord => record.family === "offer")
        .map((record, i) => ({ ...record, fundingTxid: (0xa0 + i).toString(16).repeat(32) }));
    const offerOf = (id: string): OfferSwapRecord => offers.find((r) => r.id === id)!;
    const withLegacyRows = (): FakeContracts => {
        const contracts = fakeContracts([SEND_LOCKUP, RECEIVE_LOCKUP]);
        contracts.rows.push(...(legacyFixture.contracts as unknown as CreateContractParams[]));
        return contracts;
    };

    it("lists a terminal record as history without rebuilding it", async () => {
        const settled = recordOf("lightning_send-settled");
        const h = await build({ records: [settled], contracts: withLegacyRows() });

        expect(h.drive.swap(settled.id)?.outcome).toBe(
            corridorOutcome(settled.kind, settled.state),
        );
        expect(h.drive.swap(settled.id)?.blockedReason).toBeUndefined();
        expect(h.vtxoCalls()).toBe(0);
        await h.drive.dispose();
    });

    it.each(["lightning_send-pending", "lightning_receive-pending", "onchain_send-pending"])(
        "holds a live %s record undriven, with the reason",
        async (id) => {
            const h = await build({
                records: [recordOf(id)],
                contracts: withLegacyRows(),
                vtxos: unspent(),
            });

            expect(h.drive.swap(id)).toMatchObject({
                outcome: "needs_recovery",
                blockedReason: LEGACY_SWAP_CONTRACT,
            });
            expect(h.vtxoCalls()).toBe(0);
            expect(h.resolved).not.toContain("onchain");
            await h.drive.dispose();
        },
    );

    it.each(["asset-swap-directed-fulfilled", "asset-swap-directed-nonce-fulfilled"])(
        "lists a terminal %s offer as history",
        async (id) => {
            const h = await build({ records: [offerOf(id)] });

            expect(h.drive.swap(id)?.outcome).toBe("filled");
            expect(h.drive.swap(id)?.blockedReason).toBeUndefined();
            await h.drive.dispose();
        },
    );

    it.each(["asset-swap-directed-pending", "asset-swap-directed-nonce-pending"])(
        "holds a live %s offer undriven, with the reason",
        async (id) => {
            coverage.mockClear();
            const h = await build({ records: [offerOf(id)] });

            expect(h.drive.swap(id)).toMatchObject({
                outcome: "needs_recovery",
                blockedReason: LEGACY_SWAP_CONTRACT,
            });
            expect(coverage).not.toHaveBeenCalled();
            expect(h.vtxoCalls()).toBe(0);
            await expect(h.drive.recover(id)).rejects.toMatchObject({ reason: "legacy-contract" });
            await h.drive.dispose();
        },
    );

    it("holds an adopted v1 row the same way", async () => {
        const live = v1Rows.find((row) => row.state === "pending")!;
        const h = await build({ legacy: [live], contracts: withLegacyRows(), vtxos: unspent() });

        expect(h.drive.swap(live.rfqId)).toMatchObject({
            outcome: "needs_recovery",
            blockedReason: LEGACY_SWAP_CONTRACT,
        });
        expect(h.vtxoCalls()).toBe(0);
        await h.drive.dispose();
    });

    it("refuses to recover one before running a round", async () => {
        const record = recordOf("lightning_send-pending");
        const h = await build({ records: [record], contracts: withLegacyRows(), now: AFTER });

        const error = await h.drive.recover(record.id).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(SwapDriveRefusedError);
        expect((error as SwapDriveRefusedError).reason).toBe("legacy-contract");
        expect(h.recoveries).toEqual([]);
        await h.drive.dispose();
    });

    it("skips the refunded send re-read for one", async () => {
        const refunded = { ...recordOf("lightning_send-pending"), state: "refunded" as const };
        const h = await build({
            records: [refunded],
            contracts: withLegacyRows(),
            vtxos: unspent(),
        });
        await h.drive.idle();

        expect(h.drive.swap(refunded.id)?.outcome).toBe("refunded");
        expect(h.vtxoCalls()).toBe(0);
        expect(await h.repository.getSwapRecord(refunded.id)).toEqual(refunded);
        await h.drive.dispose();
    });

    it("leaves every legacy record and row as it found them", async () => {
        const contracts = withLegacyRows();
        const stored = [...corridor, ...offers];
        const h = await build({
            records: stored,
            legacy: v1Rows,
            contracts,
            now: AFTER + REFUND_MTP_LAG_SECONDS,
            vtxos: unspent(),
        });
        await h.settle();

        for (const record of stored) {
            expect(await h.repository.getSwapRecord(record.id)).toEqual(record);
        }
        for (const row of v1Rows) expect(await h.repository.getRfqSwap(row.rfqId)).toEqual(row);
        expect(contracts.rows.slice(2)).toEqual(legacyFixture.contracts);
        await h.drive.dispose();
    });
});

describe("the lifecycle", () => {
    it("resolves ready and arms nothing without a repository", async () => {
        const { wallet } = fakeWallet();
        const drive = createSwapDrive({
            wallet,
            operator: fakeOperator(),
            corridors: fakeCorridors(),
            network: async () => "regtest",
            indexer: fakeIndexer(),
            now: () => BEFORE,
        });
        await expect(drive.ready).resolves.toBeUndefined();
        // `start()` on a client with nothing to drive is a no-op rather than a
        // throw: no repository is legal and shipped, and `accept()` keeps its
        // own `MissingCorridorDep`.
        await expect(drive.start()).resolves.toBeUndefined();
        await drive.dispose();
    });

    it("rejects ready only when the repository itself is unreadable", async () => {
        const repository = memoryRepository();
        vi.spyOn(repository, "getSwapRecordsPage").mockRejectedValue(new Error("store is gone"));
        const { wallet } = fakeWallet();
        const drive = createSwapDrive({
            wallet,
            operator: fakeOperator(),
            repository,
            corridors: fakeCorridors(),
            network: async () => "regtest",
            indexer: fakeIndexer(),
            now: () => BEFORE,
        });
        // A client that cannot read its own records cannot drive them safely.
        await expect(drive.ready).rejects.toThrow("store is gone");
        await drive.dispose();
    });

    it("resolves ready through a corrupt record, and drives the rest", async () => {
        const repository = memoryRepository();
        await repository.saveSwapRecord({ id: "junk" } as unknown as SwapRecord);
        await repository.saveSwapRecord({
            ...signable(),
            id: "bad-terms",
            assetPayment: { validUntil: 0 },
        } as unknown as SwapRecord);
        await repository.saveSwapRecord(signable({ fundingTxid: "aa".repeat(32) }));
        const contracts = fakeContracts([SEND_LOCKUP]);
        const { wallet } = fakeWallet({ contracts });
        const drive = createSwapDrive({
            wallet,
            operator: fakeOperator(),
            repository,
            corridors: fakeCorridors(),
            network: async () => "regtest",
            indexer: fakeIndexer({ vtxos: unspent() }),
            contracts,
            now: () => BEFORE,
            pollIntervalMs: 10 * 60 * 1000,
        });
        await expect(drive.ready).resolves.toBeUndefined();
        await drive.idle();
        // Per-swap problems are outcomes; a corrupt row is filtered and costs
        // nothing else.
        expect(drive.swap("q1")).toBeDefined();
        expect(drive.swap("junk")).toBeUndefined();
        expect(drive.swap("bad-terms")).toBeUndefined();
        await drive.dispose();
    });

    it.each([
        ["live", "funded"],
        ["terminal", "settled"],
    ])("restores the other swaps past a stored %s onchain_receive record", async (_case, state) => {
        const removed = {
            ...signable({ id: "gone", rfqId: "rfq-gone", fundingTxid: "bb".repeat(32) }),
            kind: "onchain_receive",
            state,
        } as unknown as SwapRecord;
        const h = await build({
            records: [removed, signable({ fundingTxid: "aa".repeat(32) })],
            vtxos: unspent(),
        });

        expect(h.drive.swap("q1")?.outcome).toBe("funded");
        expect(h.drive.swap("gone")).toBeUndefined();
        await h.drive.dispose();
    });

    it("does not arm when the restore finds no live work", async () => {
        // Inside retention: an AGED terminal record is a different case — the
        // restore skips rebuilding it, which the bridge test above covers.
        const settled = signable({
            state: "settled",
            fundingTxid: "aa".repeat(32),
            updatedAt: BEFORE - 10,
        });
        const h = await build({ records: [settled], vtxos: unspent() });
        // A terminal record is loaded so a caller can read it, and nothing is
        // driven: the manager is not running and the watcher was never built.
        expect(h.drive.swap("q1")?.outcome).toBe("paid");
        await h.drive.dispose();
    });

    it("reports terminal records off their stored state without rebuilding them", async () => {
        // The restore deliberately does not hand terminal records to the
        // manager — rebuilding each one is a covenant derivation and a
        // contract row lookup for a swap the manager would only file in
        // `finished`. They stay readable and answer off their own state,
        // through the same table cell the live path reads.
        const records = [
            signable({ id: "q1", rfqId: "rfq-1", state: "settled", fundingTxid: "aa".repeat(32) }),
            signable({ id: "q2", rfqId: "rfq-2", state: "refunded", fundingTxid: "bb".repeat(32) }),
            signable({
                id: "q3",
                rfqId: "rfq-3",
                kind: "lightning_receive",
                state: "refunded",
                fundingTxid: "cc".repeat(32),
            }),
            signable({ id: "q4", rfqId: "rfq-4", state: "failed", fundingTxid: "dd".repeat(32) }),
            // No contract row, no profile: nothing here could be rebuilt, so
            // a `paid` below proves the rebuild was never attempted rather
            // than merely survived.
            signable({
                id: "q5",
                rfqId: "rfq-5",
                state: "settled",
                fundingTxid: "ee".repeat(32),
                lockupAddress: "bogus",
                profile: {},
            }),
        ];
        const h = await build({ records, vtxos: unspent() });

        expect(h.drive.swap("q1")?.outcome).toBe("paid");
        expect(h.drive.swap("q2")?.outcome).toBe("refunded");
        // The inversion: the wire calls both `refunded`, but on the receive
        // leg the lockup was the solver's, so the payment never arrived.
        expect(h.drive.swap("q3")?.outcome).toBe("lapsed");
        expect(h.drive.swap("q4")?.outcome).toBe("failed");
        expect(h.drive.swap("q5")?.outcome).toBe("paid");
        await h.drive.dispose();
    });

    it("arms on the first accept, which M4 deliberately did not do", async () => {
        const h = await build({ vtxos: unspent() });
        const record = signable({ fundingTxid: "aa".repeat(32) });
        await h.repository.saveSwapRecord(record);

        // `adopt` is synchronous and answers immediately: `accept()` does not
        // wait on the first pass.
        const swap = h.drive.adopt(record);
        expect(swap.outcome).toBe("funding");

        await h.settle();
        expect(h.drive.swap("q1")?.outcome).toBe("funded");
        await h.drive.dispose();
    });

    it("makes a double arm a no-op", async () => {
        const record = signable({ fundingTxid: "aa".repeat(32) });
        const h = await build({ records: [record], mode: "manual", vtxos: unspent() });
        await h.drive.start();
        const first = h.seen.length;
        await h.drive.start();
        await h.settle();
        // Nothing re-armed, nothing re-emitted: `start()` returns without
        // re-arming when it is already running, which is what makes a React
        // double-mount safe.
        expect(h.seen.length).toBe(first);
        await h.drive.dispose();
    });

    it("waits for start() under manual, then drives", async () => {
        const record = signable({ fundingTxid: "aa".repeat(32) });
        const h = await build({ records: [record], mode: "manual", vtxos: unspent() });
        // Restored and reported, not driven: the manager holds the swap but no
        // pass has run, so the record and the clock are still the whole answer.
        expect(h.drive.swap("q1")?.outcome).toBe("funding");
        await h.drive.start();
        await h.settle();
        expect(h.drive.swap("q1")?.outcome).toBe("funded");
        await h.drive.dispose();
    });

    it("leaves the store and the wallet's rows untouched under readonly", async () => {
        const record = signable({ fundingTxid: "aa".repeat(32) });
        const contracts = fakeContracts([SEND_LOCKUP]);
        const h = await build({
            records: [record],
            mode: "readonly",
            contracts,
            vtxos: unspent(),
        });

        // It reports what the read found and discovers nothing new.
        expect(h.drive.swap("q1")?.outcome).toBe("funding");
        expect(await h.repository.getSwapRecord("q1")).toEqual(record);
        expect(contracts.watchStates).toEqual([]);
        expect(contracts.rows).toHaveLength(1);

        await expect(h.drive.start()).rejects.toBeInstanceOf(SwapDriveRefusedError);
        await expect(h.drive.recover("q1")).rejects.toMatchObject({ reason: "readonly" });
        await h.drive.dispose();
    });

    it("keeps records and contract registrations across dispose", async () => {
        const record = signable({ fundingTxid: "aa".repeat(32) });
        const contracts = fakeContracts([SEND_LOCKUP]);
        const h = await build({ records: [record], contracts, vtxos: unspent() });
        await h.drive.dispose();

        // Durable state survives: a new client restores and resumes from it.
        // Dropping a registration would unwatch a funded lockup.
        expect(await h.repository.getSwapRecord("q1")).toBeDefined();
        expect(contracts.rows).toHaveLength(1);
        // And the instance is terminal.
        expect(() => h.drive.onUpdate(() => {})).toThrow("disposed");
    });
});

describe("the record-and-clock projections", () => {
    it("reports a record with no funding txid as accepted", async () => {
        // A receive leg funds nothing from this wallet, and a send leg that has
        // not broadcast yet has nothing at its lockup: either way the record is
        // the whole answer, and no raw machine holds this word.
        const h = await build({ records: [signable()], vtxos: unspent() });
        expect(h.outcomes("q1")[0]).toBe("accepted");
        await h.drive.dispose();
    });

    it("reports a funded record the drive holds no state for as funding", async () => {
        const h = await build({ ready: false });
        expect(h.drive.outcomeOf(corridorRecord({ fundingTxid: "aa".repeat(32) }))).toBe("funding");
        await h.drive.dispose();
    });

    it("reports a send leg with a push in flight as refunding", async () => {
        // `refunding` appears in neither raw machine: it is the clock plus the
        // fact that a push is out, and the raw state under it is still
        // `pending`. The operator's info read is held open, which is what a
        // refund push awaits first.
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const h = await build({
            records: [signable({ fundingTxid: "aa".repeat(32) })],
            now: AFTER,
            vtxos: unspent(),
            funded: funded(),
            gate,
            ready: false,
        });
        const settling = h.drive.ready.then(() => h.drive.idle());
        // Let the pass reach the push and stop there.
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(h.outcomes("q1")).toContain("refunding");
        const refunding = h.seen.find((u) => u.outcome === "refunding");
        // The raw word is still `pending`: `detail` carries the machine's
        // answer, never the projection's.
        expect(refunding?.detail).toMatchObject({ family: "rfq", state: "pending" });

        release();
        await settling;
        await h.drive.dispose();
    });
});

describe("the stream", () => {
    it("replays the current outcome of every swap on subscribe", async () => {
        const record = signable({ fundingTxid: "aa".repeat(32) });
        const h = await build({ records: [record], vtxos: unspent(), subscribe: false });

        const late: SwapUpdate[] = [];
        h.drive.onUpdate((u) => late.push(u));
        // A subscriber that arrives after the work does not get an empty world.
        expect(late.map((u) => u.outcome)).toEqual(["funded"]);
        await h.drive.dispose();
    });

    it("emits once across the claimed -> claimable backslide", async () => {
        // The legal backslide: a receive lockup topped up after a claim is a new
        // claimable event. Both states project to `funded`, so the derived key
        // collapses them — which is exactly why the key is the DERIVED outcome
        // and not the raw state.
        const record = corridorRecord({
            id: "r1",
            kind: "lightning_receive",
            rfqId: "rfq-r1",
            state: "claimable",
            lockupAddress: addressOf(RECEIVE_LOCKUP),
            lockupPkScript: hex.encode(RECEIVE_LOCKUP.pkScript),
        });
        const h = await build({
            records: [record],
            vtxos: unspent(),
            funded: funded({ value: 99_000 }),
        });

        // `claimable -> claimed -> claimable` all read `funded`, delivered once.
        expect(h.outcomes("r1").filter((o) => o === "funded")).toHaveLength(1);
        await h.drive.dispose();
    });

    it("emits the needs_recovery -> funded backslide rather than swallowing it", async () => {
        // `unblock` drives `needs_counterparty -> pending`, i.e.
        // `needs_recovery -> funded` at the outcome level, and re-entry into
        // `funded` has to be delivered: the pair is what M7's projection onto a
        // terminal `PaymentStatus` has to answer for.
        const record = signable({
            fundingTxid: "aa".repeat(32),
            state: "needs_counterparty",
            blockedReason: "the wallet that signs this refund is not attached",
        });
        const h = await build({ records: [record], vtxos: unspent() });

        // Restored blocked, then the probe answers yes and the pass unblocks it.
        expect(h.outcomes("q1")).toEqual(["needs_recovery", "funded"]);
        expect(h.drive.swap("q1")?.blockedReason).toBeUndefined();
        await h.drive.dispose();
    });

    it("carries the refusal reason on the swap, not on detail", async () => {
        // `detail` is `RawState` — the raw machine word and nothing else — so a
        // consumer told `needs_recovery` reads WHY off `update.swap`. The
        // fixture's own descriptor names a key this wallet cannot derive, which
        // is what produces the refusal.
        const record = corridorRecord({ fundingTxid: "aa".repeat(32) });
        const h = await build({ records: [record], vtxos: unspent() });

        const blocked = h.seen.find((u) => u.outcome === "needs_recovery");
        expect(blocked?.swap.blockedReason).toEqual(expect.any(String));
        expect(blocked?.detail).toMatchObject({ family: "rfq", state: "needs_counterparty" });
        expect(blocked?.detail).not.toHaveProperty("blockedReason");
        await h.drive.dispose();
    });
});

describe("configuration, not recovery", () => {
    it("names exactly the sites that describe configuration rather than a swap", () => {
        // Five messages from three block sites: no claim callback, no L1 claim
        // callback, and no refund callback or auto-actions off. Every other
        // block site says something about the SWAP — an exited lockup, an
        // underfunded one, a key this wallet does not hold — and stays
        // `needs_recovery` in every mode.
        expect(RFQ_CONFIGURATION_REFUSALS).toHaveLength(5);
        for (const reason of RFQ_CONFIGURATION_REFUSALS) {
            expect(reason).toMatch(/wired|disabled/);
        }
    });

    it("does not read a configuration refusal back as needs_recovery under readonly", async () => {
        // A client told never to actuate reporting every live swap as needing
        // recovery would be reporting its own configuration at the caller. The
        // swap keeps its pre-action outcome and the reason stays legible.
        const record = signable({
            fundingTxid: "aa".repeat(32),
            state: "needs_counterparty",
            blockedReason: RFQ_CONFIGURATION_REFUSAL.noCallbacksForRefund,
        });
        const h = await build({ records: [record], mode: "readonly", vtxos: unspent() });
        expect(h.drive.swap("q1")?.outcome).toBe("funding");
        expect(h.drive.swap("q1")?.blockedReason).toBe(
            RFQ_CONFIGURATION_REFUSAL.noCallbacksForRefund,
        );
        await h.drive.dispose();
    });

    it("lifts a stored configuration refusal once the callbacks are wired", async () => {
        // The other half of the same rule: under `auto` this client CAN act, so
        // the refusal a previous session recorded is re-checked and cleared
        // rather than reported — `needs_counterparty` is documented as
        // re-evaluated every pass, and this is that.
        const record = signable({
            fundingTxid: "aa".repeat(32),
            state: "needs_counterparty",
            blockedReason: RFQ_CONFIGURATION_REFUSAL.noCallbacksForRefund,
        });
        const h = await build({ records: [record], vtxos: unspent() });
        expect(h.outcomes("q1")).toEqual(["needs_recovery", "funded"]);
        expect(h.drive.swap("q1")?.blockedReason).toBeUndefined();
        await h.drive.dispose();
    });

    it("still reports a real refusal under readonly", async () => {
        const record = signable({
            fundingTxid: "aa".repeat(32),
            state: "needs_counterparty",
            blockedReason: "the lockup was unilaterally exited (1 output(s) onchain)",
        });
        const h = await build({ records: [record], mode: "readonly", vtxos: unspent() });
        expect(h.drive.swap("q1")?.outcome).toBe("needs_recovery");
        await h.drive.dispose();
    });
});

describe("the onchain seam", () => {
    it("never resolves the chain source for a client that drives no onchain swap", async () => {
        // A deliberate `onchain: { chain: null }` must not be a construction
        // failure, or even a drive failure — `CorridorPass.seams` is what
        // decides, and a lightning send declares only `indexer`. The refusal is
        // never reached, so the swap drives normally.
        const record = signable({ fundingTxid: "aa".repeat(32) });
        const h = await build({ records: [record], chain: null, vtxos: unspent() });
        expect(h.drive.swap("q1")?.outcome).toBe("funded");
        expect(h.resolved).not.toContain("onchain");
        await h.drive.dispose();
    });

    it("leaves an onchain swap undriven rather than failing it terminally", async () => {
        // The manager fails an onchain-send swap on its first pass without a
        // `ChainSource`, deliberately — watching that corridor blind lets the
        // claim window pass in silence. A record the client cannot drive is kept
        // out of the manager instead, so the refusal does not become a terminal
        // label on a funded swap.
        const record = signable({
            kind: "onchain_send",
            fundingTxid: "aa".repeat(32),
        });
        const h = await build({ records: [record], chain: null, vtxos: unspent() });
        expect(h.drive.swap("q1")?.outcome).toBe("funding");
        expect(h.drive.swap("q1")?.failure).toBeUndefined();
        await h.drive.dispose();
    });
});

describe("the offer half", () => {
    it("isolates malformed payment terms after a funded offer's restored fate changes", async () => {
        const funding = offerFunding();
        const record = offerRecord({
            fundingTxid: funding.txid,
            assetPayment: { receiveAddress: OFFER_ADDRESS, validUntil: 0 },
        });
        const h = await build({
            ready: false,
            mode: "manual",
            records: [
                record,
                signable(),
                offerRecord({
                    id: "settled-twin",
                    status: "fulfilled",
                    fundingTxid: "bb".repeat(32),
                }),
            ],
            history: [{ type: "SENT", arkTxid: funding.txid, createdAt: 1_700_000_000_000 }],
            txs: [funding],
            vtxos: [offerDeposit(funding.txid, { isSwept: true })],
            contracts: fakeContracts([]),
        });
        try {
            await expect(h.drive.ready).resolves.toBeUndefined();
            await h.drive.idle();
            expect(h.drive.swap("q1")).toBeDefined();
            expect(h.drive.swap("settled-twin")?.outcome).toBe("filled");
            expect(h.drive.swap(record.id)).toBeUndefined();
            const stored = (await h.repository.getSwapRecord(record.id)) as OfferSwapRecord;
            expect(stored.status).toBe("recoverable");
            expect(stored.assetPayment).toEqual(record.assetPayment);
            expect(h.contracts.watchStates).not.toContainEqual([OFFER_SCRIPT, "retained"]);
            expect(h.seen.every((update) => update.swap.id !== `offer:${record.id}`)).toBe(true);
        } finally {
            await h.drive.dispose();
        }
    });

    it("reaches needs_recovery for a swept deposit through the construction restore", async () => {
        // The only writer of `recoverable` is `restoreAssetSwaps`, which has no
        // call site in this package, and the watcher cannot stand in for it:
        // `spendUpdate` writes only `cancelled` or `fulfilled`, and a sweep is
        // not a spend, so no contract event ever names one. Without this wiring
        // a swept deposit reports `open` forever — the case `RETIRABLE` exists
        // to keep watched.
        const funding = offerFunding();
        const record = offerRecord({ fundingTxid: funding.txid, swapPkScript: OFFER_SCRIPT });
        const repository = memoryRepository();
        await repository.saveSwapRecord(record);
        const contracts = fakeContracts([]);
        const { wallet } = fakeWallet({
            contracts,
            history: [{ type: "SENT", arkTxid: funding.txid, createdAt: 1_700_000_000_000 }],
        });
        const drive = createSwapDrive({
            wallet,
            operator: fakeOperator(),
            repository,
            corridors: fakeCorridors(),
            network: async () => "regtest",
            indexer: fakeIndexer({
                txs: [funding],
                vtxos: [offerDeposit(funding.txid, { isSwept: true })],
            }),
            contracts,
            now: () => BEFORE,
            pollIntervalMs: 10 * 60 * 1000,
        });
        await drive.ready;
        await drive.idle();

        expect(drive.swap("o1")?.outcome).toBe("needs_recovery");
        // Written through, not merely reported: the record is what a later
        // client and `recover()` both read.
        const stored = (await repository.getSwapRecord("o1")) as OfferSwapRecord;
        expect(stored.status).toBe("recoverable");
        // And the script stays watched — a swept deposit is still the trader's
        // money at it, which is what `RETIRABLE` excludes `recoverable` for.
        expect(contracts.watchStates).toEqual([]);
        await drive.dispose();
    });

    it("reads the fate of a deposit funded without a packet off its record's binding", async () => {
        const tx = new Transaction({ allowUnknownOutputs: true });
        tx.addInput({ txid: new Uint8Array(32).fill(7), index: 0 });
        tx.addOutput({ script: OFFER.swapPkScript, amount: 100_000n });
        const funding = { psbt: base64.encode(tx.toPSBT()), txid: tx.id };
        const fill = offerSpend({ txid: funding.txid, vout: 0 }, "fulfill");
        const record = offerRecord({
            offerHex: undefined,
            binding: recordOfferBinding(bindingFromOffer(OFFER, OPERATOR)),
            swapAddress: OFFER_ADDRESS,
            fundingTxid: funding.txid,
        });
        const spent = { isSpent: true, spentBy: fill.txid, arkTxId: fill.txid };
        const h = await build({
            mode: "readonly",
            records: [record],
            history: [{ type: "SENT", arkTxid: funding.txid, createdAt: 1_700_000_000_000 }],
            txs: [funding, fill],
            vtxos: [offerDeposit(funding.txid, spent)],
            contracts: fakeContracts([]),
        });

        expect(h.drive.swap(record.id)?.outcome).toBe("filled");
        const stored = (await h.repository.getSwapRecord(record.id)) as OfferSwapRecord;
        expect(stored.status).toBe("fulfilled");
        await h.drive.dispose();
    });

    it("re-reads a live offer's deposit rather than answering it once", async () => {
        // The scan's cursor answers each txid once, which is right when it is
        // REBUILDING records and wrong here: a deposit that reads `pending`
        // today can be swept tomorrow, and a txid marked answered is never
        // looked at again. So a still-live offer's funding txid is deliberately
        // left off the cursor.
        const funding = offerFunding();
        const record = offerRecord({ fundingTxid: funding.txid, swapPkScript: OFFER_SCRIPT });
        const repository = memoryRepository();
        await repository.saveSwapRecord(record);
        const contracts = fakeContracts([]);
        const { wallet } = fakeWallet({
            contracts,
            history: [{ type: "SENT", arkTxid: funding.txid, createdAt: 1_700_000_000_000 }],
        });
        const drive = createSwapDrive({
            wallet,
            operator: fakeOperator(),
            repository,
            corridors: fakeCorridors(),
            network: async () => "regtest",
            indexer: fakeIndexer({
                txs: [funding],
                vtxos: [offerDeposit(funding.txid)],
            }),
            contracts,
            now: () => BEFORE,
            pollIntervalMs: 10 * 60 * 1000,
        });
        await drive.ready;
        await drive.idle();

        expect(drive.swap("o1")?.outcome).toBe("open");
        expect(await repository.getScannedTxids()).toEqual(new Set());
        await drive.dispose();
    });

    it("reports a stored recoverable offer as needs_recovery", async () => {
        const record = offerRecord({ fundingTxid: "cc".repeat(32), status: "recoverable" });
        const h = await build({ records: [record] });
        expect(h.drive.swap("o1")?.outcome).toBe("needs_recovery");
        await h.drive.dispose();
    });

    it("reports an unfunded offer record as accepted", async () => {
        const h = await build({ records: [offerRecord()] });
        expect(h.drive.swap("o1")?.outcome).toBe("accepted");
        await h.drive.dispose();
    });

    /** The construction restore over a store that has never seen `funding`. */
    const restoreOver = async (
        records: OfferSwapRecord[],
        funding: { txid: string; psbt: string },
        deposit: FakeVtxo,
        repository: AssetSwapRepository = memoryRepository(),
        /** A batch round the wallet's history holds. */
        round?: string,
        spends: { txid: string; psbt: string }[] = [],
    ) => {
        for (const record of records) await repository.saveSwapRecord(record);
        const contracts = fakeContracts([]);
        const { wallet } = fakeWallet({
            contracts,
            history: [
                { type: "SENT", arkTxid: funding.txid, createdAt: 1_700_000_000_000 },
                ...(round === undefined
                    ? []
                    : [
                          {
                              type: "RECEIVED",
                              arkTxid: "",
                              commitmentTxid: round,
                              createdAt: 1_700_000_100_000,
                          },
                      ]),
            ],
        });
        const seen: SwapUpdate[] = [];
        const drive = createSwapDrive({
            wallet,
            operator: fakeOperator(),
            repository,
            corridors: fakeCorridors(),
            network: async () => "regtest",
            indexer: fakeIndexer({ txs: [funding, ...spends], vtxos: [deposit] }),
            contracts,
            now: () => BEFORE,
            pollIntervalMs: 10 * 60 * 1000,
        });
        drive.onUpdate((update) => seen.push(update));
        await drive.ready;
        await drive.idle();
        return { drive, repository, seen };
    };

    /** A v1 offer row, as a 0.0.x client left it. */
    const legacyOffer = (fundingTxid: string, over: Partial<AssetSwap> = {}): AssetSwap => ({
        id: "v1-offer",
        fromAsset: "btc",
        toAsset: "f1".repeat(34),
        fromAmount: "100000",
        toAmount: "5000",
        swapAddress: OFFER_ADDRESS,
        swapPkScript: OFFER_SCRIPT,
        offerHex: "00",
        fundingTxid,
        status: "pending",
        createdAt: 1_700_000_000_000,
        ...over,
    });

    it("adopts a live v1 offer whose deposit v1's restore marked scanned", async () => {
        const funding = offerFunding();
        const repository = memoryRepository();
        await repository.saveSwap(legacyOffer(funding.txid));
        await repository.markTxidsScanned([funding.txid]);
        const { drive } = await restoreOver([], funding, offerDeposit(funding.txid), repository);

        expect(await repository.getSwapRecord(funding.txid)).toMatchObject({
            family: "offer",
            status: "pending",
            fundingTxid: funding.txid,
        });
        expect(drive.swap(funding.txid)?.outcome).toBe("open");
        await drive.dispose();
    });

    it("adopts a swept v1 offer, so it can be recovered", async () => {
        const funding = offerFunding();
        const repository = memoryRepository();
        await repository.saveSwap(legacyOffer(funding.txid, { status: "recoverable" }));
        await repository.markTxidsScanned([funding.txid]);
        const { drive } = await restoreOver(
            [],
            funding,
            offerDeposit(funding.txid, { isSwept: true }),
            repository,
        );

        expect(drive.swap(funding.txid)?.outcome).toBe("needs_recovery");
        await drive.dispose();
    });

    it("re-reads a stored recoverable deposit on start, so a recovery made elsewhere lands", async () => {
        const funding = offerFunding();
        const repository = memoryRepository();
        await repository.saveSwapRecord(
            offerRecord({ id: funding.txid, fundingTxid: funding.txid, status: "recoverable" }),
        );
        await repository.markTxidsScanned([funding.txid]);
        const { drive } = await restoreOver(
            [],
            funding,
            offerDeposit(funding.txid, { isSwept: true, isSpent: true, settledBy: RECOVERY_ROUND }),
            repository,
            // The round paid the wallet, so its history has it.
            RECOVERY_ROUND,
        );

        expect(drive.swap(funding.txid)?.outcome).toBe("cancelled");
        expect(await repository.getSwapRecord(funding.txid)).toMatchObject({
            status: "cancelled",
            spentTxid: RECOVERY_ROUND,
        });
        await drive.dispose();
    });

    it("adopts a fulfilled v1 offer whose deposit v1's restore marked scanned", async () => {
        coverage.mockClear();
        const funding = offerFunding();
        const repository = memoryRepository();
        await repository.saveSwap(legacyOffer(funding.txid, { status: "fulfilled" }));
        await repository.markTxidsScanned([funding.txid]);
        const fill = offerSpend({ txid: funding.txid, vout: 0 }, "fulfill");
        const { drive } = await restoreOver(
            [],
            funding,
            offerDeposit(funding.txid, { isSpent: true, arkTxId: fill.txid }),
            repository,
            undefined,
            [fill],
        );

        expect(await repository.getSwapRecord(funding.txid)).toMatchObject({
            family: "offer",
            status: "fulfilled",
            spentTxid: fill.txid,
            market: { kind: "restored" },
        });
        expect(drive.swap(funding.txid)?.outcome).toBe("filled");
        expect(await repository.getScannedTxids()).toContain(funding.txid);
        expect(coverage).not.toHaveBeenCalled();
        await drive.dispose();
    });

    it("registers a rebuilt live offer's covenant", async () => {
        coverage.mockClear();
        const funding = offerFunding();
        const { drive } = await restoreOver([], funding, offerDeposit(funding.txid));

        expect(coverage).toHaveBeenCalledTimes(1);
        expect(coverage).toHaveBeenCalledWith(expect.anything(), [
            expect.objectContaining({ status: "pending", swapPkScript: OFFER_SCRIPT }),
        ]);
        await drive.dispose();
    });

    it("does not hold ready on the Program v0 offer row migration", async () => {
        migration.mockClear();
        let release = () => {};
        migration.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    release = () => resolve({ migrated: [], skipped: [] });
                }),
        );
        const { wallet } = fakeWallet();
        const drive = createSwapDrive({
            wallet,
            operator: fakeOperator(),
            repository: memoryRepository(),
            corridors: fakeCorridors(),
            network: async () => "regtest",
            indexer: fakeIndexer(),
            now: () => BEFORE,
        });
        await drive.ready;
        await vi.waitFor(() => expect(migration).toHaveBeenCalledTimes(1));
        release();
        await drive.dispose();
    });

    it("migrates Program v0 offer rows without a repository, never under readonly", async () => {
        for (const mode of ["auto", "readonly"] as const) {
            migration.mockClear();
            const { wallet } = fakeWallet();
            const drive = createSwapDrive({
                wallet,
                operator: fakeOperator(),
                corridors: fakeCorridors(),
                network: async () => "regtest",
                indexer: fakeIndexer(),
                mode,
                now: () => BEFORE,
            });
            await drive.ready;
            await drive.idle();
            expect(migration).toHaveBeenCalledTimes(mode === "auto" ? 1 : 0);
            await drive.dispose();
        }
    });

    it("registers an adopted swept v1 offer's covenant", async () => {
        coverage.mockClear();
        const funding = offerFunding();
        const repository = memoryRepository();
        await repository.saveSwap(legacyOffer(funding.txid, { status: "recoverable" }));
        await repository.markTxidsScanned([funding.txid]);
        const { drive } = await restoreOver(
            [],
            funding,
            offerDeposit(funding.txid, { isSwept: true }),
            repository,
        );

        expect(coverage).toHaveBeenCalledWith(expect.anything(), [
            expect.objectContaining({ status: "recoverable" }),
        ]);
        await drive.dispose();
    });

    it("restores the record even when registration fails", async () => {
        coverage.mockClear();
        coverage.mockRejectedValueOnce(new Error("arkd unreachable"));
        const funding = offerFunding();
        const { drive, repository } = await restoreOver([], funding, offerDeposit(funding.txid));

        expect(await repository.getSwapRecord(funding.txid)).toMatchObject({ status: "pending" });
        expect(drive.swap(funding.txid)?.outcome).toBe("open");
        await drive.dispose();
    });

    it("registers nothing in readonly mode", async () => {
        coverage.mockClear();
        const funding = offerFunding();
        const h = await build({
            mode: "readonly",
            history: [{ type: "SENT", arkTxid: funding.txid, createdAt: 1_700_000_000_000 }],
            txs: [funding],
            vtxos: [offerDeposit(funding.txid)],
            contracts: fakeContracts([]),
        });

        expect(await h.repository.getSwapRecord(funding.txid)).toBeDefined();
        expect(coverage).not.toHaveBeenCalled();
        await h.drive.dispose();
    });

    it("adopts every funded v1 offer, never an HTLC row or an unfunded offer", async () => {
        const repository = memoryRepository();
        await repository.saveSwap(legacyOffer("aa".repeat(32)));
        await repository.saveSwap(
            legacyOffer("dd".repeat(32), { id: "v1-filled", status: "fulfilled" }),
        );
        const { offerHex: _, ...htlc } = legacyOffer("bb".repeat(32), { id: "v1-htlc" });
        await repository.saveSwap(htlc as AssetSwap);
        const { fundingTxid: __, ...unfunded } = legacyOffer("cc".repeat(32), {
            id: "v1-unfunded",
        });
        await repository.saveSwap(unfunded as AssetSwap);

        expect(await legacyOfferDepositsToAdopt(repository)).toEqual(
            new Set(["aa".repeat(32), "dd".repeat(32)]),
        );
    });

    it("skips a v1 offer a v2 record already adopted", async () => {
        const repository = memoryRepository();
        await repository.saveSwap(legacyOffer("aa".repeat(32), { status: "fulfilled" }));
        await repository.saveSwapRecord(
            offerRecord({ id: "x", fundingTxid: "aa".repeat(32), status: "fulfilled" }),
        );

        expect(await legacyOfferDepositsToAdopt(repository)).toEqual(new Set());
    });

    it("reopens nothing, without failing, when the v1 swaps store cannot be read", async () => {
        const repository = memoryRepository();
        await repository.saveSwap(legacyOffer("aa".repeat(32)));
        repository.getAssetSwapsPage = () => Promise.reject(new Error("v1 store unreadable"));

        expect(await legacyOfferDepositsToAdopt(repository)).toEqual(new Set());
    });

    it("rebuilds a record for a deposit no record claims", async () => {
        const funding = offerFunding();
        const { drive, repository, seen } = await restoreOver(
            [],
            funding,
            offerDeposit(funding.txid),
        );

        const stored = (await repository.getSwapRecord(funding.txid)) as OfferSwapRecord;
        expect(stored).toMatchObject({
            id: funding.txid,
            family: "offer",
            status: "pending",
            fundingTxid: funding.txid,
            swapPkScript: OFFER_SCRIPT,
            swapAddress: OFFER_ADDRESS,
            give: { asset: "arkade:regtest/slip44:1", amount: "100000" },
            take: { asset: `arkade:regtest/asset:${"f1".repeat(34)}`, amount: "5000" },
            market: { kind: "restored", backend: "feed" },
            createdAt: 1_700_000_000,
        });
        // live: replayed, and left off the cursor
        expect(drive.swap(funding.txid)?.outcome).toBe("open");
        expect(seen.map((u) => quoteIdOfSwapId(u.swap.id))).toContain(funding.txid);
        expect(await repository.getScannedTxids()).toEqual(new Set());
        await drive.dispose();
    });

    it("answers a rebuilt deposit once it has nothing left to move", async () => {
        const funding = offerFunding();
        const { drive, repository } = await restoreOver(
            [],
            funding,
            offerDeposit(funding.txid, { isSwept: true }),
        );
        expect(drive.swap(funding.txid)?.outcome).toBe("needs_recovery");
        expect(await repository.getScannedTxids()).toEqual(new Set([funding.txid]));
        await drive.dispose();
    });

    it("stamps a funded record that never got its txid instead of rebuilding it beside it", async () => {
        const funding = offerFunding();
        const { drive, repository } = await restoreOver(
            [offerRecord({ swapPkScript: OFFER_SCRIPT })],
            funding,
            offerDeposit(funding.txid),
        );

        const stored = (await repository.getSwapRecord("o1")) as OfferSwapRecord;
        expect(stored.fundingTxid).toBe(funding.txid);
        expect(await repository.getSwapRecord(funding.txid)).toBeUndefined();
        expect(await collectSwapRecords(repository)).toHaveLength(1);
        expect(drive.swap("o1")?.outcome).toBe("open");
        await drive.dispose();
    });

    it("leaves an unsent record unstamped and rebuilds the deposit beside it", async () => {
        const funding = offerFunding();
        const { drive, repository } = await restoreOver(
            [offerRecord({ swapPkScript: OFFER_SCRIPT, fundingSend: "unsent" })],
            funding,
            offerDeposit(funding.txid),
        );

        const stored = (await repository.getSwapRecord("o1")) as OfferSwapRecord;
        expect(stored.fundingTxid).toBeUndefined();
        expect(await repository.getSwapRecord(funding.txid)).toBeDefined();
        await drive.dispose();
    });

    it("writes pending over a stored cancelling when the deposit is still unspent", async () => {
        const funding = offerFunding();
        const { drive, repository } = await restoreOver(
            [
                offerRecord({
                    fundingTxid: funding.txid,
                    swapPkScript: OFFER_SCRIPT,
                    status: "cancelling",
                }),
            ],
            funding,
            offerDeposit(funding.txid),
        );
        expect((await repository.getSwapRecord("o1")) as OfferSwapRecord).toMatchObject({
            status: "pending",
        });
        expect(drive.swap("o1")?.outcome).toBe("open");
        await drive.dispose();
    });
});

describe("recover()", () => {
    it("refuses a lockup still inside its refund window", async () => {
        // Refused up front rather than handed to a round that would drop it —
        // `recoverVtxos` settles EVERY recoverable output at once with no CLTV
        // awareness, so an early attempt can fail unrelated outputs too.
        const record = signable({ fundingTxid: "aa".repeat(32) });
        const h = await build({ records: [record], vtxos: unspent() });
        await expect(h.drive.recover("q1")).rejects.toMatchObject({
            reason: "refund-window-open",
        });
        expect(h.recoveries).toEqual([]);
        await h.drive.dispose();
    });

    it("refuses a swap with nothing swept", async () => {
        // Two of the three `needs_recovery` sources are `needs_counterparty`,
        // which has nothing to recover: the money is at the lockup and the
        // counterparty's move is what ends the swap.
        const record = signable({ fundingTxid: "aa".repeat(32) });
        const h = await build({
            records: [record],
            now: AFTER + REFUND_MTP_LAG_SECONDS,
            vtxos: unspent(),
            funded: funded(),
        });
        await expect(h.drive.recover("q1")).rejects.toMatchObject({ reason: "nothing-swept" });
        expect(h.recoveries).toEqual([]);
        await h.drive.dispose();
    });

    it("re-reads the named lockup rather than reading a settlement txid as success", async () => {
        const record = signable({ fundingTxid: "aa".repeat(32) });
        const h = await build({
            records: [record],
            now: AFTER + REFUND_MTP_LAG_SECONDS,
            vtxos: unspent(),
            // Still swept after the round: the batch is capped and its overflow
            // deferred to the next cycle, so a txid says nothing about THIS
            // swap's outputs.
            funded: funded({ recoverable: true }),
        });
        const result = await h.drive.recover("q1");
        expect(h.recoveries).toHaveLength(1);
        expect(result.txid).toEqual(expect.any(String));
        expect(result.recovered).toBe(false);
        await h.drive.dispose();
    });

    it("refuses when the wallet exposes no VTXO manager", async () => {
        const record = signable({ fundingTxid: "aa".repeat(32) });
        const h = await build({
            records: [record],
            now: AFTER + REFUND_MTP_LAG_SECONDS,
            vtxos: unspent(),
            funded: funded({ recoverable: true }),
            noVtxoManager: true,
        });
        await expect(h.drive.recover("q1")).rejects.toMatchObject({
            reason: "no-recovery-support",
        });
        await h.drive.dispose();
    });

    it("refuses an id it holds no record for", async () => {
        const h = await build();
        await expect(h.drive.recover("nope")).rejects.toMatchObject({ reason: "unknown-swap" });
        await h.drive.dispose();
    });

    it("registers the offer's covenant before the round, so the round can see the deposit", async () => {
        // A record rebuilt from history (or adopted from v1) never registered its contract, and
        // `recoverVtxos` reads only what the contract manager holds.
        const funding = offerFunding();
        const h = await build({
            history: [{ type: "SENT", arkTxid: funding.txid, createdAt: 1_700_000_000_000 }],
            vtxos: [offerDeposit(funding.txid, { isSwept: true })],
            txs: [funding],
            contracts: fakeContracts([]),
        });
        let roundsAtRegistration = -1;
        coverage.mockImplementationOnce(async () => {
            roundsAtRegistration = h.recoveries.length;
        });

        await h.drive.recover(funding.txid);

        expect(roundsAtRegistration).toBe(0);
        expect(h.recoveries).toHaveLength(1);
        const record = await h.repository.getSwapRecord(funding.txid);
        expect(coverage).toHaveBeenLastCalledWith(expect.anything(), [
            expect.objectContaining({
                status: "recoverable",
                swapPkScript: record?.family === "offer" ? record.swapPkScript : undefined,
                offerHex: record?.family === "offer" ? record.offerHex : undefined,
            }),
        ]);
        await h.drive.dispose();
    });

    it("runs no round when the covenant cannot be registered", async () => {
        const funding = offerFunding();
        const h = await build({
            history: [{ type: "SENT", arkTxid: funding.txid, createdAt: 1_700_000_000_000 }],
            vtxos: [offerDeposit(funding.txid, { isSwept: true })],
            txs: [funding],
            contracts: fakeContracts([]),
        });
        coverage.mockRejectedValueOnce(new Error("operator unreachable"));

        await expect(h.drive.recover(funding.txid)).rejects.toThrow("operator unreachable");
        expect(h.recoveries).toEqual([]);
        expect(h.drive.swap(funding.txid)?.outcome).toBe("needs_recovery");
        await h.drive.dispose();
    });

    it("re-answers a recovered offer deposit the cursor had already answered", async () => {
        const funding = offerFunding();
        const vtxos = [offerDeposit(funding.txid, { isSwept: true })];
        const txs = [funding];
        const h = await build({
            history: [{ type: "SENT", arkTxid: funding.txid, createdAt: 1_700_000_000_000 }],
            vtxos,
            txs,
            contracts: fakeContracts([]),
        });
        expect(h.drive.swap(funding.txid)?.outcome).toBe("needs_recovery");
        expect(await h.repository.getScannedTxids()).toEqual(new Set([funding.txid]));

        // What arkd writes for a swept output settled in a round: no forfeit, so no
        // `spentBy`, and `isSwept` stays set. The round is `recoverVtxos()`'s return.
        vtxos[0] = offerDeposit(funding.txid, {
            isSwept: true,
            isSpent: true,
            settledBy: RECOVERY_ROUND,
        });

        const result = await h.drive.recover(funding.txid);
        expect(result).toMatchObject({ recovered: true, txid: RECOVERY_ROUND });
        expect(h.drive.swap(funding.txid)?.outcome).toBe("cancelled");
        expect(await h.repository.getSwapRecord(funding.txid)).toMatchObject({
            status: "cancelled",
            spentTxid: RECOVERY_ROUND,
        });
        await h.drive.dispose();
    });

    it("still classifies a swept deposit spent through a covenant leaf", async () => {
        const funding = offerFunding();
        const spend = offerSpend({ txid: funding.txid, vout: 0 });
        const vtxos = [offerDeposit(funding.txid, { isSwept: true })];
        const txs = [funding];
        const h = await build({
            history: [{ type: "SENT", arkTxid: funding.txid, createdAt: 1_700_000_000_000 }],
            vtxos,
            txs,
            contracts: fakeContracts([]),
        });
        txs.push(spend);
        vtxos[0] = offerDeposit(funding.txid, {
            isSwept: true,
            isSpent: true,
            spentBy: spend.txid,
        });

        const result = await h.drive.recover(funding.txid);
        expect(result.recovered).toBe(true);
        expect(h.drive.swap(funding.txid)?.outcome).toBe("cancelled");
        await h.drive.dispose();
    });

    it("reports recovered: false while the indexer has not caught up on the round", async () => {
        const funding = offerFunding();
        const h = await build({
            history: [{ type: "SENT", arkTxid: funding.txid, createdAt: 1_700_000_000_000 }],
            vtxos: [offerDeposit(funding.txid, { isSwept: true })],
            txs: [funding],
            contracts: fakeContracts([]),
        });

        const result = await h.drive.recover(funding.txid);
        expect(result.recovered).toBe(false);
        expect(h.recoveries).toHaveLength(1);
        expect(h.drive.swap(funding.txid)?.outcome).toBe("needs_recovery");
        await h.drive.dispose();
    });

    it("answers a retry from the chain once the lagging round lands, running no second round", async () => {
        const funding = offerFunding();
        const vtxos = [offerDeposit(funding.txid, { isSwept: true })];
        const h = await build({
            history: [{ type: "SENT", arkTxid: funding.txid, createdAt: 1_700_000_000_000 }],
            vtxos,
            txs: [funding],
            contracts: fakeContracts([]),
        });
        expect((await h.drive.recover(funding.txid)).recovered).toBe(false);

        // The indexer catches up: a second round would find nothing and throw.
        vtxos[0] = offerDeposit(funding.txid, {
            isSwept: true,
            isSpent: true,
            settledBy: RECOVERY_ROUND,
        });
        const retry = await h.drive.recover(funding.txid);

        expect(retry.recovered).toBe(true);
        expect(retry.txid).toBeUndefined();
        expect(h.recoveries).toHaveLength(1);
        expect(h.drive.swap(funding.txid)?.outcome).toBe("cancelled");
        await h.drive.dispose();
    });

    it("reports a round whose re-read failed as not yet recovered, rather than throwing", async () => {
        const funding = offerFunding();
        let failIndexer = () => {};
        const h = await build({
            history: [{ type: "SENT", arkTxid: funding.txid, createdAt: 1_700_000_000_000 }],
            vtxos: [offerDeposit(funding.txid, { isSwept: true })],
            txs: [funding],
            contracts: fakeContracts([]),
            recover: async () => {
                failIndexer();
                return RECOVERY_ROUND;
            },
        });
        failIndexer = h.failIndexer;

        const result = await h.drive.recover(funding.txid);

        expect(result).toMatchObject({ recovered: false, txid: RECOVERY_ROUND });
        expect(h.drive.swap(funding.txid)?.outcome).toBe("needs_recovery");
        await h.drive.dispose();
    });

    it("leaves a deposit some other round settled unresolved, rather than guessing", async () => {
        const funding = offerFunding();
        const vtxos = [offerDeposit(funding.txid, { isSwept: true })];
        const h = await build({
            history: [{ type: "SENT", arkTxid: funding.txid, createdAt: 1_700_000_000_000 }],
            vtxos,
            txs: [funding],
            contracts: fakeContracts([]),
        });
        vtxos[0] = offerDeposit(funding.txid, {
            isSwept: true,
            isSpent: true,
            settledBy: "f0".repeat(32),
        });

        const result = await h.drive.recover(funding.txid);
        expect(result.recovered).toBe(false);
        expect(h.drive.swap(funding.txid)?.outcome).toBe("needs_recovery");
        await h.drive.dispose();
    });
});

describe("the refusal that is permanent", () => {
    it("blocks rather than grinding when no local refund is possible", async () => {
        // `RefundNotLocallyPossibleError` is the only throw the manager reads as
        // permanent. It has to survive the bridge: a record whose descriptor
        // this wallet cannot derive is a capability it does not have, not a
        // failure to retry for the rest of the window.
        const record = corridorRecord({
            fundingTxid: "aa".repeat(32),
            profile: { signer: {}, hashlock: { paymentHash: hex.encode(new Uint8Array(32)) } },
        });
        const h = await build({
            records: [record],
            now: AFTER,
            vtxos: unspent(),
            funded: funded(),
        });
        const swap = h.drive.swap("q1");
        expect(swap?.outcome).toBe("needs_recovery");
        // The reason is the STORAGE error's own, not "no local refund is
        // possible": `rfqSignerOf` returns `undefined` for an absent signer and
        // THROWS for a corrupt one, and collapsing the two would report a
        // storage bug as a capability this wallet does not have.
        expect(swap?.blockedReason).toContain("signingDescriptor");
        expect(swap?.blockedReason).not.toContain("no local refund");
        // Not one of the three configuration refusals: this one is about the
        // record, so even a readonly client would report it.
        expect(RFQ_CONFIGURATION_REFUSALS).not.toContain(swap?.blockedReason);
        expect(new RefundNotLocallyPossibleError("no-secrets", "x").reason).toBe("no-secrets");
        await h.drive.dispose();
    });
});

describe("the drive's own record write", () => {
    it("does not let a swap past REFUND_LOCKTIME regress the record's origin half", async () => {
        const record = signable({ fundingTxid: "aa".repeat(32) });
        const h = await build({
            records: [record],
            now: AFTER,
            vtxos: unspent(),
            funded: [],
        });
        const stored = (await h.repository.getSwapRecord("q1")) as CorridorSwapRecord;
        expect(stored.fundingTxid).toBe("aa".repeat(32));
        expect(stored.refundLocktime).toBe(REFUND_LOCKTIME);
        expect(stored.lockupPkScript).toBe(hex.encode(SEND_LOCKUP.pkScript));
        await h.drive.dispose();
    });
});

describe("the settlement receipt", () => {
    it("corrects a stored refunded send whose lockup reads claimed", async () => {
        const spend = claimSpend();
        const h = await build({
            records: [settleable({ fundingTxid: "aa".repeat(32), state: "refunded" })],
            vtxos: [{ ...LOCKUP_OUTPOINT, spentBy: spend.txid }],
            txs: [spend],
        });

        const stored = (await h.repository.getSwapRecord("q1")) as CorridorSwapRecord;
        expect(stored.state).toBe("settled");
        expect(stored.settlementPreimageHex).toBe(hex.encode(PREIMAGE));
        expect(h.drive.swap("q1")?.outcome).toBe("paid");
        expect(h.outcomes("q1")).toEqual(["refunded", "paid"]);
        await h.drive.dispose();
    });

    it("does not hold ready on the refunded send re-read", async () => {
        let release!: () => void;
        const spend = claimSpend();
        const h = await build({
            records: [settleable({ fundingTxid: "aa".repeat(32), state: "refunded" })],
            vtxos: [{ ...LOCKUP_OUTPOINT, spentBy: spend.txid }],
            txs: [spend],
            indexerGate: new Promise((resolve) => {
                release = resolve;
            }),
            ready: false,
        });

        await h.drive.ready;
        expect(h.drive.swap("q1")?.outcome).toBe("refunded");

        release();
        await h.drive.idle();
        expect(h.outcomes("q1")).toEqual(["refunded", "paid"]);
        await h.drive.dispose();
    });

    it("registers a newly accepted swap while the re-read is held", async () => {
        let release!: () => void;
        const h = await build({
            records: [settleable({ fundingTxid: "aa".repeat(32), state: "refunded" })],
            vtxos: unspent(),
            indexerGate: new Promise((resolve) => {
                release = resolve;
            }),
            ready: false,
        });
        await h.drive.ready;
        await vi.waitFor(() => expect(h.vtxoCalls()).toBe(1));

        const record = signable({ id: "q2", rfqId: "rfq-2", fundingTxid: "bb".repeat(32) });
        await h.repository.saveSwapRecord(record);
        h.drive.adopt(record);

        // The new swap's first poll reaches the indexer before the re-read returns.
        await vi.waitFor(() => expect(h.vtxoCalls()).toBe(2));
        release();
        await h.drive.dispose();
    });

    it("does not hold dispose on a hung re-read, and writes nothing after it", async () => {
        let release!: () => void;
        const spend = claimSpend();
        const record = settleable({ fundingTxid: "aa".repeat(32), state: "refunded" });
        const h = await build({
            records: [record],
            vtxos: [{ ...LOCKUP_OUTPOINT, spentBy: spend.txid }],
            txs: [spend],
            indexerGate: new Promise((resolve) => {
                release = resolve;
            }),
            ready: false,
        });
        await h.drive.ready;
        await vi.waitFor(() => expect(h.vtxoCalls()).toBe(1));

        await h.drive.dispose();
        release();
        await new Promise((resolve) => setTimeout(resolve, 10));

        expect(await h.repository.getSwapRecord("q1")).toEqual(record);
    });

    it("leaves a stored refunded send alone when its lockup does not read claimed", async () => {
        const record = settleable({ fundingTxid: "aa".repeat(32), state: "refunded" });
        const h = await build({ records: [record], vtxos: unspent() });

        expect(await h.repository.getSwapRecord("q1")).toEqual(record);
        expect(h.outcomes("q1")).toEqual(["refunded"]);
        await h.drive.dispose();
    });

    it("stamps the preimage that settled a send onto the stored record", async () => {
        // Driven, not seeded: the receipt is learned from the witness the fate
        // read verifies, and only the real pass exercises the path from that
        // verdict through `save` to the repository.
        const spend = claimSpend();
        const h = await build({
            records: [settleable({ fundingTxid: "aa".repeat(32) })],
            vtxos: [{ ...LOCKUP_OUTPOINT, spentBy: spend.txid }],
            txs: [spend],
        });

        const stored = (await h.repository.getSwapRecord("q1")) as CorridorSwapRecord;
        expect(stored.state).toBe("settled");
        expect(stored.settlementPreimageHex).toBe(hex.encode(PREIMAGE));
        await h.drive.dispose();
    });

    it("answers a restarted client's receipt off storage, reading no indexer", async () => {
        const spend = claimSpend();
        const first = await build({
            records: [settleable({ fundingTxid: "aa".repeat(32) })],
            vtxos: [{ ...LOCKUP_OUTPOINT, spentBy: spend.txid }],
            txs: [spend],
        });
        const settled = (await first.repository.getSwapRecord("q1")) as CorridorSwapRecord;
        await first.drive.dispose();

        // Through JSON, so no object the first drive still holds can be what
        // the second one reads the receipt off.
        const repository = memoryRepository();
        await repository.saveSwapRecord(JSON.parse(JSON.stringify(settled)) as CorridorSwapRecord);
        const contracts = fakeContracts([SEND_LOCKUP]);
        const { wallet } = fakeWallet({ contracts, identity: SENDER });
        const unreachable = () => {
            throw new Error("the restart read the indexer");
        };
        const getVtxos = vi.fn(unreachable);
        const getVirtualTxs = vi.fn(unreachable);
        const drive = createSwapDrive({
            wallet,
            operator: fakeOperator(),
            repository,
            corridors: fakeCorridors(),
            network: async () => "regtest",
            indexer: { getVtxos, getVirtualTxs } as never,
            contracts,
            now: () => BEFORE,
            pollIntervalMs: 10 * 60 * 1000,
        });
        await drive.ready;
        await drive.idle();

        const restored = (await repository.getSwapRecord("q1")) as CorridorSwapRecord;
        expect(restored.settlementPreimageHex).toBe(hex.encode(PREIMAGE));
        expect(drive.swap("q1")?.outcome).toBe("paid");
        // The whole point of storing it: a settled swap needs no network at
        // all, so a restart neither re-reads the lockup nor re-fetches the
        // witness to hand back the proof.
        expect(getVtxos).not.toHaveBeenCalled();
        expect(getVirtualTxs).not.toHaveBeenCalled();
        await drive.dispose();
    });
});

it("reads proven unsent funding under readonly without changing coverage", async () => {
    const record = signable({
        state: "failed",
        fundingNotSubmitted: { reason: "send_deadline", validUntil: REFUND_LOCKTIME },
    });
    const contracts = fakeContracts([SEND_LOCKUP]);
    const h = await build({ records: [record], mode: "readonly", contracts });
    expect(h.drive.swap("q1")?.outcome).toBe("cancelled");
    expect(contracts.watchStates).toEqual([]);
    expect(await h.repository.getSwapRecord("q1")).toEqual(record);
    await h.drive.dispose();
});

it("deduplicates restored unsent scripts while reading fresh records inside retirement", async () => {
    const first = signable({
        state: "failed",
        fundingNotSubmitted: { reason: "send_deadline", validUntil: REFUND_LOCKTIME },
    });
    const second = { ...first, id: "q2", rfqId: "rfq2" };
    const contracts = fakeContracts([SEND_LOCKUP]);
    const repository = memoryRepository();
    await repository.saveSwapRecord(first);
    await repository.saveSwapRecord(second);
    await promoteOfferContract(contracts, first.lockupPkScript, Date.now(), {
        coverageId: first.id,
    });
    contracts.watchStates.length = 0;
    const scan = vi.spyOn(repository, "getSwapRecordsPage");
    const h = await build({ repository, contracts });
    expect(h.drive.swap("q1")?.outcome).toBe("cancelled");
    expect(h.drive.swap("q2")?.outcome).toBe("cancelled");
    expect(contracts.watchStates.filter(([, state]) => state === "retained")).toHaveLength(1);
    expect(scan).toHaveBeenCalledTimes(3);
    await h.drive.dispose();
});
