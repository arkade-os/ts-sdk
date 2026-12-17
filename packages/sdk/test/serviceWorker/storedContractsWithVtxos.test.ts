/**
 * `getStoredContractsWithVtxos` end to end: a page-side service worker wallet,
 * the real worker handler, and a real `Wallet` behind it, with only the
 * network faked. A canned responder would agree with itself; this pins the
 * letter the page sends, and that the worker answers from storage without
 * waiting on the indexer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
    InMemoryContractRepository,
    InMemoryWalletRepository,
    RestOperatorProvider,
    SingleKey,
    Wallet,
    ESPLORA_URL,
    EsploraProvider,
} from "../../src";
import { ServiceWorkerReadonlyWallet } from "../../src/wallet/serviceWorker/wallet";
import {
    DEFAULT_MESSAGE_TAG,
    WalletMessageHandler,
} from "../../src/wallet/serviceWorker/wallet-message-handler";
import { MockEventSource } from "../mocks/eventSource";
import { jsonResponse } from "../helpers/response";
import { bindTestWallet, scopedWalletRequest, testWalletBinding } from "../helpers/walletRequest";
import { createHandlerBackedBus } from "../helpers/handlerBackedBus";
import { createMockExtendedVtxo } from "../contracts/helpers";

const STATIC_KEY_HEX = "ce66c68f8875c0c98a502c666303dc183a21600130013c06f9d1edf60207abf2";
const SERVER_PUBKEY_HEX = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";

const mockArkInfo = {
    signerPubkey: SERVER_PUBKEY_HEX,
    forfeitPubkey: SERVER_PUBKEY_HEX,
    batchExpiry: BigInt(144),
    unilateralExitDelay: BigInt(144),
    boardingExitDelay: BigInt(144),
    roundInterval: BigInt(144),
    network: "mutinynet",
    dust: BigInt(1000),
    forfeitAddress: "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx",
    checkpointTapscript:
        "039d0440b2752079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798ac",
};

const { mockFetch } = vi.hoisted(() => ({ mockFetch: vi.fn() }));

vi.mock("../../src/utils/fetch", () => ({
    fetch: mockFetch,
    baseFetch: mockFetch,
}));

/** Disposed after every test so a leaked wallet cannot poll a mocked fetch. */
const openWallets: Array<{ dispose: () => Promise<void> | void }> = [];

beforeEach(() => {
    MockEventSource.reset();
    vi.stubGlobal("EventSource", MockEventSource);
    mockFetch.mockReset();
    mockFetch.mockImplementation((url: string) => {
        const reply = (body: unknown) => Promise.resolve(jsonResponse(body));
        if (url.includes("/info")) return reply(mockArkInfo);
        if (url.includes("subscribe") || url.includes("subscriptions"))
            return reply({ subscriptionId: "sub-1" });
        if (url.includes("vtxo") || url.includes("scripts")) return reply({ vtxos: [] });
        return reply([]);
    });
});

afterEach(async () => {
    for (const wallet of openWallets.splice(0)) await wallet.dispose();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

/** A real wallet inside the worker, and the page-side wallet that talks to it. */
async function makePair() {
    const identity = SingleKey.fromHex(STATIC_KEY_HEX);
    const walletRepository = new InMemoryWalletRepository();
    const inner = await Wallet.create({
        identity,
        walletMode: "static",
        arkProvider: new RestOperatorProvider("http://localhost:7070"),
        onchainProvider: new EsploraProvider(ESPLORA_URL.mutinynet),
        storage: { walletRepository, contractRepository: new InMemoryContractRepository() },
    });
    openWallets.push(inner);

    const handler = new WalletMessageHandler();
    const binding = testWalletBinding(
        await identity.xOnlyPublicKey(),
        "http://localhost:7070",
        inner.network.name,
    );
    (handler as any).walletRequestBinding = binding;
    (handler as any).readonlyWallet = inner;
    const { navigatorServiceWorker, serviceWorker } = createHandlerBackedBus(handler);
    vi.stubGlobal("navigator", { serviceWorker: navigatorServiceWorker } as any);

    const sw = bindTestWallet(
        new (ServiceWorkerReadonlyWallet as any)(
            serviceWorker as unknown as ServiceWorker,
            identity,
            walletRepository,
            new InMemoryContractRepository(),
            DEFAULT_MESSAGE_TAG,
        ) as ServiceWorkerReadonlyWallet,
        binding,
    );

    return { inner, sw, serviceWorker, walletRepository, binding };
}

describe("getStoredContractsWithVtxos through the service worker", () => {
    it("reads spent rows from worker storage without waiting on the indexer", async () => {
        const { inner, sw, serviceWorker, walletRepository, binding } = await makePair();

        // a spent coin already stored under one of the wallet's own contracts
        const innerManager = await inner.getContractManager();
        const [contract] = await innerManager.getContracts({ type: "default" });
        const spentBy = "cc".repeat(32);
        await walletRepository.saveVtxos(contract.address, [
            createMockExtendedVtxo({ script: contract.script, isSpent: true, spentBy }),
        ]);

        // building the proxy sends its own sync-state probe, which is not ours to count
        const manager = await sw.getContractManager();
        serviceWorker.postMessage.mockClear();

        // the indexer stalls: a catch-up sync may start, but the read must not wait for it
        let release!: () => void;
        const stalled = new Promise<void>((resolve) => {
            release = resolve;
        });
        const answer = mockFetch.getMockImplementation()!;
        mockFetch.mockImplementation(async (url: string, ...rest: unknown[]) => {
            if (String(url).includes("/v1/indexer/vtxos")) await stalled;
            return answer(url, ...rest);
        });

        try {
            const [entry] = await manager.getStoredContractsWithVtxos({ script: contract.script });

            expect(entry.contract.script).toBe(contract.script);
            expect(entry.vtxos).toHaveLength(1);
            expect(entry.vtxos[0]).toMatchObject({
                isSpent: true,
                spentBy,
                contractScript: contract.script,
            });

            const [letter] = serviceWorker.postMessage.mock.calls.map(([message]) => message);
            expect(letter).toEqual(
                scopedWalletRequest(
                    {
                        id: expect.any(String),
                        tag: DEFAULT_MESSAGE_TAG,
                        type: "GET_STORED_CONTRACTS_WITH_VTXOS",
                        payload: { filter: { script: contract.script } },
                    },
                    binding,
                ),
            );
        } finally {
            release();
        }
    });
});
