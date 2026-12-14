import { describe, expect, it, vi } from "vitest";
import { ReadonlyWallet, Wallet } from "../src/wallet/wallet";
import { ExpoWallet } from "../src/wallet/expo/wallet";
import {
    ServiceWorkerReadonlyWallet,
    ServiceWorkerWallet,
} from "../src/wallet/serviceWorker/wallet";

describe("deprecated getArkadeReader", () => {
    it.each([
        ["ReadonlyWallet", ReadonlyWallet],
        ["ExpoWallet", ExpoWallet],
        ["ServiceWorkerReadonlyWallet", ServiceWorkerReadonlyWallet],
    ])("forwards to getOutputIndexer on %s", async (_name, wallet) => {
        const indexer = { getVtxos: vi.fn(), getVirtualTxs: vi.fn() };
        const getOutputIndexer = vi.fn().mockResolvedValue(indexer);

        const result = await wallet.prototype.getArkadeReader.call({ getOutputIndexer } as never);

        expect(result).toBe(indexer);
        expect(getOutputIndexer).toHaveBeenCalledOnce();
    });
});

describe("deprecated getArkadeBroadcaster", () => {
    it.each([
        ["Wallet", Wallet],
        ["ExpoWallet", ExpoWallet],
        ["ServiceWorkerWallet", ServiceWorkerWallet],
    ])("forwards to getSubmitProvider on %s", async (_name, wallet) => {
        const submitter = { submitTx: vi.fn(), finalizeTx: vi.fn() };
        const getSubmitProvider = vi.fn().mockResolvedValue(submitter);

        const result = await wallet.prototype.getArkadeBroadcaster.call({
            getSubmitProvider,
        } as never);

        expect(result).toBe(submitter);
        expect(getSubmitProvider).toHaveBeenCalledOnce();
    });
});
