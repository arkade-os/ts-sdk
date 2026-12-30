import { afterEach, describe, expect, it } from "vitest";
import {
    ContractManager,
    InMemoryContractRepository,
    InMemoryWalletRepository,
    ProviderUnavailableError,
    type IndexerProvider,
} from "../src";
import type { Contract } from "../src/contracts";
import { saveVtxosForContract } from "../src/contracts/vtxoOwnership";
import { getSyncCursor } from "../src/utils/syncCursors";
import {
    createDefaultContractParams,
    createMockExtendedVtxo,
    createMockIndexerProvider,
} from "./contracts/helpers";

const watcherConfig = { failsafePollIntervalMs: 1_000_000, reconnectDelayMs: 1_000_000 };

const scriptOf = (i: number) => `5120${i.toString(16).padStart(64, "0")}`;
const WATCHED = [scriptOf(1), scriptOf(2)];
const RETAINED = [scriptOf(3), scriptOf(4)];

const row = (script: string, watch: Contract["watch"]): Contract => ({
    type: "default",
    params: createDefaultContractParams(),
    script,
    address: `addr-${script.slice(-4)}`,
    state: "active",
    createdAt: 1,
    watch,
});

const until = async (predicate: () => boolean): Promise<void> => {
    for (let i = 0; i < 200 && !predicate(); i++) {
        await new Promise((resolve) => setTimeout(resolve, 1));
    }
};

describe("unfiltered contract reads sync watched rows only", () => {
    const managers: ContractManager[] = [];
    afterEach(async () => {
        while (managers.length) await managers.pop()!.dispose();
    });

    const setup = async (
        opts: { vtxoSyncMaxAgeMs?: number; rows?: Contract[]; unfunded?: string[] } = {},
    ) => {
        const contractRepository = new InMemoryContractRepository();
        const walletRepository = new InMemoryWalletRepository();
        const rows = opts.rows ?? [
            ...WATCHED.map((s) => row(s, "watched")),
            ...RETAINED.map((s) => row(s, "retained")),
        ];
        for (const contract of rows) {
            await contractRepository.saveContract(contract);
            if (opts.unfunded?.includes(contract.script)) continue;
            // A coin each, so a read that drops a retained row's VTXOs shows.
            await saveVtxosForContract(walletRepository, contract, [
                createMockExtendedVtxo({
                    script: contract.script,
                    txid: contract.script.slice(-2).repeat(32),
                }),
            ]);
        }
        const indexer: IndexerProvider = createMockIndexerProvider();
        const manager = await ContractManager.create({
            indexerProvider: indexer,
            contractRepository,
            walletRepository,
            watcherConfig,
            vtxoSyncMaxAgeMs: opts.vtxoSyncMaxAgeMs,
        });
        managers.push(manager);
        (indexer.getVtxos as any).mockClear();
        return { manager, indexer, contractRepository, walletRepository };
    };

    /** Every script the indexer was asked about since the last clear. */
    const queried = (indexer: IndexerProvider): string[] =>
        (indexer.getVtxos as any).mock.calls.flatMap(([opts]: any) => opts?.scripts ?? []);

    const sorted = (scripts: string[]) => [...scripts].sort();

    it("queries the watched scripts, and still returns every row with its stored coins", async () => {
        const { manager, indexer } = await setup();

        const result = await manager.getContractsWithVtxos();

        expect(sorted(queried(indexer))).toEqual(sorted(WATCHED));
        expect(sorted(result.map((r) => r.contract.script))).toEqual(
            sorted([...WATCHED, ...RETAINED]),
        );
        for (const { contract, vtxos } of result) {
            expect(vtxos.map((v) => v.txid)).toEqual([contract.script.slice(-2).repeat(32)]);
        }
    });

    it.each([
        ["watch", { watch: "retained" as const }],
        ["script", { script: RETAINED[0] }],
        ["type", { type: "default" }],
        ["state", { state: "active" as const }],
    ])("a %s filter is exact: retained rows it matches still sync", async (_name, filter) => {
        const { manager, indexer } = await setup();

        const result = await manager.getContractsWithVtxos(filter);

        const returned = result.map((r) => r.contract.script);
        expect(sorted(queried(indexer))).toEqual(sorted(returned));
        expect(returned).toContain(RETAINED[0]);
    });

    it.each([
        ["an empty filter", {}],
        ["a filter whose fields are undefined", { script: undefined, watch: undefined }],
    ])("%s is unfiltered", async (_name, filter) => {
        const { manager, indexer } = await setup();

        const result = await manager.getContractsWithVtxos(filter);

        expect(sorted(queried(indexer))).toEqual(sorted(WATCHED));
        expect(result).toHaveLength(4);
    });

    it("an empty-list filter is still a filter", async () => {
        const { manager, indexer } = await setup();

        await expect(manager.getContractsWithVtxos({ script: [] })).resolves.toEqual([]);
        expect(queried(indexer)).toEqual([]);
    });

    it("with every row retained, makes no indexer call and does not fail requireSynced", async () => {
        const { manager, indexer } = await setup({
            rows: RETAINED.map((s) => row(s, "retained")),
        });
        (indexer.getVtxos as any).mockRejectedValue(new ProviderUnavailableError("down"));

        const result = await manager.getContractsWithVtxos(undefined, undefined, {
            requireSynced: true,
        });

        expect(indexer.getVtxos).not.toHaveBeenCalled();
        expect(result).toHaveLength(2);
        expect(result.every((r) => r.vtxos.length === 1)).toBe(true);
    });

    it("retained rows do not defeat vtxoSyncMaxAgeMs", async () => {
        const { manager, indexer } = await setup({ vtxoSyncMaxAgeMs: 60_000 });
        await manager.getContractsWithVtxos();
        (indexer.getVtxos as any).mockClear();

        const result = await manager.getContractsWithVtxos();

        expect(indexer.getVtxos).not.toHaveBeenCalled();
        expect(result).toHaveLength(4);
    });

    it("demotes a funded awaiting-funds row on the skip-fetch branch, with no indexer call", async () => {
        const awaiting = row(scriptOf(5), "awaiting-funds");
        const { manager, indexer, walletRepository } = await setup({
            vtxoSyncMaxAgeMs: 60_000,
            rows: [row(WATCHED[0], "watched"), awaiting, row(RETAINED[0], "retained")],
            unfunded: [awaiting.script],
        });
        // Synced within budget, funded afterwards (the funding landed behind the manager).
        await manager.getContractsWithVtxos();
        expect((await manager.getContracts({ script: awaiting.script }))[0].watch).toBe(
            "awaiting-funds",
        );
        await saveVtxosForContract(walletRepository, awaiting, [
            createMockExtendedVtxo({ script: awaiting.script, txid: "ee".repeat(32) }),
        ]);
        (indexer.getVtxos as any).mockClear();

        await manager.getContractsWithVtxos();

        expect(indexer.getVtxos).not.toHaveBeenCalled();
        const [demoted] = await manager.getContracts({ script: awaiting.script });
        expect(demoted.watch).toBe("retained");
    });

    describe("stored read", () => {
        it("requests a catch-up for the watched scripts only", async () => {
            const { manager, indexer } = await setup();

            const result = await manager.getStoredContractsWithVtxos();
            await until(() => (indexer.getVtxos as any).mock.calls.length > 0);
            await until(() => (manager as any).catchUpSync === undefined);

            expect(sorted(queried(indexer))).toEqual(sorted(WATCHED));
            expect(result).toHaveLength(4);
            expect(result.every((r) => r.vtxos.length === 1)).toBe(true);
        });

        it("starts no second catch-up inside vtxoSyncMaxAgeMs", async () => {
            const { manager, indexer } = await setup({ vtxoSyncMaxAgeMs: 60_000 });
            await manager.getStoredContractsWithVtxos();
            await until(() => (indexer.getVtxos as any).mock.calls.length > 0);
            await until(() => (manager as any).catchUpSync === undefined);
            (indexer.getVtxos as any).mockClear();

            await manager.getStoredContractsWithVtxos();

            expect((manager as any).catchUpSync).toBeUndefined();
            expect(indexer.getVtxos).not.toHaveBeenCalled();
        });

        it("a filtered stored read still catches up the retained rows it names", async () => {
            const { manager, indexer } = await setup();

            await manager.getStoredContractsWithVtxos({ watch: "retained" });
            await until(() => (indexer.getVtxos as any).mock.calls.length > 0);
            await until(() => (manager as any).catchUpSync === undefined);

            expect(sorted(queried(indexer))).toEqual(sorted(RETAINED));
        });
    });

    it("neither unfiltered read moves the cursor, a full refresh does", async () => {
        const { manager, indexer, walletRepository } = await setup();
        const before = await getSyncCursor(walletRepository);

        await manager.getContractsWithVtxos();
        await manager.getStoredContractsWithVtxos();
        await until(() => (manager as any).catchUpSync === undefined);
        expect(await getSyncCursor(walletRepository)).toBe(before);

        await new Promise((resolve) => setTimeout(resolve, 20));
        (indexer.getVtxos as any).mockClear();
        await manager.refreshVtxos();

        expect(await getSyncCursor(walletRepository)).toBeGreaterThan(before);
        expect(sorted(queried(indexer))).toEqual(sorted(WATCHED));
    });
});
