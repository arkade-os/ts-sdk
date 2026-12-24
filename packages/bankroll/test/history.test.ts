import { describe, expect, it } from "vitest";
import { elasticEquity, orderElasticMoves } from "../src";

const coin = (id: number, vout: number, time = 0) => ({
    txid: id.toString(16).padStart(64, "0"),
    vout,
    createdAt: new Date(time),
});

describe("elastic vault equity", () => {
    const bank = { outpoint: coin(1, 0), navSats: 80n, supply: 123n, activeCount: 1 };
    const active = {
        outpoint: coin(2, 0),
        navSats: 20n,
        supply: 100n,
        lockedSats: 50n,
        valueSats: 400n,
    };
    const parked = { outpoint: coin(1, 2), navSats: 0n, supply: 50n, valueSats: 330n };

    it("uses only committed NAV and current treasury supply across all controls", () => {
        expect(elasticEquity(bank, [active, parked], 2)).toEqual({ navSats: 100n, supply: 123n });
        const navSats = 1n << 54n;
        const treasury = { ...bank, navSats, activeCount: 0 };
        expect(elasticEquity(treasury, [parked], 1)).toEqual({ navSats, supply: 123n });
    });

    it("rejects stale treasury and game tips even when the active count is unchanged", () => {
        const unspent = [bank.outpoint, active.outpoint, parked.outpoint];
        const heads = [active, parked];
        expect(elasticEquity(bank, heads, 2, unspent)).toEqual({ navSats: 100n, supply: 123n });
        const moved = { ...active, outpoint: coin(3, 0), navSats: 50n };
        expect(elasticEquity(bank, [moved, parked], 2, unspent)).toBeUndefined();
        expect(elasticEquity({ ...bank, outpoint: coin(1, 1) }, heads, 2, unspent)).toBeUndefined();
        expect(
            elasticEquity(bank, heads, 2, [bank.outpoint, parked.outpoint, active.outpoint]),
        ).toBeUndefined();
        expect(elasticEquity(bank, heads, 2, unspent.slice(1))).toBeUndefined();
        expect(elasticEquity(bank, heads, 2, [...unspent, coin(4, 0)])).toBeUndefined();
        expect(elasticEquity(bank, heads, 2, null as never)).toBeUndefined();
        const missing = [undefined as never, ...unspent.slice(1)];
        expect(elasticEquity(bank, heads, 2, missing)).toBeUndefined();
    });

    it("requires the full control set, including parked slots and the treasury", () => {
        expect(elasticEquity(undefined, [active, parked], 2)).toBeUndefined();
        expect(elasticEquity(bank, [active], 2)).toBeUndefined();
        expect(elasticEquity(bank, [active, undefined], 2)).toBeUndefined();
        expect(elasticEquity(bank, [active, parked], 1)).toBeUndefined();
        expect(elasticEquity({ ...bank, activeCount: 2 }, [active, parked], 2)).toBeUndefined();
        expect(elasticEquity({ ...bank, activeCount: 0 }, [], 0)).toBeUndefined();
    });

    it("rejects reused outputs, invalid amounts and missing supply", () => {
        for (const outpoint of [
            bank.outpoint,
            parked.outpoint,
            coin(1, -1),
            coin(3, 0.5),
            coin(3, 2 ** 32),
            { txid: "03", vout: 0 },
            { txid: "3".repeat(65), vout: 0 },
            { txid: ["3".repeat(64)] as never, vout: 0 },
            undefined as never,
        ]) {
            expect(elasticEquity(bank, [{ ...active, outpoint }, parked], 2)).toBeUndefined();
        }
        const number = 20 as never;
        expect(elasticEquity(bank, [{ ...active, navSats: number }, parked], 2)).toBeUndefined();
        expect(elasticEquity({ ...bank, navSats: number }, [active, parked], 2)).toBeUndefined();
        expect(elasticEquity({ ...bank, supply: number }, [active, parked], 2)).toBeUndefined();
        expect(elasticEquity(bank, [active, { ...parked, navSats: -1n }], 2)).toBeUndefined();
        expect(elasticEquity({ ...bank, supply: 0n }, [active, parked], 2)).toBeUndefined();
        expect(elasticEquity({ ...bank, navSats: -1n }, [active, parked], 2)).toBeUndefined();
    });
});

describe("elastic vault history", () => {
    const output = (id: number, vout: number, time = 0) => ({ coin: coin(id, vout, time) });
    type Entry = ReturnType<typeof output>;
    const replay = (lanes: Entry[][]) =>
        orderElasticMoves(
            lanes,
            (row) => row.coin,
            (txid) =>
                lanes.flatMap((entries, i) =>
                    entries.some((e) => e.coin.txid === txid) ? [i] : [],
                ),
        );

    it("rejects a stale slot or treasury even if both histories have a valid activation", () => {
        const bank = [output(1, 0), output(2, 0)];
        const slot = [output(1, 2), output(2, 1)];
        for (const lanes of [
            [bank, slot.slice(0, 1)],
            [bank.slice(0, 1), slot],
        ]) {
            expect(() =>
                orderElasticMoves(
                    lanes,
                    (r) => r.coin,
                    () => [0, 1],
                ),
            ).toThrow(/participants/);
        }
        for (const bad of [[], [1, 1], [0, 2], [0.5], [NaN], undefined as never]) {
            expect(() =>
                orderElasticMoves(
                    [bank, slot],
                    (r) => r.coin,
                    () => bad,
                ),
            ).toThrow(/participants/);
        }
        expect(
            orderElasticMoves(
                [bank, slot],
                (r) => r.coin,
                () => [1, 0],
            ),
        ).toHaveLength(1);
    });

    it("waits for every predecessor of a shared transaction even when timestamps regress", () => {
        const bank = [output(1, 0), output(4, 0, 100), output(2, 0, 1)];
        const first = [output(1, 2), output(4, 1, 100), output(3, 0), output(2, 1, 1)];
        const second = [output(1, 3), output(5, 0, 100)];
        const steps = replay([bank, first, second]);
        expect(steps.map(([move]) => move.after.coin.txid)).toEqual(
            [4, 3, 2, 5].map((id) => coin(id, 0).txid),
        );
        expect(steps[2]).toEqual([
            { lane: 0, before: bank[1], after: bank[2] },
            { lane: 1, before: first[2], after: first[3] },
        ]);
        expect(steps[1][0].after).toBe(first[2]);
    });

    it("carries four game heads in one treasury move before a game settles", () => {
        const participants = [0, 1, 2, 3, 4];
        const histories = [0, 2, 3, 4, 5].map((vout) => [output(1, vout), output(3, vout)]);
        histories[4].splice(1, 0, output(2, 0, 500));
        histories[4].push(output(4, 0));
        const read = () =>
            orderElasticMoves(
                histories,
                (r) => r.coin,
                (txid) => (txid === coin(3, 0).txid ? participants : [4]),
            );
        expect(read().map((moves) => moves.map(({ lane }) => lane))).toEqual([
            [4],
            participants,
            [4],
        ]);
        histories[3].pop();
        expect(read).toThrow(/participants/);
    });

    it("orders independent transactions by time then transaction ID", () => {
        const steps = replay([
            [output(1, 0), output(2, 0, 5)],
            [output(1, 1), output(4, 0, 1)],
            [output(1, 2), output(3, 0, 1)],
        ]);
        expect(steps.map(([move]) => move.lane)).toEqual([2, 1, 0]);
        const undated = ({ coin: { txid, vout } }: Entry) => ({ txid, vout });
        const move = [output(1, 0), output(2, 0)];
        expect(orderElasticMoves([move], undated, () => [0])).toHaveLength(1);
        expect(replay([[output(1, 0)], [output(1, 1)]])).toEqual([]);
    });

    it("refuses contradictory shared spend order or an incomplete activation", () => {
        const bank = [output(1, 0), output(2, 0), output(3, 0)];
        expect(() => replay([bank, [output(1, 1), output(3, 1), output(2, 1)]])).toThrow(
            /spend order/,
        );
        expect(() => replay([bank, []])).toThrow(/Missing/);
        expect(() => replay([])).toThrow(/Missing/);
        expect(() => replay([[output(1, 0), output(1, 1)]])).toThrow(/Repeated/);
        expect(() => replay([bank, [output(4, 0)]])).toThrow(/activations/);
        expect(() => replay([bank, [output(1, 0)]])).toThrow(/duplicate/);
        expect(() => replay([[...bank, output(2, 1)]])).toThrow(/Repeated/);
    });
});
