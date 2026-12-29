import { hex } from "@scure/base";
import { Address, OutScript, ScriptNum } from "@scure/btc-signer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RestExecutorProvider } from "../src/providers/executor";
import { ExecutorRequestError } from "../src/providers/executor";
import {
    COLLAB_EXIT_TEMPLATE_ID,
    DEFAULT_TEMPLATE_IDS,
} from "../src/script/executor/executorTemplate";
import {
    collabExitMark,
    collabExitOutcome,
    delegatedContracts,
    COLLAB_EXIT_DESTINATION_KEY,
    COLLAB_EXIT_RECOVERY_KEY,
    COLLAB_EXIT_REGISTERED_KEY,
    COLLAB_EXIT_SUPPORT_TTL_MS,
    ExecutorManagerImpl,
    type CollabExitRecoveryMark,
    watchExecutorContracts,
} from "../src/wallet/executor";
import { ExecutorContractHandler } from "../src/contracts/handlers/executor";
import { ArkadeContractHandler } from "../src/contracts/handlers/arkade";
import { WALLET_RECEIVE_SOURCE } from "../src/contracts/metadata";
import { rateGate } from "../src/providers/rateGate";
import { ContractManager, InMemoryContractRepository, InMemoryWalletRepository } from "../src";
import { ArkAddress } from "../src/script/address";
import { REGTEST_EMULATOR_PUBKEY, networks } from "../src/networks";
import { createMockIndexerProvider, createMockVtxo } from "./contracts/helpers";
import vectors from "./fixtures/executor/vectors.json";
import { defaultTemplateOf, EMULATOR_TEMPLATE_IDS as ids } from "./helpers/executorStub";

const { mockFetch } = vi.hoisted(() => ({ mockFetch: vi.fn() }));

vi.mock("../src/utils/fetch", async (importActual) => ({
    ...(await importActual<typeof import("../src/utils/fetch")>()),
    fetch: mockFetch,
    baseFetch: mockFetch,
}));

describe("RestExecutorProvider", () => {
    beforeEach(() => {
        mockFetch.mockReset();
    });

    it("fetches info without a query and ignores stale covenant fields", async () => {
        const info = makeInfo();
        respond({
            ...info,
            batchCosignerPubkey: info.batchCosignerPubkey,
            renewalWindow: 1024,
            arkadeScript: "00",
        });
        const provider = new RestExecutorProvider("https://executor.test/");

        await expect(provider.getInfo()).resolves.toEqual(info);
        expect(mockFetch).toHaveBeenCalledWith("https://executor.test/v1/info");
    });

    it("reads info without an emulator key, as an Executor that runs no emulator answers", async () => {
        const { emulatorPubkey: _, ...info } = makeInfo();
        const provider = new RestExecutorProvider("https://executor.test");
        for (const body of [info, { ...info, emulatorPubkey: "" }]) {
            respond(body);
            await expect(provider.getInfo()).resolves.toEqual(info);
        }
    });

    it("forwards the signal when fetching executor info", async () => {
        const info = makeInfo();
        const { signal } = new AbortController();
        respond(info);

        await expect(
            new RestExecutorProvider("https://executor.test").getInfo({ signal }),
        ).resolves.toEqual(info);
        expect(mockFetch).toHaveBeenCalledExactlyOnceWith("https://executor.test/v1/info", {
            signal,
        });
    });

    it("rejects promptly on abort and skips a queued info request when its slot opens", async () => {
        const controller = new AbortController();
        const reason = new Error("cancelled");
        let resume!: () => void;
        const slot = new Promise<void>((resolve) => {
            resume = resolve;
        });
        let queued: Promise<Response> | undefined;
        const gate = vi.spyOn(rateGate, "runHttp").mockImplementation((_, run) => {
            queued = slot.then(run);
            return queued;
        });
        try {
            const provider = new RestExecutorProvider("https://executor.test");
            const reading = provider.getInfo({ signal: controller.signal });
            controller.abort(reason);
            await expect(reading).rejects.toBe(reason);
            await expect(provider.getInfo({ signal: controller.signal })).rejects.toBe(reason);
            expect(gate).toHaveBeenCalledTimes(1);
            resume();
            await expect(queued).rejects.toBe(reason);
            expect(mockFetch).not.toHaveBeenCalled();
        } finally {
            resume();
            gate.mockRestore();
        }
    });

    it("rejects an in-flight info request with the abort reason before the transport fails", async () => {
        const controller = new AbortController();
        const reason = new Error("cancelled");
        let failFetch!: (error: Error) => void;
        const pending = new Promise<Response>((_, reject) => {
            failFetch = reject;
        });
        const started = new Promise<AbortSignal>((resolve) => {
            mockFetch.mockImplementationOnce((_, init) => {
                resolve(init.signal);
                return pending;
            });
        });

        const provider = new RestExecutorProvider("https://executor.test");
        const reading = provider.getInfo({ signal: controller.signal });
        expect(await started).toBe(controller.signal);
        controller.abort(reason);
        await expect(reading).rejects.toBe(reason);
        failFetch(new Error("late transport failure"));
    });

    it("rejects info with a non-compressed key", async () => {
        respond({ ...makeInfo(), batchCosignerPubkey: hex.encode(ownerKey) });
        await expect(new RestExecutorProvider("https://executor.test").getInfo()).rejects.toThrow(
            "batchCosignerPubkey is not compressed",
        );
    });

    it("lists templates", async () => {
        respond({ templates: [template] });
        await expect(
            new RestExecutorProvider("https://executor.test").listTemplates(),
        ).resolves.toEqual([template]);
        expect(mockFetch).toHaveBeenCalledWith("https://executor.test/v1/templates", {
            signal: undefined,
        });
    });

    it("posts templateId and variables and unwraps the delegation", async () => {
        const input = { name: "board", onchain: true, script: "51", address: "tark1new" };
        const delegation = {
            id: "7",
            inputs: [input],
            status: "active",
            templateId: "tpl-1",
            variables: { owner: "aa" },
        };
        respond({ delegation });
        await expect(
            new RestExecutorProvider("https://executor.test").registerDelegation("tpl-1", {
                owner: "aa",
            }),
        ).resolves.toEqual({
            id: 7,
            inputs: [input],
            status: "active",
            templateId: "tpl-1",
            variables: { owner: "aa" },
            expiresAt: undefined,
        });
        expect(mockFetch).toHaveBeenCalledWith("https://executor.test/v1/delegation", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ templateId: "tpl-1", variables: { owner: "aa" } }),
        });
    });

    it("includes expiresAt in the request when given, and omits it otherwise", async () => {
        const delegation = {
            id: "1",
            status: "active",
            templateId: "tpl-1",
        };
        respond({ delegation });
        await new RestExecutorProvider("https://executor.test").registerDelegation(
            "tpl-1",
            {},
            { expiresAt: 1700000000 },
        );
        expect(mockFetch).toHaveBeenCalledWith("https://executor.test/v1/delegation", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ templateId: "tpl-1", variables: {}, expiresAt: 1700000000 }),
        });
    });

    it("surfaces the daemon's error body on a failed registration", async () => {
        respond("template disabled", 412);
        await expect(
            new RestExecutorProvider("https://executor.test").registerDelegation("tpl-1", {}),
        ).rejects.toThrow("template disabled");
    });

    it("rejects a registration whose signal aborts", async () => {
        mockFetch.mockImplementation(
            (_url: string, init: RequestInit) =>
                new Promise((_, reject) =>
                    init.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
                ),
        );
        const controller = new AbortController();
        const pending = new RestExecutorProvider("https://executor.test").registerDelegation(
            "tpl-1",
            {},
            { signal: controller.signal },
        );
        controller.abort(new Error("timed out"));
        await expect(pending).rejects.toThrow("timed out");
    });

    it("parses a delegation's coins, rejecting an unknown status, bad variables and amounts", async () => {
        const provider = new RestExecutorProvider("https://executor.test");
        const input = { name: "board", script: "51", address: "tark1x" };
        const delegation = {
            id: "5",
            inputs: [input],
            status: "active",
            templateId: "t",
        };
        const coin = { outpoint: "aa:0", amount: "100000", due: "1699990000", status: "present" };
        const spent = { ...coin, outpoint: "bb:0", status: "spent" };
        const parsed = {
            amount: 100000,
            expiresAt: undefined,
            due: 1699990000,
            spentBy: undefined,
        };
        respond({ delegation, coins: [coin, spent] });
        await expect(provider.getDelegation("tark1x")).resolves.toEqual({
            delegation: {
                ...delegation,
                id: 5,
                // the gateway omits onchain: false
                inputs: [{ ...input, onchain: false }],
                variables: {},
                expiresAt: undefined,
            },
            coins: [
                { ...parsed, outpoint: "aa:0", status: "present" },
                { ...parsed, outpoint: "bb:0", status: "spent" },
            ],
        });
        expect(mockFetch).toHaveBeenCalledWith(
            "https://executor.test/v1/delegation?address=tark1x",
            { signal: undefined },
        );
        // a caller's deadline reaches the request
        const signal = new AbortController().signal;
        respond({ delegation, coins: [] });
        await provider.getDelegation("tark1x", { signal });
        expect(mockFetch).toHaveBeenLastCalledWith(
            "https://executor.test/v1/delegation?address=tark1x",
            { signal },
        );
        for (const [body, error] of [
            [{ delegation: { ...delegation, status: "paused" } }, "unknown status paused"],
            [{ delegation: { ...delegation, variables: { a: 1 } } }, "variables are not strings"],
            [{ delegation: { ...delegation, id: "1.5" } }, "id is not an integer"],
            [
                { delegation: { ...delegation, inputs: [{ ...input, address: "" }] } },
                "input: missing address",
            ],
            [{ delegation: { ...delegation, inputs: {} } }, "inputs is not an array"],
            [{ delegation, coins: [{ outpoint: "aa:0" }] }, "missing amount"],
            [{ delegation, coins: [{ ...coin, status: "gone" }] }, "coin status"],
            [{ delegation, coins: [{ outpoint: "aa:0", amount: -5 }] }, "amount is negative"],
        ] as const) {
            respond(body);
            await expect(provider.getDelegation("tark1x")).rejects.toThrow(error);
        }
    });

    it("parses a delegation without inputs as having none", async () => {
        respond({ delegation: { id: "5", status: "active", templateId: "t" } });
        const { delegation } = await new RestExecutorProvider(
            "https://executor.test",
        ).getDelegation("tark1x");
        expect(delegation.inputs).toEqual([]);
    });

    it("reports the Executor's NOT_FOUND as a missing watch, whatever the message", async () => {
        const provider = new RestExecutorProvider("https://executor.test");

        for (const body of [
            { code: 5, message: "delegation not found", details: [] },
            { code: 5, message: "Not Found", details: [] },
        ]) {
            respond(body, 404);
            await expect(provider.getDelegation("tark1x")).rejects.toMatchObject({ status: 404 });
        }

        // A proxy's 404 says nothing of the watch.
        for (const body of [
            "<html>404</html>",
            { message: "no Route matched with those values" },
        ]) {
            respond(body, 404);
            await expect(provider.getDelegation("tark1x")).rejects.toMatchObject({
                status: undefined,
            });
        }

        respond("boom", 500);
        await expect(provider.getDelegation("tark1x")).rejects.toMatchObject({ status: 500 });
    });

    it("reports a rate-limited registration to the shared gate", async () => {
        const report = vi.spyOn(rateGate, "reportRateLimited");
        mockFetch.mockResolvedValueOnce({
            ok: false,
            status: 429,
            headers: { get: () => "3" },
            text: () => Promise.resolve("slow down"),
        });
        await expect(
            new RestExecutorProvider("https://executor.test").registerDelegation("tpl-1", {}),
        ).rejects.toMatchObject({ status: 429 });
        expect(report).toHaveBeenCalledWith("https://executor.test/v1/delegation", "3");
        report.mockRestore();
        rateGate.reset();
    });

    it("reports rate-limited artifact and template uploads to the shared gate", async () => {
        const report = vi.spyOn(rateGate, "reportRateLimited");
        const provider = new RestExecutorProvider("https://executor.test");
        for (const [call, path] of [
            [() => provider.registerArtifact("{}"), "/v1/artifact"],
            [() => provider.registerTemplate("{}"), "/v1/template"],
        ] as const) {
            mockFetch.mockResolvedValueOnce({
                ok: false,
                status: 429,
                headers: { get: () => "3" },
                text: () => Promise.resolve("slow down"),
            });
            await expect(call()).rejects.toMatchObject({ status: 429 });
            expect(report).toHaveBeenLastCalledWith(`https://executor.test${path}`, "3");
        }
        report.mockRestore();
        rateGate.reset();
    });

    it("does not pause the Executor for a registration refused by a full store", async () => {
        const report = vi.spyOn(rateGate, "reportRateLimited");
        const provider = new RestExecutorProvider("https://executor.test");
        for (const call of [
            () => provider.registerDelegation("tpl-1", {}),
            () => provider.registerArtifact("{}"),
            () => provider.registerTemplate("{}"),
        ]) {
            mockFetch.mockResolvedValueOnce({
                ok: false,
                status: 429,
                headers: { get: () => null },
                text: () => Promise.resolve('{"code":8,"message":"cap reached","details":[]}'),
            });
            await expect(call()).rejects.toMatchObject({ status: 429 });
        }
        expect(report).not.toHaveBeenCalled();
        report.mockRestore();
        rateGate.reset();
    });

    it("still reports a 429 whose body cannot be read", async () => {
        const report = vi.spyOn(rateGate, "reportRateLimited");
        const lost = new Error("body stream lost");
        mockFetch.mockResolvedValueOnce({
            ok: false,
            status: 429,
            headers: { get: () => "3" },
            text: () => Promise.reject(lost),
        });
        await expect(
            new RestExecutorProvider("https://executor.test").registerTemplate("{}"),
        ).rejects.toBe(lost);
        expect(report).toHaveBeenCalledWith("https://executor.test/v1/template", "3");
        report.mockRestore();
        rateGate.reset();
    });

    it("surfaces an upload refused on the public port as status 403", async () => {
        const provider = new RestExecutorProvider("https://executor.test");
        for (const call of [
            () => provider.registerArtifact("{}"),
            () => provider.registerTemplate("{}"),
        ]) {
            mockFetch.mockResolvedValueOnce({
                ok: false,
                status: 403,
                text: () => Promise.resolve('{"code":7,"message":"served on the admin port only"}'),
            });
            await expect(call()).rejects.toMatchObject({ status: 403 });
        }
    });

    it("reads the sealing key when the Executor has one, refusing one not compressed", async () => {
        const provider = new RestExecutorProvider("https://executor.test");
        const sealingPubkey = hex.encode(compressedKey);
        respond({ ...makeInfo(), sealingPubkey });
        await expect(provider.getInfo()).resolves.toEqual({ ...makeInfo(), sealingPubkey });
        for (const body of [makeInfo(), { ...makeInfo(), sealingPubkey: "" }]) {
            respond(body);
            expect(await provider.getInfo()).not.toHaveProperty("sealingPubkey");
        }
        for (const [key, error] of [
            [hex.encode(ownerKey), "sealingPubkey is not compressed"],
            ["zz", "sealingPubkey is not hex"],
            [5, "missing sealingPubkey"],
        ] as const) {
            respond({ ...makeInfo(), sealingPubkey: key });
            await expect(provider.getInfo()).rejects.toThrow(error);
        }
    });

    it("registers an artifact, sending an object as its JSON and a string unchanged", async () => {
        const provider = new RestExecutorProvider("https://executor.test");
        const document = { name: "Renew", functions: [] };
        for (const sent of [document, JSON.stringify(document)]) {
            respond({ artifact: { ...artifact, createdAt: "1700000000" } });
            await expect(provider.registerArtifact(sent)).resolves.toEqual({
                ...artifact,
                createdAt: 1700000000,
            });
            expect(mockFetch).toHaveBeenLastCalledWith("https://executor.test/v1/artifact", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ document: JSON.stringify(document) }),
            });
        }
    });

    it("registers a template, reading omitted lists as empty", async () => {
        const provider = new RestExecutorProvider("https://executor.test");
        const signal = new AbortController().signal;
        respond({ template: { ...templateDetails, createdAt: "1700000000" } });
        await expect(provider.registerTemplate({ version: 1 }, { signal })).resolves.toEqual({
            ...templateDetails,
            createdAt: 1700000000,
        });
        expect(mockFetch).toHaveBeenLastCalledWith("https://executor.test/v1/template", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ document: '{"version":1}' }),
            signal,
        });
        const { artifactIds: _, params: __, ...bare } = templateDetails;
        respond({ template: bare });
        await expect(provider.registerTemplate("{}")).resolves.toEqual({
            ...bare,
            artifactIds: [],
            params: [],
        });
    });

    it("gets an artifact and a template by id", async () => {
        const provider = new RestExecutorProvider("https://executor.test");
        const signal = new AbortController().signal;
        respond({ artifact });
        await expect(provider.getArtifact("art-1", { signal })).resolves.toEqual(artifact);
        expect(mockFetch).toHaveBeenLastCalledWith("https://executor.test/v1/artifact/art-1", {
            signal,
        });
        respond({ template: templateDetails });
        await expect(provider.getTemplate("a/b")).resolves.toEqual(templateDetails);
        expect(mockFetch).toHaveBeenLastCalledWith("https://executor.test/v1/template/a%2Fb", {
            signal: undefined,
        });
    });

    it("reports the Executor's NOT_FOUND for artifacts and templates, not a proxy's 404", async () => {
        const provider = new RestExecutorProvider("https://executor.test");
        for (const call of [
            () => provider.registerArtifact("{}"),
            () => provider.getArtifact("art-1"),
            // a template naming an artifact the Executor does not hold
            () => provider.registerTemplate("{}"),
            () => provider.getTemplate("tpl-1"),
        ]) {
            respond({ code: 5, message: "artifact not found", details: [] }, 404);
            await expect(call()).rejects.toMatchObject({ status: 404 });
            respond("<html>404</html>", 404);
            await expect(call()).rejects.toMatchObject({ status: undefined });
        }
    });

    it("rejects a malformed artifact or template", async () => {
        const provider = new RestExecutorProvider("https://executor.test");
        const getTemplate = () => provider.getTemplate("tpl-1");
        for (const [call, body, error] of [
            [() => provider.registerArtifact("{}"), {}, "Invalid executor artifact"],
            [() => provider.getArtifact("art-1"), { artifact: { id: "a" } }, "missing document"],
            [
                () => provider.getArtifact("art-1"),
                { artifact: { ...artifact, createdAt: "soon" } },
                "createdAt is not an integer",
            ],
            [() => provider.registerTemplate("{}"), { template: {} }, "template: missing id"],
            [getTemplate, { template: { ...templateDetails, type: "" } }, "missing type"],
            [getTemplate, { template: { ...templateDetails, artifactIds: [7] } }, "not strings"],
            [
                getTemplate,
                { template: { ...templateDetails, params: {} } },
                "params is not an array",
            ],
            [
                getTemplate,
                { template: { ...templateDetails, params: [{ name: "owner" }] } },
                "template param: missing type",
            ],
        ] as const) {
            respond(body);
            await expect(call()).rejects.toThrow(error);
        }
    });
});

it("forwards the wallet's info cancellation signal to the executor provider", async () => {
    const provider = makeProvider();
    const manager = new ExecutorManagerImpl(provider, wallet);
    const { signal } = new AbortController();
    await manager.getInfo({ signal });
    expect(provider.getInfo).toHaveBeenCalledWith({ signal });
});

describe("ExecutorManagerImpl.register", () => {
    // the vectors' emulator is not regtest's pinned one
    const trusted = { emulatorPubkey: vectors.emulatorPubkey };

    beforeEach(() => {
        contractManager.createContract.mockClear();
        contractManager.updateContract.mockClear();
    });

    it("registers the boarding variables and returns the address both sides agree on", async () => {
        const provider = makeProvider({ expiresAt: 9 });
        const manager = new ExecutorManagerImpl(provider, wallet);

        await expect(
            manager.registerBoarding(params, { expiresAt: 9, ...trusted }),
        ).resolves.toEqual({
            address: vectors.boarding.address,
            templateId: BOARDING_ID,
            variables: vectors.boarding.variables,
            keys: {
                batchCosignerPubkey: vectors.batchCosignerPubkey,
                operatorPubkey: vectors.operatorPubkey,
                emulatorPubkey: vectors.emulatorPubkey,
            },
            params,
            delegation: expect.objectContaining({
                inputs: [expect.objectContaining({ address: vectors.boarding.address })],
            }),
        });
        expect(provider.registerDelegation).toHaveBeenCalledWith(
            BOARDING_ID,
            vectors.boarding.variables,
            { expiresAt: 9, signal: expect.any(AbortSignal) },
        );
        // the wallet watches the boarding contract and the renewal contract it boards to
        expect(contractManager.createContract.mock.calls.map(([c]) => c.script)).toEqual([
            vectors.renewal.pkScript,
            vectors.boarding.pkScript,
        ]);
        expect(contractManager.createContract.mock.calls.map(([c]) => c.metadata)).toEqual([
            { delegationStatus: "local" },
            {
                delegationStatus: "active",
                delegationRegisteredAt: expect.any(Number),
                delegationExpiresAt: 9,
            },
        ]);
        expect(contractManager.updateContract).toHaveBeenCalledWith(vectors.boarding.pkScript, {
            metadata: {
                delegationStatus: "active",
                delegationRegisteredAt: expect.any(Number),
                delegationExpiresAt: 9,
            },
        });
    });

    it("defaults the exit delays to the operator's", async () => {
        const provider = makeProvider();
        const manager = new ExecutorManagerImpl(provider, wallet);
        const registration = await manager.registerBoarding(
            { renewalWindow: params.renewalWindow, maxFee: params.maxFee },
            trusted,
        );
        expect(provider.registerDelegation).toHaveBeenCalledWith(
            BOARDING_ID,
            vectors.boarding.variables,
            { expiresAt: undefined, signal: expect.any(AbortSignal) },
        );
        expect(wallet.getOperatorInfo).toHaveBeenCalledWith({ requireLive: true });
        // resolved, so watchExecutorContracts restores the watch without the operator
        expect(registration.params).toEqual(params);
    });

    it("drops a stale expiry when the service answers without one", async () => {
        contractManager.createContract.mockImplementationOnce(async (c: { script: string }) => ({
            ...c,
            state: "active",
            createdAt: 0,
        }));
        contractManager.createContract.mockImplementationOnce(async (c: { script: string }) => ({
            ...c,
            metadata: { delegationStatus: "active", delegationExpiresAt: 5, note: "kept" },
            state: "active",
            createdAt: 0,
        }));
        await new ExecutorManagerImpl(makeProvider(), wallet).registerBoarding(params, trusted);
        expect(contractManager.updateContract).toHaveBeenCalledWith(vectors.boarding.pkScript, {
            metadata: {
                note: "kept",
                delegationStatus: "active",
                delegationRegisteredAt: expect.any(Number),
            },
        });
    });

    it("refuses a watch the service returns as no longer active", async () => {
        const manager = new ExecutorManagerImpl(makeProvider({ status: "expired" }), wallet);
        await expect(manager.registerBoarding(params, trusted)).rejects.toThrow(
            `executor watch ${vectors.boarding.address} is expired`,
        );
        // the row carries what the service said, so the wallet stops advertising the address
        expect(contractManager.updateContract).toHaveBeenCalledWith(vectors.boarding.pkScript, {
            metadata: {
                delegationStatus: "expired",
                delegationRegisteredAt: expect.any(Number),
            },
        });
    });

    it("refuses an address the service derived differently, persisting nothing", async () => {
        const manager = new ExecutorManagerImpl(
            makeProvider({
                inputs: [{ ...boardingInput, address: "bcrt1pother" }],
                status: "cancelled",
            }),
            wallet,
        );
        await expect(manager.registerBoarding(params, trusted)).rejects.toThrow(
            `executor derived a different address: expected ${vectors.boarding.address}, got bcrt1pother`,
        );
        expect(contractManager.createContract).not.toHaveBeenCalled();
        expect(contractManager.updateContract).not.toHaveBeenCalled();
    });

    it("accepts an address the service returns in upper case", async () => {
        // bech32 is case-insensitive: the same address in the other of its two valid cases
        const address = vectors.boarding.address;
        await expect(
            new ExecutorManagerImpl(
                makeProvider({ inputs: [{ ...boardingInput, address: address.toUpperCase() }] }),
                wallet,
            ).registerBoarding(params, trusted),
        ).resolves.toMatchObject({ address });
    });

    it("refuses a delegation without exactly one onchain input, persisting nothing", async () => {
        for (const inputs of [
            [boardingInput, { ...boardingInput, name: "other" }],
            [{ ...boardingInput, onchain: false }],
            [],
        ]) {
            const manager = new ExecutorManagerImpl(makeProvider({ inputs }), wallet);
            await expect(manager.registerBoarding(params, trusted)).rejects.toThrow(
                `has ${inputs.length} inputs, expected one onchain input`,
            );
        }
        expect(contractManager.createContract).not.toHaveBeenCalled();
        expect(contractManager.updateContract).not.toHaveBeenCalled();
    });

    it("refuses a service whose operator key is not the wallet's", async () => {
        const provider = makeProvider();
        provider.getInfo.mockResolvedValue({ ...makeInfo(), operatorPubkey: vectors.owner });
        const manager = new ExecutorManagerImpl(provider, wallet);
        await expect(manager.registerBoarding(params, trusted)).rejects.toThrow(
            "wallet's operator",
        );
        expect(provider.registerDelegation).not.toHaveBeenCalled();
    });

    it("refuses a renewal window as long as the operator's VTXO expiry", async () => {
        const provider = makeProvider();
        const operator = { ...(await wallet.getOperatorInfo()), vtxoTreeExpiry: 86400n };
        const manager = new ExecutorManagerImpl(provider, {
            ...wallet,
            getOperatorInfo: async () => operator,
        });
        await expect(manager.registerBoarding(params, trusted)).rejects.toThrow(
            "renewalWindow 86400s must be shorter than the operator's VTXO expiry of 86400s",
        );
        expect(provider.registerDelegation).not.toHaveBeenCalled();
        // a block-typed expiry has no duration to compare against
        operator.vtxoTreeExpiry = 144n;
        await expect(manager.registerBoarding(params, trusted)).resolves.toBeDefined();
    });

    it("refuses an emulator key the Executor does not hold", async () => {
        const provider = makeProvider();
        const manager = new ExecutorManagerImpl(provider, wallet);
        const asked = { emulatorPubkey: REGTEST_EMULATOR_PUBKEY };
        await expect(manager.registerBoarding(params, asked)).rejects.toThrow(
            `executor's emulator key ${vectors.emulatorPubkey} is not the trusted ${REGTEST_EMULATOR_PUBKEY}`,
        );
        const { emulatorPubkey: _, ...info } = await provider.getInfo();
        provider.getInfo.mockResolvedValue(info);
        await expect(manager.registerBoarding(params, asked)).rejects.toThrow(
            `executor's emulator key (none) is not the trusted ${REGTEST_EMULATOR_PUBKEY}`,
        );
        expect(provider.registerDelegation).not.toHaveBeenCalled();
    });

    it("registers the template the operator signs alone when no emulator key is asked for", async () => {
        const { pkScript, templateId } = vectors.operatorOnly.boarding;
        const address = onchainAddressOf(pkScript);
        const provider = makeProvider({
            inputs: [{ ...boardingInput, script: pkScript, address }],
            templateId,
        });
        for (const emulatorPubkey of [vectors.emulatorPubkey, undefined]) {
            provider.getInfo.mockResolvedValue({ ...(await provider.getInfo()), emulatorPubkey });
            await expect(
                new ExecutorManagerImpl(provider, wallet).registerBoarding(params),
            ).resolves.toMatchObject({
                address,
                templateId,
                keys: {
                    batchCosignerPubkey: vectors.batchCosignerPubkey,
                    operatorPubkey: vectors.operatorPubkey,
                },
            });
        }
        expect(provider.registerDelegation).toHaveBeenLastCalledWith(
            templateId,
            vectors.boarding.variables,
            expect.anything(),
        );
        expect(contractManager.createContract.mock.calls.map(([c]) => c.script)).toEqual(
            Array(2).fill([vectors.operatorOnly.renewal.pkScript, pkScript]).flat(),
        );
    });

    it("registers the key of the displayed rotated boarding address", async () => {
        // the x-only key of 3G, the newest boarding key the wallet rotated to
        const rotated = "f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9";
        const descriptor = `tr(${rotated})`;
        const operator = hex.encode(ArkAddress.decode(vectors.renewal.address).serverPubKey);
        contractManager.getContracts.mockResolvedValueOnce([
            {
                type: "boarding",
                params: { pubKey: "11".repeat(32), serverPubKey: operator },
                metadata: { source: WALLET_RECEIVE_SOURCE, signingDescriptor: "tr(old)" },
                createdAt: 1,
            },
            {
                type: "boarding",
                params: { pubKey: rotated, serverPubKey: operator },
                metadata: { source: WALLET_RECEIVE_SOURCE, signingDescriptor: descriptor },
                createdAt: 2,
            },
        ]);
        const script = ExecutorContractHandler.createScript(
            ExecutorContractHandler.serializeParams({
                template: "boarding",
                owner: hex.decode(`02${rotated}`),
                ...params,
                batchCosignerPubKey: hex.decode(vectors.batchCosignerPubkey),
                operatorPubKey: hex.decode(vectors.operatorPubkey),
                emulatorPubKey: hex.decode(vectors.emulatorPubkey),
            }),
        );
        const address = script.onchainAddress(networks.regtest);
        const provider = makeProvider({ inputs: [{ ...boardingInput, address }] });

        const registration = await new ExecutorManagerImpl(provider, wallet).registerBoarding(
            params,
            trusted,
        );
        expect(registration.address).toBe(address);
        expect(registration.variables.owner).toBe(`02${rotated}`);
        // its rows carry the descriptor, so the wallet signs for them
        expect(contractManager.createContract.mock.calls.map(([c]) => c.metadata)).toEqual([
            { signingDescriptor: descriptor, delegationStatus: "local" },
            {
                signingDescriptor: descriptor,
                delegationStatus: "active",
                delegationRegisteredAt: expect.any(Number),
            },
        ]);
    });

    it("refuses a service on another network than the wallet's operator", async () => {
        const provider = makeProvider();
        provider.getInfo.mockResolvedValue({
            ...(await provider.getInfo()),
            network: "bitcoin",
        });
        const manager = new ExecutorManagerImpl(provider, wallet);
        await expect(manager.registerBoarding(params, trusted)).rejects.toThrow(
            "executor runs on bitcoin, the wallet's operator on regtest",
        );
        expect(provider.registerDelegation).not.toHaveBeenCalled();
    });
});

describe("ExecutorManagerImpl.registerRenewal", () => {
    const trusted = { emulatorPubkey: vectors.emulatorPubkey };
    const renewalInput = {
        name: "renew",
        onchain: false,
        script: vectors.renewal.pkScript,
        address: vectors.renewal.address,
    };
    // a rotated boarding key the wallet still holds, and a second one
    const heldKeys = [
        "f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9",
        "2f8bde4d1a07209355b4a7250a5c5128e88b84bddc619ab7cba8d569b240efe4",
    ];

    beforeEach(() => {
        contractManager.createContract.mockClear();
        contractManager.updateContract.mockClear();
    });

    /**
     * A provider that answers each registration with the address of the variables it received.
     * `fail` lists the owners and template ids it refuses, read at call time.
     */
    function derivingProvider({ fail = [] }: { fail?: string[] } = {}) {
        const operatorXOnly = hex.decode(vectors.operatorPubkey).subarray(1);
        const num = (variables: Record<string, string>, name: string) =>
            Number(ScriptNum().decode(hex.decode(variables[name])));
        return {
            getInfo: vi.fn().mockResolvedValue({
                ...makeInfo(),
                batchCosignerPubkey: vectors.batchCosignerPubkey,
                operatorPubkey: vectors.operatorPubkey,
                emulatorPubkey: vectors.emulatorPubkey,
            }),
            registerDelegation: vi.fn(
                async (templateId: string, variables: Record<string, string>) => {
                    if (fail.includes(variables.owner) || fail.includes(templateId)) {
                        throw new Error("Executor unavailable");
                    }
                    const { template, emulator } = defaultTemplateOf(templateId);
                    const script = ExecutorContractHandler.createScript(
                        ExecutorContractHandler.serializeParams({
                            template,
                            owner: hex.decode(variables.owner),
                            exitDelay: num(variables, "exit_delay"),
                            renewalWindow: num(variables, "renewal_window"),
                            maxFee: num(variables, "max_fee"),
                            ...(template === "boarding"
                                ? { boardingExitDelay: num(variables, "boarding_exit_delay") }
                                : {}),
                            batchCosignerPubKey: hex.decode(vectors.batchCosignerPubkey),
                            operatorPubKey: hex.decode(vectors.operatorPubkey),
                            ...(emulator
                                ? { emulatorPubKey: hex.decode(vectors.emulatorPubkey) }
                                : {}),
                        }),
                    );
                    return {
                        id: 1,
                        templateId,
                        variables,
                        status: "active" as const,
                        inputs: [
                            template === "boarding"
                                ? {
                                      name: "board",
                                      onchain: true,
                                      script: hex.encode(script.pkScript),
                                      address: script.onchainAddress(networks.regtest),
                                  }
                                : {
                                      name: "renew",
                                      onchain: false,
                                      script: hex.encode(script.pkScript),
                                      address: script.address("tark", operatorXOnly).encode(),
                                  },
                        ],
                    };
                },
            ),
            listTemplates: vi.fn(),
            getDelegation: vi.fn(),
        };
    }

    const managers: ContractManager[] = [];
    afterEach(async () => {
        await Promise.all(managers.splice(0).map((m) => m.dispose()));
    });

    /** A wallet whose contracts persist, so the registration writes are visible. */
    async function managedWallet(fail: string[] = []) {
        const manager = await ContractManager.create({
            indexerProvider: createMockIndexerProvider(),
            contractRepository: new InMemoryContractRepository(),
            walletRepository: new InMemoryWalletRepository(),
        });
        managers.push(manager);
        return {
            wallet: {
                identity,
                getAddress: async () => vectors.renewal.address,
                getContractManager: async () => manager,
                getOperatorInfo: vi.fn(async () => ({
                    version: "v0.9.27",
                    network: "regtest",
                    unilateralExitDelay: 512n,
                    boardingExitDelay: 1024n,
                })),
            } as any,
            manager,
            provider: derivingProvider({ fail }),
        };
    }

    /**
     * Persist a live boarding watch for `descriptor`'s key (the identity's when undefined), as an
     * earlier registration would, under other params or an older Executor key if given.
     */
    async function holdBoardingWatch(
        wallet: any,
        descriptor: string | undefined,
        held: { params?: typeof params; keys?: Partial<Record<string, string>> } = {},
    ) {
        await watchExecutorContracts(
            wallet,
            {
                batchCosignerPubkey: vectors.batchCosignerPubkey,
                operatorPubkey: vectors.operatorPubkey,
                emulatorPubkey: vectors.emulatorPubkey,
                ...held.keys,
            },
            held.params ?? params,
            { template: "boarding", status: "active", expiresAt: 0 },
            descriptor,
        );
    }

    /** The renewal calls the provider received, as `owner/maxFee`. */
    const renewalCalls = (provider: ReturnType<typeof derivingProvider>) =>
        provider.registerDelegation.mock.calls
            .filter(([id]) => id === ids.renewal)
            .map(([, v]) => `${v.owner.slice(2, 6)}/${v.max_fee}`);

    /** The rows of `template` as `owner/maxFee/status`, sorted. */
    async function rowsOf(manager: ContractManager, template: "renewal" | "boarding") {
        return (await manager.getContracts({ type: ["executor"] }))
            .filter((c) => c.params.template === template)
            .map(
                (c) =>
                    `${c.params.owner.slice(2, 6)}/${c.params.maxFee}/${c.metadata?.delegationStatus}`,
            )
            .sort();
    }

    // maxFee 500 and 501, as the service's ScriptNum variables
    const FEE = "f401";
    const CHANGED_FEE = "f501";
    const changed = { ...params, maxFee: params.maxFee + 1 };
    const OWNER = vectors.owner.slice(2, 6);
    const HELD = heldKeys.map((k) => k.slice(0, 4));

    /** A wallet whose displayed key has boarding and renewal both live under `params`. */
    async function renewingWallet(fail: string[] = []) {
        const ctx = await managedWallet(fail);
        const executor = new ExecutorManagerImpl(ctx.provider, ctx.wallet);
        await executor.registerBoarding(params, trusted);
        await executor.registerRenewal(params, trusted);
        ctx.provider.registerDelegation.mockClear();
        return { ...ctx, executor };
    }

    it("accepts an offchain input addressed as the v0 address of (hrp, operator pubkey, tap key)", async () => {
        // the Executor's addressOf encodes offchain inputs as a version-0 Ark address
        const operatorXOnly = hex.decode(vectors.operatorPubkey).subarray(1);
        const script = ExecutorContractHandler.createScript(
            ExecutorContractHandler.serializeParams({
                template: "renewal",
                owner: hex.decode(vectors.owner),
                exitDelay: params.exitDelay,
                renewalWindow: params.renewalWindow,
                maxFee: params.maxFee,
                batchCosignerPubKey: hex.decode(vectors.batchCosignerPubkey),
                operatorPubKey: hex.decode(vectors.operatorPubkey),
                emulatorPubKey: hex.decode(vectors.emulatorPubkey),
            }),
        );
        const address = new ArkAddress(operatorXOnly, script.tweakedPublicKey, "tark").encode();
        expect(address).toBe(vectors.renewal.address);
        await expect(
            new ExecutorManagerImpl(
                makeProvider({ inputs: [{ ...renewalInput, address }] }),
                wallet,
            ).registerRenewal(params, trusted),
        ).resolves.toMatchObject({ address });
    });

    it("accepts an address the service returns in upper case", async () => {
        // bech32 is case-insensitive: the same address in the other of its two valid cases
        const address = vectors.renewal.address;
        await expect(
            new ExecutorManagerImpl(
                makeProvider({ inputs: [{ ...renewalInput, address: address.toUpperCase() }] }),
                wallet,
            ).registerRenewal(params, trusted),
        ).resolves.toMatchObject({ address });
    });

    it("refuses a delegation without exactly one offchain input, persisting nothing", async () => {
        for (const inputs of [
            [renewalInput, { ...renewalInput, name: "other" }],
            [{ ...renewalInput, onchain: true }],
            [],
        ]) {
            const manager = new ExecutorManagerImpl(makeProvider({ inputs }), wallet);
            await expect(manager.registerRenewal(params, trusted)).rejects.toThrow(
                `has ${inputs.length} inputs, expected one offchain input`,
            );
        }
        expect(contractManager.createContract).not.toHaveBeenCalled();
        expect(contractManager.updateContract).not.toHaveBeenCalled();
    });

    it("refuses an offchain input at another address, persisting nothing", async () => {
        const manager = new ExecutorManagerImpl(
            makeProvider({ inputs: [{ ...renewalInput, address: "tark1pother" }] }),
            wallet,
        );
        await expect(manager.registerRenewal(params, trusted)).rejects.toThrow(
            `executor derived a different address: expected ${vectors.renewal.address}, got tark1pother`,
        );
        expect(contractManager.createContract).not.toHaveBeenCalled();
        expect(contractManager.updateContract).not.toHaveBeenCalled();
    });

    it("asks the Executor nothing when the stored watches already cover the call", async () => {
        const { provider, executor } = await renewingWallet();
        provider.getInfo.mockClear();

        const boarding = await executor.registerBoarding(params, trusted);
        const renewal = await executor.registerRenewal(params, trusted);

        expect(provider.registerDelegation).not.toHaveBeenCalled();
        expect(provider.getInfo).not.toHaveBeenCalled();
        expect(boarding).toMatchObject({
            address: vectors.boarding.address,
            variables: vectors.boarding.variables,
        });
        expect(renewal).toMatchObject({
            address: vectors.renewal.address,
            variables: vectors.renewal.variables,
        });
        expect(boarding.delegation).toBeUndefined();
    });

    it("registers the contracts the operator signs alone beside stored ones that name an emulator", async () => {
        const { provider, executor } = await renewingWallet();

        const boarding = await executor.registerBoarding(params);
        await executor.registerRenewal(params);

        expect(provider.registerDelegation.mock.calls.map(([id]) => id)).toEqual([
            DEFAULT_TEMPLATE_IDS.boarding,
            DEFAULT_TEMPLATE_IDS.renewal,
        ]);
        expect(boarding.address).toBe(onchainAddressOf(vectors.operatorOnly.boarding.pkScript));
        await executor.registerBoarding(params);
        await executor.registerRenewal(params);
        expect(provider.registerDelegation).toHaveBeenCalledTimes(2);
    });

    it("keeps the receive twin on the contract the operator signs alone beside a held emulator watch", async () => {
        const { wallet: managed, manager, provider } = await managedWallet();
        const executor = new ExecutorManagerImpl(provider, managed);
        await executor.registerBoarding(params, trusted);
        await executor.registerRenewal(params);

        const live = (
            await delegatedContracts(identity, (f) => manager.getContracts(f), "renewal")
        ).filter((w) => w.live);
        expect(live.map((w) => w.contract.script)).toEqual([
            vectors.operatorOnly.renewal.pkScript,
            vectors.renewal.pkScript,
        ]);
    });

    it("asks the Executor about a restored watch, which carries no status", async () => {
        const { wallet: managed, provider } = await managedWallet();
        await watchExecutorContracts(
            managed,
            {
                batchCosignerPubkey: vectors.batchCosignerPubkey,
                operatorPubkey: vectors.operatorPubkey,
                emulatorPubkey: vectors.emulatorPubkey,
            },
            params,
        );

        await new ExecutorManagerImpl(provider, managed).registerBoarding(params, trusted);

        expect(provider.registerDelegation.mock.calls.map(([id]) => id)).toEqual([ids.boarding]);
    });

    describe("when the params change", () => {
        it("registers a new boarding and renewal pair and leaves the old pair live", async () => {
            const { manager, provider, executor } = await renewingWallet();

            await executor.registerBoarding(changed, trusted);
            expect(provider.registerDelegation.mock.calls.map(([id]) => id)).toEqual([
                ids.boarding,
                ids.renewal,
            ]);
            expect(await rowsOf(manager, "boarding")).toEqual([
                `${OWNER}/500/active`,
                `${OWNER}/501/active`,
            ]);
            expect(await rowsOf(manager, "renewal")).toEqual([
                `${OWNER}/500/active`,
                `${OWNER}/501/active`,
            ]);
        });

        it("registers no renewal while the wallet has no live renewal watch", async () => {
            const { wallet: managed, manager, provider } = await managedWallet();
            const executor = new ExecutorManagerImpl(provider, managed);
            await executor.registerBoarding(params, trusted);
            await executor.registerBoarding(changed, trusted);

            expect(provider.registerDelegation.mock.calls.map(([id]) => id)).toEqual([
                ids.boarding,
                ids.boarding,
            ]);
            // the companions stay local: the wallet renews what they receive itself
            expect(await rowsOf(manager, "renewal")).toEqual([
                `${OWNER}/500/local`,
                `${OWNER}/501/local`,
            ]);
        });

        it("pairs renewal with a key's boarding watch while another key's renewal is live", async () => {
            const { wallet: managed, provider } = await managedWallet();
            await watchExecutorContracts(
                managed,
                {
                    batchCosignerPubkey: vectors.batchCosignerPubkey,
                    operatorPubkey: vectors.operatorPubkey,
                    emulatorPubkey: vectors.emulatorPubkey,
                },
                params,
                { template: "renewal", status: "active", expiresAt: 0 },
                `tr(${heldKeys[0]})`,
            );

            await new ExecutorManagerImpl(provider, managed).registerBoarding(params, trusted);

            expect(renewalCalls(provider)).toEqual([`${OWNER}/${FEE}`]);
        });

        it("keeps the boarding watch when the renewal paired with it fails", async () => {
            const fail: string[] = [];
            const { manager, executor } = await renewingWallet(fail);
            fail.push(ids.renewal);
            const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

            const registration = await executor.registerBoarding(changed, trusted);
            expect(registration.params.maxFee).toBe(changed.maxFee);
            expect(await rowsOf(manager, "boarding")).toContain(`${OWNER}/501/active`);
            expect(await rowsOf(manager, "renewal")).toContain(`${OWNER}/501/local`);
            expect(warn).toHaveBeenCalled();
            warn.mockRestore();

            // registerRenewal retries it
            fail.length = 0;
            await executor.registerRenewal(params, trusted);
            expect(await rowsOf(manager, "renewal")).toContain(`${OWNER}/501/active`);
        });

        it("registers renewal for each live boarding watch under its own params", async () => {
            const { wallet: managed, manager, provider } = await managedWallet();
            const executor = new ExecutorManagerImpl(provider, managed);
            await executor.registerBoarding(params, trusted);
            await holdBoardingWatch(managed, `tr(${heldKeys[0]})`);
            provider.registerDelegation.mockClear();

            await executor.registerRenewal(changed, trusted);
            const calls = renewalCalls(provider);
            // the displayed key under the options first, then the watches' own params
            expect(calls[0]).toBe(`${OWNER}/${CHANGED_FEE}`);
            expect(calls.slice(1).sort()).toEqual([`${HELD[0]}/${FEE}`, `${OWNER}/${FEE}`].sort());
            expect(await rowsOf(manager, "renewal")).toEqual(
                [`${OWNER}/500/active`, `${OWNER}/501/active`, `${HELD[0]}/500/active`].sort(),
            );
        });

        it("registers a renewal contract once, however many boarding watches pay into it", async () => {
            const { wallet: managed, provider } = await managedWallet();
            const executor = new ExecutorManagerImpl(provider, managed);
            await executor.registerBoarding(params, trusted);
            // only the boarding exit delay differs: the renewal contract is the same
            await executor.registerBoarding(
                { ...params, boardingExitDelay: params.boardingExitDelay + 1 },
                trusted,
            );
            provider.registerDelegation.mockClear();

            await executor.registerRenewal(params, trusted);
            expect(renewalCalls(provider)).toEqual([`${OWNER}/${FEE}`]);
        });
    });

    it("skips a boarding watch under another emulator key, warning with its key", async () => {
        const { wallet: managed, manager, provider } = await managedWallet();
        // its coins sit in a contract the Executor's current emulator key does not derive
        await holdBoardingWatch(managed, `tr(${heldKeys[0]})`, {
            keys: { emulatorPubkey: vectors.batchCosignerPubkey },
        });
        await holdBoardingWatch(managed, `tr(${heldKeys[1]})`);
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

        await expect(
            new ExecutorManagerImpl(provider, managed).registerRenewal(params, trusted),
        ).resolves.toBeDefined();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(heldKeys[0]));
        warn.mockRestore();

        // the other key was registered; the old contract was not
        expect(provider.registerDelegation.mock.calls.map(([, v]) => v.owner)).toEqual([
            vectors.owner,
            `02${heldKeys[1]}`,
        ]);
        expect(await rowsOf(manager, "renewal")).not.toContain(`${HELD[0]}/500/active`);
    });

    it("skips a boarding watch whose window is past the VTXO expiry, warning with its key", async () => {
        const { wallet: managed, provider } = await managedWallet();
        const operator = await managed.getOperatorInfo();
        managed.getOperatorInfo.mockResolvedValue({ ...operator, vtxoTreeExpiry: 172800n });
        // registered when the operator's expiry was longer
        await holdBoardingWatch(managed, `tr(${heldKeys[0]})`, {
            params: { ...params, renewalWindow: 172800 },
        });
        await holdBoardingWatch(managed, `tr(${heldKeys[1]})`);
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

        await expect(
            new ExecutorManagerImpl(provider, managed).registerRenewal(params, trusted),
        ).resolves.toBeDefined();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(heldKeys[0]));
        warn.mockRestore();

        expect(provider.registerDelegation.mock.calls.map(([, v]) => v.owner)).toEqual([
            vectors.owner,
            `02${heldKeys[1]}`,
        ]);
    });

    it("refuses a window below 180s before asking the Executor to register, and accepts 180s", async () => {
        for (const renewalWindow of [0, 179]) {
            const { wallet: managed, provider } = await managedWallet();
            const executor = new ExecutorManagerImpl(provider, managed);
            for (const register of [executor.registerBoarding, executor.registerRenewal]) {
                await expect(
                    register.call(executor, { ...params, renewalWindow }, trusted),
                ).rejects.toThrow(`renewalWindow ${renewalWindow}s must be at least 180s`);
            }
            expect(provider.registerDelegation).not.toHaveBeenCalled();
        }
        const { wallet: managed, provider } = await managedWallet();
        const executor = new ExecutorManagerImpl(provider, managed);
        const floor = { ...params, renewalWindow: 180 };
        await expect(executor.registerBoarding(floor, trusted)).resolves.toBeDefined();
        await expect(executor.registerRenewal(floor, trusted)).resolves.toBeDefined();
    });

    it("skips a boarding watch whose window is below 180s, warning with its key", async () => {
        const { wallet: managed, manager, provider } = await managedWallet();
        // registered by a release that took any window
        await holdBoardingWatch(managed, `tr(${heldKeys[0]})`, {
            params: { ...params, renewalWindow: 179 },
        });
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

        await new ExecutorManagerImpl(provider, managed).registerRenewal(params, trusted);

        expect(warn).toHaveBeenCalledWith(
            expect.stringContaining(
                `${heldKeys[0]}: its watch's renewalWindow 179s must be at least`,
            ),
        );
        warn.mockRestore();
        // no live renewal watch (its sibling row is "local"), so the wallet renews that key's coins itself
        expect(provider.registerDelegation.mock.calls.map(([, v]) => v.owner)).toEqual([
            vectors.owner,
        ]);
        expect(await rowsOf(manager, "renewal")).toEqual([
            `${OWNER}/500/active`,
            `${HELD[0]}/500/local`,
        ]);
    });

    it("reads the Executor and the operator once, however many keys it registers", async () => {
        const { wallet: managed, provider } = await managedWallet();
        // the x-only key of 4G, a third held key
        const held = [
            ...heldKeys,
            "e493dbf1c10d80f3581e4904930b1404cc6c13900ee0758474fa94abe8c4cd13",
        ];
        for (const key of held) await holdBoardingWatch(managed, `tr(${key})`);

        await new ExecutorManagerImpl(provider, managed).registerRenewal(params, trusted);
        // the displayed key and each held one cost a registration; the reads are shared
        expect(provider.registerDelegation).toHaveBeenCalledTimes(held.length + 1);
        expect(provider.getInfo).toHaveBeenCalledOnce();
        // one live read; the others take the stored snapshot
        expect(managed.getOperatorInfo.mock.calls.filter((c: unknown[]) => c.length > 0)).toEqual([
            [{ requireLive: true }],
        ]);
    });

    it("throws at once when the displayed key fails, trying no other", async () => {
        const { wallet: managed, provider } = await managedWallet([vectors.owner]);
        await holdBoardingWatch(managed, `tr(${heldKeys[0]})`);

        await expect(
            new ExecutorManagerImpl(provider, managed).registerRenewal(params, trusted),
        ).rejects.toThrow("Executor unavailable");
        expect(provider.registerDelegation).toHaveBeenCalledOnce();
    });

    it("activates the renewal row when renewal is registered after boarding", async () => {
        const { wallet: managed, manager, provider } = await managedWallet();
        const executor = new ExecutorManagerImpl(provider, managed);
        await executor.registerBoarding(params, trusted);
        const statuses = new Map(
            (await manager.getContracts({ type: ["executor"] })).map((c) => [
                c.params.template,
                c.metadata?.delegationStatus,
            ]),
        );
        expect(statuses.get("renewal")).toBe("local");
        expect(statuses.get("boarding")).toBe("active");

        await executor.registerRenewal(params, trusted);
        const [renewal] = (await manager.getContracts({ type: ["executor"] })).filter(
            (c) => c.params.template === "renewal",
        );
        expect(renewal.metadata?.delegationStatus).toBe("active");
    });

    it("does not demote the active renewal row when boarding is registered after renewal", async () => {
        const { wallet: managed, manager, provider } = await managedWallet();
        const executor = new ExecutorManagerImpl(provider, managed);
        await executor.registerRenewal(params, trusted);
        await executor.registerBoarding(params, trusted);
        const [renewal] = (await manager.getContracts({ type: ["executor"] })).filter(
            (c) => c.params.template === "renewal",
        );
        expect(renewal.metadata?.delegationStatus).toBe("active");
    });

    it("registers the displayed boarding key first, then every held live boarding key", async () => {
        const { wallet: managed, manager, provider } = await managedWallet();
        await holdBoardingWatch(managed, `tr(${heldKeys[0]})`);
        await holdBoardingWatch(managed, `tr(${heldKeys[1]})`);

        const first = await new ExecutorManagerImpl(provider, managed).registerRenewal(
            params,
            trusted,
        );
        // the displayed key is the identity's: no rotated receive row
        expect(first.variables.owner).toBe(vectors.owner);
        const owners = provider.registerDelegation.mock.calls.map(([, v]) => v.owner);
        expect(owners[0]).toBe(vectors.owner);
        // every held key was registered; same-timestamp rows have no stable order
        expect(new Set(owners.slice(1))).toEqual(new Set(heldKeys.map((k) => `02${k}`)));
        // each held key's renewal row went live
        const statuses = new Map(
            (await manager.getContracts({ type: ["executor"] }))
                .filter((c) => c.params.template === "renewal")
                .map((c) => [c.params.owner, c.metadata?.delegationStatus]),
        );
        expect(statuses.get(`02${heldKeys[0]}`)).toBe("active");
        expect(statuses.get(`02${heldKeys[1]}`)).toBe("active");
    });

    it("throws only after trying every key, naming the keys that failed", async () => {
        const { wallet: managed, provider } = await managedWallet([`02${heldKeys[0]}`]);
        await holdBoardingWatch(managed, `tr(${heldKeys[0]})`);
        await holdBoardingWatch(managed, `tr(${heldKeys[1]})`);

        const pending = new ExecutorManagerImpl(provider, managed).registerRenewal(params, trusted);
        await expect(pending).rejects.toThrow(
            `executor renewal registration failed for the keys ${heldKeys[0]}`,
        );
        // the second key was still tried and registered; same-timestamp rows have no stable order
        const owners = provider.registerDelegation.mock.calls.map(([, v]) => v.owner);
        expect(owners[0]).toBe(vectors.owner);
        expect(new Set(owners.slice(1))).toEqual(new Set(heldKeys.map((k) => `02${k}`)));
    });

    describe("refreshWatches", () => {
        type Answer = "active" | "expired" | "missing";
        /** What the Executor says of the boarding (onchain) and renewal (offchain) watches. */
        const answer = (
            provider: ReturnType<typeof derivingProvider>,
            { boarding = "active", renewal = "active" }: { boarding?: Answer; renewal?: Answer },
        ) =>
            provider.getDelegation.mockImplementation(async (address: string) => {
                const status = address.startsWith("tark") ? renewal : boarding;
                if (status === "missing") {
                    throw new ExecutorRequestError("delegation not found", 404);
                }
                return { delegation: { status }, coins: [] };
            });

        it("asks about each live watch at its own address, and leaves the held ones", async () => {
            const { executor, provider } = await renewingWallet();
            answer(provider, {});

            await executor.refreshWatches();

            expect(provider.getDelegation.mock.calls.map(([address]) => address).sort()).toEqual(
                [vectors.boarding.address, vectors.renewal.address].sort(),
            );
            expect(provider.registerDelegation).not.toHaveBeenCalled();
        });

        it("registers an expired watch again under its own params, at the same address", async () => {
            const { executor, provider, manager } = await renewingWallet();
            answer(provider, { boarding: "expired" });

            await executor.refreshWatches();

            expect(provider.registerDelegation).toHaveBeenCalledOnce();
            expect(provider.registerDelegation).toHaveBeenCalledWith(
                ids.boarding,
                vectors.boarding.variables,
                { expiresAt: undefined, signal: expect.any(AbortSignal) },
            );
            expect(await rowsOf(manager, "boarding")).toEqual([`${OWNER}/500/active`]);
        });

        it("keeps the newer params first when it registers an older watch again", async () => {
            const { executor, provider, manager } = await renewingWallet();
            await new Promise((r) => setTimeout(r, 5));
            await executor.registerBoarding(changed, trusted);
            const liveFees = async () =>
                (await delegatedContracts(identity, (f) => manager.getContracts(f), "boarding"))
                    .filter((w) => w.live)
                    .map((w) => w.contract.params.maxFee);
            const order = [`${changed.maxFee}`, `${params.maxFee}`];
            expect(await liveFees()).toEqual(order);
            // the older watch, never funded, lapsed on the Executor
            provider.getDelegation.mockImplementation(async (address: string) => ({
                delegation: { status: address === vectors.boarding.address ? "expired" : "active" },
                coins: [],
            }));
            provider.registerDelegation.mockClear();
            await new Promise((r) => setTimeout(r, 5));

            await executor.refreshWatches();

            expect(provider.registerDelegation).toHaveBeenCalledOnce();
            expect(provider.registerDelegation.mock.calls[0][1]).toEqual(
                vectors.boarding.variables,
            );
            expect(await liveFees()).toEqual(order);
        });

        it("registers a renewal watch again too", async () => {
            const { executor, provider } = await renewingWallet();
            answer(provider, { renewal: "expired" });

            await executor.refreshWatches();

            expect(provider.registerDelegation).toHaveBeenCalledOnce();
            expect(provider.registerDelegation.mock.calls[0][0]).toBe(ids.renewal);
        });

        it("registers a watch the Executor does not know again", async () => {
            const { executor, provider } = await renewingWallet();
            answer(provider, { boarding: "missing" });

            await executor.refreshWatches();

            expect(provider.registerDelegation).toHaveBeenCalledOnce();
            expect(provider.registerDelegation.mock.calls[0][0]).toBe(ids.boarding);
        });

        it("leaves a watch alone when the Executor cannot say whether it holds it", async () => {
            const { executor, provider, manager } = await renewingWallet();
            provider.getDelegation.mockRejectedValueOnce(new ExecutorRequestError("busy", 503));
            provider.getDelegation.mockRejectedValueOnce(new Error("offline"));
            const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

            await expect(executor.refreshWatches()).resolves.toBeUndefined();

            expect(warn).toHaveBeenCalledTimes(2);
            warn.mockRestore();
            expect(provider.registerDelegation).not.toHaveBeenCalled();
            expect(await rowsOf(manager, "boarding")).toEqual([`${OWNER}/500/active`]);
        });

        it("stops advertising a watch it cannot register again, and keeps to the others", async () => {
            const fail: string[] = [];
            const { executor, provider, manager } = await renewingWallet(fail);
            fail.push(ids.boarding);
            answer(provider, { boarding: "expired", renewal: "expired" });
            const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

            await expect(executor.refreshWatches()).resolves.toBeUndefined();

            expect(warn).toHaveBeenCalledOnce();
            warn.mockRestore();
            expect(await rowsOf(manager, "boarding")).toEqual([`${OWNER}/500/expired`]);
            expect(await rowsOf(manager, "renewal")).toEqual([`${OWNER}/500/active`]);

            // no longer live, so no longer asked about
            provider.getDelegation.mockClear();
            answer(provider, { renewal: "active" });
            await executor.refreshWatches();
            expect(provider.getDelegation.mock.calls.map(([address]) => address)).toEqual([
                vectors.renewal.address,
            ]);
        });

        it("does not revive a watch under another emulator key than the Executor's", async () => {
            const { wallet: managed, manager, provider } = await managedWallet();
            await holdBoardingWatch(managed, `tr(${heldKeys[0]})`, {
                keys: { emulatorPubkey: vectors.batchCosignerPubkey },
            });
            answer(provider, { boarding: "expired" });
            const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

            await new ExecutorManagerImpl(provider, managed).refreshWatches();

            warn.mockRestore();
            expect(provider.registerDelegation).not.toHaveBeenCalled();
            expect(await rowsOf(manager, "boarding")).toEqual([`${HELD[0]}/500/expired`]);
        });

        it("leaves the watches of another operator alone", async () => {
            const { wallet: managed, provider } = await managedWallet();
            // as after a signer rotation: the row commits to the previous operator's key
            await holdBoardingWatch(managed, `tr(${heldKeys[0]})`, {
                keys: { operatorPubkey: vectors.batchCosignerPubkey },
            });
            answer(provider, { boarding: "expired" });

            await new ExecutorManagerImpl(provider, managed).refreshWatches();

            expect(provider.getDelegation).not.toHaveBeenCalled();
            expect(provider.registerDelegation).not.toHaveBeenCalled();
        });

        it("revives the latest other key's lapsed watch, and ends an older key's", async () => {
            const { wallet: managed, manager, provider } = await managedWallet();
            await holdBoardingWatch(managed, `tr(${heldKeys[0]})`);
            await new Promise((r) => setTimeout(r, 5));
            await holdBoardingWatch(managed, `tr(${heldKeys[1]})`);
            answer(provider, { boarding: "expired" });

            await new ExecutorManagerImpl(provider, managed).refreshWatches();

            expect(provider.registerDelegation.mock.calls.map(([, v]) => v.owner)).toEqual([
                `02${heldKeys[1]}`,
            ]);
            expect(await rowsOf(manager, "boarding")).toEqual(
                [`${HELD[0]}/500/expired`, `${HELD[1]}/500/active`].sort(),
            );
        });

        it("writes only through write, and stops between watches once stopped", async () => {
            const { executor, provider, manager } = await renewingWallet();
            answer(provider, { boarding: "expired", renewal: "expired" });
            let stop = false;
            const write = vi.fn((task: () => Promise<void>) => {
                stop = true;
                return task();
            });

            await executor.refreshWatches({ write, stopped: () => stop });

            expect(write).toHaveBeenCalledOnce();
            expect(provider.getDelegation).toHaveBeenCalledOnce();
            expect(provider.registerDelegation).not.toHaveBeenCalled();
            expect(await rowsOf(manager, "boarding")).toEqual([`${OWNER}/500/active`]);
        });
    });
});

describe("ExecutorManagerImpl.defaultTemplates", () => {
    const listed = (...names: ("renewal" | "boarding")[]) =>
        names.map((n) => ({ id: DEFAULT_TEMPLATE_IDS[n], status: "active" }));

    it("returns the default ids when the service lists them active", async () => {
        const provider = makeProvider();
        provider.listTemplates.mockResolvedValue(listed("boarding", "renewal"));
        await expect(new ExecutorManagerImpl(provider, wallet).defaultTemplates()).resolves.toEqual(
            DEFAULT_TEMPLATE_IDS,
        );
    });

    it("refuses a service that does not list one of them", async () => {
        const provider = makeProvider();
        provider.listTemplates.mockResolvedValue(listed("boarding"));
        await expect(new ExecutorManagerImpl(provider, wallet).defaultTemplates()).rejects.toThrow(
            `renewal ${DEFAULT_TEMPLATE_IDS.renewal}`,
        );
    });
});

describe("ExecutorManagerImpl.supportsCollabExit", () => {
    it("asks again after a no, and not after a yes", async () => {
        const provider = makeProvider();
        const listed = (status: string) => [{ id: COLLAB_EXIT_TEMPLATE_ID, status }];
        provider.listTemplates
            .mockResolvedValueOnce(listed("disabled"))
            .mockResolvedValue(listed("active"));
        const manager = new ExecutorManagerImpl(provider, wallet);
        expect(await manager.supportsCollabExit()).toBe(false);
        expect(await manager.supportsCollabExit()).toBe(true);
        expect(await manager.supportsCollabExit()).toBe(true);
        expect(provider.listTemplates).toHaveBeenCalledTimes(2);
        expect(provider.listTemplates).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) });
    });

    it("asks again once a yes is older than the TTL", async () => {
        vi.useFakeTimers();
        try {
            const provider = makeProvider();
            provider.listTemplates.mockResolvedValue([
                { id: COLLAB_EXIT_TEMPLATE_ID, status: "active" },
            ]);
            const manager = new ExecutorManagerImpl(provider, wallet);
            expect(await manager.supportsCollabExit()).toBe(true);
            vi.advanceTimersByTime(COLLAB_EXIT_SUPPORT_TTL_MS - 1);
            expect(await manager.supportsCollabExit()).toBe(true);
            expect(provider.listTemplates).toHaveBeenCalledTimes(1);
            vi.advanceTimersByTime(1);
            expect(await manager.supportsCollabExit()).toBe(true);
            expect(provider.listTemplates).toHaveBeenCalledTimes(2);
        } finally {
            vi.useRealTimers();
        }
    });

    it("forgets a yes when a registration fails, so the next call asks again", async () => {
        const provider = makeProvider({ inputs: [] });
        provider.listTemplates.mockResolvedValue([
            { id: COLLAB_EXIT_TEMPLATE_ID, status: "active" },
        ]);
        provider.registerDelegation.mockRejectedValueOnce(new Error("executor down"));
        const manager = new ExecutorManagerImpl(provider, wallet);
        expect(await manager.supportsCollabExit()).toBe(true);
        await expect(
            manager.registerCollabExit("bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080", {
                maxFee: 1000,
            }),
        ).rejects.toThrow("executor down");
        provider.listTemplates.mockRejectedValueOnce(new Error("executor down"));
        await expect(manager.supportsCollabExit()).rejects.toThrow("executor down");
        expect(provider.listTemplates).toHaveBeenCalledTimes(2);
    });
});

describe("watchExecutorContracts", () => {
    it("registers the wallet's renewal and boarding contracts, which then hold its virtual outputs", async () => {
        const indexerProvider = createMockIndexerProvider();
        const delegated = createMockVtxo({ script: vectors.renewal.pkScript, value: 4321 });
        indexerProvider.getVtxos = vi
            .fn()
            .mockImplementation(async ({ scripts }: { scripts?: string[] }) => ({
                vtxos: scripts?.includes(vectors.renewal.pkScript) ? [delegated] : [],
            }));
        const manager = await ContractManager.create({
            indexerProvider,
            contractRepository: new InMemoryContractRepository(),
            walletRepository: new InMemoryWalletRepository(),
        });
        const operatorXOnly = hex.decode(vectors.operatorPubkey).subarray(1);
        const restored = {
            identity,
            getAddress: async () =>
                new ArkAddress(operatorXOnly, new Uint8Array(32).fill(1), "tark").encode(),
            getContractManager: async () => manager,
        } as unknown as Parameters<typeof watchExecutorContracts>[0];
        const keys = {
            batchCosignerPubkey: vectors.batchCosignerPubkey,
            operatorPubkey: vectors.operatorPubkey,
            emulatorPubkey: vectors.emulatorPubkey,
        };

        try {
            const contracts = await watchExecutorContracts(restored, keys, params);
            expect(contracts.map((c) => c.script)).toEqual([
                vectors.renewal.pkScript,
                vectors.boarding.pkScript,
            ]);
            expect(contracts[0].address).toBe(vectors.renewal.address);
            // a restore cannot tell a companion from a registered watch: it claims neither
            expect(contracts.map((c) => c.metadata?.delegationStatus)).toEqual([
                undefined,
                undefined,
            ]);
            await expect(watchExecutorContracts(restored, keys, params)).resolves.toHaveLength(2);
            const { boardingExitDelay: _, ...renewalOnly } = params;
            await expect(watchExecutorContracts(restored, keys, renewalOnly)).resolves.toHaveLength(
                1,
            );

            const held = await manager.getContractsWithVtxos({ script: vectors.renewal.pkScript });
            expect(held[0].vtxos.map((v) => v.value)).toEqual([4321]);
        } finally {
            await manager.dispose();
        }
    });
});

describe("ExecutorManagerImpl.registerCollabExit", () => {
    const destination = "bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080";
    const pkScript = "5120647ad92253fd1010d064557238c82898ba2dbe9bf47e02c39dfb58b369cdc578";
    const address = new ArkAddress(
        hex.decode(vectors.operatorPubkey).subarray(1),
        hex.decode(pkScript).subarray(2),
        "tark",
    ).encode();
    const variables = {
        owner: vectors.owner,
        exit_delay: "010040",
        dest_version: "",
        dest_program: "751e76e8199196d454941c45d1b3a323f1433bd6",
        dest_script: "0014751e76e8199196d454941c45d1b3a323f1433bd6",
        max_fee: "e803",
    };
    const input = { name: "funds", onchain: false, script: pkScript, address };

    beforeEach(() => contractManager.createContract.mockClear());

    it("registers the address the executor derives and persists it as an arkade contract", async () => {
        const provider = makeProvider({ inputs: [input] });
        const registration = await new ExecutorManagerImpl(provider, wallet).registerCollabExit(
            destination,
            { maxFee: 1000 },
        );
        expect(registration).toMatchObject({ address, templateId: COLLAB_EXIT_TEMPLATE_ID });
        expect(provider.registerDelegation).toHaveBeenCalledWith(
            COLLAB_EXIT_TEMPLATE_ID,
            variables,
            { signal: expect.any(AbortSignal) },
        );
        expect(contractManager.createContract).toHaveBeenCalledWith(
            expect.objectContaining({ type: "arkade", script: pkScript, address }),
        );
        const [[row]] = contractManager.createContract.mock.calls as unknown as [
            [{ params: Record<string, string> }],
        ];
        expect(hex.encode(ArkadeContractHandler.createScript(row.params).pkScript)).toBe(pkScript);
    });

    describe("a contract the wallet already holds", () => {
        const held = (watch: "watched" | "retained", metadata: Record<string, unknown> = {}) =>
            vi.mocked(contractManager.createContract).mockImplementationOnce(
                async (c: { script: string; metadata?: Record<string, unknown> }) =>
                    ({
                        ...c,
                        state: "active",
                        watch,
                        createdAt: 1_000,
                        // createContract returns an existing row untouched
                        metadata: { [COLLAB_EXIT_DESTINATION_KEY]: destination, ...metadata },
                    }) as never,
            );

        beforeEach(() => {
            contractManager.updateContract.mockClear();
            contractManager.setContractWatchState.mockClear();
        });

        it("watches a retired row again, and stamps the registration, before returning the address", async () => {
            held("retained", { [COLLAB_EXIT_RECOVERY_KEY]: { "aa:0": "tx" } });
            const provider = makeProvider({ inputs: [input] });
            const before = Date.now();

            const registration = await new ExecutorManagerImpl(provider, wallet).registerCollabExit(
                destination,
                { maxFee: 1000 },
            );

            expect(registration.address).toBe(address);
            expect(contractManager.setContractWatchState).toHaveBeenCalledWith(pkScript, "watched");
            const [[script, { metadata }]] = contractManager.updateContract.mock.calls as any;
            expect(script).toBe(pkScript);
            // merged with what the row holds, not replacing it
            expect(metadata[COLLAB_EXIT_RECOVERY_KEY]).toEqual({ "aa:0": "tx" });
            expect(metadata[COLLAB_EXIT_DESTINATION_KEY]).toBe(destination);
            expect(metadata[COLLAB_EXIT_REGISTERED_KEY]).toBeGreaterThanOrEqual(before);
        });

        it("leaves the watch state of a watched row alone, and still stamps it", async () => {
            held("watched");
            await new ExecutorManagerImpl(
                makeProvider({ inputs: [input] }),
                wallet,
            ).registerCollabExit(destination, { maxFee: 1000 });
            expect(contractManager.setContractWatchState).not.toHaveBeenCalled();
            expect(contractManager.updateContract).toHaveBeenCalledOnce();
        });

        it("writes nothing when the executor refuses", async () => {
            const provider = makeProvider({ inputs: [input], status: "cancelled" });
            await expect(
                new ExecutorManagerImpl(provider, wallet).registerCollabExit(destination, {
                    maxFee: 1000,
                }),
            ).rejects.toThrow("is cancelled");
            expect(contractManager.setContractWatchState).not.toHaveBeenCalled();
            expect(contractManager.updateContract).not.toHaveBeenCalled();
        });

        it("takes turns: two registrations of one destination never write at once", async () => {
            let open = 0;
            let overlapped = false;
            contractManager.updateContract.mockImplementation(async () => {
                overlapped ||= ++open > 1;
                await new Promise((resolve) => setTimeout(resolve, 10));
                open--;
            });
            const manager = new ExecutorManagerImpl(makeProvider({ inputs: [input] }), wallet);
            await Promise.all([
                manager.registerCollabExit(destination, { maxFee: 1000 }),
                manager.registerCollabExit(destination, { maxFee: 1000 }),
            ]);
            expect(contractManager.updateContract).toHaveBeenCalledTimes(2);
            expect(overlapped).toBe(false);
            contractManager.updateContract.mockReset();
        });
    });

    it("persists nothing when the executor derives another address", async () => {
        const provider = makeProvider({ inputs: [{ ...input, address: "tark1qother" }] });
        await expect(
            new ExecutorManagerImpl(provider, wallet).registerCollabExit(destination, {
                maxFee: 1000,
            }),
        ).rejects.toThrow("executor derived a different address");
        expect(contractManager.createContract).not.toHaveBeenCalled();
    });

    it("persists nothing when the executor's delegation is not active", async () => {
        const provider = makeProvider({ inputs: [input], status: "cancelled" });
        await expect(
            new ExecutorManagerImpl(provider, wallet).registerCollabExit(destination, {
                maxFee: 1000,
            }),
        ).rejects.toThrow("is cancelled");
        expect(contractManager.createContract).not.toHaveBeenCalled();
    });

    it("refuses a destination on another network before asking the executor", async () => {
        const provider = makeProvider({ inputs: [input] });
        await expect(
            new ExecutorManagerImpl(provider, wallet).registerCollabExit(
                "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
                { maxFee: 1000 },
            ),
        ).rejects.toThrow();
        expect(provider.registerDelegation).not.toHaveBeenCalled();
    });
});

describe("collabExitOutcome", () => {
    const coin = { txid: "ff".repeat(32), vout: 1 };
    const outpoint = `${coin.txid}:${coin.vout}`;
    const marked = (marks: Record<string, CollabExitRecoveryMark>) => ({
        metadata: { [COLLAB_EXIT_RECOVERY_KEY]: marks },
    });

    it.each([
        ["an unspent coin", {}, {}, { status: "pending" }],
        [
            "a coin spent offchain",
            { arkTxId: "txBACK" },
            {},
            { status: "returned", txid: "txBACK" },
        ],
        [
            "a coin spent offchain, whatever the row records",
            { arkTxId: "txBACK" },
            marked({ [outpoint]: "txOTHER" }),
            { status: "returned", txid: "txBACK" },
        ],
        [
            "a coin the wallet recovered in the batch it recorded",
            { settledBy: "txBATCH" },
            marked({ [outpoint]: "txBATCH" }),
            { status: "returned", txid: "txBATCH" },
        ],
        [
            "a batch spend of a coin the row does not list",
            { settledBy: "txBATCH" },
            {},
            { status: "exited", txid: "txBATCH" },
        ],
        [
            "a batch spend where the row lists only other coins",
            { settledBy: "txBATCH" },
            marked({ "aa:0": "txBATCH" }),
            { status: "exited", txid: "txBATCH" },
        ],
        [
            "a batch spend of a coin the row lists under another txid",
            { settledBy: "txBATCH" },
            marked({ [outpoint]: "txOTHER" }),
            { status: "pending" },
        ],
        [
            "a batch spend of a coin the row lists before its recovery ended",
            { settledBy: "txBATCH" },
            marked({ [outpoint]: { attempt: "proof" } }),
            { status: "pending" },
        ],
    ])("reads %s", (_, spent, contract, expected) => {
        expect(collabExitOutcome({ ...coin, ...spent }, contract)).toEqual(expected);
    });
});

describe("collabExitMark", () => {
    it("does not list an attempt over a recorded commitment", () => {
        expect(collabExitMark.begin("attempt", "proof")("txBATCH")).toBe("txBATCH");
    });
});

describe("ExecutorManagerImpl.collabExitStatus", () => {
    const pkScript = "5120647ad92253fd1010d064557238c82898ba2dbe9bf47e02c39dfb58b369cdc578";
    const address = new ArkAddress(
        hex.decode(vectors.operatorPubkey).subarray(1),
        hex.decode(pkScript).subarray(2),
        "tark",
    ).encode();
    const row = (metadata: Record<string, unknown>, vtxos: object[]) => ({
        contract: { script: pkScript, metadata },
        vtxos,
    });
    const exit = { collabExitDestination: "bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080" };
    const coin = (txid: string, extra: object = {}) => ({
        txid,
        vout: 0,
        script: pkScript,
        ...extra,
    });
    // a status that ends before its second read leaves that row queued
    afterEach(() => void contractManager.getContracts.mockReset());

    /** `marks` is the record on the row as read after the coins. */
    const statusOf = (
        rows: ReturnType<typeof row>[],
        fundingTxid: string,
        marks?: Record<string, CollabExitRecoveryMark>,
    ) => {
        contractManager.getStoredContractsWithVtxos.mockResolvedValueOnce(rows);
        contractManager.getContracts.mockResolvedValueOnce(
            rows.map(({ contract }) => ({
                ...contract,
                metadata: { ...contract.metadata, [COLLAB_EXIT_RECOVERY_KEY]: marks },
            })),
        );
        return new ExecutorManagerImpl({} as never, wallet).collabExitStatus(address, fundingTxid);
    };

    it("reads the coin the payment funded from the stored row", async () => {
        const rows = [row(exit, [coin("aa"), coin("bb", { settledBy: "txBATCH" })])];
        expect(await statusOf(rows, "bb")).toEqual({ status: "exited", txid: "txBATCH" });
        expect(contractManager.getStoredContractsWithVtxos).toHaveBeenLastCalledWith({
            script: pkScript,
        });
    });

    it.each([
        ["a recorded batch", "txBATCH", { status: "returned", txid: "txBATCH" }],
        ["a settle still in progress", { attempt: "proof" }, { status: "pending" }],
    ])("takes the record from a row read after the coins: %s", async (_, mark, expected) => {
        // the first read has the coin spent and the row not yet marked
        const rows = [row(exit, [coin("bb", { settledBy: "txBATCH" })])];
        expect(await statusOf(rows, "bb", { "bb:0": mark })).toEqual(expected);
        expect(contractManager.getContracts).toHaveBeenLastCalledWith({ script: pkScript });
    });

    it("does not settle one payment with another's exit, though they share the contract", async () => {
        const rows = [row(exit, [coin("aa"), coin("bb", { settledBy: "txBATCH" })])];
        expect(await statusOf(rows, "aa")).toEqual({ status: "pending" });
    });

    it("says pending for a coin that is not synced yet", async () => {
        expect(await statusOf([row(exit, [])], "aa")).toEqual({ status: "pending" });
    });

    it("throws for an address that is not a collab-exit contract of the wallet", async () => {
        await expect(statusOf([], "aa")).rejects.toThrow("no collab exit contract");
        await expect(statusOf([row({}, [coin("aa")])], "aa")).rejects.toThrow(
            "no collab exit contract",
        );
    });
});

// the variables of the vectors: 512 s and 1024 s in BIP 68, a day, 500 sats
const params = {
    exitDelay: 0x400001,
    renewalWindow: 86400,
    maxFee: 500,
    boardingExitDelay: 0x400002,
};

const compressedKey = hex.decode(
    "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
);
const ownerKey = hex.decode("c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5");

function makeInfo() {
    return {
        version: "test",
        network: "regtest",
        batchCosignerPubkey: hex.encode(compressedKey),
        operatorPubkey: hex.encode(compressedKey),
        emulatorPubkey: hex.encode(compressedKey),
    };
}

const template = { id: "tpl-1", status: "active" };
const artifact = { id: "art-1", document: '{"name":"Renew"}' };
const templateDetails = {
    ...template,
    document: '{"version":1}',
    artifactIds: ["art-1"],
    params: [{ name: "owner", type: "pubkey" }],
    type: "virtual",
};

const respond = (body: unknown, status = 200) =>
    mockFetch.mockResolvedValueOnce({
        ok: status >= 200 && status < 300,
        status,
        json: () => Promise.resolve(body),
        text: () => Promise.resolve(typeof body === "string" ? body : JSON.stringify(body)),
    });

const BOARDING_ID = ids.boarding;
const onchainAddressOf = (pkScript: string) =>
    Address(networks.regtest).encode(OutScript.decode(hex.decode(pkScript)));
const identity = {
    compressedPublicKey: async () => hex.decode(vectors.owner),
    xOnlyPublicKey: async () => hex.decode(vectors.owner).subarray(1),
};
const contractManager = {
    // no rotated boarding row: the identity's key is displayed
    getContracts: vi.fn(async (): Promise<unknown[]> => []),
    createContract: vi.fn(async (c: { script: string; metadata?: Record<string, unknown> }) => ({
        ...c,
        state: "active",
        createdAt: 0,
    })),
    updateContract: vi.fn(),
    setContractWatchState: vi.fn(),
    getStoredContractsWithVtxos: vi.fn(async (): Promise<unknown[]> => []),
};
const wallet = {
    identity,
    // any Arkade address of the vectors' operator
    getAddress: async () => vectors.renewal.address,
    getContractManager: async () => contractManager,
    // the vectors' delays: 512 s and 1024 s
    getOperatorInfo: vi.fn(async () => ({
        version: "v0.9.27",
        network: "regtest",
        unilateralExitDelay: 512n,
        boardingExitDelay: 1024n,
    })),
} as any;

const boardingInput = {
    name: "board",
    onchain: true,
    script: vectors.boarding.pkScript,
    address: vectors.boarding.address,
};

function makeProvider(overrides: Record<string, unknown> = {}) {
    return {
        getInfo: vi.fn().mockResolvedValue({
            ...makeInfo(),
            batchCosignerPubkey: vectors.batchCosignerPubkey,
            operatorPubkey: vectors.operatorPubkey,
            emulatorPubkey: vectors.emulatorPubkey,
        }),
        registerDelegation: vi.fn().mockResolvedValue({
            id: 2,
            inputs: [boardingInput],
            status: "active",
            templateId: BOARDING_ID,
            variables: vectors.boarding.variables,
            ...overrides,
        }),
        getDelegation: vi.fn(),
        listTemplates: vi.fn(),
    };
}
