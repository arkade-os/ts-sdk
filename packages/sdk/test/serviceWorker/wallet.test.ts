import { describe, it, expect, vi, afterEach } from "vitest";

import {
    ServiceWorkerReadonlyWallet,
    InMemoryContractRepository,
    InMemoryWalletRepository,
    SingleKey,
    ReadonlySingleKey,
    MnemonicIdentity,
    SeedIdentity,
    ReadonlyDescriptorIdentity,
    type ContractSyncState,
} from "../../src";
import { ServiceWorkerWallet } from "../../src/wallet/serviceWorker/wallet";
import { ExecutorManagerImpl } from "../../src/wallet/executor";
import { mnemonicToSeedSync } from "@scure/bip39";
import { base64, hex } from "@scure/base";
import { Transaction } from "../../src/utils/transaction";
import { OnchainCosignPreflightError, isCosignFallback } from "../../src/contracts/onchainSpend";
import {
    OnchainCosignAmbiguousError,
    OnchainCosignRejectedError,
    OnchainCosignUnsupportedError,
} from "../../src/providers/ark";
import {
    WalletMessageHandler,
    DEFAULT_MESSAGE_TAG,
} from "../../src/wallet/serviceWorker/wallet-message-handler";
import { MESSAGE_BUS_NOT_INITIALIZED, ServiceWorkerTimeoutError } from "../../src/worker/errors";
import { DEFAULT_OPERATOR_URL } from "../../src/networks";
import { registerWalletRestoreHook } from "../../src/wallet/restoreHooks";
import {
    bindTestWallet,
    scopedRequestMatching,
    testWalletBinding,
    walletRequestOf,
} from "../helpers/walletRequest";

type MessageHandler = (event: { data: any }) => void;

const STUB_XONLY_PUBLIC_KEY = new Uint8Array(32).fill(0xab);

const transportWallet = (sendMessageDirect: ReturnType<typeof vi.fn>) =>
    bindTestWallet(
        Object.assign(Object.create(ServiceWorkerWallet.prototype), {
            messageTag: DEFAULT_MESSAGE_TAG,
            sendMessageDirect,
            messageTimeouts: {},
            inflightRequests: new Map(),
        }) as ServiceWorkerWallet,
        testWalletBinding(STUB_XONLY_PUBLIC_KEY),
    );

it("forwards an offchain change fee cap through the worker request", async () => {
    const sendMessage = vi.fn().mockResolvedValue({ payload: { txid: "txid" } });
    const proxy = transportWallet(sendMessage);

    await (ServiceWorkerWallet.prototype.send as any).call(proxy, {
        recipients: [{ address: "ark1example", amount: 505 }],
        maxChangeFee: 111,
    });

    expect(sendMessage).toHaveBeenCalledWith(
        scopedRequestMatching(
            expect.objectContaining({
                type: "SEND",
                payload: {
                    recipients: [{ address: "ark1example", amount: 505 }],
                    maxChangeFee: 111,
                },
            }),
        ),
        expect.any(Number),
    );
});

it("normalizes renamed balance buckets from service-worker payloads", async () => {
    const payload = {
        total: 100,
        contractLocked: 0,
        deprecatedSignerLocked: 25,
        gated: 10,
        pendingRecovery: 20,
        boarding: { confirmed: 5, unconfirmed: 0, total: 5 },
    };
    const sendMessage = vi.fn().mockResolvedValue({ payload });
    const proxy = transportWallet(sendMessage);

    await expect(
        ServiceWorkerReadonlyWallet.prototype.getBalance.call(proxy as any),
    ).resolves.toEqual({
        ...payload,
        contractLocked: 0,
        deprecatedSignerLocked: 25,
    });

    const legacyContractPayload = { ...payload, contractLocked: undefined };
    sendMessage.mockResolvedValue({ payload: legacyContractPayload });

    await expect(
        ServiceWorkerReadonlyWallet.prototype.getBalance.call(proxy as any),
    ).resolves.toEqual({
        ...legacyContractPayload,
        contractLocked: payload.gated,
        deprecatedSignerLocked: payload.deprecatedSignerLocked,
    });

    const legacySignerPayload = { ...payload, deprecatedSignerLocked: undefined };
    sendMessage.mockResolvedValue({ payload: legacySignerPayload });

    await expect(
        ServiceWorkerReadonlyWallet.prototype.getBalance.call(proxy as any),
    ).resolves.toEqual({
        ...legacySignerPayload,
        contractLocked: payload.contractLocked,
        deprecatedSignerLocked: payload.pendingRecovery,
    });
});

// Errors cross the harness through the REAL structured-clone algorithm, so
// its fidelity is the platform's problem, not a hand-maintained simulation's.
// A stub that copied `name` verbatim once certified a fix the browser would
// have rejected (PR #803 review) — the real algorithm normalizes a custom
// Error name to "Error", which is exactly what these tests must see.
// Success payloads still pass by REFERENCE on purpose: responses carry spies,
// which do not clone. A test asserting that a success payload survives a real
// clone boundary (the bigint test) wraps its own envelope.
function structuredCloneResponse(response: any): any {
    if (!response || !response.error) return response;
    return { ...response, error: structuredClone(response.error) };
}

const createServiceWorkerHarness = (
    responder?: (message: any) => any,
    options?: {
        handlePing?: boolean;
        getStatusKey?: Uint8Array | null;
        contractSyncState?: ContractSyncState;
    },
) => {
    const handlePing = options?.handlePing ?? true;
    const contractSyncState: ContractSyncState = options?.contractSyncState ?? { mode: "online" };
    // Auto-answer GET_STATUS with this x-only key when the responder does not
    // handle it, so the create()/reinitialize() identity assertion can pass.
    // Pass `null` to disable the auto-answer (e.g. to exercise a worker that
    // reports no identity).
    const getStatusKey =
        options && "getStatusKey" in options ? options.getStatusKey : STUB_XONLY_PUBLIC_KEY;
    const listeners = new Set<MessageHandler>();

    const navigatorServiceWorker = {
        addEventListener: vi.fn((type: string, handler: MessageHandler) => {
            if (type === "message") listeners.add(handler);
        }),
        removeEventListener: vi.fn((type: string, handler: MessageHandler) => {
            if (type === "message") listeners.delete(handler);
        }),
    };

    let operatorUrl = DEFAULT_OPERATOR_URL;
    const serviceWorker = {
        postMessage: vi.fn((wireMessage: any) => {
            if (wireMessage.tag === "INITIALIZE_MESSAGE_BUS") {
                operatorUrl = wireMessage.config.operatorUrl;
            }
            const message = walletRequestOf(wireMessage);
            if (handlePing && message.tag === "PING") {
                listeners.forEach((handler) =>
                    handler({
                        data: { id: message.id, tag: "PONG" },
                    }),
                );
                return;
            }
            const response = responder ? responder(message) : null;
            if (response) {
                const cloned = structuredCloneResponse(response);
                listeners.forEach((handler) => handler({ data: cloned }));
                return;
            }
            if (message.type === "GET_STATUS" && getStatusKey !== null) {
                listeners.forEach((handler) =>
                    handler({
                        data: {
                            id: message.id,
                            tag: message.tag,
                            type: "WALLET_STATUS",
                            payload: {
                                walletInitialized: true,
                                xOnlyPublicKey: getStatusKey,
                                walletRequestBinding: testWalletBinding(getStatusKey!, operatorUrl),
                            },
                        },
                    }),
                );
            }
            // Auto-answer the contract-manager proxy's construction-time /
            // refresh sync-state probe so tests that don't care about sync state
            // don't hang. Tests that assert degraded state pass a `responder`.
            if (message.type === "GET_CONTRACT_SYNC_STATE") {
                listeners.forEach((handler) =>
                    handler({
                        data: {
                            id: message.id,
                            tag: message.tag,
                            type: "CONTRACT_SYNC_STATE",
                            payload: { syncState: contractSyncState },
                        },
                    }),
                );
            }
        }),
    };

    const emit = (data: any) => {
        const cloned = structuredCloneResponse(data);
        listeners.forEach((handler) => handler({ data: cloned }));
    };

    return { navigatorServiceWorker, serviceWorker, emit, listeners };
};

const createWallet = (serviceWorker: ServiceWorker, messageTag: string = DEFAULT_MESSAGE_TAG) =>
    bindTestWallet(
        new (ServiceWorkerReadonlyWallet as any)(
            serviceWorker,
            { xOnlyPublicKey: async () => STUB_XONLY_PUBLIC_KEY } as any,
            new InMemoryWalletRepository(),
            new InMemoryContractRepository(),
            messageTag,
        ) as ServiceWorkerReadonlyWallet,
        testWalletBinding(STUB_XONLY_PUBLIC_KEY),
    );

describe("ServiceWorkerReadonlyWallet", () => {
    const handler = new WalletMessageHandler();
    const messageTag = handler.messageTag;

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it("passes the activation timeout through setup", async () => {
        const serviceWorker = { state: "activated" } as ServiceWorker;
        const setupServiceWorkerMock = vi
            .spyOn(await import("../../src/worker/browser/utils"), "setupServiceWorker")
            .mockResolvedValue(serviceWorker);
        const createMock = vi
            .spyOn(ServiceWorkerReadonlyWallet, "create")
            .mockResolvedValue({} as ServiceWorkerReadonlyWallet);

        await ServiceWorkerReadonlyWallet.setup({
            serviceWorkerPath: "/sw.js",
            serviceWorkerActivationTimeoutMs: 30_000,
            operatorUrl: "https://ark.example",
            identity: {} as any,
        });

        expect(setupServiceWorkerMock).toHaveBeenCalledWith({
            path: "/sw.js",
            activationTimeoutMs: 30_000,
        });
        expect(createMock).toHaveBeenCalledWith(expect.objectContaining({ serviceWorker }));
    });

    it("sends GET_ADDRESS and returns the payload", async () => {
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => ({
            id: message.id,
            tag: messageTag,
            type: "ADDRESS",
            payload: { address: "bc1-test" },
        }));

        vi.stubGlobal("navigator", {
            serviceWorker: navigatorServiceWorker,
        } as any);

        const wallet = createWallet(serviceWorker as any, messageTag);
        await expect(wallet.getAddress()).resolves.toBe("bc1-test");

        expect(serviceWorker.postMessage).toHaveBeenCalledWith(
            scopedRequestMatching(
                expect.objectContaining({
                    tag: messageTag,
                    type: "GET_ADDRESS",
                }),
            ),
        );
    });

    it("returns boarding UTXOs from BOARDING_UTXOS payload", async () => {
        const utxos = [{ txid: "tx", vout: 0, value: 1, status: { confirmed: true } }];
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => ({
            id: message.id,
            tag: messageTag,
            type: "BOARDING_UTXOS",
            payload: { utxos },
        }));

        vi.stubGlobal("navigator", {
            serviceWorker: navigatorServiceWorker,
        } as any);

        const wallet = createWallet(serviceWorker as any, messageTag);
        await expect(wallet.getBoardingUtxos()).resolves.toEqual(utxos);
    });

    it("asks for selectable boarding UTXOs without sharing the plain read", async () => {
        const all = [{ txid: "all" }];
        const pick = [{ txid: "pick" }];
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => {
            if (message.type !== "GET_BOARDING_UTXOS") return null;
            return {
                id: message.id,
                tag: messageTag,
                type: "BOARDING_UTXOS",
                payload: { utxos: message.payload?.selectable ? pick : all },
            };
        });
        vi.stubGlobal("navigator", { serviceWorker: navigatorServiceWorker } as any);

        const wallet = createWallet(serviceWorker as any, messageTag);
        await expect(
            Promise.all([wallet.getBoardingUtxos(), wallet.getSelectableBoardingUtxos()]),
        ).resolves.toEqual([all, pick]);
    });

    it("takes the full boarding list from a worker that ignores the selectable flag", async () => {
        const utxos = [{ txid: "all" }];
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => ({
            id: message.id,
            tag: messageTag,
            type: "BOARDING_UTXOS",
            payload: { utxos },
        }));
        vi.stubGlobal("navigator", { serviceWorker: navigatorServiceWorker } as any);

        const wallet = createWallet(serviceWorker as any, messageTag);
        await expect(wallet.getSelectableBoardingUtxos()).resolves.toEqual(utxos);
    });

    it("asks the worker for the gated set over its own message", async () => {
        // The gate reads contract-row metadata, which exists only inside the
        // worker — so this cannot be a main-thread filter over GET_VTXOS.
        const vtxos = [{ txid: "tx", vout: 0, value: 1, virtualStatus: { state: "settled" } }];
        const filters: unknown[] = [];
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => {
            if (message.type !== "GET_SPENDABLE_VTXOS") return null;
            filters.push(message.payload.filter);
            return {
                id: message.id,
                tag: messageTag,
                type: "SPENDABLE_VTXOS",
                payload: { vtxos, filterApplied: true },
            };
        });

        vi.stubGlobal("navigator", { serviceWorker: navigatorServiceWorker } as any);

        const wallet = createWallet(serviceWorker as any, messageTag);
        await expect(
            wallet.getSpendableVtxos({
                watchedOnly: true,
                genericallySpendableOnly: true,
                maxSyncAgeMs: 60_000,
                requireSynced: true,
            }),
        ).resolves.toMatchObject([{ txid: "tx" }]);
        expect(filters).toEqual([
            {
                watchedOnly: true,
                genericallySpendableOnly: true,
                maxSyncAgeMs: 60_000,
                requireSynced: true,
            },
        ]);
    });

    it("rejects scoped reads from a worker that ignores contract scopes", async () => {
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) =>
            message.type === "GET_SPENDABLE_VTXOS"
                ? {
                      id: message.id,
                      tag: messageTag,
                      type: "SPENDABLE_VTXOS",
                      payload: { vtxos: [] },
                  }
                : null,
        );
        vi.stubGlobal("navigator", { serviceWorker: navigatorServiceWorker } as any);

        const wallet = createWallet(serviceWorker as any, messageTag);
        await expect(wallet.getSpendableVtxos({ watchedOnly: true })).rejects.toThrow(
            "does not support the requested contract scope",
        );
        await expect(wallet.getSpendableVtxos({ genericallySpendableOnly: true })).rejects.toThrow(
            "does not support the requested contract scope",
        );
        await expect(wallet.getSpendableVtxos({ requireSynced: true })).rejects.toThrow(
            "does not support the requested contract scope or freshness check",
        );
    });

    it("fails closed against a worker that predates the message", async () => {
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) =>
            message.type === "GET_SPENDABLE_VTXOS"
                ? { id: message.id, tag: messageTag, error: new Error("Unknown message") }
                : null,
        );

        vi.stubGlobal("navigator", { serviceWorker: navigatorServiceWorker } as any);

        const wallet = createWallet(serviceWorker as any, messageTag);
        await expect(wallet.getSpendableVtxos()).rejects.toThrow("Unknown message");
        // No GET_VTXOS fallback: degrading to the ungated read would make the
        // gate advisory for the whole worker-activation window of every deploy.
        expect(serviceWorker.postMessage).not.toHaveBeenCalledWith(
            scopedRequestMatching(expect.objectContaining({ type: "GET_VTXOS" })),
        );
    });

    it("round-trips GET_OPERATOR_INFO, bigints intact", async () => {
        // Guards the wire-format decision documented on `ResponseGetOperatorInfo`:
        // a serializer inserted on either side would fail this deep-compare.
        //
        // Cloned for real here rather than through the harness's
        // `structuredCloneResponse`, which returns success responses by
        // reference — without this the payload would never cross a clone
        // boundary and the bigint claim would rest on the object identity the
        // stub happens to preserve. Scoped to this test: the shared helper is
        // used by responses carrying spies, which do not clone.
        const info = { network: "regtest", signerPubkey: "02ab", unilateralExitDelay: 4096n };
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) =>
            message.type === "GET_OPERATOR_INFO"
                ? structuredClone({
                      id: message.id,
                      tag: messageTag,
                      type: "OPERATOR_INFO",
                      payload: { info },
                  })
                : null,
        );

        vi.stubGlobal("navigator", { serviceWorker: navigatorServiceWorker } as any);

        const wallet = createWallet(serviceWorker as any, messageTag);
        await expect(wallet.getOperatorInfo()).resolves.toEqual(info);
        expect(serviceWorker.postMessage).toHaveBeenCalledWith(
            scopedRequestMatching(expect.objectContaining({ type: "GET_OPERATOR_INFO" })),
        );
    });

    it("sends requireLive on the wire, and omits payload for the default read", async () => {
        // The other half of the fail-closed path: the page proxy must put the
        // option INTO the message, and must not grow a payload key on the
        // default read. (Dedup is unaffected either way: the key is
        // JSON.stringify, which drops undefined-valued properties.)
        const info = { network: "regtest" };
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) =>
            message.type === "GET_OPERATOR_INFO"
                ? { id: message.id, tag: messageTag, type: "OPERATOR_INFO", payload: { info } }
                : null,
        );

        vi.stubGlobal("navigator", { serviceWorker: navigatorServiceWorker } as any);

        const wallet = createWallet(serviceWorker as any, messageTag);

        await expect(wallet.getOperatorInfo({ requireLive: true })).resolves.toEqual(info);
        expect(serviceWorker.postMessage).toHaveBeenLastCalledWith(
            scopedRequestMatching(
                expect.objectContaining({
                    type: "GET_OPERATOR_INFO",
                    payload: { requireLive: true },
                }),
            ),
        );

        await expect(wallet.getOperatorInfo()).resolves.toEqual(info);
        const lastWire = (serviceWorker.postMessage as any).mock.calls.at(-1)[0];
        expect(lastWire).toEqual(
            scopedRequestMatching(expect.objectContaining({ type: "GET_OPERATOR_INFO" })),
        );
        const last = walletRequestOf(lastWire);
        expect(last.type).toBe("GET_OPERATOR_INFO");
        expect("payload" in last).toBe(false);
    });

    it("proxies getOutputIndexer over its own INDEXER_* messages", async () => {
        // The page holds no provider, so the reader has to be an RPC proxy.
        // `INDEXER_GET_VTXOS`, not `GET_VTXOS`: the latter answers the wallet's
        // own outputs from repositories, and answering an arbitrary-script
        // query with it would quietly return the wrong set.
        const vtxos = [{ txid: "ab".repeat(32), vout: 0, value: 1000 }];
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => {
            if (message.type === "INDEXER_GET_VTXOS") {
                return {
                    id: message.id,
                    tag: messageTag,
                    type: "INDEXER_VTXOS",
                    payload: { vtxos },
                };
            }
            if (message.type === "INDEXER_GET_VIRTUAL_TXS") {
                return {
                    id: message.id,
                    tag: messageTag,
                    type: "INDEXER_VIRTUAL_TXS",
                    payload: { txs: ["deadbeef"] },
                };
            }
            return null;
        });

        vi.stubGlobal("navigator", { serviceWorker: navigatorServiceWorker } as any);

        const wallet = createWallet(serviceWorker as any, messageTag);
        const reader = await wallet.getOutputIndexer();

        // Normalized page-side, not passed through: the worker normalizes too,
        // but a page can run against an older installed worker, so the seam's
        // guarantee has to be structural rather than trusted.
        const read = await reader.getVtxos({ scripts: ["5120aa"] });
        expect(read.vtxos[0]).toMatchObject({
            txid: vtxos[0].txid,
            isSpent: false,
            isSwept: false,
            isPreconfirmed: false,
            spentBy: "",
            commitmentTxIds: [],
        });
        expect(serviceWorker.postMessage).toHaveBeenCalledWith(
            scopedRequestMatching(
                expect.objectContaining({
                    type: "INDEXER_GET_VTXOS",
                    payload: { opts: { scripts: ["5120aa"] } },
                }),
            ),
        );
        // never the wallet-scoped read
        expect(serviceWorker.postMessage).not.toHaveBeenCalledWith(
            scopedRequestMatching(expect.objectContaining({ type: "GET_VTXOS" })),
        );

        await expect(reader.getVirtualTxs(["cd".repeat(32)])).resolves.toEqual({
            txs: ["deadbeef"],
        });
    });

    it("keeps a worker-side typed error reachable as `cause`", async () => {
        // The worker's resolveArkInfo distinguishes offline (retry) from a
        // corrupt cache (re-onboard). The REAL clone algorithm normalizes a
        // custom Error name to "Error" — this test certified the opposite
        // until review caught the harness copying `name` verbatim — so the
        // worker sends `errorName` as plain data (stamped at the bus egress,
        // `MessageBus.deliverResponse`) and the page restores it. The harness
        // passes the error through the REAL structured clone, so the
        // normalization under test is the platform's, not a simulation's.
        const worker = new Error("no cached snapshot");
        worker.name = "ProviderUnavailableError";
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) =>
            message.type === "GET_OPERATOR_INFO"
                ? {
                      id: message.id,
                      tag: messageTag,
                      error: worker,
                      errorName: worker.name,
                  }
                : null,
        );

        vi.stubGlobal("navigator", { serviceWorker: navigatorServiceWorker } as any);

        const wallet = createWallet(serviceWorker as any, messageTag);
        const err = (await wallet.getOperatorInfo().catch((e: unknown) => e)) as Error;
        expect((err.cause as Error).name).toBe("ProviderUnavailableError");
    });

    it("degrades to the clone-normalized name against a worker without errorName", async () => {
        // Rolling-upgrade window: a worker built before `errorName` sends only
        // the Error, whose custom name the clone normalizes away. The page
        // must not crash — the caller just cannot branch until the worker
        // updates.
        const worker = new Error("no cached snapshot");
        worker.name = "ProviderUnavailableError";
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) =>
            message.type === "GET_OPERATOR_INFO"
                ? { id: message.id, tag: messageTag, error: worker }
                : null,
        );

        vi.stubGlobal("navigator", { serviceWorker: navigatorServiceWorker } as any);

        const wallet = createWallet(serviceWorker as any, messageTag);
        const err = (await wallet.getOperatorInfo().catch((e: unknown) => e)) as Error;
        expect((err.cause as Error).name).toBe("Error");
        expect((err.cause as Error).message).toBe("no cached snapshot");
    });

    it("rejects when the response contains an error", async () => {
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => ({
            id: message.id,
            tag: messageTag,
            error: new Error("boom"),
        }));

        vi.stubGlobal("navigator", {
            serviceWorker: navigatorServiceWorker,
        } as any);

        const wallet = createWallet(serviceWorker as any, messageTag);
        await expect(wallet.getBalance()).rejects.toThrow("boom");
    });

    it("routes contract manager calls through WalletUpdater messages", async () => {
        const contract = { id: "c1" };
        const contracts = [contract];
        const contractsWithVtxos = [{ contract, vtxos: [] }];
        const paths = [{ id: "p1" }];

        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => {
            switch (message.type) {
                case "CREATE_CONTRACT":
                    return {
                        id: message.id,
                        tag: messageTag,
                        type: "CONTRACT_CREATED",
                        payload: { contract },
                    };
                case "GET_CONTRACTS":
                    return {
                        id: message.id,
                        tag: messageTag,
                        type: "CONTRACTS",
                        payload: { contracts },
                    };
                case "GET_CONTRACTS_WITH_VTXOS":
                    return {
                        id: message.id,
                        tag: messageTag,
                        type: "CONTRACTS_WITH_VTXOS",
                        payload: { contracts: contractsWithVtxos },
                    };
                case "UPDATE_CONTRACT":
                    return {
                        id: message.id,
                        tag: messageTag,
                        type: "CONTRACT_UPDATED",
                        payload: { contract },
                    };
                case "DELETE_CONTRACT":
                    return {
                        id: message.id,
                        tag: messageTag,
                        type: "CONTRACT_DELETED",
                        payload: { deleted: true },
                    };
                case "GET_SPENDABLE_PATHS":
                    return {
                        id: message.id,
                        tag: messageTag,
                        type: "SPENDABLE_PATHS",
                        payload: { paths },
                    };
                case "IS_CONTRACT_MANAGER_WATCHING":
                    return {
                        id: message.id,
                        tag: messageTag,
                        type: "CONTRACT_WATCHING",
                        payload: { isWatching: true },
                    };
                case "GET_UNSUPPORTED_CONTRACTS":
                    return {
                        id: message.id,
                        tag: messageTag,
                        type: "UNSUPPORTED_CONTRACTS",
                        payload: { contracts },
                    };
                default:
                    return null;
            }
        });

        vi.stubGlobal("navigator", {
            serviceWorker: navigatorServiceWorker,
        } as any);

        const wallet = createWallet(serviceWorker as any, messageTag);
        const manager = await wallet.getContractManager();

        await expect(
            manager.createContract({
                type: "test",
                params: {},
                script: "00",
                address: "addr",
            } as any),
        ).resolves.toEqual(contract);
        await expect(manager.getContracts()).resolves.toEqual(contracts);
        await expect(
            manager.getContractsWithVtxos({} as any, undefined, {
                maxSyncAgeMs: 60_000,
                unspentOnly: true,
            }),
        ).resolves.toEqual(contractsWithVtxos);
        await expect(
            manager.getContractsWithVtxos({} as any, undefined, { requireSynced: true }),
        ).rejects.toThrow("Failed to get contracts with vtxos");
        expect(serviceWorker.postMessage).toHaveBeenCalledWith(
            scopedRequestMatching(
                expect.objectContaining({
                    type: "GET_CONTRACTS_WITH_VTXOS",
                    payload: { filter: {}, options: { maxSyncAgeMs: 60_000, unspentOnly: true } },
                }),
            ),
        );
        expect(serviceWorker.postMessage).toHaveBeenCalledWith(
            scopedRequestMatching(
                expect.objectContaining({
                    type: "GET_CONTRACTS_WITH_VTXOS",
                    payload: expect.objectContaining({ options: { requireSynced: true } }),
                }),
            ),
        );
        await expect(manager.updateContract("c1", { label: "new" })).resolves.toEqual(contract);
        await expect(manager.deleteContract("c1")).resolves.toBeUndefined();
        await expect(manager.getSpendablePaths({ contractScript: "c1" } as any)).resolves.toEqual(
            paths,
        );
        await expect(manager.isWatching()).resolves.toBe(true);
        await expect(manager.getUnsupportedContracts()).resolves.toEqual(contracts);

        expect(serviceWorker.postMessage).toHaveBeenCalledWith(
            scopedRequestMatching(
                expect.objectContaining({
                    tag: messageTag,
                    type: "CREATE_CONTRACT",
                }),
            ),
        );
    });

    it("relays CONTRACT_EVENT broadcasts to onContractEvent subscribers", async () => {
        const { navigatorServiceWorker, serviceWorker, emit, listeners } =
            createServiceWorkerHarness();

        vi.stubGlobal("navigator", {
            serviceWorker: navigatorServiceWorker,
        } as any);

        const wallet = createWallet(serviceWorker as any, messageTag);
        const manager = await wallet.getContractManager();

        const callback = vi.fn();
        const unsubscribe = manager.onContractEvent(callback);

        emit({
            tag: messageTag,
            type: "CONTRACT_EVENT",
            broadcast: true,
            walletRequestBinding: testWalletBinding(STUB_XONLY_PUBLIC_KEY),
            payload: { event: { type: "connection_reset", timestamp: 1 } },
        });

        expect(callback).toHaveBeenCalledWith({
            type: "connection_reset",
            timestamp: 1,
        });

        unsubscribe();
        emit({
            tag: messageTag,
            type: "CONTRACT_EVENT",
            broadcast: true,
            walletRequestBinding: testWalletBinding(STUB_XONLY_PUBLIC_KEY),
            payload: { event: { type: "connection_reset", timestamp: 2 } },
        });

        expect(callback).toHaveBeenCalledTimes(1);
        expect(listeners.size).toBe(0);
    });

    it("seeds the contract-manager proxy sync cache from the worker (degraded, not the online stub)", async () => {
        const degraded: ContractSyncState = {
            mode: "degraded",
            reason: "indexer down",
            lastSyncedAt: 7,
        };
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness(undefined, {
            contractSyncState: degraded,
        });
        vi.stubGlobal("navigator", { serviceWorker: navigatorServiceWorker } as any);

        const wallet = createWallet(serviceWorker as any, messageTag);
        const manager = await wallet.getContractManager();

        expect(manager.getSyncState()).toEqual(degraded);
    });

    it("refreshes the proxy sync cache after getContractsWithVtxos", async () => {
        let syncProbe = 0;
        const responder = (message: any) => {
            if (message.type === "GET_CONTRACTS_WITH_VTXOS") {
                return {
                    id: message.id,
                    tag: messageTag,
                    type: "CONTRACTS_WITH_VTXOS",
                    payload: { contracts: [] },
                };
            }
            if (message.type === "GET_CONTRACT_SYNC_STATE") {
                syncProbe += 1;
                return {
                    id: message.id,
                    tag: messageTag,
                    type: "CONTRACT_SYNC_STATE",
                    payload: {
                        syncState:
                            syncProbe === 1
                                ? { mode: "online" }
                                : { mode: "degraded", reason: "indexer down" },
                    },
                };
            }
            return null;
        };
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness(responder);
        vi.stubGlobal("navigator", { serviceWorker: navigatorServiceWorker } as any);

        const wallet = createWallet(serviceWorker as any, messageTag);
        const manager = await wallet.getContractManager(); // probe #1 → online
        expect(manager.getSyncState()).toEqual({ mode: "online" });

        await manager.getContractsWithVtxos({} as any); // worker degraded → probe #2
        expect(manager.getSyncState()).toMatchObject({ mode: "degraded", reason: "indexer down" });
    });

    it("reports degraded (never a fabricated online) when the initial sync-state probe fails", async () => {
        // Probe fails (error response) — models a timeout / old worker / error.
        const responder = (message: any) => {
            if (message.type === "GET_CONTRACT_SYNC_STATE") {
                return { id: message.id, tag: messageTag, error: new Error("probe failed") };
            }
            return null;
        };
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness(responder);
        vi.stubGlobal("navigator", { serviceWorker: navigatorServiceWorker } as any);

        const wallet = createWallet(serviceWorker as any, messageTag);
        const manager = await wallet.getContractManager();

        expect(manager.getSyncState().mode).toBe("degraded");
    });

    it("recovers from a failed initial probe once an operation refresh succeeds", async () => {
        let probe = 0;
        const responder = (message: any) => {
            if (message.type === "GET_CONTRACTS_WITH_VTXOS") {
                return {
                    id: message.id,
                    tag: messageTag,
                    type: "CONTRACTS_WITH_VTXOS",
                    payload: { contracts: [] },
                };
            }
            if (message.type === "GET_CONTRACT_SYNC_STATE") {
                probe += 1;
                // Construction probe fails; the post-operation probe succeeds.
                return probe === 1
                    ? { id: message.id, tag: messageTag, error: new Error("probe failed") }
                    : {
                          id: message.id,
                          tag: messageTag,
                          type: "CONTRACT_SYNC_STATE",
                          payload: { syncState: { mode: "online" } },
                      };
            }
            return null;
        };
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness(responder);
        vi.stubGlobal("navigator", { serviceWorker: navigatorServiceWorker } as any);

        const wallet = createWallet(serviceWorker as any, messageTag);
        const manager = await wallet.getContractManager();
        expect(manager.getSyncState().mode).toBe("degraded"); // initial probe failed

        await manager.getContractsWithVtxos({} as any); // refresh succeeds
        expect(manager.getSyncState()).toEqual({ mode: "online" });
    });

    it("preserves the last known state when a refresh fails after a prior success", async () => {
        let probe = 0;
        const responder = (message: any) => {
            if (message.type === "GET_CONTRACTS_WITH_VTXOS") {
                return {
                    id: message.id,
                    tag: messageTag,
                    type: "CONTRACTS_WITH_VTXOS",
                    payload: { contracts: [] },
                };
            }
            if (message.type === "GET_CONTRACT_SYNC_STATE") {
                probe += 1;
                // Construction probe succeeds (online); the post-operation probe fails.
                return probe === 1
                    ? {
                          id: message.id,
                          tag: messageTag,
                          type: "CONTRACT_SYNC_STATE",
                          payload: { syncState: { mode: "online" } },
                      }
                    : { id: message.id, tag: messageTag, error: new Error("probe failed") };
            }
            return null;
        };
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness(responder);
        vi.stubGlobal("navigator", { serviceWorker: navigatorServiceWorker } as any);

        const wallet = createWallet(serviceWorker as any, messageTag);
        const manager = await wallet.getContractManager();
        expect(manager.getSyncState()).toEqual({ mode: "online" });

        await manager.getContractsWithVtxos({} as any); // refresh fails → keep last known
        expect(manager.getSyncState()).toEqual({ mode: "online" });
    });
});

const createSWWallet = (
    serviceWorker: ServiceWorker,
    messageTag: string = DEFAULT_MESSAGE_TAG,
    hasDelegate: boolean = false,
    executorUrl?: string,
) =>
    bindTestWallet(
        new (ServiceWorkerWallet as any)(
            serviceWorker,
            { toHex: () => "deadbeef", xOnlyPublicKey: async () => STUB_XONLY_PUBLIC_KEY } as any,
            new InMemoryWalletRepository(),
            new InMemoryContractRepository(),
            messageTag,
            hasDelegate,
            undefined,
            executorUrl,
        ) as ServiceWorkerWallet,
        testWalletBinding(STUB_XONLY_PUBLIC_KEY),
    );

describe("ServiceWorkerWallet", () => {
    const handler = new WalletMessageHandler();
    const messageTag = handler.messageTag;

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("proxies getSubmitProvider over SUBMIT_TX and FINALIZE_TX", async () => {
        // The broadcast leg of the seam, end to end from the page. Worth its own
        // round-trip test rather than leaning on the worker-side handler cases:
        // this is the only money-moving path the page can reach, and the client
        // proxy is what turns a `submitTx(...)` call into the wire message.
        const submitted = {
            arkTxid: "cd".repeat(32),
            finalArkTx: "70736274ff",
            signedCheckpointTxs: ["aa"],
        };
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => {
            if (message.type === "SUBMIT_TX") {
                return {
                    id: message.id,
                    tag: messageTag,
                    type: "SUBMIT_TX_SUCCESS",
                    payload: submitted,
                };
            }
            if (message.type === "FINALIZE_TX") {
                // no payload — finalize answers with the bare success envelope
                return { id: message.id, tag: messageTag, type: "FINALIZE_TX_SUCCESS" };
            }
            return null;
        });

        vi.stubGlobal("navigator", { serviceWorker: navigatorServiceWorker } as any);

        const wallet = createSWWallet(serviceWorker as any, messageTag, false);
        const broadcaster = await wallet.getSubmitProvider();

        await expect(broadcaster.submitTx("70736274ff", ["aa"])).resolves.toEqual(submitted);
        expect(serviceWorker.postMessage).toHaveBeenCalledWith(
            scopedRequestMatching(
                expect.objectContaining({
                    type: "SUBMIT_TX",
                    payload: { signedArkTx: "70736274ff", checkpointTxs: ["aa"] },
                }),
            ),
        );

        await expect(broadcaster.finalizeTx("cd".repeat(32), ["bb"])).resolves.toBeUndefined();
        expect(serviceWorker.postMessage).toHaveBeenCalledWith(
            scopedRequestMatching(
                expect.objectContaining({
                    type: "FINALIZE_TX",
                    payload: { arkTxid: "cd".repeat(32), finalCheckpointTxs: ["bb"] },
                }),
            ),
        );
    });

    it("getDelegateManager returns undefined when no delegate configured", async () => {
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness();

        vi.stubGlobal("navigator", {
            serviceWorker: navigatorServiceWorker,
        } as any);

        const wallet = createSWWallet(serviceWorker as any, messageTag, false);
        await expect(wallet.getDelegateManager()).resolves.toBeUndefined();
    });

    it("getDelegateManager returns a manager that proxies messages", async () => {
        const delegateInfo = {
            pubkey: "02abc",
            fee: "100",
            delegateAddress: "tark1addr",
            delegatorAddress: "tark1addr",
        };

        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => {
            switch (message.type) {
                case "GET_DELEGATE_INFO":
                    return {
                        id: message.id,
                        tag: messageTag,
                        type: "DELEGATE_INFO",
                        payload: { info: delegateInfo },
                    };
                case "DELEGATE":
                    return {
                        id: message.id,
                        tag: messageTag,
                        type: "DELEGATE_SUCCESS",
                        payload: {
                            delegated: [{ txid: "abc", vout: 0 }],
                            failed: [],
                        },
                    };
                default:
                    return null;
            }
        });

        vi.stubGlobal("navigator", {
            serviceWorker: navigatorServiceWorker,
        } as any);

        const wallet = createSWWallet(serviceWorker as any, messageTag, true);
        const manager = await wallet.getDelegateManager();
        expect(manager).toBeDefined();

        await expect(manager!.getDelegateInfo()).resolves.toEqual(delegateInfo);
        expect(serviceWorker.postMessage).toHaveBeenCalledWith(
            scopedRequestMatching(
                expect.objectContaining({
                    tag: messageTag,
                    type: "GET_DELEGATE_INFO",
                }),
            ),
        );

        const result = await manager!.delegate([{ txid: "abc", vout: 0 }] as any, "dest-addr");
        expect(result).toEqual({
            delegated: [{ txid: "abc", vout: 0 }],
            failed: [],
        });
        expect(serviceWorker.postMessage).toHaveBeenCalledWith(
            scopedRequestMatching(
                expect.objectContaining({
                    tag: messageTag,
                    type: "DELEGATE",
                }),
            ),
        );
    });

    it("getExecutorManager runs on the page, only with an Executor URL", async () => {
        const { serviceWorker } = createServiceWorkerHarness(() => null);
        await expect(
            createSWWallet(serviceWorker as any, messageTag).getExecutorManager(),
        ).resolves.toBeUndefined();
        const manager = await createSWWallet(
            serviceWorker as any,
            messageTag,
            false,
            "https://executor.test",
        ).getExecutorManager();
        expect(manager).toBeInstanceOf(ExecutorManagerImpl);
        expect((manager as ExecutorManagerImpl).executorProvider).toMatchObject({
            url: "https://executor.test",
        });
    });

    it("reports its contract manager disposed once the wallet is", async () => {
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => ({
            id: message.id,
            tag: messageTag,
            type: `${message.type}_SUCCESS`,
            payload: {},
        }));
        vi.stubGlobal("navigator", { serviceWorker: navigatorServiceWorker } as any);
        const wallet = createSWWallet(serviceWorker as any, messageTag);
        const manager = await wallet.getContractManager();
        expect(manager.isDisposed).toBe(false);

        await wallet.dispose();

        expect(manager.isDisposed).toBe(true);
    });

    it("cosignOnchainTx sends a Transaction as base64 PSBT and sendOnchain forwards params", async () => {
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => {
            if (message.type === "COSIGN_ONCHAIN_TX" || message.type === "SEND_ONCHAIN") {
                return {
                    id: message.id,
                    tag: messageTag,
                    type: `${message.type}_SUCCESS`,
                    payload: { txid: "tx-" + message.type },
                };
            }
            return null;
        });
        vi.stubGlobal("navigator", { serviceWorker: navigatorServiceWorker } as any);
        const wallet = createSWWallet(serviceWorker as any, messageTag);
        const tx = new Transaction({ version: 2 });
        tx.addInput({ txid: new Uint8Array(32).fill(1), index: 0 });

        await expect(wallet.cosignOnchainTx(tx)).resolves.toBe("tx-COSIGN_ONCHAIN_TX");
        const params = { outputs: [], sweepTo: "bc1-dest" };
        await expect(wallet.sendOnchain(params)).resolves.toBe("tx-SEND_ONCHAIN");

        const wireMessages = serviceWorker.postMessage.mock.calls.map((c: any[]) => c[0]);
        expect(wireMessages).toEqual(
            expect.arrayContaining([
                scopedRequestMatching(expect.objectContaining({ type: "COSIGN_ONCHAIN_TX" })),
                scopedRequestMatching(expect.objectContaining({ type: "SEND_ONCHAIN" })),
            ]),
        );
        const sent = wireMessages.map(walletRequestOf);
        const cosign = sent.find((m: any) => m.type === "COSIGN_ONCHAIN_TX");
        expect(cosign.payload.psbt).toBe(base64.encode(tx.toPSBT()));
        expect(sent.find((m: any) => m.type === "SEND_ONCHAIN").payload).toEqual(params);
    });

    it("canSendOnchain asks with a message of its own and never sends", async () => {
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) =>
            message.type === "CAN_SEND_ONCHAIN"
                ? {
                      id: message.id,
                      tag: messageTag,
                      type: "CAN_SEND_ONCHAIN_SUCCESS",
                      payload: { can: true },
                  }
                : null,
        );
        vi.stubGlobal("navigator", { serviceWorker: navigatorServiceWorker } as any);
        const wallet = createSWWallet(serviceWorker as any, messageTag);
        const params = { outputs: [{ address: "bc1-dest", amount: 1_000 }] };

        await expect(wallet.canSendOnchain(params)).resolves.toBe(true);

        const sent = serviceWorker.postMessage.mock.calls.map((c: any[]) => walletRequestOf(c[0]));
        expect(sent.map((m: any) => m.type)).toContain("CAN_SEND_ONCHAIN");
        expect(sent.map((m: any) => m.type)).not.toContain("SEND_ONCHAIN");
        expect(sent.find((m: any) => m.type === "CAN_SEND_ONCHAIN").payload).toEqual(params);
    });

    it.each([
        [
            "Rejected",
            new OnchainCosignRejectedError("too late", "INVALID_ARK_PSBT"),
            OnchainCosignRejectedError,
            true,
        ],
        [
            "Preflight",
            new OnchainCosignPreflightError("nothing"),
            OnchainCosignPreflightError,
            true,
        ],
        ["Unsupported", new OnchainCosignUnsupportedError(), OnchainCosignUnsupportedError, true],
        ["Ambiguous", new OnchainCosignAmbiguousError("500"), OnchainCosignAmbiguousError, false],
    ])("rehydrates a cloned %s error from the worker", async (_name, error, cls, fallback) => {
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => ({
            id: message.id,
            tag: messageTag,
            error: new Error(error.message),
        }));
        vi.stubGlobal("navigator", { serviceWorker: navigatorServiceWorker } as any);
        const wallet = createSWWallet(serviceWorker as any, messageTag);

        for (const call of [
            wallet.cosignOnchainTx("cHNidP8="),
            wallet.sendOnchain({ outputs: [], sweepTo: "bc1-dest" }),
        ]) {
            const err = await call.catch((e) => e);
            expect(err).toBeInstanceOf(cls);
            expect(isCosignFallback(err)).toBe(fallback);
            expect(err).toEqual(error);
        }
    });

    it("maps an older worker's unknown-message reply to OnchainCosignUnsupportedError", async () => {
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => ({
            id: message.id,
            tag: messageTag,
            error: new Error("Unknown message"),
        }));
        vi.stubGlobal("navigator", { serviceWorker: navigatorServiceWorker } as any);
        const wallet = createSWWallet(serviceWorker as any, messageTag);

        for (const call of [
            wallet.cosignOnchainTx("cHNidP8="),
            wallet.sendOnchain({ outputs: [], sweepTo: "bc1-dest" }),
        ]) {
            const err = await call.catch((e) => e);
            expect(err).toBeInstanceOf(OnchainCosignUnsupportedError);
            expect(isCosignFallback(err)).toBe(true);
        }
    });

    it("reports a cosign the page stopped waiting for as ambiguous", async () => {
        vi.useFakeTimers();
        try {
            const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness(
                () => null,
            );
            vi.stubGlobal("navigator", { serviceWorker: navigatorServiceWorker } as any);
            const wallet = createSWWallet(serviceWorker as any, messageTag);

            for (const call of [
                () => wallet.cosignOnchainTx("cHNidP8="),
                () => wallet.sendOnchain({ outputs: [], sweepTo: "bc1-dest" }),
            ]) {
                const outcome = call().catch((e) => e);
                await vi.advanceTimersByTimeAsync(50_000);
                const err = await outcome;
                expect(err).toBeInstanceOf(OnchainCosignAmbiguousError);
                expect(err.cause).toBeInstanceOf(ServiceWorkerTimeoutError);
                expect(isCosignFallback(err)).toBe(false);
            }
        } finally {
            vi.useRealTimers();
        }
    });

    it("passes unrelated worker errors through unchanged", async () => {
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => ({
            id: message.id,
            tag: messageTag,
            error: new Error("boom"),
        }));
        vi.stubGlobal("navigator", { serviceWorker: navigatorServiceWorker } as any);
        const wallet = createSWWallet(serviceWorker as any, messageTag);
        const err = await wallet.sendOnchain({ outputs: [] }).catch((e) => e);
        expect(err.message).toBe("boom");
        expect(isCosignFallback(err)).toBe(false);
    });

    it("restore() forwards its options and resolves on RESTORE_WALLET_SUCCESS", async () => {
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => {
            if (message.type === "RESTORE_WALLET") {
                return {
                    id: message.id,
                    tag: messageTag,
                    type: "RESTORE_WALLET_SUCCESS",
                };
            }
            return null;
        });

        vi.stubGlobal("navigator", {
            serviceWorker: navigatorServiceWorker,
        } as any);

        const wallet = createSWWallet(serviceWorker as any, messageTag);
        await expect(
            wallet.restore({ gapLimit: 30, ignoreBirthday: true }),
        ).resolves.toBeUndefined();
        expect(serviceWorker.postMessage).toHaveBeenCalledWith(
            scopedRequestMatching(
                expect.objectContaining({
                    tag: messageTag,
                    type: "RESTORE_WALLET",
                    payload: { gapLimit: 30, ignoreBirthday: true },
                }),
            ),
        );
    });

    it("restore() defaults to an empty payload when called without options", async () => {
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => ({
            id: message.id,
            tag: messageTag,
            type: "RESTORE_WALLET_SUCCESS",
        }));

        vi.stubGlobal("navigator", {
            serviceWorker: navigatorServiceWorker,
        } as any);

        const wallet = createSWWallet(serviceWorker as any, messageTag);
        await expect(wallet.restore()).resolves.toBeUndefined();
        expect(serviceWorker.postMessage).toHaveBeenCalledWith(
            scopedRequestMatching(
                expect.objectContaining({
                    type: "RESTORE_WALLET",
                    payload: {},
                }),
            ),
        );
    });

    it("restore() joins a pending scan, but sends a birthday bypass of its own", async () => {
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => ({
            id: message.id,
            tag: messageTag,
            type: "RESTORE_WALLET_SUCCESS",
        }));

        vi.stubGlobal("navigator", {
            serviceWorker: navigatorServiceWorker,
        } as any);

        const wallet = createSWWallet(serviceWorker as any, messageTag);
        await Promise.all([
            wallet.restore(),
            wallet.restore(),
            wallet.restore({ ignoreBirthday: true }),
        ]);
        const payloads = (serviceWorker.postMessage as ReturnType<typeof vi.fn>).mock.calls
            .map(([message]) => walletRequestOf(message))
            .filter((message) => message.type === "RESTORE_WALLET")
            .map((message) => message.payload);
        expect(payloads).toEqual([{}, { ignoreBirthday: true }]);
    });

    it("restore() reconstructs a worker-side AggregateError on the page", async () => {
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => {
            if (message.type !== "RESTORE_WALLET") return null;
            return {
                id: message.id,
                tag: messageTag,
                error: {
                    name: "AggregateError",
                    message: "restore failed",
                    errors: [
                        { name: "HandlerAError", message: "handler-a-failed" },
                        { name: "Error", message: "handler-b-failed" },
                    ],
                },
            };
        });

        vi.stubGlobal("navigator", {
            serviceWorker: navigatorServiceWorker,
        } as any);

        const wallet = createSWWallet(serviceWorker as any, messageTag);
        let caught: unknown;
        try {
            await wallet.restore({ gapLimit: 20 });
        } catch (err) {
            caught = err;
        }

        expect(caught).toBeInstanceOf(AggregateError);
        const agg = caught as AggregateError;
        expect(agg.message).toBe("restore failed");
        expect(agg.errors).toHaveLength(2);
        expect(agg.errors[0]).toBeInstanceOf(Error);
        expect((agg.errors[0] as Error).name).toBe("HandlerAError");
        expect((agg.errors[0] as Error).message).toBe("handler-a-failed");
        expect((agg.errors[1] as Error).message).toBe("handler-b-failed");
    });

    it("restore() propagates non-AggregateError failures as-is", async () => {
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => {
            if (message.type !== "RESTORE_WALLET") return null;
            return {
                id: message.id,
                tag: messageTag,
                error: new Error("boom"),
            };
        });

        vi.stubGlobal("navigator", {
            serviceWorker: navigatorServiceWorker,
        } as any);

        const wallet = createSWWallet(serviceWorker as any, messageTag);
        await expect(wallet.restore()).rejects.toThrow("boom");
    });

    // `split.plan` is a function and the options object is posted to the worker.
    it("refuses renewVtxos with a split rather than failing to clone it", async () => {
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness();

        vi.stubGlobal("navigator", {
            serviceWorker: navigatorServiceWorker,
        } as any);

        const wallet = createSWWallet(serviceWorker as any, messageTag);
        const manager = await wallet.getVtxoManager();

        await expect(
            manager.renewVtxos(undefined, { split: { maxOutputs: 4, plan: () => [1000n] } }),
        ).rejects.toThrow("split is not supported over the service worker");
        expect(serviceWorker.postMessage).not.toHaveBeenCalledWith(
            scopedRequestMatching(expect.objectContaining({ type: "RENEW_VTXOS" })),
        );
    });

    it("runs local hooks after worker recovery", async () => {
        const events: string[] = [];
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => {
            if (message.type !== "RESTORE_WALLET") return null;
            events.push("worker");
            return {
                id: message.id,
                tag: messageTag,
                type: "RESTORE_WALLET_SUCCESS",
            };
        });
        vi.stubGlobal("navigator", { serviceWorker: navigatorServiceWorker } as any);
        const wallet = createSWWallet(serviceWorker as any, messageTag);
        const unregister = registerWalletRestoreHook(wallet, {
            id: "local",
            restore: async (restoredWallet) => {
                expect(restoredWallet).toBe(wallet);
                events.push("hook");
            },
        });

        await wallet.restore();

        unregister();
        expect(events).toEqual(["worker", "hook"]);
    });

    it("coalesces worker recovery through local hook completion", async () => {
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => {
            if (message.type !== "RESTORE_WALLET") return null;
            return {
                id: message.id,
                tag: messageTag,
                type: "RESTORE_WALLET_SUCCESS",
            };
        });
        vi.stubGlobal("navigator", { serviceWorker: navigatorServiceWorker } as any);
        const wallet = createSWWallet(serviceWorker as any, messageTag);
        let releaseHook: () => void = () => undefined;
        const hookGate = new Promise<void>((resolve) => {
            releaseHook = resolve;
        });
        const hook = vi.fn(async () => hookGate);
        const unregister = registerWalletRestoreHook(wallet, {
            id: "delayed",
            restore: hook,
        });

        const first = wallet.restore();
        await vi.waitFor(() => expect(hook).toHaveBeenCalledOnce());
        const second = wallet.restore();
        releaseHook();
        await Promise.all([first, second]);

        unregister();
        expect(hook).toHaveBeenCalledOnce();
        expect(
            serviceWorker.postMessage.mock.calls.filter(
                ([wire]) => walletRequestOf(wire).type === "RESTORE_WALLET",
            ),
        ).toHaveLength(1);
    });

    it("skips local hooks when worker recovery fails", async () => {
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => {
            if (message.type !== "RESTORE_WALLET") return null;
            return {
                id: message.id,
                tag: messageTag,
                error: new Error("worker failed"),
            };
        });
        vi.stubGlobal("navigator", { serviceWorker: navigatorServiceWorker } as any);
        const wallet = createSWWallet(serviceWorker as any, messageTag);
        const hook = vi.fn(async () => undefined);
        const unregister = registerWalletRestoreHook(wallet, {
            id: "must-not-run",
            restore: hook,
        });

        await expect(wallet.restore()).rejects.toThrow("worker failed");

        unregister();
        expect(hook).not.toHaveBeenCalled();
    });
});

describe("sendMessage reinitialize on SW restart", () => {
    const handler = new WalletMessageHandler();
    const messageTag = handler.messageTag;

    const stubConfig = {
        initConfig: {
            wallet: { publicKey: "deadbeef" },
            operatorUrl: "https://ark.test",
        },
        initWalletPayload: {
            key: { publicKey: "deadbeef" },
        },
    };

    const createWalletWithConfig = (serviceWorker: ServiceWorker, tag = messageTag) => {
        const wallet = createWallet(serviceWorker, tag);
        bindTestWallet(
            wallet,
            testWalletBinding(STUB_XONLY_PUBLIC_KEY, stubConfig.initConfig.operatorUrl),
        );
        (wallet as any).initConfig = stubConfig.initConfig;
        (wallet as any).initWalletPayload = stubConfig.initWalletPayload;
        return wallet;
    };

    const createSWWalletWithConfig = (serviceWorker: ServiceWorker, tag = messageTag) => {
        const wallet = createSWWallet(serviceWorker, tag);
        bindTestWallet(
            wallet,
            testWalletBinding(STUB_XONLY_PUBLIC_KEY, stubConfig.initConfig.operatorUrl),
        );
        (wallet as any).initConfig = stubConfig.initConfig;
        (wallet as any).initWalletPayload = stubConfig.initWalletPayload;
        return wallet;
    };

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("retries after re-initializing when SW returns 'MessageBus not initialized'", async () => {
        let swInitialized = false;
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => {
            if (message.tag === "INITIALIZE_MESSAGE_BUS") {
                swInitialized = true;
                return {
                    id: message.id,
                    tag: "INITIALIZE_MESSAGE_BUS",
                };
            }
            if (message.type === "INIT_WALLET") {
                return {
                    id: message.id,
                    tag: messageTag,
                    type: "WALLET_INITIALIZED",
                };
            }
            if (!swInitialized) {
                return {
                    id: message.id,
                    tag: messageTag,
                    // Across the ServiceWorker boundary the custom error is transformed in a primitive Error type
                    // and `name` is lost
                    error: new Error(MESSAGE_BUS_NOT_INITIALIZED),
                };
            }
            if (message.type === "GET_ADDRESS") {
                return {
                    id: message.id,
                    tag: messageTag,
                    type: "ADDRESS",
                    payload: { address: "bc1-reinit" },
                };
            }
            return null;
        });

        vi.stubGlobal("navigator", {
            serviceWorker: navigatorServiceWorker,
        } as any);

        const wallet = createWalletWithConfig(serviceWorker as any);
        const address = await wallet.getAddress();

        expect(address).toBe("bc1-reinit");
        expect(serviceWorker.postMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                tag: "INITIALIZE_MESSAGE_BUS",
            }),
        );
    });

    it("throws after exhausting retries", async () => {
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => {
            if (message.tag === "INITIALIZE_MESSAGE_BUS") {
                return {
                    id: message.id,
                    tag: "INITIALIZE_MESSAGE_BUS",
                };
            }
            if (message.type === "INIT_WALLET") {
                return {
                    id: message.id,
                    tag: messageTag,
                    type: "WALLET_INITIALIZED",
                };
            }
            // Let the pre-init identity assertion pass so reinitialize()
            // succeeds and GET_ADDRESS exhausts its own retry budget.
            if (message.type === "GET_STATUS") {
                return {
                    id: message.id,
                    tag: messageTag,
                    type: "WALLET_STATUS",
                    payload: {
                        walletInitialized: true,
                        xOnlyPublicKey: STUB_XONLY_PUBLIC_KEY,
                        walletRequestBinding: testWalletBinding(
                            STUB_XONLY_PUBLIC_KEY,
                            "https://ark.test",
                        ),
                    },
                };
            }
            // Always return not-initialized (simulates persistent failure)
            return {
                id: message.id,
                tag: message.tag ?? messageTag,
                error: new Error(MESSAGE_BUS_NOT_INITIALIZED),
            };
        });

        vi.stubGlobal("navigator", {
            serviceWorker: navigatorServiceWorker,
        } as any);

        const wallet = createWalletWithConfig(serviceWorker as any);
        await expect(wallet.getAddress()).rejects.toThrow(MESSAGE_BUS_NOT_INITIALIZED);

        // Should have tried 3 times (1 initial + 2 retries)
        const addressCalls = serviceWorker.postMessage.mock.calls.filter(
            ([wire]: any) => walletRequestOf(wire).type === "GET_ADDRESS",
        );
        expect(addressCalls).toHaveLength(3);
    });

    it("deduplicates concurrent reinitializations", async () => {
        let swInitialized = false;
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => {
            if (message.tag === "INITIALIZE_MESSAGE_BUS") {
                swInitialized = true;
                return {
                    id: message.id,
                    tag: "INITIALIZE_MESSAGE_BUS",
                };
            }
            if (message.type === "INIT_WALLET") {
                return {
                    id: message.id,
                    tag: messageTag,
                    type: "WALLET_INITIALIZED",
                };
            }
            if (!swInitialized) {
                return {
                    id: message.id,
                    tag: messageTag,
                    error: new Error(MESSAGE_BUS_NOT_INITIALIZED),
                };
            }
            switch (message.type) {
                case "GET_ADDRESS":
                    return {
                        id: message.id,
                        tag: messageTag,
                        type: "ADDRESS",
                        payload: { address: "bc1-dedup" },
                    };
                case "GET_BALANCE":
                    return {
                        id: message.id,
                        tag: messageTag,
                        type: "BALANCE",
                        payload: {
                            onchain: { confirmed: 0, unconfirmed: 0 },
                            offchain: {
                                settled: 0,
                                preconfirmed: 0,
                                recoverable: 0,
                            },
                            total: 0,
                        },
                    };
                default:
                    return null;
            }
        });

        vi.stubGlobal("navigator", {
            serviceWorker: navigatorServiceWorker,
        } as any);

        const wallet = createWalletWithConfig(serviceWorker as any);

        // Both fail simultaneously, triggering concurrent reinit
        const [address, balance] = await Promise.all([wallet.getAddress(), wallet.getBalance()]);

        expect(address).toBe("bc1-dedup");
        expect(balance.total).toBe(0);

        // INITIALIZE_MESSAGE_BUS should have been sent only once
        const initCalls = serviceWorker.postMessage.mock.calls.filter(
            ([msg]: any) => msg.tag === "INITIALIZE_MESSAGE_BUS",
        );
        expect(initCalls).toHaveLength(1);
    });

    it("does not retry for errors other than 'MessageBus not initialized'", async () => {
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => ({
            id: message.id,
            tag: messageTag,
            error: new Error("something else went wrong"),
        }));

        vi.stubGlobal("navigator", {
            serviceWorker: navigatorServiceWorker,
        } as any);

        const wallet = createWalletWithConfig(serviceWorker as any);
        await expect(wallet.getAddress()).rejects.toThrow("something else went wrong");

        // Should have tried only once (no retry for unrelated errors)
        const addressCalls = serviceWorker.postMessage.mock.calls.filter(
            ([wire]: any) => walletRequestOf(wire).type === "GET_ADDRESS",
        );
        expect(addressCalls).toHaveLength(1);
    });

    it("retries streaming operations (settle) after dead-SW reinitialize", async () => {
        let swInitialized = false;
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => {
            if (message.tag === "INITIALIZE_MESSAGE_BUS") {
                swInitialized = true;
                return {
                    id: message.id,
                    tag: "INITIALIZE_MESSAGE_BUS",
                };
            }
            if (message.type === "INIT_WALLET") {
                return {
                    id: message.id,
                    tag: messageTag,
                    type: "WALLET_INITIALIZED",
                };
            }
            if (!swInitialized) {
                return {
                    id: message.id,
                    tag: messageTag,
                    error: new Error(MESSAGE_BUS_NOT_INITIALIZED),
                };
            }
            if (message.type === "SETTLE") {
                return {
                    id: message.id,
                    tag: messageTag,
                    type: "SETTLE_SUCCESS",
                    payload: { txid: "txid-after-reinit" },
                };
            }
            return null;
        });

        vi.stubGlobal("navigator", {
            serviceWorker: navigatorServiceWorker,
        } as any);

        const wallet = createSWWalletWithConfig(serviceWorker as any);
        const txid = await wallet.settle();

        expect(txid).toBe("txid-after-reinit");
        expect(serviceWorker.postMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                tag: "INITIALIZE_MESSAGE_BUS",
            }),
        );
    });
});

describe("in-flight request deduplication", () => {
    const handler = new WalletMessageHandler();
    const messageTag = handler.messageTag;

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it("deduplicates concurrent identical reads", async () => {
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => {
            if (message.type === "GET_BALANCE") {
                return {
                    id: message.id,
                    tag: messageTag,
                    type: "BALANCE",
                    payload: {
                        onchain: { confirmed: 100, unconfirmed: 0 },
                        offchain: {
                            settled: 0,
                            preconfirmed: 0,
                            recoverable: 0,
                        },
                        total: 100,
                    },
                };
            }
            return null;
        });

        vi.stubGlobal("navigator", {
            serviceWorker: navigatorServiceWorker,
        } as any);

        const wallet = createWallet(serviceWorker as any, messageTag);
        const [b1, b2] = await Promise.all([wallet.getBalance(), wallet.getBalance()]);

        expect(b1.total).toBe(100);
        expect(b2.total).toBe(100);

        const balanceCalls = serviceWorker.postMessage.mock.calls.filter(
            ([wire]: any) => walletRequestOf(wire).type === "GET_BALANCE",
        );
        expect(balanceCalls).toHaveLength(1);
    });

    it("does not dedup state-mutating requests", async () => {
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => {
            if (message.type === "SEND") {
                return {
                    id: message.id,
                    tag: messageTag,
                    type: "SEND_SUCCESS",
                    payload: { txid: "tx-" + message.id },
                };
            }
            return null;
        });

        vi.stubGlobal("navigator", {
            serviceWorker: navigatorServiceWorker,
        } as any);

        const wallet = createSWWallet(serviceWorker as any, messageTag);
        await Promise.all([
            wallet.send({ address: "addr", amount: 1000 }),
            wallet.send({ address: "addr", amount: 1000 }),
        ]);

        const sendCalls = serviceWorker.postMessage.mock.calls.filter(
            ([wire]: any) => walletRequestOf(wire).type === "SEND",
        );
        expect(sendCalls).toHaveLength(2);
    });

    it("deduplicates requests with identical payloads", async () => {
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => {
            if (message.type === "GET_VTXOS") {
                return {
                    id: message.id,
                    tag: messageTag,
                    type: "VTXOS",
                    payload: { vtxos: [] },
                };
            }
            return null;
        });

        vi.stubGlobal("navigator", {
            serviceWorker: navigatorServiceWorker,
        } as any);

        const wallet = createWallet(serviceWorker as any, messageTag);
        await Promise.all([
            wallet.getVtxos({ withRecoverable: true }),
            wallet.getVtxos({ withRecoverable: true }),
        ]);

        const vtxoCalls = serviceWorker.postMessage.mock.calls.filter(
            ([wire]: any) => walletRequestOf(wire).type === "GET_VTXOS",
        );
        expect(vtxoCalls).toHaveLength(1);
    });

    it("does NOT dedup different payloads", async () => {
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => {
            if (message.type === "GET_VTXOS") {
                return {
                    id: message.id,
                    tag: messageTag,
                    type: "VTXOS",
                    payload: { vtxos: [] },
                };
            }
            return null;
        });

        vi.stubGlobal("navigator", {
            serviceWorker: navigatorServiceWorker,
        } as any);

        const wallet = createWallet(serviceWorker as any, messageTag);
        await Promise.all([
            wallet.getVtxos({ withRecoverable: true }),
            wallet.getVtxos({ withRecoverable: false }),
        ]);

        const vtxoCalls = serviceWorker.postMessage.mock.calls.filter(
            ([wire]: any) => walletRequestOf(wire).type === "GET_VTXOS",
        );
        expect(vtxoCalls).toHaveLength(2);
    });

    it("cache clears after settlement so sequential calls hit SW", async () => {
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => {
            if (message.type === "GET_BALANCE") {
                return {
                    id: message.id,
                    tag: messageTag,
                    type: "BALANCE",
                    payload: {
                        onchain: { confirmed: 0, unconfirmed: 0 },
                        offchain: {
                            settled: 0,
                            preconfirmed: 0,
                            recoverable: 0,
                        },
                        total: 0,
                    },
                };
            }
            return null;
        });

        vi.stubGlobal("navigator", {
            serviceWorker: navigatorServiceWorker,
        } as any);

        const wallet = createWallet(serviceWorker as any, messageTag);

        await wallet.getBalance();
        await wallet.getBalance();

        const balanceCalls = serviceWorker.postMessage.mock.calls.filter(
            ([wire]: any) => walletRequestOf(wire).type === "GET_BALANCE",
        );
        expect(balanceCalls).toHaveLength(2);
    });

    it("shares error across deduped callers", async () => {
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => {
            if (message.type === "GET_BALANCE") {
                return {
                    id: message.id,
                    tag: messageTag,
                    error: new Error("server exploded"),
                };
            }
            return null;
        });

        vi.stubGlobal("navigator", {
            serviceWorker: navigatorServiceWorker,
        } as any);

        const wallet = createWallet(serviceWorker as any, messageTag);
        const results = await Promise.allSettled([wallet.getBalance(), wallet.getBalance()]);

        expect(results[0].status).toBe("rejected");
        expect(results[1].status).toBe("rejected");
        expect((results[0] as PromiseRejectedResult).reason.message).toContain("server exploded");
        expect((results[1] as PromiseRejectedResult).reason.message).toContain("server exploded");

        const balanceCalls = serviceWorker.postMessage.mock.calls.filter(
            ([wire]: any) => walletRequestOf(wire).type === "GET_BALANCE",
        );
        expect(balanceCalls).toHaveLength(1);
    });
});

describe("preflight ping", () => {
    const handler = new WalletMessageHandler();
    const messageTag = handler.messageTag;

    const stubConfig = {
        initConfig: {
            wallet: { publicKey: "deadbeef" },
            operatorUrl: "https://ark.test",
        },
        initWalletPayload: {
            key: { publicKey: "deadbeef" },
        },
    };

    const createWalletWithConfig = (serviceWorker: ServiceWorker, tag = messageTag) => {
        const wallet = createWallet(serviceWorker, tag);
        bindTestWallet(
            wallet,
            testWalletBinding(STUB_XONLY_PUBLIC_KEY, stubConfig.initConfig.operatorUrl),
        );
        (wallet as any).initConfig = stubConfig.initConfig;
        (wallet as any).initWalletPayload = stubConfig.initWalletPayload;
        return wallet;
    };

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    it("ping succeeds → request proceeds normally", async () => {
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => {
            if (message.type === "GET_BALANCE") {
                return {
                    id: message.id,
                    tag: messageTag,
                    type: "BALANCE",
                    payload: {
                        onchain: {
                            confirmed: 42,
                            unconfirmed: 0,
                        },
                        offchain: {
                            settled: 0,
                            preconfirmed: 0,
                            recoverable: 0,
                        },
                        total: 42,
                    },
                };
            }
            return null;
        });

        vi.stubGlobal("navigator", {
            serviceWorker: navigatorServiceWorker,
        } as any);

        const wallet = createWalletWithConfig(serviceWorker as any);
        const balance = await wallet.getBalance();

        expect(balance.total).toBe(42);
        expect(serviceWorker.postMessage).toHaveBeenCalledWith(
            expect.objectContaining({ tag: "PING" }),
        );
    });

    it("reinitializes when ping fails (dead SW)", async () => {
        vi.useFakeTimers();

        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness(
            (message) => {
                if (message.tag === "INITIALIZE_MESSAGE_BUS") {
                    return {
                        id: message.id,
                        tag: "INITIALIZE_MESSAGE_BUS",
                    };
                }
                if (message.type === "INIT_WALLET") {
                    return {
                        id: message.id,
                        tag: messageTag,
                        type: "WALLET_INITIALIZED",
                    };
                }
                if (message.type === "GET_ADDRESS") {
                    return {
                        id: message.id,
                        tag: messageTag,
                        type: "ADDRESS",
                        payload: {
                            address: "bc1-revived",
                        },
                    };
                }
                return null;
            },
            { handlePing: false },
        );

        vi.stubGlobal("navigator", {
            serviceWorker: navigatorServiceWorker,
        } as any);

        const wallet = createWalletWithConfig(serviceWorker as any);
        const addressPromise = wallet.getAddress();

        // Advance past the 2s ping timeout
        await vi.advanceTimersByTimeAsync(2_000);

        const address = await addressPromise;
        expect(address).toBe("bc1-revived");
        expect(serviceWorker.postMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                tag: "INITIALIZE_MESSAGE_BUS",
            }),
        );
    });

    it("deduplicates concurrent pings", async () => {
        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness((message) => {
            switch (message.type) {
                case "GET_ADDRESS":
                    return {
                        id: message.id,
                        tag: messageTag,
                        type: "ADDRESS",
                        payload: {
                            address: "bc1-dedup",
                        },
                    };
                case "GET_BALANCE":
                    return {
                        id: message.id,
                        tag: messageTag,
                        type: "BALANCE",
                        payload: {
                            onchain: {
                                confirmed: 0,
                                unconfirmed: 0,
                            },
                            offchain: {
                                settled: 0,
                                preconfirmed: 0,
                                recoverable: 0,
                            },
                            total: 0,
                        },
                    };
                default:
                    return null;
            }
        });

        vi.stubGlobal("navigator", {
            serviceWorker: navigatorServiceWorker,
        } as any);

        const wallet = createWalletWithConfig(serviceWorker as any);
        await Promise.all([wallet.getAddress(), wallet.getBalance()]);

        const pingCalls = serviceWorker.postMessage.mock.calls.filter(
            ([msg]: any) => msg.tag === "PING",
        );
        expect(pingCalls).toHaveLength(1);
    });

    it("ping times out after 2s, not 30s", async () => {
        vi.useFakeTimers();

        const { navigatorServiceWorker, serviceWorker } = createServiceWorkerHarness(undefined, {
            handlePing: false,
        });

        vi.stubGlobal("navigator", {
            serviceWorker: navigatorServiceWorker,
        } as any);

        const wallet = createWallet(serviceWorker as any, messageTag);
        const pingPromise = (wallet as any).pingServiceWorker();

        // Attach rejection handler before advancing timers to
        // avoid unhandled-rejection warning
        const assertion = expect(pingPromise).rejects.toBeInstanceOf(ServiceWorkerTimeoutError);
        await vi.advanceTimersByTimeAsync(2_000);
        await assertion;
    });
});

describe("INITIALIZE_MESSAGE_BUS wire shape emitted by create()", () => {
    const messageTag = DEFAULT_MESSAGE_TAG;
    const TEST_MNEMONIC =
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
    const TEST_PRIVATE_KEY_HEX = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    const initResponder = (message: any) => {
        if (message.tag === "INITIALIZE_MESSAGE_BUS") {
            return { id: message.id, tag: "INITIALIZE_MESSAGE_BUS" };
        }
        if (message.type === "INIT_WALLET") {
            return {
                id: message.id,
                tag: messageTag,
                type: "WALLET_INITIALIZED",
            };
        }
        return null;
    };

    // Answer the pre-init identity assertion's GET_STATUS with the identity's
    // own x-only key so create() resolves. Tests that omit the identity fall
    // back to the stub key (only used by paths that reject before GET_STATUS).
    const setup = async (identity?: { xOnlyPublicKey(): Promise<Uint8Array> }) => {
        const getStatusKey = identity ? await identity.xOnlyPublicKey() : STUB_XONLY_PUBLIC_KEY;
        const harness = createServiceWorkerHarness(initResponder, { getStatusKey });
        vi.stubGlobal("navigator", {
            serviceWorker: harness.navigatorServiceWorker,
        } as any);
        return harness;
    };

    const storage = () => ({
        walletRepository: new InMemoryWalletRepository(),
        contractRepository: new InMemoryContractRepository(),
    });

    const getInitConfigWallet = (serviceWorker: {
        postMessage: ReturnType<typeof vi.fn>;
    }): unknown => {
        const call = serviceWorker.postMessage.mock.calls.find(
            ([msg]: any) => msg?.tag === "INITIALIZE_MESSAGE_BUS",
        );
        expect(call).toBeDefined();
        return call![0].config.wallet;
    };

    const getInitializeMessage = (serviceWorker: {
        postMessage: ReturnType<typeof vi.fn>;
    }): any => {
        const call = serviceWorker.postMessage.mock.calls.find(
            ([msg]: any) => msg?.tag === "INITIALIZE_MESSAGE_BUS",
        );
        expect(call).toBeDefined();
        return call![0];
    };

    const getInitWalletMessage = (serviceWorker: {
        postMessage: ReturnType<typeof vi.fn>;
    }): any => {
        const call = serviceWorker.postMessage.mock.calls.find(
            ([wire]: any) => walletRequestOf(wire)?.type === "INIT_WALLET",
        );
        expect(call).toBeDefined();
        expect(call![0]).toEqual(
            scopedRequestMatching(expect.objectContaining({ type: "INIT_WALLET" })),
        );
        return walletRequestOf(call![0]);
    };

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("SingleKey emits a tagged single-key envelope", async () => {
        const identity = SingleKey.fromHex(TEST_PRIVATE_KEY_HEX);
        const { serviceWorker } = await setup(identity);

        await ServiceWorkerWallet.create({
            serviceWorker: serviceWorker as any,
            operatorUrl: "https://ark.test",
            identity,
            storage: storage(),
        });

        const wallet = getInitConfigWallet(serviceWorker);
        expect(wallet).toEqual({
            type: "single-key",
            privateKey: TEST_PRIVATE_KEY_HEX,
        });
    });

    it.each([false, true])("forwards opt-in startup options for readonly=%s", async (readonly) => {
        const identity = SingleKey.fromHex(TEST_PRIVATE_KEY_HEX);
        const { serviceWorker } = await setup(identity);
        const factory = readonly ? ServiceWorkerReadonlyWallet : ServiceWorkerWallet;
        const wallet = await factory.create({
            serviceWorker: serviceWorker as any,
            operatorUrl: "https://ark.test",
            identity,
            storage: storage(),
            lazyInitialization: true,
            lazyBoarding: true,
        });
        expect(getInitializeMessage(serviceWorker).config.lazyInitialization).toBe(true);
        expect(getInitWalletMessage(serviceWorker).payload.lazyBoarding).toBe(true);
        serviceWorker.postMessage.mockClear();
        await (wallet as any).reinitialize();
        expect(getInitializeMessage(serviceWorker).config.lazyInitialization).toBe(true);
        expect(getInitWalletMessage(serviceWorker).payload.lazyBoarding).toBe(true);
    });

    it.each([false, true])(
        "forwards the birthday in Unix seconds and replays it, for readonly=%s",
        async (readonly) => {
            const identity = SingleKey.fromHex(TEST_PRIVATE_KEY_HEX);
            const { serviceWorker } = await setup(identity);
            const factory = readonly ? ServiceWorkerReadonlyWallet : ServiceWorkerWallet;
            const wallet = await factory.create({
                serviceWorker: serviceWorker as any,
                operatorUrl: "https://ark.test",
                identity,
                storage: storage(),
                birthday: new Date(1797843601500),
            });
            expect(getInitializeMessage(serviceWorker).config.birthday).toBe(1797843601);

            serviceWorker.postMessage.mockClear();
            await (wallet as any).reinitialize();
            expect(getInitializeMessage(serviceWorker).config.birthday).toBe(1797843601);
        },
    );

    it.each([false, true])(
        "rejects an invalid birthday on the page, for readonly=%s",
        async (readonly) => {
            const identity = SingleKey.fromHex(TEST_PRIVATE_KEY_HEX);
            const { serviceWorker } = await setup(identity);
            const factory = readonly ? ServiceWorkerReadonlyWallet : ServiceWorkerWallet;
            await expect(
                factory.create({
                    serviceWorker: serviceWorker as any,
                    operatorUrl: "https://ark.test",
                    identity,
                    storage: storage(),
                    birthday: new Date(Number.NaN),
                }),
            ).rejects.toThrow(/birthday/);
            expect(serviceWorker.postMessage).not.toHaveBeenCalled();
        },
    );

    it("omits the birthday when unset", async () => {
        const identity = SingleKey.fromHex(TEST_PRIVATE_KEY_HEX);
        const { serviceWorker } = await setup(identity);
        await ServiceWorkerWallet.create({
            serviceWorker: serviceWorker as any,
            operatorUrl: "https://ark.test",
            identity,
            storage: storage(),
        });
        expect(getInitializeMessage(serviceWorker).config.birthday).toBeUndefined();
    });

    it("ServiceWorkerWallet.create uses the default operator URL when omitted", async () => {
        const identity = SingleKey.fromHex(TEST_PRIVATE_KEY_HEX);
        const { serviceWorker } = await setup(identity);

        await ServiceWorkerWallet.create({
            serviceWorker: serviceWorker as any,
            identity,
            storage: storage(),
        });

        expect(getInitializeMessage(serviceWorker).config.operatorUrl).toBe(DEFAULT_OPERATOR_URL);
    });

    it("ServiceWorkerWallet.create still reads the deprecated arkServer option", async () => {
        const identity = SingleKey.fromHex(TEST_PRIVATE_KEY_HEX);
        const { serviceWorker } = await setup(identity);

        await ServiceWorkerWallet.create({
            serviceWorker: serviceWorker as any,
            arkServer: { url: "https://ark.test" },
            identity,
            storage: storage(),
        });

        expect(getInitializeMessage(serviceWorker).config.operatorUrl).toBe("https://ark.test");
    });

    it("ServiceWorkerWallet.create refuses operatorUrl and arkServer together", async () => {
        const identity = SingleKey.fromHex(TEST_PRIVATE_KEY_HEX);
        const { serviceWorker } = await setup(identity);

        await expect(
            ServiceWorkerWallet.create({
                serviceWorker: serviceWorker as any,
                operatorUrl: "https://ark.test",
                arkServer: { url: "https://ark.test" },
                identity,
                storage: storage(),
            }),
        ).rejects.toThrow("Pass either `operatorUrl` or `arkServer`, not both");
    });

    it("ServiceWorkerWallet.create forwards walletMode to the worker init config", async () => {
        const identity = MnemonicIdentity.fromMnemonic(TEST_MNEMONIC, {
            isMainnet: true,
        });
        const { serviceWorker } = await setup(identity);

        await ServiceWorkerWallet.create({
            serviceWorker: serviceWorker as any,
            operatorUrl: "https://ark.test",
            identity,
            walletMode: "hd",
            storage: storage(),
        });

        expect(getInitializeMessage(serviceWorker).config.walletMode).toBe("hd");
    });

    // Structured clone carries the bigints through postMessage untouched, so the
    // worker hands `Wallet.create` the same floors the page asked for.
    it("ServiceWorkerWallet.create forwards the batch expiry floor override to the worker init config", async () => {
        const identity = MnemonicIdentity.fromMnemonic(TEST_MNEMONIC, {
            isMainnet: true,
        });
        const { serviceWorker } = await setup(identity);

        await ServiceWorkerWallet.create({
            serviceWorker: serviceWorker as any,
            operatorUrl: "https://ark.test",
            identity,
            minBatchExpirySeconds: 3_600n,
            storage: storage(),
        });

        const { config } = getInitializeMessage(serviceWorker);
        expect(config.minBatchExpirySeconds).toBe(3_600n);
    });

    it("ServiceWorkerWallet.create omits the batch expiry floor override when unset", async () => {
        const identity = MnemonicIdentity.fromMnemonic(TEST_MNEMONIC, {
            isMainnet: true,
        });
        const { serviceWorker } = await setup(identity);

        await ServiceWorkerWallet.create({
            serviceWorker: serviceWorker as any,
            operatorUrl: "https://ark.test",
            identity,
            storage: storage(),
        });

        const { config } = getInitializeMessage(serviceWorker);
        expect(config.minBatchExpirySeconds).toBeUndefined();
    });

    it("ServiceWorkerReadonlyWallet.create uses the default operator URL when omitted", async () => {
        const signing = SingleKey.fromHex(TEST_PRIVATE_KEY_HEX);
        const identity = await signing.toReadonly();
        const { serviceWorker } = await setup(identity);

        await ServiceWorkerReadonlyWallet.create({
            serviceWorker: serviceWorker as any,
            identity,
            storage: storage(),
        });

        expect(getInitializeMessage(serviceWorker).config.operatorUrl).toBe(DEFAULT_OPERATOR_URL);
    });

    it("ReadonlySingleKey emits a tagged readonly-single-key envelope", async () => {
        const signing = SingleKey.fromHex(TEST_PRIVATE_KEY_HEX);
        const identity = await signing.toReadonly();
        const expectedPubKey = hex.encode(await identity.compressedPublicKey());
        const { serviceWorker } = await setup(identity);

        await ServiceWorkerReadonlyWallet.create({
            serviceWorker: serviceWorker as any,
            operatorUrl: "https://ark.test",
            identity,
            storage: storage(),
        });

        const wallet = getInitConfigWallet(serviceWorker);
        expect(wallet).toEqual({
            type: "readonly-single-key",
            publicKey: expectedPubKey,
        });
    });

    it("MnemonicIdentity emits a tagged mnemonic envelope", async () => {
        const identity = MnemonicIdentity.fromMnemonic(TEST_MNEMONIC, {
            isMainnet: true,
        });
        const { serviceWorker } = await setup(identity);

        await ServiceWorkerWallet.create({
            serviceWorker: serviceWorker as any,
            operatorUrl: "https://ark.test",
            identity,
            storage: storage(),
        });

        const wallet = getInitConfigWallet(serviceWorker);
        expect(wallet).toEqual({
            type: "mnemonic",
            mnemonic: TEST_MNEMONIC,
            descriptor: identity.descriptor,
        });
    });

    it("MnemonicIdentity with passphrase includes it in the envelope", async () => {
        const identity = MnemonicIdentity.fromMnemonic(TEST_MNEMONIC, {
            isMainnet: true,
            passphrase: "extra secret",
        });
        const { serviceWorker } = await setup(identity);

        await ServiceWorkerWallet.create({
            serviceWorker: serviceWorker as any,
            operatorUrl: "https://ark.test",
            identity,
            storage: storage(),
        });

        const wallet = getInitConfigWallet(serviceWorker) as {
            type: string;
            passphrase?: string;
        };
        expect(wallet.type).toBe("mnemonic");
        expect(wallet.passphrase).toBe("extra secret");
    });

    it("SeedIdentity emits a tagged seed envelope", async () => {
        const seed = mnemonicToSeedSync(TEST_MNEMONIC);
        const identity = SeedIdentity.fromSeed(seed, { isMainnet: true });
        const { serviceWorker } = await setup(identity);

        await ServiceWorkerWallet.create({
            serviceWorker: serviceWorker as any,
            operatorUrl: "https://ark.test",
            identity,
            storage: storage(),
        });

        const wallet = getInitConfigWallet(serviceWorker);
        expect(wallet).toEqual({
            type: "seed",
            seed: hex.encode(seed),
            descriptor: identity.descriptor,
        });
    });

    it("ReadonlyDescriptorIdentity emits a tagged readonly-descriptor envelope", async () => {
        const reference = MnemonicIdentity.fromMnemonic(TEST_MNEMONIC, {
            isMainnet: true,
        });
        const identity = ReadonlyDescriptorIdentity.fromDescriptor(reference.descriptor);
        const { serviceWorker } = await setup(identity);

        await ServiceWorkerReadonlyWallet.create({
            serviceWorker: serviceWorker as any,
            operatorUrl: "https://ark.test",
            identity,
            storage: storage(),
        });

        const wallet = getInitConfigWallet(serviceWorker);
        expect(wallet).toEqual({
            type: "readonly-descriptor",
            descriptor: reference.descriptor,
        });
    });

    it("ServiceWorkerReadonlyWallet downgrades a signing mnemonic identity to readonly-descriptor", async () => {
        const identity = MnemonicIdentity.fromMnemonic(TEST_MNEMONIC, {
            isMainnet: true,
            passphrase: "extra secret",
        });
        const { serviceWorker } = await setup(identity);

        await ServiceWorkerReadonlyWallet.create({
            serviceWorker: serviceWorker as any,
            operatorUrl: "https://ark.test",
            identity,
            storage: storage(),
        });

        const wallet = getInitConfigWallet(serviceWorker);
        expect(wallet).toEqual({
            type: "readonly-descriptor",
            descriptor: identity.descriptor,
        });
        const onWire = JSON.stringify(wallet);
        expect(onWire).not.toContain("abandon");
        expect(onWire).not.toContain("extra secret");
    });

    it("ServiceWorkerReadonlyWallet with a signing SingleKey downgrades to readonly-single-key", async () => {
        const identity = SingleKey.fromHex(TEST_PRIVATE_KEY_HEX);
        const expectedPubKey = hex.encode(await identity.compressedPublicKey());
        const { serviceWorker } = await setup(identity);

        await ServiceWorkerReadonlyWallet.create({
            serviceWorker: serviceWorker as any,
            operatorUrl: "https://ark.test",
            identity,
            storage: storage(),
        });

        const wallet = getInitConfigWallet(serviceWorker);
        expect(wallet).toEqual({
            type: "readonly-single-key",
            publicKey: expectedPubKey,
        });
        expect(JSON.stringify(wallet)).not.toContain(TEST_PRIVATE_KEY_HEX);
    });

    it("ServiceWorkerWallet.create rejects a ReadonlyIdentity input", async () => {
        const { serviceWorker } = await setup();
        const readonly = ReadonlySingleKey.fromPublicKey(
            await SingleKey.fromHex(TEST_PRIVATE_KEY_HEX).compressedPublicKey(),
        );

        await expect(
            ServiceWorkerWallet.create({
                serviceWorker: serviceWorker as any,
                operatorUrl: "https://ark.test",
                identity: readonly as any,
                storage: storage(),
            }),
        ).rejects.toThrow(/requires a signing Identity/);
    });
});

describe("ServiceWorker identity boundary assertion", () => {
    const messageTag = DEFAULT_MESSAGE_TAG;
    const KEY_A = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const KEY_B = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

    const storage = () => ({
        walletRepository: new InMemoryWalletRepository(),
        contractRepository: new InMemoryContractRepository(),
    });

    // Drives the init handshake and answers GET_STATUS with `statusKey` so each test controls
    // exactly what identity the worker claims.
    const initResponder = (statusKey: Uint8Array | "omit") => (message: any) => {
        if (message.tag === "INITIALIZE_MESSAGE_BUS") {
            return { id: message.id, tag: "INITIALIZE_MESSAGE_BUS" };
        }
        if (message.type === "INIT_WALLET") {
            return { id: message.id, tag: messageTag, type: "WALLET_INITIALIZED" };
        }
        if (message.type === "GET_STATUS") {
            return {
                id: message.id,
                tag: messageTag,
                type: "WALLET_STATUS",
                payload: {
                    walletInitialized: true,
                    xOnlyPublicKey: statusKey === "omit" ? undefined : statusKey,
                },
            };
        }
        return null;
    };

    // Disable the harness auto-status so the responder fully controls GET_STATUS.
    const stub = (responder: (m: any) => any) => {
        const harness = createServiceWorkerHarness(responder, { getStatusKey: null });
        vi.stubGlobal("navigator", { serviceWorker: harness.navigatorServiceWorker } as any);
        return harness;
    };

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("create() rejects when the worker reports a different identity", async () => {
        const identity = SingleKey.fromHex(KEY_A);
        const otherKey = await SingleKey.fromHex(KEY_B).xOnlyPublicKey();
        const { serviceWorker } = stub(initResponder(otherKey));

        await expect(
            ServiceWorkerWallet.create({
                serviceWorker: serviceWorker as any,
                operatorUrl: "https://ark.test",
                identity,
                storage: storage(),
            }),
        ).rejects.toThrow(/identity mismatch/i);
    });

    it("reinitialize() rejects on mismatch before retrying the original wallet message", async () => {
        const identity = SingleKey.fromHex(KEY_A);
        const expectedKey = await identity.xOnlyPublicKey();
        const otherKey = await SingleKey.fromHex(KEY_B).xOnlyPublicKey();

        // The first init (inside create) matches; a later re-init reports a
        // different identity, so recovery must reject rather than rebind.
        let initCount = 0;
        const { serviceWorker } = stub((message: any) => {
            if (message.tag === "INITIALIZE_MESSAGE_BUS") {
                initCount += 1;
                return { id: message.id, tag: "INITIALIZE_MESSAGE_BUS" };
            }
            if (message.type === "INIT_WALLET") {
                return { id: message.id, tag: messageTag, type: "WALLET_INITIALIZED" };
            }
            if (message.type === "GET_STATUS") {
                return {
                    id: message.id,
                    tag: messageTag,
                    type: "WALLET_STATUS",
                    payload: {
                        walletInitialized: true,
                        xOnlyPublicKey: initCount >= 2 ? otherKey : expectedKey,
                        walletRequestBinding: testWalletBinding(expectedKey, "https://ark.test"),
                    },
                };
            }
            // Force the wallet down the not-initialized → reinitialize path.
            if (message.type === "GET_ADDRESS") {
                return {
                    id: message.id,
                    tag: messageTag,
                    error: new Error(MESSAGE_BUS_NOT_INITIALIZED),
                };
            }
            return null;
        });

        const wallet = await ServiceWorkerWallet.create({
            serviceWorker: serviceWorker as any,
            operatorUrl: "https://ark.test",
            identity,
            storage: storage(),
        });

        await expect(wallet.getAddress()).rejects.toThrow(/identity mismatch/i);

        // The mismatch is detected inside reinitialize(), so the original
        // GET_ADDRESS is never retried against the wrong identity.
        const addressCalls = serviceWorker.postMessage.mock.calls.filter(
            ([wire]: any) => walletRequestOf(wire).type === "GET_ADDRESS",
        );
        expect(addressCalls).toHaveLength(1);
    });
});
