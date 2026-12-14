// ContractManager's chain-tip plumbing, driven through a stub handler: no built-in handler
// gates on `blockHeight` any more, but custom handlers still receive it.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
    ContractManager,
    DefaultContractHandler,
    InMemoryContractRepository,
    InMemoryWalletRepository,
} from "../../src";
import { contractHandlers } from "../../src/contracts/handlers";
import type { GetSpendablePathsOptions } from "../../src/contracts/contractManager";
import { cltvMaturity, isCltvSatisfied } from "../../src/contracts/handlers/helpers";
import type { PathContext } from "../../src/contracts/types";
import {
    createDefaultContractParams,
    createMockIndexerProvider,
    TEST_DEFAULT_SCRIPT,
    TEST_PUB_KEY_HEX,
} from "./helpers";

const LOCKTIME = 800_000n;
const CLTV_GATED = "test-cltv-gated";
const cltvGatedHandler: typeof DefaultContractHandler = {
    ...DefaultContractHandler,
    type: CLTV_GATED,
    getSpendablePaths: (script, contract, context) =>
        isCltvSatisfied(context, LOCKTIME)
            ? DefaultContractHandler.getSpendablePaths(script, contract, context)
            : [],
    assertSpendableNow(_script, contract, context) {
        if (context.walletDescriptor !== contract.params.pubKey) return;
        if (cltvMaturity(context, LOCKTIME) === "pending") {
            throw new Error(`cannot be spent yet: opens at block ${LOCKTIME}`);
        }
    },
};

type Tip = { height: number; time: number } | undefined;
const at = (height: number) => async (): Promise<Tip> => ({ height, time: 1_700_000_000 });

async function managerWith(chainTip?: () => Promise<Tip>, type = CLTV_GATED) {
    const manager = await ContractManager.create({
        indexerProvider: createMockIndexerProvider(),
        contractRepository: new InMemoryContractRepository(),
        walletRepository: new InMemoryWalletRepository(),
        chainTip,
    });
    await manager.createContract({
        type,
        params: createDefaultContractParams(),
        script: TEST_DEFAULT_SCRIPT,
        address: "address",
    });
    return manager;
}

const pathsOf = (manager: ContractManager) =>
    manager.getSpendablePaths({
        contractScript: TEST_DEFAULT_SCRIPT,
        collaborative: true,
        walletDescriptor: `tr(${TEST_PUB_KEY_HEX})`,
    } as GetSpendablePathsOptions);
const offers = async (manager: ContractManager) => (await pathsOf(manager)).length > 0;

const outpoint = (vout: number) => ({ txid: "a".repeat(64), vout, script: TEST_DEFAULT_SCRIPT });
const tipAt = (tip: number | undefined) => (tip === undefined ? undefined : at(tip));
const assertAt = async (tip: number | undefined) =>
    (await managerWith(tipAt(tip))).assertSpendableNow([outpoint(0)], async () => TEST_PUB_KEY_HEX);
const refusedAt = async (tip: number | undefined, vouts = [0]) =>
    (await managerWith(tipAt(tip))).unspendableNowReasons(
        vouts.map(outpoint),
        async () => TEST_PUB_KEY_HEX,
    );

describe("chain tip reaches handlers through ContractManager", () => {
    beforeAll(() => contractHandlers.register(cltvGatedHandler));
    afterAll(() => contractHandlers.unregister(CLTV_GATED));

    it("withholds a CLTV-gated path when no tip source is configured", async () => {
        expect(await offers(await managerWith(undefined))).toBe(false);
    });

    it("withholds it when the tip is below the locktime", async () => {
        expect(await offers(await managerWith(at(799_999)))).toBe(false);
    });

    it("offers it once the tip reaches the locktime", async () => {
        expect(await offers(await managerWith(at(800_000)))).toBe(true);
    });

    it("collapses concurrent cache misses onto a single tip read", async () => {
        let reads = 0;
        const manager = await managerWith(async () => {
            reads += 1;
            // Resolve on a later turn, so all three callers join one in-flight read.
            await Promise.resolve();
            return { height: 800_000, time: 1_700_000_000 };
        });
        const results = await Promise.all([offers(manager), offers(manager), offers(manager)]);
        expect(reads).toBe(1);
        expect(results).toEqual([true, true, true]);
    });

    it("refuses an immature spend through the manager, not just the handler", async () => {
        await expect(assertAt(799_999)).rejects.toThrow(/cannot be spent yet/);
    });

    it("allows it through the manager once mature", async () => {
        await expect(assertAt(800_000)).resolves.toBeUndefined();
    });

    it("stays silent when no tip is available", async () => {
        await expect(assertAt(undefined)).resolves.toBeUndefined();
    });

    it("does not hand a handler a coin that has no status", async () => {
        const manager = await managerWith(at(799_999));
        let seen: PathContext | undefined;
        const spy: typeof DefaultContractHandler = {
            ...cltvGatedHandler,
            assertSpendableNow(_script, _contract, context) {
                seen = context;
            },
        };
        contractHandlers.unregister(CLTV_GATED);
        contractHandlers.register(spy);
        try {
            await manager.assertSpendableNow([outpoint(0)], async () => TEST_PUB_KEY_HEX);
        } finally {
            contractHandlers.unregister(CLTV_GATED);
            contractHandlers.register(cltvGatedHandler);
        }
        expect(seen).toBeDefined();
        expect(seen!.vtxo).toBeUndefined();
    });

    it("reports the refusal against the outpoint instead of throwing", async () => {
        const refused = await refusedAt(799_999);
        expect([...refused.keys()]).toEqual([`${"a".repeat(64)}:0`]);
        expect(refused.get(`${"a".repeat(64)}:0`)).toMatch(/cannot be spent yet/);
    });

    it("reports every refused input, not just the first", async () => {
        expect((await refusedAt(799_999, [0, 1])).size).toBe(2);
    });

    it("reports nothing once mature, and nothing without a tip", async () => {
        expect(await refusedAt(800_000)).toEqual(new Map());
        expect(await refusedAt(undefined)).toEqual(new Map());
    });

    it("never reads a tip when no contract has an opinion", async () => {
        let reads = 0;
        const manager = await managerWith(async () => {
            reads += 1;
            return { height: 800_000, time: 1_700_000_000 };
        }, "default");
        await manager.assertSpendableNow([outpoint(0)], async () => TEST_PUB_KEY_HEX);
        expect(reads).toBe(0);
    });

    it("treats an unreadable tip as unknown rather than failing the query", async () => {
        const manager = await managerWith(async () => {
            throw new Error("provider down");
        });
        await expect(offers(manager)).resolves.toBe(false);
    });

    it("gives up on a stalled tip read, and lets the next query start a fresh one", async () => {
        let reads = 0;
        const manager = await managerWith(() => {
            reads += 1;
            return new Promise<Tip>(() => {});
        });
        vi.useFakeTimers();
        try {
            const first = offers(manager);
            // Well past any bound, so the test does not encode the exact one.
            await vi.advanceTimersByTimeAsync(60_000);
            expect(await first).toBe(false);
            const second = offers(manager);
            await vi.advanceTimersByTimeAsync(60_000);
            await second;
            expect(reads).toBe(2);
        } finally {
            vi.useRealTimers();
        }
    });

    it("does not wedge on a source that throws synchronously", async () => {
        let reads = 0;
        const manager = await managerWith(() => {
            reads += 1;
            if (reads === 1) throw new Error("provider not ready");
            return at(800_000)();
        });
        expect(await offers(manager)).toBe(false);
        expect(await offers(manager)).toBe(true);
    });

    it("does not read the tip for getAllSpendingPaths, which ignores timelocks", async () => {
        let reads = 0;
        const manager = await managerWith(async () => {
            reads += 1;
            return at(800_000)();
        });
        await manager.getAllSpendingPaths({
            contractScript: TEST_DEFAULT_SCRIPT,
            collaborative: true,
            walletDescriptor: `tr(${TEST_PUB_KEY_HEX})`,
        });
        expect(reads).toBe(0);
    });
});
