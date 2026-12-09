import { describe, it, expect, vi } from "vitest";
import { RestoreQueue } from "../src/wallet/restoreQueue";
import {
    VtxoManager,
    isVtxoExpiringSoon,
    DEFAULT_SETTLEMENT_CONFIG,
    DEFAULT_THRESHOLD_SECONDS,
    getExpiringAndRecoverableVtxos,
    MAX_VTXOS_PER_SETTLEMENT,
    capSettlementBatch,
    selectTopUpForRecovery,
    SettlementConfig,
    RenewalSplit,
    RenewalSplitContext,
} from "../src/wallet/vtxo-manager";
import { IWallet, ExtendedCoin, ExtendedVirtualCoin } from "../src/wallet";
import type { NormalizedExtendedVirtualCoin } from "../src/wallet/vtxo";
import type { IntentFeeConfig } from "../src/arkfee";
import { filterSnapshotVtxos, Wallet } from "../src/wallet/wallet";
import { CSVMultisigTapscript, type RelativeTimelock } from "../src/script/tapscript";
import { DefaultVtxo } from "../src/script/default";
import { extendCoinWithTapscript } from "../src/wallet/utils";
import { getNetwork } from "../src/networks";
import { Transaction } from "../src/utils/transaction";
import { hex } from "@scure/base";

type MockWalletOptions = {
    contractManager?: {
        onContractEvent: ReturnType<typeof vi.fn>;
        refreshOutpoints?: ReturnType<typeof vi.fn>;
    };
    delegateManager?: {
        delegate: ReturnType<typeof vi.fn>;
    };
    /**
     * Server per-output ceiling surfaced via `arkProvider.getInfo()`. Defaults
     * to `-1n` ("no limit") so existing recovery/renewal tests are unaffected.
     */
    vtxoMaxAmount?: bigint;
    /**
     * Operator intent-fee policy surfaced via `arkProvider.getInfo()`. CEL
     * programs, exactly as arkd serves them. Defaults to `{}` — no program on
     * any side, i.e. free — so existing recovery/renewal tests are unaffected.
     */
    intentFee?: IntentFeeConfig;
};

type SettleHooks = { onPhase?: (phase: "preparing" | "registration_attempt") => void };

type LegacyVirtualStatus = {
    state?: "settled" | "swept" | "spent" | "preconfirmed";
    batchExpiry?: number;
    commitmentTxIds?: string[];
};

type LegacyExtendedVirtualCoin = ExtendedVirtualCoin & { virtualStatus?: LegacyVirtualStatus };

const canonicalizeVtxoForTest = <T extends LegacyExtendedVirtualCoin>(vtxo: T): T => {
    const legacy = vtxo.virtualStatus;
    const canonical = { ...vtxo } as T;
    delete canonical.virtualStatus;
    if (!legacy) return canonical;

    if (canonical.isSpent === undefined) canonical.isSpent = legacy.state === "spent";
    if (canonical.isSwept === undefined) canonical.isSwept = legacy.state === "swept";
    if (canonical.isPreconfirmed === undefined) {
        canonical.isPreconfirmed = legacy.state === "preconfirmed";
    }
    if (canonical.spentBy === undefined) canonical.spentBy = "";
    if (canonical.commitmentTxIds === undefined) {
        canonical.commitmentTxIds = legacy.commitmentTxIds ?? [];
    }
    if (canonical.expiresAt === undefined && legacy.batchExpiry !== undefined) {
        canonical.expiresAt = new Date(legacy.batchExpiry);
    }
    return canonical as T;
};

// Mock wallet implementation
const createMockWallet = (
    vtxos: LegacyExtendedVirtualCoin[] = [],
    arkAddress = "tark1qpt0syx7j0jspe69kldtljet0x9jz6ns4xw70m0w0xl30yfhn0mzmxz6yz8rduexx9sv73mqth7ecy8rtzcgm498kad3avmhyhmy097ew6h83g",
    options: MockWalletOptions = {},
): IWallet => {
    const canonicalVtxos = vtxos.map(canonicalizeVtxoForTest);
    // Provide a default no-op refreshOutpoints stub when the caller-supplied
    // mock omits one — the pre-flight `revalidateBeforeSettle` invokes it
    // before every settle attempt. `getContracts` backs the renewal pass's
    // Executor watch read; an empty repository has no watches.
    const contractManager = options.contractManager ?? {
        onContractEvent: vi.fn().mockReturnValue(() => {}),
        refreshOutpoints: vi.fn().mockResolvedValue(undefined),
    };
    if (contractManager && !(contractManager as Record<string, unknown>).refreshOutpoints) {
        (contractManager as Record<string, unknown>).refreshOutpoints = vi
            .fn()
            .mockResolvedValue(undefined);
    }
    if (contractManager && !(contractManager as Record<string, unknown>).getContracts) {
        (contractManager as Record<string, unknown>).getContracts = vi.fn().mockResolvedValue([]);
    }

    return {
        getVtxos: vi.fn().mockResolvedValue(canonicalVtxos),
        getSpendableVtxos: vi.fn().mockResolvedValue(canonicalVtxos),
        getAddress: vi.fn().mockResolvedValue(arkAddress),
        getDelegateManager: vi.fn().mockResolvedValue(options.delegateManager),
        getContractManager: vi.fn().mockResolvedValue(contractManager),
        settle: vi.fn().mockResolvedValue("mock-txid"),
        dustAmount: 1000n,
        // The renewal pass reads the wallet's Executor renewal watches through the contract
        // manager, so the mocks carry an identity and an empty watch list rather than
        // failing the read.
        identity: {
            xOnlyPublicKey: vi.fn().mockResolvedValue(new Uint8Array(32).fill(1)),
            compressedPublicKey: vi.fn().mockResolvedValue(new Uint8Array(33).fill(2)),
        },
        getOperatorInfo: vi.fn().mockResolvedValue({
            network: "regtest",
            signerPubkey: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
        }),
        // Recovery/renewal read `vtxoMaxAmount` from here (without requiring full
        // sweep capability). Only `arkProvider` is set, so the wallet stays
        // non-sweep-capable and the boarding-poll paths are untouched.
        arkProvider: {
            getInfo: vi.fn().mockResolvedValue({
                fees: { intentFee: options.intentFee ?? {} },
                vtxoMaxAmount: options.vtxoMaxAmount ?? -1n,
            }),
        },
    } as any;
};

const flushMicrotasks = async () => {
    // Drain enough cycles to clear the longest async chain in
    // VtxoManager: getExpiringVtxos (which fetches the chain tip) →
    // revalidateBeforeSettle (which itself does getContractManager +
    // refreshOutpoints + getExpiringVtxos) → settle. Two awaits used to
    // be sufficient before pre-flight was added; the Executor watch read
    // (a paged repository walk and the operator info) added a few more.
    for (let i = 0; i < 48; i++) {
        await Promise.resolve();
    }
};

// Helper to create mock VTXO
const createMockVtxo = (
    value: number,
    state: "settled" | "swept" | "spent" | "preconfirmed" = "settled",
    isSpent = false,
): LegacyExtendedVirtualCoin => {
    return {
        txid: `txid-${value}`,
        vout: 0,
        value,
        virtualStatus: { state },
        isSpent: isSpent || state === "spent",
        isSwept: state === "swept",
        isPreconfirmed: state === "preconfirmed",
        spentBy: "",
        commitmentTxIds: [],
        status: { confirmed: true },
        createdAt: new Date(),
        isUnrolled: false,
        forfeitTapLeafScript: [new Uint8Array(), new Uint8Array()],
        proofTapLeafScript: [new Uint8Array(), new Uint8Array()],
        tapTree: new Uint8Array(),
    } as any;
};

describe("selectTopUpForRecovery", () => {
    const coin = (id: string, value: number) => ({ txid: id, vout: 0, value });
    const netOf = (...coins: ReturnType<typeof coin>[]) =>
        new Map(coins.map((c) => [`${c.txid}:0`, BigInt(c.value)]));
    const clearsDust = (subtotal: bigint) => subtotal >= 1000n;
    const ids = (coins: { txid: string }[]) => coins.map((c) => c.txid);

    it("takes the smallest single coin that clears dust", () => {
        const recovery = [coin("r", 300)];
        const pool = [coin("a", 5000), coin("b", 700), coin("c", 600)];
        const picked = selectTopUpForRecovery(
            recovery,
            pool,
            netOf(...recovery, ...pool),
            clearsDust,
            -1n,
        );
        expect(ids(picked!.topUp)).toEqual(["b"]);
        expect(picked!.recovery).toEqual(recovery);
    });

    it("accumulates largest-first when no single coin suffices", () => {
        const recovery = [coin("r", 300)];
        const pool = [coin("a", 200), coin("b", 400), coin("c", 300)];
        const picked = selectTopUpForRecovery(
            recovery,
            pool,
            netOf(...recovery, ...pool),
            clearsDust,
            -1n,
        );
        expect(ids(picked!.topUp)).toEqual(["b", "c"]);
    });

    it("skips a coin that would breach vtxoMaxAmount", () => {
        const recovery = [coin("r", 300)];
        const pool = [coin("a", 5000), coin("b", 800)];
        const picked = selectTopUpForRecovery(
            recovery,
            pool,
            netOf(...recovery, ...pool),
            clearsDust,
            2000n,
        );
        expect(ids(picked!.topUp)).toEqual(["b"]);
    });

    it("combines smaller coins when every coin that suffices alone breaches vtxoMaxAmount", () => {
        const recovery = [coin("r", 300)];
        const pool = [coin("a", 5000), coin("b", 400), coin("c", 400)];
        const picked = selectTopUpForRecovery(
            recovery,
            pool,
            netOf(...recovery, ...pool),
            clearsDust,
            1200n,
        );
        expect(ids(picked!.topUp)).toEqual(["b", "c"]);
    });

    it("drops the smallest recovery input when the batch is full", () => {
        const recovery = Array.from({ length: MAX_VTXOS_PER_SETTLEMENT }, (_, i) =>
            coin(`r${i}`, 10),
        );
        const pool = [coin("a", 2000)];
        const picked = selectTopUpForRecovery(
            recovery,
            pool,
            netOf(...recovery, ...pool),
            clearsDust,
            -1n,
        );
        expect(picked!.recovery).toEqual(recovery.slice(0, -1));
        expect(ids(picked!.topUp)).toEqual(["a"]);
    });

    it("returns null when the pool can't reach dust", () => {
        const recovery = [coin("r", 300)];
        const pool = [coin("a", 200)];
        expect(
            selectTopUpForRecovery(recovery, pool, netOf(...recovery, ...pool), clearsDust, -1n),
        ).toBeNull();
    });
});

describe("capSettlementBatch", () => {
    const make = (values: number[]) => values.map((value, i) => ({ value, id: i }));

    it("caps by count, keeping the sorted prefix", () => {
        const sorted = make(Array.from({ length: MAX_VTXOS_PER_SETTLEMENT + 10 }, () => 100));
        const batch = capSettlementBatch(sorted, -1n);
        expect(batch).toHaveLength(MAX_VTXOS_PER_SETTLEMENT);
        expect(batch).toEqual(sorted.slice(0, MAX_VTXOS_PER_SETTLEMENT));
    });

    it("caps by cumulative amount, stopping before the limit is breached", () => {
        // 5000 + 5000 = 10000 (ok), + 5000 = 15000 (> 12000) → stop at 2.
        const batch = capSettlementBatch(make([5000, 5000, 5000, 5000]), 12000n);
        expect(batch).toHaveLength(2);
        expect(batch.reduce((s, v) => s + BigInt(v.value), 0n)).toBe(10000n);
    });

    it("includes a batch whose total equals the limit (server rejects only > max)", () => {
        const batch = capSettlementBatch(make([6000, 6000, 6000]), 12000n);
        expect(batch).toHaveLength(2);
        expect(batch.reduce((s, v) => s + BigInt(v.value), 0n)).toBe(12000n);
    });

    it("applies whichever cap binds first (count and amount together)", () => {
        const sorted = make(Array.from({ length: MAX_VTXOS_PER_SETTLEMENT + 10 }, () => 100));
        // Amount cap (250) bites at 3 inputs (300 > 250) before the count cap.
        const batch = capSettlementBatch(sorted, 250n);
        expect(batch).toHaveLength(2);
    });

    it("treats a negative limit as no amount bound", () => {
        const sorted = make([10_000, 10_000, 10_000]);
        expect(capSettlementBatch(sorted, -1n)).toHaveLength(3);
    });

    it("returns an empty batch for empty input", () => {
        expect(capSettlementBatch(make([]), 5000n)).toEqual([]);
    });

    it("skips an oversized leading candidate and still takes a smaller one that fits", () => {
        // max 10000, [12000, 5000] → [5000]: a leading VTXO above the limit must
        // not strand the smaller ones behind it.
        const batch = capSettlementBatch(make([12_000, 5_000]), 10_000n);
        expect(batch.map((v) => v.value)).toEqual([5_000]);
    });

    it("skips an awkwardly-sized candidate to pack a smaller one within budget", () => {
        // max 10000, [9000, 4000, 1000] → [9000, 1000] = 10000, not [9000]:
        // 4000 would overflow but 1000 still fits the remaining budget.
        const batch = capSettlementBatch(make([9_000, 4_000, 1_000]), 10_000n);
        expect(batch.map((v) => v.value)).toEqual([9_000, 1_000]);
        expect(batch.reduce((s, v) => s + BigInt(v.value), 0n)).toBe(10_000n);
    });

    it("returns an empty batch only when no candidate fits the limit", () => {
        // Every candidate alone exceeds the ceiling — only reachable if the
        // server lowered it below all existing VTXOs.
        expect(capSettlementBatch(make([9000, 8000]), 5000n)).toEqual([]);
    });
});

describe("VtxoManager - Recovery", () => {
    describe("getRecoverableBalance", () => {
        it("should return zero balance when no recoverable VTXOs", async () => {
            const wallet = createMockWallet([
                createMockVtxo(5000, "settled"),
                createMockVtxo(3000, "spent", true),
            ]);
            const manager = new VtxoManager(wallet);

            const balance = await manager.getRecoverableBalance();

            expect(balance.recoverable).toBe(0n);
            expect(balance.subdust).toBe(0n);
            expect(balance.includesSubdust).toBe(false);
            expect(balance.vtxoCount).toBe(0);
        });

        it("should calculate recoverable balance excluding subdust when total below threshold", async () => {
            // Total (500 + 400 = 900) < dust (1000), so subdust should be excluded
            const wallet = createMockWallet([
                createMockVtxo(500, "swept", false), // Subdust
                createMockVtxo(400, "swept", false), // Subdust
                createMockVtxo(3000, "settled"), // Not recoverable
            ]);
            const manager = new VtxoManager(wallet);

            const balance = await manager.getRecoverableBalance();

            expect(balance.recoverable).toBe(0n);
            expect(balance.subdust).toBe(0n);
            expect(balance.includesSubdust).toBe(false);
            expect(balance.vtxoCount).toBe(0);
        });

        it("should include subdust when combined value exceeds dust threshold", async () => {
            const wallet = createMockWallet([
                createMockVtxo(5000, "swept", false), // Recoverable
                createMockVtxo(600, "swept", false), // Subdust
                createMockVtxo(500, "swept", false), // Subdust
                // Combined subdust: 1100 >= 1000 (dust threshold)
            ]);
            const manager = new VtxoManager(wallet);

            const balance = await manager.getRecoverableBalance();

            expect(balance.recoverable).toBe(6100n);
            expect(balance.subdust).toBe(1100n);
            expect(balance.includesSubdust).toBe(true);
            expect(balance.vtxoCount).toBe(3);
        });

        it("should include subdust based on total amount, not subdust alone", async () => {
            // This tests the fix: both VTXOs are subdust (700 and 300 both < 1000),
            // but total (700 + 300 = 1000) >= dust, so all should be included
            const wallet = createMockWallet([
                createMockVtxo(700, "swept", false), // Subdust
                createMockVtxo(300, "swept", false), // Subdust
                // Subdust total: 700 + 300 = 1000
                // Total: 700 + 300 = 1000 >= 1000 (dust threshold)
            ]);
            const manager = new VtxoManager(wallet);

            const balance = await manager.getRecoverableBalance();

            expect(balance.recoverable).toBe(1000n);
            expect(balance.subdust).toBe(1000n); // Both are subdust
            expect(balance.includesSubdust).toBe(true);
            expect(balance.vtxoCount).toBe(2);
        });

        it("should only count swept and spendable VTXOs as recoverable", async () => {
            const wallet = createMockWallet([
                createMockVtxo(5000, "swept", false), // Recoverable
                createMockVtxo(3000, "swept", true), // Swept but spent - not recoverable
                createMockVtxo(4000, "settled", false), // Not swept - not recoverable
            ]);
            const manager = new VtxoManager(wallet);

            const balance = await manager.getRecoverableBalance();

            expect(balance.recoverable).toBe(5000n);
            expect(balance.vtxoCount).toBe(1);
        });

        it("should not count an unrolled VTXO, even when swept", async () => {
            // The exit already moved it on-chain: no batch can reclaim it, so
            // recovery must neither promise nor price it.
            const exited = { ...createMockVtxo(4000, "swept"), isUnrolled: true } as any;
            const wallet = createMockWallet([createMockVtxo(5000, "swept"), exited]);
            const manager = new VtxoManager(wallet);

            const balance = await manager.getRecoverableBalance();

            expect(balance.recoverable).toBe(5000n);
            expect(balance.vtxoCount).toBe(1);
        });

        it("should include preconfirmed subdust in recoverable balance", async () => {
            const wallet = createMockWallet([
                createMockVtxo(5000, "swept", false), // Recoverable
                createMockVtxo(600, "preconfirmed", false), // Preconfirmed subdust
                createMockVtxo(500, "preconfirmed", false), // Preconfirmed subdust
            ]);
            const manager = new VtxoManager(wallet);

            const balance = await manager.getRecoverableBalance();

            expect(balance.recoverable).toBe(6100n);
            expect(balance.subdust).toBe(1100n);
            expect(balance.includesSubdust).toBe(true);
            expect(balance.vtxoCount).toBe(3);
        });

        it("should NOT include settled subdust (avoiding liquidity lock)", async () => {
            const wallet = createMockWallet([
                createMockVtxo(5000, "swept", false), // Recoverable
                createMockVtxo(600, "settled", false), // Settled subdust - NOT recoverable
                createMockVtxo(500, "settled", false), // Settled subdust - NOT recoverable
            ]);
            const manager = new VtxoManager(wallet);

            const balance = await manager.getRecoverableBalance();

            // Only swept VTXO should be recovered
            expect(balance.recoverable).toBe(5000n);
            expect(balance.subdust).toBe(0n);
            expect(balance.vtxoCount).toBe(1);
        });
    });

    describe("recoverVtxos", () => {
        it("should throw error when no recoverable VTXOs found", async () => {
            const wallet = createMockWallet([
                createMockVtxo(5000, "settled"),
                createMockVtxo(3000, "spent", true),
            ]);
            const manager = new VtxoManager(wallet);

            await expect(manager.recoverVtxos()).rejects.toThrow("No recoverable VTXOs found");
        });

        it("should settle recoverable VTXOs back to wallet address", async () => {
            const vtxos = [
                createMockVtxo(5000, "swept", false),
                createMockVtxo(3000, "swept", false),
            ];
            const wallet = createMockWallet(vtxos, "arkade1myaddress");
            const manager = new VtxoManager(wallet);

            const txid = await manager.recoverVtxos();

            expect(txid).toBe("mock-txid");
            expect(wallet.settle).toHaveBeenCalledWith(
                {
                    inputs: vtxos.map(canonicalizeVtxoForTest),
                    outputs: [
                        {
                            address: "arkade1myaddress",
                            amount: 8000n,
                        },
                    ],
                },
                undefined,
            );
        });

        it("should not settle an unrolled VTXO, and should ask the wallet not to hand one back", async () => {
            const healthy = createMockVtxo(5000, "swept");
            const exited = { ...createMockVtxo(4000, "swept"), isUnrolled: true } as any;
            const wallet = createMockWallet([healthy, exited], "arkade1myaddress");
            const manager = new VtxoManager(wallet);

            await manager.recoverVtxos();

            expect(wallet.getVtxos).toHaveBeenCalledWith({
                withRecoverable: true,
                withUnrolled: false,
            });
            expect(wallet.settle).toHaveBeenCalledWith(
                {
                    inputs: [canonicalizeVtxoForTest(healthy)],
                    outputs: [{ address: "arkade1myaddress", amount: 5000n }],
                },
                undefined,
            );
        });

        const makeRecoverable = (count: number, value: number, prefix: string) =>
            Array.from(
                { length: count },
                (_, i) =>
                    ({
                        txid: `${prefix}-${i}`,
                        vout: 0,
                        value,
                        virtualStatus: { state: "swept" },
                        isSpent: false,
                        status: { confirmed: true },
                        createdAt: new Date(),
                        isUnrolled: false,
                        forfeitTapLeafScript: [new Uint8Array(), new Uint8Array()],
                        proofTapLeafScript: [new Uint8Array(), new Uint8Array()],
                        tapTree: new Uint8Array(),
                    }) as any,
            );

        it("should cap the number of recovered VTXOs per settlement", async () => {
            const value = 5000;
            const vtxos = makeRecoverable(MAX_VTXOS_PER_SETTLEMENT + 10, value, "swept");
            const wallet = createMockWallet(vtxos, "arkade1myaddress");
            const manager = new VtxoManager(wallet);

            const txid = await manager.recoverVtxos();

            expect(txid).toBe("mock-txid");
            const settleArgs = (wallet.settle as any).mock.calls[0][0];
            expect(settleArgs.inputs).toHaveLength(MAX_VTXOS_PER_SETTLEMENT);
            // Output amount is recomputed from the capped set, not the full list.
            expect(settleArgs.outputs[0].amount).toBe(BigInt(MAX_VTXOS_PER_SETTLEMENT * value));
        });

        it("should cap the recovery batch to the server's vtxoMaxAmount", async () => {
            const value = 5000;
            // 10 recoverable VTXOs = 50000 total, but the server caps a single
            // virtual output at 12000: only the highest-value subset that stays
            // within the limit (2 * 5000 = 10000) is recovered this cycle.
            const vtxos = makeRecoverable(10, value, "swept");
            const wallet = createMockWallet(vtxos, "arkade1myaddress", {
                vtxoMaxAmount: 12000n,
            });
            const manager = new VtxoManager(wallet);

            const txid = await manager.recoverVtxos();

            expect(txid).toBe("mock-txid");
            const settleArgs = (wallet.settle as any).mock.calls[0][0];
            expect(settleArgs.inputs).toHaveLength(2);
            expect(settleArgs.outputs[0].amount).toBe(10000n);
            expect(settleArgs.outputs[0].amount).toBeLessThanOrEqual(12000n);
        });

        it("should not cap the recovery batch when vtxoMaxAmount is -1 (no limit)", async () => {
            const value = 5000;
            const vtxos = makeRecoverable(10, value, "swept");
            const wallet = createMockWallet(vtxos, "arkade1myaddress", {
                vtxoMaxAmount: -1n,
            });
            const manager = new VtxoManager(wallet);

            await manager.recoverVtxos();

            const settleArgs = (wallet.settle as any).mock.calls[0][0];
            expect(settleArgs.inputs).toHaveLength(10);
            expect(settleArgs.outputs[0].amount).toBe(BigInt(10 * value));
        });

        it("should recover by value so a subdust prefix doesn't starve regulars", async () => {
            // Subdust (below dust) listed before regular VTXOs. The reference
            // SDKs impose no selection order, so we sort by value before
            // capping: the 10 regulars are rescued ahead of the subdust prefix
            // and the capped batch clears dust instead of being rejected.
            const subdust = makeRecoverable(MAX_VTXOS_PER_SETTLEMENT, 18, "subdust");
            const regular = makeRecoverable(10, 5000, "regular");
            const wallet = createMockWallet([...subdust, ...regular], "arkade1myaddress");
            const manager = new VtxoManager(wallet);

            const txid = await manager.recoverVtxos();

            expect(txid).toBe("mock-txid");
            const settleArgs = (wallet.settle as any).mock.calls[0][0];
            // Capped to 50: 10 regulars (value first) + 40 subdust filling the rest.
            expect(settleArgs.inputs).toHaveLength(MAX_VTXOS_PER_SETTLEMENT);
            const inputTxids = settleArgs.inputs.map((v: any) => v.txid);
            for (let i = 0; i < 10; i++) {
                expect(inputTxids).toContain(`regular-${i}`);
            }
            // Output amount = 10 * 5000 + 40 * 18, recomputed from the capped set.
            expect(settleArgs.outputs[0].amount).toBe(BigInt(10 * 5000 + 40 * 18));
        });

        it("should not submit a below-dust batch when no valid capped subset exists", async () => {
            // 60 subdust VTXOs are viable as a full set (1080 >= dust) but no
            // <=50 subset reaches dust (50 * 18 = 900) — and since they are all
            // equal value, sorting can't rescue it either. Rather than submit a
            // doomed batch that the server rejects every cycle, recovery throws.
            const subdust = makeRecoverable(60, 18, "subdust");
            const wallet = createMockWallet(subdust, "arkade1myaddress");
            const manager = new VtxoManager(wallet);

            // Distinct from the genuine "no recoverable VTXOs" message: this
            // wallet IS funded, the capped batch just can't reach dust yet.
            await expect(manager.recoverVtxos()).rejects.toThrow(
                /Capped recovery batch .* is below the dust threshold/,
            );
            expect((wallet.settle as any).mock.calls).toHaveLength(0);
        });

        describe("inputs a contract refuses right now", () => {
            // `unspendableNowReasons` is absent from every other mock in this
            // file, so the optional call is skipped and nothing is filtered —
            // which is what keeps the rest of these tests untouched.
            const withRefusals = (
                vtxos: ExtendedVirtualCoin[],
                refused: Map<string, string>,
                arkAddress = "arkade1myaddress",
            ) => {
                const wallet = createMockWallet(vtxos, arkAddress, {
                    contractManager: {
                        onContractEvent: vi.fn().mockReturnValue(() => {}),
                        refreshOutpoints: vi.fn().mockResolvedValue(undefined),
                        unspendableNowReasons: vi.fn().mockResolvedValue(refused),
                    } as any,
                });
                (wallet as any).identity = {
                    xOnlyPublicKey: vi.fn().mockResolvedValue(new Uint8Array(32).fill(7)),
                };
                return wallet;
            };

            it("drops the refused outpoint and settles the rest", async () => {
                const immature = createMockVtxo(5000, "swept", false);
                const ordinary = createMockVtxo(3000, "swept", false);
                const wallet = withRefusals(
                    [immature, ordinary],
                    new Map([
                        [`${immature.txid}:0`, "vhtlc … cannot be spent yet: opens at block 9"],
                    ]),
                );

                const txid = await new VtxoManager(wallet).recoverVtxos();

                expect(txid).toBe("mock-txid");
                const settleArgs = (wallet.settle as any).mock.calls[0][0];
                expect(settleArgs.inputs).toEqual([canonicalizeVtxoForTest(ordinary)]);
                expect(settleArgs.outputs[0].amount).toBe(3000n);
            });

            it("recovers a lockup no longer refused", async () => {
                const matured = createMockVtxo(5000, "swept", false);
                const wallet = withRefusals([matured], new Map());

                await new VtxoManager(wallet).recoverVtxos();

                expect((wallet.settle as any).mock.calls[0][0].inputs).toEqual([
                    canonicalizeVtxoForTest(matured),
                ]);
            });

            it("throws with the handler's own reason when every input is refused", async () => {
                const immature = createMockVtxo(5000, "swept", false);
                const wallet = withRefusals(
                    [immature],
                    new Map([[`${immature.txid}:0`, "its refund path opens at block 800000"]]),
                );

                await expect(new VtxoManager(wallet).recoverVtxos()).rejects.toThrow(
                    /refuses a spend right now: its refund path opens at block 800000/,
                );
                expect((wallet.settle as any).mock.calls).toHaveLength(0);
            });

            it("names every refusal when they differ, not just the first", async () => {
                const early = createMockVtxo(5000, "swept", false);
                const late = createMockVtxo(4000, "swept", false);
                const wallet = withRefusals(
                    [early, late],
                    new Map([
                        [`${early.txid}:0`, "opens at block 800000"],
                        [`${late.txid}:0`, "opens at block 900000"],
                    ]),
                );

                await expect(new VtxoManager(wallet).recoverVtxos()).rejects.toThrow(
                    `${early.txid}:0: opens at block 800000; ${late.txid}:0: opens at block 900000`,
                );
            });

            it("throws distinctly when what survives is below dust", async () => {
                const immature = createMockVtxo(5000, "swept", false);
                const crumb = createMockVtxo(18, "swept", false);
                const wallet = withRefusals(
                    [immature, crumb],
                    new Map([[`${immature.txid}:0`, "not yet"]]),
                );

                await expect(new VtxoManager(wallet).recoverVtxos()).rejects.toThrow(
                    /Excluding 1 VTXO\(s\) not yet spendable, the remaining recoverable amount is below the dust threshold 1000/,
                );
            });

            it("agrees with getRecoverableBalance on the same set", async () => {
                const immature = createMockVtxo(5000, "swept", false);
                const ordinary = createMockVtxo(3000, "swept", false);
                const refused = new Map([[`${immature.txid}:0`, "not yet"]]);

                const swept = await new VtxoManager(
                    withRefusals([immature, ordinary], refused),
                ).recoverVtxos();
                const preview = await new VtxoManager(
                    withRefusals([immature, ordinary], refused),
                ).getRecoverableBalance();

                expect(swept).toBe("mock-txid");
                expect(preview.recoverable).toBe(3000n);
                expect(preview.vtxoCount).toBe(1);
            });
        });

        it("should include subdust when combined value exceeds dust threshold", async () => {
            const vtxos = [
                createMockVtxo(5000, "swept", false),
                createMockVtxo(600, "swept", false), // Subdust
                createMockVtxo(500, "swept", false), // Subdust
            ];
            const wallet = createMockWallet(vtxos, "arkade1myaddress");
            const manager = new VtxoManager(wallet);

            const txid = await manager.recoverVtxos();

            expect(txid).toBe("mock-txid");
            expect(wallet.settle).toHaveBeenCalledWith(
                {
                    inputs: vtxos.map(canonicalizeVtxoForTest),
                    outputs: [
                        {
                            address: "arkade1myaddress",
                            amount: 6100n,
                        },
                    ],
                },
                undefined,
            );
        });

        it("should include subdust based on total amount, not subdust alone", async () => {
            // This tests the fix: subdust alone (300) < dust (1000),
            // but total (700 + 300 = 1000) >= dust, so subdust should be included
            const vtxos = [
                createMockVtxo(700, "swept", false), // Regular but small
                createMockVtxo(300, "swept", false), // Subdust
            ];
            const wallet = createMockWallet(vtxos, "arkade1myaddress");
            const manager = new VtxoManager(wallet);

            const txid = await manager.recoverVtxos();

            expect(txid).toBe("mock-txid");
            expect(wallet.settle).toHaveBeenCalledWith(
                {
                    inputs: vtxos.map(canonicalizeVtxoForTest),
                    outputs: [
                        {
                            address: "arkade1myaddress",
                            amount: 1000n,
                        },
                    ],
                },
                undefined,
            );
        });

        it("should exclude subdust when total below dust threshold", async () => {
            // Total (500 + 400 = 900) < dust (1000), so only regular (non-subdust) VTXOs recovered
            // But since there are no regular VTXOs, this should actually throw
            const vtxos = [
                createMockVtxo(500, "swept", false), // Subdust
                createMockVtxo(400, "swept", false), // Subdust
            ];
            const wallet = createMockWallet(vtxos, "arkade1myaddress");
            const manager = new VtxoManager(wallet);

            await expect(manager.recoverVtxos()).rejects.toThrow("No recoverable VTXOs found");
        });

        it("should include preconfirmed subdust in recovery", async () => {
            const vtxos = [
                createMockVtxo(5000, "swept", false),
                createMockVtxo(600, "preconfirmed", false), // Preconfirmed subdust
                createMockVtxo(500, "preconfirmed", false), // Preconfirmed subdust
            ];
            const wallet = createMockWallet(vtxos, "arkade1myaddress");
            const manager = new VtxoManager(wallet);

            const txid = await manager.recoverVtxos();

            expect(txid).toBe("mock-txid");
            expect(wallet.settle).toHaveBeenCalledWith(
                {
                    inputs: vtxos.map(canonicalizeVtxoForTest),
                    outputs: [
                        {
                            address: "arkade1myaddress",
                            amount: 6100n,
                        },
                    ],
                },
                undefined,
            );
        });

        it("should pass event callback to settle", async () => {
            const vtxos = [createMockVtxo(5000, "swept", false)];
            const wallet = createMockWallet(vtxos);
            const manager = new VtxoManager(wallet);
            const callback = vi.fn();

            await manager.recoverVtxos(callback);

            expect(wallet.settle).toHaveBeenCalledWith(expect.any(Object), callback);
        });
    });
});

describe("VtxoManager - Lifecycle", () => {
    it("should subscribe to contract events when settlement is enabled", async () => {
        const unsubscribe = vi.fn();
        const contractManager = {
            onContractEvent: vi.fn().mockReturnValue(unsubscribe),
            refreshOutpoints: vi.fn().mockResolvedValue(undefined),
        };
        const wallet = createMockWallet(
            [],
            "tark1qpt0syx7j0jspe69kldtljet0x9jz6ns4xw70m0w0xl30yfhn0mzmxz6yz8rduexx9sv73mqth7ecy8rtzcgm498kad3avmhyhmy097ew6h83g",
            { contractManager },
        );

        new VtxoManager(wallet, {});
        await flushMicrotasks();

        expect(wallet.getContractManager).toHaveBeenCalledTimes(1);
        expect(contractManager.onContractEvent).toHaveBeenCalledTimes(1);
    });

    it("should not subscribe to contract events when settlement is disabled", async () => {
        const contractManager = {
            onContractEvent: vi.fn().mockReturnValue(() => {}),
            refreshOutpoints: vi.fn().mockResolvedValue(undefined),
            getContracts: vi.fn().mockResolvedValue([]),
        };
        const wallet = createMockWallet(
            [],
            "tark1qpt0syx7j0jspe69kldtljet0x9jz6ns4xw70m0w0xl30yfhn0mzmxz6yz8rduexx9sv73mqth7ecy8rtzcgm498kad3avmhyhmy097ew6h83g",
            { contractManager },
        );

        new VtxoManager(wallet, false);
        await flushMicrotasks();

        expect(wallet.getContractManager).not.toHaveBeenCalled();
        expect(contractManager.onContractEvent).not.toHaveBeenCalled();
    });

    it("should unsubscribe from contract events on dispose", async () => {
        const unsubscribe = vi.fn();
        const contractManager = {
            onContractEvent: vi.fn().mockReturnValue(unsubscribe),
            refreshOutpoints: vi.fn().mockResolvedValue(undefined),
        };
        const wallet = createMockWallet(
            [],
            "tark1qpt0syx7j0jspe69kldtljet0x9jz6ns4xw70m0w0xl30yfhn0mzmxz6yz8rduexx9sv73mqth7ecy8rtzcgm498kad3avmhyhmy097ew6h83g",
            { contractManager },
        );
        const manager = new VtxoManager(wallet, {});

        await flushMicrotasks();
        await manager.dispose();

        expect(unsubscribe).toHaveBeenCalledTimes(1);
    });
});

describe("VtxoManager - Renewal utilities", () => {
    describe("isVtxoExpiringSoon", () => {
        it("should return true for VTXO expiring within threshold", () => {
            const now = Date.now();
            const createdAt = new Date(now - 90_000);
            const vtxo: LegacyExtendedVirtualCoin = {
                txid: "test",
                vout: 0,
                value: 1000,
                createdAt,
                virtualStatus: {
                    state: "settled",
                    batchExpiry: now + 10_000, // expires in 10 seconds
                },
                expiresAt: new Date(now + 10_000),
            } as unknown as LegacyExtendedVirtualCoin;

            // duration = 10s + 90s = 100s

            // with 5 seconds of duration threshold should be false
            expect(isVtxoExpiringSoon(vtxo, 5_000)).toBe(false);
            // with 11 seconds of duration threshold should be true
            expect(isVtxoExpiringSoon(vtxo, 11_000)).toBe(true);
            // with 20 seconds of duration threshold should be true
            expect(isVtxoExpiringSoon(vtxo, 20_000)).toBe(true);
        });

        it("should return false for VTXO with no expiry", () => {
            const now = Date.now();
            const createdAt = new Date(now - 90_000);
            const vtxo: LegacyExtendedVirtualCoin = {
                txid: "test",
                vout: 0,
                value: 1000,
                createdAt,
                virtualStatus: {
                    state: "settled",
                    // no batchExpiry
                },
            } as unknown as LegacyExtendedVirtualCoin;

            const thresholdMs = 10_000; // 10 seconds threshold
            expect(isVtxoExpiringSoon(vtxo, thresholdMs)).toBe(false);
        });

        it("should return false for already expired VTXO", () => {
            const now = Date.now();
            const vtxo: LegacyExtendedVirtualCoin = {
                txid: "test",
                vout: 0,
                value: 1000,
                virtualStatus: {
                    state: "settled",
                    batchExpiry: now - 1000, // already expired
                },
                expiresAt: new Date(now - 1000),
            } as unknown as LegacyExtendedVirtualCoin;

            const thresholdMs = 10_000; // 10 seconds threshold
            expect(isVtxoExpiringSoon(vtxo, thresholdMs)).toBe(false);
        });

        it("should return false for an unrolled VTXO expiring within threshold", () => {
            // The arm the past-expiry test below cannot reach: there the early
            // "already expired" return answers first, so the exclusion under
            // test never runs.
            const now = Date.now();
            const expiring = (isUnrolled: boolean) =>
                ({
                    txid: isUnrolled ? "exited" : "healthy",
                    vout: 0,
                    value: 1000,
                    createdAt: new Date(now - 90_000),
                    virtualStatus: { state: "settled", batchExpiry: now + 10_000 },
                    expiresAt: new Date(now + 10_000),
                    isUnrolled,
                }) as unknown as NormalizedExtendedVirtualCoin;

            expect(isVtxoExpiringSoon(expiring(false), 20_000)).toBe(true);
            expect(isVtxoExpiringSoon(expiring(true), 20_000)).toBe(false);
        });
    });

    describe("getExpiringVtxos", () => {
        it("should filter VTXOs expiring within threshold", () => {
            const now = Date.now();
            const createdAt = new Date(now - 100_000);
            const vtxos: NormalizedExtendedVirtualCoin[] = [
                {
                    txid: "vtxo1",
                    vout: 0,
                    value: 1000,
                    createdAt,
                    virtualStatus: {
                        state: "settled",
                        batchExpiry: now + 5_000,
                    },
                    isSpent: false,
                    isSwept: false,
                    isPreconfirmed: false,
                    spentBy: "",
                    commitmentTxIds: [],
                    expiresAt: new Date(now + 5_000), // expiring soon
                } as unknown as NormalizedExtendedVirtualCoin,
                {
                    txid: "vtxo2",
                    vout: 0,
                    value: 2000,
                    createdAt,
                    virtualStatus: {
                        state: "settled",
                        batchExpiry: now + 20_000,
                    },
                    isSpent: false,
                    isSwept: false,
                    isPreconfirmed: false,
                    spentBy: "",
                    commitmentTxIds: [],
                    expiresAt: new Date(now + 20_000), // not expiring soon
                } as unknown as NormalizedExtendedVirtualCoin,
                {
                    txid: "vtxo3",
                    vout: 0,
                    value: 3000,
                    createdAt,
                    virtualStatus: {
                        state: "settled",
                        batchExpiry: now + 8_000,
                    },
                    isSpent: false,
                    isSwept: false,
                    isPreconfirmed: false,
                    spentBy: "",
                    commitmentTxIds: [],
                    expiresAt: new Date(now + 8_000), // expiring soon
                } as unknown as NormalizedExtendedVirtualCoin,
            ];

            const thresholdMs = 10_000; // 10 seconds threshold
            const dustAmount = 330n; // dust threshold
            const expiring = getExpiringAndRecoverableVtxos(vtxos, thresholdMs, dustAmount, {
                timestamp: new Date(),
            });

            expect(expiring).toHaveLength(2);
            expect(expiring[0].txid).toBe("vtxo1");
            expect(expiring[1].txid).toBe("vtxo3");
        });

        it("should return empty array when no VTXOs expiring", () => {
            const now = Date.now();
            const createdAt = new Date(now - 100_000);
            const vtxos: NormalizedExtendedVirtualCoin[] = [
                {
                    txid: "vtxo1",
                    vout: 0,
                    value: 1000,
                    createdAt,
                    virtualStatus: {
                        state: "settled",
                        batchExpiry: now + 200_000,
                    },
                } as unknown as NormalizedExtendedVirtualCoin,
            ];

            const thresholdMs = 10_000; // 10 seconds threshold
            const expiring = getExpiringAndRecoverableVtxos(vtxos, thresholdMs, 330n, {
                timestamp: new Date(),
            });

            expect(expiring).toHaveLength(0);
        });

        it("should not offer an unrolled VTXO for renewal once it is past expiry", () => {
            // NArk renews `Unrolled` eagerly; the SDK cannot re-batch an exit
            // output at all, so here the same fact excludes instead.
            const now = Date.now();
            const createdAt = new Date(now - 100_000);
            const expired = (txid: string, value: number, isUnrolled: boolean) =>
                ({
                    txid,
                    vout: 0,
                    value,
                    createdAt,
                    virtualStatus: { state: "settled", batchExpiry: now - 5_000 },
                    isSpent: false,
                    isSwept: false,
                    isPreconfirmed: false,
                    isUnrolled,
                    spentBy: "",
                    commitmentTxIds: [],
                    expiresAt: new Date(now - 5_000),
                }) as unknown as NormalizedExtendedVirtualCoin;

            const expiring = getExpiringAndRecoverableVtxos(
                [expired("healthy", 3000, false), expired("exited", 4000, true)],
                10_000,
                330n,
                { timestamp: new Date() },
            );

            expect(expiring.map((v) => v.txid)).toEqual(["healthy"]);
        });

        it("should not offer an unrolled subdust VTXO for renewal", () => {
            // Subdust is a value property, orthogonal to expiry, so this coin
            // never reaches `isVtxoExpiringSoon`'s guard — only the filter's own
            // leading exclusion keeps it out.
            const subdust = (txid: string, isUnrolled: boolean) =>
                ({
                    txid,
                    vout: 0,
                    value: 100, // below the 330 dust threshold
                    createdAt: new Date(Date.now() - 100_000),
                    virtualStatus: { state: "settled" }, // no expiry
                    isSpent: false,
                    isSwept: false,
                    isPreconfirmed: false,
                    isUnrolled,
                    spentBy: "",
                    commitmentTxIds: [],
                }) as unknown as NormalizedExtendedVirtualCoin;

            const expiring = getExpiringAndRecoverableVtxos(
                [subdust("healthy", false), subdust("exited", true)],
                10_000,
                330n,
                { timestamp: new Date() },
            );

            expect(expiring.map((v) => v.txid)).toEqual(["healthy"]);
        });

        it("should return recoverable and subdust VTXOs", () => {
            const now = Date.now();
            const createdAt = new Date(now - 100_000);
            const vtxos: NormalizedExtendedVirtualCoin[] = [
                {
                    txid: "vtxo1",
                    vout: 0,
                    value: 1000,
                    createdAt,
                    virtualStatus: {
                        state: "swept", // recoverable
                        batchExpiry: now - 5000, // expired
                    },
                    isSpent: false,
                    isSwept: true,
                    isPreconfirmed: false,
                    spentBy: "",
                    commitmentTxIds: [],
                    expiresAt: new Date(now - 5000),
                } as unknown as NormalizedExtendedVirtualCoin,
                {
                    txid: "vtxo2",
                    vout: 0,
                    value: 21, // subdust
                    createdAt,
                    virtualStatus: {
                        state: "settled",
                        batchExpiry: now + 200_000,
                    },
                    isSpent: false,
                    isSwept: false,
                    isPreconfirmed: false,
                    spentBy: "",
                    commitmentTxIds: [],
                    expiresAt: new Date(now + 200_000), // not expiring soon
                } as unknown as NormalizedExtendedVirtualCoin,
                {
                    txid: "vtxo3",
                    vout: 0,
                    value: 3000,
                    createdAt,
                    virtualStatus: {
                        state: "settled",
                        batchExpiry: now + 8_000,
                    },
                    isSpent: false,
                    isSwept: false,
                    isPreconfirmed: false,
                    spentBy: "",
                    commitmentTxIds: [],
                    expiresAt: new Date(now + 8_000), // expiring soon
                } as unknown as NormalizedExtendedVirtualCoin,
            ];

            const thresholdMs = 10_000; // 10 seconds threshold
            const dustAmount = 330n; // dust threshold
            const expiring = getExpiringAndRecoverableVtxos(vtxos, thresholdMs, dustAmount, {
                timestamp: new Date(),
            });

            expect(expiring).toHaveLength(3);
            expect(expiring[0].txid).toBe("vtxo1");
            expect(expiring[1].txid).toBe("vtxo2");
            expect(expiring[2].txid).toBe("vtxo3");
        });
    });
});

describe("VtxoManager - Renewal", () => {
    describe("getExpiringVtxos method", () => {
        it("should return expiring VTXOs when renewal is enabled", async () => {
            const now = Date.now();
            const createdAt = new Date(now - 100_000);
            const vtxos: LegacyExtendedVirtualCoin[] = [
                {
                    txid: "vtxo1",
                    vout: 0,
                    value: 5000,
                    createdAt,
                    virtualStatus: {
                        state: "settled",
                        batchExpiry: now + 40_000,
                    },
                    isSpent: false,
                    isSwept: false,
                    isPreconfirmed: false,
                    spentBy: "",
                    commitmentTxIds: [],
                    expiresAt: new Date(now + 40_000), // expires in 40 seconds
                } as unknown as LegacyExtendedVirtualCoin,
                {
                    txid: "vtxo2",
                    vout: 0,
                    value: 3000,
                    createdAt,
                    virtualStatus: {
                        state: "settled",
                        batchExpiry: now + 60_000,
                    },
                    isSpent: false,
                    isSwept: false,
                    isPreconfirmed: false,
                    spentBy: "",
                    commitmentTxIds: [],
                    expiresAt: new Date(now + 60_000), // expires in 60 seconds
                } as unknown as LegacyExtendedVirtualCoin,
                {
                    txid: "vtxo3",
                    vout: 0,
                    value: 3000,
                    createdAt,
                    virtualStatus: {
                        state: "settled",
                        batchExpiry: now + 200_000,
                    },
                    isSpent: false,
                    isSwept: false,
                    isPreconfirmed: false,
                    spentBy: "",
                    commitmentTxIds: [],
                    expiresAt: new Date(now + 200_000), // expires in 200 seconds
                } as unknown as LegacyExtendedVirtualCoin,
            ];
            const wallet = createMockWallet(vtxos);
            const manager = new VtxoManager(wallet, {
                vtxoThreshold: 100, // 100 seconds
            });

            const expiring = await manager.getExpiringVtxos();

            expect(expiring).toHaveLength(2);
            expect(expiring[0].txid).toBe("vtxo1");
            expect(expiring[1].txid).toBe("vtxo2");
        });

        it("should exclude an unrolled VTXO expiring within the threshold", async () => {
            const now = Date.now();
            const soon = (txid: string, value: number, isUnrolled: boolean) =>
                ({
                    txid,
                    vout: 0,
                    value,
                    createdAt: new Date(now - 100_000),
                    virtualStatus: { state: "settled", batchExpiry: now + 40_000 },
                    isSpent: false,
                    isSwept: false,
                    isPreconfirmed: false,
                    isUnrolled,
                    spentBy: "",
                    commitmentTxIds: [],
                    expiresAt: new Date(now + 40_000),
                }) as unknown as NormalizedExtendedVirtualCoin;
            const vtxos = [soon("healthy", 5000, false), soon("exited", 3000, true)];
            const wallet = createMockWallet(vtxos);
            // The bare mock hands back the snapshot verbatim; the real wallet
            // reads it through `filterSnapshotVtxos`, which is where the exit is
            // dropped — so the renewal selection only holds if the manager asks
            // for a filter that leaves `withUnrolled` off.
            (wallet.getSpendableVtxos as any).mockImplementation(async (filter: any) =>
                filterSnapshotVtxos([{ contract: {}, vtxos } as any], filter, new Set()),
            );
            const manager = new VtxoManager(wallet, {
                vtxoThreshold: 100,
            });

            const expiring = await manager.getExpiringVtxos();

            expect(expiring.map((v) => v.txid)).toEqual(["healthy"]);
        });

        it("should return empty array when no VTXOs have expiry set", async () => {
            const vtxos: LegacyExtendedVirtualCoin[] = [
                {
                    txid: "vtxo1",
                    vout: 0,
                    value: 5000,
                    virtualStatus: { state: "settled" }, // No batchExpiry
                } as unknown as LegacyExtendedVirtualCoin,
            ];
            const wallet = createMockWallet(vtxos);
            const manager = new VtxoManager(wallet);

            const expiring = await manager.getExpiringVtxos();

            expect(expiring).toEqual([]);
        });

        it("should override thresholdMs parameter", async () => {
            const now = Date.now();
            const createdAt = new Date(now - 100_000);
            const vtxos: LegacyExtendedVirtualCoin[] = [
                {
                    txid: "vtxo1",
                    vout: 0,
                    value: 5000,
                    createdAt,
                    virtualStatus: {
                        state: "settled",
                        batchExpiry: now + 4 * 86400000, // in 4 days, not expiring soon with default threshold
                    },
                } as unknown as LegacyExtendedVirtualCoin,
            ];
            const wallet = createMockWallet(vtxos);
            const manager = new VtxoManager(wallet);

            const expiring = await manager.getExpiringVtxos(6 * 86400000); // Override to 3 days

            expect(expiring).toHaveLength(1);
            expect(expiring[0].txid).toBe("vtxo1");
        });

        it("should handle empty VTXO array gracefully", async () => {
            const wallet = createMockWallet([]);
            const manager = new VtxoManager(wallet);

            const expiring = await manager.getExpiringVtxos();

            expect(expiring).toEqual([]);
        });

        it("should use default thresholdMs when not specified", async () => {
            const now = Date.now();
            const vtxos: LegacyExtendedVirtualCoin[] = [
                {
                    txid: "vtxo1",
                    vout: 0,
                    value: 5000,
                    virtualStatus: {
                        state: "settled",
                        batchExpiry: now + 6 * 86_400_000, // 6 days, 86_400_000ms = 1 day
                    },
                } as unknown as LegacyExtendedVirtualCoin,
            ];
            const wallet = createMockWallet(vtxos);
            // No thresholdMs in config, should use DEFAULT_SETTLEMENT_CONFIG.vtxoThreshold (3 days)
            const manager = new VtxoManager(wallet);

            const expiring = await manager.getExpiringVtxos();

            expect(expiring).toEqual([]);
        });

        it("should handle already expired VTXOs", async () => {
            const now = Date.now();
            const vtxos: LegacyExtendedVirtualCoin[] = [
                {
                    txid: "vtxo1",
                    vout: 0,
                    value: 5000,
                    virtualStatus: {
                        state: "settled",
                        batchExpiry: now - 1000, // Already expired
                    },
                    isSpent: true,
                } as unknown as LegacyExtendedVirtualCoin,
            ];
            const wallet = createMockWallet(vtxos);
            const manager = new VtxoManager(wallet);

            const expiring = await manager.getExpiringVtxos();

            // Already expired VTXOs shouldn't be in "expiring soon" list
            expect(expiring).toEqual([]);
        });

        it("should handle mixed VTXOs with and without expiry", async () => {
            const now = Date.now();
            const createdAt = new Date(now - 100_000);
            const vtxos: LegacyExtendedVirtualCoin[] = [
                {
                    txid: "vtxo1",
                    vout: 0,
                    value: 5000,
                    createdAt,
                    virtualStatus: {
                        state: "settled",
                        batchExpiry: now + 5_000,
                    },
                    isSpent: false,
                    isSwept: false,
                    isPreconfirmed: false,
                    spentBy: "",
                    commitmentTxIds: [],
                    expiresAt: new Date(now + 5_000), // 5 seconds (expiring soon)
                } as unknown as LegacyExtendedVirtualCoin,
                {
                    txid: "vtxo2",
                    vout: 0,
                    value: 3000,
                    createdAt,
                    virtualStatus: { state: "settled" }, // No expiry
                } as unknown as LegacyExtendedVirtualCoin,
                {
                    txid: "vtxo3",
                    vout: 0,
                    value: 2000,
                    createdAt,
                    virtualStatus: {
                        state: "settled",
                        batchExpiry: now + 100_000,
                    },
                    isSpent: false,
                    isSwept: false,
                    isPreconfirmed: false,
                    spentBy: "",
                    commitmentTxIds: [],
                    expiresAt: new Date(now + 100_000), // not expiring soon
                } as unknown as LegacyExtendedVirtualCoin,
            ];
            const wallet = createMockWallet(vtxos);
            const manager = new VtxoManager(wallet, {
                vtxoThreshold: 10,
            });

            const expiring = await manager.getExpiringVtxos();

            expect(expiring).toHaveLength(1);
            expect(expiring[0].txid).toBe("vtxo1");
        });
    });

    describe("renewVtxos", () => {
        it("should throw error when no VTXOs available", async () => {
            const wallet = createMockWallet([]);
            const manager = new VtxoManager(wallet);

            await expect(manager.renewVtxos()).rejects.toThrow("No VTXOs available to renew");
        });

        it("should settle all VTXOs back to wallet address", async () => {
            const now = Date.now();
            const createdAt = new Date(now - 100_000);
            const vtxos = [
                {
                    txid: "tx1",
                    vout: 0,
                    value: 5000,
                    createdAt,
                    virtualStatus: {
                        state: "settled",
                        batchExpiry: now + 5000, // expiring soon
                    },
                    status: { confirmed: true },
                    isUnrolled: false,
                    isSpent: false,
                } as any,
                {
                    txid: "tx2",
                    vout: 0,
                    value: 3000,
                    createdAt,
                    virtualStatus: {
                        state: "settled",
                        batchExpiry: now + 5000, // expiring soon
                    },
                    status: { confirmed: true },
                    isUnrolled: false,
                    isSpent: false,
                } as any,
            ];
            const wallet = createMockWallet(vtxos, "arkade1myaddress");
            const manager = new VtxoManager(wallet, {});

            const txid = await manager.renewVtxos();

            expect(txid).toBe("mock-txid");
        });

        it("should cap the number of renewed VTXOs per settlement", async () => {
            const now = Date.now();
            const createdAt = new Date(now - 100_000);
            const count = MAX_VTXOS_PER_SETTLEMENT + 10;
            const value = 5000;
            const vtxos = Array.from(
                { length: count },
                (_, i) =>
                    ({
                        txid: `tx-${i}`,
                        vout: 0,
                        value,
                        createdAt,
                        virtualStatus: {
                            state: "settled",
                            batchExpiry: now + 5000, // expiring soon
                        },
                        status: { confirmed: true },
                        isUnrolled: false,
                        isSpent: false,
                    }) as any,
            );
            const wallet = createMockWallet(vtxos, "arkade1myaddress");
            const manager = new VtxoManager(wallet, {});

            const txid = await manager.renewVtxos();

            expect(txid).toBe("mock-txid");
            const settleArgs = (wallet.settle as any).mock.calls[0][0];
            expect(settleArgs.inputs).toHaveLength(MAX_VTXOS_PER_SETTLEMENT);
            // Output amount is summed from the capped set, not the full list.
            expect(settleArgs.outputs[0].amount).toBe(BigInt(MAX_VTXOS_PER_SETTLEMENT * value));
        });

        it("should cap the renewal batch to the server's vtxoMaxAmount", async () => {
            const now = Date.now();
            const createdAt = new Date(now - 100_000);
            const value = 5000;
            // 10 expiring VTXOs = 50000 total, but the server caps a single
            // virtual output at 12000: only 2 * 5000 = 10000 is renewed now, the
            // rest on the next cycle.
            const vtxos = Array.from(
                { length: 10 },
                (_, i) =>
                    ({
                        txid: `tx-${i}`,
                        vout: 0,
                        value,
                        createdAt,
                        virtualStatus: { state: "settled", batchExpiry: now + 5000 },
                        status: { confirmed: true },
                        isUnrolled: false,
                        isSpent: false,
                    }) as any,
            );
            const wallet = createMockWallet(vtxos, "arkade1myaddress", {
                vtxoMaxAmount: 12000n,
            });
            const manager = new VtxoManager(wallet, {});

            const txid = await manager.renewVtxos();

            expect(txid).toBe("mock-txid");
            const settleArgs = (wallet.settle as any).mock.calls[0][0];
            expect(settleArgs.inputs).toHaveLength(2);
            expect(settleArgs.outputs[0].amount).toBe(10000n);
            expect(settleArgs.outputs[0].amount).toBeLessThanOrEqual(12000n);
        });

        it("warns when an oversized VTXO cannot be renewed within vtxoMaxAmount", async () => {
            const now = Date.now();
            const createdAt = new Date(now - 100_000);
            // The soonest-expiring VTXO (12000) alone exceeds the 10000 ceiling,
            // so it is skipped and drifts toward a unilateral exit while the
            // smaller 5000 one renews. The skip must be surfaced, not silent.
            const vtxos = [
                {
                    txid: "oversized",
                    vout: 0,
                    value: 12_000,
                    createdAt,
                    virtualStatus: { state: "settled", batchExpiry: now + 1_000 },
                    status: { confirmed: true },
                    isUnrolled: false,
                    isSpent: false,
                } as any,
                {
                    txid: "fits",
                    vout: 0,
                    value: 5_000,
                    createdAt,
                    virtualStatus: { state: "settled", batchExpiry: now + 5_000 },
                    status: { confirmed: true },
                    isUnrolled: false,
                    isSpent: false,
                } as any,
            ];
            const wallet = createMockWallet(vtxos, "arkade1myaddress", {
                vtxoMaxAmount: 10_000n,
            });
            const manager = new VtxoManager(wallet, {});
            const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

            try {
                const txid = await manager.renewVtxos();

                expect(txid).toBe("mock-txid");
                const settleArgs = (wallet.settle as any).mock.calls[0][0];
                expect(settleArgs.inputs).toHaveLength(1);
                expect(settleArgs.inputs[0].txid).toBe("fits");
                expect(warnSpy).toHaveBeenCalledWith(
                    expect.stringContaining("exceed the per-output limit 10000"),
                );
            } finally {
                warnSpy.mockRestore();
            }
        });

        it("should renew the soonest-expiring VTXOs first when capping", async () => {
            // The 10 most urgent VTXOs are listed AFTER 50 less-urgent ones.
            // Sorting by expiry before the cap must rescue them so they don't
            // miss their renewal window and get forced into a unilateral exit.
            const now = Date.now();
            const createdAt = new Date(now - 100_000);
            const value = 5000;
            const makeExpiring = (count: number, expiry: number, prefix: string) =>
                Array.from(
                    { length: count },
                    (_, i) =>
                        ({
                            txid: `${prefix}-${i}`,
                            vout: 0,
                            value,
                            createdAt,
                            virtualStatus: { state: "settled", batchExpiry: expiry },
                            status: { confirmed: true },
                            isUnrolled: false,
                            isSpent: false,
                            isSwept: false,
                            isPreconfirmed: false,
                            spentBy: "",
                            commitmentTxIds: [],
                            expiresAt: new Date(expiry),
                        }) as any,
                );
            const lessUrgent = makeExpiring(MAX_VTXOS_PER_SETTLEMENT, now + 200_000, "far");
            const urgent = makeExpiring(10, now + 1_000, "urgent");
            const wallet = createMockWallet([...lessUrgent, ...urgent], "arkade1myaddress");
            const manager = new VtxoManager(wallet, {});

            const txid = await manager.renewVtxos();

            expect(txid).toBe("mock-txid");
            const settleArgs = (wallet.settle as any).mock.calls[0][0];
            expect(settleArgs.inputs).toHaveLength(MAX_VTXOS_PER_SETTLEMENT);
            const inputTxids = settleArgs.inputs.map((v: any) => v.txid);
            for (let i = 0; i < 10; i++) {
                expect(inputTxids).toContain(`urgent-${i}`);
            }
        });

        it("should prioritize swept recoverable VTXOs without batch expiry when capping", async () => {
            const now = Date.now();
            const createdAt = new Date(now - 100_000);
            const value = 5000;
            const makeVtxo = (
                count: number,
                prefix: string,
                state: "settled" | "swept",
                batchExpiry?: number,
            ) =>
                Array.from(
                    { length: count },
                    (_, i) =>
                        ({
                            txid: `${prefix}-${i}`,
                            vout: 0,
                            value,
                            createdAt,
                            virtualStatus:
                                batchExpiry === undefined ? { state } : { state, batchExpiry },
                            status: { confirmed: true },
                            isUnrolled: false,
                            isSpent: false,
                            isSwept: state === "swept",
                            isPreconfirmed: false,
                            spentBy: "",
                            commitmentTxIds: [],
                            expiresAt:
                                batchExpiry === undefined ? undefined : new Date(batchExpiry),
                        }) as any,
                );

            const future = makeVtxo(MAX_VTXOS_PER_SETTLEMENT, "future", "settled", now + 200_000);
            const swept = makeVtxo(10, "swept", "swept");
            const wallet = createMockWallet([...future, ...swept], "arkade1myaddress");
            const manager = new VtxoManager(wallet, {});

            const txid = await manager.renewVtxos();

            expect(txid).toBe("mock-txid");
            const settleArgs = (wallet.settle as any).mock.calls[0][0];
            expect(settleArgs.inputs).toHaveLength(MAX_VTXOS_PER_SETTLEMENT);
            const inputTxids = settleArgs.inputs.map((v: any) => v.txid);
            for (let i = 0; i < 10; i++) {
                expect(inputTxids).toContain(`swept-${i}`);
            }
        });

        it("should throw error when total amount is below dust threshold", async () => {
            const vtxos = [
                {
                    txid: "tx1",
                    vout: 0,
                    value: 500,
                    virtualStatus: { state: "settled" },
                    status: { confirmed: true },
                    createdAt: new Date(),
                    isUnrolled: false,
                    isSpent: false,
                } as any,
                {
                    txid: "tx2",
                    vout: 0,
                    value: 400,
                    virtualStatus: { state: "settled" },
                    status: { confirmed: true },
                    createdAt: new Date(),
                    isUnrolled: false,
                    isSpent: false,
                } as any,
            ];
            const wallet = createMockWallet(vtxos);
            const manager = new VtxoManager(wallet, {});

            await expect(manager.renewVtxos()).rejects.toThrow(
                "Total amount 900 is below dust threshold 1000",
            );
        });

        it("should include recoverable VTXOs in renewal", async () => {
            const now = Date.now();
            const createdAt = new Date(now - 100_000);
            const vtxos = [
                {
                    txid: "tx1",
                    vout: 0,
                    value: 5000,
                    createdAt,
                    virtualStatus: {
                        state: "settled",
                        batchExpiry: now + 5000, // expiring soon
                    },
                    status: { confirmed: true },
                    isUnrolled: false,
                    isSpent: false,
                } as any,
                {
                    txid: "tx2",
                    vout: 0,
                    value: 3000,
                    createdAt,
                    virtualStatus: {
                        state: "swept",
                        batchExpiry: now - 5000, // swept and recoverable
                    },
                    status: { confirmed: true },
                    isUnrolled: false,
                    isSpent: false,
                } as any,
            ];
            const wallet = createMockWallet(vtxos, "arkade1myaddress");
            const manager = new VtxoManager(wallet, {});

            const txid = await manager.renewVtxos();

            expect(txid).toBe("mock-txid");
            expect(wallet.settle).toHaveBeenCalledWith(
                {
                    inputs: vtxos.map(canonicalizeVtxoForTest),
                    outputs: [
                        {
                            address: "arkade1myaddress",
                            amount: 8000n,
                        },
                    ],
                },
                undefined,
            );
        });

        it("should pass event callback to settle", async () => {
            const now = Date.now();
            const createdAt = new Date(now - 100_000);
            const vtxos = [
                {
                    txid: "tx1",
                    vout: 0,
                    value: 5000,
                    createdAt,
                    virtualStatus: {
                        state: "settled",
                        batchExpiry: now + 5000,
                    },
                    status: { confirmed: true },
                    isUnrolled: false,
                    isSpent: false,
                } as any,
            ];
            const wallet = createMockWallet(vtxos);
            const manager = new VtxoManager(wallet, {});
            const callback = vi.fn();

            await manager.renewVtxos(callback);

            expect(wallet.settle).toHaveBeenCalledWith(expect.any(Object), callback);
        });
    });
});

describe("SettlementConfig", () => {
    describe("DEFAULT_SETTLEMENT_CONFIG", () => {
        it("should have correct default values", () => {
            expect(DEFAULT_SETTLEMENT_CONFIG.vtxoThreshold).toBe(DEFAULT_THRESHOLD_SECONDS);
            expect(DEFAULT_SETTLEMENT_CONFIG.boardingUtxoSweep).toBe(true);
        });
    });

    describe("VtxoManager constructor normalization", () => {
        it("validates polling duration while accepting zero", async () => {
            const wallet = createMockWallet([]);
            for (const value of [-1, 0.5, NaN, Infinity, 2 ** 31]) {
                expect(() => new VtxoManager(wallet, { pollIntervalMs: value })).toThrow(
                    "pollIntervalMs",
                );
            }
            const manager = new VtxoManager(wallet, { pollIntervalMs: 0 });
            expect(manager.settlementConfig).toEqual({ pollIntervalMs: 0 });
            await manager.dispose();
        });

        it("should enable settlementConfig by default when no config provided", () => {
            const wallet = createMockWallet();
            const manager = new VtxoManager(wallet);

            expect(manager.settlementConfig).toEqual(DEFAULT_SETTLEMENT_CONFIG);
        });

        it("should use settlementConfig directly when provided", () => {
            const wallet = createMockWallet();
            const config: SettlementConfig = {
                vtxoThreshold: 86400,
                boardingUtxoSweep: true,
            };
            const manager = new VtxoManager(wallet, config);

            expect(manager.settlementConfig).toEqual(config);
        });

        it("should accept empty object as settlementConfig (enable with defaults)", () => {
            const wallet = createMockWallet();
            const manager = new VtxoManager(wallet, {});

            expect(manager.settlementConfig).toEqual({});
        });

        it("should accept false to explicitly disable", () => {
            const wallet = createMockWallet();
            const manager = new VtxoManager(wallet, false);

            expect(manager.settlementConfig).toBe(false);
        });
    });

    describe("getExpiringVtxos with settlementConfig", () => {
        it("should return empty array when settlementConfig is false", async () => {
            const now = Date.now();
            const vtxos: LegacyExtendedVirtualCoin[] = [
                {
                    txid: "vtxo1",
                    vout: 0,
                    value: 5000,
                    createdAt: new Date(now - 100_000),
                    virtualStatus: {
                        state: "settled",
                        batchExpiry: now + 1000,
                    },
                    isSpent: false,
                    isSwept: false,
                    isPreconfirmed: false,
                    spentBy: "",
                    commitmentTxIds: [],
                    expiresAt: new Date(now + 1000), // about to expire
                } as unknown as LegacyExtendedVirtualCoin,
            ];
            const wallet = createMockWallet(vtxos);
            const manager = new VtxoManager(wallet, false);

            const expiring = await manager.getExpiringVtxos();

            expect(expiring).toHaveLength(0);
        });

        it("should still allow thresholdMs override even when settlementConfig is false", async () => {
            const now = Date.now();
            const vtxos: LegacyExtendedVirtualCoin[] = [
                {
                    txid: "vtxo1",
                    vout: 0,
                    value: 5000,
                    createdAt: new Date(now - 100_000),
                    virtualStatus: {
                        state: "settled",
                        batchExpiry: now + 1000,
                    },
                    isSpent: false,
                    isSwept: false,
                    isPreconfirmed: false,
                    spentBy: "",
                    commitmentTxIds: [],
                    expiresAt: new Date(now + 1000), // about to expire
                } as unknown as LegacyExtendedVirtualCoin,
            ];
            const wallet = createMockWallet(vtxos);
            const manager = new VtxoManager(wallet, false);

            // Explicit thresholdMs override should work even with false config
            const expiring = await manager.getExpiringVtxos(999_999);

            expect(expiring).toHaveLength(1);
        });

        it("should use vtxoThreshold from settlementConfig (converted to ms)", async () => {
            const now = Date.now();
            const createdAt = new Date(now - 100_000);
            const vtxos: LegacyExtendedVirtualCoin[] = [
                {
                    txid: "vtxo1",
                    vout: 0,
                    value: 5000,
                    createdAt,
                    virtualStatus: {
                        state: "settled",
                        batchExpiry: now + 50_000,
                    },
                    isSpent: false,
                    isSwept: false,
                    isPreconfirmed: false,
                    spentBy: "",
                    commitmentTxIds: [],
                    expiresAt: new Date(now + 50_000), // expires in 50 seconds
                } as unknown as LegacyExtendedVirtualCoin,
            ];
            const wallet = createMockWallet(vtxos);
            // 100 seconds threshold → 50s remaining is within threshold
            const manager = new VtxoManager(wallet, {
                vtxoThreshold: 100,
            });

            const expiring = await manager.getExpiringVtxos();

            expect(expiring).toHaveLength(1);
        });

        it("should not return VTXOs outside settlementConfig threshold", async () => {
            const now = Date.now();
            const createdAt = new Date(now - 100_000);
            const vtxos: LegacyExtendedVirtualCoin[] = [
                {
                    txid: "vtxo1",
                    vout: 0,
                    value: 5000,
                    createdAt,
                    virtualStatus: {
                        state: "settled",
                        batchExpiry: now + 200_000,
                    },
                    isSpent: false,
                    isSwept: false,
                    isPreconfirmed: false,
                    spentBy: "",
                    commitmentTxIds: [],
                    expiresAt: new Date(now + 200_000), // expires in 200 seconds
                } as unknown as LegacyExtendedVirtualCoin,
            ];
            const wallet = createMockWallet(vtxos);
            // 100 seconds threshold → 200s remaining is NOT within threshold
            const manager = new VtxoManager(wallet, {
                vtxoThreshold: 100,
            });

            const expiring = await manager.getExpiringVtxos();

            expect(expiring).toHaveLength(0);
        });
    });

    describe("Wallet disposal", () => {
        it("should cache the owned VtxoManager", async () => {
            const wallet = Object.create(Wallet.prototype) as Wallet & {
                settlementConfig: Wallet["settlementConfig"];
            };

            wallet.settlementConfig = false;

            const manager1 = await wallet.getVtxoManager();
            const manager2 = await wallet.getVtxoManager();

            expect(manager1).toBe(manager2);
        });

        it("should dispose the owned VtxoManager", async () => {
            const managerDispose = vi.fn().mockResolvedValue(undefined);
            const contractManagerDispose = vi.fn();
            const wallet = Object.create(Wallet.prototype) as Wallet;
            Object.assign(wallet, {
                reservationWrites: new Set(),
                _vtxoManager: { dispose: managerDispose },
                _contractManager: { dispose: contractManagerDispose },
                _restores: new RestoreQueue(),
            });

            await wallet.dispose();

            expect(managerDispose).toHaveBeenCalledTimes(1);
            expect(contractManagerDispose).toHaveBeenCalledTimes(1);
        });
    });
});

describe("VtxoManager - Boarding UTXO Sweep", () => {
    const userKey = new Uint8Array(32).fill(0x01);
    const currentSigner = new Uint8Array(32).fill(0x02);
    const deprecatedSigner = new Uint8Array(32).fill(0x03);
    const SEVEN_DAYS: RelativeTimelock = { type: "seconds", value: 604672n }; // multiple of 512
    const TEN_BLOCKS: RelativeTimelock = { type: "blocks", value: 10n };
    const regtest = getNetwork("regtest");

    const boardingScript = (
        csvTimelock: RelativeTimelock = SEVEN_DAYS,
        serverPubKey: Uint8Array = currentSigner,
    ) => new DefaultVtxo.Script({ pubKey: userKey, serverPubKey, csvTimelock });

    // Helper to create mock ExtendedCoin (boarding UTXO) sitting on `script`'s address.
    const createMockBoardingUtxo = (
        value: number,
        blockTime?: number,
        blockHeight?: number,
        script: DefaultVtxo.Script = boardingScript(),
    ): ExtendedCoin =>
        extendCoinWithTapscript(script, {
            txid: value.toString(16).padStart(64, "0"),
            vout: 0,
            value,
            status: {
                confirmed: !!blockTime,
                block_time: blockTime,
                block_height: blockHeight ?? (blockTime ? 100 : undefined),
            },
        });

    // Mock wallet with boarding UTXO support
    const createMockWalletWithBoarding = (
        boardingUtxos: ExtendedCoin[] = [],
        opts: {
            boardingAddress?: string;
            feeRate?: number;
            chainTipHeight?: number;
            /** The wallet's current boarding delay. */
            timelock?: RelativeTimelock;
            /** What `getSelectableBoardingUtxoGroups` answers; absent → the wallet lacks it. */
            groups?: { serverPubKey: string; coins: ExtendedCoin[] }[];
        } = {},
    ) => {
        const {
            boardingAddress = "bcrt1qtest",
            feeRate = 1,
            chainTipHeight = 1000,
            timelock = SEVEN_DAYS,
            groups,
        } = opts;
        const contractManager = {
            onContractEvent: vi.fn().mockReturnValue(() => {}),
            refreshOutpoints: vi.fn().mockResolvedValue(undefined),
            getContracts: vi.fn().mockResolvedValue([]),
        };

        return {
            getVtxos: vi.fn().mockResolvedValue([]),
            getSpendableVtxos: vi.fn().mockResolvedValue([]),
            getAddress: vi
                .fn()
                .mockResolvedValue(
                    "tark1qpt0syx7j0jspe69kldtljet0x9jz6ns4xw70m0w0xl30yfhn0mzmxz6yz8rduexx9sv73mqth7ecy8rtzcgm498kad3avmhyhmy097ew6h83g",
                ),
            getDelegateManager: vi.fn().mockResolvedValue(undefined),
            getDelegatorManager: vi.fn().mockResolvedValue(undefined),
            getContractManager: vi.fn().mockResolvedValue(contractManager),
            settle: vi.fn().mockResolvedValue("mock-txid"),
            dustAmount: 330n,
            getBoardingUtxos: vi.fn().mockResolvedValue(boardingUtxos),
            ...(groups && {
                getSelectableBoardingUtxoGroups: vi.fn().mockResolvedValue(groups),
            }),
            getBoardingAddress: vi.fn().mockResolvedValue(boardingAddress),
            boardingTapscript: boardingScript(timelock),
            onchainProvider: {
                getFeeRate: vi.fn().mockResolvedValue(feeRate),
                broadcastTransaction: vi.fn().mockResolvedValue("sweep-txid"),
                getChainTip: vi.fn().mockResolvedValue({
                    height: chainTipHeight,
                    time: Math.floor(Date.now() / 1000),
                    hash: "0".repeat(64),
                }),
                getMedianTimePast: vi.fn().mockImplementation(async (height: number) => {
                    if (height === chainTipHeight) return Math.floor(Date.now() / 1000);
                    const coin = [...boardingUtxos, ...(groups ?? []).flatMap((g) => g.coins)].find(
                        (candidate) => candidate.status.block_height === height + 1,
                    );
                    return coin?.status.block_time ?? Math.floor(Date.now() / 1000) - 3600;
                }),
            },
            arkProvider: {
                getInfo: vi.fn().mockResolvedValue({ fees: { intentFee: {} } }),
            },
            network: regtest,
            identity: {
                sign: vi.fn().mockImplementation((tx: any) => tx),
                xOnlyPublicKey: vi.fn().mockResolvedValue(new Uint8Array(32)),
            },
            // Descriptor-aware on-chain boarding signer (plan §6-III.3). Stands in for signing
            // and hands back the unsigned tx, so a sweep can be broadcast and inspected.
            signOnchainBoardingTx: vi.fn().mockImplementation(async (tx: any) => ({
                finalize: () => {},
                hex: "signed-sweep",
                tx,
            })),
        } as any;
    };

    describe("getExpiredBoardingUtxos", () => {
        it("should return empty array when no boarding UTXOs", async () => {
            const wallet = createMockWalletWithBoarding([]);
            const manager = new VtxoManager(wallet, {
                boardingUtxoSweep: true,
            });

            const expired = await manager.getExpiredBoardingUtxos();

            expect(expired).toHaveLength(0);
        });

        it("should filter out unconfirmed UTXOs (no block_time)", async () => {
            const utxos = [createMockBoardingUtxo(10000, undefined)];
            const wallet = createMockWalletWithBoarding(utxos);
            const manager = new VtxoManager(wallet, {
                boardingUtxoSweep: true,
            });

            const expired = await manager.getExpiredBoardingUtxos();

            expect(expired).toHaveLength(0);
        });

        it("should return expired UTXOs when timelock is satisfied", async () => {
            // The CSV timelock is 604672 seconds (~7 days)
            // block_time far in the past → timelock satisfied
            const pastBlockTime = Math.floor(Date.now() / 1000) - 700_000;
            const utxos = [
                createMockBoardingUtxo(50000, pastBlockTime),
                createMockBoardingUtxo(30000, pastBlockTime),
            ];
            const wallet = createMockWalletWithBoarding(utxos);
            const manager = new VtxoManager(wallet, {
                boardingUtxoSweep: true,
            });

            const expired = await manager.getExpiredBoardingUtxos();

            expect(expired).toHaveLength(2);
        });

        it("should filter out UTXOs whose timelock is not yet satisfied", async () => {
            // block_time is very recent → timelock NOT satisfied
            const recentBlockTime = Math.floor(Date.now() / 1000) - 60;
            const utxos = [createMockBoardingUtxo(50000, recentBlockTime)];
            const wallet = createMockWalletWithBoarding(utxos);
            const manager = new VtxoManager(wallet, {
                boardingUtxoSweep: true,
            });

            const expired = await manager.getExpiredBoardingUtxos();

            expect(expired).toHaveLength(0);
        });

        it("should return mixed results (some expired, some not)", async () => {
            const pastBlockTime = Math.floor(Date.now() / 1000) - 700_000;
            const recentBlockTime = Math.floor(Date.now() / 1000) - 60;
            const utxos = [
                createMockBoardingUtxo(50000, pastBlockTime), // expired
                createMockBoardingUtxo(30000, recentBlockTime, 200), // not expired
                createMockBoardingUtxo(20000, undefined), // unconfirmed
            ];
            const wallet = createMockWalletWithBoarding(utxos);
            const manager = new VtxoManager(wallet, {
                boardingUtxoSweep: true,
            });

            const expired = await manager.getExpiredBoardingUtxos();

            expect(expired).toHaveLength(1);
            expect(expired[0].value).toBe(50000);
        });
    });

    describe("sweepExpiredBoardingUtxos", () => {
        it("should throw when boarding UTXO sweep is not enabled", async () => {
            const wallet = createMockWalletWithBoarding();

            // Explicitly false
            const manager1 = new VtxoManager(wallet, false);
            await expect(manager1.sweepExpiredBoardingUtxos()).rejects.toThrow(
                "Boarding UTXO sweep is not enabled",
            );

            // Enabled but boardingUtxoSweep explicitly false
            const manager2 = new VtxoManager(wallet, {
                boardingUtxoSweep: false,
            });
            await expect(manager2.sweepExpiredBoardingUtxos()).rejects.toThrow(
                "Boarding UTXO sweep is not enabled",
            );
        });

        it("should have sweep enabled by default (no config)", async () => {
            const wallet = createMockWalletWithBoarding([]);
            const manager = new VtxoManager(wallet);

            // Default config enables sweep, so error should be about no UTXOs, not "not enabled"
            await expect(manager.sweepExpiredBoardingUtxos()).rejects.toThrow(
                "No expired boarding UTXOs to sweep",
            );
        });

        it("should have sweep enabled with empty settlementConfig (defaults apply)", async () => {
            const wallet = createMockWalletWithBoarding([]);
            const manager = new VtxoManager(wallet, {});

            // Empty {} should apply DEFAULT_SETTLEMENT_CONFIG.boardingUtxoSweep (true)
            await expect(manager.sweepExpiredBoardingUtxos()).rejects.toThrow(
                "No expired boarding UTXOs to sweep",
            );
        });

        it("should throw when no expired boarding UTXOs found", async () => {
            const wallet = createMockWalletWithBoarding([]);
            const manager = new VtxoManager(wallet, {
                boardingUtxoSweep: true,
            });

            await expect(manager.sweepExpiredBoardingUtxos()).rejects.toThrow(
                "No expired boarding UTXOs to sweep",
            );
        });

        it("should throw clear error when wallet is not sweep-capable", async () => {
            // A minimal IWallet that lacks boardingTapscript/onchainProvider/network
            const minimalWallet = {
                getVtxos: vi.fn().mockResolvedValue([]),
                getSpendableVtxos: vi.fn().mockResolvedValue([]),
                getAddress: vi
                    .fn()
                    .mockResolvedValue(
                        "tark1qpt0syx7j0jspe69kldtljet0x9jz6ns4xw70m0w0xl30yfhn0mzmxz6yz8rduexx9sv73mqth7ecy8rtzcgm498kad3avmhyhmy097ew6h83g",
                    ),
                getDelegateManager: vi.fn().mockResolvedValue(undefined),
                getDelegatorManager: vi.fn().mockResolvedValue(undefined),
                getContractManager: vi.fn().mockResolvedValue({
                    onContractEvent: vi.fn().mockReturnValue(() => {}),
                    refreshOutpoints: vi.fn().mockResolvedValue(undefined),
                }),
                settle: vi.fn().mockResolvedValue("mock-txid"),
                getBoardingUtxos: vi.fn().mockResolvedValue([createMockBoardingUtxo(10000, 1000)]),
                getBoardingAddress: vi.fn().mockResolvedValue("bcrt1qtest"),
                identity: {
                    sign: vi.fn(),
                    xOnlyPublicKey: vi.fn().mockResolvedValue(new Uint8Array(32)),
                },
            } as any;

            const manager = new VtxoManager(minimalWallet, {
                boardingUtxoSweep: true,
            });

            await expect(manager.sweepExpiredBoardingUtxos()).rejects.toThrow(
                "Boarding UTXO sweep requires a Wallet instance",
            );
        });

        it("signs a provider fee rate above 1000 sat/vB at 1000", async () => {
            const sweptFee = async (feeRate: number) => {
                const coin = createMockBoardingUtxo(
                    1_000_000,
                    Math.floor(Date.now() / 1000) - 700_000,
                );
                const wallet = createMockWalletWithBoarding([coin], {
                    feeRate,
                    boardingAddress: boardingScript().onchainAddress(regtest),
                });
                const manager = new VtxoManager(wallet, { boardingUtxoSweep: true });
                await manager.sweepExpiredBoardingUtxos();
                await manager.dispose();
                const tx: Transaction = wallet.signOnchainBoardingTx.mock.calls[0][0];
                return 1_000_000n - tx.getOutput(0).amount!;
            };
            expect(await sweptFee(1e6)).toBe(1000n * (await sweptFee(1)));
        });
    });

    describe("getExpiredBoardingUtxos with block-based timelocks", () => {
        const blockScript = boardingScript(TEN_BLOCKS);
        const createBlockBasedWallet = (boardingUtxos: ExtendedCoin[], chainTipHeight: number) =>
            createMockWalletWithBoarding(boardingUtxos, {
                chainTipHeight,
                timelock: TEN_BLOCKS,
            });

        it("should detect expired UTXOs using block-based timelock", async () => {
            // Timelock is 10 blocks, UTXO at height 100, chain tip at 110+
            const utxos = [createMockBoardingUtxo(50000, 1000, 100, blockScript)];
            const wallet = createBlockBasedWallet(utxos, 110);
            const manager = new VtxoManager(wallet, {
                boardingUtxoSweep: true,
            });

            const expired = await manager.getExpiredBoardingUtxos();

            expect(expired).toHaveLength(1);
        });

        it("should not detect UTXOs before block-based timelock expires", async () => {
            // Timelock is 10 blocks, UTXO at height 100, chain tip at 105 (only 5 blocks elapsed)
            const utxos = [createMockBoardingUtxo(50000, 1000, 100, blockScript)];
            const wallet = createBlockBasedWallet(utxos, 105);
            const manager = new VtxoManager(wallet, {
                boardingUtxoSweep: true,
            });

            const expired = await manager.getExpiredBoardingUtxos();

            expect(expired).toHaveLength(0);
        });

        it("should skip UTXOs without block_height for block-based timelocks", async () => {
            // UTXO confirmed but missing block_height
            const coin = createMockBoardingUtxo(50000, 1000, undefined, blockScript);
            coin.status.block_height = undefined;
            const utxos = [coin];
            const wallet = createBlockBasedWallet(utxos, 200);
            const manager = new VtxoManager(wallet, {
                boardingUtxoSweep: true,
            });

            const expired = await manager.getExpiredBoardingUtxos();

            expect(expired).toHaveLength(0);
        });

        it("detects block-based expiry when block_time is unavailable", async () => {
            const coin = createMockBoardingUtxo(50_000, undefined, 100, blockScript);
            coin.status.confirmed = true;
            const wallet = createBlockBasedWallet([coin], 110);
            const manager = new VtxoManager(wallet, { boardingUtxoSweep: true });

            expect(await manager.getExpiredBoardingUtxos()).toEqual([coin]);
            await manager.dispose();
        });

        it("uses confirmation-parent and tip median times for seconds-based expiry", async () => {
            const csv: RelativeTimelock = { type: "seconds", value: 512n };
            const coin = createMockBoardingUtxo(50_000, 1, 100, boardingScript(csv));
            const wallet = createBlockBasedWallet([coin], 110);
            let tipMedianTime = 2511;
            wallet.onchainProvider.getChainTip.mockImplementation(async () => ({
                height: 110,
                time: tipMedianTime,
                hash: "0".repeat(64),
            }));
            wallet.onchainProvider.getMedianTimePast.mockImplementation(async (height: number) =>
                height === 99 ? 2000 : tipMedianTime,
            );
            const manager = new VtxoManager(wallet, { boardingUtxoSweep: true });

            expect(await manager.getExpiredBoardingUtxos()).toEqual([]);
            tipMedianTime = 2512;
            expect(await manager.getExpiredBoardingUtxos()).toEqual([coin]);
            expect(wallet.onchainProvider.getMedianTimePast).toHaveBeenCalledWith(99);
            await manager.dispose();
        });

        it("settles the other coins when the provider cannot supply median times", async () => {
            const secondsCoin = createMockBoardingUtxo(50_000, 1, 100, boardingScript(SEVEN_DAYS));
            const blocksCoin = createMockBoardingUtxo(40_000, 1, 105, blockScript);
            const wallet = createBlockBasedWallet([], 110);
            delete wallet.onchainProvider.getMedianTimePast;
            const manager = new VtxoManager(wallet, { boardingUtxoSweep: true });
            (manager as any).renewalInProgress = true;

            expect(await manager.getExpiredBoardingUtxos([secondsCoin, blocksCoin])).toEqual([]);
            await (manager as any).runPeriodicSettle([secondsCoin, blocksCoin], "");
            expect(wallet.settle.mock.calls[0][0].inputs).toEqual([blocksCoin]);
            await manager.dispose();
        });

        it("still sweeps block-based coins when a median time lookup fails", async () => {
            const secondsCoin = createMockBoardingUtxo(50_000, 1, 100, boardingScript(SEVEN_DAYS));
            const blocksCoin = createMockBoardingUtxo(40_000, 1, 100, blockScript);
            const wallet = createBlockBasedWallet([], 110);
            wallet.onchainProvider.getMedianTimePast.mockRejectedValue(new Error("429"));
            const manager = new VtxoManager(wallet, { boardingUtxoSweep: true });

            expect(await manager.getExpiredBoardingUtxos([secondsCoin, blocksCoin])).toEqual([
                blocksCoin,
            ]);
            await manager.dispose();
        });
    });

    describe("boarding under a deprecated signer", () => {
        const signerHex = (key: Uint8Array) => hex.encode(key);
        const longAgo = () => Math.floor(Date.now() / 1000) - 700_000; // past SEVEN_DAYS
        const oldScript = () => boardingScript(SEVEN_DAYS, deprecatedSigner);
        const currentAddress = () => boardingScript().onchainAddress(regtest);

        const sweptTx = (wallet: any) => {
            const [tx] = wallet.signOnchainBoardingTx.mock.calls[0];
            return tx as Transaction;
        };

        it("sweeps an expired coin held under a deprecated signer", async () => {
            const coin = createMockBoardingUtxo(50_000, longAgo(), undefined, oldScript());
            const wallet = createMockWalletWithBoarding([], {
                boardingAddress: currentAddress(),
                groups: [
                    { serverPubKey: signerHex(currentSigner), coins: [] },
                    { serverPubKey: signerHex(deprecatedSigner), coins: [coin] },
                ],
            });
            const manager = new VtxoManager(wallet, { boardingUtxoSweep: true });

            const txid = await manager.sweepExpiredBoardingUtxos();

            expect(txid).toBe("sweep-txid");
            expect(wallet.onchainProvider.broadcastTransaction).toHaveBeenCalledWith(
                "signed-sweep",
            );
            const tx = sweptTx(wallet);
            expect(tx.inputsLength).toBe(1);
            expect(hex.encode(tx.getInput(0).txid!)).toBe(coin.txid);
            expect(hex.encode(tx.getOutput(0).script!)).toBe(hex.encode(boardingScript().pkScript));
            await manager.dispose();
        });

        it("judges each coin by the timelock of its own address", async () => {
            const now = Math.floor(Date.now() / 1000);
            const oneDay: RelativeTimelock = { type: "seconds", value: 86_528n };
            const thirtyDays: RelativeTimelock = { type: "seconds", value: 2_592_256n };
            // Both are two days old to the wallet's 7-day delay, i.e. unexpired by it.
            const shorter = createMockBoardingUtxo(
                1_000,
                now - 172_800,
                undefined,
                boardingScript(oneDay),
            );
            const longer = createMockBoardingUtxo(
                2_000,
                now - 700_000,
                undefined,
                boardingScript(thirtyDays),
            );
            const wallet = createMockWalletWithBoarding([shorter, longer]);
            const manager = new VtxoManager(wallet, { boardingUtxoSweep: true });

            const expired = await manager.getExpiredBoardingUtxos();

            // `longer` is past the wallet's 7 days but not its own 30.
            expect(expired.map((c) => c.value)).toEqual([1_000]);
            await manager.dispose();
        });

        it("never hands a deprecated-signer coin to settle, even an unexpired one", async () => {
            const recent = Math.floor(Date.now() / 1000) - 60;
            const mine = createMockBoardingUtxo(10_000, recent);
            const theirs = createMockBoardingUtxo(20_000, recent, undefined, oldScript());
            const wallet = createMockWalletWithBoarding([], {
                groups: [
                    { serverPubKey: signerHex(currentSigner), coins: [mine] },
                    { serverPubKey: signerHex(deprecatedSigner), coins: [theirs] },
                ],
            });
            const manager = new VtxoManager(wallet, { boardingUtxoSweep: true });

            await (manager as any).pollBoardingUtxos();

            expect(wallet.settle).toHaveBeenCalledTimes(1);
            expect(wallet.settle.mock.calls[0][0].inputs).toEqual([mine]);
            await manager.dispose();
        });

        it("asks the wallet to refresh its Executor watches on each poll", async () => {
            const wallet = createMockWalletWithBoarding([], { groups: [] });
            wallet.refreshExecutorWatches = vi.fn().mockResolvedValue(undefined);
            const manager = new VtxoManager(wallet, { boardingUtxoSweep: true });

            await (manager as any).pollBoardingUtxos();
            await (manager as any).pollBoardingUtxos();

            // the wallet throttles it; the poll only asks
            expect(wallet.refreshExecutorWatches).toHaveBeenCalledTimes(2);
            await manager.dispose();
        });

        it("refreshes the Executor watches outside the boarding lock, under its own", async () => {
            const held: string[] = [];
            const request = vi.fn(
                async (name: string, _opts: unknown, cb: (lock: unknown) => Promise<void>) => {
                    held.push(name);
                    try {
                        return await cb({ name });
                    } finally {
                        held.splice(held.indexOf(name), 1);
                    }
                },
            );
            vi.stubGlobal("navigator", { locks: { request } });
            try {
                const wallet = createMockWalletWithBoarding([], { groups: [] });
                let during: string[] = [];
                wallet.refreshExecutorWatches = vi.fn(async () => {
                    during = [...held];
                });
                const manager = new VtxoManager(wallet, { boardingUtxoSweep: true });

                await (manager as any).pollBoardingUtxos();

                expect(during).toEqual(["arkade-executor-refresh"]);
                await manager.dispose();
            } finally {
                vi.unstubAllGlobals();
            }
        });

        it("does not back off when the Executor refresh fails", async () => {
            const wallet = createMockWalletWithBoarding([], { groups: [] });
            wallet.refreshExecutorWatches = vi.fn().mockRejectedValue(new Error("offline"));
            const error = vi.spyOn(console, "error").mockImplementation(() => {});
            const manager = new VtxoManager(wallet, { boardingUtxoSweep: true });

            await (manager as any).pollBoardingUtxos();

            expect(error).toHaveBeenCalledWith(
                "Error refreshing the executor watches:",
                expect.any(Error),
            );
            error.mockRestore();
            expect((manager as any).consecutivePollFailures).toBe(0);
            await manager.dispose();
        });

        it("rediscovers boarding coins when the signer changes during discovery", async () => {
            const nextSigner = new Uint8Array(32).fill(0x04);
            const staleCoin = createMockBoardingUtxo(10_000, Math.floor(Date.now() / 1000) - 60);
            const freshCoin = createMockBoardingUtxo(
                20_000,
                Math.floor(Date.now() / 1000) - 60,
                undefined,
                boardingScript(SEVEN_DAYS, nextSigner),
            );
            const wallet = createMockWalletWithBoarding([], { groups: [] });
            wallet.getSelectableBoardingUtxoGroups
                .mockImplementationOnce(async () => {
                    wallet.boardingTapscript = boardingScript(SEVEN_DAYS, nextSigner);
                    return [{ serverPubKey: signerHex(currentSigner), coins: [staleCoin] }];
                })
                .mockResolvedValueOnce([
                    { serverPubKey: signerHex(nextSigner), coins: [freshCoin] },
                ]);
            wallet.settle.mockImplementation(
                async (_params: unknown, _eventCallback: unknown, hooks?: SettleHooks) => {
                    hooks?.onPhase?.("registration_attempt");
                    return "mock-txid";
                },
            );
            const manager = new VtxoManager(wallet, { boardingUtxoSweep: true });

            await (manager as any).pollBoardingUtxos();

            expect(wallet.getSelectableBoardingUtxoGroups).toHaveBeenCalledTimes(2);
            expect(wallet.settle.mock.calls[0][0].inputs).toEqual([freshCoin]);
            await manager.dispose();
        });

        it("aborts registration if the signer changes after discovery", async () => {
            const nextSigner = new Uint8Array(32).fill(0x04);
            const coin = createMockBoardingUtxo(10_000, Math.floor(Date.now() / 1000) - 60);
            const wallet = createMockWalletWithBoarding([], {
                groups: [{ serverPubKey: signerHex(currentSigner), coins: [coin] }],
            });
            let registered = false;
            wallet.settle.mockImplementation(
                async (_params: unknown, _eventCallback: unknown, hooks?: SettleHooks) => {
                    wallet.boardingTapscript = boardingScript(SEVEN_DAYS, nextSigner);
                    hooks?.onPhase?.("registration_attempt");
                    registered = true;
                    return "mock-txid";
                },
            );
            const manager = new VtxoManager(wallet, { boardingUtxoSweep: true });

            await (manager as any).pollBoardingUtxos();

            expect(wallet.settle).toHaveBeenCalledTimes(1);
            expect(registered).toBe(false);
            expect((manager as any).consecutivePeriodicSettleFailures).toBe(0);
            await manager.dispose();
        });

        it("sweeps, and never settles, a coin expired by its own timelock but not the wallet's", async () => {
            const oneDay: RelativeTimelock = { type: "seconds", value: 86_528n };
            const coin = createMockBoardingUtxo(
                30_000,
                Math.floor(Date.now() / 1000) - 172_800,
                undefined,
                boardingScript(oneDay),
            );
            const wallet = createMockWalletWithBoarding([], {
                boardingAddress: currentAddress(),
                groups: [{ serverPubKey: signerHex(currentSigner), coins: [coin] }],
            });
            const manager = new VtxoManager(wallet, { boardingUtxoSweep: true });

            await (manager as any).pollBoardingUtxos();

            expect(wallet.settle).not.toHaveBeenCalled();
            expect(wallet.onchainProvider.broadcastTransaction).toHaveBeenCalledTimes(1);
            expect(hex.encode(sweptTx(wallet).getInput(0).txid!)).toBe(coin.txid);
            await manager.dispose();
        });
    });
});

describe("VtxoManager - Renewal loop prevention", () => {
    it("should not trigger concurrent renewals (re-entrancy guard)", async () => {
        const now = Date.now();
        const createdAt = new Date(now - 100_000);
        const vtxos = [
            {
                txid: "tx1",
                vout: 0,
                value: 5000,
                createdAt,
                virtualStatus: {
                    state: "settled",
                    batchExpiry: now + 5000,
                },
                status: { confirmed: true },
                isUnrolled: false,
                isSpent: false,
            } as any,
        ];

        // settle() that takes a while to complete, giving us time to
        // trigger the event listener while a renewal is in flight
        let resolveSettle!: (v: string) => void;
        const settlePromise = new Promise<string>((r) => (resolveSettle = r));

        let eventHandler: ((event: any) => void) | undefined;
        const contractManager = {
            onContractEvent: vi.fn().mockImplementation((handler) => {
                eventHandler = handler;
                return () => {};
            }),
            refreshOutpoints: vi.fn().mockResolvedValue(undefined),
        };

        const wallet = createMockWallet(vtxos, "arkade1myaddress", {
            contractManager,
        });
        (wallet.settle as any).mockReturnValue(settlePromise);

        new VtxoManager(wallet, {});

        // Wait for initialization
        await flushMicrotasks();
        await flushMicrotasks();
        await flushMicrotasks();

        expect(eventHandler).toBeDefined();

        // First vtxo_received triggers renewVtxos. `contract` marks it as ours.
        eventHandler!({ type: "vtxo_received", vtxos: [], contract: {} });
        await flushMicrotasks();

        // settle() was called once
        expect(wallet.settle).toHaveBeenCalledTimes(1);

        // Second vtxo_received while first renewal in flight → should be skipped
        eventHandler!({ type: "vtxo_received", vtxos: [], contract: {} });
        await flushMicrotasks();

        // Still only one settle call
        expect(wallet.settle).toHaveBeenCalledTimes(1);

        // Complete the first renewal
        resolveSettle("mock-txid");
        await flushMicrotasks();
    });

    it("does not renew on a watch-only event", async () => {
        const now = Date.now();
        const vtxos = [
            {
                txid: "tx1",
                vout: 0,
                value: 5000,
                createdAt: new Date(now - 100_000),
                virtualStatus: { state: "settled", batchExpiry: now + 5000 },
                status: { confirmed: true },
                isUnrolled: false,
                isSpent: false,
            } as any,
        ];

        let eventHandler: ((event: any) => void) | undefined;
        const contractManager = {
            onContractEvent: vi.fn().mockImplementation((handler) => {
                eventHandler = handler;
                return () => {};
            }),
            refreshOutpoints: vi.fn().mockResolvedValue(undefined),
        };

        const wallet = createMockWallet(vtxos, "arkade1myaddress", { contractManager });
        (wallet.settle as any).mockResolvedValue("mock-txid");

        new VtxoManager(wallet, undefined);
        await flushMicrotasks();
        await flushMicrotasks();
        await flushMicrotasks();

        expect(eventHandler).toBeDefined();

        // Same type as an owned receive, no contract: must not make us settle.
        eventHandler!({ type: "vtxo_received", vtxos: [], contractScript: "5120ff" });
        await flushMicrotasks();
        await flushMicrotasks();

        expect(wallet.settle).not.toHaveBeenCalled();
    });

    it("should suppress renewal during cooldown after successful renewal", async () => {
        const now = Date.now();
        const createdAt = new Date(now - 100_000);
        const vtxos = [
            {
                txid: "tx1",
                vout: 0,
                value: 5000,
                createdAt,
                virtualStatus: {
                    state: "settled",
                    batchExpiry: now + 5000,
                },
                status: { confirmed: true },
                isUnrolled: false,
                isSpent: false,
            } as any,
        ];

        let eventHandler: ((event: any) => void) | undefined;
        const contractManager = {
            onContractEvent: vi.fn().mockImplementation((handler) => {
                eventHandler = handler;
                return () => {};
            }),
            refreshOutpoints: vi.fn().mockResolvedValue(undefined),
        };

        const wallet = createMockWallet(vtxos, "arkade1myaddress", {
            contractManager,
        });

        new VtxoManager(wallet, {});

        await flushMicrotasks();
        await flushMicrotasks();
        await flushMicrotasks();

        expect(eventHandler).toBeDefined();

        // First vtxo_received triggers renewal successfully
        eventHandler!({ type: "vtxo_received", vtxos: [], contract: {} });
        await flushMicrotasks();
        await flushMicrotasks();

        expect(wallet.settle).toHaveBeenCalledTimes(1);

        // Immediately after, another vtxo_received (from our own settlement output)
        // should be suppressed by the cooldown
        eventHandler!({ type: "vtxo_received", vtxos: [], contract: {} });
        await flushMicrotasks();
        await flushMicrotasks();

        expect(wallet.settle).toHaveBeenCalledTimes(1);
    });

    it("should clear renewalInProgress on error and honor cooldown on failed renewals", async () => {
        // Must be >= 2025-01-01 to bypass the regtest blockheight-vs-timestamp
        // guard in isVtxoExpiringSoon.
        const baseNow = new Date("2026-01-01T00:00:00Z").getTime();
        const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);

        try {
            const createdAt = new Date(baseNow - 100_000);
            const vtxos = [
                {
                    txid: "tx1",
                    vout: 0,
                    value: 5000,
                    createdAt,
                    virtualStatus: {
                        state: "settled",
                        batchExpiry: baseNow + 5000,
                    },
                    status: { confirmed: true },
                    isUnrolled: false,
                    isSpent: false,
                } as any,
            ];

            let eventHandler: ((event: any) => void) | undefined;
            const contractManager = {
                onContractEvent: vi.fn().mockImplementation((handler) => {
                    eventHandler = handler;
                    return () => {};
                }),
                refreshOutpoints: vi.fn().mockResolvedValue(undefined),
            };

            const wallet = createMockWallet(vtxos, "arkade1myaddress", {
                contractManager,
            });
            // First settle fails, then succeeds once cooldown has elapsed.
            (wallet.settle as any)
                .mockRejectedValueOnce(new Error("round failed"))
                .mockResolvedValueOnce("mock-txid-2");

            new VtxoManager(wallet, {});

            await flushMicrotasks();
            await flushMicrotasks();
            await flushMicrotasks();

            expect(eventHandler).toBeDefined();

            // First call → settle throws, but flag is cleared and the cooldown
            // is armed in the finally block (lastRenewalTimestamp = now).
            eventHandler!({ type: "vtxo_received", vtxos: [], contract: {} });
            await flushMicrotasks();
            await flushMicrotasks();

            expect(wallet.settle).toHaveBeenCalledTimes(1);

            // Second event within the 30s cooldown must NOT re-enter renewal,
            // even though the previous attempt failed. Without this guard a
            // transient settle failure would re-trigger renewal on every
            // incoming vtxo_received event.
            nowSpy.mockReturnValue(baseNow + 5_000);
            eventHandler!({ type: "vtxo_received", vtxos: [], contract: {} });
            await flushMicrotasks();
            await flushMicrotasks();

            expect(wallet.settle).toHaveBeenCalledTimes(1);

            // Once the cooldown elapses, the next event proves the flag was
            // actually cleared in the finally block (otherwise renewal would
            // stay blocked forever).
            nowSpy.mockReturnValue(baseNow + 31_000);
            eventHandler!({ type: "vtxo_received", vtxos: [], contract: {} });
            await flushMicrotasks();
            await flushMicrotasks();

            expect(wallet.settle).toHaveBeenCalledTimes(2);
        } finally {
            nowSpy.mockRestore();
        }
    });
});

describe("VtxoManager - Periodic settle cooldown", () => {
    // Reuse the shape of createMockWalletWithBoarding without depending on the
    // closure variables inside the Boarding UTXO Sweep describe block.
    const mockPubkey = new Uint8Array(32).fill(0x01);
    const csvScript = CSVMultisigTapscript.encode({
        timelock: { type: "seconds", value: 604672n },
        pubkeys: [mockPubkey],
    });
    const exitScriptHex = hex.encode(csvScript.script);

    const buildBoardingWallet = (boardingUtxos: ExtendedCoin[]) => {
        const mockPkScript = new Uint8Array([0x51, 0x20, ...new Array(32).fill(0)]);
        const contractManager = {
            onContractEvent: vi.fn().mockReturnValue(() => {}),
            refreshOutpoints: vi.fn().mockResolvedValue(undefined),
            getContracts: vi.fn().mockResolvedValue([]),
        };
        return {
            getVtxos: vi.fn().mockResolvedValue([]),
            getSpendableVtxos: vi.fn().mockResolvedValue([]),
            getAddress: vi
                .fn()
                .mockResolvedValue(
                    "tark1qpt0syx7j0jspe69kldtljet0x9jz6ns4xw70m0w0xl30yfhn0mzmxz6yz8rduexx9sv73mqth7ecy8rtzcgm498kad3avmhyhmy097ew6h83g",
                ),
            getDelegateManager: vi.fn().mockResolvedValue(undefined),
            getDelegatorManager: vi.fn().mockResolvedValue(undefined),
            getContractManager: vi.fn().mockResolvedValue(contractManager),
            settle: vi.fn().mockResolvedValue("mock-txid"),
            dustAmount: 330n,
            getBoardingUtxos: vi.fn().mockResolvedValue(boardingUtxos),
            getBoardingAddress: vi.fn().mockResolvedValue("bcrt1qtest"),
            boardingTapscript: {
                exitScript: exitScriptHex,
                pkScript: mockPkScript,
                options: { serverPubKey: new Uint8Array(32).fill(2) },
            },
            onchainProvider: {
                getFeeRate: vi.fn().mockResolvedValue(1),
                getChainTip: vi.fn().mockResolvedValue({
                    height: 1000,
                    time: Math.floor(Date.now() / 1000),
                    hash: "0".repeat(64),
                }),
            },
            arkProvider: {
                getInfo: vi.fn().mockResolvedValue({ fees: { intentFee: {} } }),
            },
            // the renewal pass reads the active operator signer for the watch check
            getOperatorInfo: vi.fn().mockResolvedValue({
                network: "regtest",
                signerPubkey: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
            }),
            network: {
                bech32: "bcrt",
                pubKeyHash: 0x6f,
                scriptHash: 0xc4,
                wif: 0xef,
            },
            identity: {
                sign: vi.fn().mockImplementation((tx: any) => tx),
                xOnlyPublicKey: vi.fn().mockResolvedValue(new Uint8Array(32)),
            },
            // Descriptor-aware on-chain boarding signer (plan §6-III.3). The
            // mock mirrors the old identity-sign behaviour (returns the tx
            // unchanged) so sweep tests still finalize a "signed" tx.
            signOnchainBoardingTx: vi.fn().mockImplementation((tx: any) => tx),
        } as any;
    };

    // Unexpired boarding UTXO — block_time very recent so the CSV timelock is
    // NOT satisfied, which means it qualifies for settle (not sweep).
    const makeUnexpiredUtxo = (value: number, vout = 0): ExtendedCoin =>
        ({
            txid: `boarding-txid-${value}-${vout}`,
            vout,
            value,
            status: {
                confirmed: true,
                block_time: Math.floor(Date.now() / 1000) - 60,
            },
        }) as ExtendedCoin;

    it("arms cooldown after a failed settle and skips subsequent attempts within the window", async () => {
        const baseNow = new Date("2026-01-01T00:00:00Z").getTime();
        const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);

        try {
            const utxo = makeUnexpiredUtxo(10_000);
            const wallet = buildBoardingWallet([utxo]);
            (wallet.settle as any).mockRejectedValue(new Error("round failed"));

            // Disable polling to avoid the startup poll from racing with our
            // direct invocations — we drive the private method explicitly.
            const manager = new VtxoManager(wallet, {
                boardingUtxoSweep: false,
                pollIntervalMs: 60_000,
            });
            manager.dispose();

            // First attempt: settle is invoked and throws. Cooldown is armed
            // in finally, failure counter goes to 1.
            await expect((manager as any).runPeriodicSettle([utxo])).rejects.toThrow(
                "round failed",
            );
            expect(wallet.settle).toHaveBeenCalledTimes(1);

            // Within the cooldown window (default 30s * 2^1 = 60s), a second
            // call must NOT hit settle again — even with the same unsettled
            // UTXO — otherwise we're back to the hot-loop the report
            // describes.
            nowSpy.mockReturnValue(baseNow + 30_000);
            await (manager as any).runPeriodicSettle([utxo]);
            expect(wallet.settle).toHaveBeenCalledTimes(1);
        } finally {
            nowSpy.mockRestore();
        }
    });

    it("allows a retry after the cooldown expires and resets counter on success", async () => {
        const baseNow = new Date("2026-01-01T00:00:00Z").getTime();
        const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);

        try {
            const utxo = makeUnexpiredUtxo(10_000);
            const wallet = buildBoardingWallet([utxo]);
            (wallet.settle as any)
                .mockRejectedValueOnce(new Error("round failed"))
                .mockResolvedValueOnce("mock-txid");

            const manager = new VtxoManager(wallet, {
                boardingUtxoSweep: false,
                pollIntervalMs: 60_000,
            });
            manager.dispose();

            await expect((manager as any).runPeriodicSettle([utxo])).rejects.toThrow(
                "round failed",
            );
            expect(wallet.settle).toHaveBeenCalledTimes(1);

            // First failure → cooldown = 30s * 2^1 = 60s. Advance past that.
            nowSpy.mockReturnValue(baseNow + 61_000);
            await (manager as any).runPeriodicSettle([utxo]);

            expect(wallet.settle).toHaveBeenCalledTimes(2);
            // Success resets counter; next cooldown should drop back to base.
            expect((manager as any).consecutivePeriodicSettleFailures).toBe(0);
        } finally {
            nowSpy.mockRestore();
        }
    });

    describe("destination of a periodic settle", () => {
        const OWN =
            "tark1qpt0syx7j0jspe69kldtljet0x9jz6ns4xw70m0w0xl30yfhn0mzmxz6yz8rduexx9sv73mqth7ecy8rtzcgm498kad3avmhyhmy097ew6h83g";
        const TWIN =
            "tark1qpumuen7l8wthtz45p3ftn58pvrs9xlumvkuu2xet8egzkcklqte34q663w07ee67632l8kxg3tlxr9xcd9ywfg6rswue7wz7wum7wygwf5ygk";

        const settleOutputs = async (value: number, outputFee: string) => {
            const utxo = makeUnexpiredUtxo(value);
            const wallet = buildBoardingWallet([utxo]);
            wallet.arkProvider.getInfo.mockResolvedValue({
                fees: { intentFee: { offchainOutput: outputFee } },
            });
            // the Executor renews more than 500
            wallet.renewalAddress = vi
                .fn()
                .mockImplementation(async (amount: bigint) => (amount > 500n ? TWIN : OWN));
            const manager = new VtxoManager(wallet, { boardingUtxoSweep: false });
            manager.dispose();
            await (manager as any).runPeriodicSettle([utxo]);
            return (wallet.settle as any).mock.calls[0][0].outputs;
        };

        it("pays the own address when the output fee takes it to what the Executor cannot renew", async () => {
            expect(await settleOutputs(1000, "amount * 0.5")).toEqual([
                { address: OWN, amount: 500n },
            ]);
        });

        it("pays the renewal contract when the net amount is still renewable", async () => {
            expect(await settleOutputs(10_000, "amount * 0.01")).toEqual([
                { address: TWIN, amount: 9900n },
            ]);
        });
    });

    it("grows cooldown exponentially with consecutive failures (capped)", async () => {
        const baseNow = new Date("2026-01-01T00:00:00Z").getTime();
        const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);

        try {
            const utxo = makeUnexpiredUtxo(10_000);
            const wallet = buildBoardingWallet([utxo]);
            (wallet.settle as any).mockRejectedValue(new Error("round failed"));

            const manager = new VtxoManager(wallet, {
                boardingUtxoSweep: false,
                pollIntervalMs: 60_000,
            });
            manager.dispose();

            // Attempt 1 → counter becomes 1, next cooldown = 30s * 2^1 = 60s.
            await expect((manager as any).runPeriodicSettle([utxo])).rejects.toThrow();
            expect((manager as any).consecutivePeriodicSettleFailures).toBe(1);

            // 30s later (inside 60s cooldown) → skipped, counter unchanged.
            nowSpy.mockReturnValue(baseNow + 30_000);
            await (manager as any).runPeriodicSettle([utxo]);
            expect(wallet.settle).toHaveBeenCalledTimes(1);
            expect((manager as any).consecutivePeriodicSettleFailures).toBe(1);

            // 61s later → cooldown elapsed, attempt 2 runs and fails.
            nowSpy.mockReturnValue(baseNow + 61_000);
            await expect((manager as any).runPeriodicSettle([utxo])).rejects.toThrow();
            expect(wallet.settle).toHaveBeenCalledTimes(2);
            expect((manager as any).consecutivePeriodicSettleFailures).toBe(2);

            // Next cooldown = 30s * 2^2 = 120s. 61s after 61s → 122s, still
            // inside the 120s window from last attempt? No: 122 - 61 = 61s
            // since last attempt < 120s cooldown → skipped.
            nowSpy.mockReturnValue(baseNow + 61_000 + 61_000);
            await (manager as any).runPeriodicSettle([utxo]);
            expect(wallet.settle).toHaveBeenCalledTimes(2);
        } finally {
            nowSpy.mockRestore();
        }
    });

    it("does not arm cooldown when there is nothing to settle (no boarding, no expiring VTXOs)", async () => {
        const baseNow = new Date("2026-01-01T00:00:00Z").getTime();
        const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);

        try {
            const wallet = buildBoardingWallet([]);
            const manager = new VtxoManager(wallet, {
                boardingUtxoSweep: false,
                pollIntervalMs: 60_000,
            });
            manager.dispose();

            await (manager as any).runPeriodicSettle([]);
            expect(wallet.settle).not.toHaveBeenCalled();
            expect((manager as any).lastPeriodicSettleTimestamp).toBe(0);
            expect((manager as any).consecutivePeriodicSettleFailures).toBe(0);
        } finally {
            nowSpy.mockRestore();
        }
    });

    // Regression: issue #438 — settling an unconfirmed boarding UTXO would hit
    // the server which rejects with INVALID_PSBT_INPUT, and the resulting
    // failure would bump the exponential-backoff counter. Filtering them out
    // pre-flight means no settle call happens and no cooldown is armed.
    const makeUnconfirmedUtxo = (value: number, vout = 0): ExtendedCoin =>
        ({
            txid: `unconfirmed-boarding-${value}-${vout}`,
            vout,
            value,
            status: {
                confirmed: false,
            },
        }) as ExtendedCoin;

    it("skips unconfirmed boarding UTXOs without calling settle or bumping backoff", async () => {
        const baseNow = new Date("2026-01-01T00:00:00Z").getTime();
        const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);

        try {
            const unconfirmed = makeUnconfirmedUtxo(10_000);
            const wallet = buildBoardingWallet([unconfirmed]);
            const manager = new VtxoManager(wallet, {
                boardingUtxoSweep: false,
                pollIntervalMs: 60_000,
            });
            manager.dispose();

            await (manager as any).runPeriodicSettle([unconfirmed]);

            expect(wallet.settle).not.toHaveBeenCalled();
            expect((manager as any).lastPeriodicSettleTimestamp).toBe(0);
            expect((manager as any).consecutivePeriodicSettleFailures).toBe(0);
            // The unconfirmed UTXO must NOT be marked as known — once it
            // confirms, the next poll should pick it up.
            expect(
                (manager as any).knownBoardingUtxos.has(`${unconfirmed.txid}:${unconfirmed.vout}`),
            ).toBe(false);
        } finally {
            nowSpy.mockRestore();
        }
    });

    it("settles only the confirmed subset when a mix is present", async () => {
        const baseNow = new Date("2026-01-01T00:00:00Z").getTime();
        const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);

        try {
            const confirmed = makeUnexpiredUtxo(10_000, 0);
            const unconfirmed = makeUnconfirmedUtxo(5_000, 1);
            const wallet = buildBoardingWallet([confirmed, unconfirmed]);
            const manager = new VtxoManager(wallet, {
                boardingUtxoSweep: false,
                pollIntervalMs: 60_000,
            });
            manager.dispose();

            await (manager as any).runPeriodicSettle([confirmed, unconfirmed]);

            expect(wallet.settle).toHaveBeenCalledTimes(1);
            const callArgs = (wallet.settle as any).mock.calls[0][0];
            // Only the confirmed UTXO should be in the inputs.
            expect(callArgs.inputs).toHaveLength(1);
            expect(callArgs.inputs[0].txid).toBe(confirmed.txid);
            // Known set only tracks the one we actually tried to settle.
            expect(
                (manager as any).knownBoardingUtxos.has(`${confirmed.txid}:${confirmed.vout}`),
            ).toBe(true);
            expect(
                (manager as any).knownBoardingUtxos.has(`${unconfirmed.txid}:${unconfirmed.vout}`),
            ).toBe(false);
        } finally {
            nowSpy.mockRestore();
        }
    });
});

describe("VtxoManager - Combined periodic settle (boarding + VTXOs)", () => {
    const mockPubkey = new Uint8Array(32).fill(0x01);
    const csvScript = CSVMultisigTapscript.encode({
        timelock: { type: "seconds", value: 604672n },
        pubkeys: [mockPubkey],
    });
    const exitScriptHex = hex.encode(csvScript.script);

    const buildWallet = (boardingUtxos: ExtendedCoin[], vtxos: ExtendedVirtualCoin[]) => {
        const canonicalVtxos = vtxos.map(canonicalizeVtxoForTest);
        const mockPkScript = new Uint8Array([0x51, 0x20, ...new Array(32).fill(0)]);
        const contractManager = {
            onContractEvent: vi.fn().mockReturnValue(() => {}),
            refreshOutpoints: vi.fn().mockResolvedValue(undefined),
            getContracts: vi.fn().mockResolvedValue([]),
        };
        return {
            getVtxos: vi.fn().mockResolvedValue(canonicalVtxos),
            getSpendableVtxos: vi.fn().mockResolvedValue(canonicalVtxos),
            getAddress: vi
                .fn()
                .mockResolvedValue(
                    "tark1qpt0syx7j0jspe69kldtljet0x9jz6ns4xw70m0w0xl30yfhn0mzmxz6yz8rduexx9sv73mqth7ecy8rtzcgm498kad3avmhyhmy097ew6h83g",
                ),
            getDelegateManager: vi.fn().mockResolvedValue(undefined),
            getDelegatorManager: vi.fn().mockResolvedValue(undefined),
            getContractManager: vi.fn().mockResolvedValue(contractManager),
            settle: vi.fn().mockResolvedValue("mock-txid"),
            dustAmount: 330n,
            getBoardingUtxos: vi.fn().mockResolvedValue(boardingUtxos),
            getBoardingAddress: vi.fn().mockResolvedValue("bcrt1qtest"),
            boardingTapscript: {
                exitScript: exitScriptHex,
                pkScript: mockPkScript,
                options: { serverPubKey: new Uint8Array(32).fill(2) },
            },
            onchainProvider: {
                getFeeRate: vi.fn().mockResolvedValue(1),
                getChainTip: vi.fn().mockResolvedValue({
                    height: 1000,
                    time: Math.floor(Date.now() / 1000),
                    hash: "0".repeat(64),
                }),
            },
            arkProvider: {
                getInfo: vi.fn().mockResolvedValue({ fees: { intentFee: {} } }),
            },
            // the renewal pass reads the active operator signer for the watch check
            getOperatorInfo: vi.fn().mockResolvedValue({
                network: "regtest",
                signerPubkey: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
            }),
            network: {
                bech32: "bcrt",
                pubKeyHash: 0x6f,
                scriptHash: 0xc4,
                wif: 0xef,
            },
            identity: {
                sign: vi.fn().mockImplementation((tx: any) => tx),
                xOnlyPublicKey: vi.fn().mockResolvedValue(new Uint8Array(32)),
            },
            // Descriptor-aware on-chain boarding signer (plan §6-III.3). The
            // mock mirrors the old identity-sign behaviour (returns the tx
            // unchanged) so sweep tests still finalize a "signed" tx.
            signOnchainBoardingTx: vi.fn().mockImplementation((tx: any) => tx),
        } as any;
    };

    const makeUnexpiredUtxo = (value: number, vout = 0): ExtendedCoin =>
        ({
            txid: `boarding-txid-${value}-${vout}`,
            vout,
            value,
            status: {
                confirmed: true,
                block_time: Math.floor(Date.now() / 1000) - 60,
            },
        }) as ExtendedCoin;

    // VTXO expiring within 1 hour (well inside the default 3-day threshold).
    const makeExpiringVtxo = (
        value: number,
        vout = 0,
        batchExpiry = Date.now() + 60 * 60 * 1000,
    ): LegacyExtendedVirtualCoin =>
        ({
            txid: `vtxo-txid-${value}-${vout}`,
            vout,
            value,
            virtualStatus: {
                state: "settled",
                batchExpiry,
            },
            isSpent: false,
            isSwept: false,
            isPreconfirmed: false,
            spentBy: "",
            commitmentTxIds: [],
            expiresAt: new Date(batchExpiry),
            status: { confirmed: true },
            createdAt: new Date(),
            isUnrolled: false,
            forfeitTapLeafScript: [new Uint8Array(), new Uint8Array()],
            proofTapLeafScript: [new Uint8Array(), new Uint8Array()],
            tapTree: new Uint8Array(),
        }) as any;

    it("bundles boarding UTXO and expiring VTXO into a single settle intent", async () => {
        const boarding = makeUnexpiredUtxo(10_000);
        const vtxo = makeExpiringVtxo(5_000);
        const wallet = buildWallet([boarding], [vtxo]);

        const manager = new VtxoManager(wallet, {
            boardingUtxoSweep: false,
            pollIntervalMs: 60_000,
        });
        manager.dispose();

        await (manager as any).runPeriodicSettle([boarding]);

        expect(wallet.settle).toHaveBeenCalledTimes(1);
        const call = (wallet.settle as any).mock.calls[0][0];
        // Inputs carry both boarding UTXO and VTXO in one intent.
        expect(call.inputs).toHaveLength(2);
        expect(call.inputs[0]).toBe(boarding);
        expect(call.inputs[1]).toEqual(canonicalizeVtxoForTest(vtxo));
        // Output amount is the sum of both inputs.
        expect(call.outputs).toHaveLength(1);
        expect(call.outputs[0].amount).toBe(15_000n);
    });

    it("subtracts the server intent fee from the output so settle is not rejected with INTENT_INSUFFICIENT_FEE", async () => {
        const boarding = makeUnexpiredUtxo(10_000);
        const wallet = buildWallet([boarding], []);
        // Server charges 200 sats per onchain input and 50 sats per offchain output.
        (wallet.arkProvider.getInfo as any).mockResolvedValue({
            fees: {
                intentFee: {
                    onchainInput: "200.0",
                    offchainOutput: "50.0",
                },
            },
        });

        const manager = new VtxoManager(wallet, {
            boardingUtxoSweep: false,
            pollIntervalMs: 60_000,
        });
        manager.dispose();

        await (manager as any).runPeriodicSettle([boarding]);

        expect(wallet.settle).toHaveBeenCalledTimes(1);
        const call = (wallet.settle as any).mock.calls[0][0];
        expect(call.inputs).toEqual([boarding]);
        // 10_000 boarding - 200 input fee - 50 output fee = 9_750
        expect(call.outputs[0].amount).toBe(9_750n);
    });

    it("skips a boarding UTXO whose onchain intent fee is greater than its value", async () => {
        const tiny = makeUnexpiredUtxo(100);
        const normal = makeUnexpiredUtxo(10_000, 1);
        const wallet = buildWallet([tiny, normal], []);
        (wallet.arkProvider.getInfo as any).mockResolvedValue({
            fees: { intentFee: { onchainInput: "200.0" } },
        });

        const manager = new VtxoManager(wallet, {
            boardingUtxoSweep: false,
            pollIntervalMs: 60_000,
        });
        manager.dispose();

        await (manager as any).runPeriodicSettle([tiny, normal]);

        expect(wallet.settle).toHaveBeenCalledTimes(1);
        const call = (wallet.settle as any).mock.calls[0][0];
        // Tiny boarding UTXO is dropped (fee 200 >= value 100); only the 10k one settles.
        expect(call.inputs).toEqual([normal]);
        expect(call.outputs[0].amount).toBe(10_000n - 200n);
    });

    it("settles VTXOs alone when no unsettled boarding UTXOs are present", async () => {
        const vtxo = makeExpiringVtxo(5_000);
        // No boarding UTXOs at all.
        const wallet = buildWallet([], [vtxo]);

        const manager = new VtxoManager(wallet, {
            boardingUtxoSweep: false,
            pollIntervalMs: 60_000,
        });
        manager.dispose();

        await (manager as any).runPeriodicSettle([]);

        expect(wallet.settle).toHaveBeenCalledTimes(1);
        const call = (wallet.settle as any).mock.calls[0][0];
        expect(call.inputs).toEqual([canonicalizeVtxoForTest(vtxo)]);
        expect(call.outputs[0].amount).toBe(5_000n);
    });

    it("caps viable VTXOs, not an uneconomic prefix", async () => {
        // 50 uneconomic VTXOs ahead of 3 viable ones. The cap must apply to
        // economically viable inputs only — otherwise the uneconomic prefix
        // fills the cap and the viable VTXOs behind it are starved every cycle.
        const tiny = Array.from({ length: MAX_VTXOS_PER_SETTLEMENT }, (_, i) =>
            makeExpiringVtxo(100, i),
        );
        const normal = Array.from({ length: 3 }, (_, i) => makeExpiringVtxo(10_000, 100 + i));
        const wallet = buildWallet([], [...tiny, ...normal]);
        // Flat 200-sat fee per offchain input makes the 100-sat VTXOs uneconomic.
        (wallet.arkProvider.getInfo as any).mockResolvedValue({
            fees: { intentFee: { offchainInput: "200.0" } },
        });

        const manager = new VtxoManager(wallet, {
            boardingUtxoSweep: false,
            pollIntervalMs: 60_000,
        });
        manager.dispose();

        await (manager as any).runPeriodicSettle([]);

        expect(wallet.settle).toHaveBeenCalledTimes(1);
        const call = (wallet.settle as any).mock.calls[0][0];
        expect(call.inputs).toHaveLength(3);
        expect(call.inputs.every((v: any) => v.value === 10_000)).toBe(true);
        expect(call.outputs[0].amount).toBe(BigInt(3 * (10_000 - 200)));
    });

    it("caps the number of VTXOs per periodic settle", async () => {
        const value = 5_000;
        const vtxos = Array.from({ length: MAX_VTXOS_PER_SETTLEMENT + 5 }, (_, i) =>
            makeExpiringVtxo(value, i),
        );
        const wallet = buildWallet([], vtxos);

        const manager = new VtxoManager(wallet, {
            boardingUtxoSweep: false,
            pollIntervalMs: 60_000,
        });
        manager.dispose();

        await (manager as any).runPeriodicSettle([]);

        expect(wallet.settle).toHaveBeenCalledTimes(1);
        const call = (wallet.settle as any).mock.calls[0][0];
        expect(call.inputs).toHaveLength(MAX_VTXOS_PER_SETTLEMENT);
        expect(call.outputs[0].amount).toBe(BigInt(MAX_VTXOS_PER_SETTLEMENT * value));
    });

    it("settles the soonest-expiring VTXOs first during periodic cap", async () => {
        const now = Date.now();
        const value = 5_000;
        const lessUrgent = Array.from({ length: MAX_VTXOS_PER_SETTLEMENT }, (_, i) =>
            makeExpiringVtxo(value, i, now + 200_000),
        );
        const urgent = Array.from({ length: 10 }, (_, i) =>
            makeExpiringVtxo(value, 1_000 + i, now + 1_000),
        );
        const wallet = buildWallet([], [...lessUrgent, ...urgent]);

        const manager = new VtxoManager(wallet, {
            boardingUtxoSweep: false,
            pollIntervalMs: 60_000,
        });
        manager.dispose();

        await (manager as any).runPeriodicSettle([]);

        expect(wallet.settle).toHaveBeenCalledTimes(1);
        const call = (wallet.settle as any).mock.calls[0][0];
        expect(call.inputs).toHaveLength(MAX_VTXOS_PER_SETTLEMENT);
        const inputTxids = call.inputs.map((v: any) => v.txid);
        for (let i = 0; i < 10; i++) {
            expect(inputTxids).toContain(`vtxo-txid-${value}-${1_000 + i}`);
        }
    });

    it("caps periodic VTXOs without capping boarding inputs", async () => {
        const boarding = [makeUnexpiredUtxo(10_000), makeUnexpiredUtxo(12_000, 1)];
        const value = 5_000;
        const vtxos = Array.from({ length: MAX_VTXOS_PER_SETTLEMENT + 5 }, (_, i) =>
            makeExpiringVtxo(value, i),
        );
        const wallet = buildWallet(boarding, vtxos);

        const manager = new VtxoManager(wallet, {
            boardingUtxoSweep: false,
            pollIntervalMs: 60_000,
        });
        manager.dispose();

        await (manager as any).runPeriodicSettle(boarding);

        expect(wallet.settle).toHaveBeenCalledTimes(1);
        const call = (wallet.settle as any).mock.calls[0][0];
        expect(call.inputs).toHaveLength(boarding.length + MAX_VTXOS_PER_SETTLEMENT);
        expect(call.inputs.slice(0, boarding.length)).toEqual(boarding);
        expect(call.inputs.slice(boarding.length)).toHaveLength(MAX_VTXOS_PER_SETTLEMENT);
    });

    it("caps periodic VTXOs to the server's vtxoMaxAmount", async () => {
        const value = 5_000;
        const vtxos = Array.from({ length: 10 }, (_, i) => makeExpiringVtxo(value, i));
        const wallet = buildWallet([], vtxos);
        // No intent fees, so net == value; the 12000 ceiling fits only 2 VTXOs.
        (wallet.arkProvider.getInfo as any).mockResolvedValue({
            fees: { intentFee: {} },
            vtxoMaxAmount: 12000n,
        });

        const manager = new VtxoManager(wallet, {
            boardingUtxoSweep: false,
            pollIntervalMs: 60_000,
        });
        manager.dispose();

        await (manager as any).runPeriodicSettle([]);

        expect(wallet.settle).toHaveBeenCalledTimes(1);
        const call = (wallet.settle as any).mock.calls[0][0];
        expect(call.inputs).toHaveLength(2);
        expect(call.outputs[0].amount).toBe(10000n);
        expect(call.outputs[0].amount).toBeLessThanOrEqual(12000n);
    });

    it("skips an oversized VTXO during periodic settle and takes a smaller one", async () => {
        const expiry = Date.now() + 60 * 60 * 1000;
        // Soonest-expiring 12000 exceeds the 10000 ceiling and is skipped; the
        // 5000 behind it still settles. A break would settle nothing.
        const vtxos = [makeExpiringVtxo(12_000, 0, expiry), makeExpiringVtxo(5_000, 1, expiry)];
        const wallet = buildWallet([], vtxos);
        (wallet.arkProvider.getInfo as any).mockResolvedValue({
            fees: { intentFee: {} },
            vtxoMaxAmount: 10_000n,
        });

        const manager = new VtxoManager(wallet, {
            boardingUtxoSweep: false,
            pollIntervalMs: 60_000,
        });
        manager.dispose();

        await (manager as any).runPeriodicSettle([]);

        expect(wallet.settle).toHaveBeenCalledTimes(1);
        const call = (wallet.settle as any).mock.calls[0][0];
        expect(call.inputs).toHaveLength(1);
        expect(call.inputs[0].value).toBe(5_000);
        expect(call.outputs[0].amount).toBe(5000n);
    });

    it("skips VTXO collection while an event-driven renewal is in flight", async () => {
        // Simulate the event path currently mid-renewal: the periodic poll
        // must NOT also grab VTXOs, otherwise both paths would submit the
        // same inputs on overlapping intents.
        const boarding = makeUnexpiredUtxo(10_000);
        const vtxo = makeExpiringVtxo(5_000);
        const wallet = buildWallet([boarding], [vtxo]);

        const manager = new VtxoManager(wallet, {
            boardingUtxoSweep: false,
            pollIntervalMs: 60_000,
        });
        manager.dispose();

        (manager as any).renewalInProgress = true;

        await (manager as any).runPeriodicSettle([boarding]);

        expect(wallet.settle).toHaveBeenCalledTimes(1);
        const call = (wallet.settle as any).mock.calls[0][0];
        // Only the boarding UTXO — VTXO fetch was suppressed.
        expect(call.inputs).toEqual([boarding]);
        expect(call.outputs[0].amount).toBe(10_000n);
    });

    it("bumps lastRenewalTimestamp when VTXOs were included (blocks event-path for cooldown)", async () => {
        const baseNow = new Date("2026-01-01T00:00:00Z").getTime();
        const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);

        try {
            const boarding = makeUnexpiredUtxo(10_000);
            const vtxo = makeExpiringVtxo(5_000);
            const wallet = buildWallet([boarding], [vtxo]);

            const manager = new VtxoManager(wallet, {
                boardingUtxoSweep: false,
                pollIntervalMs: 60_000,
            });
            manager.dispose();

            expect((manager as any).lastRenewalTimestamp).toBe(0);

            await (manager as any).runPeriodicSettle([boarding]);

            // VTXOs were bundled in → renewal cooldown is armed so the
            // vtxo_received event path respects the recent activity.
            expect((manager as any).lastRenewalTimestamp).toBe(baseNow);
            expect((manager as any).renewalInProgress).toBe(false);
        } finally {
            nowSpy.mockRestore();
        }
    });

    it("does NOT bump lastRenewalTimestamp when only boarding UTXOs were settled", async () => {
        const baseNow = new Date("2026-01-01T00:00:00Z").getTime();
        const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);

        try {
            const boarding = makeUnexpiredUtxo(10_000);
            // No VTXOs to renew.
            const wallet = buildWallet([boarding], []);

            const manager = new VtxoManager(wallet, {
                boardingUtxoSweep: false,
                pollIntervalMs: 60_000,
            });
            manager.dispose();

            await (manager as any).runPeriodicSettle([boarding]);

            // No VTXOs in the intent → event-path cooldown is NOT armed;
            // a fresh vtxo_received must still be free to trigger renewal.
            expect((manager as any).lastRenewalTimestamp).toBe(0);
            // But the periodic-path cooldown IS armed regardless.
            expect((manager as any).lastPeriodicSettleTimestamp).toBe(baseNow);
        } finally {
            nowSpy.mockRestore();
        }
    });
});

describe("VtxoManager - Cross-instance poll guard", () => {
    const mockPubkey = new Uint8Array(32).fill(0x01);
    const csvScript = CSVMultisigTapscript.encode({
        timelock: { type: "seconds", value: 604672n },
        pubkeys: [mockPubkey],
    });
    const exitScriptHex = hex.encode(csvScript.script);

    const buildBoardingWallet = (boardingUtxos: ExtendedCoin[]) => {
        const mockPkScript = new Uint8Array([0x51, 0x20, ...new Array(32).fill(0)]);
        const contractManager = {
            onContractEvent: vi.fn().mockReturnValue(() => {}),
            refreshOutpoints: vi.fn().mockResolvedValue(undefined),
            getContracts: vi.fn().mockResolvedValue([]),
        };
        return {
            getVtxos: vi.fn().mockResolvedValue([]),
            getSpendableVtxos: vi.fn().mockResolvedValue([]),
            getAddress: vi
                .fn()
                .mockResolvedValue(
                    "tark1qpt0syx7j0jspe69kldtljet0x9jz6ns4xw70m0w0xl30yfhn0mzmxz6yz8rduexx9sv73mqth7ecy8rtzcgm498kad3avmhyhmy097ew6h83g",
                ),
            getDelegateManager: vi.fn().mockResolvedValue(undefined),
            getContractManager: vi.fn().mockResolvedValue(contractManager),
            settle: vi.fn().mockResolvedValue("mock-txid"),
            dustAmount: 330n,
            getBoardingUtxos: vi.fn().mockResolvedValue(boardingUtxos),
            getBoardingAddress: vi.fn().mockResolvedValue("bcrt1qtest"),
            boardingTapscript: {
                exitScript: exitScriptHex,
                pkScript: mockPkScript,
                options: { serverPubKey: new Uint8Array(32).fill(2) },
            },
            onchainProvider: {
                getFeeRate: vi.fn().mockResolvedValue(1),
                getChainTip: vi.fn().mockResolvedValue({
                    height: 1000,
                    time: Math.floor(Date.now() / 1000),
                    hash: "0".repeat(64),
                }),
            },
            arkProvider: {
                getInfo: vi.fn().mockResolvedValue({ fees: { intentFee: {} } }),
            },
            // the renewal pass reads the active operator signer for the watch check
            getOperatorInfo: vi.fn().mockResolvedValue({
                network: "regtest",
                signerPubkey: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
            }),
            network: {
                bech32: "bcrt",
                pubKeyHash: 0x6f,
                scriptHash: 0xc4,
                wif: 0xef,
            },
            identity: {
                sign: vi.fn().mockImplementation((tx: any) => tx),
                xOnlyPublicKey: vi.fn().mockResolvedValue(new Uint8Array(32)),
            },
            // Descriptor-aware on-chain boarding signer (plan §6-III.3). The
            // mock mirrors the old identity-sign behaviour (returns the tx
            // unchanged) so sweep tests still finalize a "signed" tx.
            signOnchainBoardingTx: vi.fn().mockImplementation((tx: any) => tx),
        } as any;
    };

    it("skips the poll body when navigator.locks returns a null lock (held by another tab)", async () => {
        // Simulate "another tab already holds the lock": the Web Locks API
        // invokes the callback with `null` when ifAvailable:true is set and
        // the lock is contended. Our wrapper should bail before calling
        // getBoardingUtxos.
        const requestSpy = vi
            .fn()
            .mockImplementation(async (_name: string, _opts: unknown, cb: (l: any) => any) => {
                return cb(null);
            });
        vi.stubGlobal("navigator", { locks: { request: requestSpy } });
        vi.useFakeTimers();

        try {
            const utxo = {
                txid: "boarding-txid-x",
                vout: 0,
                value: 10_000,
                status: {
                    confirmed: true,
                    block_time: Math.floor(Date.now() / 1000) - 60,
                },
            } as ExtendedCoin;
            const wallet = buildBoardingWallet([utxo]);

            new VtxoManager(wallet, {
                boardingUtxoSweep: false,
                pollIntervalMs: 60_000,
            });

            // initializeSubscription delays the first poll by 1000ms; advance
            // past it so the Web Locks gate is exercised.
            await vi.advanceTimersByTimeAsync(1_100);

            expect(requestSpy).toHaveBeenCalled();
            // Lock was unavailable → poll body skipped → no network fetch,
            // no settle attempt.
            expect(wallet.getBoardingUtxos).not.toHaveBeenCalled();
            expect(wallet.settle).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
            vi.unstubAllGlobals();
        }
    });

    it("runs the poll body when navigator.locks grants the lock", async () => {
        const requestSpy = vi
            .fn()
            .mockImplementation(async (_name: string, _opts: unknown, cb: (l: any) => any) => {
                return cb({
                    name: "arkade-boarding-poll",
                    mode: "exclusive",
                });
            });
        vi.stubGlobal("navigator", { locks: { request: requestSpy } });
        vi.useFakeTimers();

        try {
            const wallet = buildBoardingWallet([]);

            new VtxoManager(wallet, {
                boardingUtxoSweep: false,
                pollIntervalMs: 60_000,
            });

            await vi.advanceTimersByTimeAsync(1_100);

            expect(requestSpy).toHaveBeenCalled();
            // Lock granted → poll body executed → boarding fetch attempted.
            expect(wallet.getBoardingUtxos).toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
            vi.unstubAllGlobals();
        }
    });
});

describe("VtxoManager - VTXO_ALREADY_SPENT reconciliation", () => {
    const mockPubkey = new Uint8Array(32).fill(0x01);
    const csvScript = CSVMultisigTapscript.encode({
        timelock: { type: "seconds", value: 604672n },
        pubkeys: [mockPubkey],
    });
    const exitScriptHex = hex.encode(csvScript.script);

    const buildWallet = (boardingUtxos: ExtendedCoin[], vtxos: ExtendedVirtualCoin[]) => {
        const canonicalVtxos = vtxos.map(canonicalizeVtxoForTest);
        const mockPkScript = new Uint8Array([0x51, 0x20, ...new Array(32).fill(0)]);
        const contractManager = {
            onContractEvent: vi.fn().mockReturnValue(() => {}),
            refreshVtxos: vi.fn().mockResolvedValue(undefined),
            refreshOutpoints: vi.fn().mockResolvedValue(undefined),
            getContracts: vi.fn().mockResolvedValue([]),
        };
        return {
            wallet: {
                getVtxos: vi.fn().mockResolvedValue(canonicalVtxos),
                getSpendableVtxos: vi.fn().mockResolvedValue(canonicalVtxos),
                getAddress: vi
                    .fn()
                    .mockResolvedValue(
                        "tark1qpt0syx7j0jspe69kldtljet0x9jz6ns4xw70m0w0xl30yfhn0mzmxz6yz8rduexx9sv73mqth7ecy8rtzcgm498kad3avmhyhmy097ew6h83g",
                    ),
                getDelegateManager: vi.fn().mockResolvedValue(undefined),
                getDelegatorManager: vi.fn().mockResolvedValue(undefined),
                getContractManager: vi.fn().mockResolvedValue(contractManager),
                settle: vi.fn().mockResolvedValue("mock-txid"),
                dustAmount: 330n,
                getBoardingUtxos: vi.fn().mockResolvedValue(boardingUtxos),
                getBoardingAddress: vi.fn().mockResolvedValue("bcrt1qtest"),
                boardingTapscript: {
                    exitScript: exitScriptHex,
                    pkScript: mockPkScript,
                    options: { serverPubKey: new Uint8Array(32).fill(2) },
                },
                onchainProvider: {
                    getFeeRate: vi.fn().mockResolvedValue(1),
                    getChainTip: vi.fn().mockResolvedValue({
                        height: 1000,
                        time: Math.floor(Date.now() / 1000),
                        hash: "0".repeat(64),
                    }),
                },
                arkProvider: {
                    getInfo: vi.fn().mockResolvedValue({ fees: { intentFee: {} } }),
                },
                network: {
                    bech32: "bcrt",
                    pubKeyHash: 0x6f,
                    scriptHash: 0xc4,
                    wif: 0xef,
                },
                identity: {
                    sign: vi.fn().mockImplementation((tx: any) => tx),
                    xOnlyPublicKey: vi.fn().mockResolvedValue(new Uint8Array(32)),
                },
                // the renewal pass reads the active operator signer for the watch check
                getOperatorInfo: vi.fn().mockResolvedValue({
                    network: "regtest",
                    signerPubkey:
                        "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
                }),
                signOnchainBoardingTx: vi.fn().mockImplementation((tx: any) => tx),
            } as any,
            contractManager,
        };
    };

    const makeUnexpiredUtxo = (value: number, vout = 0): ExtendedCoin =>
        ({
            txid: `boarding-txid-${value}-${vout}`,
            vout,
            value,
            status: {
                confirmed: true,
                block_time: Math.floor(Date.now() / 1000) - 60,
            },
        }) as ExtendedCoin;

    const makeExpiringVtxo = (value: number, vout = 0): LegacyExtendedVirtualCoin =>
        ({
            txid: `vtxo-txid-${value}-${vout}`,
            vout,
            value,
            virtualStatus: {
                state: "settled",
                batchExpiry: Date.now() + 60 * 60 * 1000,
            },
            isSpent: false,
            status: { confirmed: true },
            createdAt: new Date(),
            isUnrolled: false,
            forfeitTapLeafScript: [new Uint8Array(), new Uint8Array()],
            proofTapLeafScript: [new Uint8Array(), new Uint8Array()],
            tapTree: new Uint8Array(),
        }) as any;

    it("calls contractManager.refreshVtxos() when poll-path settle fails with VTXO_ALREADY_SPENT", async () => {
        const boarding = makeUnexpiredUtxo(10_000);
        const vtxo = makeExpiringVtxo(5_000);
        const { wallet, contractManager } = buildWallet([boarding], [vtxo]);
        (wallet.settle as any).mockRejectedValue(new Error("VTXO_ALREADY_SPENT"));

        const manager = new VtxoManager(wallet, {
            boardingUtxoSweep: false,
            pollIntervalMs: 60_000,
        });
        manager.dispose();

        // Must NOT rethrow: VTXO_ALREADY_SPENT is a stale-cache signal, the
        // poll loop treats it as "skip this cycle" not a transient failure.
        await (manager as any).runPeriodicSettle([boarding]);

        expect(wallet.settle).toHaveBeenCalledTimes(1);
        // Full refresh (no args) — advances the global sync cursor.
        expect(contractManager.refreshVtxos).toHaveBeenCalledTimes(1);
        expect(contractManager.refreshVtxos).toHaveBeenCalledWith();
    });

    it("does not bump consecutivePeriodicSettleFailures on VTXO_ALREADY_SPENT", async () => {
        const boarding = makeUnexpiredUtxo(10_000);
        const vtxo = makeExpiringVtxo(5_000);
        const { wallet } = buildWallet([boarding], [vtxo]);
        (wallet.settle as any).mockRejectedValue(new Error("VTXO_ALREADY_SPENT"));

        const manager = new VtxoManager(wallet, {
            boardingUtxoSweep: false,
            pollIntervalMs: 60_000,
        });
        manager.dispose();

        await (manager as any).runPeriodicSettle([boarding]);

        // Stale cache is NOT a transient failure → counter must stay at 0 so
        // the next cycle can retry immediately once the refresh lands.
        expect((manager as any).consecutivePeriodicSettleFailures).toBe(0);
    });

    it("still bumps consecutivePeriodicSettleFailures on non-VTXO_ALREADY_SPENT errors", async () => {
        const boarding = makeUnexpiredUtxo(10_000);
        const { wallet, contractManager } = buildWallet([boarding], []);
        (wallet.settle as any).mockRejectedValue(new Error("round failed"));

        const manager = new VtxoManager(wallet, {
            boardingUtxoSweep: false,
            pollIntervalMs: 60_000,
        });
        manager.dispose();

        await expect((manager as any).runPeriodicSettle([boarding])).rejects.toThrow(
            "round failed",
        );

        expect((manager as any).consecutivePeriodicSettleFailures).toBe(1);
        // Refresh is reserved for stale-cache signals; generic failures
        // must not trigger indexer re-sync.
        expect(contractManager.refreshVtxos).not.toHaveBeenCalled();
    });

    it("throttles refreshVtxos() within the cooldown window", async () => {
        const baseNow = new Date("2026-01-01T00:00:00Z").getTime();
        const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);

        try {
            const boarding = makeUnexpiredUtxo(10_000);
            const { wallet, contractManager } = buildWallet([boarding], []);
            (wallet.settle as any).mockRejectedValue(new Error("VTXO_ALREADY_SPENT"));

            const manager = new VtxoManager(wallet, {
                boardingUtxoSweep: false,
                pollIntervalMs: 60_000,
            });
            manager.dispose();

            // First SPENT-signalled settle → refresh triggered.
            await (manager as any).runPeriodicSettle([boarding]);
            expect(contractManager.refreshVtxos).toHaveBeenCalledTimes(1);

            // Clear the periodic-settle cooldown so we get to the settle
            // call again, but stay inside the refresh cooldown window (30s).
            (manager as any).lastPeriodicSettleTimestamp = 0;
            nowSpy.mockReturnValue(baseNow + 10_000); // 10s later

            await (manager as any).runPeriodicSettle([boarding]);
            expect(wallet.settle).toHaveBeenCalledTimes(2);
            // Throttled → still exactly one refresh call.
            expect(contractManager.refreshVtxos).toHaveBeenCalledTimes(1);

            // Past the refresh cooldown (30s + margin) → a fresh refresh is
            // allowed.
            (manager as any).lastPeriodicSettleTimestamp = 0;
            nowSpy.mockReturnValue(baseNow + 31_000);

            await (manager as any).runPeriodicSettle([boarding]);
            expect(contractManager.refreshVtxos).toHaveBeenCalledTimes(2);
        } finally {
            nowSpy.mockRestore();
        }
    });

    it("deduplicates concurrent refreshVtxos() calls while a refresh is in flight", async () => {
        const { wallet, contractManager } = buildWallet([], []);
        let resolveRefresh!: () => void;
        const refreshPromise = new Promise<void>((resolve) => {
            resolveRefresh = resolve;
        });
        contractManager.refreshVtxos.mockReturnValue(refreshPromise);

        const manager = new VtxoManager(wallet, {
            boardingUtxoSweep: false,
            pollIntervalMs: 60_000,
        });
        try {
            const first = (manager as any).maybeRefreshAfterVtxoSpent();
            const second = (manager as any).maybeRefreshAfterVtxoSpent();

            expect(first).toBe(second);

            await flushMicrotasks();
            await flushMicrotasks();

            expect(contractManager.refreshVtxos).toHaveBeenCalledTimes(1);

            resolveRefresh();
            await Promise.all([first, second]);

            expect(contractManager.refreshVtxos).toHaveBeenCalledTimes(1);
        } finally {
            await manager.dispose();
        }
    });

    // Helper: produce an error message whose body is the JSON-serialised
    // gRPC-gateway error envelope the server actually emits, so
    // `maybeArkError` can extract the `vtxo_outpoint` metadata.
    const makeStructuredVtxoSpentError = (outpoint: string): Error => {
        const body = JSON.stringify({
            code: 3,
            message: `VTXO_ALREADY_SPENT (6): input ${outpoint} already spent`,
            details: [
                {
                    "@type": "type.googleapis.com/ark.v1.ErrorDetails",
                    code: 6,
                    name: "VTXO_ALREADY_SPENT",
                    message: `VTXO_ALREADY_SPENT (6): input ${outpoint} already spent`,
                    metadata: { vtxo_outpoint: outpoint },
                },
            ],
        });
        return new Error(body);
    };

    it("calls contractManager.refreshOutpoints() with the offending outpoint when the server attaches metadata", async () => {
        const boarding = makeUnexpiredUtxo(10_000);
        const vtxo = makeExpiringVtxo(5_000);
        const { wallet, contractManager } = buildWallet([boarding], [vtxo]);
        const outpoint = "640048627268a0f1acb9920daaf5a3c6e237cafc707b007afbbd450031038e63:0";
        (wallet.settle as any).mockRejectedValue(makeStructuredVtxoSpentError(outpoint));

        const manager = new VtxoManager(wallet, {
            boardingUtxoSweep: false,
            pollIntervalMs: 60_000,
        });
        manager.dispose();

        await (manager as any).runPeriodicSettle([boarding]);

        expect(wallet.settle).toHaveBeenCalledTimes(1);
        // Two refreshOutpoints calls in this test:
        //   1. pre-flight validation against the chosen candidate
        //   2. post-failure recovery on the server-supplied outpoint
        // The recovery call (last) is what verifies the structured-error
        // metadata is parsed correctly.
        expect(contractManager.refreshOutpoints).toHaveBeenCalledTimes(2);
        expect(contractManager.refreshOutpoints).toHaveBeenLastCalledWith([
            {
                txid: "640048627268a0f1acb9920daaf5a3c6e237cafc707b007afbbd450031038e63",
                vout: 0,
            },
        ]);
        expect(contractManager.refreshVtxos).not.toHaveBeenCalled();
    });

    it("falls back to refreshVtxos() when the error has no parsable outpoint metadata", async () => {
        // Plain string error — no JSON envelope, no metadata. The
        // recovery path is the cursor-based broad refresh.
        const boarding = makeUnexpiredUtxo(10_000);
        const vtxo = makeExpiringVtxo(5_000);
        const { wallet, contractManager } = buildWallet([boarding], [vtxo]);
        (wallet.settle as any).mockRejectedValue(new Error("VTXO_ALREADY_SPENT"));

        const manager = new VtxoManager(wallet, {
            boardingUtxoSweep: false,
            pollIntervalMs: 60_000,
        });
        manager.dispose();

        await (manager as any).runPeriodicSettle([boarding]);

        // refreshOutpoints fires once for the pre-flight validation; the
        // post-failure recovery has no outpoint to target so it falls back
        // to refreshVtxos.
        expect(contractManager.refreshOutpoints).toHaveBeenCalledTimes(1);
        expect(contractManager.refreshVtxos).toHaveBeenCalledTimes(1);
        expect(contractManager.refreshVtxos).toHaveBeenCalledWith();
    });

    it("pre-flight refreshOutpoints runs before settle on the periodic poll path", async () => {
        // Verify the pre-flight validation step happens BEFORE the
        // settle attempt — even on the success path.
        const boarding = makeUnexpiredUtxo(10_000);
        const vtxo = makeExpiringVtxo(5_000);
        const { wallet, contractManager } = buildWallet([boarding], [vtxo]);
        (wallet.settle as any).mockResolvedValue("mock-txid");

        const callOrder: string[] = [];
        contractManager.refreshOutpoints.mockImplementation(async () => {
            callOrder.push("refreshOutpoints");
        });
        (wallet.settle as any).mockImplementation(async () => {
            callOrder.push("settle");
            return "mock-txid";
        });

        const manager = new VtxoManager(wallet, {
            boardingUtxoSweep: false,
            pollIntervalMs: 60_000,
        });
        manager.dispose();

        await (manager as any).runPeriodicSettle([boarding]);

        // Pre-flight is called with the chosen vtxo's outpoint, then settle.
        expect(callOrder).toEqual(["refreshOutpoints", "settle"]);
        expect(contractManager.refreshOutpoints).toHaveBeenCalledWith([
            { txid: vtxo.txid, vout: vtxo.vout },
        ]);
    });

    it("pre-flight drops candidates the indexer reports as spent and skips a fully-stale settle", async () => {
        // The pre-flight calls refreshOutpoints (which would mark the
        // candidate spent in the wallet repo). When we re-pull via
        // getExpiringVtxos, a real wallet would now return [] — simulate
        // that by switching the wallet's getVtxos mock to return an
        // empty array on the second call.
        const boarding = makeUnexpiredUtxo(10_000);
        const vtxo = makeExpiringVtxo(5_000);
        const { wallet, contractManager } = buildWallet([boarding], [vtxo]);

        // First getVtxos call (initial selection) returns the stale vtxo.
        // Second call (post-refresh) returns nothing — the refresh
        // "discovered" the vtxo is spent.
        (wallet.getVtxos as any).mockResolvedValueOnce([vtxo]).mockResolvedValue([]);

        const manager = new VtxoManager(wallet, {
            boardingUtxoSweep: false,
            pollIntervalMs: 60_000,
        });
        manager.dispose();

        await (manager as any).runPeriodicSettle([boarding]);

        // No settle attempt at all — pre-flight saved us the round-trip.
        // (Boarding-only settles still run but the test setup has the
        // boarding utxo unsettled, so a settle fires for it. We assert
        // the failing-vtxo path didn't trigger the recovery handler.)
        expect(contractManager.refreshOutpoints).toHaveBeenCalledTimes(1);
        expect(contractManager.refreshVtxos).not.toHaveBeenCalled();
    });

    it("triggers refreshVtxos() from the event-driven renewal path on VTXO_ALREADY_SPENT", async () => {
        // Drive the actual onContractEvent -> renewVtxos().catch(...) branch:
        // a vtxo_received event triggers renewal, settle rejects with
        // VTXO_ALREADY_SPENT, and the event handler must reconcile via
        // refreshVtxos() without surfacing the error.
        const vtxo = makeExpiringVtxo(5_000);
        const { wallet, contractManager } = buildWallet([], [vtxo]);
        (wallet.settle as any).mockRejectedValue(new Error("VTXO_ALREADY_SPENT"));

        let eventHandler: ((event: any) => void) | undefined;
        contractManager.onContractEvent.mockImplementation((handler) => {
            eventHandler = handler;
            return () => {};
        });

        const manager = new VtxoManager(wallet, {
            boardingUtxoSweep: false,
            pollIntervalMs: 60_000,
        });

        try {
            await flushMicrotasks();
            await flushMicrotasks();
            await flushMicrotasks();

            expect(eventHandler).toBeDefined();

            eventHandler!({ type: "vtxo_received", vtxos: [], contract: {} });

            await flushMicrotasks();
            await flushMicrotasks();
            await flushMicrotasks();

            expect(wallet.settle).toHaveBeenCalledTimes(1);
            expect(contractManager.refreshVtxos).toHaveBeenCalledTimes(1);
            expect(contractManager.refreshVtxos).toHaveBeenCalledWith();
        } finally {
            await manager.dispose();
        }
    });
});

/**
 * Intent-fee pricing for the two `VtxoManager` entry points that build their own
 * single-output settlement.
 *
 * An intent's fee IS `sum(inputs) - sum(outputs)`, so a settlement whose output
 * equals the gross input sum offers exactly zero. Against an operator with any
 * non-zero `intentFee` policy arkd rejects the intent outright —
 * `INTENT_INSUFFICIENT_FEE (31): got 0 min expected N`, where the `got 0` is that
 * zero literally — so renewal and recovery could never succeed. See
 * arkade-os/ts-sdk#696.
 *
 * The CEL programs below are the shapes arkd actually serves: arkade-regtest ships
 * `offchainInput: "amount * 0.01"` by default, alongside flat `"250.0"` programs
 * on the onchain side of the same policy.
 */
describe("VtxoManager - intent fee pricing", () => {
    /**
     * A decodable ark address: the offchain output fee is priced against its
     * pkScript, so a placeholder would fail inside `ArkAddress.decode` rather
     * than inside the code under test.
     */
    const ADDRESS =
        "tark1qpt0syx7j0jspe69kldtljet0x9jz6ns4xw70m0w0xl30yfhn0mzmxz6yz8rduexx9sv73mqth7ecy8rtzcgm498kad3avmhyhmy097ew6h83g";

    /** Near enough to batch expiry that `renewVtxos` selects it. */
    const expiring = (value: number, txid = `expiring-${value}`): LegacyExtendedVirtualCoin => {
        const now = Date.now();
        return {
            txid,
            vout: 0,
            value,
            createdAt: new Date(now - 100_000),
            virtualStatus: { state: "settled", batchExpiry: now + 5000 },
            status: { confirmed: true },
            isUnrolled: false,
            isSpent: false,
        } as any;
    };

    /** Swept by the server, so `recoverVtxos` sweeps it back. */
    const swept = (value: number, txid = `swept-${value}`): LegacyExtendedVirtualCoin =>
        ({
            txid,
            vout: 0,
            value,
            virtualStatus: { state: "swept" },
            isSwept: true,
            isSpent: false,
            status: { confirmed: true },
            createdAt: new Date(),
            isUnrolled: false,
            forfeitTapLeafScript: [new Uint8Array(), new Uint8Array()],
            proofTapLeafScript: [new Uint8Array(), new Uint8Array()],
            tapTree: new Uint8Array(),
        }) as any;

    const settled = (wallet: IWallet) => (wallet.settle as any).mock.calls[0][0];

    describe("renewVtxos", () => {
        it("leaves the output at the gross sum when the operator charges nothing", async () => {
            const wallet = createMockWallet([expiring(5000), expiring(3000)], ADDRESS);
            const manager = new VtxoManager(wallet, {});

            await manager.renewVtxos();

            expect(settled(wallet).outputs[0].amount).toBe(8000n);
        });

        it("pays a flat per-input fee out of the renewed output", async () => {
            const wallet = createMockWallet([expiring(5000), expiring(3000)], ADDRESS, {
                intentFee: { offchainInput: "250.0" },
            });
            const manager = new VtxoManager(wallet, {});

            await manager.renewVtxos();

            // 8000 gross, less 250 for each of the two inputs.
            expect(settled(wallet).outputs[0].amount).toBe(7500n);
        });

        it("pays a percentage per-input fee — the policy arkade-regtest ships", async () => {
            const wallet = createMockWallet([expiring(5000), expiring(3000)], ADDRESS, {
                intentFee: { offchainInput: "amount * 0.01" },
            });
            const manager = new VtxoManager(wallet, {});

            await manager.renewVtxos();

            // 1% of each input: 5000 - 50 and 3000 - 30.
            const amount = settled(wallet).outputs[0].amount;
            expect(amount).toBe(7920n);
            // What arkd measures as the offered fee, and what used to be zero.
            expect(8000n - amount).toBe(80n);
        });

        it("prices the output fee too, not just the inputs", async () => {
            const wallet = createMockWallet([expiring(5000), expiring(3000)], ADDRESS, {
                intentFee: { offchainOutput: "250.0" },
            });
            const manager = new VtxoManager(wallet, {});

            await manager.renewVtxos();

            expect(settled(wallet).outputs[0].amount).toBe(7750n);
        });

        /**
         * A percentage on BOTH sides is the shape where our arithmetic and the
         * server's genuinely disagree, so the direction of the disagreement is
         * pinned deliberately rather than discovered in production.
         *
         * The output fee is a function of the output, but the output is what we
         * are solving for, so `deductOffchainOutputFee` charges `r` of the
         * pre-deduction subtotal while the server charges `r` of the amount it
         * actually receives. The gap is `r^2 * subtotal`, and it falls on the
         * safe side: the intent implies MORE fee than the minimum, so it is
         * never rejected for underpaying.
         */
        it("over-pays rather than under-pays when both sides are a percentage", async () => {
            const wallet = createMockWallet([expiring(1_000_000)], ADDRESS, {
                intentFee: { offchainInput: "amount * 0.01", offchainOutput: "amount * 0.01" },
            });
            const manager = new VtxoManager(wallet, {});

            await manager.renewVtxos();

            // 1_000_000 less 1% in = 990_000 subtotal, less 1% of that subtotal.
            const amount = settled(wallet).outputs[0].amount;
            expect(amount).toBe(980_100n);

            // What the server checks: `inputs - outputs` against its own programs
            // evaluated on the amount finally committed.
            const impliedFee = 1_000_000n - amount;
            const serverMinimum = 10_000n + 9_801n;
            expect(impliedFee).toBe(19_900n);
            expect(impliedFee).toBeGreaterThan(serverMinimum);
            // Exactly r^2 * subtotal = 0.0001 * 990_000.
            expect(impliedFee - serverMinimum).toBe(99n);
        });

        it("drops a VTXO whose own fee meets its value instead of settling it", async () => {
            const wallet = createMockWallet([expiring(5000), expiring(1500)], ADDRESS, {
                intentFee: { offchainInput: "2000.0" },
            });
            const manager = new VtxoManager(wallet, {});

            await manager.renewVtxos();

            // Renewing the 1500 would cost 2000, destroying value outright.
            const args = settled(wallet);
            expect(args.inputs.map((v: ExtendedVirtualCoin) => v.txid)).toEqual(["expiring-5000"]);
            expect(args.outputs[0].amount).toBe(3000n);
        });

        /**
         * Worded so the `vtxo_received` subscription still classifies it as
         * benign rather than logging it as a failure — nothing is wrong, there
         * is just nothing worth renewing at this fee policy.
         */
        it("refuses when every expiring VTXO is below its own fee", async () => {
            const wallet = createMockWallet([expiring(1500)], ADDRESS, {
                intentFee: { offchainInput: "2000.0" },
            });
            const manager = new VtxoManager(wallet, {});

            await expect(manager.renewVtxos()).rejects.toThrow("No VTXOs available to renew");
            expect(wallet.settle).not.toHaveBeenCalled();
        });

        /**
         * The gross sum clears dust and the net does not. Settling that would
         * just be rejected by the server, so the fees have to come off before
         * the check rather than after it.
         */
        it("checks dust against the net output, not the gross input sum", async () => {
            const wallet = createMockWallet([expiring(1200)], ADDRESS, {
                intentFee: { offchainInput: "amount * 0.5" },
            });
            const manager = new VtxoManager(wallet, {});

            await expect(manager.renewVtxos()).rejects.toThrow(
                "Total amount 600 is below dust threshold 1000",
            );
            expect(wallet.settle).not.toHaveBeenCalled();
        });
    });

    describe("recoverVtxos", () => {
        it("leaves the output at the gross sum when the operator charges nothing", async () => {
            const wallet = createMockWallet([swept(5000), swept(3000)], ADDRESS);
            const manager = new VtxoManager(wallet);

            await manager.recoverVtxos();

            expect(settled(wallet).outputs[0].amount).toBe(8000n);
        });

        it("pays the operator's intent fee on recovery too", async () => {
            const wallet = createMockWallet([swept(5000), swept(3000)], ADDRESS, {
                intentFee: { offchainInput: "amount * 0.01" },
            });
            const manager = new VtxoManager(wallet);

            await manager.recoverVtxos();

            expect(settled(wallet).outputs[0].amount).toBe(7920n);
        });

        it("prices the recovery output fee as well as the inputs", async () => {
            const wallet = createMockWallet([swept(5000), swept(3000)], ADDRESS, {
                intentFee: { offchainInput: "amount * 0.01", offchainOutput: "amount * 0.01" },
            });
            const manager = new VtxoManager(wallet);

            await manager.recoverVtxos();

            // 7920 subtotal, less 1% of it (79.2, rounded up to 80).
            expect(settled(wallet).outputs[0].amount).toBe(7840n);
        });

        /**
         * Consolidating subdust is the whole reason recovery pulls it in, so a
         * percentage fee — which every subdust coin here can still afford — must
         * not quietly drop it.
         */
        it("still consolidates subdust that can pay its own fee", async () => {
            const vtxos = [
                swept(5000, "regular-a"),
                swept(3000, "regular-b"),
                swept(100, "subdust-a"),
                swept(100, "subdust-b"),
                swept(100, "subdust-c"),
            ];
            const wallet = createMockWallet(vtxos, ADDRESS, {
                intentFee: { offchainInput: "amount * 0.01" },
            });
            const manager = new VtxoManager(wallet);

            await manager.recoverVtxos();

            const args = settled(wallet);
            expect(args.inputs).toHaveLength(5);
            // 4950 + 2970 + three subdust coins netting 99 each.
            expect(args.outputs[0].amount).toBe(8217n);
        });

        it("drops subdust a flat fee has made uneconomic, and recovers the rest", async () => {
            const vtxos = [
                swept(5000, "regular-a"),
                swept(3000, "regular-b"),
                swept(100, "subdust-a"),
                swept(100, "subdust-b"),
            ];
            const wallet = createMockWallet(vtxos, ADDRESS, {
                intentFee: { offchainInput: "250.0" },
            });
            const manager = new VtxoManager(wallet);

            await manager.recoverVtxos();

            const args = settled(wallet);
            expect(args.inputs.map((v: ExtendedVirtualCoin) => v.txid)).toEqual([
                "regular-a",
                "regular-b",
            ]);
            expect(args.outputs[0].amount).toBe(7500n);
        });

        /**
         * The preview and the sweep are reachable from the same worker call, so a
         * UI that previews with one and executes with the other must not show two
         * different numbers. `getRecoverableBalance` prices exactly as
         * `recoverVtxos` does.
         */
        it("previews the recoverable amount net of intent fees", async () => {
            const fee: IntentFeeConfig = { offchainInput: "amount * 0.01" };
            const previewWallet = createMockWallet([swept(5000), swept(3000)], ADDRESS, {
                intentFee: fee,
            });
            const sweepWallet = createMockWallet([swept(5000), swept(3000)], ADDRESS, {
                intentFee: fee,
            });

            const preview = await new VtxoManager(previewWallet).getRecoverableBalance();
            await new VtxoManager(sweepWallet).recoverVtxos();

            expect(preview.recoverable).toBe(7920n);
            expect(preview.recoverable).toBe(settled(sweepWallet).outputs[0].amount);
        });

        it("leaves the preview gross when the operator charges nothing", async () => {
            const wallet = createMockWallet([swept(5000), swept(3000)], ADDRESS);
            const balance = await new VtxoManager(wallet).getRecoverableBalance();

            expect(balance.recoverable).toBe(8000n);
            expect(balance.vtxoCount).toBe(2);
        });

        /**
         * `subdust` reports part of what `recoverable` reports, so pricing one
         * and not the other leaves them on different bases. A wallet whose whole
         * recoverable set is subdust makes that visible: the two have to agree,
         * and a gross `subdust` would exceed the net `recoverable`.
         */
        it("reports subdust net of fees, so it cannot exceed the recoverable total", async () => {
            // Both are subdust against the 1000 threshold but total 1100, so
            // getRecoverableWithSubdust folds them in.
            const wallet = createMockWallet([swept(600), swept(500)], ADDRESS, {
                intentFee: { offchainInput: "amount * 0.01" },
            });
            const balance = await new VtxoManager(wallet).getRecoverableBalance();

            // 600 less 6, and 500 less 5. Gross would report 1100.
            expect(balance.subdust).toBe(1089n);
            expect(balance.includesSubdust).toBe(true);
            expect(balance.recoverable).toBe(1089n);
            expect(balance.subdust).toBe(balance.recoverable);
        });

        it("prices only the subdust coins into subdust when the set is mixed", async () => {
            const wallet = createMockWallet([swept(5000), swept(600), swept(500)], ADDRESS, {
                intentFee: { offchainInput: "amount * 0.01" },
            });
            const balance = await new VtxoManager(wallet).getRecoverableBalance();

            // The two subdust coins net 594 and 495; the 5000 nets 4950 on top.
            expect(balance.subdust).toBe(1089n);
            expect(balance.recoverable).toBe(6039n);
            expect(balance.subdust).toBeLessThan(balance.recoverable);
        });

        /**
         * `subdust` nets off the per-input fees but not the output fee, which is
         * charged on the batch as a whole and does not decompose per coin. So it
         * is not strictly a slice of `recoverable`, and a flat output fee against
         * a wholly subdust wallet leaves it the larger of the two. Pinned rather
         * than clamped: clamping would invent a number that answers to nothing,
         * and the honest reading is "what the subdust coins are worth once each
         * has paid its own way".
         */
        it("does not attribute the batch-level output fee to subdust", async () => {
            const wallet = createMockWallet([swept(600), swept(500)], ADDRESS, {
                intentFee: { offchainInput: "amount * 0.01", offchainOutput: "200.0" },
            });
            const balance = await new VtxoManager(wallet).getRecoverableBalance();

            // Inputs net 594 + 495 = 1089; the flat 200 comes off the batch.
            expect(balance.subdust).toBe(1089n);
            expect(balance.recoverable).toBe(889n);
            expect(balance.subdust).toBeGreaterThan(balance.recoverable);
        });

        it("omits from the preview a VTXO that cannot pay its own fee", async () => {
            const wallet = createMockWallet([swept(5000), swept(100)], ADDRESS, {
                intentFee: { offchainInput: "250.0" },
            });
            const balance = await new VtxoManager(wallet).getRecoverableBalance();

            // The 100 costs 250 to move, so recovery drops it and so does this.
            expect(balance.recoverable).toBe(4750n);
            expect(balance.vtxoCount).toBe(1);
        });

        /**
         * The capping block fires whenever the batch narrows, which fee filtering
         * can now do on its own. An operator debugging a stuck wallet needs the
         * cause: a size cap defers the rest to the next cycle, whereas fee
         * filtering means no later cycle helps by itself.
         */
        it("names intent fees, not the size caps, when fees alone empty the batch", async () => {
            const wallet = createMockWallet([swept(1500), swept(1200)], ADDRESS, {
                intentFee: { offchainInput: "amount * 1.0" },
            });

            await expect(new VtxoManager(wallet).recoverVtxos()).rejects.toThrow(
                "All 2 recoverable VTXOs that can pay their own intent fee total less than " +
                    "the dust threshold 1000",
            );
        });

        /**
         * `getRecoverableWithSubdust` judges subdust inclusion on gross value, so
         * a batch can clear dust gross and land under it once the fees are off.
         * Recovery is an untimelocked all-or-nothing sweep, so this has to be a
         * loud refusal rather than an output the server silently rejects.
         */
        it("refuses a recovery the fee has driven under dust", async () => {
            const wallet = createMockWallet([swept(1200)], ADDRESS, {
                intentFee: { offchainInput: "amount * 0.5" },
            });
            const manager = new VtxoManager(wallet);

            await expect(manager.recoverVtxos()).rejects.toThrow(
                "Recoverable amount 600 net of intent fees is below dust threshold 1000",
            );
            expect(wallet.settle).not.toHaveBeenCalled();
        });
    });
});

describe("VtxoManager - renewal output split", () => {
    const ADDRESS =
        "tark1qpt0syx7j0jspe69kldtljet0x9jz6ns4xw70m0w0xl30yfhn0mzmxz6yz8rduexx9sv73mqth7ecy8rtzcgm498kad3avmhyhmy097ew6h83g";

    const expiring = (value: number, txid = `expiring-${value}`): ExtendedVirtualCoin => {
        const now = Date.now();
        return {
            txid,
            vout: 0,
            value,
            createdAt: new Date(now - 100_000),
            virtualStatus: { state: "settled", batchExpiry: now + 5000 },
            status: { confirmed: true },
            isUnrolled: false,
            isSpent: false,
        } as any;
    };

    const settled = (wallet: IWallet) => (wallet.settle as any).mock.calls[0][0];

    const fixedSplit = (
        maxOutputs: number,
        amounts: bigint[],
    ): RenewalSplit & { seen: RenewalSplitContext[] } => {
        const seen: RenewalSplitContext[] = [];
        return {
            maxOutputs,
            seen,
            plan(context) {
                seen.push(context);
                return amounts;
            },
        };
    };

    it("settles into every piece the plan asks for", async () => {
        const wallet = createMockWallet([expiring(5000), expiring(3000)], ADDRESS);
        const manager = new VtxoManager(wallet, undefined);

        await manager.renewVtxos(undefined, { split: fixedSplit(4, [5000n, 3000n]) });

        expect(settled(wallet).outputs).toEqual([
            { address: ADDRESS, amount: 5000n },
            { address: ADDRESS, amount: 3000n },
        ]);
    });

    it("still settles into exactly one output when no split is given", async () => {
        const wallet = createMockWallet([expiring(5000), expiring(3000)], ADDRESS);
        const manager = new VtxoManager(wallet, undefined);

        await manager.renewVtxos();

        expect(settled(wallet).outputs).toEqual([{ address: ADDRESS, amount: 8000n }]);
    });

    it("offers the plan the subtotal net of each input's own intent fee", async () => {
        const wallet = createMockWallet([expiring(5000), expiring(3000)], ADDRESS, {
            intentFee: { offchainInput: "amount * 0.01" },
        });
        const split = fixedSplit(4, [7000n]);

        await new VtxoManager(wallet, undefined).renewVtxos(undefined, { split });

        expect(split.seen[0].subtotal).toBe(7920n);
        expect(split.seen[0].address).toBe(ADDRESS);
    });

    // `gross - n * fee` is wrong for a proportional policy; one evaluation at the subtotal is wrong for all but one piece.
    it("prices each piece's output fee at that piece's own size", async () => {
        const wallet = createMockWallet([expiring(152_000)], ADDRESS, {
            intentFee: { offchainOutput: "amount * 0.01" },
        });
        const split = fixedSplit(4, [100_000n, 50_000n]);

        await new VtxoManager(wallet, undefined).renewVtxos(undefined, { split });

        const { outputFeeOn } = split.seen[0];
        expect(outputFeeOn(100_000n)).toBe(1000n);
        expect(outputFeeOn(50_000n)).toBe(500n);
    });

    it("tells the plan the server's per-output ceiling and dust floor", async () => {
        const wallet = createMockWallet([expiring(5000)], ADDRESS, { vtxoMaxAmount: 4000n });
        const split = fixedSplit(4, [3000n, 2000n]);

        await new VtxoManager(wallet, undefined).renewVtxos(undefined, { split });

        expect(split.seen[0].maxAmount).toBe(4000n);
        expect(split.seen[0].dust).toBe(1000n);
    });

    // The ceiling bounds one OUTPUT; judged against a single one, every pass caps at one ceiling's worth.
    it("admits a batch worth several ceilings once a split can place it", async () => {
        const withoutSplit = createMockWallet([expiring(4000, "a"), expiring(4000, "b")], ADDRESS, {
            vtxoMaxAmount: 5000n,
        });
        await new VtxoManager(withoutSplit, undefined).renewVtxos();
        expect(settled(withoutSplit).inputs.map((v: ExtendedVirtualCoin) => v.txid)).toEqual(["a"]);

        const withSplit = createMockWallet([expiring(4000, "a"), expiring(4000, "b")], ADDRESS, {
            vtxoMaxAmount: 5000n,
        });
        await new VtxoManager(withSplit, undefined).renewVtxos(undefined, {
            split: fixedSplit(4, [4000n, 4000n]),
        });
        expect(settled(withSplit).inputs.map((v: ExtendedVirtualCoin) => v.txid)).toEqual([
            "a",
            "b",
        ]);
    });

    // Both diagnostics count against `capacity`, so under a split they have to
    // name it — an operator sent to the per-output ceiling would be diagnosing
    // against a number nothing was compared to.
    it("names the combined split capacity, not the per-output ceiling", async () => {
        const wallet = createMockWallet([expiring(22_000)], ADDRESS, { vtxoMaxAmount: 5000n });
        const manager = new VtxoManager(wallet, undefined);
        const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

        try {
            await expect(
                manager.renewVtxos(undefined, { split: fixedSplit(4, [22_000n]) }),
            ).rejects.toThrow("within the combined split capacity 20000 (4 x 5000)");
            expect(warnSpy).toHaveBeenCalledWith(
                expect.stringContaining("exceed the combined split capacity 20000 (4 x 5000)"),
            );
        } finally {
            warnSpy.mockRestore();
        }
    });

    describe("refuses a plan the server would reject", () => {
        const renewWith = (split: RenewalSplit, options: MockWalletOptions = {}) => {
            const wallet = createMockWallet([expiring(5000), expiring(3000)], ADDRESS, options);
            const manager = new VtxoManager(wallet, undefined);
            return { wallet, run: () => manager.renewVtxos(undefined, { split }) };
        };

        it("when the pieces plus their fees claim more than the subtotal", async () => {
            const { wallet, run } = renewWith(fixedSplit(4, [8000n]), {
                intentFee: { offchainOutput: "250.0" },
            });

            await expect(run()).rejects.toThrow("claims 8250 with fees, more than the 8000");
            expect(wallet.settle).not.toHaveBeenCalled();
        });

        // The residue is paid as fee: a rung-sized plan would hand the operator the rest.
        it("when it leaves dust or more unclaimed", async () => {
            const { wallet, run } = renewWith(fixedSplit(4, [5000n, 2000n]));

            await expect(run()).rejects.toThrow("leaves 1000 of 8000 unclaimed");
            expect(wallet.settle).not.toHaveBeenCalled();
        });

        it("still accepts a sub-dust residue", async () => {
            const { wallet, run } = renewWith(fixedSplit(4, [5000n, 2001n]));

            await run();

            expect(settled(wallet).outputs).toHaveLength(2);
        });

        it("when a piece is over the per-output ceiling", async () => {
            const { wallet, run } = renewWith(fixedSplit(4, [6000n, 2000n]), {
                vtxoMaxAmount: 5000n,
            });

            await expect(run()).rejects.toThrow("output 6000 exceeds the per-output limit 5000");
            expect(wallet.settle).not.toHaveBeenCalled();
        });

        it("when a piece is below dust", async () => {
            const { wallet, run } = renewWith(fixedSplit(4, [7000n, 500n]));

            await expect(run()).rejects.toThrow("Total amount 500 is below dust threshold 1000");
            expect(wallet.settle).not.toHaveBeenCalled();
        });

        it("when it emits more pieces than it allows", async () => {
            const { wallet, run } = renewWith(fixedSplit(2, [3000n, 3000n, 1000n]));

            await expect(run()).rejects.toThrow("produced 3 outputs, more than the 2 it allows");
            expect(wallet.settle).not.toHaveBeenCalled();
        });

        it("when it emits nothing at all", async () => {
            const { wallet, run } = renewWith(fixedSplit(4, []));

            await expect(run()).rejects.toThrow("produced no outputs for a subtotal of 8000");
            expect(wallet.settle).not.toHaveBeenCalled();
        });

        it("when maxOutputs is not a positive integer", async () => {
            const { wallet, run } = renewWith(fixedSplit(0, [8000n]));

            await expect(run()).rejects.toThrow(TypeError);
            expect(wallet.settle).not.toHaveBeenCalled();
        });
    });

    // settle bags every input asset onto the FIRST matching output, and every
    // piece is on that script — so a split hands them all to piece 0.
    describe("assets", () => {
        const withAssets = (value: number, txid = `asset-${value}`): ExtendedVirtualCoin =>
            ({ ...expiring(value, txid), assets: [{ assetId: "aa", amount: 5n }] }) as any;

        it("reports no assets when none of the selected inputs carry any", async () => {
            const wallet = createMockWallet([expiring(5000), expiring(3000)], ADDRESS);
            const split = fixedSplit(4, [5000n, 3000n]);

            await new VtxoManager(wallet, undefined).renewVtxos(undefined, { split });

            expect(split.seen[0].hasAssets).toBe(false);
        });

        it("reports assets when any selected input carries them", async () => {
            const wallet = createMockWallet([withAssets(5000), expiring(3000)], ADDRESS);
            const split = fixedSplit(4, [8000n]);

            await new VtxoManager(wallet, undefined).renewVtxos(undefined, { split });

            expect(split.seen[0].hasAssets).toBe(true);
        });

        it("refuses a multi-piece plan over asset-bearing inputs", async () => {
            const wallet = createMockWallet([withAssets(5000), expiring(3000)], ADDRESS);
            const manager = new VtxoManager(wallet, undefined);

            await expect(
                manager.renewVtxos(undefined, { split: fixedSplit(4, [5000n, 3000n]) }),
            ).rejects.toThrow("they would all land on piece 0");
            expect(wallet.settle).not.toHaveBeenCalled();
        });

        // An unrenewed float expires, which is worse than one fat coin.
        it("still renews an asset-bearing float into one piece", async () => {
            const wallet = createMockWallet([withAssets(5000), expiring(3000)], ADDRESS);

            await new VtxoManager(wallet, undefined).renewVtxos(undefined, {
                split: fixedSplit(4, [8000n]),
            });

            expect(settled(wallet).outputs).toEqual([{ address: ADDRESS, amount: 8000n }]);
        });

        // Admitting several ceilings' worth would leave an asset-bearing batch no
        // valid plan: split and the asset guard refuses, don't and the ceiling does.
        it("caps an asset-bearing batch to one ceiling so a single piece still fits", async () => {
            const wallet = createMockWallet([withAssets(4000, "a"), expiring(4000, "b")], ADDRESS, {
                vtxoMaxAmount: 5000n,
            });
            const split: RenewalSplit = {
                maxOutputs: 4,
                plan: ({ subtotal, hasAssets }) =>
                    hasAssets ? [subtotal] : [subtotal / 2n, subtotal / 2n],
            };

            await new VtxoManager(wallet, undefined).renewVtxos(undefined, { split });

            const args = settled(wallet);
            expect(args.inputs.map((v: ExtendedVirtualCoin) => v.txid)).toEqual(["a"]);
            expect(args.outputs).toEqual([{ address: ADDRESS, amount: 4000n }]);
        });

        it("lets the plan split again once no asset-bearing input survives selection", async () => {
            // The 1500 carries the assets and cannot pay its own 2000 fee.
            const wallet = createMockWallet([expiring(5000), withAssets(1500)], ADDRESS, {
                intentFee: { offchainInput: "2000.0" },
            });
            const split = fixedSplit(4, [2000n, 1000n]);

            await new VtxoManager(wallet, undefined).renewVtxos(undefined, { split });

            expect(split.seen[0].hasAssets).toBe(false);
            expect(settled(wallet).outputs).toHaveLength(2);
        });
    });
});
