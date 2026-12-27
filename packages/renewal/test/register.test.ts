import { RestExecutorProvider } from "@arkade-os/sdk";
import { hexToBytes } from "@noble/hashes/utils.js";
import { assert, describe, expect, it, vi } from "vitest";
import {
    type buildExecutorRenewalTemplate,
    type ExecutorRenewalConfig,
    ExecutorRenewalConflict,
    registerExecutorRenewals,
} from "../src";

const pubkey = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const operatorKey = hexToBytes(pubkey);
const artifactId = "aa".repeat(32);
const dormantTemplate = "bb".repeat(32);
const activeTemplate = "cc".repeat(32);
const script = "5120" + "dd".repeat(32);
const input = { address: "tark1subscription", script };
const artifact = {
    contractName: "Subscription",
    constructorInputs: [{ name: "subscriber", type: "int" }],
    functions: [{ leaves: [{ asm: [] }] }],
};
const contract = {
    address: input.address,
    pkScript: hexToBytes(script),
    args: { subscriber: 7n },
};
const watch = { artifact, contract, beforeExpirySeconds: 7200, packetTypes: [33, 34] };
const watches = {
    dormant: { ...watch, packetGuards: [{ type: 33, value: Uint8Array.of(0) }] },
    active: { ...watch, packetGuards: [{ type: 33, value: Uint8Array.of(1) }] },
};
const activeDelegation = { id: 102, templateId: activeTemplate, status: "active", inputs: [input] };
const network = "regtest";
type RenewalTemplate = ReturnType<typeof buildExecutorRenewalTemplate>;

function fakeExecutor() {
    const registry = {
        getInfo: vi.fn(async () => ({ network, operatorPubkey: "03" + pubkey })),
        registerArtifact: vi.fn(async (_document: object, _options?: { signal?: AbortSignal }) => ({
            id: artifactId,
        })),
        registerTemplate: vi.fn(async (document: object) => {
            const guard = (document as RenewalTemplate).packets.rules[0];
            const id =
                "data" in guard && guard.data?.includes("0x01") ? activeTemplate : dormantTemplate;
            return { id, status: "active" };
        }),
    };
    const executor = {
        getInfo: vi.fn(async () => ({ network, operatorPubkey: pubkey })),
        registerDelegation: vi.fn(
            async (
                templateId: string,
                _variables: Readonly<Record<string, string>>,
                _options?: { expiresAt?: number },
            ) => ({
                ...activeDelegation,
                id: templateId === activeTemplate ? 102 : 101,
                templateId,
            }),
        ),
    };
    return { registry, executor, network, operatorKey };
}

// The type check fails here if the SDK's provider stops fitting either endpoint.
new RestExecutorProvider("https://executor.example") satisfies ExecutorRenewalConfig["registry"] &
    ExecutorRenewalConfig["executor"];

describe("registerExecutorRenewals", () => {
    it("registers both states of a contract with one artifact and permanent delegations", async () => {
        const config = fakeExecutor();
        await expect(registerExecutorRenewals(config, watches)).resolves.toEqual({
            dormant: { id: 101, address: input.address, templateId: dormantTemplate },
            active: { id: 102, address: input.address, templateId: activeTemplate },
        });
        expect(config.registry.getInfo).toHaveBeenCalledTimes(1);
        expect(config.executor.getInfo).toHaveBeenCalledTimes(1);
        expect(config.registry.registerArtifact.mock.calls.map(([document]) => document)).toEqual([
            artifact,
        ]);
        const templates = config.registry.registerTemplate.mock.calls.map(
            ([document]) => document as RenewalTemplate,
        );
        expect(templates).toMatchObject(
            ["0x00", "0x01"].map((guard) => ({
                inputs: [
                    {
                        contract: {
                            definition: { artifact: artifactId },
                            arguments: { subscriber: 7 },
                        },
                    },
                ],
                packets: {
                    rules: [
                        { type: 33, action: "emit", data: expect.stringContaining(guard) },
                        { type: 34, action: "copy" },
                    ],
                },
                delegation: { schedule: { funds: { before_expiry_seconds: 7200 } } },
            })),
        );
        const permanent = expect.objectContaining({ expiresAt: 0 });
        expect(config.executor.registerDelegation.mock.calls).toEqual([
            [dormantTemplate, {}, permanent],
            [activeTemplate, {}, permanent],
        ]);
    });

    it.each([
        ["alone", undefined],
        ["next to the caller's signal", new AbortController().signal],
    ])("ends a stalled operator check after ten seconds, %s", async (_reason, signal) => {
        const config = { ...fakeExecutor(), signal };
        const deadline = new AbortController();
        const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
        let release!: () => void;
        config.registry.getInfo.mockImplementationOnce(async () => {
            await new Promise<void>((resolve) => {
                release = resolve;
            });
            return { network, operatorPubkey: pubkey };
        });
        try {
            const attempt = registerExecutorRenewals(config, watches);
            expect(timeout).toHaveBeenCalledWith(10_000);
            deadline.abort(new Error("endpoint timeout"));
            await expect(attempt).rejects.toThrow("endpoint timeout");
            release();
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(config.registry.registerArtifact).not.toHaveBeenCalled();
        } finally {
            timeout.mockRestore();
        }
        await expect(registerExecutorRenewals(config, watches)).resolves.toHaveProperty("active");
    });

    it("honors cancellation before connecting and stops a late write from starting more work", async () => {
        const controller = new AbortController();
        const config = { ...fakeExecutor(), signal: controller.signal };
        let finish!: (result: { id: string }) => void;
        config.registry.registerArtifact.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    finish = resolve;
                }),
        );
        const attempt = registerExecutorRenewals(config, watches);
        await vi.waitFor(() => expect(config.registry.registerArtifact).toHaveBeenCalledOnce());
        const [, options] = config.registry.registerArtifact.mock.calls[0];
        controller.abort(new Error("keeper stopped"));
        await expect(attempt).rejects.toThrow("keeper stopped");
        expect(options?.signal?.aborted).toBe(true);
        finish({ id: artifactId });
        await expect(registerExecutorRenewals(config, watches)).rejects.toThrow("keeper stopped");
        expect(config.registry.getInfo).toHaveBeenCalledOnce();
        expect(config.registry.registerTemplate).not.toHaveBeenCalled();
        expect(config.executor.registerDelegation).not.toHaveBeenCalled();
    });

    it("checks a provider shared by the registry and Executor only once", async () => {
        const config = fakeExecutor();
        const provider = { ...config.executor, ...config.registry };
        provider.getInfo.mockResolvedValue({ network, operatorPubkey: "02" + pubkey });
        await registerExecutorRenewals(
            { ...config, registry: provider, executor: provider },
            watches,
        );
        expect(provider.getInfo).toHaveBeenCalledTimes(1);
        expect(config.executor.getInfo).not.toHaveBeenCalled();
    });

    it("needs a network and an x-only operator key before it asks an endpoint", async () => {
        const config = fakeExecutor();
        for (const change of [{ network: "" }, { operatorKey: Uint8Array.of(2, ...operatorKey) }])
            await expect(
                registerExecutorRenewals({ ...config, ...change }, watches),
            ).rejects.toThrow("Missing network or invalid operator key");
        expect(config.registry.getInfo).not.toHaveBeenCalled();
        expect(config.executor.getInfo).not.toHaveBeenCalled();
    });

    it.each([
        ["registry reports another network", "registry", "mutinynet", "02" + pubkey],
        ["Executor reports another operator", "executor", network, "02".repeat(32)],
        ["Executor reports an invalid key prefix", "executor", network, "04" + pubkey],
        ["registry reports a truncated operator", "registry", network, pubkey.slice(2)],
    ] as const)("stops before any writes when %s", async (_reason, provider, network, key) => {
        const config = fakeExecutor();
        config[provider].getInfo.mockResolvedValue({ network, operatorPubkey: key });
        await expect(registerExecutorRenewals(config, watches)).rejects.toThrow(
            "Executor network or operator mismatch",
        );
        expect(config.registry.registerArtifact).not.toHaveBeenCalled();
        expect(config.registry.registerTemplate).not.toHaveBeenCalled();
        expect(config.executor.registerDelegation).not.toHaveBeenCalled();
    });

    it("stops before registering a template when the registry returns an invalid artifact ID", async () => {
        const config = fakeExecutor();
        config.registry.registerArtifact.mockResolvedValueOnce({ id: "invalid" });
        await expect(registerExecutorRenewals(config, { active: watches.active })).rejects.toThrow(
            "Invalid Executor artifact ID",
        );
        expect(config.registry.registerTemplate).not.toHaveBeenCalled();
    });

    it.each([
        ["an inactive template", { id: activeTemplate, status: "inactive" }],
        ["an invalid template ID", { id: "invalid", status: "active" }],
    ])("stops before delegation when the registry returns %s", async (_reason, template) => {
        const config = fakeExecutor();
        config.registry.registerTemplate.mockResolvedValueOnce(template);
        await expect(registerExecutorRenewals(config, { active: watches.active })).rejects.toThrow(
            "Executor renewal template is unavailable",
        );
        expect(config.executor.registerDelegation).not.toHaveBeenCalled();
    });

    it.each([
        ["inactive", { status: "cancelled" }],
        ["for the wrong template", { templateId: dormantTemplate }],
        ["for the wrong address", { inputs: [{ ...input, address: "tark1other" }] }],
        ["for the wrong script", { inputs: [{ ...input, script: "5120" + pubkey }] }],
        ["missing its input", { inputs: [] }],
        ["watching multiple inputs", { inputs: [input, input] }],
        ["without an ID", { id: 0 }],
        ["using an unsafe ID", { id: Number.MAX_SAFE_INTEGER + 1 }],
    ])("rejects a delegation %s", async (_reason, fields) => {
        const config = fakeExecutor();
        config.executor.registerDelegation.mockResolvedValueOnce({
            ...activeDelegation,
            ...fields,
        });
        await expect(registerExecutorRenewals(config, { active: watches.active })).rejects.toThrow(
            "Executor returned a different renewal contract",
        );
        expect(config.executor.registerDelegation).toHaveBeenCalledTimes(1);
    });

    it("rejects an existing delegation that has an end date", async () => {
        const config = fakeExecutor();
        const existing = { ...activeDelegation, expiresAt: 1_800_000_000 };
        config.executor.registerDelegation.mockResolvedValueOnce(existing);
        await expect(registerExecutorRenewals(config, { active: watches.active })).rejects.toThrow(
            "Executor's existing renewal 102 ends at 1800000000",
        );
    });

    it("reports dated watches separately and keeps permanent IDs on either side", async () => {
        const config = fakeExecutor();
        const third = "ab".repeat(32);
        const expiresAt = 1_800_000_000;
        const existing = { ...activeDelegation, expiresAt };
        config.registry.registerTemplate
            .mockResolvedValueOnce({ id: dormantTemplate, status: "active" })
            .mockResolvedValueOnce({ id: activeTemplate, status: "active" })
            .mockResolvedValueOnce({ id: third, status: "active" });
        config.executor.registerDelegation
            .mockResolvedValueOnce({ ...activeDelegation, id: 101, templateId: dormantTemplate })
            .mockResolvedValueOnce(existing)
            .mockResolvedValueOnce({ ...activeDelegation, id: 103, templateId: third });
        const conflict = await registerExecutorRenewals(config, {
            ...watches,
            next: { ...watch, beforeExpirySeconds: 3600 },
        }).catch((error: unknown) => error);
        assert.instanceOf(conflict, ExecutorRenewalConflict);
        expect([...conflict.registered]).toEqual([
            ["dormant", { id: 101, templateId: dormantTemplate, address: input.address }],
            ["next", { id: 103, templateId: third, address: input.address }],
        ]);
        expect([...conflict.expiring]).toEqual([
            ["active", { id: 102, templateId: activeTemplate, address: input.address, expiresAt }],
        ]);
        expect(config.registry.registerArtifact).toHaveBeenCalledOnce();
    });

    it.each([-1, NaN, 0.5])("stops at an invalid end date %s", async (expiresAt) => {
        const config = fakeExecutor();
        const invalid = { ...activeDelegation, templateId: dormantTemplate, expiresAt };
        config.executor.registerDelegation.mockResolvedValueOnce(invalid);
        await expect(registerExecutorRenewals(config, watches)).rejects.toThrow(
            "Executor returned an invalid renewal end date",
        );
        expect(config.executor.registerDelegation).toHaveBeenCalledOnce();
    });

    it("keeps a dated watch and the cause when a later request fails", async () => {
        const config = fakeExecutor();
        const cause = new Error("Executor offline");
        const expiresAt = 1_800_000_000;
        const dated = { ...activeDelegation, expiresAt };
        config.executor.registerDelegation
            .mockResolvedValueOnce({ ...activeDelegation, id: 101, templateId: dormantTemplate })
            .mockResolvedValueOnce(dated)
            .mockRejectedValueOnce(cause);
        const result = await registerExecutorRenewals(config, {
            ...watches,
            next: watch,
            later: watch,
        }).catch((error: unknown) => error);

        assert.instanceOf(result, ExecutorRenewalConflict);
        expect(result.cause).toBe(cause);
        expect([...result.registered.keys()]).toEqual(["dormant"]);
        expect([...result.expiring]).toEqual([
            ["active", { id: 102, templateId: activeTemplate, address: input.address, expiresAt }],
        ]);
        expect(config.executor.registerDelegation).toHaveBeenCalledTimes(3);
    });

    it("keeps a permanent ID when the next delegation fails without a dated watch", async () => {
        const config = fakeExecutor();
        const cause = new Error("Executor offline");
        config.executor.registerDelegation
            .mockResolvedValueOnce({ ...activeDelegation, id: 101, templateId: dormantTemplate })
            .mockRejectedValueOnce(cause);
        const result = await registerExecutorRenewals(config, {
            ...watches,
            later: watch,
        }).catch((error: unknown) => error);

        assert.instanceOf(result, ExecutorRenewalConflict);
        expect(result.message).toBe("Executor renewal registration stopped early");
        expect(result.cause).toBe(cause);
        expect([...result.registered]).toEqual([
            ["dormant", { id: 101, templateId: dormantTemplate, address: input.address }],
        ]);
        expect(result.expiring.size).toBe(0);
        expect(config.executor.registerDelegation).toHaveBeenCalledTimes(2);
    });

    it("preserves the original error before any watch is confirmed", async () => {
        const config = fakeExecutor();
        const cause = new Error("registration stopped");
        config.executor.registerDelegation.mockRejectedValueOnce(cause);
        await expect(registerExecutorRenewals(config, watches)).rejects.toBe(cause);
        expect(config.executor.registerDelegation).toHaveBeenCalledOnce();
    });

    it("fails closed on a missing input in a one-element response", async () => {
        const config = fakeExecutor();
        config.executor.registerDelegation.mockResolvedValueOnce({
            ...activeDelegation,
            templateId: dormantTemplate,
            inputs: new Array<typeof input>(1),
        });
        await expect(registerExecutorRenewals(config, watches)).rejects.toThrow(
            "Executor returned a different renewal contract",
        );
        expect(config.executor.registerDelegation).toHaveBeenCalledOnce();
    });

    it("stops at a dated response for a different contract", async () => {
        const config = fakeExecutor();
        const wrong = {
            ...activeDelegation,
            templateId: dormantTemplate,
            expiresAt: 1_800_000_000,
            inputs: [],
        };
        config.executor.registerDelegation.mockResolvedValueOnce(wrong);
        await expect(registerExecutorRenewals(config, watches)).rejects.toThrow(
            "Executor returned a different renewal contract",
        );
        expect(config.executor.registerDelegation).toHaveBeenCalledOnce();
    });

    it.each([
        ["Executor", input.address, input.address.toUpperCase()],
        ["caller", input.address.toUpperCase(), input.address],
    ])("accepts an address that the %s wrote in upper case", async (_, address, returned) => {
        const config = fakeExecutor();
        config.executor.registerDelegation.mockResolvedValueOnce({
            ...activeDelegation,
            inputs: [{ address: returned, script: script.toUpperCase() }],
        });
        const active = { ...watches.active, contract: { ...contract, address } };
        const registered = await registerExecutorRenewals(config, { active });
        expect(registered.active.address).toBe(address);
    });
});
