import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
    ContractManager,
    InMemoryContractRepository,
    InMemoryWalletRepository,
    type Contract,
    type IndexerProvider,
} from "../../src";
import { contractHandlers } from "../../src/contracts/handlers";
import { collectContracts } from "../../src/repositories/contractRepository";
import { collectVtxos } from "../../src/repositories/walletRepository";
import { selectExitVtxos } from "../../src/wallet/exit/estimate";
import legacy from "../fixtures/legacy-contract-rows.json";
import {
    TEST_DEFAULT_SCRIPT,
    TEST_DELEGATE_SCRIPT,
    createDefaultContractParams,
    createDelegateContractParams,
    createMockIndexerProvider,
    createMockVtxo,
} from "./helpers";

const ROW = { ...legacy.rows["vhtlc-v2"], type: "test-unregistered" } as Contract;
const LATE = "test-late-registered";

describe("contract rows whose type has no handler", () => {
    let repository: InMemoryContractRepository;
    let walletRepository: InMemoryWalletRepository;
    let indexer: IndexerProvider;
    let manager: ContractManager | undefined;
    let warn: ReturnType<typeof vi.spyOn>;
    const vtxos = [
        createMockVtxo({ txid: "aa".repeat(32), script: ROW.script, value: 1000 }),
        createMockVtxo({ txid: "bb".repeat(32), script: TEST_DEFAULT_SCRIPT, value: 2000 }),
    ];

    beforeEach(() => {
        repository = new InMemoryContractRepository();
        walletRepository = new InMemoryWalletRepository();
        indexer = createMockIndexerProvider();
        (indexer.getVtxos as ReturnType<typeof vi.fn>).mockImplementation(
            async (opts: { scripts?: string[] }) => ({
                vtxos: vtxos.filter((v) => !opts?.scripts || opts.scripts.includes(v.script)),
            }),
        );
        warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    });

    afterEach(async () => {
        await manager?.dispose();
        manager = undefined;
        contractHandlers.unregister(LATE);
        warn.mockRestore();
    });

    async function seededManager(row: Contract = ROW): Promise<ContractManager> {
        await repository.saveContract(row);
        manager = await ContractManager.create({
            indexerProvider: indexer,
            contractRepository: repository,
            walletRepository,
        });
        await manager.createContract({
            type: "default",
            params: createDefaultContractParams(),
            script: TEST_DEFAULT_SCRIPT,
            address: "ark1default",
        });
        return manager;
    }

    const noHandlerWarnings = () =>
        warn.mock.calls.filter((args: unknown[]) => String(args[0]).includes("no handler"));

    it("reports a handler-less row before any sync", async () => {
        await repository.saveContract(ROW);
        manager = await ContractManager.create({
            indexerProvider: indexer,
            contractRepository: repository,
            walletRepository,
        });

        expect(await manager.getUnsupportedContracts()).toEqual([ROW]);
    });

    it("skips a handler-less row without degrading sync, and warns once", async () => {
        const m = await seededManager();

        await m.refreshVtxos();
        await m.refreshVtxos();

        expect(m.getSyncState().mode).toBe("online");
        expect(await collectVtxos(walletRepository, ROW.address)).toEqual([]);
        expect((await collectVtxos(walletRepository, "ark1default")).map((v) => v.txid)).toEqual([
            vtxos[1].txid,
        ]);
        expect((await m.getUnsupportedContracts()).map((c) => c.script)).toEqual([ROW.script]);
        expect(noHandlerWarnings()).toHaveLength(1);
    });

    it.each(["vhtlc", "vhtlc-v2"] as const)(
        "treats a stored %s row as unsupported",
        async (type) => {
            const row = legacy.rows[type] as Contract;
            const coin = createMockVtxo({ txid: "cc".repeat(32), script: row.script, value: 3000 });
            (indexer.getVtxos as ReturnType<typeof vi.fn>).mockImplementation(
                async (opts: { scripts?: string[] }) => ({
                    vtxos: [coin].filter((v) => !opts?.scripts || opts.scripts.includes(v.script)),
                }),
            );
            const m = await seededManager(row);
            expect(await m.getUnsupportedContracts()).toEqual([row]);

            await m.refreshVtxos();
            await m.refreshVtxos();

            expect(m.getSyncState().mode).toBe("online");
            expect(await collectVtxos(walletRepository, row.address)).toEqual([]);
            expect(noHandlerWarnings()).toHaveLength(1);
        },
    );

    it("reports its event as not synced, so the watcher's poll skips it", async () => {
        const m = await seededManager();

        await expect(
            (m as any).handleContractEvent({
                type: "vtxo_received",
                contractScript: ROW.script,
                contract: ROW,
                vtxos: [vtxos[0]],
                timestamp: Date.now(),
            }),
        ).resolves.toBe(false);
        expect(m.getSyncState().mode).toBe("online");
    });

    it("tracks a handler registered after create at the next sync", async () => {
        const late = {
            ...ROW,
            type: LATE,
            params: createDelegateContractParams(),
            script: TEST_DELEGATE_SCRIPT,
        } as Contract;
        const m = await seededManager(late);
        await m.refreshVtxos();
        expect((await m.getUnsupportedContracts()).map((c) => c.type)).toEqual([LATE]);

        contractHandlers.register({ ...contractHandlers.getOrThrow("delegate"), type: LATE });
        await m.refreshVtxos();

        expect(await m.getUnsupportedContracts()).toEqual([]);
        expect(m.getSyncState().mode).toBe("online");
    });

    it("refuses to create a contract of an unregistered type and keeps the row", async () => {
        const m = await seededManager();

        await expect(
            m.createContract({
                type: ROW.type,
                params: ROW.params,
                script: ROW.script,
                address: ROW.address,
            }),
        ).rejects.toThrow(`No handler registered for contract type '${ROW.type}'`);
        expect(await collectContracts(repository, { script: ROW.script })).toEqual([ROW]);
    });

    it("keeps the row byte-identical across open, sync and dispose", async () => {
        const m = await seededManager();
        await m.refreshVtxos();
        await m.dispose();
        manager = undefined;

        expect(await collectContracts(repository, { script: ROW.script })).toEqual([ROW]);
    });

    it("refuses a handler-less coin to recovery so it cannot fail the batch", async () => {
        const m = await seededManager();

        expect([...(await m.unspendableNowReasons(vtxos))]).toEqual([
            [
                `${vtxos[0].txid}:${vtxos[0].vout}`,
                `no contract handler registered for type '${ROW.type}'`,
            ],
        ]);
    });

    it("throws the typed error when exiting a handler-less vtxo by outpoint", async () => {
        await repository.saveContract(ROW);
        const exitIndexer = createMockIndexerProvider();
        (exitIndexer.getVtxos as ReturnType<typeof vi.fn>).mockResolvedValue({
            vtxos: [vtxos[0]],
        });

        await expect(
            selectExitVtxos({
                wallet: { indexerProvider: exitIndexer, contractRepository: repository },
                vtxos: [{ txid: vtxos[0].txid, vout: 0 }],
            } as never),
        ).rejects.toThrow(`no contract handler registered for type '${ROW.type}'`);
    });
});
