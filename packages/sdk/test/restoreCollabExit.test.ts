import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { base64, hex } from "@scure/base";
import { COLLAB_EXIT_DESTINATION_KEY } from "../src/wallet/executor";
import {
    COLLAB_EXIT_TEMPLATE_ID,
    collabExitContract,
} from "../src/script/executor/executorTemplate";
import { ExecutorRequestError, type ExecutorProvider } from "../src/providers/executor";
import { collectContracts } from "../src/repositories/contractRepository";
import { FetchError } from "../src/utils/fetch";
import { Transaction } from "../src/utils/transaction";
import { ArkAddress } from "../src/script/address";
import type { Outpoint, VirtualCoin } from "../src";
import vectors from "./fixtures/executor/vectors.json";
import {
    installRestoreHarness,
    makeStaticWalletForTest,
    teardownRestoreHarness,
} from "./helpers/restoreWallet";

const DESTINATION = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
const DESTINATION_SCRIPT = hex.decode("0014751e76e8199196d454941c45d1b3a323f1433bd6");
const FRIEND_SCRIPT = `5120${vectors.operatorPubkey.slice(2)}`;
const EXIT_SATS = 20_000;
const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;

beforeEach(() => installRestoreHarness());
afterEach(() => {
    teardownRestoreHarness();
    vi.restoreAllMocks();
});

/**
 * A wallet back from its seed: the indexer holds the coin it spent, and the send that paid its exit
 * contract, `friends` and its change. A friend's coin is newer than the exit's, so it is asked about
 * first. `owner` is the key the Executor's exit was registered for.
 */
async function restoredWallet({
    owner,
    exitSpent = false,
    friends = 1,
    templateStatus = "active",
    exitAgeMs = 2 * 60 * 60 * 1000,
    olderExit = false,
}: {
    owner?: string;
    exitSpent?: boolean;
    friends?: number;
    /** Null when the Executor does not list the collab-exit template. */
    templateStatus?: string | null;
    exitAgeMs?: number;
    /** A second coin at the exit's contract, which a batch spent before the restore. */
    olderExit?: boolean;
} = {}) {
    const getDelegation = vi.fn<ExecutorProvider["getDelegation"]>();
    const { wallet, indexer, contractRepository } = await makeStaticWalletForTest(
        undefined,
        undefined,
        {
            executorProvider: {
                getInfo: async () => ({ version: "test", network: "mutinynet", ...keys }),
                listTemplates: async () =>
                    templateStatus === null
                        ? []
                        : [{ id: COLLAB_EXIT_TEMPLATE_ID, status: templateStatus }],
                registerDelegation: async () => {
                    throw new Error("a restore registers nothing");
                },
                getDelegation,
            },
        },
    );
    const { script, variables } = collabExitContract(
        keys,
        owner ? hex.decode(owner) : await wallet.identity.compressedPublicKey(),
        DESTINATION_SCRIPT,
        { exitDelay: 144, maxFee: 1000 },
    );
    const exitScript = hex.encode(script.pkScript);
    const exitAddress = script.address(wallet.network.hrp, wallet.operatorPubkey).encode();
    getDelegation.mockImplementation(async (address) => {
        if (address !== exitAddress) throw new ExecutorRequestError("not found", 404);
        return {
            delegation: {
                id: 1,
                inputs: [],
                status: "active",
                templateId: COLLAB_EXIT_TEMPLATE_ID,
                variables,
            },
            coins: [],
        };
    });

    const own = wallet.defaultContractScript;
    const friendScripts = Array.from({ length: friends }, (_, i) =>
        i === 0 ? FRIEND_SCRIPT : `5120${String(i).padStart(64, "0")}`,
    );
    const send = new Transaction();
    send.addInput({ txid: "aa".repeat(32), index: 0 });
    for (const [pkScript, amount] of [
        [exitScript, EXIT_SATS],
        [own, 25_000],
        ...friendScripts.map((script) => [script, 5_000] as const),
    ] as const) {
        send.addOutput({ script: hex.decode(pkScript), amount: BigInt(amount) });
    }
    const coin = (at: Outpoint, pkScript: string, value: number): VirtualCoin => ({
        ...at,
        value,
        script: pkScript,
        status: { confirmed: true },
        createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
        isUnrolled: false,
        isSpent: false,
    });
    const coins = [
        {
            ...coin({ txid: "aa".repeat(32), vout: 0 }, own, 50_000),
            isSpent: true,
            spentBy: "bb".repeat(32),
            arkTxId: send.id,
        },
        coin({ txid: send.id, vout: 1 }, own, 25_000),
        ...friendScripts.map((script, i) => ({
            ...coin({ txid: send.id, vout: 2 + i }, script, 5_000),
            createdAt: new Date(Date.now() - 60 * 60 * 1000),
        })),
        {
            ...coin({ txid: send.id, vout: 0 }, exitScript, EXIT_SATS),
            createdAt: new Date(Date.now() - exitAgeMs),
            ...(exitSpent ? { isSpent: true, settledBy: "cc".repeat(32) } : {}),
        },
        ...(olderExit
            ? [
                  {
                      ...coin({ txid: "ee".repeat(32), vout: 0 }, exitScript, 7_000),
                      isSpent: true,
                      settledBy: "ff".repeat(32),
                  },
              ]
            : []),
    ];
    const getVtxos = vi.fn<typeof indexer.getVtxos>(async (opts) => ({
        vtxos: coins.filter(
            (c) =>
                (opts?.scripts?.includes(c.script) ||
                    opts?.outpoints?.some((o) => o.txid === c.txid && o.vout === c.vout)) &&
                (!opts?.after || c.createdAt.getTime() > opts.after),
        ),
    }));
    indexer.getVtxos = getVtxos;
    const readCoins = getVtxos.getMockImplementation()!;
    /** `times` reads of the exit contract's coins fail, after the first `from` have answered. */
    const failExitReads = (from: number, times = Infinity) =>
        getVtxos.mockImplementation(async (opts) => {
            if (opts?.scripts?.includes(exitScript) && from-- <= 0 && times-- > 0) {
                throw new FetchError("unreachable", {});
            }
            return readCoins(opts);
        });
    /** A batch spends the exit's coin, as the Executor's exit does. */
    const settleExit = async () => {
        const exit = coins.find((c) => c.txid === send.id && c.script === exitScript)!;
        Object.assign(exit, { isSpent: true, settledBy: "cc".repeat(32) });
        const manager = await wallet.getContractManager();
        await manager.refreshVtxos({ scripts: [exitScript], after: 0 });
    };
    indexer.getVirtualTxs = async (txids) => ({
        txs: txids.includes(send.id) ? [base64.encode(send.toPSBT())] : [],
    });
    const exitRow = async () =>
        (await collectContracts(contractRepository, { script: exitScript })).at(0);
    const answer = getDelegation.getMockImplementation()!;
    const friendAddress = new ArkAddress(
        wallet.operatorPubkey,
        hex.decode(FRIEND_SCRIPT.slice(4)),
        wallet.network.hrp,
    ).encode();
    /** The first `times` lookups of the friend's address fail with `error`. */
    const failFriend = (error: Error, times = Infinity) =>
        getDelegation.mockImplementation(async (address, options) => {
            if (address === friendAddress && times-- > 0) throw error;
            return answer(address, options);
        });
    return {
        wallet,
        getDelegation,
        exitRow,
        exitAddress,
        exitTxid: send.id,
        friendAddress,
        failFriend,
        answer,
        failExitReads,
        settleExit,
    };
}

const keys = {
    batchCosignerPubkey: vectors.batchCosignerPubkey,
    operatorPubkey: vectors.operatorPubkey,
};

describe("restore() and a collab exit still pending", () => {
    it("finds the contract and its coin, which the reclaim and the status then see", async () => {
        const { wallet, exitRow, exitAddress, exitTxid } = await restoredWallet();
        const before = (await wallet.getBalance()).total;

        await wallet.restore();

        expect(await exitRow()).toMatchObject({
            type: "arkade",
            address: exitAddress,
            metadata: { [COLLAB_EXIT_DESTINATION_KEY]: DESTINATION },
        });
        const { total, available } = await wallet.getBalance();
        expect(total - before).toBe(EXIT_SATS);
        expect(total - available).toBe(EXIT_SATS);
        const executor = (await wallet.getExecutorManager())!;
        expect(await executor.collabExitStatus(exitAddress, exitTxid)).toEqual({
            status: "pending",
        });
        const sendBack = vi.spyOn(wallet, "send").mockResolvedValue("dd".repeat(32));
        await wallet.refreshExecutorWatches();
        expect(sendBack).toHaveBeenCalledExactlyOnceWith({
            recipients: [{ address: await wallet.getAddress(), amount: EXIT_SATS }],
            selectedVtxos: [expect.objectContaining({ txid: exitTxid, vout: 0 })],
        });
        await wallet.dispose();
    });

    it("stores nothing when this wallet's key does not derive the address", async () => {
        const { wallet, getDelegation, exitRow, exitAddress } = await restoredWallet({
            owner: vectors.batchCosignerPubkey,
        });

        await wallet.restore();

        expect(getDelegation).toHaveBeenCalledWith(exitAddress, expect.anything());
        expect(await exitRow()).toBeUndefined();
        await wallet.dispose();
    });

    it("asks the Executor about no spent output, nor the wallet's own", async () => {
        const { wallet, getDelegation, exitRow } = await restoredWallet({ exitSpent: true });

        await wallet.restore();

        // the friend's coin alone
        expect(getDelegation).toHaveBeenCalledOnce();
        expect(await exitRow()).toBeUndefined();
        await wallet.dispose();
    });

    it.each([
        ["a 500", new ExecutorRequestError("internal", 500)],
        ["a malformed answer", new Error("Invalid executor delegation")],
    ])("goes on past a lookup that fails with %s", async (_, error) => {
        const { wallet, getDelegation, exitRow, friendAddress, failFriend } =
            await restoredWallet();
        vi.spyOn(console, "warn").mockImplementation(() => {});
        failFriend(error);

        await wallet.restore();

        expect(getDelegation.mock.calls[0][0]).toBe(friendAddress);
        expect(await exitRow()).toBeDefined();
        await wallet.dispose();
    });

    it("goes on past an answer that lacks a variable", async () => {
        const { wallet, getDelegation, exitRow, friendAddress, exitAddress, answer } =
            await restoredWallet();
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        getDelegation.mockImplementation(async (address, options) => {
            // the friend's address answers with the exit's variables, one of them missing
            const details = await answer(exitAddress, options);
            if (address !== friendAddress) return answer(address, options);
            const { max_fee: _, ...variables } = details.delegation.variables;
            return { ...details, delegation: { ...details.delegation, variables } };
        });

        await wallet.restore();

        expect(warn).toHaveBeenCalledWith(
            `Failed to look for a collab exit at ${friendAddress}`,
            expect.any(Error),
        );
        expect(await exitRow()).toBeDefined();
        await wallet.dispose();
    });

    it("asks again about an address the Executor rate limits", async () => {
        const { wallet, getDelegation, friendAddress, failFriend } = await restoredWallet();
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        failFriend(new ExecutorRequestError("too many requests", 429), 1);

        await wallet.restore();

        const asked = getDelegation.mock.calls.filter(([address]) => address === friendAddress);
        expect(asked).toHaveLength(2);
        expect(warn).not.toHaveBeenCalled();
        await wallet.dispose();
    });

    it("stops at an unreachable Executor, and finds the coin at the next restore", async () => {
        const { wallet, getDelegation, exitRow, answer } = await restoredWallet({ friends: 6 });
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        getDelegation.mockRejectedValue(new FetchError("unreachable", {}));

        await expect(wallet.restore()).resolves.toBeUndefined();
        expect(getDelegation).toHaveBeenCalledTimes(4);
        expect(warn).toHaveBeenCalled();
        expect(await exitRow()).toBeUndefined();

        getDelegation.mockImplementation(answer);
        await wallet.restore();
        expect(await exitRow()).toBeDefined();
        await wallet.dispose();
    });

    it("tells no address to an Executor that does not list the template", async () => {
        const { wallet, getDelegation } = await restoredWallet({ templateStatus: null });

        await wallet.restore();

        expect(getDelegation).not.toHaveBeenCalled();
        await wallet.dispose();
    });

    it("loads an old coin though the indexer fails once as its contract is stored", async () => {
        const { wallet, failExitReads } = await restoredWallet({ exitAgeMs: THREE_DAYS_MS });
        const before = (await wallet.getBalance()).total;
        failExitReads(1, 1);

        await wallet.restore();

        expect((await wallet.getBalance()).total - before).toBe(EXIT_SATS);
        await wallet.dispose();
    });

    it("warns when the coin cannot be loaded, and finds it at the next restore", async () => {
        const { wallet, failExitReads } = await restoredWallet({ exitAgeMs: THREE_DAYS_MS });
        const before = (await wallet.getBalance()).total;
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        failExitReads(1);

        await expect(wallet.restore()).resolves.toBeUndefined();
        expect(warn).toHaveBeenCalledWith(
            "Failed to look for collab exits to restore",
            expect.any(FetchError),
        );
        expect((await wallet.getBalance()).total).toBe(before);

        failExitReads(0, 0);
        await wallet.restore();
        expect((await wallet.getBalance()).total - before).toBe(EXIT_SATS);
        await wallet.dispose();
    });

    it("reads an older batch-spent coin pending, not exited", async () => {
        const { wallet, exitAddress, exitTxid, settleExit } = await restoredWallet({
            olderExit: true,
        });

        await wallet.restore();

        const executor = (await wallet.getExecutorManager())!;
        expect(await executor.collabExitStatus(exitAddress, "ee".repeat(32))).toEqual({
            status: "pending",
        });
        await settleExit();
        expect(await executor.collabExitStatus(exitAddress, exitTxid)).toEqual({
            status: "exited",
            txid: "cc".repeat(32),
        });
        await wallet.dispose();
    });

    it("finds the exit when the Executor has disabled the template", async () => {
        const { wallet, exitRow } = await restoredWallet({ templateStatus: "disabled" });

        await wallet.restore();

        expect(await exitRow()).toBeDefined();
        await wallet.dispose();
    });
});
