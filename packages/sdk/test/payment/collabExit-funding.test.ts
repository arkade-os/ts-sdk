import { describe, expect, it, vi } from "vitest";
import { createDefaultPaymentRouter } from "../../src/payment";
import { selectVirtualCoins } from "../../src/wallet/wallet";

const BTC_ADDR = "bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080";
const ARK_ADDR =
    "tark1qqellv77udfmr20tun8dvju5vgudpf9vxe8jwhthrkn26fz96pawqfdy8nk05rsmrf8h94j26905e7n6sng8y059z8ykn2j5xcuw4xt846qj6x";

const coin = (fill: string, value: number, isSwept: boolean) => ({
    txid: fill.repeat(32),
    vout: 0,
    value,
    isSwept,
    createdAt: new Date("2026-01-01T00:00:00Z"),
});

/** `getSpendableVtxos` and `send` apply the real wallet's rule: no swept coin offchain. */
const walletHolding = (coins: ReturnType<typeof coin>[]) => {
    const getSpendableVtxos = vi.fn(async (f?: { withRecoverable?: boolean }) =>
        coins.filter((c) => !c.isSwept || f?.withRecoverable !== false),
    );
    const registerCollabExit = vi.fn(async () => ({ address: ARK_ADDR }));
    return {
        dustAmount: 330n,
        arkProvider: { getInfo: async () => ({ fees: { intentFee: {}, txFeeRate: "1" } }) },
        getAddress: async () => ARK_ADDR,
        getOperatorInfo: async () => ({
            utxoMinAmount: 0n,
            utxoMaxAmount: -1n,
            vtxoMaxAmount: -1n,
        }),
        getSpendableVtxos,
        send: vi.fn(async ({ amount }: { amount: number }) => {
            selectVirtualCoins(
                (await getSpendableVtxos({ withRecoverable: false })) as never,
                amount,
            );
            return "txFUND";
        }),
        settle: vi.fn(async () => "txSETTLE"),
        registerCollabExit,
        getExecutorManager: async () => ({
            supportsCollabExit: async () => true,
            registerCollabExit,
        }),
    } as any;
};

const pay = async (wallet: any) => {
    const quote = await createDefaultPaymentRouter(wallet).route({ raw: BTC_ADDR, amount: 20_000 });
    return { railId: quote.railId, result: await (await quote.send()).settled() };
};

describe("collab-exit funding", () => {
    it("leaves an exit only swept coins can fund to the interactive offboard", async () => {
        const w = walletHolding([coin("11", 100_000, true)]);
        expect(await pay(w)).toEqual({
            railId: "onchain",
            result: { railId: "onchain", txid: "txSETTLE" },
        });
        expect(w.registerCollabExit).not.toHaveBeenCalled();
    });

    it("counts no swept coin towards a mixed balance", async () => {
        const w = walletHolding([coin("11", 15_000, false), coin("22", 85_000, true)]);
        expect((await pay(w)).railId).toBe("onchain");
    });

    it("still takes an exit the spendable coins cover", async () => {
        const w = walletHolding([coin("11", 100_000, false)]);
        expect((await pay(w)).railId).toBe("collab-exit");
        expect(w.send).toHaveBeenCalledWith({ address: ARK_ADDR, amount: 20_000 });
    });
});
