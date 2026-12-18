import { describe, expect, it, vi } from "vitest";
import { ArkAddress } from "../../src";
import { collabExitRail } from "../../src/payment/rails/collabExit";
import type { RouterContext } from "../../src/payment/types";

const segwit = "bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080";
const legacy = "mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn";
const arkAddr = new ArkAddress(new Uint8Array(32).fill(1), new Uint8Array(32).fill(2)).encode();
const contract = new ArkAddress(new Uint8Array(32).fill(1), new Uint8Array(32).fill(3)).encode();

/** A coin that outlives the reclaim: the rail funds only with those. */
const lasting = (value: number, extra: object = {}) => ({
    value,
    expiresAt: new Date(Date.now() + 2 * 3_600_000),
    ...extra,
});

const fees = { intentFee: { onchainOutput: "200.0", offchainInput: "amount * 0.01" } };

const executor = (supported = true) => ({
    supportsCollabExit: vi.fn(async () => supported),
    registerCollabExit: vi.fn(
        async (_destination: string, _options: { maxFee: number }) =>
            ({ address: contract }) as never,
    ),
});

const rail = (ex: ReturnType<typeof executor> | null = executor()) =>
    collabExitRail({ feeInfo: async () => fees as never, executor: async () => ex ?? undefined });

/** What the operator advertises; `-1` is unlimited. */
const limits = (l: { utxoMin?: bigint; utxoMax?: bigint; vtxoMax?: bigint } = {}) => ({
    utxoMinAmount: l.utxoMin ?? 0n,
    utxoMaxAmount: l.utxoMax ?? -1n,
    vtxoMaxAmount: l.vtxoMax ?? -1n,
});

const ctx = (
    send = vi.fn(async () => "txFUND"),
    coins: unknown[] = [{ value: 100_000 }],
    operator = limits(),
): RouterContext => ({
    wallet: {
        send,
        getSpendableVtxos: async () => coins,
        getOperatorInfo: async () => operator,
    } as never,
    prefs: {},
});

/** `ctx()` whose wallet also answers `canSendOnchain`. */
const withOnchain = (canSendOnchain: (params: unknown) => Promise<boolean>): RouterContext => {
    const base = ctx();
    return { ...base, wallet: { ...base.wallet, canSendOnchain } as never };
};

describe("collabExitRail", () => {
    describe("when onchain coins can pay", () => {
        const request = { raw: segwit, amount: 10_000 };

        it("drops itself, asking with the destination and amount", async () => {
            const can = vi.fn(async (_params: unknown) => true);
            expect(await rail().available!(request, withOnchain(can))).toBe(false);
            expect(can).toHaveBeenCalledWith({ outputs: [{ address: segwit, amount: 10_000 }] });
        });

        it("stays available when the coins cannot pay", async () => {
            expect(
                await rail().available!(
                    request,
                    withOnchain(async () => false),
                ),
            ).toBe(true);
        });

        it("stays available for named selectedVtxos, which skip the direct path", async () => {
            const can = vi.fn(async () => true);
            const named = { ...request, selectedVtxos: [lasting(100_000)] } as never;
            expect(await rail().available!(named, withOnchain(can))).toBe(true);
            expect(can).not.toHaveBeenCalled();
        });

        it("stays available when the answer fails", async () => {
            const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
            const failing = withOnchain(async () => {
                throw new Error("offline");
            });
            expect(await rail().available!(request, failing)).toBe(true);
            warn.mockRestore();
        });

        it("asks only once the cheap checks pass", async () => {
            const can = vi.fn(async () => true);
            const poor = {
                ...withOnchain(can),
                wallet: { ...ctx(vi.fn(), [lasting(100)]).wallet, canSendOnchain: can },
            };
            expect(await rail().available!(request, poor as never)).toBe(false);
            expect(await rail(null).available!(request, withOnchain(can))).toBe(false);
            expect(await rail().available!({ raw: legacy, amount: 10_000 }, withOnchain(can))).toBe(
                false,
            );
            expect(can).not.toHaveBeenCalled();
        });
    });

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

    it("counts no swept coin, which send cannot spend", async () => {
        const getSpendableVtxos = vi.fn(async () => [lasting(100_000)]);
        const base = ctx();
        const wallet = { ...base.wallet, getSpendableVtxos } as never;
        await rail().available!({ raw: segwit, amount: 10_000 }, { ...base, wallet });
        expect(getSpendableVtxos).toHaveBeenCalledWith({
            withRecoverable: false,
            genericallySpendableOnly: true,
        });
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

    describe("the operator's limits", () => {
        const req = { raw: segwit, amount: 10_000 };
        const under = (operator: ReturnType<typeof limits>) => ctx(undefined, undefined, operator);

        it("does not ask the operator for a wallet without an executor", async () => {
            const getOperatorInfo = vi.fn();
            const wallet = { wallet: { getOperatorInfo }, prefs: {} } as never;
            const req = { raw: segwit, amount: 10_000 };
            expect(await rail(null).available!(req, wallet)).toBe(false);
            expect(getOperatorInfo).not.toHaveBeenCalled();
        });

        it("does not ask the operator for an executor without the template", async () => {
            const getOperatorInfo = vi.fn();
            const wallet = { wallet: { getOperatorInfo }, prefs: {} } as never;
            expect(await rail(executor(false)).available!(req, wallet)).toBe(false);
            expect(getOperatorInfo).not.toHaveBeenCalled();
        });

        it("reads the operator once, for its limits and its fee schedule alike", async () => {
            const getOperatorInfo = vi.fn(async () => ({ ...limits(), fees }));
            const base = ctx();
            const wallet = { ...base, wallet: { ...base.wallet, getOperatorInfo } } as never;
            const own = collabExitRail({ executor: async () => executor() });
            expect(await own.available!(req, wallet)).toBe(true);
            expect(getOperatorInfo).toHaveBeenCalledTimes(1);
            expect(await own.quote(req, wallet)).toMatchObject({ fee: 304 });
            expect(getOperatorInfo).toHaveBeenCalledTimes(2);
        });

        it("drops itself under the payout floor, the larger of dust and utxoMinAmount", async () => {
            expect(await rail().available!(req, under(limits({ utxoMin: 10_000n })))).toBe(true);
            expect(await rail().available!(req, under(limits({ utxoMin: 10_001n })))).toBe(false);
            expect(await rail().available!({ ...req, amount: 546 }, under(limits()))).toBe(true);
            expect(await rail().available!({ ...req, amount: 545 }, under(limits()))).toBe(false);
        });

        it("drops itself over utxoMaxAmount, and takes any amount with -1", async () => {
            expect(await rail().available!(req, under(limits({ utxoMax: 10_000n })))).toBe(true);
            expect(await rail().available!(req, under(limits({ utxoMax: 9_999n })))).toBe(false);
            expect(await rail().available!(req, under(limits({ utxoMax: 0n })))).toBe(false);
            expect(
                await rail().available!(
                    { ...req, amount: 99_000 },
                    ctx(undefined, [{ value: 1_000_000 }], limits({ utxoMax: -1n })),
                ),
            ).toBe(true);
        });

        it("drops itself when amount plus fee is more than one coin may hold", async () => {
            // fee 304 at 10,000
            expect(await rail().available!(req, under(limits({ vtxoMax: 10_304n })))).toBe(true);
            expect(await rail().available!(req, under(limits({ vtxoMax: 10_303n })))).toBe(false);
        });

        it("makes quote() throw on the same conditions", async () => {
            await expect(rail().quote(req, under(limits({ utxoMin: 10_001n })))).rejects.toThrow(
                "minimum",
            );
            await expect(rail().quote(req, under(limits({ utxoMax: 9_999n })))).rejects.toThrow(
                "maximum",
            );
            await expect(rail().quote(req, under(limits({ vtxoMax: 10_303n })))).rejects.toThrow(
                "coin maximum",
            );
        });
    });

    describe("the fee headroom", () => {
        const registered = async (amount: number, operator = limits()) => {
            const ex = executor();
            const r = collabExitRail({
                feeInfo: async () => ({ intentFee: {} }) as never,
                executor: async () => ex,
            });
            const quote = await r.quote(
                { raw: segwit, amount },
                ctx(undefined, undefined, operator),
            );
            await (await quote.send()).settled();
            return { fee: quote.fee, maxFee: ex.registerCollabExit.mock.calls[0][1].maxFee };
        };

        it("allows 500 sats over a quote of nothing", async () => {
            expect(await registered(10_000)).toEqual({ fee: 0, maxFee: 500 });
        });

        it("caps it so the payout stays at the operator's minimum", async () => {
            // 600 sats can lose only 54 before it is under the 546 floor
            expect(await registered(600)).toEqual({ fee: 0, maxFee: 54 });
            expect(await registered(546)).toEqual({ fee: 0, maxFee: 0 });
            const floor = limits({ utxoMin: 1_000n });
            expect(await registered(1_200, floor)).toEqual({ fee: 0, maxFee: 200 });
        });
    });

    it("leaves an Arkade address to the ark rail", () => {
        expect(rail().match({ raw: arkAddr }, ctx())).toBe(false);
    });
});
