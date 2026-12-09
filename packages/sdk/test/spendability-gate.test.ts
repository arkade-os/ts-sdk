import { describe, it, expect, vi } from "vitest";
import { collectContracts } from "../src/repositories/contractRepository";
import {
    ArkadeContractHandler,
    BoardingContractHandler,
    DefaultContractHandler,
    DelegateContractHandler,
    gateExclusion,
    InMemoryContractRepository,
    InMemoryWalletRepository,
    isContractGenericallySpendable,
    outpointReasons,
    UnannotatableInputError,
    ProviderUnavailableError,
    ReadonlyWallet,
    VHTLCContractHandler,
    Wallet,
    type OperatorProvider,
    type Contract,
    type GetSpendableVtxosFilter,
    type GetVtxosFilter,
    type IndexerProvider,
    type OnchainProvider,
} from "../src";
import type { OperatorInfo } from "../src/providers/ark";
import { InMemoryBatchRegistrationRepository } from "../src/repositories/inMemory/intentRepository";
import { scopedWalletRequest, testWalletBinding } from "./helpers/walletRequest";
import {
    DEFAULT_MESSAGE_TAG,
    WalletMessageHandler,
} from "../src/wallet/serviceWorker/wallet-message-handler";
import { ReadonlySingleKey, SingleKey } from "../src/identity/singleKey";
import { Ramps } from "../src/wallet/ramps";
import { VtxoManager } from "../src/wallet/vtxo-manager";
import {
    createMockExtendedVtxo,
    createDefaultContractParams,
    TEST_DEFAULT_ARK_ADDRESS,
} from "./contracts/helpers";

const serverKeyHex = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const privKeyHex = "ce66c68f8875c0c98a502c666303dc183a21600130013c06f9d1edf60207abf2";
const operatorUrl = "https://ark.test";

const ESCROW_SCRIPT = "51200000000000000000000000000000000000000000000000000000000000000001";
const MARKED_SCRIPT = "51200000000000000000000000000000000000000000000000000000000000000002";
const UNKNOWN_SCRIPT = "51200000000000000000000000000000000000000000000000000000000000000003";
const RECOVERY_SCRIPT = "51200000000000000000000000000000000000000000000000000000000000000004";
const RECOVERY_COMMITMENT = "d4".repeat(32);
const ASSET_ID = "aa".repeat(32);

const arkInfo = (): OperatorInfo => ({
    boardingExitDelay: 144n,
    checkpointTapscript:
        "5ab27520e35799157be4b37565bb5afe4d04e6a0fa0a4b6a4f4e48b0d904685d253cdbdbac",
    deprecatedSigners: [],
    digest: "d",
    dust: 1000n,
    fees: { intentFee: {}, txFeeRate: "0" },
    forfeitAddress: "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx",
    forfeitPubkey: serverKeyHex,
    network: "mutinynet",
    serviceStatus: {},
    sessionDuration: 3600n,
    signerPubkey: serverKeyHex,
    unilateralExitDelay: 144n,
    utxoMaxAmount: -1n,
    utxoMinAmount: 0n,
    version: "1",
    vtxoMaxAmount: -1n,
    vtxoMinAmount: 0n,
});

// Offline: every indexer read fails retryably, so `getContractsWithVtxos`
// serves the seeded repository state instead of syncing it away.
const offlineIndexer = () =>
    ({
        getVtxos: async () => {
            throw new ProviderUnavailableError("operator down");
        },
        subscribeForScripts: async () => "sub-1",
        unsubscribeForScripts: async () => undefined,
        getSubscription: async function* () {},
    }) as Partial<IndexerProvider> as IndexerProvider;

// Online: answers every script query from a fixed set, so `getContractsWithVtxos`
// actually syncs and annotates what comes back.
const onlineIndexer = (vtxos: { script: string }[]) =>
    ({
        getVtxos: async (opts?: { scripts?: string[] }) => ({
            vtxos: vtxos.filter((v) => opts?.scripts?.includes(v.script)),
        }),
        subscribeForScripts: async () => "sub-1",
        unsubscribeForScripts: async () => undefined,
        getSubscription: async function* () {},
    }) as unknown as IndexerProvider;

const contract = (script: string, type: string, metadata?: Record<string, unknown>): Contract => ({
    type,
    params: type === "default" ? createDefaultContractParams() : {},
    script,
    address: `addr-${script.slice(-2)}`,
    state: "active",
    createdAt: 1,
    ...(metadata ? { metadata } : {}),
});

const vtxo = (script: string, value: number, assets?: { assetId: string; amount: bigint }[]) =>
    createMockExtendedVtxo({
        txid: script.slice(-2).repeat(32),
        vout: 0,
        value,
        script,
        ...(assets ? { assets } : {}),
    });

/**
 * A wallet holding four VTXOs: its own default one, an unmarked `arkade`
 * contract (escrow), a marked `arkade` contract, and a contract whose type has
 * no handler at all.
 */
async function seededWallet(opts?: {
    intents?: InMemoryBatchRegistrationRepository;
    signing?: boolean;
    indexerProvider?: IndexerProvider;
    minimal?: boolean;
    recoveryHeld?: boolean;
}) {
    const walletRepository = new InMemoryWalletRepository();
    const contractRepository = new InMemoryContractRepository();

    const rows = opts?.minimal
        ? []
        : [
              contract(ESCROW_SCRIPT, "arkade"),
              contract(MARKED_SCRIPT, "arkade", { genericallySpendable: true }),
              contract(UNKNOWN_SCRIPT, "not-a-registered-type"),
          ];
    for (const row of rows) {
        await contractRepository.saveContract(row);
        await walletRepository.saveVtxos(row.address, [
            vtxo(row.script, 10_000, [{ assetId: ASSET_ID, amount: 5n }]),
        ]);
    }

    if (opts?.recoveryHeld) {
        // A claimed, server-swept voucher: its contract is held for recovery, one coin is
        // already settled into the wallet's own address (below), and one is still swept.
        const held = {
            ...contract(RECOVERY_SCRIPT, "default"),
            metadata: { recoveryOnly: true },
        };
        await contractRepository.saveContract(held);
        await walletRepository.saveVtxos(held.address, [
            createMockExtendedVtxo({
                txid: "c1".repeat(32),
                vout: 0,
                value: 4_000,
                script: RECOVERY_SCRIPT,
                isSwept: true,
                isPreconfirmed: true,
                createdAt: new Date(1_000),
            }),
            createMockExtendedVtxo({
                txid: "c2".repeat(32),
                vout: 0,
                value: 4_000,
                script: RECOVERY_SCRIPT,
                isSpent: true,
                isSwept: true,
                isPreconfirmed: true,
                settledBy: RECOVERY_COMMITMENT,
                createdAt: new Date(1_000),
            }),
        ]);
    }

    const config = {
        arkProvider: {
            serverUrl: operatorUrl,
            getInfo: async () => arkInfo(),
        } as Partial<OperatorProvider> as OperatorProvider,
        indexerProvider: opts?.indexerProvider ?? offlineIndexer(),
        onchainProvider: {
            getCoins: async () => [],
            getTransactions: async () => [],
            getTxOutspends: async () => [],
        } as Partial<OnchainProvider> as OnchainProvider,
        storage: {
            walletRepository,
            contractRepository,
            ...(opts?.intents ? { intentRepository: opts.intents } : {}),
        },
    };

    const identity = SingleKey.fromHex(privKeyHex);
    const wallet = opts?.signing
        ? await Wallet.create({ ...config, identity })
        : await ReadonlyWallet.create({
              ...config,
              identity: ReadonlySingleKey.fromPublicKey(await identity.compressedPublicKey()),
          });

    // The wallet's own receive contract, funded, as the control.
    const defaultScript = wallet.defaultContractScript;
    await walletRepository.saveVtxos(await wallet.getAddress(), [
        vtxo(defaultScript, 40_000, [{ assetId: ASSET_ID, amount: 7n }]),
    ]);

    if (opts?.recoveryHeld) {
        // The recovery settlement's output: one batch coin at the wallet's own address.
        await walletRepository.saveVtxos(await wallet.getAddress(), [
            createMockExtendedVtxo({
                txid: RECOVERY_COMMITMENT,
                vout: 0,
                value: 4_000,
                script: defaultScript,
                commitmentTxIds: [RECOVERY_COMMITMENT],
                status: { confirmed: true, isLeaf: true },
                createdAt: new Date(2_000),
            }),
        ]);
    }

    return {
        wallet,
        defaultScript,
        walletRepository,
        contractRepository,
        arkProvider: config.arkProvider,
    };
}

const amountsOf = (txs: { amount: number }[]) => txs.map((t) => t.amount).sort((a, b) => a - b);
const scriptsOf = (vtxos: { script: string }[]) => vtxos.map((v) => v.script).sort();
const txidsOf = (vtxos: { txid: string }[]) => vtxos.map((v) => v.txid).sort();

/** Every `[spendability]` debug line the call emitted, in order. */
const captureDebug = async (run: () => Promise<void>): Promise<string[]> => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "debug").mockImplementation((...args: unknown[]) => {
        lines.push(args.join(" "));
    });
    await run();
    spy.mockRestore();
    return lines.filter((l) => l.startsWith("[spendability]"));
};

describe("ContractHandler.isGenericallySpendable", () => {
    it("answers true for every built-in wallet-owned type", () => {
        const row = contract("s", "default");
        expect(DefaultContractHandler.isGenericallySpendable?.(row)).toBe(true);
        expect(DelegateContractHandler.isGenericallySpendable?.(row)).toBe(true);
        expect(BoardingContractHandler.isGenericallySpendable?.(row)).toBe(true);
    });

    /**
     * This assertion used to read `true`, pinned as "today's behaviour
     * verbatim" and deferred on the grounds that narrowing it would stop
     * in-flight swaps from being selected.
     *
     * That premise did not hold. The `vhtlc` handler had no `deriveTapscripts`
     * and no VHTLC script defines `forfeit()`, so `deriveContractTapscripts`
     * threw for every `vhtlc` row, `annotatableIn` dropped its VTXOs, and they
     * never reached this gate — there was no selection to preserve. The
     * handler now derives its annotation leaf, so those VTXOs DO arrive here,
     * and a VHTLC is escrow rather than wallet-owned money: it must not be
     * credited to `available`, nor swept by an unprompted renewal.
     */
    it("answers false for vhtlc — escrow, not wallet-owned money", () => {
        const row = contract("s", "vhtlc");
        expect(VHTLCContractHandler.isGenericallySpendable?.(row)).toBe(false);
        expect(isContractGenericallySpendable(row)).toBe(false);
    });

    it("makes arkade opt-in, never opt-out", () => {
        const answer = (metadata?: Record<string, unknown>) =>
            ArkadeContractHandler.isGenericallySpendable?.(contract("s", "arkade", metadata));
        expect(answer({ genericallySpendable: true })).toBe(true);
        expect(answer()).toBe(false);
        expect(answer({})).toBe(false);
        // Malformed markers must not open the gate.
        expect(answer({ genericallySpendable: "true" })).toBe(false);
        expect(answer({ genericallySpendable: 1 })).toBe(false);
    });

    it("closes a type no handler declares (D1a)", () => {
        expect(isContractGenericallySpendable(contract("s", "not-a-registered-type"))).toBe(false);
    });
});

describe("getSpendableVtxos", () => {
    it("fails closed when a synced scoped read has no eligible contracts", async () => {
        const { wallet } = await seededWallet();
        const manager = await wallet.getContractManager();
        vi.spyOn(manager, "getContracts").mockResolvedValue([]);

        await expect(
            wallet.getSpendableVtxos({ genericallySpendableOnly: true, requireSynced: true }),
        ).rejects.toThrow("No generically spendable contracts to sync");
        await expect(wallet.getSpendableVtxos({ genericallySpendableOnly: true })).resolves.toEqual(
            [],
        );
    });

    it("can require a successful provider sync before returning funding inputs", async () => {
        const { wallet } = await seededWallet();
        await expect(wallet.getSpendableVtxos({ requireSynced: true })).rejects.toThrow(
            "requires an online contract sync",
        );
    });

    it("accepts an online bounded-age funding read", async () => {
        const indexer = onlineIndexer([]);
        const getVtxos = vi.spyOn(indexer, "getVtxos");
        const { wallet } = await seededWallet({ indexerProvider: indexer, minimal: true });
        await wallet.getSpendableVtxos({ requireSynced: true });
        getVtxos.mockClear();

        await expect(
            wallet.getSpendableVtxos({ maxSyncAgeMs: 60_000, requireSynced: true }),
        ).resolves.toHaveLength(1);
        expect(getVtxos).not.toHaveBeenCalled();
    });

    it("does not reuse the manager's default sync age for a required read", async () => {
        const indexer = onlineIndexer([]);
        const getVtxos = vi.spyOn(indexer, "getVtxos");
        const { wallet } = await seededWallet({ indexerProvider: indexer });
        const manager = await wallet.getContractManager();
        expect((await manager.getContracts()).length).toBeGreaterThan(0);
        await wallet.getSpendableVtxos({ requireSynced: true });
        manager.setVtxoSyncMaxAge(60_000);
        getVtxos.mockClear();
        getVtxos.mockRejectedValue(new ProviderUnavailableError("operator down"));

        await expect(wallet.getSpendableVtxos({ requireSynced: true })).rejects.toThrow(
            "requires an online contract sync",
        );
        expect(getVtxos).toHaveBeenCalled();
    });

    it("can limit indexer queries to generically spendable contracts", async () => {
        const indexer = onlineIndexer([vtxo(MARKED_SCRIPT, 10_000)]);
        const getVtxos = vi.spyOn(indexer, "getVtxos");
        const { wallet, defaultScript } = await seededWallet({ indexerProvider: indexer });

        getVtxos.mockClear();
        const selected = await wallet.getSpendableVtxos({ genericallySpendableOnly: true });
        expect(scriptsOf(selected)).toEqual([defaultScript, MARKED_SCRIPT].sort());
        const scopedQuery = getVtxos.mock.calls
            .map(([options]) => options?.scripts ?? [])
            .find((scripts) => scripts.includes(defaultScript) && scripts.includes(MARKED_SCRIPT));
        expect(scopedQuery?.sort()).toEqual([defaultScript, MARKED_SCRIPT].sort());

        getVtxos.mockClear();
        expect(scriptsOf(await wallet.getSpendableVtxos())).toEqual(scriptsOf(selected));
        expect(getVtxos.mock.calls.flatMap(([options]) => options?.scripts ?? [])).toContain(
            ESCROW_SCRIPT,
        );
    });

    it("can exclude retained contracts from a funding read, and default reads return their coins without syncing them", async () => {
        const indexer = onlineIndexer([vtxo(MARKED_SCRIPT, 10_000)]);
        const getVtxos = vi.spyOn(indexer, "getVtxos");
        const { wallet, contractRepository, defaultScript } = await seededWallet({
            indexerProvider: indexer,
        });
        const [marked] = await collectContracts(contractRepository, { script: MARKED_SCRIPT });
        await contractRepository.saveContract({ ...marked, watch: "retained" });

        getVtxos.mockClear();
        expect(scriptsOf(await wallet.getSpendableVtxos({ watchedOnly: true }))).toEqual([
            defaultScript,
        ]);
        expect(getVtxos.mock.calls.flatMap(([options]) => options?.scripts ?? [])).not.toContain(
            MARKED_SCRIPT,
        );

        getVtxos.mockClear();
        expect(
            scriptsOf(
                await wallet.getSpendableVtxos({
                    watchedOnly: true,
                    genericallySpendableOnly: true,
                }),
            ),
        ).toEqual([defaultScript]);
        expect(getVtxos.mock.calls.flatMap(([options]) => options?.scripts ?? [])).toEqual([
            defaultScript,
        ]);

        getVtxos.mockClear();
        expect(scriptsOf(await wallet.getSpendableVtxos())).toEqual(
            [defaultScript, MARKED_SCRIPT].sort(),
        );
        // The retained row's stored coins are returned, but only background monitoring and an
        // explicit `script`/`watch` filter refresh it.
        const unfiltered = getVtxos.mock.calls.flatMap(([options]) => options?.scripts ?? []);
        expect(unfiltered).toContain(ESCROW_SCRIPT);
        expect(unfiltered).not.toContain(MARKED_SCRIPT);
    });

    it("still syncs a retained, generically spendable contract on the spend path", async () => {
        // Coin selection must see a refund address's coin as the indexer has it.
        const indexer = onlineIndexer([vtxo(MARKED_SCRIPT, 10_000)]);
        const getVtxos = vi.spyOn(indexer, "getVtxos");
        const { wallet, contractRepository, defaultScript } = await seededWallet({
            indexerProvider: indexer,
        });
        const [marked] = await collectContracts(contractRepository, { script: MARKED_SCRIPT });
        await contractRepository.saveContract({ ...marked, watch: "retained" });

        getVtxos.mockClear();
        const selected = await wallet.getSpendableVtxos({ genericallySpendableOnly: true });

        expect(scriptsOf(selected)).toEqual([defaultScript, MARKED_SCRIPT].sort());
        // Not `queried` alone: the wallet's own boot sync also queries, for the watched rows.
        const scoped = getVtxos.mock.calls
            .map(([options]) => options?.scripts ?? [])
            .find((scripts) => scripts.includes(MARKED_SCRIPT));
        expect(scoped?.sort()).toEqual([defaultScript, MARKED_SCRIPT].sort());
    });

    it("drops gated contracts while getVtxos keeps them", async () => {
        const { wallet, defaultScript } = await seededWallet();

        expect(scriptsOf(await wallet.getVtxos())).toEqual(
            [defaultScript, ESCROW_SCRIPT, MARKED_SCRIPT, UNKNOWN_SCRIPT].sort(),
        );
        expect(scriptsOf(await wallet.getSpendableVtxos())).toEqual(
            [defaultScript, MARKED_SCRIPT].sort(),
        );
    });

    it("passes its filter through unchanged", async () => {
        const { wallet, walletRepository, defaultScript } = await seededWallet();
        // Two more of the wallet's own coins, each visible under exactly one
        // filter flag, so an accessor that ignored the filter would show up.
        const recoverableTxid = "e1".repeat(32);
        const unrolledTxid = "e2".repeat(32);
        await walletRepository.saveVtxos(await wallet.getAddress(), [
            createMockExtendedVtxo({
                txid: recoverableTxid,
                vout: 0,
                value: 10_000,
                script: defaultScript,
                isSwept: true,
            }),
            createMockExtendedVtxo({
                txid: unrolledTxid,
                vout: 0,
                value: 10_000,
                script: defaultScript,
                isSpent: false,
                isUnrolled: true,
            }),
        ]);

        const ownTxid = defaultScript.slice(-2).repeat(32);
        const markedTxid = MARKED_SCRIPT.slice(-2).repeat(32);
        const cases: [GetSpendableVtxosFilter | undefined, string[]][] = [
            // The default filter is { withRecoverable: true, withUnrolled: false }.
            [undefined, [ownTxid, markedTxid, recoverableTxid]],
            [{ maxSyncAgeMs: 5_000 }, [ownTxid, markedTxid, recoverableTxid]],
            [{ withUnrolled: true }, [ownTxid, markedTxid, recoverableTxid, unrolledTxid]],
            [{ withRecoverable: false }, [ownTxid, markedTxid]],
            [{ withRecoverable: true }, [ownTxid, markedTxid, recoverableTxid]],
            [
                { withRecoverable: true, withUnrolled: false },
                [ownTxid, markedTxid, recoverableTxid],
            ],
            [
                { withRecoverable: true, withUnrolled: true },
                [ownTxid, markedTxid, recoverableTxid, unrolledTxid],
            ],
        ];

        // Same filter, same result set modulo the gate: the accessor is
        // gate(getVtxos(filter)), so a site's migration cannot change its filter.
        for (const [filter, expected] of cases) {
            const raw = await wallet.getVtxos(filter);
            const gated = await wallet.getSpendableVtxos(filter);
            expect(txidsOf(gated)).toEqual(expected.sort());
            expect(txidsOf(gated)).toEqual(
                txidsOf(
                    raw.filter((v) => v.script !== ESCROW_SCRIPT && v.script !== UNKNOWN_SCRIPT),
                ),
            );
        }
    });

    it("excludes intent-locked outpoints", async () => {
        const intents = new InMemoryBatchRegistrationRepository();
        const { wallet, defaultScript } = await seededWallet({ intents });
        await intents.saveBatchRegistration({
            proofTxId: "i",
            createdAt: 1,
            updatedAt: 1,
            registerProof: "",
            registerProofMessage: "",
            deleteProof: "",
            deleteProofMessage: "",
            partialForfeits: [],
            state: "batch_in_progress",
            proofInputs: [{ txid: defaultScript.slice(-2).repeat(32), vout: 0 }],
        });

        expect(scriptsOf(await wallet.getSpendableVtxos())).toEqual([MARKED_SCRIPT]);
        // Still reported as owned.
        expect(scriptsOf(await wallet.getVtxos())).toContain(defaultScript);
    });

    it("survives a stored contract whose handler this runtime never registered", async () => {
        // A persisted plugin row outliving its handler is the case the gate is
        // meant to close, so the read that applies the gate must reach it: the
        // sync annotates whatever the indexer returns, and no handler means no
        // tapscripts to annotate with.
        const { wallet, defaultScript } = await seededWallet({
            indexerProvider: onlineIndexer([vtxo(UNKNOWN_SCRIPT, 10_000)]),
        });

        expect(scriptsOf(await wallet.getSpendableVtxos())).toEqual(
            [defaultScript, MARKED_SCRIPT].sort(),
        );
        await expect(wallet.getBalance()).resolves.toMatchObject({
            total: 70_000,
            available: 49_000,
        });
        // Its already-persisted funds stay owned and reported — only the
        // refresh of them is skipped.
        expect(scriptsOf(await wallet.getVtxos())).toContain(UNKNOWN_SCRIPT);
    });

    it("takes exactly one contract snapshot per call", async () => {
        const { wallet } = await seededWallet();
        const manager = await wallet.getContractManager();
        const spy = vi.spyOn(manager, "getContractsWithVtxos");

        await wallet.getSpendableVtxos();

        // getContractsWithVtxos syncs against the indexer, so a second read
        // would cost a round-trip AND evaluate the two exclusion sets against
        // two different points in time.
        expect(spy).toHaveBeenCalledTimes(1);
        spy.mockRestore();
    });
});

describe("getBalance", () => {
    /**
     * `settled + preconfirmed === available + contractLocked + pendingSettlement + carrier`,
     * where `carrier` is the one dust carrier that leaves `available` whenever an asset is available;
     * and the five owned buckets sum to `total` — which is what catches a bucket added
     * without being counted, or counted twice.
     */
    const expectSplit = (balance: {
        settled: number;
        preconfirmed: number;
        available: number;
        contractLocked: number;
        pendingSettlement: number;
        recoverable: number;
        deprecatedSignerLocked: number;
        unrolled: number;
        total: number;
        boarding: { total: number };
        availableAssets: unknown[];
    }) => {
        const carrier = balance.available > 0 && balance.availableAssets.length > 0 ? 1000 : 0;
        expect(balance.settled + balance.preconfirmed).toBe(
            balance.available + balance.contractLocked + balance.pendingSettlement + carrier,
        );
        expect(balance.total).toBe(
            balance.boarding.total +
                balance.settled +
                balance.preconfirmed +
                balance.recoverable +
                balance.deprecatedSignerLocked +
                balance.unrolled,
        );
    };

    const lockOutpoint = async (intents: InMemoryBatchRegistrationRepository, txid: string) =>
        intents.saveBatchRegistration({
            proofTxId: `i-${txid.slice(0, 4)}`,
            createdAt: 1,
            updatedAt: 1,
            registerProof: "",
            registerProofMessage: "",
            deleteProof: "",
            deleteProofMessage: "",
            partialForfeits: [],
            state: "batch_in_progress",
            proofInputs: [{ txid, vout: 0 }],
        });

    it("counts gated funds as owned but not as available (D1c)", async () => {
        const { wallet } = await seededWallet();
        const balance = await wallet.getBalance();

        // 40k own + 10k escrow + 10k marked + 10k unknown-type
        expect(balance.settled).toBe(70_000);
        expect(balance.total).toBe(70_000);
        // …minus the escrowed and the unknown-type contract, and minus the one
        // dust carrier the available assets ride on.
        expect(balance.available).toBe(49_000);
        expect(balance.contractLocked).toBe(20_000);
        expect(balance.pendingSettlement).toBe(0);
        expectSplit(balance);
    });

    it("buckets an unrolled VTXO as unrolled — visible in total, in no spendable bucket", async () => {
        const { wallet, walletRepository, defaultScript } = await seededWallet();
        const unrolledTxid = "f1".repeat(32);
        await walletRepository.saveVtxos(await wallet.getAddress(), [
            createMockExtendedVtxo({
                txid: unrolledTxid,
                vout: 0,
                value: 25_000,
                script: defaultScript,
                isSpent: false,
                isUnrolled: true,
                assets: [{ assetId: ASSET_ID, amount: 3n }],
            }),
        ]);

        expect(txidsOf(await wallet.getVtxos())).not.toContain(unrolledTxid);
        expect(txidsOf(await wallet.getVtxos({ withUnrolled: true }))).toContain(unrolledTxid);

        const balance = await wallet.getBalance();
        // The 70k baseline is untouched; the exited 25k shows up only under
        // `unrolled`, and `total` still accounts for every sat.
        expect(balance.unrolled).toBe(25_000);
        expect(balance.total).toBe(95_000);
        expect(balance.settled).toBe(70_000);
        expect(balance.preconfirmed).toBe(0);
        expect(balance.available).toBe(49_000);
        expect(balance.recoverable).toBe(0);
        expect(balance.deprecatedSignerLocked).toBe(0);
        expectSplit(balance);

        // Assets follow the value: owned, never offered to generic spending.
        expect(balance.assets).toContainEqual({ assetId: ASSET_ID, amount: 25n });
        expect(balance.availableAssets).toContainEqual({ assetId: ASSET_ID, amount: 12n });
    });

    it("keeps an unrolled-AND-swept VTXO out of recoverable", async () => {
        const { wallet, walletRepository, defaultScript } = await seededWallet();
        await walletRepository.saveVtxos(await wallet.getAddress(), [
            createMockExtendedVtxo({
                txid: "f2".repeat(32),
                vout: 0,
                value: 25_000,
                script: defaultScript,
                isSwept: true,
                isUnrolled: true,
            }),
        ]);

        const balance = await wallet.getBalance();
        expect(balance.recoverable).toBe(0);
        expect(balance.unrolled).toBe(25_000);
        expectSplit(balance);
    });

    it("drops an unrolled-AND-spent VTXO from every bucket", async () => {
        // The `isVtxoSpent` guard in the bucketer is what does this: the
        // filter now hands unrolled coins over WITHOUT testing spend first.
        const { wallet, walletRepository, defaultScript } = await seededWallet();
        await walletRepository.saveVtxos(await wallet.getAddress(), [
            createMockExtendedVtxo({
                txid: "f3".repeat(32),
                vout: 0,
                value: 25_000,
                script: defaultScript,
                isSpent: true,
                spentBy: "ab".repeat(32),
                isUnrolled: true,
            }),
        ]);

        const balance = await wallet.getBalance();
        expect(balance.unrolled).toBe(0);
        expect(balance.total).toBe(70_000);
        expectSplit(balance);
    });

    it("never selects an unrolled VTXO for a send or a settlement", async () => {
        const { wallet, walletRepository, defaultScript } = await seededWallet();
        const unrolledTxid = "f4".repeat(32);
        await walletRepository.saveVtxos(await wallet.getAddress(), [
            createMockExtendedVtxo({
                txid: unrolledTxid,
                vout: 0,
                value: 500_000,
                script: defaultScript,
                isUnrolled: true,
            }),
        ]);

        // Big enough to be picked first by any value-ordered selector, so its
        // absence is the selector refusing it rather than not needing it.
        for (const filter of [undefined, { withRecoverable: true }, { withRecoverable: false }]) {
            expect(txidsOf(await wallet.getSpendableVtxos(filter))).not.toContain(unrolledTxid);
        }
    });

    it("counts a gated-and-locked VTXO once, as contractLocked", async () => {
        const intents = new InMemoryBatchRegistrationRepository();
        const { wallet } = await seededWallet({ intents });
        const escrowTxid = ESCROW_SCRIPT.slice(-2).repeat(32);
        await lockOutpoint(intents, escrowTxid);

        // Without this the case passes for the wrong reason: no overlap gives
        // the same buckets as an overlap counted once.
        expect(await intents.getLockedVtxoOutpoints()).toContainEqual({
            txid: escrowTxid,
            vout: 0,
        });

        const balance = await wallet.getBalance();
        expect(balance.contractLocked).toBe(20_000);
        expect(balance.pendingSettlement).toBe(0);
        expect(balance.available).toBe(49_000);
        expectSplit(balance);
    });

    it("reports an ungated intent-locked VTXO as pendingSettlement", async () => {
        const intents = new InMemoryBatchRegistrationRepository();
        const { wallet, defaultScript } = await seededWallet({ intents });
        await lockOutpoint(intents, defaultScript.slice(-2).repeat(32));

        const balance = await wallet.getBalance();
        expect(balance.pendingSettlement).toBe(40_000);
        expect(balance.contractLocked).toBe(20_000);
        expect(balance.available).toBe(9_000); // only MARKED_SCRIPT survives, minus its carrier
        expectSplit(balance);
    });

    it("mirrors each bucket into its deprecated alias", async () => {
        const intents = new InMemoryBatchRegistrationRepository();
        const { wallet, defaultScript } = await seededWallet({ intents });
        await lockOutpoint(intents, defaultScript.slice(-2).repeat(32));

        const balance = await wallet.getBalance();
        expect(balance.gated).toBe(20_000);
        expect(balance.intentLocked).toBe(40_000);
        expect([balance.gated, balance.intentLocked, balance.pendingRecovery]).toEqual([
            balance.contractLocked,
            balance.pendingSettlement,
            balance.deprecatedSignerLocked,
        ]);
    });

    it("gives assets the same owned/spendable split (D1e)", async () => {
        const { wallet } = await seededWallet();
        const balance = await wallet.getBalance();

        const amount = (assets: { assetId: string; amount: bigint }[]) =>
            assets.find((a) => a.assetId === ASSET_ID)?.amount ?? 0n;

        expect(amount(balance.assets)).toBe(22n); // 7 + 5 + 5 + 5
        expect(amount(balance.availableAssets)).toBe(12n); // 7 + 5
        // The escrowed asset amount, without a new balance bucket.
        expect(amount(balance.assets) - amount(balance.availableAssets)).toBe(10n);
    });
});

describe("spent history reads", () => {
    it("reads no spent rows for getVtxos or getBalance unless unrolled coins are asked for", async () => {
        const { wallet, walletRepository, defaultScript } = await seededWallet();
        const spentTxid = "e3".repeat(32);
        const exitedTxid = "e4".repeat(32);
        await walletRepository.saveVtxos(await wallet.getAddress(), [
            createMockExtendedVtxo({
                txid: spentTxid,
                vout: 0,
                value: 10_000,
                script: defaultScript,
                isSpent: true,
                spentBy: "f3".repeat(32),
            }),
            createMockExtendedVtxo({
                txid: exitedTxid,
                vout: 0,
                value: 10_000,
                script: defaultScript,
                isSpent: true,
                spentBy: "f4".repeat(32),
                isUnrolled: true,
            }),
        ]);
        const manager = await wallet.getContractManager();
        const snapshots = vi.spyOn(manager, "getContractsWithVtxos");
        const snapshotTxids = async () =>
            txidsOf(
                (await Promise.all(snapshots.mock.results.map((result) => result.value)))
                    .flat()
                    .flatMap((entry) => entry.vtxos),
            );

        await wallet.getVtxos();
        await wallet.getBalance();
        expect(await snapshotTxids()).not.toContain(spentTxid);

        expect(txidsOf(await wallet.getVtxos({ withUnrolled: true }))).toContain(exitedTxid);
        snapshots.mockRestore();
    });
});

describe("gated reads stay ungated (D1b/D1d)", () => {
    it("keeps escrowed funds in the recovery read", async () => {
        const { wallet } = await seededWallet();

        expect(scriptsOf(await wallet.getVtxos({ withRecoverable: true }))).toContain(
            ESCROW_SCRIPT,
        );
    });

    /**
     * History used to be listed alongside `getVtxos` as an ungated read. It is
     * not one, and treating it as one was the defect: because a swap covenant is
     * registered as a contract of the wallet that funds it, its deposit output
     * counted as change, so the deposit and its return cancelled and the whole
     * movement — funding, fill and cancel alike — produced no row at all.
     *
     * The two reads answer different questions. `getVtxos` reports which coins
     * exist, and an escrowed one does; history reports whose money moved, and an
     * escrowed one is not the wallet's to move. So the coins stay in the
     * recovery read above and leave this one, and what history reports instead
     * is the wallet-side movement facing the escrow.
     */
    it("gates the history read, so escrow is a counterparty rather than change", async () => {
        const { wallet, defaultScript } = await seededWallet();

        const history = await wallet.getTransactionHistory();

        // Only the two coins generic spending may touch: the wallet's own, and
        // the `arkade` row marked `genericallySpendable`. The unmarked escrow
        // and the unregistered type are both default-closed.
        expect(amountsOf(history)).toEqual([10_000, 40_000]);
        expect(scriptsOf(await wallet.getVtxos())).toContain(ESCROW_SCRIPT);
        expect(defaultScript).not.toBe(ESCROW_SCRIPT);
    });

    it("settles a gated VTXO when it is named explicitly (D1d)", async () => {
        // The escape hatch that keeps an escrowed deposit recoverable once
        // generic selection — and with it background renewal — stops covering it.
        const escrowed = vtxo(ESCROW_SCRIPT, 10_000);
        const getSpendableVtxos = vi.fn();
        const registerInputs = vi.fn().mockResolvedValue({
            proof: "register-proof",
            message: { type: "register" },
        });

        const thisArg: any = {
            network: "mutinynet",
            arkProvider: {
                getEventStream: vi.fn().mockReturnValue({
                    next: vi.fn().mockResolvedValue({ done: false, value: { type: "x" } }),
                    return: vi.fn().mockResolvedValue({ done: true, value: undefined }),
                    [Symbol.asyncIterator]() {
                        return this;
                    },
                }),
                deleteIntent: vi.fn().mockResolvedValue(undefined),
            },
            getSpendableVtxos,
            _addPendingSpends: vi.fn(),
            _removePendingSpends: vi.fn(),
            _settlingOutpoints: new Set<string>(),
            getAddress: vi.fn().mockResolvedValue(TEST_DEFAULT_ARK_ADDRESS),
            makeRegisterIntentSignature: registerInputs,
            makeDeleteIntentSignature: vi.fn().mockResolvedValue({
                proof: "delete-proof",
                message: { type: "delete", expire_at: 0 },
            }),
            logUngatedInputs: vi.fn().mockResolvedValue(undefined),
            // Gated, but still annotatable — the pre-submission check must let
            // the deliberate recovery spend through.
            getContractManager: vi.fn().mockResolvedValue({
                assertAnnotatable: vi.fn().mockResolvedValue(undefined),
            }),
            safeRegisterIntent: vi.fn().mockRejectedValue(new Error("stop-after-selection")),
            persistIntentSnapshot: vi.fn(),
        };

        await expect(
            (Wallet.prototype as any)._settleImpl.call(thisArg, {
                inputs: [escrowed],
                outputs: [],
            }),
        ).rejects.toThrow("stop-after-selection");

        expect(registerInputs.mock.calls[0][0]).toEqual([escrowed]);
        expect(getSpendableVtxos).not.toHaveBeenCalled();
        expect(thisArg.logUngatedInputs).toHaveBeenCalledWith("settle({ inputs })", [escrowed]);
    });
});

describe("spending sites consume the accessor", () => {
    const mockWallet = (raw: unknown[], spendable: unknown[]) => ({
        getVtxos: vi.fn().mockResolvedValue(raw),
        getSpendableVtxos: vi.fn().mockResolvedValue(spendable),
        getAddress: vi.fn().mockResolvedValue("ark1address"),
        getDelegateManager: vi.fn().mockResolvedValue(undefined),
        getContractManager: vi.fn().mockResolvedValue({
            onContractEvent: vi.fn().mockReturnValue(() => {}),
            refreshOutpoints: vi.fn().mockResolvedValue(undefined),
        }),
        dustAmount: 1000n,
        arkProvider: { getInfo: vi.fn().mockResolvedValue(arkInfo()) },
    });

    it("renewal does not see gated VTXOs", async () => {
        const escrowed = vtxo(ESCROW_SCRIPT, 10_000);
        const wallet = mockWallet([escrowed], []);
        const manager = new VtxoManager(wallet as never);

        await expect(manager.getExpiringVtxos()).resolves.toEqual([]);
        expect(wallet.getSpendableVtxos).toHaveBeenCalledWith({
            withRecoverable: true,
            genericallySpendableOnly: true,
        });
    });

    it("offboard does not see gated VTXOs", async () => {
        const escrowed = vtxo(ESCROW_SCRIPT, 10_000);
        const wallet = mockWallet([escrowed], []);
        const ramps = new Ramps(wallet as never);

        await expect(
            ramps.offboard("bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080", {
                intentFee: {},
                txFeeRate: "1",
            }),
        ).rejects.toThrow();
        expect(wallet.getSpendableVtxos).toHaveBeenCalledWith({
            withRecoverable: true,
            withUnrolled: false,
            genericallySpendableOnly: true,
        });
    });
});

describe("gateExclusion", () => {
    const GATED_SCRIPT = "51200000000000000000000000000000000000000000000000000000000000000006";

    it("names the ordinary refusal for a type this build has a handler for", () => {
        // vhtlc-v2 is a real registered handler (see handlers/index.ts) that
        // simply declines: the gate is working as designed here.
        const exclusion = gateExclusion(new Map([[GATED_SCRIPT, "vhtlc-v2"]]));
        expect(exclusion({ txid: "a", vout: 0, script: GATED_SCRIPT })).toBe(
            `at ${GATED_SCRIPT} (contract type 'vhtlc-v2') is not generically spendable`,
        );
    });

    it("names the missing handler for a type this build never registered", () => {
        const exclusion = gateExclusion(new Map([[GATED_SCRIPT, "not-a-registered-type"]]));
        expect(exclusion({ txid: "a", vout: 0, script: GATED_SCRIPT })).toBe(
            `at ${GATED_SCRIPT} (contract type 'not-a-registered-type') has no handler registered in this build`,
        );
    });

    it("returns undefined for a vtxo the gate does not cover", () => {
        const exclusion = gateExclusion(new Map([[GATED_SCRIPT, "vhtlc-v2"]]));
        expect(exclusion({ txid: "a", vout: 0, script: "not-gated" })).toBeUndefined();
        expect(exclusion({ txid: "a", vout: 0 })).toBeUndefined();
    });
});

describe("outpointReasons", () => {
    const reasons = outpointReasons(new Map([["a:0", "not yet"]]));

    it("returns the reason recorded for that outpoint", () => {
        expect(reasons({ txid: "a", vout: 0 })).toBe("not yet");
    });

    it("returns undefined for anything else", () => {
        expect(reasons({ txid: "a", vout: 1 })).toBeUndefined();
        expect(reasons({ txid: "b", vout: 0 })).toBeUndefined();
    });
});

describe("logUngatedInputs", () => {
    // A real point: the contract manager builds a script from every stored row.
    const DEPRECATED_KEY = "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
    const EXPIRED_SCRIPT = "51200000000000000000000000000000000000000000000000000000000000000004";

    it("reports all three exclusions, not just the contract gate", async () => {
        const intents = new InMemoryBatchRegistrationRepository();
        const { wallet, contractRepository, defaultScript } = await seededWallet({ intents });

        // A contract on a deprecated signer whose cutoff has passed: the
        // operator will not co-sign a spend of it.
        await contractRepository.saveContract({
            ...contract(EXPIRED_SCRIPT, "default"),
            params: { ...createDefaultContractParams(), serverPubKey: DEPRECATED_KEY },
        });
        wallet.refreshDeprecatedSigners({
            deprecatedSigners: [{ pubkey: DEPRECATED_KEY, cutoffDate: 1n }],
        });

        const lockedTxid = "e3".repeat(32);
        await intents.saveBatchRegistration({
            proofTxId: "i",
            createdAt: 1,
            updatedAt: 1,
            registerProof: "",
            registerProofMessage: "",
            deleteProof: "",
            deleteProofMessage: "",
            partialForfeits: [],
            state: "batch_in_progress",
            proofInputs: [{ txid: lockedTxid, vout: 0 }],
        });

        const inputs = [
            vtxo(ESCROW_SCRIPT, 10_000),
            vtxo(EXPIRED_SCRIPT, 10_000),
            { ...vtxo(defaultScript, 10_000), txid: lockedTxid },
            vtxo(MARKED_SCRIPT, 10_000),
        ];

        const lines = await captureDebug(() =>
            wallet.logUngatedInputs("settle({ inputs })", inputs),
        );

        expect(lines).toHaveLength(3);
        expect(lines[0]).toContain("is not generically spendable");
        expect(lines[1]).toContain("rotation cutoff");
        expect(lines[2]).toContain("in-flight settlement intent");
        // The one input generic selection would have picked stays silent.
        expect(lines.join("\n")).not.toContain(MARKED_SCRIPT.slice(-2).repeat(32));
    });

    it("says nothing about inputs generic selection would have picked", async () => {
        const { wallet, defaultScript } = await seededWallet();
        const lines = await captureDebug(() =>
            wallet.logUngatedInputs("buildAndSubmitOffchainTx", [vtxo(defaultScript, 10_000)]),
        );
        expect(lines).toEqual([]);
    });
});

describe("getSpendableVtxos reports the exited coins it dropped", () => {
    const UNROLLED_TXID = "e7".repeat(32);

    /** The seeded wallet plus one exited coin of its own. */
    const withExitedCoin = async (over?: { isSpent?: boolean }) => {
        const seeded = await seededWallet();
        await seeded.walletRepository.saveVtxos(await seeded.wallet.getAddress(), [
            createMockExtendedVtxo({
                txid: UNROLLED_TXID,
                vout: 0,
                value: 12_000,
                script: seeded.defaultScript,
                isSpent: over?.isSpent ?? false,
                isUnrolled: true,
            }),
        ]);
        return seeded;
    };

    const linesFor = async (filter?: GetVtxosFilter) => {
        const { wallet } = await withExitedCoin();
        return captureDebug(async () => {
            await wallet.getSpendableVtxos(filter);
        });
    };

    it("names the outpoint and the remedy that reaches it", async () => {
        const lines = await linesFor();
        const line = lines.find((l) => l.includes(UNROLLED_TXID));
        expect(line).toContain(`${UNROLLED_TXID}:0`);
        expect(line).toContain("unilaterally exited");
        expect(line).toContain("Unroll.completeUnroll");
    });

    it("stays quiet when the caller asked for unrolled coins", async () => {
        // Nothing was excluded, so describing it as excluded would be wrong.
        const lines = await linesFor({ withRecoverable: true, withUnrolled: true });
        expect(lines.join("\n")).not.toContain(UNROLLED_TXID);
    });

    it("stays quiet about a completed unroll", async () => {
        // The exit output is already spent: `completeUnroll` does not reach it
        // either, so the line would name a remedy that throws.
        const { wallet } = await withExitedCoin({ isSpent: true });
        const lines = await captureDebug(async () => {
            await wallet.getSpendableVtxos();
        });
        expect(lines.join("\n")).not.toContain(UNROLLED_TXID);
    });

    it("says nothing on the reads that are not spending", async () => {
        // The other placement the design rejects: logging inside
        // `filterSnapshotVtxos` would make `getVtxos` — a raw reporting read
        // where an exited coin is out of scope, not excluded — and `getBalance`,
        // which asks for them on purpose, both report one as excluded.
        const { wallet } = await withExitedCoin();
        const lines = await captureDebug(async () => {
            await wallet.getVtxos();
            await wallet.getVtxos({ withUnrolled: true });
            await wallet.getBalance();
        });
        expect(lines.join("\n")).not.toContain(UNROLLED_TXID);
    });

    it("does not report a terminally-spent coin under a gated contract as gated", async () => {
        // The regression the separate call exists to prevent: reporting the raw
        // snapshot through the gate exclusion would emit a `gated` line for every
        // spent coin under an escrow contract, none of which was ever a candidate.
        const spentEscrowTxid = "e8".repeat(32);
        const { wallet, walletRepository } = await seededWallet();
        await walletRepository.saveVtxos(contract(ESCROW_SCRIPT, "arkade").address, [
            createMockExtendedVtxo({
                txid: spentEscrowTxid,
                vout: 0,
                value: 9_000,
                script: ESCROW_SCRIPT,
                isSpent: true,
            }),
        ]);

        const lines = await captureDebug(async () => {
            await wallet.getSpendableVtxos();
        });

        // The live escrow coin is still reported — the gate line is not gone,
        // just not extended to coins that are already spent.
        expect(lines.join("\n")).toContain("is not generically spendable");
        expect(lines.join("\n")).not.toContain(spentEscrowTxid);
    });
});

describe("a contract whose handler rejects its stored params", () => {
    // The upgrade shape: `arkade` params written before `program` became
    // required. The handler is registered and `createScript` throws.
    const BROKEN_SCRIPT = "51200000000000000000000000000000000000000000000000000000000000000005";

    const withBrokenContract = async () => {
        const seeded = await seededWallet({
            indexerProvider: onlineIndexer([vtxo(BROKEN_SCRIPT, 10_000)]),
        });
        await seeded.contractRepository.saveContract(contract(BROKEN_SCRIPT, "arkade"));
        return seeded;
    };

    it("does not fail the reads of every other contract", async () => {
        const { wallet, defaultScript } = await withBrokenContract();

        await expect(wallet.getBalance()).resolves.toMatchObject({ available: 49_000 });
        expect(scriptsOf(await wallet.getSpendableVtxos())).toEqual(
            [defaultScript, MARKED_SCRIPT].sort(),
        );
    });

    it("reports itself through the sync state instead of going quiet", async () => {
        const { wallet } = await withBrokenContract();
        await wallet.getBalance();

        const state = wallet.getContractSyncState();
        expect(state.mode).toBe("degraded");
        expect(state.mode === "degraded" && state.reason).toContain(BROKEN_SCRIPT);
        expect(state.mode === "degraded" && state.reason).toContain("not being synced");
    });

    it("refuses the spend before it is submitted, naming the contract", async () => {
        const { wallet } = await withBrokenContract();
        const manager = await wallet.getContractManager();

        // Stored coins keep working tapscripts, so the spend would otherwise
        // build and broadcast and only fail in the bookkeeping afterwards.
        await expect(
            manager.assertAnnotatable([{ txid: "ff".repeat(32), vout: 0, script: BROKEN_SCRIPT }]),
        ).rejects.toThrow(UnannotatableInputError);
        await expect(
            manager.assertAnnotatable([{ txid: "ff".repeat(32), vout: 0, script: BROKEN_SCRIPT }]),
        ).rejects.toThrow(/missing 'program'/);
    });

    it("lets a spendable contract through", async () => {
        const { wallet, defaultScript } = await withBrokenContract();
        const manager = await wallet.getContractManager();
        await expect(
            manager.assertAnnotatable([{ txid: "aa".repeat(32), vout: 0, script: defaultScript }]),
        ).resolves.toBeUndefined();
    });

    it("refuses a vtxo with no contract row at all, for the same reason", async () => {
        const { wallet } = await withBrokenContract();
        const manager = await wallet.getContractManager();
        await expect(
            manager.assertAnnotatable([
                { txid: "ab".repeat(32), vout: 0, script: "5120" + "cd".repeat(32) },
            ]),
        ).rejects.toThrow(/no contract registered/);
    });
});

describe("main-thread / worker balance parity", () => {
    /**
     * The worker hands `computeOffchainBalance` an unfiltered repository read,
     * so its `unrolled` bucket fills itself; the main thread has to ask for
     * unrolled coins explicitly. Comparing the two is the only assertion that
     * catches `Wallet.getBalance` going back to the default filter, which
     * silently drops them and reports `unrolled: 0` forever.
     *
     * Scoped to `unrolled` and `total` on purpose. `_pendingSpendOutpoints` is
     * main-thread-only state — the VTXO inputs of an in-flight `send`,
     * `sendBitcoin` or `settle`, written by the instance driving it — so
     * mid-send the two sides legitimately disagree, and an all-buckets assertion
     * would trip on it. Not a bug to
     * repair by widening the worker's balance read: the fix for a consumer that
     * ever needs agreement mid-send is a `SPEND_STARTED`/`SPEND_SETTLED` event on
     * the existing bus, not a balance-read change.
     *
     * `unrolled` is not exempt from that wedge either, only out of its reach in
     * practice: generic selection refuses exited coins, but the explicit-input
     * paths are ungated, so a caller *naming* one puts it in the set. Accepted
     * because it is bounded and self-inflicted — such a spend is doomed at the
     * server, and the wedge lasts until it rejects.
     */
    /**
     * One worker request against the same wallet and repository the main-thread
     * read uses — two stubs would agree with each other and prove nothing.
     */
    const workerRequest = async (
        seeded: Awaited<ReturnType<typeof seededWallet>>,
        type: "GET_BALANCE" | "GET_TRANSACTION_HISTORY",
    ) => {
        const handler = new WalletMessageHandler();
        const binding = testWalletBinding(
            await seeded.wallet.identity.xOnlyPublicKey(),
            operatorUrl,
            seeded.wallet.network.name,
        );
        await handler.start(
            {
                readonlyWallet: seeded.wallet,
                arkProvider: seeded.arkProvider,
                walletRequestBinding: binding,
            },
            { walletRepository: seeded.walletRepository },
        );
        const response = await handler.handleMessage(
            scopedWalletRequest(
                {
                    id: "1",
                    tag: DEFAULT_MESSAGE_TAG,
                    type,
                } as any,
                binding,
            ),
        );
        expect(response.error).toBeUndefined();
        return (response as any).payload;
    };

    const workerBalance = async (seeded: Awaited<ReturnType<typeof seededWallet>>) =>
        (await workerRequest(seeded, "GET_BALANCE")) as Awaited<ReturnType<Wallet["getBalance"]>>;

    it("reports the same unrolled bucket on both sides of the bus", async () => {
        const seeded = await seededWallet();
        await seeded.walletRepository.saveVtxos(await seeded.wallet.getAddress(), [
            createMockExtendedVtxo({
                txid: "f5".repeat(32),
                vout: 0,
                value: 25_000,
                script: seeded.defaultScript,
                isSpent: false,
                isUnrolled: true,
            }),
        ]);

        const main = await seeded.wallet.getBalance();
        const worker = await workerBalance(seeded);

        // Non-zero first: two paths both reporting 0 must not pass as parity.
        expect(worker.unrolled).toBe(25_000);
        expect(main.unrolled).toBe(worker.unrolled);
        expect(main.total).toBe(worker.total);
        expect(main.total).toBe(95_000);
    });

    it("agrees when there is no unrolled coin at all", async () => {
        const seeded = await seededWallet();

        const main = await seeded.wallet.getBalance();
        const worker = await workerBalance(seeded);

        expect(worker.unrolled).toBe(0);
        expect(main.unrolled).toBe(0);
        expect(main.total).toBe(worker.total);
        expect(main.total).toBe(70_000);
    });

    /**
     * The gate is assembled separately on each side of the bus — off
     * `contractSnapshot()` here, off `repoSnapshot()` there — so nothing but a
     * test stops one of them from being dropped. Without it the whole wiring
     * could be reverted (both call sites simply stop passing the gate) and every
     * unit test over `buildTransactionHistory` would stay green, because none of
     * them goes through a wallet.
     */
    it("gates the history read on both sides of the bus", async () => {
        const seeded = await seededWallet();

        const main = await seeded.wallet.getTransactionHistory();
        const worker = (await workerRequest(seeded, "GET_TRANSACTION_HISTORY"))
            .transactions as Awaited<ReturnType<Wallet["getTransactionHistory"]>>;

        // Non-empty first: two paths both reporting nothing must not pass as
        // parity. The escrowed 10_000 and the unregistered-type 10_000 are the
        // two the gate removes.
        expect(amountsOf(main)).toEqual([10_000, 40_000]);
        expect(amountsOf(worker)).toEqual(amountsOf(main));
    });

    /**
     * Recovery-only coins are escrowed for their own isolated settlement, so the balance leaves
     * them out. History has to as well: counted as the wallet's own, the swept coins read as
     * received before any sats arrive, and the settlement that recovers them nets to a refresh
     * and leaves no row at all.
     */
    it("keeps recovery-only coins out of the history, so the settlement is the received row", async () => {
        const seeded = await seededWallet({ recoveryHeld: true });

        const main = await seeded.wallet.getTransactionHistory();
        const worker = (await workerRequest(seeded, "GET_TRANSACTION_HISTORY"))
            .transactions as typeof main;

        for (const history of [main, worker]) {
            // The settlement output is the one 4_000 row. The two voucher coins (one swept, one
            // settled away) would otherwise add two more, under their funding txids.
            expect(history.map((tx) => [tx.amount, tx.key.commitmentTxid])).toEqual(
                expect.arrayContaining([[4_000, RECOVERY_COMMITMENT]]),
            );
            expect(history.filter((tx) => tx.key.arkTxid === "c1".repeat(32))).toEqual([]);
            expect(history.filter((tx) => tx.key.arkTxid === "c2".repeat(32))).toEqual([]);
            expect(history.filter((tx) => tx.amount === 4_000)).toHaveLength(1);
        }
    });
});
