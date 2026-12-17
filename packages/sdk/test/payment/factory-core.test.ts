import { describe, it, expect, vi } from "vitest";
import { ArkAddress } from "../../src";
import { AmbiguousRouteError, createDefaultPaymentRouter } from "../../src/payment";

const arkAddr = new ArkAddress(new Uint8Array(32).fill(1), new Uint8Array(32).fill(2)).encode();
const btcAddr = "bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080";

// The onchain rail prices the offboard at quote time, so it needs fee info.
const wallet = (
    executor?: { supportsCollabExit: () => Promise<boolean> },
    canSendOnchain?: (params: unknown) => Promise<boolean>,
) =>
    ({
        ...(canSendOnchain ? { canSendOnchain } : {}),
        arkProvider: {
            getInfo: vi.fn().mockResolvedValue({ fees: { intentFee: {}, txFeeRate: "1" } }),
        },
        getExecutorManager: vi.fn().mockResolvedValue(executor),
        getSpendableVtxos: vi.fn().mockResolvedValue([{ value: 100_000 }]),
        getOperatorInfo: async () => ({
            utxoMinAmount: 0n,
            utxoMaxAmount: -1n,
            vtxoMaxAmount: -1n,
        }),
    }) as any;

describe("createDefaultPaymentRouter(wallet)", () => {
    it("registers ark + onchain rails, ranked by the default priority", async () => {
        const router = createDefaultPaymentRouter(wallet());
        const opts = await router.options({ raw: `bitcoin:${btcAddr}?ark=${arkAddr}` });
        expect(opts.map((o) => o.railId)).toEqual(["ark", "onchain"]);
    });

    it("routes a bare ark address to ark and a bare BTC address to onchain", async () => {
        const router = createDefaultPaymentRouter(wallet());
        expect((await router.route({ raw: arkAddr, amount: 500 })).railId).toBe("ark");
        expect((await router.route({ raw: btcAddr, amount: 500 })).railId).toBe("onchain");
    });

    it("ranks the executor's exit ahead of the interactive one for a wallet with an executor", async () => {
        const router = createDefaultPaymentRouter(wallet({ supportsCollabExit: async () => true }));
        const opts = await router.options({ raw: btcAddr, amount: 10_000 });
        expect(opts.map((o) => o.railId)).toEqual(["collab-exit", "onchain"]);
    });

    it("keeps the exit interactive for a wallet without an executor", async () => {
        const opts = await createDefaultPaymentRouter(wallet()).options({
            raw: btcAddr,
            amount: 10_000,
        });
        expect(opts.map((o) => o.railId)).toEqual(["onchain"]);
    });

    describe("with an executor", () => {
        const up = { supportsCollabExit: async () => true };
        const request = { raw: btcAddr, amount: 10_000 };

        it("leaves a send the onchain coins can pay to onchain", async () => {
            const router = createDefaultPaymentRouter(wallet(up, async () => true));
            expect((await router.options(request)).map((o) => o.railId)).toEqual(["onchain"]);
            expect((await router.route(request)).railId).toBe("onchain");
        });

        it("takes collab-exit when the onchain coins are too few", async () => {
            const router = createDefaultPaymentRouter(wallet(up, async () => false));
            expect((await router.route(request)).railId).toBe("collab-exit");
        });

        it("takes collab-exit when the caller names the coins", async () => {
            const router = createDefaultPaymentRouter(wallet(up, async () => true));
            const named = {
                ...request,
                selectedVtxos: [
                    { value: 100_000, expiresAt: new Date(Date.now() + 2 * 3_600_000) },
                ],
            } as never;
            const opts = await router.options(named);
            expect(opts.map((o) => o.railId)).toContain("collab-exit");
        });

        it("takes collab-exit from a wallet that cannot say", async () => {
            expect((await createDefaultPaymentRouter(wallet(up)).route(request)).railId).toBe(
                "collab-exit",
            );
        });

        it("throws under require-choice, naming both rails", async () => {
            const router = createDefaultPaymentRouter(wallet(up));
            const err = await router.route(request, { tieBreak: "require-choice" }).catch((e) => e);
            expect(err).toBeInstanceOf(AmbiguousRouteError);
            expect(err.message).toContain("collab-exit");
            expect(err.message).toContain("onchain");
        });
    });
});
