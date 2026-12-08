import { describe, expect, it } from "vitest";
import { bech32 } from "@scure/base";
import legacyFixture from "./fixtures/legacy-swap-records.json";
import { InMemoryContractRepository, MnemonicIdentity, SingleKey } from "@arkade-os/sdk";
import { InMemoryAssetSwapRepository } from "../src";
import {
    exportLegacy,
    identityFromSecret,
    parseExport,
    planRecovery,
    recoveryOpensAt,
    type LegacyExport,
} from "../scripts/recover-legacy-plan";

const exported = {
    version: 1,
    swaps: [...legacyFixture.records, ...legacyFixture.v1],
    contracts: legacyFixture.contracts,
} as unknown as LegacyExport;

describe("planRecovery", () => {
    it("gives every swap row and every contract row the wallet does not own one line", () => {
        const plan = planRecovery(exported);
        expect(plan).toHaveLength(exported.swaps.length + exported.contracts.length);
        expect(new Set(plan.map((line) => `${line.store}:${line.id}`)).size).toBe(plan.length);
    });

    it("drives live rfq rows, cancels live offers, and leaves terminal rows alone", () => {
        const byId = new Map(planRecovery(exported).map((line) => [line.id, line]));
        expect(byId.get("lightning_send-pending")).toMatchObject({
            store: "record",
            action: "drive",
            unlockAt: 1_800_000_000,
        });
        expect(byId.get("lightning_send-settled")?.action).toBe("none");
        expect(byId.get("asset-swap-directed-pending")).toMatchObject({
            action: "cancel",
            kind: "asset-swap-directed",
        });
        expect(byId.get("asset-swap-directed-nonce-fulfilled")?.action).toBe("none");
        expect(byId.get("rfq-v1-0")).toMatchObject({ store: "rfq-v1", action: "drive" });
    });

    it.each([
        ["pending", "cancel"],
        ["cancelling", "cancel"],
        ["fulfilled", "none"],
        ["cancelled", "none"],
        ["recoverable", "drive"],
        ["awaiting_fill", "drive"],
        ["claimable", "drive"],
        ["claimed", "drive"],
        ["refunded_l1", "drive"],
    ])("plans an offer in status %s as %s", (status, action) => {
        const [line] = planRecovery({
            version: 1,
            swaps: [{ id: "o", family: "offer", status }],
            contracts: [],
        });
        expect(line?.action).toBe(action);
    });

    it("ties each lockup row to the swap that locked it", () => {
        const lockups = planRecovery(exported).filter((line) => line.store === "contract");
        expect(lockups).toHaveLength(legacyFixture.contracts.length);
        for (const line of lockups) expect(line.note).toMatch(/^lockup of /);
    });

    it("keeps rows the client cannot drive as manual lines instead of dropping them", () => {
        const plan = planRecovery({
            version: 1,
            swaps: [
                { something: "else" },
                { id: "f".repeat(64), status: "pending", fundingTxid: "f".repeat(64) },
            ],
            contracts: [
                { ...legacyFixture.contracts[0], type: "vhtlc", script: "5120aa", address: "x" },
                { ...legacyFixture.contracts[0], type: "default", script: "5120bb", address: "y" },
            ] as never,
        });
        expect(plan.map((line) => [line.store, line.action])).toEqual([
            ["unrecognized", "manual"],
            ["offer-v1", "manual"],
            ["contract", "manual"],
        ]);
    });

    it.each([
        ["funded and pending", "cancel", { offerHex: "00", fundingTxid: "a".repeat(64) }],
        ["directed and pending", "cancel", { binding: {}, fundingTxid: "a".repeat(64) }],
        [
            "funded and swept",
            "drive",
            { offerHex: "00", fundingTxid: "a".repeat(64) },
            "recoverable",
        ],
        ["funded and filled", "none", { offerHex: "00", fundingTxid: "a".repeat(64) }, "fulfilled"],
        ["unfunded", "manual", { offerHex: "00" }],
    ])("plans a v1 offer that is %s as %s", (_, action, row, status = "pending") => {
        const [line] = planRecovery({
            version: 1,
            swaps: [{ id: "a".repeat(64), status, ...row }],
            contracts: [],
        });
        expect(line).toMatchObject({ store: "offer-v1", action });
    });

    it("reads back every row a wallet's stores hold", async () => {
        const offer = { id: "e".repeat(64), status: "pending", offerHex: "00" };
        const swaps = new InMemoryAssetSwapRepository();
        for (const row of legacyFixture.records) await swaps.saveSwapRecord(row as never);
        for (const row of legacyFixture.v1) await swaps.saveRfqSwap(row as never);
        await swaps.saveSwap(offer as never);
        const contracts = new InMemoryContractRepository();
        for (const row of legacyFixture.contracts) await contracts.saveContract(row as never);

        const keys = (source: LegacyExport) =>
            planRecovery(source)
                .map((line) => `${line.store}:${line.id}`)
                .sort();
        expect(keys(await exportLegacy(swaps, contracts))).toEqual(
            keys({ ...exported, swaps: [...exported.swaps, offer] }),
        );
    });

    it("holds recovery for open rows only", () => {
        const line = { id: "x", store: "record", kind: "k", note: "" } as const;
        expect(recoveryOpensAt([])).toBe(0);
        expect(
            recoveryOpensAt([
                { ...line, action: "none", unlockAt: 9 },
                { ...line, action: "drive", unlockAt: 5 },
                { ...line, action: "manual", unlockAt: 7 },
                { ...line, action: "cancel" },
            ]),
        ).toBe(7);
    });

    it("refuses a file that is not an export", () => {
        expect(() => parseExport('{"swaps":[]}')).toThrow(/legacy swap export/);
    });
});

describe("identityFromSecret", () => {
    const key = "67dea2ed018072d675f5415ecfaed7d2597555e202d85b3d65ea4e58d2d92ffa";

    it("reads an nsec and its hex as the same key", () => {
        const nsec = "nsec1vl029mgpspedva04g90vltkh6fvh240zqtv9k0t9af8935ke9laqsnlfe5";
        for (const secret of [
            nsec,
            key,
            `  ${key}
`,
        ]) {
            const identity = identityFromSecret(secret, false);
            expect(identity).toBeInstanceOf(SingleKey);
            expect((identity as SingleKey).toHex()).toBe(key);
        }
    });

    it("refuses an nsec that does not hold a 32-byte key", () => {
        const short = bech32.encodeFromBytes("nsec", new Uint8Array(31).fill(1));
        expect(() => identityFromSecret(short, false)).toThrow(/32-byte/);
    });

    it("refuses an nsec with a bad checksum with the same message", () => {
        const typo = "nsec1vl029mgpspedva04g90vltkh6fvh240zqtv9k0t9af8935ke9laqsnlfe6";
        expect(() => identityFromSecret(typo, false)).toThrow(/32-byte/);
    });

    it("reads anything else as a mnemonic", () => {
        const words = `${"abandon ".repeat(11)}about`;
        expect(
            identityFromSecret(
                `
${words}
`,
                false,
            ),
        ).toBeInstanceOf(MnemonicIdentity);
        expect(() => identityFromSecret("not a secret", false)).toThrow();
    });
});
