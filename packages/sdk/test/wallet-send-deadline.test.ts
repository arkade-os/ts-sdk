import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { base64, hex } from "@scure/base";
import { Transaction } from "../src/utils/transaction";
import {
    Wallet,
    SingleKey,
    InMemoryWalletRepository,
    InMemoryContractRepository,
    ServiceWorkerWallet,
    WalletMessageHandler,
    SendDeadlineExceededError,
    OnchainCosignNotSubmittedError,
    type ExtendedVirtualCoin,
    ESPLORA_URL,
    EsploraProvider,
} from "../src";
import { jsonResponse } from "./helpers/response";
import { MockEventSource } from "./mocks/eventSource";
import { DEFAULT_OPERATOR_URL } from "../src/networks";
import { bindTestWallet, testWalletBinding, walletRequestOf } from "./helpers/walletRequest";
import { ownAddress } from "./helpers/ownAddress";

const { mockFetch } = vi.hoisted(() => ({ mockFetch: vi.fn() }));

vi.mock("../src/utils/fetch", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../src/utils/fetch")>()),
    fetch: mockFetch,
    baseFetch: mockFetch,
}));

const ARK_INFO = {
    signerPubkey: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
    forfeitPubkey: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
    batchExpiry: 144n,
    unilateralExitDelay: 144n,
    boardingExitDelay: 144n,
    roundInterval: 144n,
    network: "mutinynet",
    dust: 1000n,
    forfeitAddress: "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx",
    checkpointTapscript:
        "039d0440b2752079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798ac",
};

const identity = () =>
    SingleKey.fromHex("ce66c68f8875c0c98a502c666303dc183a21600130013c06f9d1edf60207abf2");
const serverIdentity = SingleKey.fromHex("00".repeat(31) + "01");

async function makeWallet() {
    const signer = identity();
    const walletRepository = new InMemoryWalletRepository();
    const wallet = await Wallet.create({
        onchainProvider: new EsploraProvider(ESPLORA_URL.mutinynet),
        identity: signer,
        storage: {
            walletRepository,
            contractRepository: new InMemoryContractRepository(),
        },
        // These tests hold the deadline across the submit → finalize window,
        // which only the two-step flow has: one-shot finalizes within submitTx.
        oneShotSubmit: false,
    });
    return { wallet, signer, walletRepository };
}

function coin(wallet: Wallet): ExtendedVirtualCoin {
    const tapscript = (wallet as any).offchainTapscript;
    return {
        txid: "11".repeat(32),
        vout: 0,
        value: 50_000,
        status: { confirmed: true },
        createdAt: new Date(),
        isUnrolled: false,
        isSpent: false,
        isSwept: false,
        isPreconfirmed: false,
        spentBy: "",
        commitmentTxIds: [],
        script: hex.encode(tapscript.pkScript),
        forfeitTapLeafScript: tapscript.forfeit(),
        proofTapLeafScript: tapscript.forfeit(),
        tapTree: tapscript.encode(),
    };
}

function sendParams(
    wallet: Wallet,
    validUntil: unknown,
    selectedVtxos: ExtendedVirtualCoin[] = [{} as never],
) {
    return {
        recipients: [{ address: ownAddress(wallet), amount: 2000 }],
        selectedVtxos,
        validUntil,
    } as never;
}

function mockSubmission(wallet: Wallet, beforeResponse?: () => void) {
    const submit = vi
        .spyOn(wallet.arkProvider, "submitTx")
        .mockImplementation(async (arkTxBase64, checkpointBase64s) => {
            beforeResponse?.();
            const arkTx = Transaction.fromPSBT(base64.decode(arkTxBase64));
            const finalArkTx = await serverIdentity.sign(arkTx);
            const signedCheckpointTxs = await Promise.all(
                checkpointBase64s.map(async (encoded) => {
                    const checkpoint = Transaction.fromPSBT(base64.decode(encoded));
                    return base64.encode((await serverIdentity.sign(checkpoint, [0])).toPSBT());
                }),
            );
            return {
                arkTxid: arkTx.id,
                finalArkTx: base64.encode(finalArkTx.toPSBT()),
                signedCheckpointTxs,
            };
        });
    const finalize = vi.spyOn(wallet.arkProvider, "finalizeTx").mockResolvedValue(undefined);
    return { submit, finalize };
}

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => (resolve = done));
    return { promise, resolve };
}

async function deadlinePage(
    wallet: Wallet,
    mutate?: (response: any, request: any, worker: any) => { data: any; source: any }[],
) {
    const handler = new WalletMessageHandler();
    const binding = testWalletBinding(
        await wallet.identity.xOnlyPublicKey(),
        DEFAULT_OPERATOR_URL,
        wallet.network.name,
    );
    await handler.start(
        {
            readonlyWallet: wallet,
            wallet,
            arkProvider: wallet.arkProvider,
            walletRequestBinding: binding,
        },
        { walletRepository: wallet.walletRepository },
    );
    const listeners = new Set<(event: any) => void>();
    const replies: any[] = [];
    const worker = {
        postMessage: vi.fn((request: any) => {
            void handler
                .handleMessage(structuredClone(request))
                .then((response) => {
                    const cloned = structuredClone(response);
                    replies.push(cloned);
                    for (const event of mutate?.(cloned, walletRequestOf(request), worker) ?? [
                        { data: cloned, source: worker },
                    ]) {
                        for (const listener of [...listeners]) listener(event);
                    }
                })
                .catch((error) => {
                    for (const listener of [...listeners])
                        listener({
                            data: { id: request.id, tag: request.tag, error },
                            source: worker,
                        });
                });
        }),
    };
    vi.stubGlobal("navigator", {
        serviceWorker: {
            addEventListener: (_type: string, listener: (event: any) => void) =>
                listeners.add(listener),
            removeEventListener: (_type: string, listener: (event: any) => void) =>
                listeners.delete(listener),
        },
    });
    const page = bindTestWallet(
        new (ServiceWorkerWallet as any)(
            worker,
            wallet.identity,
            new InMemoryWalletRepository(),
            new InMemoryContractRepository(),
            handler.messageTag,
            false,
        ) as ServiceWorkerWallet,
        binding,
    );
    return { page, worker, replies, handler };
}

describe("Wallet.send validUntil", () => {
    it.each([
        new SendDeadlineExceededError(1_700_000_001),
        new OnchainCosignNotSubmittedError(new Error("could not read chain tip")),
    ])("preserves the timed onchain worker refusal %s", async (failure) => {
        const { wallet } = await makeWallet();
        const validUntil = 1_700_000_001;
        vi.spyOn(Date, "now").mockReturnValue((validUntil - 1) * 1000);
        const cosign = vi.spyOn(wallet, "cosignOnchainTx").mockRejectedValue(failure);
        const { page, worker } = await deadlinePage(wallet);
        try {
            await expect(page.cosignOnchainTx("psbt", { validUntil })).rejects.toBeInstanceOf(
                failure.constructor,
            );
            expect(cosign).toHaveBeenCalledWith("psbt", { validUntil });
            expect(
                worker.postMessage.mock.calls.map(([request]) => walletRequestOf(request).type),
            ).toEqual(["GET_STATUS", "COSIGN_ONCHAIN_TX_WITH_DEADLINE"]);
        } finally {
            await wallet.dispose();
            vi.unstubAllGlobals();
        }
    });

    it("keeps a timed PSBT out of a worker without deadline support", async () => {
        const { wallet } = await makeWallet();
        const validUntil = 1_700_000_001;
        vi.spyOn(Date, "now").mockReturnValue((validUntil - 1) * 1000);
        const cosign = vi.spyOn(wallet, "cosignOnchainTx");
        const { page, worker } = await deadlinePage(wallet, (response, request, source) => {
            if (request.type === "GET_STATUS") delete response.payload.supportsTimedOnchainCosign;
            return [{ data: response, source }];
        });
        try {
            await expect(page.cosignOnchainTx("psbt", { validUntil })).rejects.toBeInstanceOf(
                OnchainCosignNotSubmittedError,
            );
            expect(cosign).not.toHaveBeenCalled();
            expect(
                worker.postMessage.mock.calls.map(([request]) => walletRequestOf(request).type),
            ).toEqual(["GET_STATUS"]);
        } finally {
            await wallet.dispose();
            vi.unstubAllGlobals();
        }
    });

    it("preserves real pre-submit deadline proof through the handler and structured clone", async () => {
        const { wallet, walletRepository } = await makeWallet();
        let now = 1_700_000_000_000;
        vi.spyOn(Date, "now").mockImplementation(() => now);
        const atomic = walletRepository.atomicWalletState!;
        const update = atomic.update.bind(atomic);
        vi.spyOn(atomic, "update").mockImplementation(async (updater) => {
            await update(updater);
            if ((await walletRepository.getWalletState())?.settings?.hasPendingTx)
                now = 1_700_000_001_000;
        });
        const submit = vi.spyOn(wallet.arkProvider, "submitTx");
        const { page, worker, replies } = await deadlinePage(wallet);
        try {
            await expect(
                page.send(sendParams(wallet, 1_700_000_001, [coin(wallet)])),
            ).rejects.toBeInstanceOf(SendDeadlineExceededError);
            expect(submit).not.toHaveBeenCalled();
            expect(worker.postMessage.mock.calls.map(([request]) => request.type)).toEqual([
                "SCOPED_WALLET_REQUEST_V1",
            ]);
            expect(
                worker.postMessage.mock.calls.map(([request]) => walletRequestOf(request).type),
            ).toEqual(["SEND_WITH_DEADLINE"]);
            expect(replies).toHaveLength(1);
            expect(replies[0]).toMatchObject({
                type: "SEND_DEADLINE_EXCEEDED",
                payload: { validUntil: 1_700_000_001 },
            });
            expect(replies[0].error).toBeInstanceOf(Error);
            expect(replies[0].error).not.toBeInstanceOf(SendDeadlineExceededError);
            expect((await walletRepository.getWalletState())?.settings?.hasPendingTx).toBe(false);
        } finally {
            await wallet.dispose();
            vi.unstubAllGlobals();
        }
    });

    it("does not brand a provider failure with copied deadline name, cause, or marker", async () => {
        const { wallet, walletRepository } = await makeWallet();
        vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
        const failure = Object.assign(
            new Error("Send deadline 1700000001 expired before provider submission", {
                cause: new SendDeadlineExceededError(1_700_000_001),
            }),
            {
                name: "SendDeadlineExceededError",
                code: "SEND_DEADLINE_EXCEEDED",
                validUntil: 1_700_000_001,
            },
        );
        const submit = vi.spyOn(wallet.arkProvider, "submitTx").mockRejectedValue(failure);
        const { page, replies } = await deadlinePage(wallet);
        try {
            const error = await page
                .send(sendParams(wallet, 1_700_000_001, [coin(wallet)]))
                .catch((value) => value);
            expect(error).toBeInstanceOf(Error);
            expect(error).not.toBeInstanceOf(SendDeadlineExceededError);
            expect(submit).toHaveBeenCalledOnce();
            expect(replies[0].type).not.toBe("SEND_DEADLINE_EXCEEDED");
            expect((await walletRepository.getWalletState())?.settings?.hasPendingTx).toBe(true);
        } finally {
            await wallet.dispose();
            vi.unstubAllGlobals();
        }
    });

    it.each([
        "source",
        "id",
        "tag",
        "deadline",
        "missing-deadline",
        "string-deadline",
        "error",
        "broadcast",
        "old-worker",
    ])("does not promote a %s mismatch into non-submission proof", async (change) => {
        const { wallet } = await makeWallet();
        vi.spyOn(Date, "now").mockReturnValue(1_700_000_001_000);
        const { page, worker } = await deadlinePage(wallet, (response, request, source) => {
            const forged = {
                ...response,
                type: "SEND_DEADLINE_EXCEEDED",
                payload: { validUntil: request.payload.validUntil },
            };
            const event = { data: forged, source };
            if (change === "source") event.source = {};
            if (change === "id") forged.id = "unrelated";
            if (change === "tag") forged.tag = "unrelated";
            if (change === "deadline") forged.payload.validUntil++;
            if (change === "missing-deadline") delete (forged as any).payload;
            if (change === "string-deadline")
                (forged.payload as any).validUntil = String(request.payload.validUntil);
            if (change === "error") delete forged.error;
            if (change === "broadcast") (forged as any).broadcast = true;
            if (change === "old-worker") delete (forged as any).type;
            return [
                event,
                {
                    source,
                    data: {
                        id: request.id,
                        tag: request.tag,
                        error: new Error("uncertain transport outcome"),
                    },
                },
            ];
        });
        try {
            const error = await page
                .send(sendParams(wallet, 1_700_000_001, [coin(wallet)]))
                .catch((value) => value);
            expect(error).toBeInstanceOf(Error);
            expect(error).not.toBeInstanceOf(SendDeadlineExceededError);
            expect(worker.postMessage).toHaveBeenCalledOnce();
        } finally {
            await wallet.dispose();
            vi.unstubAllGlobals();
        }
    });

    it("does not accept a deadline marker for an untimed SEND", async () => {
        const { wallet } = await makeWallet();
        vi.spyOn(wallet, "send").mockRejectedValue(new Error("unknown outcome"));
        const { page, worker } = await deadlinePage(wallet, (response, _request, source) => [
            {
                source,
                data: {
                    ...response,
                    type: "SEND_DEADLINE_EXCEEDED",
                    payload: { validUntil: 1_700_000_001 },
                },
            },
        ]);
        try {
            const error = await page
                .send({ address: ownAddress(wallet), amount: 2000 })
                .catch((value) => value);
            expect(error).toBeInstanceOf(Error);
            expect(error).not.toBeInstanceOf(SendDeadlineExceededError);
            expect(worker.postMessage.mock.calls[0][0].type).toBe("SCOPED_WALLET_REQUEST_V1");
            expect(walletRequestOf(worker.postMessage.mock.calls[0][0]).type).toBe("SEND");
        } finally {
            await wallet.dispose();
            vi.unstubAllGlobals();
        }
    });

    it("refuses an unsupported timed request without falling back to an untimed send", async () => {
        const { wallet } = await makeWallet();
        const send = vi.spyOn(wallet, "send");
        const { page, worker, handler } = await deadlinePage(wallet);
        vi.spyOn(handler, "handleMessage").mockImplementation(
            async (request) =>
                ({
                    id: request.id,
                    tag: request.tag,
                    error: new Error(`Unsupported message type: ${request.type}`),
                }) as never,
        );
        try {
            const error = await page
                .send(sendParams(wallet, 1_700_000_001, [coin(wallet)]))
                .catch((value) => value);
            expect(error).toBeInstanceOf(Error);
            expect(error).not.toBeInstanceOf(SendDeadlineExceededError);
            expect(worker.postMessage.mock.calls.map(([request]) => request.type)).toEqual([
                "SCOPED_WALLET_REQUEST_V1",
            ]);
            expect(
                worker.postMessage.mock.calls.map(([request]) => walletRequestOf(request).type),
            ).toEqual(["SEND_WITH_DEADLINE"]);
            expect(send).not.toHaveBeenCalled();
        } finally {
            await wallet.dispose();
            vi.unstubAllGlobals();
        }
    });

    beforeEach(() => {
        vi.stubGlobal("EventSource", MockEventSource);
        mockFetch.mockReset();
        mockFetch.mockImplementation((url: string) => {
            if (url.includes("/info")) return Promise.resolve(jsonResponse(ARK_INFO));
            if (url.includes("subscribe") || url.includes("subscriptions")) {
                return Promise.resolve(jsonResponse({ subscriptionId: "sub-1" }));
            }
            if (url.includes("vtxo") || url.includes("scripts")) {
                return Promise.resolve(jsonResponse({ vtxos: [] }));
            }
            return Promise.resolve(jsonResponse([]));
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, "1700000001"])(
        "rejects invalid deadline %s before signing or submitting",
        async (validUntil) => {
            const { wallet, signer } = await makeWallet();
            const sign = vi.spyOn(signer, "sign");
            const submit = vi.spyOn(wallet.arkProvider, "submitTx");

            await expect(wallet.send(sendParams(wallet, validUntil))).rejects.toThrow(
                /validUntil must be a positive safe integer UNIX timestamp in seconds/,
            );
            expect(sign).not.toHaveBeenCalled();
            expect(submit).not.toHaveBeenCalled();
            await wallet.dispose();
        },
    );

    it("treats equality with the deadline as expired before signing or submitting", async () => {
        const { wallet, signer } = await makeWallet();
        const sign = vi.spyOn(signer, "sign");
        const submit = vi.spyOn(wallet.arkProvider, "submitTx");
        vi.spyOn(Date, "now").mockReturnValue(1_700_000_001_000);

        await expect(wallet.send(sendParams(wallet, 1_700_000_001))).rejects.toMatchObject({
            name: "SendDeadlineExceededError",
        });
        expect(sign).not.toHaveBeenCalled();
        expect(submit).not.toHaveBeenCalled();
        await wallet.dispose();
    });

    it("refuses after a transaction-lock wait crosses the captured deadline", async () => {
        const { wallet, signer } = await makeWallet();
        const sign = vi.spyOn(signer, "sign");
        const submit = vi.spyOn(wallet.arkProvider, "submitTx");
        let now = 1_700_000_000_000;
        vi.spyOn(Date, "now").mockImplementation(() => now);
        let release!: () => void;
        const blocker = (wallet as any)._withTxLock(
            () => new Promise<void>((resolve) => (release = resolve)),
        );
        await Promise.resolve();

        const pending = wallet.send(sendParams(wallet, 1_700_000_001));
        now = 1_700_000_001_000;
        release();

        await blocker;
        await expect(pending).rejects.toMatchObject({ name: "SendDeadlineExceededError" });
        expect(sign).not.toHaveBeenCalled();
        expect(submit).not.toHaveBeenCalled();
        await wallet.dispose();
    });

    it("queues public offchain submissions behind the existing transaction lock", async () => {
        const { wallet } = await makeWallet();
        const entered = deferred();
        const release = deferred();
        const blocker = (wallet as any)._withTxLock(async () => {
            entered.resolve();
            await release.promise;
        });
        const build = vi
            .spyOn(wallet as any, "_buildAndSubmitOffchainTx")
            .mockResolvedValue({ arkTxid: "sent", signedCheckpointTxs: [] });
        let pending: ReturnType<Wallet["buildAndSubmitOffchainTx"]> | undefined;
        try {
            await entered.promise;
            const selected = coin(wallet);
            pending = wallet.buildAndSubmitOffchainTx([selected], []);
            await Promise.resolve();
            expect(build).not.toHaveBeenCalled();
            release.resolve();
            await blocker;
            await expect(pending).resolves.toEqual({ arkTxid: "sent", signedCheckpointTxs: [] });
            expect(build).toHaveBeenCalledWith([selected], [], wallet.serverUnrollScript, {
                validUntil: undefined,
            });
        } finally {
            release.resolve();
            await Promise.allSettled([blocker, ...(pending ? [pending] : [])]);
            await wallet.dispose();
        }
    });

    it("captures the deadline before a caller mutates queued send parameters", async () => {
        const { wallet } = await makeWallet();
        vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
        const { submit } = mockSubmission(wallet);
        const blocked = deferred();
        const blocker = (wallet as any)._withTxLock(() => blocked.promise);
        await Promise.resolve();
        const params = {
            recipients: [{ address: ownAddress(wallet), amount: 2000 }],
            selectedVtxos: [coin(wallet)],
            validUntil: 1_700_000_001,
        };
        const pending = wallet.send(params as never);
        params.validUntil = 1;
        blocked.resolve();
        await blocker;
        await expect(pending).resolves.toMatch(/^[0-9a-f]{64}$/);
        expect(submit).toHaveBeenCalledOnce();
        await wallet.dispose();
    });

    it("refuses when asynchronous signing crosses the deadline", async () => {
        const { wallet, signer } = await makeWallet();
        const selected = coin(wallet);
        let now = 1_700_000_000_000;
        vi.spyOn(Date, "now").mockImplementation(() => now);
        const originalSign = signer.sign.bind(signer);
        let first = true;
        vi.spyOn(signer, "sign").mockImplementation(async (tx, indexes) => {
            const signed = await originalSign(tx, indexes);
            if (first) {
                first = false;
                now = 1_700_000_001_000;
            }
            return signed;
        });
        const submit = vi.spyOn(wallet.arkProvider, "submitTx");

        await expect(
            wallet.send(sendParams(wallet, 1_700_000_001, [selected])),
        ).rejects.toMatchObject({ name: "SendDeadlineExceededError" });
        expect(submit).not.toHaveBeenCalled();
        expect((wallet as any)._pendingSpendOutpoints).toEqual(new Set());
        await wallet.dispose();
    });

    it("refuses after pending-flag persistence crosses the deadline and releases its holds", async () => {
        const { wallet, walletRepository } = await makeWallet();
        const selected = coin(wallet);
        let now = 1_700_000_000_000;
        vi.spyOn(Date, "now").mockImplementation(() => now);
        const atomic = walletRepository.atomicWalletState!;
        const update = atomic.update.bind(atomic);
        vi.spyOn(atomic, "update").mockImplementation(async (updater) => {
            await update(updater);
            if ((await walletRepository.getWalletState())?.settings?.hasPendingTx === true)
                now = 1_700_000_001_000;
        });
        const submit = vi.spyOn(wallet.arkProvider, "submitTx");

        await expect(
            wallet.send(sendParams(wallet, 1_700_000_001, [selected])),
        ).rejects.toMatchObject({ name: "SendDeadlineExceededError" });
        expect(submit).not.toHaveBeenCalled();
        expect((await walletRepository.getWalletState())?.settings?.hasPendingTx).toBe(false);
        expect((wallet as any)._pendingSpendOutpoints).toEqual(new Set());
        await wallet.dispose();
    });

    it("does not clear a pre-existing pending flag on deadline refusal", async () => {
        const { wallet, walletRepository } = await makeWallet();
        const selected = coin(wallet);
        await walletRepository.saveWalletState({ settings: { hasPendingTx: true } });
        let now = 1_700_000_000_000;
        vi.spyOn(Date, "now").mockImplementation(() => now);
        const atomic = walletRepository.atomicWalletState!;
        const update = atomic.update.bind(atomic);
        vi.spyOn(atomic, "update").mockImplementation(async (updater) => {
            await update(updater);
            if ((await walletRepository.getWalletState())?.settings?.hasPendingTx === true)
                now = 1_700_000_001_000;
        });

        await expect(
            wallet.send(sendParams(wallet, 1_700_000_001, [selected])),
        ).rejects.toMatchObject({ name: "SendDeadlineExceededError" });
        expect((await walletRepository.getWalletState())?.settings?.hasPendingTx).toBe(true);
        await wallet.dispose();
    });

    it("keeps a concurrent public submission pending when a deadline send rolls back", async () => {
        const { wallet, walletRepository } = await makeWallet();
        const firstWrite = deferred();
        const releaseFirstWrite = deferred();
        const submitted = deferred();
        const releaseSubmit = deferred();
        const finalizing = deferred();
        const releaseFinalize = deferred();
        let now = 1_700_000_000_000;
        vi.spyOn(Date, "now").mockImplementation(() => now);
        const atomic = walletRepository.atomicWalletState!;
        const update = atomic.update.bind(atomic);
        let first = true;
        vi.spyOn(atomic, "update").mockImplementation(async (updater) => {
            await update(updater);
            if (
                (await walletRepository.getWalletState())?.settings?.hasPendingTx === true &&
                first
            ) {
                first = false;
                firstWrite.resolve();
                await releaseFirstWrite.promise;
            }
        });
        const { submit, finalize } = mockSubmission(wallet);
        const submitResponse = submit.getMockImplementation()!;
        submit.mockImplementation(async (...args) => {
            const response = await submitResponse(...args);
            submitted.resolve();
            await releaseSubmit.promise;
            return response;
        });
        finalize.mockImplementation(async () => {
            finalizing.resolve();
            await releaseFinalize.promise;
        });
        const deadline = wallet
            .send(sendParams(wallet, 1_700_000_001, [coin(wallet)]))
            .catch((error) => error);
        let direct: ReturnType<Wallet["buildAndSubmitOffchainTx"]> | undefined;
        try {
            await firstWrite.promise;
            const other = { ...coin(wallet), txid: "22".repeat(32) };
            direct = wallet.buildAndSubmitOffchainTx(
                [other],
                [{ script: hex.decode(other.script!), amount: BigInt(other.value) }],
            );
            // Drain the fixture's resolved signing/read promises without waiting on B's lock.
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
            now = 1_700_000_001_000;
            releaseFirstWrite.resolve();
            expect(await deadline).toMatchObject({ name: "SendDeadlineExceededError" });

            await submitted.promise;
            expect(submit).toHaveBeenCalledOnce();
            expect((await walletRepository.getWalletState())?.settings?.hasPendingTx).toBe(true);
            releaseSubmit.resolve();
            await finalizing.promise;
            expect((await walletRepository.getWalletState())?.settings?.hasPendingTx).toBe(true);
            releaseFinalize.resolve();
            await expect(direct).resolves.toMatchObject({ arkTxid: expect.any(String) });
            expect(finalize).toHaveBeenCalledOnce();
            expect((await walletRepository.getWalletState())?.settings?.hasPendingTx).toBe(false);
        } finally {
            releaseFirstWrite.resolve();
            releaseSubmit.resolve();
            releaseFinalize.resolve();
            await Promise.allSettled([deadline, ...(direct ? [direct] : [])]);
            await wallet.dispose();
        }
    });

    it("propagates pending-flag callback errors and releases the input hold", async () => {
        const { wallet, walletRepository } = await makeWallet();
        const selected = coin(wallet);
        vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
        const callbackError = new Error("pending write failed");
        const atomic = walletRepository.atomicWalletState!;
        const update = atomic.update.bind(atomic);
        vi.spyOn(atomic, "update").mockImplementation((updater) =>
            update((state) => {
                const next = updater(state);
                if (next.settings?.hasPendingTx === true) throw callbackError;
                return next;
            }),
        );
        const submit = vi.spyOn(wallet.arkProvider, "submitTx");

        await expect(wallet.send(sendParams(wallet, 1_700_000_001, [selected]))).rejects.toBe(
            callbackError,
        );
        expect(submit).not.toHaveBeenCalled();
        expect((wallet as any)._pendingSpendOutpoints).toEqual(new Set());
        await wallet.dispose();
    });

    it("submits a live deadline exactly once", async () => {
        const { wallet } = await makeWallet();
        vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
        const { submit, finalize } = mockSubmission(wallet);

        await expect(
            wallet.send(sendParams(wallet, 1_700_000_001, [coin(wallet)])),
        ).resolves.toMatch(/^[0-9a-f]{64}$/);
        expect(submit).toHaveBeenCalledOnce();
        expect(finalize).toHaveBeenCalledOnce();
        await wallet.dispose();
    });

    it("finishes finalization and records the txid when time passes after submit starts", async () => {
        const { wallet } = await makeWallet();
        let now = 1_700_000_000_000;
        vi.spyOn(Date, "now").mockImplementation(() => now);
        const { submit, finalize } = mockSubmission(wallet, () => {
            now = 1_700_000_001_000;
        });

        const txid = await wallet.send(sendParams(wallet, 1_700_000_001, [coin(wallet)]));

        expect(submit).toHaveBeenCalledOnce();
        expect(finalize).toHaveBeenCalledWith(txid, expect.any(Array));
        expect(await wallet.getTransactionHistory()).toContainEqual(
            expect.objectContaining({ key: expect.objectContaining({ arkTxid: txid }) }),
        );
        await wallet.dispose();
    });
});
