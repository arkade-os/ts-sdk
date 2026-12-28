import { hex } from "@scure/base";
import { describe, expect, it, vi } from "vitest";
import { ArkAddress, SendDeadlineExceededError, type SendParams } from "../../src";
import { collabExitRail, CollabExitReturnedError } from "../../src/payment/rails/collabExit";
import type { CollabExitStatus } from "../../src/wallet/executor";
import { assertSendDeadline } from "../../src/wallet/sendDeadline";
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

/** What the exit's contract reports, unless a test says otherwise: the Executor exited the coin. */
const exited: CollabExitStatus = { status: "exited", txid: "txBATCH" };

const executor = (supported = true) => ({
    supportsCollabExit: vi.fn(async () => supported),
    registerCollabExit: vi.fn(
        async (_destination: string, _options: { maxFee: number }) =>
            ({ address: contract }) as never,
    ),
    collabExitStatus: vi.fn(
        async (_address: string, _fundingTxid: string): Promise<CollabExitStatus> => exited,
    ),
});

/** The contract manager's events: `emit` delivers one to every subscriber. */
const events = () => {
    const listeners = new Set<(event: unknown) => void>();
    return {
        listeners,
        manager: {
            onContractEvent: vi.fn((listener: (event: unknown) => void) => {
                listeners.add(listener);
                return () => listeners.delete(listener);
            }),
        },
        emit: (event: unknown) => [...listeners].forEach((listener) => listener(event)),
    };
};
const contractScript = hex.encode(ArkAddress.decode(contract).pkScript);
/** The result of a payment that funded `contract`: what an app needs to ask after a restart. */
const funded = { railId: "collab-exit", txid: "txFUND", contractAddress: contract };

const rail = (ex: ReturnType<typeof executor> | null = executor()) =>
    collabExitRail({ executor: async () => ex ?? undefined });

/** What the operator advertises; `-1` is unlimited. */
const limits = (l: { utxoMin?: bigint; utxoMax?: bigint; vtxoMax?: bigint } = {}) => ({
    utxoMinAmount: l.utxoMin ?? 0n,
    utxoMaxAmount: l.utxoMax ?? -1n,
    vtxoMaxAmount: l.vtxoMax ?? -1n,
    fees: fees as unknown,
});

const ctx = (
    send = vi.fn(async () => "txFUND"),
    coins: unknown[] = [lasting(100_000)],
    operator = limits(),
    manager: object = events().manager,
): RouterContext => ({
    wallet: {
        send,
        getSpendableVtxos: async () => coins,
        getOperatorInfo: async () => operator,
        getContractManager: async () => manager,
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
        const holding = (value: number) => ctx(undefined, [lasting(value)]);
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
        expect(await named(lasting(20_000))).toBe(true);
        expect(await named(lasting(5_000))).toBe(false);
        expect(await named(lasting(20_000), lasting(20_000, { isSwept: true }))).toBe(false);
    });

    describe("the funding coins' expiry", () => {
        const req = { raw: segwit, amount: 10_000 };
        const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000);
        const expiring = (minutes: number, value = 100_000) => ({
            value,
            expiresAt: inMinutes(minutes),
        });

        it("leaves a coin that expires within 75 minutes out of the balance", async () => {
            const r = rail();
            expect(await r.available!(req, ctx(undefined, [expiring(70)]))).toBe(false);
            expect(await r.available!(req, ctx(undefined, [expiring(80)]))).toBe(true);
            // 5,000 + 100,000 would cover it; only the 5,000 that lasts counts
            expect(
                await r.available!(req, ctx(undefined, [expiring(70), expiring(80, 5_000)])),
            ).toBe(false);
        });

        it("refuses a coin whose expiry is a height or unknown", async () => {
            const r = rail();
            expect(
                await r.available!(
                    req,
                    ctx(undefined, [{ value: 100_000, expiresAtHeight: 9_999 }]),
                ),
            ).toBe(false);
            expect(await r.available!(req, ctx(undefined, [{ value: 100_000 }]))).toBe(false);
        });

        it("drops itself for a named coin under the floor, whatever else is named", async () => {
            const named = (...coins: unknown[]) =>
                rail().available!({ ...req, selectedVtxos: coins as never }, ctx());
            expect(await named(expiring(80), expiring(70))).toBe(false);
            expect(await named(expiring(80))).toBe(true);
        });

        it("passes the floor and a deadline to send, for the named coins and the unselected alike", async () => {
            const send = vi.fn(async () => "txFUND");
            const quote = await rail().quote(req, ctx(send));
            // A quote held past the margin: both count from the send, not the quote.
            vi.useFakeTimers({ toFake: ["Date"] });
            vi.setSystemTime(Date.now() + 30 * 60_000);
            const now = Math.floor(Date.now() / 1000);
            try {
                await (await quote.send()).settled();
            } finally {
                vi.useRealTimers();
            }
            const [[params]] = send.mock.calls as unknown as [[SendParams]];
            expect(params.inputExpiryFloor).toEqual({ kind: "time", value: BigInt(now + 75 * 60) });
            // 70 minutes under the floor: the reclaim's hour and its loop
            expect(params.validUntil).toBe(now + 5 * 60);

            const coin = lasting(20_000);
            const named = await rail().quote({ ...req, selectedVtxos: [coin] as never }, ctx(send));
            await (await named.send()).settled();
            expect(send).toHaveBeenLastCalledWith({
                recipients: [{ address: contract, amount: 10_304 }],
                selectedVtxos: [coin],
                inputExpiryFloor: { kind: "time", value: expect.any(BigInt) },
                validUntil: expect.any(Number),
            });
        });

        it("fails with nothing sent when the send waits past its deadline", async () => {
            // the wallet's own check, after its lock was held for six minutes
            const send = vi.fn(async ({ validUntil }: SendParams) => {
                vi.setSystemTime(Date.now() + 6 * 60_000);
                assertSendDeadline(validUntil);
                return "txFUND";
            });
            const quote = await rail().quote(req, ctx(send as never));
            vi.useFakeTimers({ toFake: ["Date"] });
            try {
                const handle = await quote.send();
                const seen: string[] = [];
                handle.subscribe((u) => seen.push(u.status));
                await expect(handle.settled()).rejects.toThrow(SendDeadlineExceededError);
                expect(seen).toEqual(["pending", "failed"]);
            } finally {
                vi.useRealTimers();
            }
        });

        it("registers nothing when the coins fall under the floor between the quote and the send", async () => {
            const ex = executor();
            const send = vi.fn(async () => "txFUND");
            const quote = await rail(ex).quote(req, ctx(send, [expiring(80)]));
            vi.useFakeTimers({ toFake: ["Date"] });
            vi.setSystemTime(Date.now() + 10 * 60_000);
            try {
                await expect((await quote.send()).settled()).rejects.toThrow("outlive the reclaim");
            } finally {
                vi.useRealTimers();
            }
            expect(ex.registerCollabExit).not.toHaveBeenCalled();
            expect(send).not.toHaveBeenCalled();
        });
    });

    it("quotes the executor's intent fee, then funds the contract with it after registering", async () => {
        const ex = executor();
        const send = vi.fn(async () => "txFUND");
        const quote = await rail(ex).quote({ raw: segwit, amount: 10_000 }, ctx(send));
        expect(quote).toMatchObject({ amount: 10_000, fee: 304, total: 10_304 });

        const handle = await quote.send();
        expect(await handle.settled()).toEqual(funded);
        expect(handle.status).toBe("settled");
        expect(ex.registerCollabExit).toHaveBeenCalledWith(segwit, { maxFee: 804 });
        expect(send).toHaveBeenCalledWith({
            recipients: [{ address: contract, amount: 10_304 }],
            inputExpiryFloor: { kind: "time", value: expect.any(BigInt) },
            validUntil: expect.any(Number),
        });
        expect(ex.registerCollabExit.mock.invocationCallOrder[0]).toBeLessThan(
            send.mock.invocationCallOrder[0],
        );
    });

    it("prices an expiry-based fee program on the funding's earliest input", async () => {
        const soon = { value: 100_000, expiresAt: new Date(Date.now() + 80 * 60_000) };
        const late = { value: 100_000, expiresAt: new Date(Date.now() + 86_400_000) };
        const wallet = ctx(undefined, [late, soon], {
            ...limits(),
            fees: { intentFee: { offchainInput: "expiry - now() < 7200.0 ? 50.0 : 10.0" } },
        });
        expect((await rail().quote({ raw: segwit, amount: 10_000 }, wallet)).fee).toBe(50);
        const named = { raw: segwit, amount: 10_000, selectedVtxos: [late] as never };
        expect((await rail().quote(named, wallet)).fee).toBe(10);
    });

    it("does not fund the contract when the executor refuses the registration", async () => {
        const ex = executor();
        ex.registerCollabExit.mockRejectedValueOnce(new Error("refused"));
        const send = vi.fn(async () => "txFUND");
        const quote = await rail(ex).quote({ raw: segwit, amount: 10_000 }, ctx(send));
        await expect((await quote.send()).settled()).rejects.toThrow("refused");
        expect(send).not.toHaveBeenCalled();
    });

    describe("the outcome of the exit", () => {
        const req = { raw: segwit, amount: 10_000 };
        /** A payment whose contract reports `statuses` in turn, the last one for good. */
        const paying = async (...statuses: CollabExitStatus[]) => {
            const ex = executor();
            return payingThrough(ex, ...statuses);
        };
        const payingThrough = async (
            ex: ReturnType<typeof executor>,
            ...statuses: CollabExitStatus[]
        ) => {
            const feed = [...statuses];
            ex.collabExitStatus.mockImplementation(async () =>
                feed.length > 1 ? feed.shift()! : feed[0],
            );
            const world = events();
            const quote = await rail(ex).quote(
                req,
                ctx(undefined, undefined, limits(), world.manager),
            );
            const updates: { status: string; result?: unknown; error?: unknown }[] = [];
            const handle = await quote.send();
            handle.subscribe((u) => updates.push(u));
            // subscribe replays the current update
            updates.length = 0;
            return { ex, world, handle, updates };
        };
        const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

        it("reports sent with the funding txid, then settled when the executor exits the coin", async () => {
            const { ex, world, handle, updates } = await paying({ status: "pending" }, exited);
            await flush();
            expect(handle.status).toBe("sent");
            expect(updates).toEqual([{ status: "sent", result: funded }]);
            expect(ex.collabExitStatus).toHaveBeenCalledWith(contract, "txFUND");

            world.emit({ type: "vtxo_spent", contractScript, vtxos: [], timestamp: 1 });
            expect(await handle.settled()).toEqual(funded);
            expect(updates.map((u) => u.status)).toEqual(["sent", "settled"]);
            expect(world.listeners.size).toBe(0);
        });

        it("fails with CollabExitReturnedError and the return txid when the wallet takes the coin back", async () => {
            const { world, handle, updates } = await paying(
                { status: "pending" },
                { status: "returned", txid: "txBACK" },
            );
            await flush();
            world.emit({ type: "vtxo_received", contractScript, vtxos: [], timestamp: 1 });
            const error = await handle.settled().catch((e) => e);
            expect(error).toBeInstanceOf(CollabExitReturnedError);
            expect(error.txid).toBe("txBACK");
            expect(handle.status).toBe("failed");
            expect(updates.map((u) => u.status)).toEqual(["sent", "failed"]);
            expect(world.listeners.size).toBe(0);
        });

        it("keeps waiting through events that leave the coin pending, other contracts' and its own", async () => {
            const { ex, world, handle } = await paying({ status: "pending" });
            await flush();
            const reads = ex.collabExitStatus.mock.calls.length;
            world.emit({
                type: "vtxo_spent",
                contractScript: "00".repeat(34),
                vtxos: [],
                timestamp: 1,
            });
            await flush();
            expect(ex.collabExitStatus.mock.calls.length).toBe(reads);
            world.emit({ type: "vtxo_spent", contractScript, vtxos: [], timestamp: 1 });
            await flush();
            expect(ex.collabExitStatus.mock.calls.length).toBe(reads + 1);
            expect(handle.status).toBe("sent");
        });

        describe("without an event", () => {
            const MINUTE = 60 * 1000;
            const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
            const withTimers = async (body: () => Promise<void>) => {
                vi.useFakeTimers();
                try {
                    await body();
                } finally {
                    vi.useRealTimers();
                }
            };

            it("reads again every minute and settles an exit no event announced", async () => {
                await withTimers(async () => {
                    const { ex, handle } = await paying({ status: "pending" }, exited);
                    await tick(0);
                    expect(handle.status).toBe("sent");
                    await tick(MINUTE);
                    expect(handle.status).toBe("settled");
                    expect(ex.collabExitStatus).toHaveBeenCalledTimes(2);
                });
            });

            it("stops reading once the payment ended", async () => {
                await withTimers(async () => {
                    const { ex, handle } = await paying({ status: "pending" }, exited);
                    await tick(MINUTE);
                    await handle.settled();
                    const reads = ex.collabExitStatus.mock.calls.length;
                    await tick(10 * MINUTE);
                    expect(ex.collabExitStatus.mock.calls.length).toBe(reads);
                });
            });

            it("stops reading once the wallet is disposed", async () => {
                await withTimers(async () => {
                    const { ex, world } = await paying({ status: "pending" });
                    await tick(MINUTE);
                    const reads = ex.collabExitStatus.mock.calls.length;
                    Object.assign(world.manager, { isDisposed: true });
                    await tick(10 * MINUTE);
                    expect(ex.collabExitStatus.mock.calls.length).toBe(reads);
                });
            });

            it("still reads after an app was suspended for hours", async () => {
                await withTimers(async () => {
                    const { handle } = await paying({ status: "pending" }, exited);
                    await tick(0);
                    // the clock moves, the timers do not
                    vi.setSystemTime(Date.now() + 24 * 60 * MINUTE);
                    await tick(MINUTE);
                    expect(handle.status).toBe("settled");
                });
            });

            it("stops reading, and listening, after three hours", async () => {
                await withTimers(async () => {
                    const { ex, world } = await paying({ status: "pending" });
                    await tick(3 * 60 * MINUTE);
                    expect(world.listeners.size).toBe(0);
                    const reads = ex.collabExitStatus.mock.calls.length;
                    await tick(10 * MINUTE);
                    expect(ex.collabExitStatus.mock.calls.length).toBe(reads);
                });
            });
        });

        it("leaves a payment pending when the wallet is disposed as the contract is funded", async () => {
            const ex = executor();
            const manager = {
                isDisposed: false,
                // as the service-worker proxy does once its wallet is disposed
                onContractEvent: vi.fn(() => {
                    throw new Error("Service worker wallet is disposed");
                }),
            };
            const quote = await rail(ex).quote(req, ctx(undefined, undefined, limits(), manager));
            const handle = await quote.send();
            handle.subscribe((u) => {
                if (u.status === "sent") manager.isDisposed = true;
            });
            await flush();

            expect(handle.status).toBe("sent");
            expect(ex.collabExitStatus).not.toHaveBeenCalled();
        });

        it("does not fail a payment whose status could not be read", async () => {
            const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
            try {
                const ex = executor();
                ex.collabExitStatus.mockRejectedValueOnce(new Error("repository down"));
                const { world, handle } = await payingThrough(ex, exited);
                await flush();
                expect(handle.status).toBe("sent");
                world.emit({ type: "connection_reset", timestamp: 1 });
                await handle.settled();
                expect(handle.status).toBe("settled");
            } finally {
                warn.mockRestore();
            }
        });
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
            const getOperatorInfo = vi.fn(async () => limits());
            const base = ctx();
            const wallet = { ...base, wallet: { ...base.wallet, getOperatorInfo } } as never;
            const own = rail();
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
                    ctx(undefined, [lasting(1_000_000)], limits({ utxoMax: -1n })),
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
        const registered = async (amount: number, operator = limits(), intentFee = {}) => {
            const ex = executor();
            const quote = await rail(ex).quote(
                { raw: segwit, amount },
                ctx(undefined, undefined, { ...operator, fees: { intentFee } }),
            );
            await (await quote.send()).settled();
            const { maxFee } = ex.registerCollabExit.mock.calls[0][1];
            // what the contract enforces: the payout is the funded total less `maxFee` at worst
            expect(quote.minAmount).toBe(quote.total - maxFee);
            return { fee: quote.fee, maxFee, minAmount: quote.minAmount };
        };

        it("allows 500 sats over a quote of nothing", async () => {
            expect(await registered(10_000)).toEqual({
                fee: 0,
                maxFee: 500,
                minAmount: 9_500,
            });
        });

        it("allows twice a quote over 500 sats", async () => {
            expect(await registered(10_000, limits(), { onchainOutput: "800.0" })).toEqual({
                fee: 800,
                maxFee: 1_600,
                minAmount: 9_200,
            });
        });

        it("caps it so the payout stays at the operator's minimum", async () => {
            // 600 sats can lose only 54 before it is under the 546 floor
            expect(await registered(600)).toEqual({ fee: 0, maxFee: 54, minAmount: 546 });
            expect(await registered(546)).toEqual({ fee: 0, maxFee: 0, minAmount: 546 });
            const floor = limits({ utxoMin: 1_000n });
            expect(await registered(1_200, floor)).toEqual({
                fee: 0,
                maxFee: 200,
                minAmount: 1_000,
            });
        });
    });

    it("leaves an Arkade address to the ark rail", () => {
        expect(rail().match({ raw: arkAddr }, ctx())).toBe(false);
    });
});
