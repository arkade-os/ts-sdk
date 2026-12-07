/**
 * Unified Bitcoin quotes reserve the claim fee before funding. The wallet
 * also restores and claims already funded two-leaf Bitcoin swaps.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hex } from "@scure/base";
import type { DiscoveredMarket } from "@arkade-os/solver-discovery";
import { sha256 } from "@noble/hashes/sha2.js";
import {
    SingleKey,
    UNIFIED_ONCHAIN_CLAIM_TEMPLATE_ID,
    type ExecutorProvider,
} from "@arkade-os/sdk";
import { createSwapClient } from "../../src/client/client";
import { createSwapDrive } from "../../src/client/drive";
import { offlineClaimExecutor } from "../../src/client/offlineClaim";
import { ONCHAIN_CLAIM_FEE_RATE_SATVB, resolveCorridorDeps } from "../../src/client/corridors/deps";
import {
    ONCHAIN_CLAIM_VSIZE,
    ONCHAIN_DUST_SATS,
    buildHtlcClaim,
    onchainHtlcScript,
} from "../../src/onchainHtlc";
import { UNIFIED_HTLC_V1 } from "../../src/rfq-contract";
import { RFQ_CONFIGURATION_REFUSAL } from "../../src/swapManager";
import {
    BITCOIN_PAYOUT_ADDRESS,
    EMULATOR_PUBKEY_HEX,
    clockAt,
    feedServing,
    hdWallet,
    lightningCard,
    onchainCard,
    solverFor,
    solverTransport,
    spotCard,
    stubFeeEstimate,
} from "./fixtures";
import {
    BEFORE,
    LOCKUP_OUTPOINT,
    REFUND_LOCKTIME,
    SEND_LOCKUP,
    claimSpend,
    corridorRecord,
    fakeContracts,
    fakeCorridors,
    fakeIndexer,
    fakeOperator,
    fakeWallet,
    memoryRepository,
} from "./driveFixtures";
import { corridorBaseFor } from "./corridors/fixtures";

const NOW = 1_700_000_000;
const CLOCK = clockAt(NOW);

const setup = async (
    over: {
        corridors?: Parameters<typeof createSwapClient>[0]["corridors"];
        answer?: Parameters<typeof solverTransport>[0];
        onchain?: DiscoveredMarket;
        claimFeeCap?: bigint;
    } = {},
) => {
    const wallet = await hdWallet();
    const transport = solverTransport(over.answer ?? solverFor(CLOCK));
    const feed = feedServing();
    const client = createSwapClient({
        wallet,
        discovery: { snapshot: [lightningCard, over.onchain ?? onchainCard, spotCard] },
        emulatorPubkey: EMULATOR_PUBKEY_HEX,
        transportFor: () => transport,
        fetchImpl: feed.fetch,
        ...(over.corridors === undefined ? {} : { corridors: over.corridors }),
        ...(over.claimFeeCap === undefined
            ? {}
            : { policy: { rfq: { onchainHtlcMaxNetworkFeeSat: over.claimFeeCap } } }),
    });
    return { client, transport, wallet };
};

beforeEach(() => {
    stubFeeEstimate();
    vi.useFakeTimers();
    vi.setSystemTime(NOW * 1000);
});

afterEach(() => {
    vi.useRealTimers();
});

describe("the recipient-exact take leg", () => {
    it("asks the solver for the amount plus the claim the recipient will pay", async () => {
        const { client, transport } = await setup();
        const quote = await client.quote({
            to: BITCOIN_PAYOUT_ADDRESS,
            amount: 99_000n,
            amountOn: "take",
        });

        expect(transport.sent[0]).toMatchObject({
            amount: "99369",
            amount_side: "to",
            contract_versions: [UNIFIED_HTLC_V1],
            profile: { max_network_fee: "369" },
        });
        expect(quote.take.amount).toBe(99_000n);
        expect(quote.fee.amount).toBe(quote.give.amount - quote.take.amount);
        expect(quote.fee.amount).toBe(1_000n);
        expect(quote.give.amount).toBe(100_000n);
    });

    it("prices the same gross-up off a BIP21 destination pin", async () => {
        const { client } = await setup();
        const quote = await client.quote({
            to: `bitcoin:${BITCOIN_PAYOUT_ADDRESS}?amount=0.00099`,
        });
        expect(quote.take.amount).toBe(99_000n);
        expect(quote.fee.amount).toBe(1_000n);
    });

    it.each([
        [100, 1_107n],
        [420, 1_260n],
    ] as const)("applies the fee rate with a configured size of %i vB", async (claimVsize, fee) => {
        const { client, transport } = await setup({
            corridors: { onchain: { claimFeeRateSatVb: 3, claimVsize } },
        });
        const quote = await client.quote({
            to: BITCOIN_PAYOUT_ADDRESS,
            amount: 98_000n,
            amountOn: "take",
        });
        expect(transport.sent[0]).toMatchObject({
            amount: String(98_000n + fee),
            amount_side: "to",
            profile: { max_network_fee: String(fee) },
        });
        expect(quote.take.amount).toBe(98_000n);
        expect(quote.fee.amount).toBe(quote.give.amount - quote.take.amount);
    });

    it("requires a fee budget when the corridor has no fee rate", async () => {
        const { client, transport } = await setup({
            corridors: { onchain: { claimFeeRateSatVb: null } },
        });
        await expect(
            client.quote({ to: BITCOIN_PAYOUT_ADDRESS, amount: 99_000n, amountOn: "take" }),
        ).rejects.toThrow(/claim fee|onchainHtlcMaxNetworkFeeSat/i);
        expect(transport.sent).toHaveLength(0);
    });

    it("uses an explicit fee budget without a configured fee rate", async () => {
        const { client, transport } = await setup({
            corridors: { onchain: { claimFeeRateSatVb: null } },
            claimFeeCap: 500n,
        });
        const quote = await client.quote({
            to: BITCOIN_PAYOUT_ADDRESS,
            amount: 99_000n,
            amountOn: "take",
        });
        expect(transport.sent[0]).toMatchObject({
            amount: "99500",
            amount_side: "to",
            profile: { max_network_fee: "500" },
        });
        expect(quote.take.amount).toBe(99_000n);
    });

    it("keeps the give pin fixed and reports the net payout", async () => {
        const { client, transport } = await setup();
        const quote = await client.quote({
            to: BITCOIN_PAYOUT_ADDRESS,
            amount: 100_000n,
            amountOn: "give",
        });
        expect(transport.sent[0]).toMatchObject({ amount: "100000", amount_side: "from" });
        expect(quote.give.amount).toBe(100_000n);
        expect(quote.take.amount).toBe(98_631n);
        expect(quote.fee.amount).toBe(1_369n);
    });
});

describe("the dust floor", () => {
    it("refuses a payout the claim could not build, before anything is funded", async () => {
        // The card's own minimum (1000 sats) sits above the dust floor, so the
        // stock card refuses a 200 sat take as an unserved route long before
        // the claim is priced. Drop the minimum so the FLOOR is what answers.
        const { client, transport } = await setup({
            onchain: { ...onchainCard, min_base_amount: "1", min_quote_amount: "1" },
        });
        // The recipient is left with 200 sats after the claim fee.
        const error = await client
            .quote({ to: BITCOIN_PAYOUT_ADDRESS, amount: 200n, amountOn: "take" })
            .catch((e) => e);
        expect(error).toBeInstanceOf(Error);
        expect(String(error)).toMatch(/dust limit/);
        expect(String(error)).toMatch(String(ONCHAIN_DUST_SATS));
        // The refusal is after the round trip — it is the SOLVER's take leg
        // that fails the floor — and before any funding exists.
        expect(transport.sent).toHaveLength(1);
        expect(200n).toBeLessThan(ONCHAIN_DUST_SATS);
    });
});

describe("the fee-rate dep itself", () => {
    it("defaults to the network's floor, and the override wins", () => {
        expect(resolveCorridorDeps("onchain", undefined, corridorBaseFor("regtest"))).toMatchObject(
            { claimFeeRateSatVb: ONCHAIN_CLAIM_FEE_RATE_SATVB.regtest },
        );
        expect(
            resolveCorridorDeps(
                "onchain",
                { onchain: { claimFeeRateSatVb: 7 } },
                corridorBaseFor("regtest"),
            ).claimFeeRateSatVb,
        ).toBe(7);
        // The vsize estimate defaults too, and feeds nothing but the
        // gross-up — the claim build measures its own transaction.
        expect(
            resolveCorridorDeps("onchain", undefined, corridorBaseFor("regtest")).claimVsize,
        ).toBe(ONCHAIN_CLAIM_VSIZE);
    });

    it("reads the fee rate overridden to nothing as no default — manual mode, not a refusal", () => {
        // The fee policy's `null` breaks the override matrix's rule on
        // purpose: disabling a default is not disabling a dep, and a corridor
        // that refuses to resolve here could not quote at all, which is the
        // opposite of manual mode.
        const deps = resolveCorridorDeps(
            "onchain",
            { onchain: { claimFeeRateSatVb: null } },
            corridorBaseFor("regtest"),
        );
        expect(deps.claimFeeRateSatVb).toBeUndefined();
        expect(deps.chain).toBeDefined();
    });
});

// ── The default claim, end-to-end at the drive ──────────────────────────────

/** A wallet whose identity key is the HTLC's payout key — SENDER's. */
const SENDER = SingleKey.fromRandomBytes();
/** P, and the only hash of it the record needs. */
const PREIMAGE = new Uint8Array(32).fill(11);
const CLAIM_PAYMENT_HASH = hex.encode(sha256(PREIMAGE));
const realNow = (): number => Math.floor(Date.now() / 1000);
/**
 * The HTLC's refund deadline: past the drive's fake clock AND past the
 * claim's own wall-clock margin, so both `nextOnchainAction` and
 * `claimOnchainFill` agree the window is open. The Arkade lockup's own
 * REFUND_LOCKTIME + 200h keeps the protocol's timelock order as well.
 */
const HTLC_LOCKTIME = REFUND_LOCKTIME + 200 * 3600;

/**
 * The record `accept()` would have written for an `arkade -> onchain` swap
 * whose claim key is SENDER's: a real HTLC (the restore rebuilds and
 * address-checks it, so a fixture-shaped one is not an option), the claim
 * secret carried stored, and the payout script the quote pinned.
 */
const onchainSendRecord = async () => {
    const payoutPubkey = await SENDER.xOnlyPublicKey();
    const solverRefundKey = await SingleKey.fromRandomBytes().xOnlyPublicKey();
    const htlc = onchainHtlcScript(
        {
            paymentHash: CLAIM_PAYMENT_HASH,
            claimKey: payoutPubkey,
            refundKey: solverRefundKey,
            refundLocktime: HTLC_LOCKTIME,
        },
        "regtest",
    );
    const payoutPkScript = Uint8Array.from([0x51, 0x20, ...payoutPubkey]);
    const profile = {
        signer: { signingDescriptor: `tr(${hex.encode(payoutPubkey)})` },
        hashlock: { paymentHash: CLAIM_PAYMENT_HASH, preimageHex: hex.encode(PREIMAGE) },
        claimKey: hex.encode(payoutPubkey),
        refundKey: hex.encode(solverRefundKey),
        htlcLocktime: HTLC_LOCKTIME,
        network: "regtest",
        htlcAddress: htlc.address,
        minConfirmations: 1,
        expectedAmount: 99_152,
        payoutPkScript: hex.encode(payoutPkScript),
    };
    return {
        htlc,
        payoutPkScript,
        record: corridorRecord({
            kind: "onchain_send",
            fundingTxid: "aa".repeat(32),
            profile,
        }),
    };
};

/** An L1 view where the fill is one confirmed output deep and the window is open. */
const chainWithFill = (
    htlc: { pkScript: Uint8Array },
    amount: bigint,
    feeRate?: number,
): { chain: object; broadcasts: string[] } => {
    const broadcasts: string[] = [];
    const chain = {
        getScriptUtxos: async (pkScript: Uint8Array) =>
            hex.encode(pkScript) === hex.encode(htlc.pkScript)
                ? [{ txid: "bb".repeat(32), vout: 0, amount, confirmations: 3 }]
                : [],
        getSpendingTx: async () => null,
        broadcast: async (txHex: string) => {
            broadcasts.push(txHex);
            return "cc".repeat(32);
        },
        getMtp: async () => realNow(),
        ...(feeRate === undefined ? {} : { getFeeRate: async () => feeRate }),
    };
    return { chain, broadcasts };
};

describe("the drive's offline claim of a withdrawal", () => {
    it("registers a pending claim with the onchain corridor's Executor", async () => {
        const { htlc, record } = await onchainSendRecord();
        const script = hex.encode(htlc.pkScript);
        const claim = {
            templateId: UNIFIED_ONCHAIN_CLAIM_TEMPLATE_ID,
            variables: { preimage: "aa" },
            script,
        };
        const repository = memoryRepository();
        await repository.saveSwapRecord({
            ...record,
            profile: { ...record.profile, executorClaim: claim },
        });
        const registerDelegation = vi.fn(async () => ({
            id: 9,
            status: "active",
            templateId: claim.templateId,
            variables: claim.variables,
            inputs: [{ name: "htlc", onchain: true, script, address: htlc.address }],
        }));
        const contracts = fakeContracts([SEND_LOCKUP]);
        const executor = offlineClaimExecutor(
            { registerDelegation } as unknown as ExecutorProvider,
            "bitcoin",
        );
        const drive = createSwapDrive({
            wallet: fakeWallet({ contracts, identity: SENDER }).wallet,
            repository,
            corridors: fakeCorridors({
                chain: chainWithFill(htlc, 0n).chain,
                onchainExecutor: executor,
            }),
            network: async () => "regtest",
            operator: fakeOperator(),
            indexer: fakeIndexer({ vtxos: [{ txid: "99".repeat(32), vout: 0, spentBy: "" }] }),
            contracts,
            now: () => BEFORE,
            pollIntervalMs: 10 * 60 * 1000,
        });
        await drive.ready;
        await drive.idle();

        expect(registerDelegation).toHaveBeenCalledWith(claim.templateId, claim.variables, {
            signal: expect.any(AbortSignal),
        });
        const stored = await repository.getSwapRecord(record.id);
        expect(stored?.family === "rfq" && stored.profile.executorClaim).toEqual({
            ...claim,
            delegationId: 9,
        });
        await drive.dispose();
    });

    it("settles a withdrawal the Executor claimed while the client was away", async () => {
        const { htlc, payoutPkScript, record } = await onchainSendRecord();
        const fill = { txid: "bb".repeat(32), vout: 0, amount: 99_152n };
        const l1Claim = await buildHtlcClaim({
            htlc,
            utxo: fill,
            preimage: PREIMAGE,
            payoutPkScript,
            feeRateSatVb: 1,
            sign: (sighash) => SENDER.signMessage(sighash, "schnorr"),
        });
        const repository = memoryRepository();
        await repository.saveSwapRecord({
            ...record,
            profile: {
                ...record.profile,
                executorClaim: {
                    templateId: UNIFIED_ONCHAIN_CLAIM_TEMPLATE_ID,
                    variables: { preimage: "aa" },
                    script: hex.encode(htlc.pkScript),
                    delegationId: 9,
                },
            },
        });
        // The client never saw the fill: nothing is left at the script, only its history.
        const chain = {
            ...chainWithFill(htlc, 0n).chain,
            getScriptUtxos: async () => [],
            getScriptFundings: async () => [fill],
            getSpendingTx: async () => ({ txHex: l1Claim.txHex }),
            getTxStatus: async () => "confirmed",
        };
        const lockupSpend = claimSpend(PREIMAGE);
        const contracts = fakeContracts([SEND_LOCKUP]);
        const drive = createSwapDrive({
            wallet: fakeWallet({ contracts, identity: SENDER }).wallet,
            repository,
            corridors: fakeCorridors({ chain }),
            network: async () => "regtest",
            operator: fakeOperator(),
            indexer: fakeIndexer({
                vtxos: [{ ...LOCKUP_OUTPOINT, spentBy: lockupSpend.txid }],
                txs: [lockupSpend],
            }),
            contracts,
            now: () => BEFORE,
            pollIntervalMs: 10 * 60 * 1000,
        });
        await drive.ready;
        await drive.idle();

        expect(drive.swap("q1")?.outcome).toBe("claimed");
        expect(await repository.getSwapRecord("q1")).toMatchObject({
            state: "settled",
            profile: { claimTxid: l1Claim.txid },
        });
        await drive.dispose();
    });
});

describe("the wallet-backed default claim", () => {
    it("claims the fill itself when no claim callback is wired, at the default rate", async () => {
        const { htlc, record } = await onchainSendRecord();
        const { chain, broadcasts } = chainWithFill(htlc, 99_152n);
        const repository = memoryRepository();
        await repository.saveSwapRecord(record);
        const contracts = fakeContracts([SEND_LOCKUP]);
        const corridors = fakeCorridors({ chain, claimFeeRateSatVb: 1 });
        const { wallet } = fakeWallet({ contracts, identity: SENDER });
        const drive = createSwapDrive({
            wallet,
            repository,
            corridors,
            network: async () => "regtest",
            operator: fakeOperator(),
            indexer: fakeIndexer({ vtxos: [{ txid: "99".repeat(32), vout: 0, spentBy: "" }] }),
            contracts,
            now: () => BEFORE,
            pollIntervalMs: 10 * 60 * 1000,
        });
        await drive.ready;
        await drive.idle();

        // The fill was claimed, not parked: one broadcast went out, and the
        // swap never read as `needs_recovery` for want of a callback.
        expect(broadcasts).toHaveLength(1);
        expect(drive.swap("q1")?.outcome).toBe("funded");
        expect(drive.swap("q1")?.blockedReason).toBeUndefined();
        await drive.dispose();
    });

    it("keeps manual mode when the corridor carries no fee rate", async () => {
        const { htlc, record } = await onchainSendRecord();
        const { chain, broadcasts } = chainWithFill(htlc, 99_152n);
        const repository = memoryRepository();
        await repository.saveSwapRecord(record);
        const contracts = fakeContracts([SEND_LOCKUP]);
        // No claim, and no rate to build one from: the drive synthesizes
        // nothing, and the manager says exactly which callback is missing.
        const corridors = fakeCorridors({ chain });
        const { wallet } = fakeWallet({ contracts, identity: SENDER });
        const drive = createSwapDrive({
            wallet,
            repository,
            corridors,
            network: async () => "regtest",
            operator: fakeOperator(),
            indexer: fakeIndexer({ vtxos: [{ txid: "99".repeat(32), vout: 0, spentBy: "" }] }),
            contracts,
            now: () => BEFORE,
            pollIntervalMs: 10 * 60 * 1000,
        });
        await drive.ready;
        await drive.idle();

        expect(broadcasts).toHaveLength(0);
        expect(drive.swap("q1")?.outcome).toBe("needs_recovery");
        expect(drive.swap("q1")?.blockedReason).toBe(
            RFQ_CONFIGURATION_REFUSAL.noClaimOnchainCallback,
        );
        await drive.dispose();
    });

    it("builds at the live estimate when it beats the corridor's rate, and records it", async () => {
        const { htlc, record } = await onchainSendRecord();
        const { chain, broadcasts } = chainWithFill(htlc, 99_152n, 5);
        const repository = memoryRepository();
        await repository.saveSwapRecord(record);
        const contracts = fakeContracts([SEND_LOCKUP]);
        const corridors = fakeCorridors({ chain, claimFeeRateSatVb: 1 });
        const { wallet } = fakeWallet({ contracts, identity: SENDER });
        const drive = createSwapDrive({
            wallet,
            repository,
            corridors,
            network: async () => "regtest",
            operator: fakeOperator(),
            indexer: fakeIndexer({ vtxos: [{ txid: "99".repeat(32), vout: 0, spentBy: "" }] }),
            contracts,
            now: () => BEFORE,
            pollIntervalMs: 10 * 60 * 1000,
        });
        await drive.ready;
        await drive.idle();

        expect(broadcasts).toHaveLength(1);
        const stored = await repository.getSwapRecord("q1");
        const profile = stored?.family === "rfq" ? stored.profile : undefined;
        expect(profile?.claimFeeRateSatVb).toBe(5);
        expect(profile?.claimTxid).toBe("cc".repeat(32));
        await drive.dispose();
    });

    it("prefers the caller's claim callback over the default it would have built", async () => {
        const { htlc, record } = await onchainSendRecord();
        const { chain, broadcasts } = chainWithFill(htlc, 99_152n);
        const repository = memoryRepository();
        await repository.saveSwapRecord(record);
        const contracts = fakeContracts([SEND_LOCKUP]);
        const claim = vi.fn(async () => ({ txid: "dd".repeat(32) }));
        const corridors = fakeCorridors({ chain, claim, claimFeeRateSatVb: 1 });
        const { wallet } = fakeWallet({ contracts, identity: SENDER });
        const drive = createSwapDrive({
            wallet,
            repository,
            corridors,
            network: async () => "regtest",
            operator: fakeOperator(),
            indexer: fakeIndexer({ vtxos: [{ txid: "99".repeat(32), vout: 0, spentBy: "" }] }),
            contracts,
            now: () => BEFORE,
            pollIntervalMs: 10 * 60 * 1000,
        });
        await drive.ready;
        await drive.idle();

        expect(claim).toHaveBeenCalledTimes(1);
        expect(broadcasts).toHaveLength(0);
        await drive.dispose();
    });
});
