/**
 * The lockup is a registered contract before the caller can fund it.
 *
 * `register.test.ts` proves the same property for the offer corridor; this is
 * the RFQ half.
 *
 * The second half runs a REAL `ContractManager` over in-memory repositories,
 * because the point of registering is what the wallet then does with the row:
 * the lockup has to be visible as owned and invisible to generic selection.
 */
import { describe, expect, it } from "vitest";
import { hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";

import {
    ArkAddress,
    ArkadeContractHandler,
    collectContracts,
    InMemoryContractRepository,
    InMemoryWalletRepository,
    ProviderUnavailableError,
    ReadonlyWallet,
    SingleKey,
    type OperatorProvider,
    type ExtendedVirtualCoin,
    type IndexerProvider,
    type OnchainProvider,
} from "@arkade-os/sdk";
import {
    LockupContractMissing,
    LockupRegistrationFailed,
    SWAP_LOCKUP_CONTRACT_KIND,
    SWAP_LOCKUP_CONTRACT_LABEL,
    lockupContractParams,
    registerLockupContract,
    type LockupContractWriter,
} from "../src/lockupContract";
import { UNIFIED_HTLC_V1 } from "../src/rfq-contract";
import { createRfqSwapRecord, rebuildRfqSwap } from "../src/rfqRecord";
import { unifiedLightningSend } from "./e2e/unifiedLightningLockup";

const key = (fill: number): Uint8Array => schnorr.getPublicKey(new Uint8Array(32).fill(fill));
const p2tr = (program: Uint8Array): Uint8Array => Uint8Array.from([0x51, 0x20, ...program]);

const OPERATOR_PUBKEY = key(3);
const SENDER_PUBKEY = key(21);
const REFUND_ADDRESS = new ArkAddress(OPERATOR_PUBKEY, SENDER_PUBKEY, "tark").encode();
const REFUND_LOCKTIME = Math.floor(Date.now() / 1000) + 60 * 24 * 3600;
const PAYMENT_HASH = "ab".repeat(32);

const LOCKUP = unifiedLightningSend(
    {
        solverPubkey: key(1),
        refundLocktime: REFUND_LOCKTIME,
        operatorPubkey: OPERATOR_PUBKEY,
        paymentHash: PAYMENT_HASH,
        claimDelay: 4096,
        senderPubkey: SENDER_PUBKEY,
        receiverPkScript: p2tr(key(1)),
        refundPkScript: ArkAddress.decode(REFUND_ADDRESS).pkScript,
    },
    1000,
);
const LOCKUP_ADDRESS = LOCKUP.address("tark", OPERATOR_PUBKEY).encode();
const LOCKUP_SCRIPT = hex.encode(LOCKUP.pkScript);

const register = (contracts: LockupContractWriter) =>
    registerLockupContract(contracts, LOCKUP, LOCKUP_ADDRESS);

/** A recording contract manager, so a registration that skipped the write fails here. */
const recordingContracts = (
    createContract?: (params: Record<string, unknown>) => unknown,
): { contracts: LockupContractWriter; created: Record<string, unknown>[] } => {
    const created: Record<string, unknown>[] = [];
    const contracts = {
        createContract: async (params: Record<string, unknown>) => {
            if (createContract) return createContract(params);
            created.push(params);
            return { ...params, state: "active", createdAt: 0 };
        },
    } as unknown as LockupContractWriter;
    return { contracts, created };
};

describe("registerLockupContract", () => {
    it("writes the row the funded script is keyed by", async () => {
        const { contracts, created } = recordingContracts();
        await register(contracts);

        expect(created).toHaveLength(1);
        const row = created[0];
        expect(row.type).toBe(ArkadeContractHandler.type);
        expect(row.script).toBe(LOCKUP_SCRIPT);
        expect(row.address).toBe(LOCKUP_ADDRESS);
        expect(row.label).toBe(SWAP_LOCKUP_CONTRACT_LABEL);
        expect(row.metadata).toEqual({
            genericallySpendable: false,
            kind: SWAP_LOCKUP_CONTRACT_KIND,
            contractVersion: UNIFIED_HTLC_V1,
        });
        // The stored params must rebuild the very script the row is keyed by,
        // or the wallet cannot derive a spending path for what it is watching.
        const rebuilt = ArkadeContractHandler.createScript(row.params as Record<string, string>);
        expect(hex.encode(rebuilt.pkScript)).toBe(row.script);
    });

    it("throws rather than leaving an address it never registered", async () => {
        const { contracts } = recordingContracts(() => {
            throw new Error("repository unavailable");
        });
        // Typed apart from SwapRefusal / AddressMismatch: the quote is fine and
        // the same call can be retried once the store is, which is the opposite
        // of what those two mean.
        const error = await register(contracts).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(LockupRegistrationFailed);
        expect((error as LockupRegistrationFailed).cause).toMatchObject({
            message: "repository unavailable",
        });
    });
});

// ── What the registration buys, against a real contract manager ──────────────

const operatorInfo = () => ({
    boardingExitDelay: 144n,
    checkpointTapscript:
        "5ab27520e35799157be4b37565bb5afe4d04e6a0fa0a4b6a4f4e48b0d904685d253cdbdbac",
    deprecatedSigners: [],
    digest: "d",
    dust: 1000n,
    fees: { intentFee: {}, txFeeRate: "0" },
    forfeitAddress: "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx",
    forfeitPubkey: "02" + hex.encode(OPERATOR_PUBKEY),
    network: "regtest",
    serviceStatus: {},
    sessionDuration: 3600n,
    signerPubkey: "02" + hex.encode(OPERATOR_PUBKEY),
    unilateralExitDelay: 4096n,
    utxoMaxAmount: -1n,
    utxoMinAmount: 0n,
    version: "1",
    vtxoMaxAmount: -1n,
    vtxoMinAmount: 0n,
});

/** Offline: every indexer read fails retryably, so the wallet serves the
 * repository instead of syncing it away — and `createContract` still persists. */
const offlineIndexer = () =>
    ({
        getVtxos: async () => {
            throw new ProviderUnavailableError("operator down");
        },
        subscribeForScripts: async () => "sub-1",
        unsubscribeForScripts: async () => undefined,
        getSubscription: async function* () {},
    }) as Partial<IndexerProvider> as IndexerProvider;

const vtxo = (script: string, value: number): ExtendedVirtualCoin =>
    ({
        txid: "cd".repeat(32),
        vout: 0,
        value,
        status: { confirmed: true },
        createdAt: new Date(),
        isUnrolled: false,
        isSpent: false,
        isSwept: false,
        isPreconfirmed: false,
        script,
        forfeitTapLeafScript: [new Uint8Array(32), new Uint8Array(33)],
        proofTapLeafScript: [new Uint8Array(32), new Uint8Array(34)],
        tapTree: new Uint8Array(64),
    }) as unknown as ExtendedVirtualCoin;

const realWallet = async () => {
    const walletRepository = new InMemoryWalletRepository();
    const contractRepository = new InMemoryContractRepository();
    const wallet = await ReadonlyWallet.create({
        arkProvider: {
            getInfo: async () => operatorInfo(),
        } as Partial<OperatorProvider> as OperatorProvider,
        indexerProvider: offlineIndexer(),
        onchainProvider: {
            getCoins: async () => [],
            getTransactions: async () => [],
            getTxOutspends: async () => [],
        } as Partial<OnchainProvider> as OnchainProvider,
        storage: { walletRepository, contractRepository },
        identity: SingleKey.fromPrivateKey(new Uint8Array(32).fill(42)),
    });
    return { wallet, walletRepository, contractRepository };
};

describe("a registered lockup, against a real contract manager", () => {
    it("is owned but never generically spendable", async () => {
        const { wallet, walletRepository, contractRepository } = await realWallet();
        await register(await wallet.getContractManager());

        const rows = await collectContracts(contractRepository);
        const row = rows.find((c) => c.script === LOCKUP_SCRIPT);
        expect(row?.type).toBe(ArkadeContractHandler.type);

        // Fund it, in the only sense a repository-backed test can.
        await walletRepository.saveVtxos(LOCKUP_ADDRESS, [vtxo(LOCKUP_SCRIPT, 25_000)]);

        const scripts = (await wallet.getVtxos()).map((v) => v.script);
        expect(scripts).toContain(LOCKUP_SCRIPT);
        const spendable = (await wallet.getSpendableVtxos()).map((v) => v.script);
        expect(spendable).not.toContain(LOCKUP_SCRIPT);

        // The escrowed sats are the maker's — they are just not available to
        // send, settle or renew, which is what keeps a live swap from being
        // spent out from under itself.
        const balance = await wallet.getBalance();
        expect(balance.total).toBe(25_000);
        expect(balance.available).toBe(0);
    });

    it("hands its params back to a rebuild, which is why a record stores no tree", async () => {
        // The loop the persistence layer rests on, end to end and through a
        // real repository: registration writes the row, the row round-trips
        // storage, and a record carrying no covenant of its own rebuilds the
        // very script that was funded.
        const { wallet } = await realWallet();
        const contracts = await wallet.getContractManager();
        await register(contracts);

        const params = await lockupContractParams(contracts, LOCKUP_ADDRESS, UNIFIED_HTLC_V1);
        const record = createRfqSwapRecord(
            {
                kind: "lightning_send",
                lockupAddress: LOCKUP_ADDRESS,
                contractVersion: UNIFIED_HTLC_V1,
                profile: {
                    signer: { signingDescriptor: `tr(${hex.encode(SENDER_PUBKEY)})` },
                    hashlock: { paymentHash: PAYMENT_HASH },
                },
            },
            {
                kind: "lightning_send",
                rfqId: "a1".repeat(32),
                state: "pending",
                lockupPkScript: LOCKUP.pkScript,
                paymentHash: PAYMENT_HASH,
                refundLocktime: REFUND_LOCKTIME,
                createdAt: 1,
                updatedAt: 1,
            },
        );

        const rebuilt = rebuildRfqSwap(record, params);
        expect(hex.encode(rebuilt.lockupPkScript)).toBe(LOCKUP_SCRIPT);
        expect(rebuilt.refundLocktime).toBe(REFUND_LOCKTIME);
    });

    it("names a lockup with no row instead of rebuilding from nothing", async () => {
        // A cleared contract store, or a record from another wallet: the money
        // may well be at the address, but this wallet has no covenant for it.
        const { wallet } = await realWallet();
        await expect(
            lockupContractParams(await wallet.getContractManager(), REFUND_ADDRESS),
        ).rejects.toBeInstanceOf(LockupContractMissing);
    });
});
