import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { base64, hex } from "@scure/base";
import { COLLAB_EXIT_DESTINATION_KEY } from "../src/wallet/executor";
import {
    COLLAB_EXIT_TEMPLATE_ID,
    collabExitContract,
} from "../src/script/executor/executorTemplate";
import { ExecutorRequestError, type ExecutorProvider } from "../src/providers/executor";
import { collectContracts } from "../src/repositories/contractRepository";
import { Transaction } from "../src/utils/transaction";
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

beforeEach(() => installRestoreHarness());
afterEach(() => {
    teardownRestoreHarness();
    vi.restoreAllMocks();
});

/**
 * A wallet back from its seed: the indexer holds the coin it spent, and the send that paid its exit
 * contract, a friend and its change. `owner` is the key the Executor's exit was registered for.
 */
async function restoredWallet({
    owner,
    exitSpent = false,
}: {
    owner?: string;
    exitSpent?: boolean;
} = {}) {
    const getDelegation = vi.fn<ExecutorProvider["getDelegation"]>();
    const { wallet, indexer, contractRepository } = await makeStaticWalletForTest(
        undefined,
        undefined,
        {
            executorProvider: {
                getInfo: async () => ({ version: "test", network: "mutinynet", ...keys }),
                listTemplates: async () => [],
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
    const send = new Transaction();
    send.addInput({ txid: "aa".repeat(32), index: 0 });
    for (const [pkScript, amount] of [
        [exitScript, EXIT_SATS],
        [FRIEND_SCRIPT, 5_000],
        [own, 25_000],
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
        {
            ...coin({ txid: send.id, vout: 0 }, exitScript, EXIT_SATS),
            ...(exitSpent ? { isSpent: true, settledBy: "cc".repeat(32) } : {}),
        },
        coin({ txid: send.id, vout: 1 }, FRIEND_SCRIPT, 5_000),
        coin({ txid: send.id, vout: 2 }, own, 25_000),
    ];
    indexer.getVtxos = async (opts) => ({
        vtxos: coins.filter(
            (c) =>
                opts?.scripts?.includes(c.script) ||
                opts?.outpoints?.some((o) => o.txid === c.txid && o.vout === c.vout),
        ),
    });
    indexer.getVirtualTxs = async (txids) => ({
        txs: txids.includes(send.id) ? [base64.encode(send.toPSBT())] : [],
    });
    const exitRow = async () =>
        (await collectContracts(contractRepository, { script: exitScript })).at(0);
    return { wallet, getDelegation, exitRow, exitAddress, exitTxid: send.id };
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

    it("does not fail when the Executor is down, and finds the coin at the next restore", async () => {
        const { wallet, getDelegation, exitRow } = await restoredWallet();
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        getDelegation.mockRejectedValueOnce(new ExecutorRequestError("unreachable"));

        await expect(wallet.restore()).resolves.toBeUndefined();
        expect(warn).toHaveBeenCalledWith(
            "Failed to look for collab exits to restore",
            expect.any(ExecutorRequestError),
        );
        expect(await exitRow()).toBeUndefined();

        await wallet.restore();
        expect(await exitRow()).toBeDefined();
        await wallet.dispose();
    });
});
