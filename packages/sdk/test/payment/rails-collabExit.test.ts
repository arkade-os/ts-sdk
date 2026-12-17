import { describe, expect, it, vi } from "vitest";
import { ArkAddress } from "../../src";
import { collabExitRail } from "../../src/payment/rails/collabExit";
import type { RouterContext } from "../../src/payment/types";

const segwit = "bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080";
const legacy = "mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn";
const arkAddr = new ArkAddress(new Uint8Array(32).fill(1), new Uint8Array(32).fill(2)).encode();
const contract = new ArkAddress(new Uint8Array(32).fill(1), new Uint8Array(32).fill(3)).encode();

const fees = { intentFee: { onchainOutput: "200.0", offchainInput: "amount * 0.01" } };

const executor = (supported = true) => ({
    supportsCollabExit: vi.fn(async () => supported),
    registerCollabExit: vi.fn(async () => ({ address: contract }) as never),
});

const rail = (ex: ReturnType<typeof executor> | null = executor()) =>
    collabExitRail({ feeInfo: async () => fees as never, executor: async () => ex ?? undefined });

const ctx = (
    send = vi.fn(async () => "txFUND"),
    coins: unknown[] = [{ value: 100_000 }],
): RouterContext => ({
    wallet: { send, getSpendableVtxos: async () => coins } as never,
    prefs: {},
});

describe("collabExitRail", () => {
    it("is available for a segwit address with an executor that has the template", async () => {
        expect(await rail().available!({ raw: segwit, amount: 10_000 }, ctx())).toBe(true);
    });

    it.each([
        ["a legacy address", rail(), { raw: legacy, amount: 10_000 }],
        ["an amount under dust", rail(), { raw: segwit, amount: 500 }],
        ["no amount", rail(), { raw: segwit }],
        ["no executor", rail(null), { raw: segwit, amount: 10_000 }],
        [
            "an executor without the template",
            rail(executor(false)),
            { raw: segwit, amount: 10_000 },
        ],
    ])("drops itself for %s", async (_, r, req) => {
        expect(await r.available!(req, ctx())).toBe(false);
    });

    it("needs coins that cover the fee on top of the amount", async () => {
        const req = { raw: segwit, amount: 10_000 };
        const holding = (value: number) => ctx(undefined, [{ value }]);
        expect(await rail().available!(req, holding(10_303))).toBe(false);
        expect(await rail().available!(req, holding(10_304))).toBe(true);
    });

    it("counts only the named coins, and none when one cannot be spent offchain", async () => {
        const named = (...coins: unknown[]) =>
            rail().available!(
                { raw: segwit, amount: 10_000, selectedVtxos: coins as never },
                ctx(),
            );
        expect(await named({ value: 20_000 })).toBe(true);
        expect(await named({ value: 5_000 })).toBe(false);
        expect(await named({ value: 20_000 }, { value: 20_000, isSwept: true })).toBe(false);
    });

    it("quotes the executor's intent fee, then funds the contract with it after registering", async () => {
        const ex = executor();
        const send = vi.fn(async () => "txFUND");
        const quote = await rail(ex).quote({ raw: segwit, amount: 10_000 }, ctx(send));
        expect(quote).toMatchObject({ amount: 10_000, fee: 304, total: 10_304 });

        const handle = await quote.send();
        expect(await handle.settled()).toEqual({ railId: "collab-exit", txid: "txFUND" });
        expect(handle.status).toBe("sent");
        expect(ex.registerCollabExit).toHaveBeenCalledWith(segwit, { maxFee: 608 });
        expect(send).toHaveBeenCalledWith({ address: contract, amount: 10_304 });
        expect(ex.registerCollabExit.mock.invocationCallOrder[0]).toBeLessThan(
            send.mock.invocationCallOrder[0],
        );
    });

    it("prices an expiry-based fee program on the funding's earliest input", async () => {
        const soon = { expiresAt: new Date(Date.now() + 60_000) };
        const late = { expiresAt: new Date(Date.now() + 86_400_000) };
        const r = collabExitRail({
            feeInfo: async () =>
                ({
                    intentFee: { offchainInput: "expiry - now() < 3600.0 ? 50.0 : 10.0" },
                }) as never,
            executor: async () => executor(),
        });
        const wallet = ctx(undefined, [late, soon]);
        expect((await r.quote({ raw: segwit, amount: 10_000 }, wallet)).fee).toBe(50);
        const named = { raw: segwit, amount: 10_000, selectedVtxos: [late] as never };
        expect((await r.quote(named, wallet)).fee).toBe(10);
    });

    it("does not fund the contract when the executor refuses the registration", async () => {
        const ex = executor();
        ex.registerCollabExit.mockRejectedValueOnce(new Error("refused"));
        const send = vi.fn(async () => "txFUND");
        const quote = await rail(ex).quote({ raw: segwit, amount: 10_000 }, ctx(send));
        await expect((await quote.send()).settled()).rejects.toThrow("refused");
        expect(send).not.toHaveBeenCalled();
    });

    it("leaves an Arkade address to the ark rail", () => {
        expect(rail().match({ raw: arkAddr }, ctx())).toBe(false);
    });
});
