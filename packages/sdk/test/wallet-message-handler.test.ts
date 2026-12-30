import { scopedWalletRequest, testWalletBinding } from "./helpers/walletRequest";
import { collectScriptVtxos } from "../src/repositories/walletRepository";
import { describe, it, expect, vi, beforeEach, type Mock } from "vitest";

import {
    DEFAULT_MESSAGE_TAG,
    WalletMessageHandler,
    serializeMigrationReport,
    deserializeMigrationReport,
} from "../src/wallet/serviceWorker/wallet-message-handler";
import { InMemoryWalletRepository, toXOnlySignerHex } from "../src";
import { DigestMismatchError } from "../src/providers/ark";
import { ProviderUnavailableError } from "../src/providers/errors";
import { hex } from "@scure/base";
import { InMemoryBatchRegistrationRepository } from "../src/repositories/inMemory/intentRepository";
import {
    createMockExtendedVtxo,
    createMockIndexerProvider,
    TEST_DEFAULT_ARK_ADDRESS,
    TEST_DEFAULT_SCRIPT,
    TEST_SERVER_PUB_KEY,
} from "./contracts/helpers";
const baseMessage = (id: string = "1") => ({
    id,
    tag: DEFAULT_MESSAGE_TAG,
});

const TEST_BINDING = testWalletBinding(
    new Uint8Array(32).fill(0xab),
    "http://localhost:7070",
    "regtest",
);

const fixtureContext = (updater: WalletMessageHandler) => {
    const state = updater as any;
    if (state.readonlyWallet && state.indexerProvider && !state.readonlyWallet.indexerProvider) {
        state.readonlyWallet.indexerProvider = state.indexerProvider;
    }
    return {
        wallet: state.wallet,
        readonlyWallet: state.readonlyWallet,
        walletRepository: state.walletRepository,
        arkProvider: state.arkProvider,
        indexerProvider: state.readonlyWallet?.indexerProvider,
        binding: state.walletRequestBinding,
    };
};

const dispatch = (updater: WalletMessageHandler, message: any) => {
    fixtureContext(updater);
    return updater.handleMessage(
        message.type === "GET_STATUS" ? message : scopedWalletRequest(message, TEST_BINDING),
    );
};

describe("WalletMessageHandler handleMessage", () => {
    let updater: WalletMessageHandler;

    beforeEach(() => {
        updater = new WalletMessageHandler();
        (updater as any).walletRequestBinding = TEST_BINDING;
    });

    it("initializes the wallet on INIT_WALLET", async () => {
        const initSpy = vi.fn().mockResolvedValue(undefined);
        (updater as any).handleInitWallet = initSpy;
        (updater as any).readonlyWallet = {};

        const message = {
            ...baseMessage(),
            type: "INIT_WALLET",
            payload: {
                key: { publicKey: "00" },
            },
        } as any;

        const response = await dispatch(updater, message);

        expect(initSpy).toHaveBeenCalledWith(
            message,
            expect.objectContaining({
                readonlyWallet: (updater as any).readonlyWallet,
                binding: TEST_BINDING,
            }),
        );
        expect(response).toEqual({
            tag: updater.messageTag,
            id: "1",
            type: "WALLET_INITIALIZED",
        });
    });

    it("returns a tagged error when the wallet is missing", async () => {
        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_STATUS",
        } as any);

        expect(response.tag).toBe(updater.messageTag);
        expect(response.error).toBeInstanceOf(Error);
        expect(response.error?.message).toBe("Wallet handler not initialized");
    });

    describe("chain-read and broadcast seams", () => {
        // The reader is a readonly capability: it answers off `readonlyWallet`,
        // so a readonly-initialized worker serves it like any other read.
        it.each([
            ["INDEXER_GET_VTXOS", { opts: { scripts: ["5120aa"] } }, "INDEXER_VTXOS"],
            ["INDEXER_GET_VIRTUAL_TXS", { txids: ["ab".repeat(32)] }, "INDEXER_VIRTUAL_TXS"],
        ])("answers %s from the readonly wallet", async (type, payload, expected) => {
            (updater as any).readonlyWallet = {
                getOutputIndexer: async () => ({
                    getVtxos: async () => ({ vtxos: [] }),
                    getVirtualTxs: async () => ({ txs: [] }),
                }),
            };
            (updater as any).wallet = undefined;

            await expect(
                dispatch(updater, { ...baseMessage(), type, payload } as any),
            ).resolves.toMatchObject({ type: expected });
        });

        // Broadcast is not. `getSubmitProvider` lives on IWallet precisely so
        // a readonly view cannot submit, and the worker has to enforce the same
        // line the types draw page-side — the bus does not carry the type.
        it.each([
            ["SUBMIT_TX", { signedArkTx: "70736274ff", checkpointTxs: [] }],
            ["FINALIZE_TX", { arkTxid: "ab".repeat(32), finalCheckpointTxs: [] }],
        ])("refuses %s on a readonly worker", async (type, payload) => {
            (updater as any).readonlyWallet = {};
            (updater as any).wallet = undefined;

            const response = await dispatch(updater, {
                ...baseMessage(),
                type,
                payload,
            } as any);

            expect(response.error).toBeInstanceOf(Error);
            // `ReadonlyWalletError`, not `WalletNotInitializedError`: the worker
            // is initialized, it just holds a wallet that must not broadcast.
            expect(response.error?.name).toBe("ReadonlyWalletError");
        });

        it("finalizes through the full wallet's broadcaster", async () => {
            // The completion leg of every broadcast. It answers with a bare
            // success envelope rather than a payload, which is exactly why it
            // is worth pinning: a handler that forgot to await would still
            // return the right shape.
            const finalizeTx = vi.fn(async () => {});
            (updater as any).readonlyWallet = {};
            (updater as any).wallet = { getSubmitProvider: async () => ({ finalizeTx }) };

            await expect(
                dispatch(updater, {
                    ...baseMessage(),
                    type: "FINALIZE_TX",
                    payload: { arkTxid: "cd".repeat(32), finalCheckpointTxs: ["bb"] },
                } as any),
            ).resolves.toMatchObject({ type: "FINALIZE_TX_SUCCESS" });
            expect(finalizeTx).toHaveBeenCalledWith("cd".repeat(32), ["bb"]);
        });

        it("submits through the full wallet's broadcaster", async () => {
            const submitTx = vi.fn(async () => ({
                arkTxid: "cd".repeat(32),
                finalArkTx: "70736274ff",
                signedCheckpointTxs: [],
            }));
            (updater as any).readonlyWallet = {};
            (updater as any).wallet = { getSubmitProvider: async () => ({ submitTx }) };

            await expect(
                dispatch(updater, {
                    ...baseMessage(),
                    type: "SUBMIT_TX",
                    payload: { signedArkTx: "70736274ff", checkpointTxs: ["aa"] },
                } as any),
            ).resolves.toMatchObject({
                type: "SUBMIT_TX_SUCCESS",
                payload: { arkTxid: "cd".repeat(32) },
            });
            expect(submitTx).toHaveBeenCalledWith("70736274ff", ["aa"]);
        });
    });

    describe("HD signing-descriptor allocation", () => {
        const descriptor = "tr(deadbeef/86'/1'/0'/0/7)";

        // A readonly-initialized worker, or one past clear()/stop(), has a
        // readonlyWallet and no signing wallet. Answering "advanced" there lets
        // the same index be issued twice, and two swaps bound to one descriptor
        // derive the same preimage.
        it.each([
            ["ADVANCE_SIGNING_DESCRIPTOR_WATERMARK", { descriptor }],
            ["GET_NEXT_SIGNING_DESCRIPTOR", undefined],
        ])("errors on %s when there is no signing wallet", async (type, payload) => {
            (updater as any).readonlyWallet = {};
            (updater as any).wallet = undefined;

            const response = await dispatch(updater, {
                ...baseMessage(),
                type,
                ...(payload ? { payload } : {}),
            } as any);

            expect(response.error).toBeInstanceOf(Error);
            expect(response.error?.name).toBe("WalletNotInitializedError");
        });

        // A wallet that is present but cannot allocate is a fact about the
        // wallet, not a missing one: it still answers like a static wallet,
        // because the page-side structural guards cannot see across the bus.
        it("still answers like a static wallet for a non-HD signing wallet", async () => {
            (updater as any).readonlyWallet = {};
            (updater as any).wallet = {};

            await expect(
                dispatch(updater, {
                    ...baseMessage(),
                    type: "ADVANCE_SIGNING_DESCRIPTOR_WATERMARK",
                    payload: { descriptor },
                } as any),
            ).resolves.toMatchObject({ type: "SIGNING_DESCRIPTOR_WATERMARK_ADVANCED" });

            await expect(
                dispatch(updater, {
                    ...baseMessage(),
                    type: "GET_NEXT_SIGNING_DESCRIPTOR",
                } as any),
            ).resolves.toMatchObject({
                type: "NEXT_SIGNING_DESCRIPTOR",
                payload: { descriptor: undefined },
            });
        });

        it("advances the watermark on an allocating wallet", async () => {
            const advance = vi.fn().mockResolvedValue(undefined);
            (updater as any).readonlyWallet = {};
            (updater as any).wallet = {
                getNextSigningDescriptor: vi.fn().mockResolvedValue(descriptor),
                advanceSigningDescriptorWatermark: advance,
            };

            await expect(
                dispatch(updater, {
                    ...baseMessage(),
                    type: "ADVANCE_SIGNING_DESCRIPTOR_WATERMARK",
                    payload: { descriptor },
                } as any),
            ).resolves.toMatchObject({ type: "SIGNING_DESCRIPTOR_WATERMARK_ADVANCED" });
            expect(advance).toHaveBeenCalledWith(descriptor);
        });
    });

    it("handles SETTLE messages", async () => {
        (updater as any).readonlyWallet = {};
        (updater as any).wallet = {};
        const settleSpy = vi.fn().mockResolvedValue({
            type: "SETTLE_SUCCESS",
            payload: { txid: "tx" },
        });
        (updater as any).handleSettle = settleSpy;

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "SETTLE",
            payload: {},
        } as any);

        expect(settleSpy).toHaveBeenCalled();
        expect(response).toMatchObject({
            tag: updater.messageTag,
            type: "SETTLE_SUCCESS",
            payload: { txid: "tx" },
        });
    });

    it("handles SEND messages", async () => {
        (updater as any).readonlyWallet = {};
        const sendSpy = vi.fn().mockResolvedValue("tx");
        (updater as any).wallet = { send: sendSpy };

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "SEND",
            payload: { recipients: [{ address: "addr", amount: 1 }] },
        } as any);

        expect(sendSpy).toHaveBeenCalledWith({ address: "addr", amount: 1 });
        expect(response).toMatchObject({
            tag: updater.messageTag,
            type: "SEND_SUCCESS",
            payload: { txid: "tx" },
        });
    });

    it("handles SIGN_TRANSACTION messages", async () => {
        (updater as any).readonlyWallet = {};
        (updater as any).wallet = {};
        const signedTx = { id: "signed-tx" };
        const signSpy = vi.fn().mockResolvedValue({
            type: "SIGN_TRANSACTION",
            payload: { tx: signedTx },
        });
        (updater as any).handleSignTransaction = signSpy;

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "SIGN_TRANSACTION",
            payload: { tx: { id: "unsigned-tx" } },
        } as any);

        expect(signSpy).toHaveBeenCalled();
        expect(response).toMatchObject({
            tag: updater.messageTag,
            type: "SIGN_TRANSACTION",
            payload: { tx: signedTx },
        });
    });

    it("handles GET_ADDRESS messages", async () => {
        (updater as any).readonlyWallet = {
            getAddress: vi.fn().mockResolvedValue("bc1-test"),
        };

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_ADDRESS",
        } as any);

        expect(response).toEqual({
            tag: updater.messageTag,
            id: "1",
            type: "ADDRESS",
            payload: { address: "bc1-test" },
        });
    });

    it("handles GET_BOARDING_ADDRESS messages", async () => {
        (updater as any).readonlyWallet = {
            getBoardingAddress: vi.fn().mockResolvedValue("bc1-boarding"),
        };

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_BOARDING_ADDRESS",
        } as any);

        expect(response).toEqual({
            tag: updater.messageTag,
            id: "1",
            type: "BOARDING_ADDRESS",
            payload: { address: "bc1-boarding" },
        });
    });

    const INFO_REQUESTS = ["GET_OPERATOR_INFO", "GET_ARKADE_INFO"];

    it.each(INFO_REQUESTS)("handles %s messages", async (type) => {
        // Worker-side half of the same guard — see `ResponseGetOperatorInfo`.
        const info = { network: "regtest", signerPubkey: "02ab", dust: 1000n };
        (updater as any).readonlyWallet = {
            getOperatorInfo: vi.fn().mockResolvedValue(info),
        };

        const response = await dispatch(updater, {
            ...baseMessage(),
            type,
        } as any);

        expect(response).toEqual({
            tag: updater.messageTag,
            id: "1",
            type: "OPERATOR_INFO",
            payload: { info },
        });
    });

    it.each(INFO_REQUESTS)("passes requireLive through %s to the wallet", async (type) => {
        // The fail-closed covenant path in a service-worker deployment is
        // page → message → this handler → wallet.getOperatorInfo(payload). A
        // handler that dropped the payload (a destructuring slip) would pass
        // every response-shape test while silently downgrading every
        // covenant derivation to the snapshot-fallback read.
        const getOperatorInfo = vi.fn().mockResolvedValue({ network: "regtest" });
        (updater as any).readonlyWallet = { getOperatorInfo };

        await dispatch(updater, {
            ...baseMessage(),
            type,
            payload: { requireLive: true },
        } as any);
        expect(getOperatorInfo).toHaveBeenLastCalledWith({ requireLive: true });

        // and the default read stays a default read
        await dispatch(updater, {
            ...baseMessage(),
            type,
        } as any);
        expect(getOperatorInfo).toHaveBeenLastCalledWith(undefined);
    });

    it("handles GET_BALANCE messages", async () => {
        (updater as any).readonlyWallet = {};
        const balance = {
            boarding: { confirmed: 1, unconfirmed: 0, total: 1 },
            settled: 1,
            preconfirmed: 0,
            available: 1,
            recoverable: 0,
            total: 2,
        };
        (updater as any).handleGetBalance = vi.fn().mockResolvedValue(balance);

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_BALANCE",
        } as any);

        expect(response).toMatchObject({
            tag: updater.messageTag,
            type: "BALANCE",
            payload: balance,
        });
    });

    it("handles GET_VTXOS messages", async () => {
        (updater as any).readonlyWallet = {};
        const vtxos = [{ id: "v1" }];
        (updater as any).handleGetVtxos = vi.fn().mockResolvedValue(vtxos);

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_VTXOS",
            payload: {},
        } as any);

        expect(response).toEqual({
            tag: updater.messageTag,
            id: "1",
            type: "VTXOS",
            payload: { vtxos },
        });
    });

    it("getVtxosFromRepo excludes recovery-only contracts, but includes them for history", async () => {
        const repo = new InMemoryWalletRepository();

        const SCRIPT_NORMAL = "5120" + "11".repeat(32);
        const SCRIPT_RECOVERY = "5120" + "22".repeat(32);
        const vtxo = (txid: string, script: string, state: string) =>
            ({
                txid: txid.repeat(64),
                vout: 0,
                value: 1000,
                script,
                status: { confirmed: true },
                virtualStatus: { state },
                isSpent: false,
                createdAt: new Date(),
            }) as any;

        await repo.saveVtxos("addr-normal", [vtxo("n", SCRIPT_NORMAL, "settled")]);
        await repo.saveVtxos("addr-recovery", [vtxo("r", SCRIPT_RECOVERY, "swept")]);

        const normal = { type: "default", script: SCRIPT_NORMAL, address: "addr-normal" };
        const recovery = {
            type: "default",
            script: SCRIPT_RECOVERY,
            address: "addr-recovery",
            metadata: { recoveryOnly: true, signingDescriptor: "tr(00)" },
        };

        (updater as any).walletRepository = repo;
        (updater as any).readonlyWallet = {
            getContractManager: async () => ({ getContracts: async () => [normal, recovery] }),
            getAddress: async () => TEST_DEFAULT_ARK_ADDRESS,
        };

        // Default (balance / VTXOS / coin selection): recovery-only excluded.
        const excluded = await (updater as any).getVtxosFromRepo();
        expect(excluded.map((v: any) => v.script)).toEqual([SCRIPT_NORMAL]);
    });

    it("answers GET_BOARDING_UTXOS with the selectable read only when asked", async () => {
        const getBoardingUtxos = vi.fn().mockResolvedValue([{ txid: "all" }]);
        const getSelectableBoardingUtxos = vi.fn().mockResolvedValue([{ txid: "pick" }]);
        (updater as any).readonlyWallet = { getBoardingUtxos, getSelectableBoardingUtxos };
        const request = { ...baseMessage(), type: "GET_BOARDING_UTXOS" };

        const selectable = await dispatch(updater, {
            ...request,
            payload: { selectable: true },
        } as any);
        expect(selectable).toMatchObject({ payload: { utxos: [{ txid: "pick" }] } });
        expect(getBoardingUtxos).not.toHaveBeenCalled();

        const full = (await dispatch(updater, request as any)) as any;
        expect(full.payload.utxos).toEqual([{ txid: "all" }]);
    });

    it("handles GET_BOARDING_UTXOS messages by asking the provider", async () => {
        const utxos = [{ txid: "tx", vout: 0, value: 1, status: { confirmed: true } }];
        const getBoardingUtxos = vi.fn().mockResolvedValue(utxos);
        const getStoredBoardingUtxos = vi.fn().mockResolvedValue([]);
        (updater as any).readonlyWallet = { getBoardingUtxos, getStoredBoardingUtxos };

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_BOARDING_UTXOS",
        } as any);

        expect(getBoardingUtxos).toHaveBeenCalled();
        expect(getStoredBoardingUtxos).not.toHaveBeenCalled();
        expect(response).toMatchObject({
            tag: updater.messageTag,
            type: "BOARDING_UTXOS",
            payload: { utxos },
        });
    });

    it("handles GET_TRANSACTION_HISTORY messages", async () => {
        const transactions = [{ txid: "tx" }];
        (updater as any).readonlyWallet = {};
        (updater as any).buildTransactionHistoryFromCache = vi.fn().mockResolvedValue(transactions);

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_TRANSACTION_HISTORY",
        } as any);

        expect(response).toMatchObject({
            tag: updater.messageTag,
            type: "TRANSACTION_HISTORY",
            payload: { transactions },
        });
    });

    it("handles GET_STATUS messages", async () => {
        const pubkey = new Uint8Array([1, 2, 3]);
        const providerConnectionState = {
            mode: "online",
            source: "live",
            lastOnlineAt: 123,
        };
        (updater as any).readonlyWallet = {
            identity: {
                xOnlyPublicKey: vi.fn().mockResolvedValue(pubkey),
            },
            getProviderConnectionState: vi.fn().mockReturnValue(providerConnectionState),
        };

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_STATUS",
        } as any);

        expect(response).toMatchObject({
            tag: updater.messageTag,
            type: "WALLET_STATUS",
            payload: {
                walletInitialized: true,
                xOnlyPublicKey: pubkey,
                providerConnectionState,
            },
        });
    });

    it("handles GET_CONTRACT_SYNC_STATE by reading the manager state without forcing init", async () => {
        const syncState = { mode: "degraded", reason: "indexer down", lastSyncedAt: 5 };
        const getContractSyncState = vi.fn().mockReturnValue(syncState);
        (updater as any).readonlyWallet = { getContractSyncState };

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_CONTRACT_SYNC_STATE",
        } as any);

        expect(response).toMatchObject({
            tag: updater.messageTag,
            type: "CONTRACT_SYNC_STATE",
            payload: { syncState },
        });
        // Diagnostics path must not go through getContractManager() (which would
        // initialize the manager and trigger a remote sync).
        expect(getContractSyncState).toHaveBeenCalledTimes(1);
    });

    it("handles CLEAR messages", async () => {
        (updater as any).readonlyWallet = {};
        const clearSpy = vi.fn().mockResolvedValue(undefined);
        (updater as any).clear = clearSpy;

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "CLEAR",
        } as any);

        expect(clearSpy).toHaveBeenCalled();
        expect(response).toMatchObject({
            tag: updater.messageTag,
            type: "CLEAR_SUCCESS",
            payload: { cleared: true },
        });
    });

    it("handles RELOAD_WALLET messages", async () => {
        (updater as any).readonlyWallet = {};
        const reloadSpy = vi.fn().mockResolvedValue(undefined);
        (updater as any).reloadWallet = reloadSpy;

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "RELOAD_WALLET",
        } as any);

        expect(reloadSpy).toHaveBeenCalled();
        expect(response).toMatchObject({
            tag: updater.messageTag,
            type: "RELOAD_SUCCESS",
            payload: { reloaded: true },
        });
    });

    it("handles contract manager messages", async () => {
        const contract = { id: "c1" };
        const contracts = [contract];
        const contractsWithVtxos = [{ id: "c2", vtxos: [] }];
        const paths = [{ id: "p1" }];
        const manager = {
            createContract: vi.fn().mockResolvedValue(contract),
            getContracts: vi.fn().mockResolvedValue(contracts),
            getContractsWithVtxos: vi.fn().mockResolvedValue(contractsWithVtxos),
            updateContract: vi.fn().mockResolvedValue(contract),
            deleteContract: vi.fn().mockResolvedValue(undefined),
            getSpendablePaths: vi.fn().mockResolvedValue(paths),
            isWatching: vi.fn().mockResolvedValue(true),
            refreshVtxos: vi.fn().mockResolvedValue(undefined),
            getUnsupportedContracts: vi.fn().mockResolvedValue(contracts),
        };
        (updater as any).readonlyWallet = {
            getContractManager: vi.fn().mockResolvedValue(manager),
        };

        const createResponse = await dispatch(updater, {
            ...baseMessage("c"),
            type: "CREATE_CONTRACT",
            payload: { type: "test", params: {}, script: "00", address: "a" },
        } as any);
        expect(createResponse).toMatchObject({
            tag: updater.messageTag,
            type: "CONTRACT_CREATED",
            payload: { contract },
        });

        const getResponse = await dispatch(updater, {
            ...baseMessage("g"),
            type: "GET_CONTRACTS",
            payload: {},
        } as any);
        expect(getResponse).toMatchObject({
            tag: updater.messageTag,
            type: "CONTRACTS",
            payload: { contracts },
        });

        const unsupportedResponse = await dispatch(updater, {
            ...baseMessage("us"),
            type: "GET_UNSUPPORTED_CONTRACTS",
        } as any);
        expect(unsupportedResponse).toMatchObject({
            tag: updater.messageTag,
            type: "UNSUPPORTED_CONTRACTS",
            payload: { contracts },
        });

        const getWithVtxosResponse = await dispatch(updater, {
            ...baseMessage("gw"),
            type: "GET_CONTRACTS_WITH_VTXOS",
            payload: {},
        } as any);
        expect(getWithVtxosResponse).toMatchObject({
            tag: updater.messageTag,
            type: "CONTRACTS_WITH_VTXOS",
            payload: { contracts: contractsWithVtxos },
        });

        const updateResponse = await dispatch(updater, {
            ...baseMessage("u"),
            type: "UPDATE_CONTRACT",
            payload: { script: "00", updates: { label: "new" } },
        } as any);
        expect(updateResponse).toMatchObject({
            tag: updater.messageTag,
            type: "CONTRACT_UPDATED",
            payload: { contract },
        });

        const deleteResponse = await dispatch(updater, {
            ...baseMessage("d"),
            type: "DELETE_CONTRACT",
            payload: { script: "00" },
        } as any);
        expect(deleteResponse).toMatchObject({
            tag: updater.messageTag,
            type: "CONTRACT_DELETED",
            payload: { deleted: true },
        });

        const spendablePathsResponse = await dispatch(updater, {
            ...baseMessage("p"),
            type: "GET_SPENDABLE_PATHS",
            payload: { options: { contractId: "c1" } },
        } as any);
        expect(spendablePathsResponse).toMatchObject({
            tag: updater.messageTag,
            type: "SPENDABLE_PATHS",
            payload: { paths },
        });

        const watchingResponse = await dispatch(updater, {
            ...baseMessage("w"),
            type: "IS_CONTRACT_MANAGER_WATCHING",
        } as any);
        expect(watchingResponse).toMatchObject({
            tag: updater.messageTag,
            type: "CONTRACT_WATCHING",
            payload: { isWatching: true },
        });

        const refreshResponse = await dispatch(updater, {
            ...baseMessage("r"),
            type: "REFRESH_VTXOS",
        } as any);
        expect(manager.refreshVtxos).toHaveBeenCalled();
        expect(refreshResponse).toMatchObject({
            tag: updater.messageTag,
            type: "REFRESH_VTXOS_SUCCESS",
        });
    });

    it("round-trips watch-only script messages", async () => {
        const watched = [{ script: "aa", label: "lockup" }];
        const manager = {
            watchScript: vi.fn().mockResolvedValue(undefined),
            unwatchScript: vi.fn().mockResolvedValue(undefined),
            getWatchedScripts: vi.fn().mockResolvedValue(watched),
        };
        (updater as any).readonlyWallet = {
            getContractManager: vi.fn().mockResolvedValue(manager),
        };

        const watchResponse = await dispatch(updater, {
            ...baseMessage("ws"),
            type: "WATCH_SCRIPT",
            payload: { script: "aa", label: "lockup" },
        } as any);
        expect(manager.watchScript).toHaveBeenCalledWith("aa", { label: "lockup" });
        expect(watchResponse).toMatchObject({
            tag: updater.messageTag,
            type: "SCRIPT_WATCHED",
            payload: { script: "aa" },
        });

        const listResponse = await dispatch(updater, {
            ...baseMessage("gws"),
            type: "GET_WATCHED_SCRIPTS",
            payload: {},
        } as any);
        expect(listResponse).toMatchObject({
            tag: updater.messageTag,
            type: "WATCHED_SCRIPTS",
            payload: { scripts: watched },
        });

        const unwatchResponse = await dispatch(updater, {
            ...baseMessage("uws"),
            type: "UNWATCH_SCRIPT",
            payload: { script: "aa" },
        } as any);
        expect(manager.unwatchScript).toHaveBeenCalledWith("aa");
        expect(unwatchResponse).toMatchObject({
            tag: updater.messageTag,
            type: "SCRIPT_UNWATCHED",
            payload: { script: "aa" },
        });
    });

    it("refuses watch-only messages when the manager cannot serve them", async () => {
        (updater as any).readonlyWallet = {
            getContractManager: vi.fn().mockResolvedValue({}),
        };

        for (const [type, payload] of [
            ["WATCH_SCRIPT", { script: "aa" }],
            ["UNWATCH_SCRIPT", { script: "aa" }],
            ["GET_WATCHED_SCRIPTS", {}],
        ] as const) {
            const response = await dispatch(updater, {
                ...baseMessage(`x-${type}`),
                type,
                payload,
            } as any);
            expect((response as any).error).toBeDefined();
            expect((response as any).error.message).toMatch(/does not support/);
        }
    });

    it("pushes contract events straight to the channel", async () => {
        const manager = {
            onContractEvent: vi.fn((cb: any) => {
                eventCallback = cb;
                return vi.fn();
            }),
        };
        let eventCallback: ((event: any) => void) | undefined;
        const broadcast = vi.fn();
        (updater as any).readonlyWallet = {
            getContractManager: vi.fn().mockResolvedValue(manager),
        };
        (updater as any).channel = { broadcast };

        await (updater as any).ensureContractEventBroadcasting();

        const event = { type: "test", contractId: "c1" };
        eventCallback?.(event);

        expect(broadcast).toHaveBeenCalledWith({
            tag: updater.messageTag,
            type: "CONTRACT_EVENT",
            walletRequestBinding: TEST_BINDING,
            broadcast: true,
            payload: { event },
        });
        expect(await updater.tick(Date.now())).toEqual([]);
    });

    it("broadcasts contract events without subscriptions", async () => {
        const unsubscribe = vi.fn();
        let eventCallback: ((event: any) => void) | undefined;
        const manager = {
            onContractEvent: vi.fn((cb: any) => {
                eventCallback = cb;
                return unsubscribe;
            }),
        };
        (updater as any).readonlyWallet = {
            getContractManager: vi.fn().mockResolvedValue(manager),
        };

        await (updater as any).ensureContractEventBroadcasting();
        expect(manager.onContractEvent).toHaveBeenCalled();

        const event = { type: "test", contractId: "c1" };
        eventCallback?.(event);

        const tickResponses = await updater.tick(Date.now());
        expect(tickResponses).toEqual([
            {
                tag: updater.messageTag,
                type: "CONTRACT_EVENT",
                walletRequestBinding: TEST_BINDING,
                broadcast: true,
                payload: { event },
            },
        ]);
    });

    it("returns a tagged error for unknown message types", async () => {
        (updater as any).readonlyWallet = {};

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "UNKNOWN",
        } as any);

        expect(response.tag).toBe(updater.messageTag);
        expect(response.error).toBeInstanceOf(Error);
        expect(response.error?.message).toBe("Unknown message");
    });

    it("read operations work with readonly wallet only", async () => {
        (updater as any).readonlyWallet = {
            getAddress: vi.fn().mockResolvedValue(TEST_DEFAULT_ARK_ADDRESS),
            getBoardingAddress: vi.fn().mockResolvedValue("bc1-boarding"),
            getBoardingTxs: vi.fn().mockResolvedValue({
                boardingTxs: [],
                commitmentsToIgnore: new Set(),
            }),
            getContractManager: vi.fn().mockResolvedValue({
                getContracts: vi.fn().mockResolvedValue([]),
            }),
            getProviderConnectionState: vi
                .fn()
                .mockReturnValue({ mode: "online", source: "live", lastOnlineAt: 0 }),
            identity: {
                xOnlyPublicKey: vi.fn().mockResolvedValue(new Uint8Array([1])),
            },
        };
        (updater as any).walletRepository = {
            getVtxosPage: vi.fn().mockResolvedValue({ items: [] }),
            getSpendableVtxos: vi.fn().mockResolvedValue([]),
        };
        // wallet is NOT set — readonly only

        const addrRes = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_ADDRESS",
        } as any);
        expect(addrRes).toMatchObject({
            type: "ADDRESS",
            payload: { address: TEST_DEFAULT_ARK_ADDRESS },
        });

        const boardingRes = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_BOARDING_ADDRESS",
        } as any);
        expect(boardingRes).toMatchObject({
            type: "BOARDING_ADDRESS",
            payload: { address: "bc1-boarding" },
        });

        const historyRes = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_TRANSACTION_HISTORY",
        } as any);
        expect(historyRes).toMatchObject({
            type: "TRANSACTION_HISTORY",
            payload: { transactions: [] },
        });

        const statusRes = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_STATUS",
        } as any);
        expect(statusRes).toMatchObject({
            type: "WALLET_STATUS",
            payload: { walletInitialized: true },
        });
    });

    it("handles DELEGATE messages successfully", async () => {
        const vtxos = [
            { txid: "abc", vout: 0, value: 1000 },
            { txid: "def", vout: 1, value: 2000 },
        ];
        const delegateResult = {
            delegated: [{ txid: "abc", vout: 0 }],
            failed: [
                {
                    outpoints: [{ txid: "def", vout: 1 }],
                    error: "some error",
                },
            ],
        };
        const delegateSpy = vi.fn().mockResolvedValue(delegateResult);
        (updater as any).readonlyWallet = {};
        (updater as any).wallet = {
            getVtxos: vi.fn().mockResolvedValue(vtxos),
            getSpendableVtxos: vi.fn().mockResolvedValue(vtxos),
            logUngatedInputs: vi.fn().mockResolvedValue(undefined),
            getDelegateManager: vi.fn().mockResolvedValue({
                delegate: delegateSpy,
            }),
        };

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "DELEGATE",
            payload: {
                vtxoOutpoints: [
                    { txid: "abc", vout: 0 },
                    { txid: "def", vout: 1 },
                ],
                destination: "dest-addr",
            },
        } as any);

        expect(delegateSpy).toHaveBeenCalledWith(vtxos, "dest-addr", undefined);
        // Delegation hands spending authority away, so the crossing is reported
        // through the wallet's shared check rather than a local one-reason copy.
        expect((updater as any).wallet.logUngatedInputs).toHaveBeenCalledWith("delegate", vtxos);
        expect(response).toMatchObject({
            tag: updater.messageTag,
            type: "DELEGATE_SUCCESS",
            payload: {
                delegated: [{ txid: "abc", vout: 0 }],
                failed: [
                    {
                        outpoints: [{ txid: "def", vout: 1 }],
                        error: "some error",
                    },
                ],
            },
        });
    });

    it("handles DELEGATE with delegateAt timestamp", async () => {
        const vtxos = [{ txid: "abc", vout: 0, value: 1000 }];
        const delegateAt = 1700000000000;
        const delegateSpy = vi.fn().mockResolvedValue({
            delegated: [{ txid: "abc", vout: 0 }],
            failed: [],
        });
        (updater as any).readonlyWallet = {};
        (updater as any).wallet = {
            getVtxos: vi.fn().mockResolvedValue(vtxos),
            getSpendableVtxos: vi.fn().mockResolvedValue(vtxos),
            logUngatedInputs: vi.fn().mockResolvedValue(undefined),
            getDelegateManager: vi.fn().mockResolvedValue({
                delegate: delegateSpy,
            }),
        };

        await dispatch(updater, {
            ...baseMessage(),
            type: "DELEGATE",
            payload: {
                vtxoOutpoints: [{ txid: "abc", vout: 0 }],
                destination: "dest-addr",
                delegateAt,
            },
        } as any);

        expect(delegateSpy).toHaveBeenCalledWith(vtxos, "dest-addr", new Date(delegateAt));
    });

    it("DELEGATE filters vtxos by requested outpoints", async () => {
        const allVtxos = [
            { txid: "abc", vout: 0, value: 1000 },
            { txid: "xyz", vout: 2, value: 3000 },
        ];
        const delegateSpy = vi.fn().mockResolvedValue({
            delegated: [{ txid: "abc", vout: 0 }],
            failed: [],
        });
        (updater as any).readonlyWallet = {};
        (updater as any).wallet = {
            getVtxos: vi.fn().mockResolvedValue(allVtxos),
            getSpendableVtxos: vi.fn().mockResolvedValue(allVtxos),
            logUngatedInputs: vi.fn().mockResolvedValue(undefined),
            getDelegateManager: vi.fn().mockResolvedValue({ delegate: delegateSpy }),
        };

        await dispatch(updater, {
            ...baseMessage(),
            type: "DELEGATE",
            payload: {
                vtxoOutpoints: [{ txid: "abc", vout: 0 }],
                destination: "dest-addr",
            },
        } as any);

        // only the matching vtxo should be passed
        expect(delegateSpy).toHaveBeenCalledWith([allVtxos[0]], "dest-addr", undefined);
    });

    it("DELEGATE fails when delegateManager is not configured", async () => {
        (updater as any).readonlyWallet = {};
        (updater as any).wallet = {
            getVtxosPage: vi.fn().mockResolvedValue({ items: [] }),
            getSpendableVtxos: vi.fn().mockResolvedValue([]),
            getDelegateManager: vi.fn().mockResolvedValue(undefined),
        };

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "DELEGATE",
            payload: {
                vtxoOutpoints: [],
                destination: "dest-addr",
            },
        } as any);

        expect(response.error).toBeInstanceOf(Error);
        expect(response.error?.message).toBe("Delegate not configured");
    });

    it("DELEGATE fails with readonly wallet only", async () => {
        (updater as any).readonlyWallet = {};
        // wallet is NOT set — readonly only

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "DELEGATE",
            payload: {
                vtxoOutpoints: [],
                destination: "dest-addr",
            },
        } as any);

        expect(response.error).toBeInstanceOf(Error);
        expect(response.error?.message).toBe("Read-only wallet: operation requires signing");
    });

    it("GET_DELEGATE_INFO returns delegate info", async () => {
        const info = {
            pubkey: "02abc",
            fee: "100",
            delegateAddress: "tark1addr",
            delegatorAddress: "tark1addr",
        };
        (updater as any).readonlyWallet = {};
        (updater as any).wallet = {
            getDelegateManager: vi.fn().mockResolvedValue({
                getDelegateInfo: vi.fn().mockResolvedValue(info),
            }),
        };

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_DELEGATE_INFO",
        } as any);

        expect(response).toMatchObject({
            tag: updater.messageTag,
            type: "DELEGATE_INFO",
            payload: { info },
        });
    });

    it("GET_DELEGATE_INFO fails when delegateManager is not configured", async () => {
        (updater as any).readonlyWallet = {};
        (updater as any).wallet = {
            getDelegateManager: vi.fn().mockResolvedValue(undefined),
        };

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_DELEGATE_INFO",
        } as any);

        expect(response.error).toBeInstanceOf(Error);
        expect(response.error?.message).toBe("Delegate not configured");
    });

    it("handles RECOVER_VTXOS messages", async () => {
        const vtxoManager = {
            recoverVtxos: vi.fn().mockResolvedValue("recover-txid"),
        };
        (updater as any).readonlyWallet = {};
        (updater as any).wallet = {
            getVtxoManager: vi.fn().mockResolvedValue(vtxoManager),
        };

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "RECOVER_VTXOS",
        } as any);

        expect(vtxoManager.recoverVtxos).toHaveBeenCalledWith(expect.any(Function));
        expect(response).toMatchObject({
            tag: updater.messageTag,
            type: "RECOVER_VTXOS_SUCCESS",
            payload: { txid: "recover-txid" },
        });
    });

    it("RECOVER_VTXOS pushes settlement events straight to the channel", async () => {
        // The three progress cases share a shape; one channel-wired variant
        // covers them.
        const event = { type: "batch_started", id: "b1" };
        const broadcast = vi.fn();
        const vtxoManager = {
            recoverVtxos: vi.fn().mockImplementation(async (cb: any) => {
                cb(event);
                return "recover-txid";
            }),
        };
        (updater as any).readonlyWallet = {};
        (updater as any).wallet = {
            getVtxoManager: vi.fn().mockResolvedValue(vtxoManager),
        };
        (updater as any).channel = { broadcast };

        await dispatch(updater, {
            ...baseMessage("r1"),
            type: "RECOVER_VTXOS",
        } as any);

        expect(broadcast).toHaveBeenCalledWith({
            tag: updater.messageTag,
            id: "r1",
            type: "RECOVER_VTXOS_EVENT",
            walletRequestBinding: TEST_BINDING,
            payload: event,
        });
        expect(await updater.tick(Date.now())).toEqual([]);
    });

    it("RECOVER_VTXOS forwards settlement events via tick", async () => {
        const event = { type: "batch_started", id: "b1" };
        const vtxoManager = {
            recoverVtxos: vi.fn().mockImplementation(async (cb: any) => {
                cb(event);
                return "recover-txid";
            }),
        };
        (updater as any).readonlyWallet = {};
        (updater as any).wallet = {
            getVtxoManager: vi.fn().mockResolvedValue(vtxoManager),
        };

        await dispatch(updater, {
            ...baseMessage("r1"),
            type: "RECOVER_VTXOS",
        } as any);

        const tickResponses = await updater.tick(Date.now());
        expect(tickResponses).toEqual([
            {
                tag: updater.messageTag,
                id: "r1",
                type: "RECOVER_VTXOS_EVENT",
                walletRequestBinding: TEST_BINDING,
                payload: event,
            },
        ]);
    });

    it("handles GET_RECOVERABLE_BALANCE messages", async () => {
        const balance = {
            recoverable: 5000n,
            subdust: 100n,
            includesSubdust: true,
            vtxoCount: 3,
        };
        const vtxoManager = {
            getRecoverableBalance: vi.fn().mockResolvedValue(balance),
        };
        (updater as any).readonlyWallet = {};
        (updater as any).wallet = {
            getVtxoManager: vi.fn().mockResolvedValue(vtxoManager),
        };

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_RECOVERABLE_BALANCE",
        } as any);

        expect(vtxoManager.getRecoverableBalance).toHaveBeenCalled();
        expect(response).toMatchObject({
            tag: updater.messageTag,
            type: "RECOVERABLE_BALANCE",
            payload: {
                recoverable: "5000",
                subdust: "100",
                includesSubdust: true,
                vtxoCount: 3,
            },
        });
    });

    it("handles GET_EXPIRING_VTXOS messages", async () => {
        const vtxos = [{ txid: "v1", vout: 0, value: 1000 }];
        const vtxoManager = {
            getExpiringVtxos: vi.fn().mockResolvedValue(vtxos),
        };
        (updater as any).readonlyWallet = {};
        (updater as any).wallet = {
            getVtxoManager: vi.fn().mockResolvedValue(vtxoManager),
        };

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_EXPIRING_VTXOS",
            payload: { thresholdMs: 86400000 },
        } as any);

        expect(vtxoManager.getExpiringVtxos).toHaveBeenCalledWith(86400000);
        expect(response).toMatchObject({
            tag: updater.messageTag,
            type: "EXPIRING_VTXOS",
            payload: { vtxos },
        });
    });

    it("handles GET_EXPIRING_VTXOS without thresholdMs", async () => {
        const vtxoManager = {
            getExpiringVtxos: vi.fn().mockResolvedValue([]),
        };
        (updater as any).readonlyWallet = {};
        (updater as any).wallet = {
            getVtxoManager: vi.fn().mockResolvedValue(vtxoManager),
        };

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_EXPIRING_VTXOS",
            payload: {},
        } as any);

        expect(vtxoManager.getExpiringVtxos).toHaveBeenCalledWith(undefined);
        expect(response).toMatchObject({
            tag: updater.messageTag,
            type: "EXPIRING_VTXOS",
            payload: { vtxos: [] },
        });
    });

    it("handles RENEW_VTXOS messages", async () => {
        const vtxoManager = {
            renewVtxos: vi.fn().mockResolvedValue("renew-txid"),
        };
        (updater as any).readonlyWallet = {};
        (updater as any).wallet = {
            getVtxoManager: vi.fn().mockResolvedValue(vtxoManager),
        };

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "RENEW_VTXOS",
        } as any);

        expect(vtxoManager.renewVtxos).toHaveBeenCalledWith(expect.any(Function), undefined);
        expect(response).toMatchObject({
            tag: updater.messageTag,
            type: "RENEW_VTXOS_SUCCESS",
            payload: { txid: "renew-txid" },
        });
    });

    it("handles RENEW_VTXOS messages with a thresholdSeconds payload", async () => {
        const thresholdSeconds = 3600;
        const vtxoManager = {
            renewVtxos: vi.fn().mockResolvedValue("renew-txid"),
        };
        (updater as any).readonlyWallet = {};
        (updater as any).wallet = {
            getVtxoManager: vi.fn().mockResolvedValue(vtxoManager),
        };

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "RENEW_VTXOS",
            payload: { thresholdSeconds },
        } as any);

        expect(vtxoManager.renewVtxos).toHaveBeenCalledWith(expect.any(Function), {
            thresholdSeconds,
        });
        expect(response).toMatchObject({
            tag: updater.messageTag,
            type: "RENEW_VTXOS_SUCCESS",
            payload: { txid: "renew-txid" },
        });
    });

    it("RENEW_VTXOS forwards settlement events via tick", async () => {
        const event = { type: "batch_finalized", id: "b2" };
        const vtxoManager = {
            renewVtxos: vi.fn().mockImplementation(async (cb: any) => {
                cb(event);
                return "renew-txid";
            }),
        };
        (updater as any).readonlyWallet = {};
        (updater as any).wallet = {
            getVtxoManager: vi.fn().mockResolvedValue(vtxoManager),
        };

        await dispatch(updater, {
            ...baseMessage("n1"),
            type: "RENEW_VTXOS",
        } as any);

        const tickResponses = await updater.tick(Date.now());
        expect(tickResponses).toEqual([
            {
                tag: updater.messageTag,
                id: "n1",
                type: "RENEW_VTXOS_EVENT",
                walletRequestBinding: TEST_BINDING,
                payload: event,
            },
        ]);
    });

    it("handles GET_EXPIRED_BOARDING_UTXOS messages", async () => {
        const utxos = [{ txid: "tx1", vout: 0, value: 5000, status: { confirmed: true } }];
        const vtxoManager = {
            getExpiredBoardingUtxos: vi.fn().mockResolvedValue(utxos),
        };
        (updater as any).readonlyWallet = {};
        (updater as any).wallet = {
            getVtxoManager: vi.fn().mockResolvedValue(vtxoManager),
        };

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_EXPIRED_BOARDING_UTXOS",
        } as any);

        expect(vtxoManager.getExpiredBoardingUtxos).toHaveBeenCalled();
        expect(response).toMatchObject({
            tag: updater.messageTag,
            type: "EXPIRED_BOARDING_UTXOS",
            payload: { utxos },
        });
    });

    it("handles SWEEP_EXPIRED_BOARDING_UTXOS messages", async () => {
        const vtxoManager = {
            sweepExpiredBoardingUtxos: vi.fn().mockResolvedValue("sweep-txid"),
        };
        (updater as any).readonlyWallet = {};
        (updater as any).wallet = {
            getVtxoManager: vi.fn().mockResolvedValue(vtxoManager),
        };

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "SWEEP_EXPIRED_BOARDING_UTXOS",
        } as any);

        expect(vtxoManager.sweepExpiredBoardingUtxos).toHaveBeenCalled();
        expect(response).toMatchObject({
            tag: updater.messageTag,
            type: "SWEEP_EXPIRED_BOARDING_UTXOS_SUCCESS",
            payload: { txid: "sweep-txid" },
        });
    });

    it("handles COSIGN_ONCHAIN_TX and SEND_ONCHAIN as long-running wallet calls", async () => {
        const wallet = {
            cosignOnchainTx: vi.fn().mockResolvedValue("cosign-txid"),
            sendOnchain: vi.fn().mockResolvedValue("send-txid"),
        };
        (updater as any).readonlyWallet = {};
        (updater as any).wallet = wallet;
        const params = { outputs: [{ address: "bc1-dest", amount: 1_000 }] };
        const cosign = {
            ...baseMessage(),
            type: "COSIGN_ONCHAIN_TX",
            payload: { psbt: "cHNidP8=" },
        };
        const send = { ...baseMessage(), type: "SEND_ONCHAIN", payload: params };

        expect(await dispatch(updater, cosign as any)).toMatchObject({
            type: "COSIGN_ONCHAIN_TX_SUCCESS",
            payload: { txid: "cosign-txid" },
        });
        expect(await dispatch(updater, send as any)).toMatchObject({
            type: "SEND_ONCHAIN_SUCCESS",
            payload: { txid: "send-txid" },
        });
        expect(wallet.cosignOnchainTx).toHaveBeenCalledWith("cHNidP8=");
        expect(wallet.sendOnchain).toHaveBeenCalledWith(params);
        expect(updater.isLongRunning(cosign as any)).toBe(true);
        expect(updater.isLongRunning(send as any)).toBe(true);
    });

    it("answers CAN_SEND_ONCHAIN from canSendOnchain, never from sendOnchain", async () => {
        const wallet = {
            canSendOnchain: vi.fn().mockResolvedValue(true),
            sendOnchain: vi.fn(),
        };
        (updater as any).readonlyWallet = {};
        (updater as any).wallet = wallet;
        const params = { outputs: [{ address: "bc1-dest", amount: 1_000 }] };
        const message = { ...baseMessage(), type: "CAN_SEND_ONCHAIN", payload: params };

        expect(await dispatch(updater, message as any)).toMatchObject({
            type: "CAN_SEND_ONCHAIN_SUCCESS",
            payload: { can: true },
        });
        expect(wallet.canSendOnchain).toHaveBeenCalledWith(params);
        expect(wallet.sendOnchain).not.toHaveBeenCalled();
        expect(updater.isLongRunning(message as any)).toBe(false);
    });

    it("returns a SEND_ONCHAIN failure as the response error", async () => {
        (updater as any).readonlyWallet = {};
        (updater as any).wallet = {
            sendOnchain: vi.fn().mockRejectedValue(new Error("insufficient onchain funds")),
        };
        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "SEND_ONCHAIN",
            payload: { outputs: [] },
        } as any);
        expect(response.error?.message).toBe("insufficient onchain funds");
    });

    // A per-leg migration report (send VTXO leg + settle boarding leg) carrying
    // bigint cutoff dates at every nesting level the wire envelope must reach.
    const perLegReport = {
        rotated: true,
        vtxos: {
            txid: "vtxo-send-txid",
            migrated: [
                { txid: "v1", vout: 0, value: 5000, signerPubKey: "bb", cutoffDate: 1700000000n },
            ],
            deferred: 2,
        },
        boarding: {
            txid: "boarding-settle-txid",
            migrated: [{ txid: "b1", vout: 0, value: 6000, signerPubKey: "bb" }],
            oversized: [{ txid: "b2", vout: 1, value: 99999, signerPubKey: "bb" }],
        },
        expired: [{ txid: "v2", vout: 1, value: 9000, signerPubKey: "ff", cutoffDate: 123n }],
        signers: [
            {
                signerPubKey: "bb",
                status: "migratable",
                cutoffDate: 1700000000n,
                secondsUntilCutoff: 3600,
                vtxoCount: 1,
                totalValue: 5000,
                boardingCount: 1,
                boardingValue: 6000,
                recoverableCount: 0,
                recoverableValue: 0,
                awaitingSweepCount: 0,
                awaitingSweepValue: 0,
            },
        ],
    };

    it("handles MIGRATE_DEPRECATED_SIGNER_VTXOS and serializes the per-leg report's bigints", async () => {
        const vtxoManager = {
            migrateDeprecatedSignerVtxos: vi.fn().mockResolvedValue(perLegReport),
        };
        (updater as any).readonlyWallet = {};
        (updater as any).wallet = {
            getVtxoManager: vi.fn().mockResolvedValue(vtxoManager),
        };

        const response = (await dispatch(updater, {
            ...baseMessage(),
            type: "MIGRATE_DEPRECATED_SIGNER_VTXOS",
        } as any)) as any;

        expect(vtxoManager.migrateDeprecatedSignerVtxos).toHaveBeenCalledWith({
            eventCallback: expect.any(Function),
        });
        expect(response.type).toBe("MIGRATE_DEPRECATED_SIGNER_VTXOS_SUCCESS");
        const wire = response.payload.report;
        // Per-leg shape mirrors one-to-one; bigints stringified for transport.
        expect(wire.rotated).toBe(true);
        expect(wire.vtxos.txid).toBe("vtxo-send-txid");
        expect(wire.vtxos.migrated[0].cutoffDate).toBe("1700000000");
        expect(wire.vtxos.deferred).toBe(2);
        expect(wire.boarding.txid).toBe("boarding-settle-txid");
        expect(wire.boarding.oversized[0].value).toBe(99999);
        expect(wire.expired[0].cutoffDate).toBe("123");
        expect(wire.signers[0].cutoffDate).toBe("1700000000");
    });

    it("round-trips the nested per-leg report through serialize/deserialize", () => {
        const restored = deserializeMigrationReport(serializeMigrationReport(perLegReport as any));
        expect(restored).toEqual(perLegReport);
    });

    it("MIGRATE_DEPRECATED_SIGNER_VTXOS forwards settlement events via tick", async () => {
        const event = { type: "batch_started", id: "b1" };
        const report = { rotated: false, expired: [], signers: [] };
        const vtxoManager = {
            migrateDeprecatedSignerVtxos: vi.fn().mockImplementation(async (options: any) => {
                options.eventCallback(event);
                return report;
            }),
        };
        (updater as any).readonlyWallet = {};
        (updater as any).wallet = {
            getVtxoManager: vi.fn().mockResolvedValue(vtxoManager),
        };

        const response = (await dispatch(updater, {
            ...baseMessage("m1"),
            type: "MIGRATE_DEPRECATED_SIGNER_VTXOS",
        } as any)) as any;

        expect(response.type).toBe("MIGRATE_DEPRECATED_SIGNER_VTXOS_SUCCESS");

        const tickResponses = await updater.tick(Date.now());
        expect(tickResponses).toEqual([
            {
                tag: updater.messageTag,
                id: "m1",
                type: "MIGRATE_DEPRECATED_SIGNER_VTXOS_EVENT",
                walletRequestBinding: TEST_BINDING,
                payload: event,
            },
        ]);
    });

    it("handles GET_DEPRECATED_SIGNER_STATUS and serializes signer cutoffs", async () => {
        const signers = [
            {
                signerPubKey: "bb",
                status: "dueNow",
                cutoffDate: undefined,
                vtxoCount: 2,
                totalValue: 8000,
            },
        ];
        const vtxoManager = {
            getDeprecatedSignerStatus: vi.fn().mockResolvedValue(signers),
        };
        (updater as any).readonlyWallet = {};
        (updater as any).wallet = {
            getVtxoManager: vi.fn().mockResolvedValue(vtxoManager),
        };

        const response = (await dispatch(updater, {
            ...baseMessage(),
            type: "GET_DEPRECATED_SIGNER_STATUS",
        } as any)) as any;

        expect(vtxoManager.getDeprecatedSignerStatus).toHaveBeenCalled();
        expect(response.type).toBe("DEPRECATED_SIGNER_STATUS");
        expect(response.payload.signers[0]).toMatchObject({
            signerPubKey: "bb",
            status: "dueNow",
            vtxoCount: 2,
            totalValue: 8000,
        });
        expect(response.payload.signers[0].cutoffDate).toBeUndefined();
    });

    it("handles RESTORE_WALLET messages and forwards gapLimit", async () => {
        const restoreSpy = vi.fn().mockResolvedValue(undefined);
        (updater as any).readonlyWallet = {};
        (updater as any).wallet = { restore: restoreSpy };

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "RESTORE_WALLET",
            payload: { gapLimit: 50 },
        } as any);

        expect(restoreSpy).toHaveBeenCalledWith({ gapLimit: 50 });
        expect(response).toMatchObject({
            tag: updater.messageTag,
            id: "1",
            type: "RESTORE_WALLET_SUCCESS",
        });
    });

    it("handles RESTORE_WALLET messages without gapLimit", async () => {
        const restoreSpy = vi.fn().mockResolvedValue(undefined);
        (updater as any).readonlyWallet = {};
        (updater as any).wallet = { restore: restoreSpy };

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "RESTORE_WALLET",
            payload: {},
        } as any);

        expect(restoreSpy).toHaveBeenCalledWith({});
        expect(response).toMatchObject({
            tag: updater.messageTag,
            type: "RESTORE_WALLET_SUCCESS",
        });
    });

    it("RESTORE_WALLET serializes AggregateError into a structured envelope", async () => {
        const child1 = new Error("handler-a-failed");
        child1.name = "HandlerAError";
        const child2 = new Error("handler-b-failed");
        const aggregate = new AggregateError([child1, child2], "restore failed");
        (updater as any).readonlyWallet = {};
        (updater as any).wallet = {
            restore: vi.fn().mockRejectedValue(aggregate),
        };

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "RESTORE_WALLET",
            payload: { gapLimit: 20 },
        } as any);

        expect(response.error).toMatchObject({
            name: "AggregateError",
            message: "restore failed",
            errors: [
                { name: "HandlerAError", message: "handler-a-failed" },
                { name: "Error", message: "handler-b-failed" },
            ],
        });
    });

    it("RESTORE_WALLET propagates non-AggregateError failures through the standard error path", async () => {
        const err = new Error("oh no");
        (updater as any).readonlyWallet = {};
        (updater as any).wallet = {
            restore: vi.fn().mockRejectedValue(err),
        };

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "RESTORE_WALLET",
            payload: {},
        } as any);

        expect(response.error).toBeInstanceOf(Error);
        expect(response.error?.message).toBe("oh no");
    });

    it("RESTORE_WALLET rejects on readonly wallet", async () => {
        (updater as any).readonlyWallet = {};
        // wallet is NOT set — readonly only

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "RESTORE_WALLET",
            payload: {},
        } as any);

        expect(response.error).toBeInstanceOf(Error);
        expect(response.error?.message).toBe("Read-only wallet: operation requires signing");
    });

    it("isLongRunning returns true for RESTORE_WALLET", () => {
        expect(
            updater.isLongRunning({
                ...baseMessage(),
                type: "RESTORE_WALLET",
                payload: {},
            } as any),
        ).toBe(true);
    });

    it.each([
        ["create", true, { action: "create", amount: 5000 }],
        ["claim", true, { action: "claim", token: "t" }],
        ["get", false, { action: "get", token: "t" }],
        ["activities", false, { action: "activities", records: [] }],
        ["reveal", false, { action: "reveal", token: "t" }],
    ])("isLongRunning for ARKADE_CASH %s is %s", (_name, expected, payload) => {
        expect(
            updater.isLongRunning({
                ...baseMessage(),
                type: "ARKADE_CASH",
                payload,
            } as any),
        ).toBe(expected);
    });

    it("eagerly starts VtxoManager on wallet initialization", async () => {
        const getVtxoManagerSpy = vi.fn().mockResolvedValue({});
        (updater as any).readonlyWallet = {
            getAddress: vi.fn().mockResolvedValue(TEST_DEFAULT_ARK_ADDRESS),
            getBoardingAddress: vi.fn().mockResolvedValue("bc1-boarding"),
            getBoardingAddresses: vi.fn().mockResolvedValue(["bc1-boarding"]),
            getBoardingUtxos: vi.fn().mockResolvedValue([]),
            boardingTapscript: { options: { serverPubKey: TEST_SERVER_PUB_KEY } },
            getBoardingUtxosForSigners: vi.fn().mockResolvedValue([]),
            getBoardingTxs: vi.fn().mockResolvedValue({
                boardingTxs: [],
                commitmentsToIgnore: new Set(),
            }),
            onchainProvider: {
                getCoins: vi.fn().mockResolvedValue([]),
            },
            notifyIncomingFunds: vi.fn().mockResolvedValue(vi.fn()),
            getContractManager: vi.fn().mockResolvedValue({
                getContracts: vi.fn().mockResolvedValue([]),
                onContractEvent: vi.fn().mockReturnValue(vi.fn()),
                syncOnchain: vi.fn().mockResolvedValue(undefined),
            }),
        };
        (updater as any).wallet = {
            getVtxoManager: getVtxoManagerSpy,
            finalizePendingTxs: vi.fn().mockResolvedValue({ pending: [], finalized: [] }),
        };
        (updater as any).arkProvider = {};
        (updater as any).indexerProvider = {};
        (updater as any).walletRepository = {
            getVtxosPage: vi.fn().mockResolvedValue({ items: [] }),
            getSpendableVtxos: vi.fn().mockResolvedValue([]),
            saveVtxos: vi.fn().mockResolvedValue(undefined),
            saveTransactions: vi.fn().mockResolvedValue(undefined),
        };

        await (updater as any).onWalletInitialized(fixtureContext(updater));

        expect(getVtxoManagerSpy).toHaveBeenCalled();
    });

    it("does not start VtxoManager for readonly wallets", async () => {
        (updater as any).readonlyWallet = {
            getAddress: vi.fn().mockResolvedValue(TEST_DEFAULT_ARK_ADDRESS),
            getBoardingAddress: vi.fn().mockResolvedValue("bc1-boarding"),
            getBoardingAddresses: vi.fn().mockResolvedValue(["bc1-boarding"]),
            getBoardingUtxos: vi.fn().mockResolvedValue([]),
            boardingTapscript: { options: { serverPubKey: TEST_SERVER_PUB_KEY } },
            getBoardingUtxosForSigners: vi.fn().mockResolvedValue([]),
            getBoardingTxs: vi.fn().mockResolvedValue({
                boardingTxs: [],
                commitmentsToIgnore: new Set(),
            }),
            onchainProvider: {
                getCoins: vi.fn().mockResolvedValue([]),
            },
            notifyIncomingFunds: vi.fn().mockResolvedValue(vi.fn()),
            getContractManager: vi.fn().mockResolvedValue({
                getContracts: vi.fn().mockResolvedValue([]),
                onContractEvent: vi.fn().mockReturnValue(vi.fn()),
                syncOnchain: vi.fn().mockResolvedValue(undefined),
            }),
        };
        // wallet is NOT set — readonly only
        (updater as any).arkProvider = {};
        (updater as any).indexerProvider = {};
        (updater as any).walletRepository = {
            getVtxosPage: vi.fn().mockResolvedValue({ items: [] }),
            getSpendableVtxos: vi.fn().mockResolvedValue([]),
            saveVtxos: vi.fn().mockResolvedValue(undefined),
            saveTransactions: vi.fn().mockResolvedValue(undefined),
        };

        // Should not throw — just skips VtxoManager startup
        await (updater as any).onWalletInitialized(fixtureContext(updater));
    });

    it("vtxo manager operations fail with readonly wallet only", async () => {
        (updater as any).readonlyWallet = {};
        // wallet is NOT set — readonly only

        const recoverRes = await dispatch(updater, {
            ...baseMessage(),
            type: "RECOVER_VTXOS",
        } as any);
        expect(recoverRes.error).toBeInstanceOf(Error);
        expect(recoverRes.error?.message).toBe("Read-only wallet: operation requires signing");

        const renewRes = await dispatch(updater, {
            ...baseMessage(),
            type: "RENEW_VTXOS",
        } as any);
        expect(renewRes.error).toBeInstanceOf(Error);
        expect(renewRes.error?.message).toBe("Read-only wallet: operation requires signing");

        const sweepRes = await dispatch(updater, {
            ...baseMessage(),
            type: "SWEEP_EXPIRED_BOARDING_UTXOS",
        } as any);
        expect(sweepRes.error).toBeInstanceOf(Error);
        expect(sweepRes.error?.message).toBe("Read-only wallet: operation requires signing");
    });

    it("signing operations fail with readonly wallet only", async () => {
        (updater as any).readonlyWallet = {};
        // wallet is NOT set — readonly only

        const settleRes = await dispatch(updater, {
            ...baseMessage(),
            type: "SETTLE",
            payload: {},
        } as any);
        expect(settleRes.error).toBeInstanceOf(Error);
        expect(settleRes.error?.message).toBe("Read-only wallet: operation requires signing");

        const sendRes = await dispatch(updater, {
            ...baseMessage(),
            type: "SEND",
            payload: { recipients: [{ address: "addr", amount: 1 }] },
        } as any);
        expect(sendRes.error).toBeInstanceOf(Error);
        expect(sendRes.error?.message).toBe("Read-only wallet: operation requires signing");

        const signRes = await dispatch(updater, {
            ...baseMessage(),
            type: "SIGN_TRANSACTION",
            payload: { tx: {} },
        } as any);
        expect(signRes.error).toBeInstanceOf(Error);
        expect(signRes.error?.message).toBe("Read-only wallet: operation requires signing");
    });

    it("stop() disposes the wallet and clears references", async () => {
        const disposeSpy = vi.fn().mockResolvedValue(undefined);
        const unsubIncoming = vi.fn();
        const unsubContract = vi.fn();
        (updater as any).wallet = { dispose: disposeSpy };
        (updater as any).readonlyWallet = {};
        (updater as any).arkProvider = {};
        (updater as any).indexerProvider = {};
        (updater as any).incomingFundsSubscription = unsubIncoming;
        (updater as any).contractEventsSubscription = unsubContract;

        await updater.stop();

        expect(unsubIncoming).toHaveBeenCalled();
        expect(unsubContract).toHaveBeenCalled();
        expect(disposeSpy).toHaveBeenCalled();
        expect((updater as any).wallet).toBeUndefined();
        expect((updater as any).readonlyWallet).toBeUndefined();
        expect((updater as any).arkProvider).toBeUndefined();
        expect((updater as any).indexerProvider).toBeUndefined();
        expect((updater as any).incomingFundsSubscription).toBeUndefined();
        expect((updater as any).contractEventsSubscription).toBeUndefined();
    });

    it("stop() disposes readonly wallet when no signing wallet", async () => {
        const disposeSpy = vi.fn().mockResolvedValue(undefined);
        (updater as any).readonlyWallet = { dispose: disposeSpy };

        await updater.stop();

        expect(disposeSpy).toHaveBeenCalled();
        expect((updater as any).readonlyWallet).toBeUndefined();
    });

    it("stop() is safe to call when not initialized", async () => {
        await expect(updater.stop()).resolves.toBeUndefined();
    });
});

describe("WalletMessageHandler repo-backed reads", () => {
    let updater: WalletMessageHandler;
    let walletRepo: InMemoryWalletRepository;
    let mockIndexer: ReturnType<typeof createMockIndexerProvider>;

    const baseMessage = (id: string = "1") => ({
        id,
        tag: DEFAULT_MESSAGE_TAG,
    });

    const setupHandler = (contracts: any[] = [], intents?: InMemoryBatchRegistrationRepository) => {
        mockIndexer = createMockIndexerProvider();
        walletRepo = new InMemoryWalletRepository();

        (updater as any).readonlyWallet = {
            getAddress: vi.fn().mockResolvedValue(TEST_DEFAULT_ARK_ADDRESS),
            getBoardingAddress: vi.fn().mockResolvedValue("boarding-address"),
            getBoardingAddresses: vi.fn().mockResolvedValue(["boarding-address"]),
            getBoardingUtxos: vi.fn().mockResolvedValue([]),
            boardingTapscript: { options: { serverPubKey: TEST_SERVER_PUB_KEY } },
            getBoardingUtxosForSigners: vi.fn().mockResolvedValue([]),
            getBoardingTxs: vi.fn().mockResolvedValue({
                boardingTxs: [],
                commitmentsToIgnore: new Set(),
            }),
            dustAmount: 546n,
            ...(intents ? { intentRepository: intents } : {}),
            pendingRecoveryOutpoints: vi.fn().mockResolvedValue(new Set<string>()),
            pendingRecoveryOutpointsIn: vi.fn().mockReturnValue(new Set<string>()),
            getContractManager: vi.fn().mockResolvedValue({
                getContracts: vi.fn().mockResolvedValue(contracts),
                onContractEvent: vi.fn().mockReturnValue(vi.fn()),
                syncOnchain: vi.fn().mockResolvedValue(undefined),
            }),
            onchainProvider: {
                getCoins: vi.fn().mockResolvedValue([]),
            },
            notifyIncomingFunds: vi.fn().mockResolvedValue(vi.fn()),
        };
        (updater as any).arkProvider = {};
        (updater as any).indexerProvider = mockIndexer;
        (updater as any).walletRepository = walletRepo;
    };

    beforeEach(() => {
        updater = new WalletMessageHandler();
        (updater as any).walletRequestBinding = TEST_BINDING;
    });

    it("GET_VTXOS reads from repository, not indexer", async () => {
        setupHandler();
        const vtxo = createMockExtendedVtxo({
            txid: "aa".repeat(32),
            value: 50000,
        });
        await walletRepo.saveVtxos(TEST_DEFAULT_ARK_ADDRESS, [vtxo]);

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_VTXOS",
            payload: { filter: { withRecoverable: true } },
        } as any);

        expect(mockIndexer.getVtxos).not.toHaveBeenCalled();
        expect(response).toMatchObject({
            type: "VTXOS",
            payload: {
                vtxos: expect.arrayContaining([
                    expect.objectContaining({
                        txid: "aa".repeat(32),
                    }),
                ]),
            },
        });
    });

    it("GET_VTXOS collects every repository page with the unspent-only read option", async () => {
        setupHandler();
        const first = createMockExtendedVtxo({
            txid: "08".repeat(32),
            value: 50000,
        });
        const second = createMockExtendedVtxo({
            txid: "09".repeat(32),
            value: 50000,
        });
        const readPage = vi
            .spyOn(walletRepo, "getVtxosForScriptPage")
            .mockResolvedValueOnce({
                items: [{ address: TEST_DEFAULT_ARK_ADDRESS, vtxo: first }],
                nextCursor: {
                    address: TEST_DEFAULT_ARK_ADDRESS,
                    txid: first.txid,
                    vout: first.vout,
                },
            })
            .mockResolvedValueOnce({
                items: [{ address: TEST_DEFAULT_ARK_ADDRESS, vtxo: second }],
            });

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_VTXOS",
            payload: {},
        } as any);

        expect((response as any).payload.vtxos.map((v: any) => v.txid).sort()).toEqual([
            first.txid,
            second.txid,
        ]);
        expect(readPage).toHaveBeenCalledTimes(2);
        expect(readPage.mock.calls.map(([, , options]) => options)).toEqual([
            { unspentOnly: true },
            { unspentOnly: true },
        ]);
    });

    it("GET_VTXOS applies the same per-field filter defaults as Wallet.getVtxos", async () => {
        setupHandler();
        const live = createMockExtendedVtxo({
            txid: "01".repeat(32),
            value: 50000,
        });
        const swept = createMockExtendedVtxo({
            txid: "02".repeat(32),
            value: 50000,
            isSwept: true,
        });
        const expired = createMockExtendedVtxo({
            txid: "03".repeat(32),
            value: 50000,
            expiresAt: new Date(Date.now() - 60_000),
        });
        const subdust = createMockExtendedVtxo({
            txid: "04".repeat(32),
            value: 100,
        });
        const spent = createMockExtendedVtxo({
            txid: "05".repeat(32),
            value: 50000,
            isSpent: true,
        });
        const unrolled = createMockExtendedVtxo({
            txid: "06".repeat(32),
            value: 50000,
            isSpent: false,
            isUnrolled: true,
        });
        const spentUnrolled = createMockExtendedVtxo({
            txid: "07".repeat(32),
            value: 50000,
            isSpent: true,
            isUnrolled: true,
        });
        await walletRepo.saveVtxos(TEST_DEFAULT_ARK_ADDRESS, [
            live,
            swept,
            expired,
            subdust,
            spent,
            unrolled,
            spentUnrolled,
        ]);

        const txids = (...vtxos: (typeof live)[]) => vtxos.map((v) => v.txid).sort();
        const get = async (filter?: Record<string, boolean>) =>
            (
                (await dispatch(updater, {
                    ...baseMessage(),
                    type: "GET_VTXOS",
                    payload: filter === undefined ? {} : { filter },
                } as any)) as any
            ).payload.vtxos
                .map((v: any) => v.txid)
                .sort();

        const defaultIds = txids(live, swept, expired, subdust);
        expect(await get()).toEqual(defaultIds);
        expect(await get({})).toEqual(defaultIds);
        expect(await get({ withRecoverable: true })).toEqual(defaultIds);
        expect(await get({ withRecoverable: false })).toEqual(txids(live, subdust));
        expect(await get({ withUnrolled: true })).toEqual(
            txids(live, swept, expired, subdust, unrolled, spentUnrolled),
        );
        expect(await get({ withRecoverable: false, withUnrolled: true })).toEqual(
            txids(live, subdust, unrolled, spentUnrolled),
        );
    });

    it("GET_BALANCE and GET_VTXOS read no spent rows unless unrolled coins are asked for", async () => {
        setupHandler();
        const settled = { value: 50000, virtualStatus: { state: "settled" as const } };
        const live = createMockExtendedVtxo({ ...settled, txid: "aa".repeat(32) });
        const spent = createMockExtendedVtxo({
            ...settled,
            txid: "bb".repeat(32),
            isSpent: true,
            spentBy: "cc".repeat(32),
        });
        const exited = createMockExtendedVtxo({
            ...settled,
            txid: "dd".repeat(32),
            isSpent: true,
            spentBy: "ee".repeat(32),
            isUnrolled: true,
        });
        await walletRepo.saveVtxos(TEST_DEFAULT_ARK_ADDRESS, [live, spent, exited]);
        const reads = vi.spyOn(walletRepo, "getVtxosForScriptPage");
        const send = (id: string, type: string, payload?: unknown) =>
            dispatch(updater, { ...baseMessage(id), type, payload } as any);

        await send("1", "GET_BALANCE");
        await send("2", "GET_VTXOS", { filter: { withRecoverable: true } });
        const rowsRead = (await Promise.all(reads.mock.results.map((result) => result.value)))
            .flatMap((page) => page.items)
            .map((row) => row.vtxo.txid);
        expect(rowsRead).toContain(live.txid);
        expect(rowsRead).not.toContain(spent.txid);

        const unrolled = await send("3", "GET_VTXOS", { filter: { withUnrolled: true } });
        expect((unrolled as any).payload.vtxos.map((v: any) => v.txid)).toContain(exited.txid);
        reads.mockRestore();
    });

    it("GET_VTXOS surfaces unrolled VTXOs the spend-axis tests would have dropped", async () => {
        setupHandler();
        const exitedSwept = createMockExtendedVtxo({
            txid: "aa".repeat(32),
            value: 50000,
            isUnrolled: true,
        });
        const exitedExpired = createMockExtendedVtxo({
            txid: "bb".repeat(32),
            value: 50000,
            expiresAt: new Date(Date.now() - 60000),
            isUnrolled: true,
        });
        const exitedSpent = createMockExtendedVtxo({
            txid: "cc".repeat(32),
            value: 50000,
            isSpent: true,
            isUnrolled: true,
        });
        await walletRepo.saveVtxos(TEST_DEFAULT_ARK_ADDRESS, [
            exitedSwept,
            exitedExpired,
            exitedSpent,
        ]);

        const get = async (filter: Record<string, boolean>) =>
            (
                (await dispatch(updater, {
                    ...baseMessage(),
                    type: "GET_VTXOS",
                    payload: { filter },
                } as any)) as any
            ).payload.vtxos.map((v: any) => v.txid);

        // Location is decided first, so `withUnrolled` alone answers for all three and the
        // swept/expiry/spend tests below it never run — `prepareUnrollTransaction` behind the
        // worker needs every exited output, whatever its spend state.
        expect(await get({ withUnrolled: true })).toEqual([
            "aa".repeat(32),
            "bb".repeat(32),
            "cc".repeat(32),
        ]);
        expect(await get({ withRecoverable: true })).toEqual([]);
    });

    it("GET_BALANCE reads from repository, not indexer", async () => {
        setupHandler();
        const settled = createMockExtendedVtxo({
            txid: "aa".repeat(32),
            value: 100000,
        });
        const preconfirmed = createMockExtendedVtxo({
            txid: "bb".repeat(32),
            value: 50000,
            isPreconfirmed: true,
        });
        await walletRepo.saveVtxos(TEST_DEFAULT_ARK_ADDRESS, [settled, preconfirmed]);

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_BALANCE",
        } as any);

        expect(mockIndexer.getVtxos).not.toHaveBeenCalled();
        expect(response).toMatchObject({
            type: "BALANCE",
            payload: {
                settled: 100000,
                preconfirmed: 50000,
                available: 150000,
            },
        });
    });

    it("GET_BALANCE buckets an unrolled VTXO as unrolled instead of dropping it", async () => {
        setupHandler();
        const settled = createMockExtendedVtxo({
            txid: "aa".repeat(32),
            value: 100000,
        });
        const unrolled = createMockExtendedVtxo({
            txid: "bb".repeat(32),
            value: 50000,
            isSpent: false,
            isUnrolled: true,
        });
        await walletRepo.saveVtxos(TEST_DEFAULT_ARK_ADDRESS, [settled, unrolled]);

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_BALANCE",
        } as any);

        // Exited but unspent: out of every spendable bucket, still the user's money in `total`.
        expect(response).toMatchObject({
            type: "BALANCE",
            payload: {
                settled: 100000,
                preconfirmed: 0,
                available: 100000,
                recoverable: 0,
                deprecatedSignerLocked: 0,
                unrolled: 50000,
                total: 150000,
            },
        });
    });

    it("GET_BALANCE and history skip onchain coin rows of an onchain-scoped contract", async () => {
        const boardingScript = "51".repeat(17);
        const boardingAddress = "boarding-ark-address";
        setupHandler([
            { type: "boarding", params: {}, script: boardingScript, address: boardingAddress },
        ]);
        const onchainRow = createMockExtendedVtxo({
            txid: "bb".repeat(32),
            value: 50000,
            script: boardingScript,
            isSpent: false,
            isUnrolled: true,
        });
        await walletRepo.saveVtxosForScript({ script: boardingScript, address: boardingAddress }, [
            onchainRow,
        ]);

        const balance = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_BALANCE",
        } as any);
        expect(balance).toMatchObject({ payload: { unrolled: 0, total: 0 } });
        const history = (await dispatch(updater, {
            ...baseMessage(),
            type: "GET_TRANSACTION_HISTORY",
        } as any)) as any;
        expect(history.payload.transactions).toEqual([]);
    });

    it("GET_BALANCE counts a both-scoped primary contract's boarding coins once", async () => {
        setupHandler([
            {
                type: "default",
                scope: "both",
                params: {},
                script: TEST_DEFAULT_SCRIPT,
                address: TEST_DEFAULT_ARK_ADDRESS,
            },
        ]);
        const boardingRow = createMockExtendedVtxo({
            txid: "aa".repeat(32),
            value: 70000,
            script: TEST_DEFAULT_SCRIPT,
            isSpent: false,
            isUnrolled: true,
            status: { confirmed: true, fromExplorer: true },
        });
        const unrolled = createMockExtendedVtxo({
            txid: "bb".repeat(32),
            value: 50000,
            script: TEST_DEFAULT_SCRIPT,
            isSpent: false,
            isUnrolled: true,
        });
        await walletRepo.saveVtxosForScript(
            { script: TEST_DEFAULT_SCRIPT, address: TEST_DEFAULT_ARK_ADDRESS },
            [boardingRow, unrolled],
        );

        const balance = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_BALANCE",
        } as any);
        // The boarding row is reported through getBoardingUtxos, not as unrolled.
        expect(balance).toMatchObject({ payload: { unrolled: 50000, total: 50000 } });
    });

    it("GET_BALANCE reports an unrolled swept VTXO as unrolled, not recoverable", async () => {
        setupHandler();
        const settled = createMockExtendedVtxo({
            txid: "aa".repeat(32),
            value: 100000,
        });
        // Swept AND exited: a batch cannot lift an output that already sits onchain, so the
        // location wins over the recovery test.
        const exitedSwept = createMockExtendedVtxo({
            txid: "bb".repeat(32),
            value: 50000,
            isUnrolled: true,
        });
        await walletRepo.saveVtxos(TEST_DEFAULT_ARK_ADDRESS, [settled, exitedSwept]);

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_BALANCE",
        } as any);

        expect(response).toMatchObject({
            type: "BALANCE",
            payload: {
                settled: 100000,
                available: 100000,
                recoverable: 0,
                deprecatedSignerLocked: 0,
                unrolled: 50000,
                total: 150000,
            },
        });
    });

    it("GET_BALANCE drops an unrolled VTXO that was also spent", async () => {
        setupHandler();
        const settled = createMockExtendedVtxo({
            txid: "aa".repeat(32),
            value: 100000,
        });
        // The completed unroll: exited, then swept onchain. The repository read is unfiltered,
        // so only the terminal-spend guard keeps this out of `unrolled` and out of `total`.
        const exitedSpent = createMockExtendedVtxo({
            txid: "bb".repeat(32),
            value: 50000,
            isSpent: true,
            isUnrolled: true,
        });
        await walletRepo.saveVtxos(TEST_DEFAULT_ARK_ADDRESS, [settled, exitedSpent]);

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_BALANCE",
        } as any);

        expect(response).toMatchObject({
            type: "BALANCE",
            payload: {
                settled: 100000,
                preconfirmed: 0,
                available: 100000,
                recoverable: 0,
                deprecatedSignerLocked: 0,
                unrolled: 0,
                total: 100000,
            },
        });
    });

    it("GET_BALANCE excludes pending-recovery (past-cutoff) VTXOs from available", async () => {
        setupHandler();
        const settled = createMockExtendedVtxo({
            txid: "aa".repeat(32),
            value: 100000,
        });
        const pendingExpired = createMockExtendedVtxo({
            txid: "cc".repeat(32),
            value: 70000,
        });
        await walletRepo.saveVtxos(TEST_DEFAULT_ARK_ADDRESS, [settled, pendingExpired]);

        // The wallet reports the past-cutoff (EXPIRED) VTXO as pending recovery.
        (updater as any).readonlyWallet.pendingRecoveryOutpointsIn = vi
            .fn()
            .mockReturnValue(new Set([`${pendingExpired.txid}:${pendingExpired.vout}`]));

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_BALANCE",
        } as any);

        // Excluded from the spendable buckets, surfaced under deprecatedSignerLocked,
        // still counted in total.
        expect(response).toMatchObject({
            type: "BALANCE",
            payload: {
                settled: 100000,
                available: 100000,
                deprecatedSignerLocked: 70000,
                pendingRecovery: 70000,
                total: 170000,
            },
        });
    });

    it("GET_BALANCE derives the VTXOs and the gate from one read of the contract rows", async () => {
        const gatedContract = {
            type: "arkade",
            params: {},
            script: "5120" + "11".repeat(32),
            address: "gated-address",
            state: "active",
            createdAt: 1,
        };
        setupHandler([gatedContract]);
        await walletRepo.saveVtxos(gatedContract.address, [
            createMockExtendedVtxo({
                txid: "dd".repeat(32),
                value: 30000,
                script: gatedContract.script,
            }),
        ]);

        const manager = await (updater as any).readonlyWallet.getContractManager();
        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_BALANCE",
        } as any);

        // Two reads race the contract manager's writes: a row landing between
        // them yields VTXOs the gate has never seen, and `gatedContracts` lists
        // only what it knows is closed — so they would count as available.
        expect(manager.getContracts).toHaveBeenCalledTimes(1);
        expect(response).toMatchObject({
            type: "BALANCE",
            payload: { settled: 30000, total: 30000, available: 0 },
        });
    });

    it("GET_BALANCE derives pending recovery without the syncing accessor", async () => {
        setupHandler();
        await walletRepo.saveVtxos(TEST_DEFAULT_ARK_ADDRESS, [
            createMockExtendedVtxo({
                txid: "aa".repeat(32),
                value: 100000,
            }),
        ]);

        await dispatch(updater, { ...baseMessage(), type: "GET_BALANCE" } as any);

        // `pendingRecoveryOutpoints()` takes a fresh contractSnapshot(), which
        // syncs — the one thing this repo-backed read promises not to do.
        const wallet = (updater as any).readonlyWallet;
        expect(wallet.pendingRecoveryOutpoints).not.toHaveBeenCalled();
        expect(wallet.pendingRecoveryOutpointsIn).toHaveBeenCalled();
        expect(mockIndexer.getVtxos).not.toHaveBeenCalled();
    });

    it("GET_TRANSACTION_HISTORY reads from repository, not indexer", async () => {
        setupHandler();
        const vtxo = createMockExtendedVtxo({
            txid: "aa".repeat(32),
            value: 50000,
            createdAt: new Date(),
        });
        await walletRepo.saveVtxos(TEST_DEFAULT_ARK_ADDRESS, [vtxo]);

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_TRANSACTION_HISTORY",
        } as any);

        expect(mockIndexer.getVtxos).not.toHaveBeenCalled();
        expect(response).toMatchObject({
            type: "TRANSACTION_HISTORY",
            payload: { transactions: expect.any(Array) },
        });
    });

    it("GET_VTXOS aggregates across contract addresses", async () => {
        const contracts = [
            { address: "contract-1", script: "s1", type: "default" },
            { address: "contract-2", script: "s2", type: "default" },
        ];
        setupHandler(contracts);

        const vtxo1 = createMockExtendedVtxo({
            txid: "aa".repeat(32),
            value: 10000,
            script: "s1",
        });
        const vtxo2 = createMockExtendedVtxo({
            txid: "bb".repeat(32),
            value: 20000,
            script: "s2",
        });
        await walletRepo.saveVtxos("contract-1", [vtxo1]);
        await walletRepo.saveVtxos("contract-2", [vtxo2]);

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_VTXOS",
            payload: { filter: { withRecoverable: true } },
        } as any);

        const vtxos = (response as any).payload.vtxos;
        expect(vtxos).toHaveLength(2);
    });

    it("GET_BALANCE accounts for VTXOs from all contracts", async () => {
        const contracts = [
            { address: "contract-1", script: "s1", type: "default" },
            { address: "contract-2", script: "s2", type: "default" },
        ];
        setupHandler(contracts);

        await walletRepo.saveVtxos("contract-1", [
            createMockExtendedVtxo({
                txid: "aa".repeat(32),
                value: 10000,
                script: "s1",
            }),
        ]);
        await walletRepo.saveVtxos("contract-2", [
            createMockExtendedVtxo({
                txid: "bb".repeat(32),
                value: 20000,
                script: "s2",
            }),
        ]);

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_BALANCE",
        } as any);

        expect(response).toMatchObject({
            type: "BALANCE",
            payload: {
                settled: 30000,
                available: 30000,
            },
        });
    });

    it("GET_BALANCE gates escrowed funds out of available but keeps them owned", async () => {
        const contracts = [
            { address: "contract-1", script: "s1", type: "default" },
            // An unmarked arkade row: the escrow case the gate exists for.
            { address: "contract-2", script: "s2", type: "arkade" },
        ];
        setupHandler(contracts);

        await walletRepo.saveVtxos("contract-1", [
            createMockExtendedVtxo({
                txid: "aa".repeat(32),
                value: 10000,
                script: "s1",
                assets: [{ assetId: "cc".repeat(32), amount: 3n }],
            }),
        ]);
        await walletRepo.saveVtxos("contract-2", [
            createMockExtendedVtxo({
                txid: "bb".repeat(32),
                value: 20000,
                script: "s2",
                assets: [{ assetId: "cc".repeat(32), amount: 4n }],
            }),
        ]);

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_BALANCE",
        } as any);

        expect(response).toMatchObject({
            type: "BALANCE",
            payload: {
                settled: 30000,
                total: 30000,
                // The ungated 10000, minus the one dust carrier (546) the
                // available asset rides on.
                available: 9454,
                contractLocked: 20000,
                pendingSettlement: 0,
                gated: 20000, // deprecated alias of contractLocked
                assets: [{ assetId: "cc".repeat(32), amount: 7n }],
                availableAssets: [{ assetId: "cc".repeat(32), amount: 3n }],
            },
        });
    });

    it("GET_BALANCE reports an intent-locked VTXO as pendingSettlement", async () => {
        const intents = new InMemoryBatchRegistrationRepository();
        setupHandler([{ address: "contract-1", script: "s1", type: "default" }], intents);

        await walletRepo.saveVtxos("contract-1", [
            createMockExtendedVtxo({
                txid: "aa".repeat(32),
                value: 10000,
                script: "s1",
            }),
        ]);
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
            proofInputs: [{ txid: "aa".repeat(32), vout: 0 }],
        });

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_BALANCE",
        } as any);

        expect(response).toMatchObject({
            type: "BALANCE",
            payload: {
                settled: 10000,
                available: 0,
                contractLocked: 0,
                pendingSettlement: 10000,
                intentLocked: 10000,
            },
        });
    });

    it("GET_SPENDABLE_VTXOS delegates to the wallet's gated accessor", async () => {
        setupHandler();
        const vtxos = [createMockExtendedVtxo({ txid: "aa".repeat(32) })];
        (updater as any).readonlyWallet.getSpendableVtxos = vi.fn().mockResolvedValue(vtxos);

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_SPENDABLE_VTXOS",
            payload: {
                filter: {
                    withRecoverable: false,
                    watchedOnly: true,
                    genericallySpendableOnly: true,
                },
            },
        } as any);

        expect((updater as any).readonlyWallet.getSpendableVtxos).toHaveBeenCalledWith({
            withRecoverable: false,
            watchedOnly: true,
            genericallySpendableOnly: true,
        });
        expect(response).toMatchObject({
            type: "SPENDABLE_VTXOS",
            payload: { vtxos, filterApplied: true },
        });
    });

    it("GET_VTXOS deduplicates across wallet and contract addresses", async () => {
        const contracts = [{ address: TEST_DEFAULT_ARK_ADDRESS, script: TEST_DEFAULT_SCRIPT }];
        setupHandler(contracts);

        const vtxo = createMockExtendedVtxo({
            txid: "aa".repeat(32),
            value: 50000,
        });
        // Save same VTXO under both keys (contract address = wallet address)
        await walletRepo.saveVtxos(TEST_DEFAULT_ARK_ADDRESS, [vtxo]);

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_VTXOS",
            payload: { filter: { withRecoverable: true } },
        } as any);

        // Should not appear twice
        const vtxos = (response as any).payload.vtxos;
        expect(vtxos).toHaveLength(1);
    });

    it("finalizePendingTxs receives repo-backed VTXOs filtered by state", async () => {
        setupHandler();
        const preconfirmed = createMockExtendedVtxo({
            txid: "aa".repeat(32),
            value: 50000,
            isPreconfirmed: true,
        });
        const settled = createMockExtendedVtxo({
            txid: "bb".repeat(32),
            value: 30000,
        });
        const swept = createMockExtendedVtxo({
            txid: "cc".repeat(32),
            value: 20000,
            isSwept: true,
        });
        const spent = createMockExtendedVtxo({
            txid: "dd".repeat(32),
            value: 10000,
            isSpent: true,
            spentBy: "ee".repeat(32),
        });
        await walletRepo.saveVtxos(TEST_DEFAULT_ARK_ADDRESS, [preconfirmed, settled, swept, spent]);

        const finalizeSpy = vi.fn().mockResolvedValue({ pending: [], finalized: [] });
        (updater as any).wallet = {
            getVtxoManager: vi.fn().mockResolvedValue({}),
            finalizePendingTxs: finalizeSpy,
        };

        await (updater as any).onWalletInitialized(fixtureContext(updater));

        expect(finalizeSpy).toHaveBeenCalledOnce();
        const vtxosArg = finalizeSpy.mock.calls[0][0];
        // Excludes unspent settled and swept VTXOs; a spent one still needs the full read
        expect(vtxosArg.map((vtxo: { txid: string }) => vtxo.txid).sort()).toEqual([
            "aa".repeat(32),
            "dd".repeat(32),
        ]);
    });

    /** A cached-boot wallet whose recovery attempt the test drives. */
    const cachedBootWallet = (attempt: () => Promise<void>) => ({
        serverInfoSource: "cache",
        hasDeferredPendingTxRecovery: true,
        deferPendingTxRecovery: vi.fn().mockResolvedValue(undefined),
        resumeDeferredPendingTxs: attempt,
        finalizePendingTxs: vi.fn().mockResolvedValue({ pending: [], finalized: [] }),
        getVtxoManager: vi.fn().mockResolvedValue({}),
    });

    const startCachedBoot = async (wallet: ReturnType<typeof cachedBootWallet>) => {
        const { readonlyWallet, arkProvider } = fixtureContext(updater);
        await updater.start(
            { wallet, readonlyWallet, arkProvider, walletRequestBinding: TEST_BINDING } as any,
            { walletRepository: walletRepo },
            { broadcast: vi.fn() },
        );
        await (updater as any).onWalletInitialized(fixtureContext(updater));
    };

    it("initializes from cache before pending recovery and runs one attempt at a time", async () => {
        setupHandler();
        let release!: () => void;
        const attempt = vi.fn(() => new Promise<void>((resolve) => (release = resolve)));
        const wallet = cachedBootWallet(attempt);
        await startCachedBoot(wallet);

        expect(wallet.deferPendingTxRecovery).toHaveBeenCalledOnce();
        expect(wallet.finalizePendingTxs).not.toHaveBeenCalled();
        expect(attempt).not.toHaveBeenCalled();

        await updater.tick(0);
        await updater.tick(1);
        expect(attempt).toHaveBeenCalledOnce();

        release();
        await vi.waitFor(() => expect((updater as any).inFlightOperations.size).toBe(0));
        await updater.tick(2);
        expect(attempt).toHaveBeenCalledOnce();
        expect((updater as any).retryPendingTxs).toBeUndefined();
    });

    it("retries every failure that leaves the wallet still refusing sends", async () => {
        setupHandler();
        const attempt = vi.fn<() => Promise<void>>();
        await startCachedBoot(cachedBootWallet(attempt));
        const logged = vi.spyOn(console, "error").mockImplementation(() => {});
        const armed = () => (updater as any).retryPendingTxs !== undefined;
        const stuck = () =>
            new Error("Operator network changed while recovering pending transactions");

        // Two transient failures and one that is not retryable at all; none reached
        // the operator.
        for (const error of [
            new ProviderUnavailableError("operator offline"),
            new DigestMismatchError("operator changed"),
            stuck(),
        ]) {
            attempt.mockRejectedValueOnce(error);
            await updater.tick(0);
            await until(armed);
            expect(armed()).toBe(true);
        }
        expect(attempt).toHaveBeenCalledTimes(3);

        // Waits on the re-arm, not the call: the slot is set only after the catch logs.
        attempt.mockRejectedValue(stuck());
        await updater.tick(1);
        await until(armed);
        expect(attempt).toHaveBeenCalledTimes(4);
        expect(logged).toHaveBeenCalledTimes(1);
    });

    it("re-arms when recovery rejects with no error value at all", async () => {
        setupHandler();
        const attempt = vi.fn<() => Promise<void>>();
        await startCachedBoot(cachedBootWallet(attempt));
        vi.spyOn(console, "error").mockImplementation(() => {});

        // Classifying the rejection must not throw, or the catch dies and nothing re-arms.
        attempt.mockRejectedValueOnce(undefined);
        await updater.tick(0);
        await until(() => (updater as any).retryPendingTxs !== undefined);

        expect((updater as any).retryPendingTxs).toBeDefined();
    });

    it("stops retrying once the wallet has unfenced sends", async () => {
        setupHandler();
        const attempt = vi.fn<() => Promise<void>>();
        const wallet = cachedBootWallet(attempt);
        await startCachedBoot(wallet);
        const logged = vi.spyOn(console, "error").mockImplementation(() => {});

        wallet.hasDeferredPendingTxRecovery = false;
        attempt.mockRejectedValueOnce(new Error("pending lookup rejected"));
        await updater.tick(0);
        await until(() => logged.mock.calls.length > 0);
        await updater.tick(1);
        await updater.tick(2);

        expect(attempt).toHaveBeenCalledOnce();
        expect((updater as any).retryPendingTxs).toBeUndefined();
        expect(logged).toHaveBeenCalledWith(
            "Error recovering pending transactions:",
            expect.any(Error),
        );
    });

    describe("deferred recovery at INIT", () => {
        const initWith = (wallet: any) => {
            setupHandler();
            (updater as any).wallet = wallet;
            return fixtureContext(updater);
        };
        const makeWallet = (overrides: Record<string, unknown> = {}) => {
            const wallet: any = {
                serverInfoSource: "cache",
                hasDeferredPendingTxRecovery: false,
                deferPendingTxRecovery: vi.fn().mockImplementation(async () => {
                    wallet.hasDeferredPendingTxRecovery = true;
                    return true;
                }),
                resumeDeferredPendingTxs: vi.fn().mockResolvedValue(undefined),
                finalizePendingTxs: vi.fn().mockResolvedValue({ pending: [], finalized: [] }),
                getVtxoManager: vi.fn().mockResolvedValue({}),
                ...overrides,
            };
            return wallet;
        };

        it("keeps the retry scheduled when INIT fails on the boarding fetch", async () => {
            const wallet = makeWallet({ hasDeferredPendingTxRecovery: true });
            const context = initWith(wallet);
            (updater as any).lazyBoardingInit = false;
            (context.readonlyWallet as any).getBoardingUtxosForSigners = vi
                .fn()
                .mockRejectedValue(new Error("address fetch failed"));

            await expect((updater as any).onWalletInitialized(context)).rejects.toThrow(
                "address fetch failed",
            );
            expect((updater as any).retryPendingTxs).toBeDefined();

            await updater.tick(0);
            await vi.waitFor(() => expect(wallet.resumeDeferredPendingTxs).toHaveBeenCalledOnce());
        });

        it("defers at INIT when the source flipped to cache after boot", async () => {
            const wallet = makeWallet();
            await (updater as any).onWalletInitialized(initWith(wallet));

            expect(wallet.deferPendingTxRecovery).toHaveBeenCalledOnce();
            expect(wallet.finalizePendingTxs).not.toHaveBeenCalled();
            expect((updater as any).retryPendingTxs).toBeDefined();
        });

        it("defers when the live branch cannot reach the operator", async () => {
            const wallet = makeWallet({
                serverInfoSource: "live",
                finalizePendingTxs: vi
                    .fn()
                    .mockRejectedValue(new ProviderUnavailableError("operator down")),
            });
            await (updater as any).onWalletInitialized(initWith(wallet));

            expect(wallet.finalizePendingTxs).toHaveBeenCalledOnce();
            expect(wallet.deferPendingTxRecovery).toHaveBeenCalledOnce();
            expect((updater as any).retryPendingTxs).toBeDefined();
        });

        it("logs a non-availability failure of the live branch without deferring", async () => {
            const error = vi.spyOn(console, "error").mockImplementation(() => {});
            const wallet = makeWallet({
                serverInfoSource: "live",
                finalizePendingTxs: vi.fn().mockRejectedValue(new Error("boom")),
            });
            await (updater as any).onWalletInitialized(initWith(wallet));

            expect(wallet.deferPendingTxRecovery).not.toHaveBeenCalled();
            expect((updater as any).retryPendingTxs).toBeUndefined();
            expect(error).toHaveBeenCalledWith(
                "Error recovering pending transactions:",
                expect.any(Error),
            );
        });

        it("schedules nothing when a newer INIT lands during the fallback deferral", async () => {
            let release!: () => void;
            const gate = new Promise<void>((resolve) => (release = resolve));
            const wallet = makeWallet({
                serverInfoSource: "live",
                finalizePendingTxs: vi
                    .fn()
                    .mockRejectedValue(new ProviderUnavailableError("operator down")),
            });
            wallet.deferPendingTxRecovery.mockImplementation(async () => {
                await gate;
                return true;
            });
            const context = initWith(wallet);

            const first = (updater as any).onWalletInitialized(context);
            await until(() => wallet.deferPendingTxRecovery.mock.calls.length > 0);
            (updater as any).initEpoch++;
            release();
            await first;

            expect((updater as any).retryPendingTxs).toBeUndefined();
        });

        it("leaves only the newest INIT's retry in place", async () => {
            const wallet = makeWallet({ hasDeferredPendingTxRecovery: true });
            const context = initWith(wallet);
            let release!: () => void;
            const gate = new Promise<void>((resolve) => (release = resolve));
            (context.readonlyWallet as any).getBoardingUtxosForSigners = vi
                .fn()
                .mockImplementationOnce(async () => {
                    await gate;
                    return [];
                })
                .mockResolvedValue([]);
            (updater as any).lazyBoardingInit = false;

            const first = (updater as any).onWalletInitialized(context);
            await until(() => (updater as any).retryPendingTxs !== undefined);
            const firstRetry = (updater as any).retryPendingTxs;

            const second = (updater as any).onWalletInitialized(context);
            await until(() => (updater as any).retryPendingTxs !== firstRetry);
            const secondRetry = (updater as any).retryPendingTxs;
            expect(secondRetry).toBeDefined();
            expect(secondRetry).not.toBe(firstRetry);

            release();
            await Promise.all([first, second]);
            expect((updater as any).retryPendingTxs).toBe(secondRetry);

            await firstRetry();
            expect(wallet.resumeDeferredPendingTxs).not.toHaveBeenCalled();
        });
    });

    it.each([false, true])(
        "GET_BALANCE uses stored boarding only when lazyBoarding=%s",
        async (lazyBoarding) => {
            setupHandler();
            (updater as any).lazyBoardingInit = lazyBoarding;
            const rw = (updater as any).readonlyWallet;
            const boardUtxo = {
                txid: "bb".repeat(32),
                vout: 0,
                value: 10_000,
                status: { confirmed: true, block_height: 1, block_hash: "cc", block_time: 1 },
            };
            rw.getStoredBoardingUtxos = vi.fn().mockResolvedValue([boardUtxo]);
            rw.getBoardingUtxos = vi.fn().mockResolvedValue([]);

            const balance = await (updater as any).handleGetBalance();

            expect(rw.getStoredBoardingUtxos).toHaveBeenCalledTimes(lazyBoarding ? 1 : 0);
            expect(rw.getBoardingUtxos).toHaveBeenCalledTimes(lazyBoarding ? 0 : 1);
            expect(balance.boarding.total).toBe(lazyBoarding ? 10_000 : 0);
        },
    );

    /** Spin until `predicate` holds, so a test never races a background leg. */
    const until = async (predicate: () => boolean): Promise<void> => {
        for (let i = 0; i < 200 && !predicate(); i++) {
            await new Promise((resolve) => setTimeout(resolve, 1));
        }
    };

    /** One current-signer boarding group, as `getBoardingUtxosForSigners` returns it. */
    const boardingGroup = (coins: any[]) => ({
        tapscript: { onchainAddress: () => "boarding-address" },
        coins,
    });

    it("lazyBoarding hands both onchain legs to the background", async () => {
        setupHandler();
        (updater as any).lazyBoardingInit = true;
        const rw = (updater as any).readonlyWallet;
        const boardUtxo = {
            txid: "bb".repeat(32),
            vout: 0,
            value: 7_000,
            status: { confirmed: true, block_height: 1, block_hash: "cc", block_time: 1 },
        };
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        let releaseHistory!: () => void;
        const historyGate = new Promise<void>((resolve) => {
            releaseHistory = resolve;
        });
        rw.getBoardingAddresses = vi.fn().mockResolvedValue(["boarding-address"]);
        rw.getBoardingUtxosForSigners = vi.fn().mockImplementation(async () => {
            await gate;
            return [boardingGroup([boardUtxo])];
        });
        rw.getBoardingTxs = vi.fn().mockImplementation(async () => {
            await historyGate;
            return { boardingTxs: [], commitmentsToIgnore: new Set<string>() };
        });
        rw.getStoredBoardingUtxos = vi.fn().mockResolvedValue([boardUtxo]);

        await (updater as any).refreshCachedData({ lazyBoarding: true });
        expect(rw.getBoardingTxs).not.toHaveBeenCalled();
        expect((updater as any).boardingLoaded).toBe(false);
        const before = await (updater as any).handleGetBalance();
        expect(before.boarding.loaded).toBe(false);

        release();
        await until(() => (updater as any).boardingLoaded === true);
        await until(() => rw.getBoardingTxs.mock.calls.length > 0);

        const after = await (updater as any).handleGetBalance();
        expect(after.boarding.loaded).toBe(true);
        expect(after.boarding.total).toBe(7_000);

        releaseHistory();
    });

    it("a lazy boarding refresh overtaken by clear() writes nothing", async () => {
        setupHandler();
        const rw = (updater as any).readonlyWallet;
        const coin = (txid: string) =>
            ({
                txid,
                vout: 0,
                value: 1_000,
                status: { confirmed: true, block_height: 1, block_hash: "cc", block_time: 1 },
            }) as any;
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        rw.getBoardingUtxosForSigners = vi.fn().mockImplementation(async () => {
            await gate;
            return [boardingGroup([coin("aa".repeat(32))])];
        });
        const saveTransactions = vi.spyOn(walletRepo, "saveTransactions");

        await (updater as any).refreshCachedData({ lazyBoarding: true });
        await until(() => rw.getBoardingUtxosForSigners.mock.calls.length > 0);
        // What clear() does to the boarding generation, without wiping the fixture.
        (updater as any).boardingEpoch++;
        release();
        await new Promise((resolve) => setTimeout(resolve, 10));

        expect(saveTransactions).not.toHaveBeenCalled();
        expect((updater as any).boardingLoaded).toBe(false);
    });

    it("INIT_WALLET with lazyBoarding resolves with both onchain legs parked", async () => {
        setupHandler();
        const rw = (updater as any).readonlyWallet;
        const boardUtxo = {
            txid: "bb".repeat(32),
            vout: 0,
            value: 7_000,
            status: { confirmed: true, block_height: 1, block_hash: "cc", block_time: 1 },
        };
        let releaseBoarding!: () => void;
        const boardingGate = new Promise<void>((resolve) => {
            releaseBoarding = resolve;
        });
        let releaseHistory!: () => void;
        const historyGate = new Promise<void>((resolve) => {
            releaseHistory = resolve;
        });
        rw.getBoardingAddresses = vi.fn().mockResolvedValue(["boarding-address"]);
        rw.getBoardingUtxosForSigners = vi.fn().mockImplementation(async () => {
            await boardingGate;
            return [boardingGroup([boardUtxo])];
        });
        rw.getBoardingTxs = vi.fn().mockImplementation(async () => {
            await historyGate;
            return { boardingTxs: [], commitmentsToIgnore: new Set<string>() };
        });
        rw.getStoredBoardingUtxos = vi.fn().mockResolvedValue([boardUtxo]);

        const broadcasts: any[] = [];
        (updater as any).channel = { broadcast: (response: any) => broadcasts.push(response) };
        (updater as any).wallet = {
            getVtxoManager: vi.fn().mockResolvedValue({}),
            finalizePendingTxs: vi.fn().mockResolvedValue({ pending: [], finalized: [] }),
        };

        await dispatch(updater, {
            ...baseMessage(),
            type: "INIT_WALLET",
            payload: { lazyBoarding: true },
        } as any);

        expect(rw.getBoardingTxs).not.toHaveBeenCalled();
        expect((updater as any).boardingLoaded).toBe(false);

        releaseBoarding();
        await until(() => (updater as any).boardingLoaded === true);
        expect(broadcasts.some((response) => response?.type === "UTXO_UPDATE")).toBe(true);

        releaseHistory();
    });

    it("boarding refresh fetches current-signer boarding coins", async () => {
        setupHandler();
        const rw = (updater as any).readonlyWallet;
        rw.getBoardingUtxosForSigners = vi.fn().mockResolvedValue([]);
        (updater as any).wallet = {
            getVtxoManager: vi.fn().mockResolvedValue({}),
            finalizePendingTxs: vi.fn().mockResolvedValue({ pending: [], finalized: [] }),
        };

        await (updater as any).onWalletInitialized(fixtureContext(updater));

        const [signers] = rw.getBoardingUtxosForSigners.mock.calls[0];
        expect([...signers]).toEqual([
            toXOnlySignerHex(hex.encode(rw.boardingTapscript.options.serverPubKey)),
        ]);
    });

    it("RELOAD_WALLET forces refreshVtxos before reading from repo", async () => {
        setupHandler();
        const refreshSpy = vi.fn().mockResolvedValue(undefined);
        (updater as any).readonlyWallet.getContractManager = vi.fn().mockResolvedValue({
            getContracts: vi.fn().mockResolvedValue([]),
            onContractEvent: vi.fn().mockReturnValue(vi.fn()),
            refreshVtxos: refreshSpy,
            syncOnchain: vi.fn().mockResolvedValue(undefined),
        });
        (updater as any).wallet = {
            getVtxoManager: vi.fn().mockResolvedValue({}),
            finalizePendingTxs: vi.fn().mockResolvedValue({ pending: [], finalized: [] }),
        };

        await dispatch(updater, {
            ...baseMessage(),
            type: "RELOAD_WALLET",
        } as any);

        expect(refreshSpy).toHaveBeenCalled();
    });

    it("RELOAD_WALLET does not re-subscribe or restart VtxoManager", async () => {
        setupHandler();
        const notifyFundsSpy = (updater as any).readonlyWallet.notifyIncomingFunds;
        const getVtxoManagerSpy = vi.fn().mockResolvedValue({});
        const refreshSpy = vi.fn().mockResolvedValue(undefined);
        (updater as any).readonlyWallet.getContractManager = vi.fn().mockResolvedValue({
            getContracts: vi.fn().mockResolvedValue([]),
            onContractEvent: vi.fn().mockReturnValue(vi.fn()),
            refreshVtxos: refreshSpy,
            syncOnchain: vi.fn().mockResolvedValue(undefined),
        });
        (updater as any).wallet = {
            getVtxoManager: getVtxoManagerSpy,
            finalizePendingTxs: vi.fn().mockResolvedValue({ pending: [], finalized: [] }),
        };

        // First: full init (sets up subscriptions + VtxoManager)
        await (updater as any).onWalletInitialized(fixtureContext(updater));
        expect(notifyFundsSpy).toHaveBeenCalledOnce();
        expect(getVtxoManagerSpy).toHaveBeenCalledOnce();

        // Reset spies to track only reloadWallet calls
        notifyFundsSpy.mockClear();
        getVtxoManagerSpy.mockClear();

        // Second: reload should NOT re-subscribe or restart VtxoManager
        await dispatch(updater, {
            ...baseMessage(),
            type: "RELOAD_WALLET",
        } as any);

        expect(refreshSpy).toHaveBeenCalled();
        expect(notifyFundsSpy).not.toHaveBeenCalled();
        expect(getVtxoManagerSpy).not.toHaveBeenCalled();
    });

    it("RELOAD_WALLET does not call finalizePendingTxs", async () => {
        setupHandler();
        const finalizeSpy = vi.fn().mockResolvedValue({ pending: [], finalized: [] });
        const refreshSpy = vi.fn().mockResolvedValue(undefined);
        (updater as any).readonlyWallet.getContractManager = vi.fn().mockResolvedValue({
            getContracts: vi.fn().mockResolvedValue([]),
            onContractEvent: vi.fn().mockReturnValue(vi.fn()),
            refreshVtxos: refreshSpy,
            syncOnchain: vi.fn().mockResolvedValue(undefined),
        });
        (updater as any).wallet = {
            getVtxoManager: vi.fn().mockResolvedValue({}),
            finalizePendingTxs: finalizeSpy,
        };

        await dispatch(updater, {
            ...baseMessage(),
            type: "RELOAD_WALLET",
        } as any);

        expect(refreshSpy).toHaveBeenCalled();
        expect(finalizeSpy).not.toHaveBeenCalled();
    });

    it("onWalletInitialized does not call indexerProvider.getVtxos", async () => {
        setupHandler();
        (updater as any).wallet = {
            getVtxoManager: vi.fn().mockResolvedValue({}),
            finalizePendingTxs: vi.fn().mockResolvedValue({ pending: [], finalized: [] }),
        };

        await (updater as any).onWalletInitialized(fixtureContext(updater));

        // indexerProvider.getVtxos should NOT have been called directly
        // (contract manager calls it during its own init, but the SW
        // bootstrap should not make additional calls)
        expect(mockIndexer.getVtxos).not.toHaveBeenCalled();

        // Second call with contractEventsSubscription already set —
        // ensureContractEventBroadcasting short-circuits, but the
        // reload path should still not hit the indexer directly.
        (updater as any).contractEventsSubscription = {};
        await (updater as any).onWalletInitialized(fixtureContext(updater));
        expect(mockIndexer.getVtxos).not.toHaveBeenCalled();
    });

    it("subscription updates are reflected in subsequent reads", async () => {
        setupHandler();
        const initial = createMockExtendedVtxo({
            txid: "aa".repeat(32),
            value: 10000,
        });
        await walletRepo.saveVtxos(TEST_DEFAULT_ARK_ADDRESS, [initial]);

        // Simulate subscription update by saving new VTXOs
        const newVtxo = createMockExtendedVtxo({
            txid: "bb".repeat(32),
            value: 20000,
        });
        await walletRepo.saveVtxos(TEST_DEFAULT_ARK_ADDRESS, [newVtxo]);

        const response = await dispatch(updater, {
            ...baseMessage(),
            type: "GET_BALANCE",
        } as any);

        expect(response).toMatchObject({
            type: "BALANCE",
            payload: {
                settled: 30000,
            },
        });
    });

    // Regression: legacy address buckets can hold rows whose `script`
    // belongs to a different contract. The aggregator must filter each
    // bucket by the owning contract's script before deduping by txid:vout
    // so a wrong-script duplicate cannot win the dedupe over the correct
    // row stored under another bucket.
    it("GET_VTXOS skips wrong-script rows and prefers script-matching ones across legacy duplicates", async () => {
        const contracts = [
            { address: "contract-A-addr", script: "scriptA" },
            { address: "contract-B-addr", script: "scriptB" },
        ];
        setupHandler(contracts);

        // Stale row under contract A's address bucket but actually locked
        // to contract B's script — left behind by a legacy save under the
        // wrong bucket. Must be ignored by the contract-A read.
        const stale = createMockExtendedVtxo({
            txid: "ee".repeat(32),
            vout: 0,
            value: 1000,
            isSpent: false,
            script: "scriptB",
        });
        // Correct row under contract B's bucket with the same outpoint and
        // contract B's script. Marked spent — proves the read returns the
        // script-matching row regardless of its lifecycle state, instead of
        // the stale unspent row from the wrong bucket.
        const correct = createMockExtendedVtxo({
            txid: "ee".repeat(32),
            vout: 0,
            value: 1000,
            isSpent: true,
            script: "scriptB",
        });
        await walletRepo.saveVtxos("contract-A-addr", [stale]);
        await walletRepo.saveVtxos("contract-B-addr", [correct]);

        const all = await (updater as any).getVtxosFromRepo();
        const matched = all.filter((v: any) => v.txid === "ee".repeat(32) && v.vout === 0);
        expect(matched).toHaveLength(1);
        expect(matched[0].script).toBe("scriptB");
        expect(matched[0].isSpent).toBe(true);
    });

    it("GET_VTXOS fails fast when the wallet's primary address can't be decoded", async () => {
        setupHandler();
        // Override the readonly wallet to return a malformed address that
        // scriptFromArkAddress cannot decode. Before the fix this silently
        // dropped the wallet's primary bucket and zeroed the visible balance.
        (updater as any).readonlyWallet.getAddress = vi
            .fn()
            .mockResolvedValue("not-a-valid-ark-address");

        await expect((updater as any).getVtxosFromRepo()).rejects.toThrow(
            /failed to derive script from wallet address/,
        );
    });
});

describe("WalletMessageHandler event-push generations", () => {
    const deferred = <T = void>() => {
        let resolve!: (value: T) => void;
        const promise = new Promise<T>((r) => {
            resolve = r;
        });
        return { promise, resolve };
    };
    const flush = async (turns = 10) => {
        for (let i = 0; i < turns; i++) await Promise.resolve();
    };

    const makeWallet = (overrides: Record<string, any> = {}) => ({
        getAddress: vi.fn().mockResolvedValue(TEST_DEFAULT_ARK_ADDRESS),
        getContractManager: vi.fn().mockResolvedValue({
            onContractEvent: vi.fn(() => vi.fn()),
            getContracts: vi.fn().mockResolvedValue([]),
        }),
        notifyIncomingFunds: vi.fn().mockResolvedValue(vi.fn()),
        getBoardingUtxos: vi.fn().mockResolvedValue([]),
        boardingTapscript: { options: { serverPubKey: TEST_SERVER_PUB_KEY } },
        getBoardingUtxosForSigners: vi.fn().mockResolvedValue([]),
        dispose: vi.fn().mockResolvedValue(undefined),
        clear: vi.fn().mockResolvedValue(undefined),
        ...overrides,
    });

    const vtxoFunds = () => ({
        type: "vtxo",
        newVtxos: [createMockExtendedVtxo()],
        spentVtxos: [],
    });

    let updater: WalletMessageHandler;
    let repository: InMemoryWalletRepository;
    let broadcast: Mock<(response: any) => void>;

    const attach = (wallet: any) => {
        (updater as any).walletRequestBinding = TEST_BINDING;
        wallet.indexerProvider ??= {};
        (updater as any).readonlyWallet = wallet;
        (updater as any).arkProvider = {};
        (updater as any).indexerProvider = {};
        (updater as any).walletRepository = repository;
        (updater as any).channel = { broadcast };
    };

    const emitted = (type: string) =>
        broadcast.mock.calls.some(([response]) => response?.type === type);

    beforeEach(() => {
        updater = new WalletMessageHandler();
        (updater as any).walletRequestBinding = TEST_BINDING;
        repository = new InMemoryWalletRepository();
        broadcast = vi.fn();
        // Not under test, and the real one talks to the indexer.
        (updater as any).refreshCachedData = vi.fn().mockResolvedValue(undefined);
    });

    it("does not let tick() wipe what was queued while it drained", async () => {
        // tick() splices up front precisely so "stop()/clear() clears
        // onNextTick" means something: assigning [] after the await clobbers
        // whatever landed in the window instead, and nothing else guards this.
        const queue = () => (updater as any).onNextTick as (() => any)[];
        const inFlight = deferred<any>();
        const drained = { tag: updater.messageTag, type: "DRAINED" };
        const late = { tag: updater.messageTag, type: "LATE" };

        // No channel attached: this is the tick fallback path.
        expect((updater as any).channel).toBeUndefined();
        queue().push(() => inFlight.promise);

        const pending = updater.tick(Date.now());
        // Lands mid-drain, exactly where a teardown or a live emit would.
        queue().push(() => late);
        inFlight.resolve(drained);

        expect(await pending).toEqual([drained]);
        expect(await updater.tick(Date.now())).toEqual([late]);
    });

    it("drops a suspended incoming-funds callback across stop() + start()", async () => {
        // Without the counter this emit lands on the *new* channel carrying the
        // previous wallet's vtxos, and VTXO_UPDATE carries no id to filter on.
        const gate = deferred();
        let fundsCallback: ((funds: any) => Promise<void>) | undefined;
        const wallet = makeWallet({
            getContractManager: vi.fn().mockResolvedValue({
                onContractEvent: vi.fn(() => vi.fn()),
                getContracts: vi.fn(async () => {
                    await gate.promise;
                    return [];
                }),
            }),
            notifyIncomingFunds: vi.fn(async (cb: any) => {
                fundsCallback = cb;
                return vi.fn();
            }),
        });
        attach(wallet);
        await (updater as any).onWalletInitialized(fixtureContext(updater));

        const inFlight = fundsCallback!(vtxoFunds());
        await flush();

        await updater.stop();
        const nextBroadcast = vi.fn();
        await updater.start(
            {
                readonlyWallet: makeWallet({ indexerProvider: {} }),
                arkProvider: {},
                walletRequestBinding: TEST_BINDING,
            } as any,
            { walletRepository: repository },
            { broadcast: nextBroadcast },
        );

        gate.resolve();
        await inFlight;

        expect(emitted("VTXO_UPDATE")).toBe(false);
        expect(nextBroadcast).not.toHaveBeenCalled();
        expect(await collectScriptVtxos(repository, TEST_DEFAULT_SCRIPT)).toEqual([]);
    });

    it("does not re-arm the tick queue with progress events emitted after stop()", async () => {
        // The fallback branch of the same guard: stop() clears onNextTick, and
        // an uncancelled handleMessage must not refill it.
        const started = deferred();
        const gate = deferred();
        const vtxoManager = {
            recoverVtxos: vi.fn(async (cb: any) => {
                started.resolve();
                await gate.promise;
                cb({ type: "batch_started" });
                return "recover-txid";
            }),
        };
        (updater as any).readonlyWallet = makeWallet();
        (updater as any).wallet = {
            getVtxoManager: vi.fn().mockResolvedValue(vtxoManager),
            dispose: vi.fn().mockResolvedValue(undefined),
        };

        const inFlight = dispatch(updater, {
            ...baseMessage("r1"),
            type: "RECOVER_VTXOS",
        } as any);
        await started.promise;

        const stopping = updater.stop();
        expect((updater as any).onNextTick).toEqual([]);
        gate.resolve();
        await inFlight;
        await stopping;

        expect((updater as any).onNextTick).toEqual([]);
    });

    it("neither emits nor writes from a callback suspended across CLEAR", async () => {
        // A channel-only assertion passes while saveVtxosForContract resurrects
        // the rows wallet.clear() just deleted — assert the repository too.
        const gate = deferred();
        let fundsCallback: ((funds: any) => Promise<void>) | undefined;
        const wallet = makeWallet({
            getContractManager: vi.fn().mockResolvedValue({
                getContracts: vi.fn(async () => {
                    await gate.promise;
                    return [];
                }),
            }),
            notifyIncomingFunds: vi.fn(async (cb: any) => {
                fundsCallback = cb;
                return vi.fn();
            }),
        });
        attach(wallet);
        await (updater as any).onWalletInitialized(fixtureContext(updater));

        const inFlight = fundsCallback!(vtxoFunds());
        await flush();

        await (updater as any).clear((updater as any).readonlyWallet);
        expect(wallet.clear).toHaveBeenCalled();
        gate.resolve();
        await inFlight;

        expect(emitted("VTXO_UPDATE")).toBe(false);
        expect(await collectScriptVtxos(repository, TEST_DEFAULT_SCRIPT)).toEqual([]);
        // clear() does not end the bus generation, so the channel survives it.
        expect((updater as any).channel).toBeDefined();
    });

    it("keeps contract-event delivery alive across a second INIT_WALLET", async () => {
        // Regression test for collapsing the two subscription counters: sharing
        // a bump with the incoming-funds re-subscribe would make this emitter
        // permanently stale, and nothing re-registers it.
        let eventCallback: ((event: any) => void) | undefined;
        const wallet = makeWallet({
            getContractManager: vi.fn().mockResolvedValue({
                onContractEvent: vi.fn((cb: any) => {
                    eventCallback = cb;
                    return vi.fn();
                }),
                getContracts: vi.fn().mockResolvedValue([]),
            }),
        });
        attach(wallet);

        await (updater as any).onWalletInitialized(fixtureContext(updater));
        await (updater as any).onWalletInitialized(fixtureContext(updater));

        eventCallback?.({ type: "test" });
        expect(emitted("CONTRACT_EVENT")).toBe(true);
    });

    it("keeps a settle's progress stream alive across a second INIT_WALLET", async () => {
        // Folding requests into the incoming-funds counter would truncate this,
        // leaving the page a SETTLE_SUCCESS with no progress behind it.
        const gate = deferred();
        const wallet = makeWallet();
        const signer = {
            settle: vi.fn(async (_params: any, cb: any) => {
                cb({ type: "first" });
                await gate.promise;
                cb({ type: "second" });
                return "settle-txid";
            }),
        };
        attach(wallet);
        (updater as any).wallet = signer;

        const inFlight = (updater as any).handleSettle(
            {
                ...baseMessage("s1"),
                type: "SETTLE",
                payload: { params: {} },
            },
            signer,
        );
        await flush();

        await (updater as any).onWalletInitialized(fixtureContext(updater));
        gate.resolve();
        await inFlight;

        const events = broadcast.mock.calls
            .map(([r]) => r)
            .filter((r) => r?.type === "SETTLE_EVENT");
        expect(events.map((r) => r.payload.type)).toEqual(["first", "second"]);
    });

    it("drops the previous incoming-funds callback across a second INIT_WALLET", async () => {
        const gate = deferred();
        const callbacks: ((funds: any) => Promise<void>)[] = [];
        const wallet = makeWallet({
            getContractManager: vi.fn().mockResolvedValue({
                onContractEvent: vi.fn(() => vi.fn()),
                getContracts: vi.fn(async () => {
                    await gate.promise;
                    return [];
                }),
            }),
            notifyIncomingFunds: vi.fn(async (cb: any) => {
                callbacks.push(cb);
                return vi.fn();
            }),
        });
        attach(wallet);
        await (updater as any).onWalletInitialized(fixtureContext(updater));

        const inFlight = callbacks[0](vtxoFunds());
        await flush();

        await (updater as any).onWalletInitialized(fixtureContext(updater));
        gate.resolve();
        await inFlight;

        expect(callbacks).toHaveLength(2);
        expect(emitted("VTXO_UPDATE")).toBe(false);
        expect(await collectScriptVtxos(repository, TEST_DEFAULT_SCRIPT)).toEqual([]);
    });

    it("keeps CONTRACT_EVENT delivery alive when a stale setup lands after stop()", async () => {
        // The damage is the field assignment, not the emit: a stale run that
        // assigns contractEventsSubscription makes every later call no-op at the
        // early return, and delivery dies silently.
        const gate = deferred();
        const staleManager = { onContractEvent: vi.fn(() => vi.fn()) };
        attach(
            makeWallet({
                getContractManager: vi.fn(async () => {
                    await gate.promise;
                    return staleManager;
                }),
            }),
        );

        const pending = (updater as any).ensureContractEventBroadcasting();
        await flush();
        await updater.stop();
        gate.resolve();
        await pending;

        expect(staleManager.onContractEvent).not.toHaveBeenCalled();
        expect((updater as any).contractEventsSubscription).toBeUndefined();

        let eventCallback: ((event: any) => void) | undefined;
        const fresh = makeWallet({
            getContractManager: vi.fn().mockResolvedValue({
                onContractEvent: vi.fn((cb: any) => {
                    eventCallback = cb;
                    return vi.fn();
                }),
            }),
        });
        await updater.start(
            { readonlyWallet: fresh, arkProvider: {}, walletRequestBinding: TEST_BINDING } as any,
            { walletRepository: repository },
            { broadcast },
        );
        await (updater as any).ensureContractEventBroadcasting();

        eventCallback?.({ type: "test" });
        expect(emitted("CONTRACT_EVENT")).toBe(true);
    });

    it("unsubscribes an incoming-funds registration that lands after stop()", async () => {
        // The subscription is already live when the check runs, so a bare return
        // would leave a callback with no handle to cancel it.
        const gate = deferred();
        const unsubscribe = vi.fn();
        attach(
            makeWallet({
                notifyIncomingFunds: vi.fn(async () => {
                    await gate.promise;
                    return unsubscribe;
                }),
            }),
        );

        const pending = (updater as any).onWalletInitialized(fixtureContext(updater));
        await flush();
        await updater.stop();
        gate.resolve();
        await pending;

        expect(unsubscribe).toHaveBeenCalled();
        expect((updater as any).incomingFundsSubscription).toBeUndefined();
    });

    it.each([false, true])(
        "lazy init returns while incoming registration is pending (signing=%s)",
        async (signing) => {
            const gate = deferred<() => void>();
            const getVtxoManager = vi.fn().mockResolvedValue({});
            const wallet = makeWallet({
                notifyIncomingFunds: vi.fn(() => gate.promise),
                finalizePendingTxs: vi.fn().mockResolvedValue({ pending: [], finalized: [] }),
                getVtxoManager,
            });
            attach(wallet);
            if (signing) (updater as any).wallet = wallet;
            (updater as any).getVtxosFromRepo = vi.fn().mockResolvedValue([]);
            let completed = false;
            const pending = dispatch(updater, {
                ...baseMessage(),
                type: "INIT_WALLET",
                payload: { lazyBoarding: true },
            } as any).then((response) => {
                completed = true;
                return response;
            });
            await flush(30);
            try {
                expect(wallet.notifyIncomingFunds).toHaveBeenCalledOnce();
                expect(completed).toBe(true);
                expect(getVtxoManager).toHaveBeenCalledTimes(signing ? 1 : 0);
            } finally {
                gate.resolve(vi.fn());
                await pending;
                await flush();
                await updater.stop();
            }
        },
    );

    it("eager init still waits for incoming registration", async () => {
        const gate = deferred<() => void>();
        attach(makeWallet({ notifyIncomingFunds: vi.fn(() => gate.promise) }));
        let completed = false;
        const pending = (updater as any).onWalletInitialized(fixtureContext(updater)).then(() => {
            completed = true;
        });
        await flush(30);
        expect(completed).toBe(false);
        gate.resolve(vi.fn());
        await pending;
        expect(completed).toBe(true);
    });

    it("eager init starts the VtxoManager only after incoming registration succeeds", async () => {
        const gate = deferred<() => void>();
        const getVtxoManager = vi.fn().mockResolvedValue({});
        const wallet = makeWallet({
            notifyIncomingFunds: vi.fn(() => gate.promise),
            finalizePendingTxs: vi.fn().mockResolvedValue({ pending: [], finalized: [] }),
            getVtxoManager,
        });
        attach(wallet);
        (updater as any).wallet = wallet;
        (updater as any).getVtxosFromRepo = vi.fn().mockResolvedValue([]);
        const pending = (updater as any).onWalletInitialized(fixtureContext(updater));
        await flush(30);
        try {
            expect(wallet.notifyIncomingFunds).toHaveBeenCalledOnce();
            expect(getVtxoManager).not.toHaveBeenCalled();
        } finally {
            gate.resolve(vi.fn());
            await pending;
        }
        expect(getVtxoManager).toHaveBeenCalledOnce();
    });

    it.each(["stop", "clear"])(
        "serializes stale registration cleanup across %s before a shared-script replacement",
        async (action) => {
            const gate = deferred();
            const onchainProvider = {};
            const order: string[] = [];
            let current: string | undefined;
            let staleCallback: (funds: any) => Promise<void> = async () => {};
            const old = makeWallet({
                onchainProvider,
                notifyIncomingFunds: vi.fn(async (callback) => {
                    staleCallback = callback;
                    await gate.promise;
                    order.push("old subscribe");
                    current = "old";
                    return () => {
                        order.push("old unsubscribe");
                        current = undefined;
                    };
                }),
            });
            attach(old);
            const first = (updater as any).onWalletInitialized(fixtureContext(updater));
            await flush(30);
            if (action === "stop") await updater.stop();
            else await (updater as any).clear((updater as any).readonlyWallet);
            const fresh = makeWallet({
                onchainProvider,
                notifyIncomingFunds: vi.fn(async () => {
                    order.push("fresh subscribe");
                    current = "fresh";
                    return vi.fn();
                }),
            });
            attach(fresh);
            const second = (updater as any).onWalletInitialized(fixtureContext(updater));
            await flush(30);
            try {
                expect(fresh.notifyIncomingFunds).not.toHaveBeenCalled();
                await staleCallback(vtxoFunds());
                expect(await collectScriptVtxos(repository, TEST_DEFAULT_SCRIPT)).toEqual([]);
                expect(emitted("VTXO_UPDATE")).toBe(false);
            } finally {
                gate.resolve();
                await Promise.all([first, second]);
            }
            expect(order).toEqual(["old subscribe", "old unsubscribe", "fresh subscribe"]);
            expect(current).toBe("fresh");
        },
    );

    it.each([false, true])(
        "a parked provider does not block a distinct provider (lazy=%s)",
        async (lazy) => {
            const gate = deferred();
            const providerA = { subscribed: false };
            const providerB = { subscribed: false };
            const stopA = vi.fn(() => {
                providerA.subscribed = false;
            });
            const stopB = vi.fn(() => {
                providerB.subscribed = false;
            });
            let callbackB!: (funds: any) => Promise<void>;
            attach(
                makeWallet({
                    onchainProvider: providerA,
                    notifyIncomingFunds: vi.fn(async () => {
                        await gate.promise;
                        providerA.subscribed = true;
                        return stopA;
                    }),
                }),
            );
            (updater as any).lazyBoardingInit = true;
            await (updater as any).onWalletInitialized(fixtureContext(updater));
            await flush();
            await updater.stop();
            const fresh = makeWallet({
                onchainProvider: providerB,
                notifyIncomingFunds: vi.fn(async (callback) => {
                    callbackB = callback;
                    providerB.subscribed = true;
                    return stopB;
                }),
            });
            attach(fresh);
            (updater as any).lazyBoardingInit = lazy;
            let completed = false;
            const second = (updater as any)
                .onWalletInitialized(fixtureContext(updater))
                .then(() => {
                    completed = true;
                });
            await flush(30);
            try {
                expect(fresh.notifyIncomingFunds).toHaveBeenCalledOnce();
                expect(completed).toBe(true);
                expect(providerB.subscribed).toBe(true);
            } finally {
                gate.resolve();
                await second;
                await flush(30);
            }
            expect(stopA).toHaveBeenCalledOnce();
            expect(stopB).not.toHaveBeenCalled();
            expect(providerA.subscribed).toBe(false);
            expect(providerB.subscribed).toBe(true);
            expect((updater as any).incomingFundsSubscription).toBe(stopB);
            await callbackB(vtxoFunds());
            expect(
                broadcast.mock.calls.filter(([response]) => response?.type === "VTXO_UPDATE"),
            ).toHaveLength(1);
        },
    );

    it("switching back to a parked provider waits for its stale registration cleanup", async () => {
        const gate = deferred();
        const providerA = {};
        const providerB = {};
        const order: string[] = [];
        attach(
            makeWallet({
                onchainProvider: providerA,
                notifyIncomingFunds: vi.fn(async () => {
                    await gate.promise;
                    order.push("old A subscribe");
                    return () => {
                        order.push("old A unsubscribe");
                    };
                }),
            }),
        );
        (updater as any).lazyBoardingInit = true;
        await (updater as any).onWalletInitialized(fixtureContext(updater));
        await flush();
        await updater.stop();
        const middle = makeWallet({ onchainProvider: providerB });
        attach(middle);
        await (updater as any).onWalletInitialized(fixtureContext(updater));
        await flush(30);
        expect(middle.notifyIncomingFunds).toHaveBeenCalledOnce();
        await updater.stop();
        const stopA = vi.fn();
        const fresh = makeWallet({
            onchainProvider: providerA,
            notifyIncomingFunds: vi.fn(async () => {
                order.push("new A subscribe");
                return stopA;
            }),
        });
        attach(fresh);
        (updater as any).lazyBoardingInit = false;
        const pending = (updater as any).onWalletInitialized(fixtureContext(updater));
        await flush(30);
        try {
            expect(fresh.notifyIncomingFunds).not.toHaveBeenCalled();
        } finally {
            gate.resolve();
            await pending;
        }
        expect(order).toEqual(["old A subscribe", "old A unsubscribe", "new A subscribe"]);
        expect((updater as any).incomingFundsSubscription).toBe(stopA);
        expect(stopA).not.toHaveBeenCalled();
    });

    it("a failed lazy registration does not poison the next registration", async () => {
        const notifyIncomingFunds = vi
            .fn()
            .mockRejectedValueOnce(new Error("provider unavailable"))
            .mockResolvedValueOnce(vi.fn());
        attach(makeWallet({ notifyIncomingFunds }));
        const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
            const message = {
                ...baseMessage(),
                type: "INIT_WALLET",
                payload: { lazyBoarding: true },
            } as any;
            expect(await dispatch(updater, message)).toMatchObject({
                type: "WALLET_INITIALIZED",
            });
            await flush(30);
            expect(await dispatch(updater, message)).toMatchObject({
                type: "WALLET_INITIALIZED",
            });
            await flush(30);
            expect(notifyIncomingFunds).toHaveBeenCalledTimes(2);
            expect((updater as any).incomingFundsSubscription).toBeTypeOf("function");
        } finally {
            errorLog.mockRestore();
        }
    });

    it("a failed eager re-init keeps the live subscription delivering", async () => {
        const unsubscribe = vi.fn();
        let callback!: (funds: any) => Promise<void>;
        attach(
            makeWallet({
                notifyIncomingFunds: vi.fn(async (cb) => {
                    callback = cb;
                    return unsubscribe;
                }),
            }),
        );
        (updater as any).refreshCachedData = vi
            .fn()
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new Error("onchain provider offline"));
        const message = {
            ...baseMessage(),
            type: "INIT_WALLET",
            payload: {},
        } as any;

        await dispatch(updater, message);
        await expect(dispatch(updater, message)).resolves.toMatchObject({
            error: { message: "onchain provider offline" },
        });

        expect((updater as any).incomingFundsSubscription).toBe(unsubscribe);
        expect(unsubscribe).not.toHaveBeenCalled();
        await callback(vtxoFunds());
        expect(emitted("VTXO_UPDATE")).toBe(true);
        expect(await collectScriptVtxos(repository, TEST_DEFAULT_SCRIPT)).toHaveLength(1);
        await callback({ type: "utxo", coins: [] });
        expect(emitted("UTXO_UPDATE")).toBe(true);
    });

    it("a re-init that fails before registering keeps a pending lazy registration", async () => {
        const gate = deferred();
        const unsubscribe = vi.fn();
        let callback!: (funds: any) => Promise<void>;
        attach(
            makeWallet({
                notifyIncomingFunds: vi.fn(async (cb) => {
                    callback = cb;
                    await gate.promise;
                    return unsubscribe;
                }),
            }),
        );
        (updater as any).refreshCachedData = vi
            .fn()
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new Error("onchain provider offline"));
        (updater as any).lazyBoardingInit = true;
        await (updater as any).onWalletInitialized(fixtureContext(updater));
        await flush(30);

        (updater as any).lazyBoardingInit = false;
        await expect(
            (updater as any).onWalletInitialized(fixtureContext(updater)),
        ).rejects.toThrow();
        gate.resolve();
        await flush(30);

        expect(unsubscribe).not.toHaveBeenCalled();
        expect((updater as any).incomingFundsSubscription).toBe(unsubscribe);
        await callback(vtxoFunds());
        expect(emitted("VTXO_UPDATE")).toBe(true);
    });

    it("lets the later of two overlapping INIT_WALLETs own the subscription", async () => {
        const gate = deferred();
        const unsubFirst = vi.fn();
        const unsubSecond = vi.fn();
        let calls = 0;
        attach(
            makeWallet({
                notifyIncomingFunds: vi.fn(async () => {
                    if (++calls === 1) {
                        await gate.promise;
                        return unsubFirst;
                    }
                    return unsubSecond;
                }),
            }),
        );

        const first = (updater as any).onWalletInitialized(fixtureContext(updater));
        await flush();
        const second = (updater as any).onWalletInitialized(fixtureContext(updater));
        await flush();
        const callsBeforeRelease = calls;
        gate.resolve();
        await Promise.all([first, second]);

        expect(callsBeforeRelease).toBe(1);
        expect(unsubFirst).toHaveBeenCalled();
        expect(unsubSecond).not.toHaveBeenCalled();
        expect((updater as any).incomingFundsSubscription).toBe(unsubSecond);
    });
});
