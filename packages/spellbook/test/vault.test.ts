import { describe, expect, it } from "vitest";
import { compile } from "@arkade-os/sdk/compiler";
import { Vault } from "../src";
import {
    type VaultHead,
    type VaultTransition,
    advanceVaultSubmission,
    assertVaultControl,
    assertVaultSupply,
    assertVaultTransition,
    composeVaultTransitions,
    quoteReserveRedemption,
    vaultBalance,
    vaultProRata,
} from "../src/vault";
import fixture from "./fixtures/vault-payout.ark";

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
        expect(() => advanceVaultSubmission("confirmed", "rejected")).toThrow();
        expect(() => advanceVaultSubmission("refused", "indexed")).toThrow();
    });
});

describe("valuation and payout boundaries", () => {
    it("distinguishes a transferable claim supply from a locked counter", () => {
        assertVaultControl({ supply: 1n, held: 1n });
        for (const supply of [0n, 2n])
            expect(() => assertVaultControl({ supply, held: 1n })).toThrow();
        expect(() => assertVaultControl({ supply: 1n, held: 0n })).toThrow();
        assertVaultSupply({ issued: 9n, accounted: 10n, mode: "bounded" });
        expect(() => assertVaultSupply({ issued: 9n, accounted: 10n, mode: "exact" })).toThrow();
        expect(() => assertVaultSupply({ issued: 11n, accounted: 10n, mode: "bounded" })).toThrow();
    });

    it("keeps senior shortfalls, zero residual and rounding exact across large units", () => {
        const result = vaultBalance(900n, 1000n);
        expect(result).toEqual({ equity: -100n, residual: 0n, shortfall: 100n });
        expect(vaultProRata(result.residual, 42n, 42n)).toBe(0n);
        const large = 1n << 62n;
        expect(vaultProRata(large, 2n, 3n)).toBe(3074457345618258602n);
        expect(vaultProRata(large, 9n, 9n)).toBe(large);
        expect(() => vaultProRata(10n, 1n, 0n)).toThrow();
        expect(() => vaultProRata(10n, 2n, 1n)).toThrow();
        expect(() => vaultBalance(-1n, 1n)).toThrow();
    });

    it("quotes the issuer's NAV subject to window, reserve and signed minimum", () => {
        const order = {
            navSats: 10001n,
            supply: 100n,
            burnShares: 30n,
            cashSats: 4000n,
            windowOpen: true,
        };
        expect(quoteReserveRedemption(order)).toMatchObject({
            payoutSats: 3000n,
            nextSupply: 70n,
            nextNavSats: 7001n,
            nextCashSats: 1000n,
        });
        expect(() => quoteReserveRedemption({ ...order, windowOpen: false })).toThrow(/closed/);
        expect(() => quoteReserveRedemption({ ...order, navSats: 0n })).toThrow(/positive NAV/);
        expect(() => quoteReserveRedemption({ ...order, supply: 0n })).toThrow(/positive NAV/);
        expect(() => quoteReserveRedemption({ ...order, cashSats: 2999n })).toThrow(/short/);
        expect(() => quoteReserveRedemption({ ...order, minimumSats: 3001n })).toThrow(/minimum/);
        expect(() => quoteReserveRedemption({ ...order, navSats: 1n })).toThrow(/minimum/);
        expect(
            quoteReserveRedemption({ ...order, burnShares: 100n, cashSats: 11000n }),
        ).toMatchObject({ payoutSats: 10001n, nextSupply: 0n, nextCashSats: 999n });
        const floor = { ...order, floorSats: 330n };
        expect(quoteReserveRedemption({ ...floor, cashSats: 3330n }).nextCashSats).toBe(330n);
        expect(() => quoteReserveRedemption({ ...floor, cashSats: 3329n })).toThrow(/short/);
        expect(() => quoteReserveRedemption({ ...order, floorSats: -1n })).toThrow(/floor/);
    });

    it("compiles both a payout and a separate composition of authority and supply checks", async () => {
        for (const source of [
            fixture,
            `pragma arkade ^0.2.0;
            import { Vault } from "@arkade-os/spellbook/lib/vault.ark";
            contract Counter(AssetId ctrl, AssetId claim, AssetId counter) {
              @allow(unsigned-spend-path, "compiler fixture")
              function apply(int change) {
                Vault.continueControl(ctrl, 0, 0);
                Vault.pairedDelta(claim, counter, change);
              }
            }`,
        ]) {
            const entry = "test.ark";
            const { diagnostics, program } = await compile(
                { entry, files: { [entry]: source, ...Vault.files } },
                { singleOperatorKey: true },
            );
            expect(diagnostics).toEqual([]);
            expect(Object.keys(program.functions)).toHaveLength(1);
        }
    });
});
