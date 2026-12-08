import { beforeEach, describe, expect, it } from "vitest";
import {
    ExecutorEvent,
    ExitPackage,
    OnchainProvider,
    OnchainWallet,
    UnilateralExit,
} from "../../src";
import {
    beforeEachFaucet,
    createTestArkWallet,
    createTestOnchainWallet,
    createVtxo,
    faucetOnchain,
    mineBlocks,
    waitFor,
} from "./utils";

describe("unilateral exit packages", () => {
    beforeEach(beforeEachFaucet, 20000);

    /**
     * Run the executor to completion, mining on demand:
     * - after every broadcast, mine a block so it confirms
     * - on waiting_csv, mine up to the maturity height
     */
    async function driveExecutor(
        pkg: ExitPackage,
        provider: OnchainProvider,
        feeWallet?: OnchainWallet,
    ): Promise<ExecutorEvent[]> {
        const events: ExecutorEvent[] = [];
        const executor = new UnilateralExit.Executor(pkg, provider, {
            pollIntervalMs: 500,
            feeWallet,
        });
        for await (const event of executor) {
            events.push(event);
            if (event.status === "broadcast") {
                mineBlocks(1);
            }
            if (event.status === "waiting_csv" && event.maturesAtHeight) {
                const tip = await provider.getChainTip();
                mineBlocks(Math.max(1, event.maturesAtHeight - tip.height + 1));
            }
        }
        return events;
    }

    async function confirmedBalance(provider: OnchainProvider, address: string): Promise<number> {
        const coins = await provider.getCoins(address);
        return coins.reduce((sum, c) => sum + c.value, 0);
    }

    it("exits a single settled vtxo end-to-end", { timeout: 300_000 }, async () => {
        const alice = await createTestArkWallet();
        await createVtxo(alice, 60_000);

        const feeWallet = await OnchainWallet.create(alice.identity, "regtest");
        const dest = await createTestOnchainWallet();

        const opts = {
            wallet: alice.wallet,
            onchainWallet: feeWallet,
            sweepAddress: dest.wallet.address,
            feeRate: 2,
        };

        // 1. quote with an empty fee wallet: full shortfall reported
        const quote = await UnilateralExit.estimate(opts);
        expect(quote.vtxos.filter((v) => !v.skipped)).toHaveLength(1);
        expect(quote.totals.txCount).toBeGreaterThanOrEqual(3);
        expect(quote.shortfallSats).toBe(quote.totals.fundingRequiredSats);

        // 2. fund the fee wallet (faucet mines 1 confirmation)
        faucetOnchain(feeWallet.address, quote.totals.fundingRequiredSats + 20_000);
        await waitFor(async () => (await feeWallet.getCoins()).some((c) => c.status.confirmed), {
            timeout: 30_000,
        });

        // 3. prepare signs everything and broadcasts the splitter
        const pkg = await UnilateralExit.prepare(opts);
        expect(pkg.steps[0].kind).toBe("broadcast");
        expect(pkg.network).toBe("regtest");
        mineBlocks(1); // confirm the splitter

        // 4. keyless execution against esplora only
        const events = await driveExecutor(pkg, feeWallet.provider);
        expect(events.filter((e) => e.status === "failed")).toHaveLength(0);
        expect(events.filter((e) => e.kind === "sweep" && e.status === "confirmed")).toHaveLength(
            1,
        );

        // 5. the recovered amount landed at the sweep address
        await waitFor(
            async () =>
                (await confirmedBalance(feeWallet.provider, dest.wallet.address)) ===
                pkg.totals.recoveredSats,
            { timeout: 30_000 },
        );
    });

    it("graph mode: funds the exit from an ephemeral fee wallet", {
        timeout: 300_000,
    }, async () => {
        const alice = await createTestArkWallet();
        await createVtxo(alice, 60_000);

        const dest = await createTestOnchainWallet();

        // The preparer's wallet signs the sweeps; no fee wallet is used at
        // prepare time in graph mode.
        const feeWalletForPrepare = await OnchainWallet.create(alice.identity, "regtest");
        const opts = {
            wallet: alice.wallet,
            onchainWallet: feeWalletForPrepare,
            sweepAddress: dest.wallet.address,
            feeRate: 2,
            mode: "graph" as const,
        };

        // quote: funding is the CPFP fee budget, to be sent at execution
        const quote = await UnilateralExit.estimate(opts);
        expect(quote.totals.fundingRequiredSats).toBeGreaterThan(0);

        const pkg = await UnilateralExit.prepare(opts);
        expect(pkg.mode).toBe("graph");
        expect(pkg.steps.some((s) => s.kind === "broadcast")).toBe(false);
        expect(pkg.steps.some((s) => s.kind === "bump")).toBe(true);

        // The executor's fee wallet is an INDEPENDENT ephemeral key — mirrors
        // the web UI generating a throwaway key and asking the user to fund it.
        const ephemeral = await createTestOnchainWallet();
        faucetOnchain(ephemeral.wallet.address, pkg.totals.fundingRequiredSats + 30_000);
        await waitFor(
            async () => (await ephemeral.wallet.getCoins()).some((c) => c.status.confirmed),
            { timeout: 30_000 },
        );

        const events = await driveExecutor(pkg, ephemeral.wallet.provider, ephemeral.wallet);
        expect(events.filter((e) => e.status === "failed")).toHaveLength(0);
        expect(
            events.filter((e) => e.kind === "bump" && e.status === "confirmed").length,
        ).toBeGreaterThan(0);
        expect(events.filter((e) => e.kind === "sweep" && e.status === "confirmed")).toHaveLength(
            1,
        );

        await waitFor(
            async () =>
                (await confirmedBalance(ephemeral.wallet.provider, dest.wallet.address)) ===
                pkg.totals.recoveredSats,
            { timeout: 30_000 },
        );
    });

    it("dedupes shared ancestors across two vtxos", { timeout: 300_000 }, async () => {
        const alice = await createTestArkWallet();
        await createVtxo(alice, 100_000);

        // split into two vtxos under ONE commitment (shared tree ancestors)
        const address = await alice.wallet.getAddress();
        await alice.wallet.settle({
            inputs: await alice.wallet.getVtxos(),
            outputs: [
                { address, amount: 40_000n },
                { address, amount: 60_000n },
            ],
        });
        await waitFor(async () => (await alice.wallet.getVtxos()).length === 2, {
            timeout: 30_000,
        });

        const feeWallet = await OnchainWallet.create(alice.identity, "regtest");
        const dest = await createTestOnchainWallet();
        const opts = {
            wallet: alice.wallet,
            onchainWallet: feeWallet,
            sweepAddress: dest.wallet.address,
            feeRate: 2,
        };

        const quote = await UnilateralExit.estimate(opts);
        faucetOnchain(feeWallet.address, quote.totals.fundingRequiredSats + 20_000);
        await waitFor(async () => (await feeWallet.getCoins()).some((c) => c.status.confirmed), {
            timeout: 30_000,
        });

        const pkg = await UnilateralExit.prepare(opts);
        mineBlocks(1);

        // the shared ancestor appears once, serving both vtxos
        const packageSteps = pkg.steps.filter((s) => s.kind === "package");
        expect(packageSteps.some((s) => s.forVtxos.length === 2)).toBe(true);
        expect(pkg.steps.filter((s) => s.kind === "sweep")).toHaveLength(2);

        const events = await driveExecutor(pkg, feeWallet.provider);
        expect(events.filter((e) => e.status === "failed")).toHaveLength(0);
        expect(events.filter((e) => e.kind === "sweep" && e.status === "confirmed")).toHaveLength(
            2,
        );

        await waitFor(
            async () =>
                (await confirmedBalance(feeWallet.provider, dest.wallet.address)) ===
                pkg.totals.recoveredSats,
            { timeout: 30_000 },
        );
    });
});
