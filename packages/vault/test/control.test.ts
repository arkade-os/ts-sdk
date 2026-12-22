import { describe, expect, it } from "vitest";
import {
    advanceVaultSubmission,
    assertVaultControl,
    assertVaultParticipants,
    assertVaultSupply,
    assertVaultTransition,
    composeVaultTransitions,
    type VaultHead,
    type VaultTransition,
} from "../src";

const id = (n: number) => n.toString(16).padStart(64, "0");
const initial: VaultHead[] = ["bank", "one", "two"].map((controlId, vout) => ({
    controlId,
    script: "policy-" + controlId,
    txid: id(1),
    vout,
}));
const spend = (n: number, ...inputs: VaultHead[]): VaultTransition => ({
    txid: id(n),
    participants: inputs.map((h) => h.controlId),
    inputs,
    outputs: inputs.map((head, vout) => ({ ...head, txid: id(n), vout })),
});

describe("independently verified controls", () => {
    const [bank, first, second] = initial;
    const merge = spend(2, bank, first);
    const play = spend(3, second);

    it("projects a split or merge alongside independent activity, atomically in either order", () => {
        const result = composeVaultTransitions(
            initial,
            [merge, play],
            [(s) => s.outputs.length === s.inputs.length, (s) => s.inputs.length <= 2],
        );
        expect(result).toEqual([...merge.outputs, ...play.outputs]);
        expect(composeVaultTransitions(initial, [play, merge])).toEqual(result);
        expect(initial.every((h) => h.txid === id(1))).toBe(true);
        expect(() =>
            composeVaultTransitions(initial, [merge, play], [() => true, (s) => s === merge]),
        ).toThrow(/policy/);
        expect(() =>
            composeVaultTransitions(initial, [play, merge], [() => false, () => true]),
        ).toThrow(/policy/);
        const unawaited = (async () => false) as unknown as () => boolean;
        expect(() => composeVaultTransitions(initial, [merge], [unawaited])).toThrow(/policy/);
    });

    it("does not consume any stale, duplicated, aliased or dependent input", () => {
        expect(() => composeVaultTransitions(initial, [merge, spend(3, first)])).toThrow(
            /Conflicting/,
        );
        expect(() => composeVaultTransitions(initial, [merge, spend(4, merge.outputs[1])])).toThrow(
            /Stale/,
        );
        expect(() => composeVaultTransitions(initial, [merge, spend(2, second)])).toThrow(
            /Repeated/,
        );
        expect(() => assertVaultTransition(initial, spend(1, bank))).toThrow(/Repeated/);
        expect(() => assertVaultTransition(initial, spend(2, { ...first, vout: 4 }))).toThrow(
            /Stale/,
        );
        expect(() =>
            assertVaultTransition(initial, spend(2, { ...first, script: "other" })),
        ).toThrow(/Stale/);
        expect(() =>
            assertVaultTransition([...initial, { ...bank, controlId: "alias" }], merge),
        ).toThrow(/Duplicate/);
        expect(() => assertVaultTransition(initial, spend(2, first, first))).toThrow(/Duplicate/);
    });

    it("requires the whole step, exact scripts and a distinct output per continuing control", () => {
        const [out, slot] = merge.outputs;
        for (const outputs of [
            [out],
            [out, { ...slot, vout: out.vout }],
            [out, { ...slot, script: "other" }],
            [out, { ...slot, txid: id(8) }],
            [out, { ...slot, vout: -1 }],
            [out, { ...slot, controlId: "replacement" }],
        ]) {
            expect(() => assertVaultTransition(initial, { ...merge, outputs })).toThrow();
        }
        expect(() => assertVaultTransition(initial, { ...merge, inputs: [bank] })).toThrow(
            /participants/,
        );
        expect(() => assertVaultTransition(initial, { ...merge, participants: ["one"] })).toThrow(
            /participants/,
        );
        expect(() =>
            assertVaultTransition(initial, { ...merge, participants: ["one", "one"] }),
        ).toThrow(/participants/);
        expect(() => assertVaultTransition(initial, spend(4))).toThrow(/participants/);
        expect(() => assertVaultTransition(initial, { ...play, txid: "abc" })).toThrow(
            /transaction ID/,
        );
    });

    it("refuses malformed or duplicate heads and participants", () => {
        for (const change of [
            { txid: "abc" },
            { vout: -1 },
            { vout: 0.5 },
            { vout: 2 ** 32 },
            { controlId: 1 },
            { controlId: " " },
            { script: 1 },
            { script: " " },
        ])
            expect(() =>
                composeVaultTransitions([{ ...bank, ...change } as VaultHead], []),
            ).toThrow(/Invalid vault/);
        expect(() =>
            composeVaultTransitions([bank, { ...first, controlId: bank.controlId }], []),
        ).toThrow(/Duplicate/);
        for (const [expected, actual] of [
            [["a", "b"], ["a"]],
            [["a"], ["a", "a"]],
            [
                ["a", "a"],
                ["a", "b"],
            ],
            [["a", "a"], ["a"]],
            [[" "], [" "]],
            [[1], [1]],
            // Lists with a hole, which `some` skips.
            [["a"], new Array(1)],
            [["a"], Object.assign(new Array(2), ["a"])],
            [["a", "a"], Object.assign(new Array(2), ["a"])],
        ] as [string[], string[]][])
            expect(() => assertVaultParticipants(expected, actual)).toThrow(/participants/);
    });

    it("allows explicit final retirement once and rejects a control that is also returned", () => {
        const close = {
            ...spend(8, ...initial),
            outputs: [],
            retire: initial.map((h) => h.controlId),
        };
        expect(composeVaultTransitions(initial, [close])).toEqual([]);
        expect(() => assertVaultTransition([], close)).toThrow(/unknown/);
        expect(() => assertVaultTransition(initial, { ...close, retire: ["bank"] })).toThrow(
            /participants/,
        );
        expect(() => assertVaultTransition(initial, { ...close, outputs: merge.outputs })).toThrow(
            /participants/,
        );
    });

    it("keeps an uncertain submission fenced until reconciliation", () => {
        const pending = advanceVaultSubmission("reserved", "submit");
        const unknown = advanceVaultSubmission(pending, "timeout");
        expect(advanceVaultSubmission(unknown, "timeout")).toBe("unknown");
        for (const event of ["submit", "cancel"] as const) {
            expect(() => advanceVaultSubmission(unknown, event)).toThrow();
        }
        expect(advanceVaultSubmission(unknown, "indexed")).toBe("confirmed");
        expect(advanceVaultSubmission(unknown, "rejected")).toBe("refused");
        expect(advanceVaultSubmission("reserved", "cancel")).toBe("refused");
        expect(advanceVaultSubmission("confirmed", "indexed")).toBe("confirmed");
        expect(advanceVaultSubmission("refused", "rejected")).toBe("refused");
        expect(() => advanceVaultSubmission("confirmed", "rejected")).toThrow();
        expect(() => advanceVaultSubmission("refused", "indexed")).toThrow();
    });
});

it("distinguishes a transferable claim supply from a locked counter", () => {
    assertVaultControl({ supply: 1n, held: 1n });
    for (const supply of [0n, 2n]) expect(() => assertVaultControl({ supply, held: 1n })).toThrow();
    expect(() => assertVaultControl({ supply: 1n, held: 0n })).toThrow();
    for (const issued of [9n, 10n]) assertVaultSupply({ issued, accounted: 10n, mode: "bounded" });
    expect(() => assertVaultSupply({ issued: 9n, accounted: 10n, mode: "exact" })).toThrow();
    expect(() => assertVaultSupply({ issued: 11n, accounted: 10n, mode: "bounded" })).toThrow();
    const supply = { issued: 1n, accounted: 1n, mode: "bounded" as const };
    for (const [change, message] of [
        [{ issued: -1n }, /issued supply/],
        [{ accounted: -1n }, /accounted supply/],
        [{ mode: "loose" as "exact" }, /disagrees/],
    ] as const)
        expect(() => assertVaultSupply({ ...supply, ...change })).toThrow(message);
});
