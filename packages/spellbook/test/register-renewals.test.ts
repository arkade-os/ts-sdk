import { hexToBytes } from "@noble/hashes/utils.js";
import { describe, expect, it, vi } from "vitest";
import { type buildExecutorRenewalTemplate, registerExecutorRenewals } from "../src/renewal";

const pubkey = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const operatorKey = hexToBytes(pubkey);
const artifactId = "aa".repeat(32);
const dormantTemplate = "bb".repeat(32);
const activeTemplate = "cc".repeat(32);
const script = "5120" + "dd".repeat(32);
const input = { address: "tark1subscription", script };
const artifact = {
    contractName: "Subscription",
    constructorInputs: [{ name: "subscriber" }],
    functions: [{ leaves: [{ asm: [] }] }],
};
const contract = {
    address: input.address,
    pkScript: hexToBytes(script),
    args: { subscriber: 7n },
};
const watch = { artifact, contract, beforeExpirySeconds: 7200, packetTypes: [33, 34] };
const watches = {
    dormant: { ...watch, packetGuard: { type: 33, value: Uint8Array.of(0) } },
    active: { ...watch, packetGuard: { type: 33, value: Uint8Array.of(1) } },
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

describe("registerExecutorRenewals", () => {
    it("registers both subscription states with one artifact and preserves each proof guard", async () => {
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

        const templates = config.registry.registerTemplate.mock.calls;
        expect(templates).toHaveLength(2);
        const guards = templates.map(([raw]) => {
            const document = raw as RenewalTemplate;
            expect(document).toMatchObject({
                format: "template/v1",
                type: "proof",
                inputs: [
                    {
                        contract: {
                            definition: { artifact: artifactId },
                            arguments: { subscriber: 7 },
                        },
                        spend: { function: "renew", leaf: "renew" },
                    },
                ],
                fees: { max: 0 },
                delegation: { schedule: { funds: { before_expiry_seconds: 7200 } } },
            });
            expect(document.packets.rules).toEqual([
                { type: 33, action: "emit", from: "funds", data: expect.any(String) },
                { type: 34, action: "copy", from: "funds" },
            ]);
            return document.packets.rules[0].data?.match(/0x[01]{2}/)?.[0];
        });
        expect(guards.sort()).toEqual(["0x00", "0x01"]);
        expect(
            config.executor.registerDelegation.mock.calls
                .map(([id, variables, options]) => ({
                    id,
                    variables,
                    expiresAt: options?.expiresAt,
                }))
                .sort((a, b) => a.id.localeCompare(b.id)),
        ).toEqual([
            { id: dormantTemplate, variables: {}, expiresAt: 0 },
            { id: activeTemplate, variables: {}, expiresAt: 0 },
        ]);
    });

    it("bounds a stalled operator check even if its provider ignores cancellation", async () => {
        const config = fakeExecutor();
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

    it.each([
        {
            reason: "registry reports another network",
            provider: "registry",
            network: "mutinynet",
            key: "02" + pubkey,
        },
        {
            reason: "Executor reports another operator",
            provider: "executor",
            network,
            key: "02".repeat(32),
        },
        {
            reason: "Executor reports an invalid compressed prefix",
            provider: "executor",
            network,
            key: "04" + pubkey,
        },
        {
            reason: "registry reports a truncated operator",
            provider: "registry",
            network,
            key: pubkey.slice(2),
        },
    ] as const)("stops before any writes when $reason", async ({ provider, network, key }) => {
        const config = fakeExecutor();
        config[provider].getInfo.mockResolvedValue({ network, operatorPubkey: key });
        await expect(registerExecutorRenewals(config, watches)).rejects.toThrow();
        expect(config[provider].getInfo).toHaveBeenCalled();
        expect(config.registry.registerArtifact).not.toHaveBeenCalled();
        expect(config.registry.registerTemplate).not.toHaveBeenCalled();
        expect(config.executor.registerDelegation).not.toHaveBeenCalled();
    });

    it("stops before registering a template when the registry returns an invalid artifact ID", async () => {
        const config = fakeExecutor();
        config.registry.registerArtifact.mockResolvedValueOnce({ id: "invalid" });
        await expect(
            registerExecutorRenewals(config, { active: watches.active }),
        ).rejects.toThrow();
        expect(config.registry.registerTemplate).not.toHaveBeenCalled();
    });

    it.each([
        ["an inactive template", { id: activeTemplate, status: "inactive" }],
        ["an invalid template ID", { id: "invalid", status: "active" }],
    ])("stops before delegation when the registry returns %s", async (_reason, template) => {
        const config = fakeExecutor();
        config.registry.registerTemplate.mockResolvedValueOnce(template);
        await expect(
            registerExecutorRenewals(config, { active: watches.active }),
        ).rejects.toThrow();
        expect(config.executor.registerDelegation).not.toHaveBeenCalled();
    });

    it.each([
        ["inactive", { status: "cancelled" }],
        ["for the wrong template", { templateId: dormantTemplate }],
        ["for the wrong address", { inputs: [{ ...input, address: "tark1other" }] }],
        ["for the wrong script", { inputs: [{ ...input, script: "5120" + pubkey }] }],
        ["missing its input", { inputs: [] }],
        ["watching multiple inputs", { inputs: [input, input] }],
        ["using an unsafe ID", { id: Number.MAX_SAFE_INTEGER + 1 }],
    ])("rejects a delegation %s", async (_reason, fields) => {
        const config = fakeExecutor();
        config.executor.registerDelegation.mockResolvedValueOnce({
            ...activeDelegation,
            ...fields,
        });
        await expect(
            registerExecutorRenewals(config, { active: watches.active }),
        ).rejects.toThrow();
        expect(config.executor.registerDelegation).toHaveBeenCalledTimes(1);
    });
});
