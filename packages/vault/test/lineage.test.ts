import { describe, expect, it } from "vitest";
import { type IndexedVaultOutput, pinVaultLineage, traceVaultLineage } from "../src";

describe("indexed vault history", () => {
    const [opening, admission, renewed, settlement, commitment, another] = [
        "a",
        "b",
        "c",
        "d",
        "e",
        "f",
    ].map((char) => char.repeat(64));
    const coin = (txid: string, fields: Partial<IndexedVaultOutput> = {}) => ({
        txid,
        value: 100_330,
        ...fields,
    });

    it("orders shuffled offchain spends, value-preserving renewals and settlement", () => {
        const seed = coin(opening, { arkTxId: admission, settledBy: "" });
        const funded = coin(admission, { value: 100_830, arkTxId: "", settledBy: commitment });
        const replacement = {
            ...coin(renewed, {
                value: funded.value,
                commitmentTxIds: [commitment, commitment],
                arkTxId: settlement,
            }),
            label: "renewal",
        };
        const tip = coin(settlement, { value: 99_840 });
        const history = [
            replacement,
            tip,
            seed,
            funded,
            coin(another, { commitmentTxIds: [commitment] }),
        ];
        expect(traceVaultLineage(history, opening, settlement)).toEqual([
            seed,
            funded,
            replacement,
            tip,
        ]);
        expect(traceVaultLineage(history, opening, admission)).toEqual([seed, funded]);
    });

    it("pins verified rows by value and incoming link while permitting a new spend of the tip", () => {
        const seed = coin(opening, { arkTxId: admission });
        const head = coin(admission);
        const pin = pinVaultLineage([seed, head]);
        expect(pin.version).toBe(1);
        expect(pin.headTxid).toBe(admission);
        expect(pin.matchesPrefix([seed])).toBe(false);
        expect(pin.matchesPrefix([seed, { ...head, arkTxId: settlement }, coin(settlement)])).toBe(
            true,
        );
        expect(pin.matchesPrefix([seed, { ...head, value: head.value + 1 }])).toBe(false);
        seed.arkTxId = another;
        expect(pin.matchesPrefix([seed, head])).toBe(false);
        const original = { ...seed, arkTxId: admission };
        expect(pin.matchesPrefix([original, head])).toBe(true);
        expect(pin.matchesPrefix([{ ...original, txid: another }, head])).toBe(false);
    });

    it("detects an altered renewal even when output IDs and amounts are unchanged", () => {
        const a = coin(opening, { settledBy: commitment });
        const b = coin(renewed, { commitmentTxIds: [commitment] });
        const pin = pinVaultLineage([a, b]);
        expect(pin.matchesPrefix([a, { ...b, commitmentTxIds: [another, commitment] }])).toBe(true);
        expect(pin.matchesPrefix([a, { ...b, isPreconfirmed: true }])).toBe(false);
        expect(pin.matchesPrefix([{ ...a, arkTxId: renewed }, b])).toBe(false);
        a.settledBy = another;
        b.commitmentTxIds = [another];
        expect(pin.matchesPrefix([a, b])).toBe(false);
    });

    it("refuses to pin empty, disconnected or repeated rows", () => {
        const seed = coin(opening, { arkTxId: admission });
        expect(() => pinVaultLineage([])).toThrow(/empty/i);
        expect(() => pinVaultLineage([seed, coin(another)])).toThrow(/invalid/i);
        expect(() => pinVaultLineage([seed, coin(admission, { arkTxId: opening }), seed])).toThrow(
            /invalid/i,
        );
        const settled = coin(opening, { settledBy: commitment });
        const renewal = coin(renewed, { commitmentTxIds: [commitment] });
        for (const rows of [
            [settled, { ...renewal, value: settled.value - 1 }],
            [settled, { ...renewal, commitmentTxIds: [another] }],
            [settled, coin(renewed)],
            [{ ...settled, arkTxId: another }, renewal],
            [
                { ...settled, settledBy: "x" },
                { ...renewal, commitmentTxIds: ["x"] },
            ],
            [coin("x")],
            [{ ...seed, value: 0.5 }],
            [{ ...seed, value: 0 }],
        ])
            expect(() => pinVaultLineage(rows)).toThrow("Invalid vault lineage prefix");
    });

    it("ignores preconfirmed outputs as renewal candidates", () => {
        const seed = coin(opening, { settledBy: commitment });
        const candidate = coin(renewed, { commitmentTxIds: [commitment], isPreconfirmed: true });
        expect(() => traceVaultLineage([seed, candidate], opening, renewed)).toThrow(/incomplete/i);
    });

    it("requires a unique renewal and avoids reusing earlier outputs in the chain", () => {
        const seed = coin(opening, { arkTxId: admission, commitmentTxIds: [commitment] });
        const funded = coin(admission, { settledBy: commitment });
        const candidate = coin(renewed, { commitmentTxIds: [commitment] });
        expect(traceVaultLineage([seed, funded, candidate], opening, renewed)).toEqual([
            seed,
            funded,
            candidate,
        ]);
        const duplicate = coin(another, { commitmentTxIds: [commitment] });
        expect(() =>
            traceVaultLineage([seed, funded, candidate, duplicate], opening, renewed),
        ).toThrow(/ambiguous/i);
    });

    it("rejects a missing offchain link and offchain and renewal cycles", () => {
        const seed = coin(opening, { arkTxId: admission });
        expect(() => traceVaultLineage([seed], opening, renewed)).toThrow(/incomplete/i);
        const loop = coin(admission, { arkTxId: opening });
        expect(() => traceVaultLineage([seed, loop], opening, renewed)).toThrow(/circular/i);
        const renewedLoop = coin(admission, {
            settledBy: commitment,
            commitmentTxIds: [commitment],
        });
        expect(() => traceVaultLineage([seed, renewedLoop], opening, renewed)).toThrow(/circular/i);
    });

    it("rejects duplicate outputs and malformed amounts or references", () => {
        const seed = coin(opening);
        expect(() => traceVaultLineage([seed, seed], opening, opening)).toThrow(/duplicate/i);
        expect(() => traceVaultLineage([seed], opening, "invalid")).toThrow(/endpoints/i);
        expect(() => traceVaultLineage([seed], "invalid", opening)).toThrow(/endpoints/i);
        for (const malformed of [
            undefined,
            coin("invalid"),
            { ...seed, value: 0 },
            { ...seed, value: Number.MAX_SAFE_INTEGER + 1 },
            { ...seed, arkTxId: "invalid" },
            { ...seed, settledBy: "invalid" },
            { ...seed, isPreconfirmed: "no" },
            { ...seed, commitmentTxIds: commitment },
            { ...seed, commitmentTxIds: ["invalid"] },
        ] as IndexedVaultOutput[]) {
            expect(() => traceVaultLineage([malformed], opening, opening)).toThrow(/malformed/i);
        }
    });
});
