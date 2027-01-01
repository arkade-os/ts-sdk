/**
 * Offline Lightning receives: what `accept()` hands the Executor, what it records, and what the
 * drive resends. The claim itself is built by the SDK against the covenant the solver double
 * funds, so a template that derived another script would show up here as no claim at all.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hex } from "@scure/base";
import {
    ExecutorRequestError,
    UNIFIED_CLAIM_TEMPLATE_ID,
    UNIFIED_ONCHAIN_CLAIM_TEMPLATE_ID,
    UNIFIED_ONCHAIN_CLAIM_V2_TEMPLATE_ID,
    type ExecutorDelegation,
    type ExecutorInfo,
    type ExecutorProvider,
    type ExecutorTemplate,
} from "@arkade-os/sdk";
import { createSwapClient, type SwapClient } from "../../src/client/client";
import { createSwapDrive } from "../../src/client/drive";
import { offlineClaimExecutor, type ExecutorClaim } from "../../src/client/offlineClaim";
import { swapOf, type CorridorSwapRecord } from "../../src/client/record";
import {
    InMemoryAssetSwapRepository,
    collectSwapRecords,
    type AssetSwapRepository,
} from "../../src/repository";
import {
    BITCOIN_PAYOUT_ADDRESS,
    BOARDING_ADDRESS,
    EMULATOR_PUBKEY_HEX,
    OPERATOR_PUBKEY,
    acceptWallet,
    clockAt,
    compressed,
    feedServing,
    regtestEsplora,
    lightningCard,
    onchainCard,
    onchainSendAnswer,
    solverFor,
    solverTransport,
    stubFeeEstimate,
    type AcceptWallet,
} from "./fixtures";
import {
    BEFORE,
    RECEIVE_LOCKUP,
    addressOf,
    corridorRecord,
    fakeContracts,
    fakeCorridors,
    fakeIndexer,
    fakeOperator,
    fakeWallet,
    memoryRepository,
} from "./driveFixtures";

const NOW = 1_700_000_000;
const CLOCK = clockAt(NOW);

const delegationFor = (
    templateId: string,
    variables: Record<string, string>,
    script: string,
): ExecutorDelegation => ({
    id: 7,
    inputs: [{ name: "lockup", onchain: false, script, address: "tark1lockup" }],
    status: "active",
    templateId,
    variables,
});

const INFO: ExecutorInfo = {
    version: "0.0.7",
    network: "regtest",
    operatorPubkey: `02${hex.encode(OPERATOR_PUBKEY)}`,
    batchCosignerPubkey: compressed(12),
    sealingPubkey: compressed(11),
};
const TEMPLATES: ExecutorTemplate[] = [{ id: UNIFIED_CLAIM_TEMPLATE_ID, status: "active" }];

/** An Executor that answers off the stored record, so every registration also proves the
 * variables were durable before they were sent. */
const fakeExecutor = (repository: AssetSwapRepository) => {
    const registrations: { templateId: string; variables: Record<string, string> }[] = [];
    const answer = async (
        templateId: string,
        variables: Record<string, string>,
    ): Promise<ExecutorDelegation> => {
        const records = (await collectSwapRecords(repository)) as CorridorSwapRecord[];
        const record = records.find(
            (r) =>
                (r.profile.executorClaim as ExecutorClaim | undefined)?.variables.preimage ===
                variables.preimage,
        );
        if (!record) throw new Error("registered before the record held the variables");
        const claim = record.profile.executorClaim as ExecutorClaim;
        return delegationFor(templateId, variables, claim.script ?? record.lockupPkScript);
    };
    const provider = {
        getInfo: vi.fn(async () => INFO),
        listTemplates: vi.fn(async () => TEMPLATES),
        registerDelegation: vi.fn(async (templateId: string, variables: Record<string, string>) => {
            registrations.push({ templateId, variables });
            return answer(templateId, variables);
        }),
    };
    return { provider, registrations, answer };
};

const clientOn = (
    wallet: AcceptWallet,
    repository: AssetSwapRepository,
    provider?: unknown,
): SwapClient =>
    createSwapClient({
        wallet: wallet.wallet,
        repository,
        discovery: { snapshot: [lightningCard] },
        emulatorPubkey: EMULATOR_PUBKEY_HEX,
        transportFor: () => solverTransport(solverFor(CLOCK)),
        fetchImpl: feedServing().fetch,
        ...(provider === undefined
            ? {}
            : {
                  corridors: {
                      lightning: { executor: { provider: provider as ExecutorProvider } },
                  },
              }),
    });

const setup = async () => {
    const wallet = await acceptWallet();
    const repository = new InMemoryAssetSwapRepository();
    const executor = fakeExecutor(repository);
    const client = clientOn(wallet, repository, executor.provider);
    return { wallet, repository, executor, client };
};

const quoteReceive = (client: SwapClient) =>
    client.quote({ via: "lightning", amount: 5_000n, amountOn: "give" });
const acceptReceive = async (client: SwapClient) => client.accept(await quoteReceive(client));

const claimOf = async (repository: AssetSwapRepository, id: string) => {
    const record = (await repository.getSwapRecord(id.slice("rfq:".length))) as CorridorSwapRecord;
    return record.profile.executorClaim as ExecutorClaim | undefined;
};

/** A restart: its `ready` includes a pass over every live record. */
const restart = async (
    wallet: AcceptWallet,
    repository: AssetSwapRepository,
    provider: unknown,
): Promise<void> => {
    const client = clientOn(wallet, repository, provider);
    await client.ready;
    await client[Symbol.asyncDispose]();
};

const offWarnings = (warn: { mock: { calls: unknown[][] } }) =>
    warn.mock.calls.filter(([message]) => String(message).includes("offline Lightning claims"));

beforeEach(() => {
    stubFeeEstimate();
    vi.useFakeTimers();
    vi.setSystemTime(NOW * 1000);
});
afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe("accept() with an Executor", () => {
    it("registers once, after the variables are durable, and says so on the swap", async () => {
        const { client, repository, executor } = await setup();
        const swap = await acceptReceive(client);

        expect(swap.offlineClaim).toBe("executor");
        expect(executor.registrations).toHaveLength(1);
        const [{ templateId, variables }] = executor.registrations;
        expect(templateId).toBe(UNIFIED_CLAIM_TEMPLATE_ID);
        // no `expiresAt`: the delegation ends with its coin
        expect(executor.provider.registerDelegation).toHaveBeenCalledWith(templateId, variables, {
            signal: expect.any(AbortSignal),
        });
        expect(await claimOf(repository, swap.id)).toEqual({
            templateId,
            variables,
            delegationId: 7,
        });
        expect((await client.swaps())[0]?.offlineClaim).toBe("executor");
        await client[Symbol.asyncDispose]();
    });

    it("asks nothing and claims nothing without one", async () => {
        const wallet = await acceptWallet();
        const repository = new InMemoryAssetSwapRepository();
        const client = clientOn(wallet, repository);
        const swap = await acceptReceive(client);

        expect(swap).not.toHaveProperty("offlineClaim");
        expect(await claimOf(repository, swap.id)).toBeUndefined();
        await client[Symbol.asyncDispose]();
    });

    it.each([
        [
            "the Executor is down",
            { getInfo: async () => Promise.reject(new ExecutorRequestError("down")) },
        ],
        ["it has no sealing key", { getInfo: async () => ({ ...INFO, sealingPubkey: undefined }) }],
        ["the template is not listed", { listTemplates: async () => [] }],
        [
            "the template is not active",
            { listTemplates: async () => [{ ...TEMPLATES[0], status: "disabled" }] },
        ],
        [
            "it runs on another operator key",
            { getInfo: async () => ({ ...INFO, operatorPubkey: compressed(13) }) },
        ],
    ])("accepts online-only, warning once, when %s", async (_, over) => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const { wallet, repository, executor } = await setup();
        const provider = { ...executor.provider, ...over };
        const client = clientOn(wallet, repository, provider);

        for (const swap of [await acceptReceive(client), await acceptReceive(client)]) {
            expect(swap).not.toHaveProperty("offlineClaim");
            expect(await claimOf(repository, swap.id)).toBeUndefined();
        }
        expect(executor.registrations).toHaveLength(0);
        expect(offWarnings(warn)).toHaveLength(1);
        await client[Symbol.asyncDispose]();
    });

    it("believes a failed probe for 60 s, then asks again", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const { client, executor } = await setup();
        executor.provider.getInfo.mockRejectedValueOnce(new ExecutorRequestError("down"));

        await acceptReceive(client);
        vi.setSystemTime(NOW * 1000 + 59_000);
        expect((await acceptReceive(client)).offlineClaim).toBeUndefined();
        expect(executor.provider.getInfo).toHaveBeenCalledTimes(1);

        vi.setSystemTime(NOW * 1000 + 61_000);
        expect((await acceptReceive(client)).offlineClaim).toBe("executor");
        expect(executor.provider.getInfo).toHaveBeenCalledTimes(2);
        await client[Symbol.asyncDispose]();
    });

    it("waits one 5 s budget on a slow probe and a hanging registration together", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const { client, repository, executor } = await setup();
        let probed!: () => void;
        const probing = new Promise<void>((resolve) => {
            probed = resolve;
        });
        executor.provider.getInfo.mockImplementation(() => {
            probed();
            return new Promise((resolve) => setTimeout(() => resolve(INFO), 4_000));
        });
        executor.provider.registerDelegation.mockImplementation(() => new Promise(() => {}));
        const quote = await quoteReceive(client);

        let answered = false;
        const accepted = client.accept(quote).finally(() => {
            answered = true;
        });
        await probing;
        await vi.advanceTimersByTimeAsync(4_999);
        expect(answered).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(answered).toBe(true);

        const swap = await accepted;
        expect(swap.offlineClaim).toBeUndefined();
        expect(await claimOf(repository, swap.id)).not.toHaveProperty("refused");
        const disposed = client[Symbol.asyncDispose]();
        await vi.advanceTimersByTimeAsync(5_000);
        await disposed;
    });

    it("leaves registering to the drive after a registration goes unanswered", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const { client, repository, executor } = await setup();
        let hanging = true;
        let asked!: () => void;
        const asking = new Promise<void>((resolve) => {
            asked = resolve;
        });
        executor.provider.registerDelegation.mockImplementation((templateId, variables) => {
            asked();
            return hanging ? new Promise(() => {}) : executor.answer(templateId, variables);
        });
        const first = client.accept(await quoteReceive(client));
        await asking;
        await vi.advanceTimersByTimeAsync(5_000);
        await first;

        // no timer advances here, so an accept that waited on the Executor would never return
        const second = await acceptReceive(client);
        expect(second.offlineClaim).toBeUndefined();
        expect(await claimOf(repository, second.id)).toHaveProperty("variables");

        hanging = false;
        // ends the drive's hanging resend of the first, which the second's is queued behind
        await vi.advanceTimersByTimeAsync(5_000);
        await vi.waitFor(async () =>
            expect(await claimOf(repository, second.id)).toMatchObject({ delegationId: 7 }),
        );
        // that answer ends it: accept registers by itself again
        expect((await acceptReceive(client)).offlineClaim).toBe("executor");
        await client[Symbol.asyncDispose]();
    });

    it("registers at accept again 60 s after an unanswered registration", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const { client, executor } = await setup();
        executor.provider.registerDelegation.mockRejectedValue(
            new ExecutorRequestError("unreachable"),
        );
        await acceptReceive(client);
        // accept's own attempt, then the drive's resend, which now backs off
        await vi.waitFor(() =>
            expect(executor.provider.registerDelegation).toHaveBeenCalledTimes(2),
        );

        executor.provider.registerDelegation.mockImplementation(executor.answer);
        vi.setSystemTime(Date.now() + 60_000);
        expect((await acceptReceive(client)).offlineClaim).toBe("executor");
        await client[Symbol.asyncDispose]();
    });

    it("does not count a budget spent before asking against the Executor", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const { client, repository, executor } = await setup();
        const insert = repository.createSwapRecordIfAbsent.bind(repository);
        vi.spyOn(repository, "createSwapRecordIfAbsent").mockImplementationOnce(async (record) => {
            await vi.advanceTimersByTimeAsync(5_000);
            return insert(record);
        });

        const swap = await acceptReceive(client);
        await vi.waitFor(async () =>
            expect(await claimOf(repository, swap.id)).toMatchObject({ delegationId: 7 }),
        );
        // the drive's, with a budget of its own
        expect(executor.provider.registerDelegation).toHaveBeenCalledTimes(1);
        expect(offWarnings(warn)).toHaveLength(0);
        await client[Symbol.asyncDispose]();
    });

    it.each([
        ["its keys no longer fit a lockup", { ...INFO, operatorPubkey: compressed(13) }, false],
        ["it refuses a claim", INFO, true],
    ])("probes again after %s", async (_, first, refuses) => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const { client, executor } = await setup();
        executor.provider.getInfo.mockResolvedValueOnce(first);
        if (refuses) {
            executor.provider.registerDelegation.mockRejectedValueOnce(
                new ExecutorRequestError("wrong sealing key", 400),
            );
        }
        expect((await acceptReceive(client)).offlineClaim).toBeUndefined();

        expect((await acceptReceive(client)).offlineClaim).toBe("executor");
        expect(executor.provider.getInfo).toHaveBeenCalledTimes(2);
        await client[Symbol.asyncDispose]();
    });

    it.each([
        ["a 400", () => Promise.reject(new ExecutorRequestError("bad variables", 400))],
        ["a 404", () => Promise.reject(new ExecutorRequestError("no template", 404))],
        [
            "a delegation watching another script",
            async () => delegationFor(UNIFIED_CLAIM_TEMPLATE_ID, {}, "5120"),
        ],
    ])("never retries after %s", async (_, answer) => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const { wallet, client, repository, executor } = await setup();
        executor.provider.registerDelegation.mockImplementation(answer);

        const swap = await acceptReceive(client);
        expect(swap.offlineClaim).toBeUndefined();
        expect(await claimOf(repository, swap.id)).toMatchObject({ refused: true });
        await client[Symbol.asyncDispose]();
        await restart(wallet, repository, executor.provider);
        expect(executor.provider.registerDelegation).toHaveBeenCalledTimes(1);
    });

    it.each([
        ["no answer", new ExecutorRequestError("unreachable")],
        ["a 503", new ExecutorRequestError("unavailable", 503)],
        ["a 429", new ExecutorRequestError("slow down", 429)],
        ["a 408", new ExecutorRequestError("timeout", 408)],
    ])("resends the stored variables on the drive's next pass after %s", async (_, failure) => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const { client, repository, executor } = await setup();
        executor.provider.registerDelegation.mockImplementationOnce(
            async (templateId, variables) => {
                executor.registrations.push({ templateId, variables });
                throw failure;
            },
        );

        const swap = await acceptReceive(client);
        expect(swap.offlineClaim).toBeUndefined();
        await vi.waitFor(async () =>
            expect((await client.swaps())[0]?.offlineClaim).toBe("executor"),
        );

        expect(executor.registrations).toHaveLength(2);
        expect(JSON.stringify(executor.registrations[1])).toBe(
            JSON.stringify(executor.registrations[0]),
        );
        expect(await claimOf(repository, swap.id)).toMatchObject({ delegationId: 7 });
        await client[Symbol.asyncDispose]();
    });
});

describe("accept() with an Executor on a Bitcoin withdrawal", () => {
    const TEMPLATES_BOTH: ExecutorTemplate[] = [
        ...TEMPLATES,
        { id: UNIFIED_ONCHAIN_CLAIM_TEMPLATE_ID, status: "active" },
    ];
    const withdrawal = async (
        minConfirmations = 1,
        templates = TEMPLATES_BOTH,
        to = BITCOIN_PAYOUT_ADDRESS,
        onchainHtlcVersion?: "unified-htlc-v1",
        serves?: readonly string[],
    ) => {
        let depth = minConfirmations;
        const wallet = await acceptWallet();
        const repository = new InMemoryAssetSwapRepository();
        const executor = fakeExecutor(repository);
        executor.provider.listTemplates = vi.fn(async () => templates);
        const client = createSwapClient({
            wallet: wallet.wallet,
            repository,
            discovery: { snapshot: [lightningCard, onchainCard] },
            emulatorPubkey: EMULATOR_PUBKEY_HEX,
            policy: { rfq: { onchainHtlcVersion } },
            transportFor: () =>
                solverTransport((payload) =>
                    onchainSendAnswer(payload, CLOCK, {
                        serves,
                        profile: { min_confirmations: depth },
                    }),
                ),
            fetchImpl: feedServing().fetch,
            corridors: {
                onchain: {
                    chain: regtestEsplora,
                    executor: { provider: executor.provider as unknown as ExecutorProvider },
                },
            },
        });
        const quoteNow = () => client.quote({ to, amount: 90_000n, amountOn: "take" });
        const quote = await quoteNow();
        const setDepth = (next: number) => {
            depth = next;
        };
        return { wallet, repository, executor, client, quote, quoteNow, setDepth };
    };
    const bitcoinWarnings = (warn: { mock: { calls: unknown[][] } }) =>
        warn.mock.calls.filter(([message]) => String(message).includes("offline Bitcoin claims"));

    it.each([
        [BITCOIN_PAYOUT_ADDRESS, UNIFIED_ONCHAIN_CLAIM_TEMPLATE_ID, "unified-htlc-v1", undefined],
        [BITCOIN_PAYOUT_ADDRESS, UNIFIED_ONCHAIN_CLAIM_TEMPLATE_ID, undefined, ["unified-htlc-v1"]],
        [BITCOIN_PAYOUT_ADDRESS, UNIFIED_ONCHAIN_CLAIM_V2_TEMPLATE_ID, undefined, undefined],
        [BOARDING_ADDRESS, UNIFIED_ONCHAIN_CLAIM_V2_TEMPLATE_ID, undefined, undefined],
    ] as const)(
        "registers the claim for %s with template %s (pin %s, solver %j)",
        async (to, expected, version, serves) => {
            const { wallet, repository, executor, client, quote } = await withdrawal(
                1,
                [{ id: expected, status: "active" }],
                to,
                version,
                serves,
            );
            const preparation = client.preparationOf(quote.id) as {
                htlc: { pkScript: Uint8Array };
            };
            const swap = await client.accept(quote);

            expect(wallet.sent).toHaveLength(1);
            expect(swap.offlineClaim).toBe("executor");
            expect(executor.registrations).toHaveLength(1);
            const [{ templateId, variables }] = executor.registrations;
            expect(templateId).toBe(expected);
            expect(await claimOf(repository, swap.id)).toEqual({
                templateId,
                variables,
                script: hex.encode(preparation.htlc.pkScript),
                delegationId: 7,
            });
            await client[Symbol.asyncDispose]();
        },
    );

    it.each([
        ["the quote asks for two confirmations", 2, TEMPLATES_BOTH, BITCOIN_PAYOUT_ADDRESS],
        ["the Executor lists no onchain claim template", 1, TEMPLATES, BITCOIN_PAYOUT_ADDRESS],
        ["only v1 is active for a v2 payout", 1, TEMPLATES_BOTH, BOARDING_ADDRESS],
    ])("funds and claims online, warning once, when %s", async (_, depth, templates, to) => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const { wallet, repository, executor, client, quote } = await withdrawal(
            depth,
            templates,
            to,
        );
        const swap = await client.accept(quote);

        expect(wallet.sent).toHaveLength(1);
        expect(swap).not.toHaveProperty("offlineClaim");
        expect(await claimOf(repository, swap.id)).toBeUndefined();
        expect(executor.registrations).toHaveLength(0);
        expect(bitcoinWarnings(warn)).toHaveLength(1);
        await client[Symbol.asyncDispose]();
    });

    it("still warns of a failing Executor after skipping a deeper quote", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const { client, quote, quoteNow, setDepth } = await withdrawal(2, TEMPLATES);
        await client.accept(quote);
        setDepth(1);
        await client.accept(await quoteNow());

        expect(bitcoinWarnings(warn).map(([message]) => String(message))).toEqual([
            expect.stringContaining("skip a swap"),
            expect.stringContaining("are off"),
        ]);
        await client[Symbol.asyncDispose]();
    });
});

describe("the drive's retry", () => {
    const CLAIM: ExecutorClaim = {
        templateId: UNIFIED_CLAIM_TEMPLATE_ID,
        variables: { preimage: "aa" },
    };
    const SCRIPT = hex.encode(RECEIVE_LOCKUP.pkScript);

    const receiveRecord = (over: Partial<CorridorSwapRecord> = {}): CorridorSwapRecord => {
        const record = corridorRecord({
            kind: "lightning_receive",
            lockupAddress: addressOf(RECEIVE_LOCKUP),
            lockupPkScript: SCRIPT,
            ...over,
        });
        return { ...record, profile: { ...record.profile, executorClaim: CLAIM } };
    };

    const driveOver = async (
        record: CorridorSwapRecord,
        register: () => Promise<ExecutorDelegation>,
        now: () => number = () => BEFORE,
    ) => {
        const repository = memoryRepository();
        await repository.saveSwapRecord(record);
        const contracts = fakeContracts([RECEIVE_LOCKUP]);
        // below the agreed amount, so the same pass moves the manager's state
        contracts.funded.push({ txid: "99".repeat(32), vout: 0, value: 1 });
        const indexer = fakeIndexer({ vtxos: [{ txid: "99".repeat(32), vout: 0, spentBy: "" }] });
        const registerDelegation = vi.fn(register);
        const drive = createSwapDrive({
            wallet: fakeWallet({ contracts }).wallet,
            repository,
            corridors: fakeCorridors({
                executor: offlineClaimExecutor({
                    registerDelegation,
                } as unknown as ExecutorProvider),
            }),
            network: async () => "regtest",
            operator: fakeOperator(),
            indexer,
            contracts,
            now,
            pollIntervalMs: 20,
        });
        await drive.ready;
        await drive.idle();
        return { drive, repository, indexer, registerDelegation };
    };

    beforeEach(() => {
        vi.useRealTimers();
    });

    it("keeps the delegation id through the save of a pass that moved the swap", async () => {
        const { drive, repository } = await driveOver(receiveRecord(), async () =>
            delegationFor(CLAIM.templateId, CLAIM.variables, SCRIPT),
        );

        const stored = (await repository.getSwapRecord("q1")) as CorridorSwapRecord;
        expect(stored.state).toBe("needs_counterparty");
        expect(stored.profile.executorClaim).toEqual({ ...CLAIM, delegationId: 7 });
        expect(drive.swap("q1")?.offlineClaim).toBe("executor");
        await drive.dispose();
    });

    it("backs off 5 minutes after a failed attempt", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        let now = BEFORE;
        const { drive, indexer, registerDelegation } = await driveOver(
            receiveRecord(),
            () => Promise.reject(new ExecutorRequestError("unreachable")),
            () => now,
        );
        const reads = indexer.vtxoCalls;
        await vi.waitFor(() => expect(indexer.vtxoCalls).toBeGreaterThan(reads + 2));
        expect(registerDelegation).toHaveBeenCalledTimes(1);

        now += 5 * 60;
        await vi.waitFor(() => expect(registerDelegation).toHaveBeenCalledTimes(2));
        await drive.dispose();
    });

    it("does not retry a swap that has ended", async () => {
        const { drive, registerDelegation } = await driveOver(
            receiveRecord({ state: "settled" }),
            async () => delegationFor(CLAIM.templateId, CLAIM.variables, SCRIPT),
        );
        expect(registerDelegation).not.toHaveBeenCalled();
        await drive.dispose();
    });
});

describe("Swap.offlineClaim", () => {
    it.each([
        ["not an object", "claim"],
        ["without variables", { templateId: "t", delegationId: 7 }],
        ["with a non-string variable", { templateId: "t", variables: { a: 1 }, delegationId: 7 }],
        ["with a non-numeric id", { templateId: "t", variables: {}, delegationId: "7" }],
    ])("reads a claim %s as none", (_, executorClaim) => {
        const record = corridorRecord({ kind: "lightning_receive" });
        const swap = swapOf({ ...record, profile: { executorClaim } }, "funding");
        expect(swap).not.toHaveProperty("offlineClaim");
    });
});
