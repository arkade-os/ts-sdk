/**
 * `getAddress()` through the service worker: the page asks, the real worker-side wallet answers
 * from its stored Executor watches, so a watch registered from the page is followed at once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
    InMemoryContractRepository,
    InMemoryWalletRepository,
    RestOperatorProvider,
    Wallet,
    ESPLORA_URL,
    EsploraProvider,
} from "../../src";
import { ServiceWorkerWallet } from "../../src/wallet/serviceWorker/wallet";
import {
    DEFAULT_MESSAGE_TAG,
    WalletMessageHandler,
} from "../../src/wallet/serviceWorker/wallet-message-handler";
import { ExecutorManagerImpl } from "../../src/wallet/executor";
import vectors from "../fixtures/executor/vectors.json";
import { MockEventSource } from "../mocks/eventSource";
import { arkInfo, identity, renewalRow } from "../helpers/delegatedRows";
import { executorStub } from "../helpers/executorStub";
import { jsonResponse } from "../helpers/response";
import { bindTestWallet, testWalletBinding } from "../helpers/walletRequest";
import { createHandlerBackedBus } from "../helpers/handlerBackedBus";
import { ownAddress } from "../helpers/ownAddress";

const { mockFetch } = vi.hoisted(() => ({ mockFetch: vi.fn() }));

vi.mock("../../src/utils/fetch", async (importActual) => ({
    ...(await importActual<typeof import("../../src/utils/fetch")>()),
    fetch: mockFetch,
    baseFetch: mockFetch,
}));

beforeEach(() => {
    MockEventSource.reset();
    vi.stubGlobal("EventSource", MockEventSource);
    mockFetch.mockReset();
    mockFetch.mockImplementation((url: string) => {
        const reply = (body: unknown) => Promise.resolve(jsonResponse(body));
        if (url.includes("/info")) return reply(arkInfo);
        if (url.includes("subscribe") || url.includes("subscriptions"))
            return reply({ subscriptionId: "sub-1" });
        if (url.includes("vtxo") || url.includes("scripts")) return reply({ vtxos: [] });
        return reply([]);
    });
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

/** A page-side wallet and the worker-side one that answers it. */
async function pageAndWorker() {
    const contractRepository = new InMemoryContractRepository();
    const walletRepository = new InMemoryWalletRepository();
    const inner = await Wallet.create({
        identity,
        walletMode: "static",
        arkProvider: new RestOperatorProvider("http://localhost:7070"),
        onchainProvider: new EsploraProvider(ESPLORA_URL.mutinynet),
        storage: { walletRepository, contractRepository },
    });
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
    const page = bindTestWallet(
        new (ServiceWorkerWallet as any)(
            serviceWorker as unknown as ServiceWorker,
            identity,
            walletRepository,
            new InMemoryContractRepository(),
            DEFAULT_MESSAGE_TAG,
            false,
        ) as ServiceWorkerWallet,
        binding,
    );
    return { page, inner, contractRepository };
}

describe("getAddress through the service worker", () => {
    it("follows an Executor renewal watch registered after the wallet started", async () => {
        const { page, inner, contractRepository } = await pageAndWorker();
        try {
            expect(await page.getAddress()).toBe(ownAddress(inner));

            const row = await renewalRow();
            await contractRepository.saveContract(row.contract);

            expect(await page.getAddress()).toBe(row.contract.address);
        } finally {
            await inner.dispose();
        }
    });

    it("serves the page's Executor manager, once a call, while it answers the twin", async () => {
        const { page, inner, contractRepository } = await pageAndWorker();
        try {
            const row = await renewalRow();
            await contractRepository.saveContract(row.contract);
            const executor = executorStub();
            const manager = new ExecutorManagerImpl(executor.provider, page);
            const getAddress = vi.spyOn(page, "getAddress");

            const moved = await manager.registerRenewal(
                { renewalWindow: 1000, maxFee: 200, exitDelay: 144 },
                { emulatorPubkey: vectors.emulatorPubkey },
            );

            expect(getAddress).toHaveBeenCalledOnce();
            expect(await page.getAddress()).toBe(moved.address);
            expect(moved.address).not.toBe(row.contract.address);

            getAddress.mockClear();
            executor.state.status = "missing";
            await manager.refreshWatches();

            expect(getAddress).toHaveBeenCalledOnce();
            for (const address of [row.contract.address, moved.address]) {
                expect(executor.getDelegation).toHaveBeenCalledWith(address, expect.anything());
            }
            expect(await page.getAddress()).toBe(moved.address);
        } finally {
            await inner.dispose();
        }
    });
});
