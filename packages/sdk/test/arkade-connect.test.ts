import { afterEach, describe, expect, it, vi } from "vitest";
import { hex } from "@scure/base";
import {
    arkade,
    Arkade,
    ContractManager,
    CSVMultisigTapscript,
    DEFAULT_ARKADE_EMULATOR_URL,
    InMemoryContractRepository,
    InMemoryWalletRepository,
    ReadonlyWallet,
    RestOperatorProvider,
    RestEmulatorProvider,
    RestIndexerProvider,
    ElectrumOnchainProvider,
    Wallet,
    type OperatorInfo,
    type ContractEvent,
    type ContractEventCallback,
    type IContractManager,
} from "../src";
import { ReadonlySingleKey, SingleKey } from "../src/identity/singleKey";
import { defaultOnchainProvider } from "../src/providers/electrum";
import {
    createMockIndexerProvider,
    createMockVtxo,
    TEST_PUB_KEY,
    TEST_PUB_KEY_HEX,
    TEST_SERVER_PUB_KEY,
    TEST_SERVER_PUB_KEY_HEX,
} from "./contracts/helpers";

const privKeyHex = "ce66c68f8875c0c98a502c666303dc183a21600130013c06f9d1edf60207abf2";

const checkpointTapscript = hex.encode(
    CSVMultisigTapscript.encode({
        timelock: { type: "seconds", value: 86_016n },
        pubkeys: [TEST_SERVER_PUB_KEY],
    }).script,
);

function info(network = "bitcoin"): OperatorInfo {
    return {
        signerPubkey: "02" + TEST_SERVER_PUB_KEY_HEX,
        checkpointTapscript,
        network,
    } as OperatorInfo;
}

function multisigProgram() {
    return {
        version: 1,
        params: [
            { name: "server", type: "pubkey" },
            { name: "user", type: "pubkey" },
        ],
        functions: {
            cooperative: { tapscript: { signers: ["$user", "$server"] } },
        },
    } satisfies arkade.Program;
}

const identity = {
    async xOnlyPublicKey() {
        return TEST_PUB_KEY;
    },
} as any;

/** A manager double: captures the subscriber so tests can emit, and records calls. */
function fakeManager(opts: { onCreate?: (emit: (e: ContractEvent) => void) => void } = {}) {
    const callbacks = new Set<ContractEventCallback>();
    const emit = (e: ContractEvent) => callbacks.forEach((cb) => cb(e));
    const manager = {
        onContractEvent: vi.fn((cb: ContractEventCallback) => {
            callbacks.add(cb);
            return () => callbacks.delete(cb);
        }),
        createContract: vi.fn(async (params: any) => {
            opts.onCreate?.(emit);
            return { ...params, createdAt: 0, state: "active" };
        }),
        getContractsWithVtxos: vi.fn(async () => []),
        dispose: vi.fn(),
    };
    return { manager: manager as unknown as IContractManager, raw: manager, emit, callbacks };
}

function vtxoEvent(type: "vtxo_received" | "vtxo_spent", script: string): ContractEvent {
    return {
        type,
        contractScript: script,
        vtxos: [],
        contract: { script } as any,
        timestamp: 0,
    };
}

async function connectWith(contractManager?: IContractManager) {
    return arkade.Arkade.connect({
        arkade: { getInfo: async () => info("regtest") },
        identity,
        contractManager,
    });
}

afterEach(() => {
    vi.restoreAllMocks();
});

it("Arkade.connect checks the checkpoint key against an advertised forfeit key", async () => {
    const connect = (forfeitPubkey: string) =>
        arkade.Arkade.connect({
            arkade: { getInfo: async () => ({ ...info("regtest"), forfeitPubkey }) },
            identity,
        });
    await expect(connect("02" + TEST_SERVER_PUB_KEY_HEX)).resolves.toBeDefined();
    await expect(connect("02" + TEST_PUB_KEY_HEX)).rejects.toThrow(
        /does not match the advertised forfeitPubkey/,
    );
});

describe("resolveOperator", () => {
    it("keeps resolveArkadeService as a deprecated alias", () => {
        expect(arkade.resolveArkadeService).toBe(arkade.resolveOperator);
    });

    it("network arm: default server, mainnet Electrum and the default emulator", async () => {
        const getInfo = vi
            .spyOn(RestOperatorProvider.prototype, "getInfo")
            .mockResolvedValue(info());
        const r = await arkade.resolveOperator({ network: "bitcoin" });

        expect(getInfo).toHaveBeenCalledTimes(1);
        expect((r.arkProvider as RestOperatorProvider).serverUrl).toBe("https://arkade.computer");
        expect((r.indexerProvider as RestIndexerProvider).serverUrl).toBe(
            "https://arkade.computer",
        );
        expect(r.onchainProvider).toBe(defaultOnchainProvider("bitcoin"));
        expect(r.emulator).toBeInstanceOf(RestEmulatorProvider);
        expect((r.emulator as RestEmulatorProvider).serverUrl).toBe(DEFAULT_ARKADE_EMULATOR_URL);
        expect(r.info.network).toBe("bitcoin");
    });

    it.each([
        ["mutinynet", "https://mutinynet.arkade.sh", "https://emulator.mutinynet.arkade.sh"],
        ["signet", "https://signet.arkade.sh", undefined],
    ] as const)(
        "network arm on %s: its hosted operator, and its emulator where it has one",
        async (network, operatorUrl, emulatorUrl) => {
            vi.spyOn(RestOperatorProvider.prototype, "getInfo").mockResolvedValue(info(network));
            const r = await arkade.resolveOperator({ network });

            expect((r.arkProvider as RestOperatorProvider).serverUrl).toBe(operatorUrl);
            expect((r.indexerProvider as RestIndexerProvider).serverUrl).toBe(operatorUrl);
            expect((r.emulator as RestEmulatorProvider | undefined)?.serverUrl).toBe(emulatorUrl);
            expect(arkade.resolveOperatorUrl({ network })).toBe(operatorUrl);
        },
    );

    it("network arm without a hosted operator throws before asking any operator", async () => {
        const getInfo = vi
            .spyOn(RestOperatorProvider.prototype, "getInfo")
            .mockResolvedValue(info());
        await expect(arkade.resolveOperator({ network: "regtest" } as never)).rejects.toThrow(
            "No hosted operator for network 'regtest'",
        );
        expect(getInfo).not.toHaveBeenCalled();
    });

    it("network arm throws when the server reports another network", async () => {
        vi.spyOn(RestOperatorProvider.prototype, "getInfo").mockResolvedValue(info("mutinynet"));
        await expect(arkade.resolveOperator({ network: "bitcoin" })).rejects.toThrow(
            /network mismatch.*'bitcoin'.*'mutinynet'/,
        );
    });

    it("throws for an operator on a network with no default onchain provider", async () => {
        vi.spyOn(RestOperatorProvider.prototype, "getInfo").mockResolvedValue(info("testnet4"));
        await expect(
            arkade.resolveOperator({ operatorUrl: "http://localhost:7070" }),
        ).rejects.toThrow(
            "No default onchain provider for network 'testnet4': pass one explicitly",
        );
    });

    it("resolves a testnet operator to plain fields, reading Esplora", async () => {
        vi.spyOn(RestOperatorProvider.prototype, "getInfo").mockResolvedValue(info("testnet"));
        const r = await arkade.resolveOperator({ operatorUrl: "http://localhost:7070" });
        expect({ ...r }.onchainProvider).toBe(defaultOnchainProvider("testnet"));
    });

    it("server arm yields an emulator only with emulatorUrl", async () => {
        vi.spyOn(RestOperatorProvider.prototype, "getInfo").mockResolvedValue(info("regtest"));
        const bare = await arkade.resolveOperator({ operatorUrl: "http://localhost:7070" });
        expect(bare.emulator).toBeUndefined();
        expect((bare.indexerProvider as RestIndexerProvider).serverUrl).toBe(
            "http://localhost:7070",
        );

        const withEmu = await arkade.resolveOperator({
            operatorUrl: "http://localhost:7070",
            emulatorUrl: "http://localhost:7073",
        });
        expect((withEmu.emulator as RestEmulatorProvider).serverUrl).toBe("http://localhost:7073");
    });

    it("reuses a passed arkProvider and info (no second getInfo)", async () => {
        const getInfo = vi.fn(async () => info());
        const arkProvider = { getInfo } as any;
        const r = await arkade.resolveOperator(
            { network: "bitcoin" },
            { arkProvider, info: info() },
        );
        expect(getInfo).not.toHaveBeenCalled();
        expect(r.arkProvider).toBe(arkProvider);
    });
});

describe("Arkade.connect with service", () => {
    it("is exported from the package root", () => {
        expect(Arkade).toBe(arkade.Arkade);
    });

    it("network arm resolves the emulator, and new contracts use the operator's key", async () => {
        vi.spyOn(RestOperatorProvider.prototype, "getInfo").mockResolvedValue(info());
        const ark = await arkade.Arkade.connect({ service: { network: "bitcoin" } });
        expect((ark.emulator as RestEmulatorProvider).serverUrl).toBe(DEFAULT_ARKADE_EMULATOR_URL);
        expect(hex.encode(ark.emulatorKey)).toBe(info().signerPubkey);
        expect(ark.contractManager).toBeUndefined();
    });

    it("lets the operator cosign contracts on any key it advertises, not an override's", async () => {
        const deprecated = "02" + "22".repeat(32);
        vi.spyOn(RestOperatorProvider.prototype, "getInfo").mockResolvedValue({
            ...info(),
            deprecatedSigners: [{ pubkey: deprecated, cutoffDate: 0n }],
        });
        const ark = await arkade.Arkade.connect({ service: { network: "bitcoin" } });
        expect(ark.isOperatorKey(ark.emulatorKey)).toBe(true);
        expect(ark.isOperatorKey(hex.decode(deprecated))).toBe(true);

        const own = await arkade.Arkade.connect({
            service: { network: "bitcoin" },
            emulatorPubkey: "02" + TEST_PUB_KEY_HEX,
        });
        expect(own.isOperatorKey(own.emulatorKey)).toBe(false);
    });

    it("takes the caller's onchain provider over the default", async () => {
        vi.spyOn(RestOperatorProvider.prototype, "getInfo").mockResolvedValue(info("testnet"));
        const onchain = { getRawTransaction: vi.fn(), broadcastTransaction: vi.fn() };
        const ark = await arkade.Arkade.connect({
            service: { operatorUrl: "http://localhost:7070" },
            onchain,
        });
        expect(ark.onchain).toBe(onchain);
    });

    it("keeps an explicit emulatorPubkey without an emulator provider", async () => {
        const override = "02" + TEST_PUB_KEY_HEX;
        const ark = await arkade.Arkade.connect({
            arkade: { getInfo: async () => info("regtest") },
            emulatorPubkey: override,
        });
        expect(ark.emulator).toBeUndefined();
        expect(hex.encode(ark.emulatorKey!)).toBe(override);
    });

    it("storage builds and owns a manager, which dispose() stops", async () => {
        vi.spyOn(RestOperatorProvider.prototype, "getInfo").mockResolvedValue(info("regtest"));
        const { manager, raw } = fakeManager();
        const create = vi.spyOn(ContractManager, "create").mockResolvedValue(manager as any);
        const contractRepository = new InMemoryContractRepository();

        const ark = await arkade.Arkade.connect({
            service: { operatorUrl: "http://localhost:7070" },
            storage: { contractRepository },
        });

        expect(ark.contractManager).toBe(manager);
        const cfg = create.mock.calls[0][0];
        expect(cfg.contractRepository).toBe(contractRepository);
        expect(cfg.walletRepository).toBeInstanceOf(InMemoryWalletRepository);
        expect(cfg.indexerProvider).toBeInstanceOf(RestIndexerProvider);
        expect(cfg.chainTip).toBeTypeOf("function");

        const tip = vi
            .spyOn(ElectrumOnchainProvider.prototype, "getChainTip")
            .mockResolvedValue({ height: 900_000, time: 1_700_000_000, hash: "00" });
        await expect(cfg.chainTip!()).resolves.toEqual({ height: 900_000, time: 1_700_000_000 });
        expect(tip).toHaveBeenCalledTimes(1);

        ark.dispose();
        expect(raw.dispose).toHaveBeenCalledTimes(1);
    });

    it("dispose() leaves a caller-passed manager running", async () => {
        const { manager, raw } = fakeManager();
        const ark = await connectWith(manager);
        await ark.contract(multisigProgram()).on("vtxo_received", () => {});
        ark.dispose();
        expect(raw.dispose).not.toHaveBeenCalled();
    });

    it("storage together with contractManager throws", async () => {
        const { manager } = fakeManager();
        await expect(
            arkade.Arkade.connect({
                service: { network: "bitcoin" },
                storage: { contractRepository: new InMemoryContractRepository() },
                contractManager: manager,
            }),
        ).rejects.toThrow(/either `storage` or `contractManager`/);
    });
});

describe("ArkadeContract.on", () => {
    it("fans out by script and type", async () => {
        const { manager, raw, emit } = fakeManager();
        const ark = await connectWith(manager);
        const a = ark.contract(multisigProgram());
        const b = ark.contract(multisigProgram(), { user: new Uint8Array(32).fill(2) });
        const scriptA = hex.encode(a.pkScript);

        const receivedA = vi.fn();
        const spentA = vi.fn();
        const receivedB = vi.fn();
        await a.on("vtxo_received", receivedA);
        await a.on("vtxo_spent", spentA);
        await b.on("vtxo_received", receivedB);

        emit(vtxoEvent("vtxo_spent", scriptA));
        expect(spentA).toHaveBeenCalledTimes(1);
        expect(receivedA).not.toHaveBeenCalled();
        expect(receivedB).not.toHaveBeenCalled();
        // A single manager subscription fans out to every handle.
        expect(raw.onContractEvent).toHaveBeenCalledTimes(1);
        expect(raw.createContract).toHaveBeenCalledTimes(3);
    });

    it("connection_reset reaches reset handles only", async () => {
        const { manager, emit } = fakeManager();
        const ark = await connectWith(manager);
        const c = ark.contract(multisigProgram());
        const reset = vi.fn();
        const received = vi.fn();
        await c.on("connection_reset", reset);
        await c.on("vtxo_received", received);

        emit({ type: "connection_reset", timestamp: 1 });
        expect(reset).toHaveBeenCalledWith({ type: "connection_reset", timestamp: 1 });
        expect(received).not.toHaveBeenCalled();
    });

    it("a rejecting async handler is logged and doesn't starve its siblings", async () => {
        const { manager, emit } = fakeManager();
        const ark = await connectWith(manager);
        const c = ark.contract(multisigProgram());
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        const failure = new Error("boom");
        const sibling = vi.fn();
        await c.on("connection_reset", async () => {
            throw failure;
        });
        await c.on("connection_reset", sibling);

        emit({ type: "connection_reset", timestamp: 1 });
        expect(sibling).toHaveBeenCalledTimes(1);
        await vi.waitFor(() =>
            expect(error).toHaveBeenCalledWith("Error in ArkadeContract event handler:", failure),
        );
    });

    it("on() after dispose() throws", async () => {
        const { manager, raw } = fakeManager();
        const ark = await connectWith(manager);
        const c = ark.contract(multisigProgram());
        ark.dispose();
        await expect(c.on("vtxo_received", vi.fn())).rejects.toThrow("disposed");
        expect(raw.onContractEvent).not.toHaveBeenCalled();
        expect(raw.createContract).not.toHaveBeenCalled();
    });

    it("a handler sees events emitted during registration", async () => {
        let script = "";
        const { manager } = fakeManager({
            onCreate: (emit) => emit(vtxoEvent("vtxo_received", script)),
        });
        const ark = await connectWith(manager);
        const c = ark.contract(multisigProgram());
        script = hex.encode(c.pkScript);
        const received = vi.fn();
        await c.on("vtxo_received", received);
        expect(received).toHaveBeenCalledTimes(1);
    });

    it("off() stops delivery; a throwing handler doesn't starve siblings", async () => {
        const { manager, emit } = fakeManager();
        const ark = await connectWith(manager);
        const c = ark.contract(multisigProgram());
        const script = hex.encode(c.pkScript);
        const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

        const thrower = await c.on("vtxo_received", () => {
            throw new Error("boom");
        });
        const ok = vi.fn();
        const sub = await c.on("vtxo_received", ok);

        emit(vtxoEvent("vtxo_received", script));
        expect(ok).toHaveBeenCalledTimes(1);
        expect(errSpy).toHaveBeenCalled();

        sub.off();
        thrower.off();
        emit(vtxoEvent("vtxo_received", script));
        expect(ok).toHaveBeenCalledTimes(1);
    });

    it("the last off() releases the manager subscription, and on() takes it again", async () => {
        const { manager, raw, emit, callbacks } = fakeManager();
        const ark = await connectWith(manager);
        const c = ark.contract(multisigProgram());
        const a = await c.on("vtxo_received", vi.fn());
        const b = await c.on("vtxo_spent", vi.fn());

        a.off();
        expect(callbacks.size).toBe(1);
        b.off();
        expect(callbacks.size).toBe(0);

        const received = vi.fn();
        await c.on("vtxo_received", received);
        expect(raw.onContractEvent).toHaveBeenCalledTimes(2);
        emit(vtxoEvent("vtxo_received", hex.encode(c.pkScript)));
        expect(received).toHaveBeenCalledTimes(1);
    });

    it("without a manager throws", async () => {
        const ark = await connectWith();
        await expect(ark.contract(multisigProgram()).on("vtxo_spent", () => {})).rejects.toThrow(
            /requires a contract manager/,
        );
    });

    it("a failed registration leaves no handle behind", async () => {
        const { manager, raw, emit } = fakeManager();
        raw.createContract.mockRejectedValueOnce(new Error("repo down"));
        const ark = await connectWith(manager);
        const c = ark.contract(multisigProgram());
        const cb = vi.fn();
        await expect(c.on("vtxo_received", cb)).rejects.toThrow("repo down");
        emit(vtxoEvent("vtxo_received", hex.encode(c.pkScript)));
        expect(cb).not.toHaveBeenCalled();
    });
});

describe("ArkadeContract.getVtxos", () => {
    it("returns spent VTXOs that getUtxos hides", async () => {
        const indexerProvider = createMockIndexerProvider();
        const manager = await ContractManager.create({
            indexerProvider,
            contractRepository: new InMemoryContractRepository(),
            walletRepository: new InMemoryWalletRepository(),
        });
        const ark = await connectWith(manager);
        const c = ark.contract(multisigProgram());
        const script = hex.encode(c.pkScript);
        indexerProvider.getVtxos = vi.fn().mockResolvedValue({
            vtxos: [
                createMockVtxo({ script, value: 1000 }),
                createMockVtxo({
                    script,
                    value: 2000,
                    txid: "22".repeat(32),
                    isSpent: true,
                    spentBy: "33".repeat(32),
                }),
            ],
        });

        await c.register();
        expect((await c.getUtxos()).map((v) => v.value)).toEqual([1000]);
        const all = await c.getVtxos();
        expect(all.map((v) => v.value).sort()).toEqual([1000, 2000]);
        manager.dispose();
    });

    it("without a manager throws", async () => {
        const ark = await connectWith();
        await expect(ark.contract(multisigProgram()).getVtxos()).rejects.toThrow(
            /requires a contract manager/,
        );
    });
});

describe("Wallet.create spellings", () => {
    const walletInfo = () => ({
        ...info("mutinynet"),
        boardingExitDelay: 144n,
        unilateralExitDelay: 144n,
        dust: 1000n,
        forfeitPubkey: "02" + TEST_SERVER_PUB_KEY_HEX,
        forfeitAddress: "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx",
        deprecatedSigners: [],
    });

    it("service fetches getInfo once and wires its providers", async () => {
        const getInfo = vi
            .spyOn(RestOperatorProvider.prototype, "getInfo")
            .mockResolvedValue(walletInfo() as OperatorInfo);
        const setup = await (ReadonlyWallet as any).setupWalletConfig(
            {
                identity: ReadonlySingleKey.fromPublicKey(hex.decode("02" + TEST_PUB_KEY_HEX)),
                service: { operatorUrl: "http://localhost:7070" },
                storage: {
                    walletRepository: new InMemoryWalletRepository(),
                    contractRepository: new InMemoryContractRepository(),
                },
            },
            TEST_PUB_KEY,
        );

        expect(getInfo).toHaveBeenCalledTimes(1);
        expect(setup.arkProvider.serverUrl).toBe("http://localhost:7070");
        expect(setup.indexerProvider.serverUrl).toBe("http://localhost:7070");
        expect(setup.onchainProvider).toBe(defaultOnchainProvider("mutinynet"));
    });

    it("without service or onchainProvider, reads the chain through the shared Electrum default", async () => {
        vi.spyOn(RestOperatorProvider.prototype, "getInfo").mockResolvedValue(
            walletInfo() as OperatorInfo,
        );
        const setup = await (ReadonlyWallet as any).setupWalletConfig(
            {
                identity: ReadonlySingleKey.fromPublicKey(hex.decode("02" + TEST_PUB_KEY_HEX)),
                storage: {
                    walletRepository: new InMemoryWalletRepository(),
                    contractRepository: new InMemoryContractRepository(),
                },
            },
            TEST_PUB_KEY,
        );
        expect(setup.onchainProvider).toBe(defaultOnchainProvider("mutinynet"));
    });

    it("service with { network } rejects a server on another network", async () => {
        vi.spyOn(RestOperatorProvider.prototype, "getInfo").mockResolvedValue(
            walletInfo() as OperatorInfo,
        );
        await expect(
            ReadonlyWallet.create({
                identity: ReadonlySingleKey.fromPublicKey(hex.decode("02" + TEST_PUB_KEY_HEX)),
                service: { network: "bitcoin" },
                storage: {
                    walletRepository: new InMemoryWalletRepository(),
                    contractRepository: new InMemoryContractRepository(),
                },
            }),
        ).rejects.toThrow(/network mismatch/);
    });

    it.each([
        ["arkProvider", { arkProvider: {} as any }],
        ["indexerProvider", { indexerProvider: {} as any }],
        ["onchainProvider", { onchainProvider: {} as any }],
    ])("service with %s throws", async (_, extra) => {
        await expect(
            ReadonlyWallet.create({
                identity: ReadonlySingleKey.fromPublicKey(hex.decode("02" + TEST_PUB_KEY_HEX)),
                service: { network: "bitcoin" },
                ...extra,
            }),
        ).rejects.toThrow(/either `service` or/);
    });

    it("mode with walletMode throws", async () => {
        await expect(
            Wallet.create({
                identity: SingleKey.fromHex(privKeyHex),
                mode: "static",
                walletMode: "static",
            }),
        ).rejects.toThrow(/either `mode` or `walletMode`/);
    });

    it("settlement with settlementConfig throws", async () => {
        await expect(
            Wallet.create({
                identity: SingleKey.fromHex(privKeyHex),
                settlement: false,
                settlementConfig: {},
            }),
        ).rejects.toThrow(/either `settlement` or `settlementConfig`/);
    });
});
