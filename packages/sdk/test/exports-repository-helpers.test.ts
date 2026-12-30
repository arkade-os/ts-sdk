import { describe, it, expect } from "vitest";
import * as root from "../src";

// What a custom WalletRepository/ContractRepository needs to match the SDK's own rules.
// Guards against the names dropping out of the root barrel.
describe("repository helpers are exported from the root", () => {
    it.each([
        "compareOutpoints",
        "compareHistoryCursors",
        "assertHistoryPageFilter",
        "utxoEntries",
        "applyWalletStateUpdate",
        "contractFilterMatchesNothing",
        "watchStateOf",
        "scopeOf",
        "pageOutpoints",
        "pageTransactionHistory",
        "pageContracts",
    ])("%s", (name) => {
        expect(typeof (root as Record<string, unknown>)[name]).toBe("function");
    });
});
