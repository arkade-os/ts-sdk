import { hex, base64 } from "@scure/base";
import { expect, describe, it, beforeEach } from "vitest";
import {
    TxType,
    RestIndexerProvider,
    ArkNote,
    waitForIncomingFunds,
    OnchainWallet,
    Unroll,
    Ramps,
    Coin,
    VirtualCoin,
    RestOperatorProvider,
    ArkError,
    ArkAddress,
    buildOffchainTx,
    CSVMultisigTapscript,
    VtxoScript,
    Wallet,
    EsploraProvider,
    InMemoryWalletRepository,
    InMemoryContractRepository,
    RestDelegateProvider,
} from "../../src";
import { prepareUnrollTransaction } from "../../src/wallet/unroll";
import {
    arkdExec,
    beforeEachFaucet,
    clearFees,
    createTestArkWallet,
    createTestArkWalletWithDelegate,
    createTestIdentity,
    createTestOnchainWallet,
    execCommand,
    faucetOffchain,
    faucetOnchain,
    setFees,
    waitFor,
    waitForUnrolledVtxos,
} from "./utils";

describe("Common", () => {
    beforeEach(beforeEachFaucet, 20000);

    for (const { name, factory } of [
        { name: "Wallet", factory: createTestArkWallet },
        // { name: "With Delegate", factory: createTestArkWalletWithDelegate },
        // { name: "With Mnemonic", factory: createTestArkWalletWithMnemonic },
    ]) {
        describe(name, () => {
            it("should settle a boarding UTXO", { timeout: 60000 }, async () => {
                const alice = await factory();

                const boardingAddress = await alice.wallet.getBoardingAddress();

                // faucet
                execCommand(`node regtest/regtest.mjs faucet ${boardingAddress} 0.001 --confirm`);

                await waitFor(async () => (await alice.wallet.getBoardingUtxos()).length > 0);

                const { fees } = await alice.wallet.arkProvider.getInfo();

                const settleTxid = await new Ramps(alice.wallet).onboard(fees);
                expect(settleTxid).toBeDefined();
            });

            it("should settle a VTXO", { timeout: 60000 }, async () => {
                // Create fresh wallet instance for this test
                const alice = await factory();
                const aliceOffchainAddress = await alice.wallet.getAddress();
                expect(aliceOffchainAddress).toBeDefined();

                const fundAmount = 1000;
                execCommand(
                    `${arkdExec} ark send --to ${aliceOffchainAddress} --amount ${fundAmount} --password secret`,
                );

                await new Promise((resolve) => setTimeout(resolve, 1000));

                const virtualCoins = await alice.wallet.getVtxos();
                expect(virtualCoins).toHaveLength(1);
                const vtxo = virtualCoins[0];
                expect(vtxo.txid).toBeDefined();

                const settleTxid = await alice.wallet.settle({
                    inputs: [vtxo],
                    outputs: [
                        {
                            address: aliceOffchainAddress!,
                            amount: BigInt(fundAmount),
                        },
                    ],
                });

                expect(settleTxid).toBeDefined();
            });

            it("should settle 2 clients in the same batch", { timeout: 60000 }, async () => {
                const alice = await factory();
                const bob = await factory();

                const aliceOffchainAddress = await alice.wallet.getAddress();
                expect(aliceOffchainAddress).toBeDefined();

                const bobOffchainAddress = await bob.wallet.getAddress();
                expect(bobOffchainAddress).toBeDefined();

                const fundAmount = 1000;
                execCommand(
                    `${arkdExec} ark send --to ${aliceOffchainAddress} --amount ${fundAmount} --password secret`,
                );
                await waitFor(async () => (await alice.wallet.getVtxos()).length > 0);

                execCommand(
                    `${arkdExec} ark send --to ${bobOffchainAddress} --amount ${fundAmount} --password secret`,
                );
                await waitFor(async () => (await bob.wallet.getVtxos()).length > 0);

                const virtualCoins = await alice.wallet.getVtxos();
                expect(virtualCoins).toHaveLength(1);
                const aliceVtxo = virtualCoins[0];
                expect(aliceVtxo.txid).toBeDefined();

                const bobVirtualCoins = await bob.wallet.getVtxos();
                expect(bobVirtualCoins).toHaveLength(1);
                const bobVtxo = bobVirtualCoins[0];
                expect(bobVtxo.txid).toBeDefined();

                const [aliceSettleTxid, bobSettleTxid] = await Promise.all([
                    alice.wallet.settle({
                        inputs: [aliceVtxo],
                        outputs: [
                            {
                                address: aliceOffchainAddress!,
                                amount: BigInt(fundAmount),
                            },
                        ],
                    }),
                    bob.wallet.settle({
                        inputs: [bobVtxo],
                        outputs: [
                            {
                                address: bobOffchainAddress!,
                                amount: BigInt(fundAmount),
                            },
                        ],
                    }),
                ]);

                expect(aliceSettleTxid).toBeDefined();
                expect(bobSettleTxid).toBeDefined();
                expect(aliceSettleTxid).toBe(bobSettleTxid);
            });

            it("should perform a complete offchain roundtrip payment", {
                timeout: 60000,
            }, async () => {
                // Create fresh wallet instances for this test
                const alice = await factory();
                const bob = await factory();

                // Get addresses
                const aliceOffchainAddress = await alice.wallet.getAddress();
                const bobOffchainAddress = await bob.wallet.getAddress();
                expect(aliceOffchainAddress).toBeDefined();
                expect(bobOffchainAddress).toBeDefined();

                // Initial balance check
                const aliceInitialBalance = await alice.wallet.getBalance();
                const bobInitialBalance = await bob.wallet.getBalance();
                expect(aliceInitialBalance.total).toBe(0);
                expect(bobInitialBalance.total).toBe(0);

                // Initial virtual coins check
                expect((await alice.wallet.getVtxos()).length).toBe(0);
                expect((await bob.wallet.getVtxos()).length).toBe(0);

                // Use a smaller amount for testing
                const fundAmount = 10000;
                execCommand(
                    `${arkdExec} ark send --to ${aliceOffchainAddress} --amount ${fundAmount} --password secret`,
                );

                await new Promise((resolve) => setTimeout(resolve, 1000));

                // Check virtual coins after funding
                const virtualCoins = await alice.wallet.getVtxos();

                // Verify we have a preconfirmed virtual coin
                expect(virtualCoins).toHaveLength(1);
                const vtxo = virtualCoins[0];
                expect(vtxo.txid).toBeDefined();
                expect(vtxo.value).toBe(fundAmount);
                expect(vtxo.isPreconfirmed).toBe(true);

                // Check Alice's balance after funding
                const aliceBalanceAfterFunding = await alice.wallet.getBalance();
                expect(aliceBalanceAfterFunding.total).toBe(fundAmount);

                // Send from Alice to Bob offchain
                const sendAmount = 5000; // 5k sats instead of 50k
                await alice.wallet.send({
                    address: bobOffchainAddress!,
                    amount: sendAmount,
                });

                // Wait for the transaction to be processed
                await new Promise((resolve) => setTimeout(resolve, 5000));

                // Final balance check
                const aliceFinalBalance = await alice.wallet.getBalance();
                const bobFinalBalance = await bob.wallet.getBalance();
                // Verify the transaction was successful
                expect(bobFinalBalance.total).toBe(sendAmount);
                expect(aliceFinalBalance.total).toBe(fundAmount - sendAmount);
            });

            it("should return transaction history", { timeout: 60000 }, async () => {
                const alice = await factory();
                const bob = await factory();

                // Get addresses
                const aliceOffchainAddress = await alice.wallet.getAddress();
                const bobOffchainAddress = await bob.wallet.getAddress();
                expect(aliceOffchainAddress).toBeDefined();
                expect(bobOffchainAddress).toBeDefined();

                // Alice onboarding
                const boardingAmount = 10000;
                const boardingAddress = await alice.wallet.getBoardingAddress();
                execCommand(
                    `node regtest/regtest.mjs faucet ${boardingAddress} ${boardingAmount * 0.00000001} --confirm`,
                );

                await new Promise((resolve) => setTimeout(resolve, 5000));

                // Get boarding utxos
                const boardingInputs = await alice.wallet.getBoardingUtxos();
                expect(boardingInputs.length).toBeGreaterThanOrEqual(1);

                await alice.wallet.settle({
                    inputs: boardingInputs,
                    outputs: [
                        {
                            address: aliceOffchainAddress!,
                            amount: BigInt(boardingAmount),
                        },
                    ],
                });

                // Wait for the transaction to be processed
                execCommand("node regtest/regtest.mjs mine 1");
                await new Promise((resolve) => setTimeout(resolve, 5000));

                // Check history before sending to bob
                let aliceHistory = await alice.wallet.getTransactionHistory();
                expect(aliceHistory).toBeDefined();
                expect(aliceHistory.length).toBe(1); // should have boarding tx

                // Check boarding transaction
                expect(aliceHistory[0].type).toBe(TxType.TxReceived);
                expect(aliceHistory[0].amount).toBe(boardingAmount);
                expect(aliceHistory[0].settled).toBe(true);
                expect(aliceHistory[0].key.boardingTxid.length).toBeGreaterThan(0);

                // Send from Alice to Bob offchain
                const sendAmount = 5000;
                const sendTxid = await alice.wallet.send({
                    address: bobOffchainAddress!,
                    amount: sendAmount,
                });

                // Wait for the transaction to be processed
                await new Promise((resolve) => setTimeout(resolve, 5000));

                // Check final balances
                const aliceFinalBalance = await alice.wallet.getBalance();
                const bobFinalBalance = await bob.wallet.getBalance();
                expect(bobFinalBalance.total).toBe(sendAmount);
                expect(aliceFinalBalance.total).toBe(boardingAmount - sendAmount);

                // Get transaction history for Alice
                aliceHistory = await alice.wallet.getTransactionHistory();
                expect(aliceHistory).toBeDefined();
                expect(aliceHistory.length).toBe(2); // Should have at least receive and send transactions

                const [sendTx, fundingTx] = aliceHistory;

                // Check funding transaction
                expect(fundingTx.type).toBe(TxType.TxReceived);
                expect(fundingTx.amount).toBe(boardingAmount);
                expect(fundingTx.settled).toBe(true);
                expect(fundingTx.key.boardingTxid.length).toBeGreaterThan(0);

                // Check send transaction
                expect(sendTx.type).toBe(TxType.TxSent);
                expect(sendTx.amount).toBe(sendAmount);
                expect(sendTx.key.arkTxid.length).toBeGreaterThan(0);
                expect(sendTx.key.arkTxid).toBe(sendTxid);

                // Get transaction history for Bob
                const bobHistory = await bob.wallet.getTransactionHistory();
                expect(bobHistory).toBeDefined();
                expect(bobHistory.length).toBe(1); // Should have at least the receive transaction

                // Verify Bob's receive transaction
                const [bobsReceiveTx] = bobHistory;
                expect(bobsReceiveTx.type).toBe(TxType.TxReceived);
                expect(bobsReceiveTx.amount).toBe(sendAmount);
                expect(bobsReceiveTx.settled).toBe(false);
                expect(bobsReceiveTx.key.arkTxid.length).toBeGreaterThan(0);

                // Bob settles the received VTXO
                let bobInputs = await bob.wallet.getVtxos();
                await bob.wallet.settle({
                    inputs: bobInputs,
                    outputs: [
                        {
                            address: bobOffchainAddress!,
                            amount: BigInt(sendAmount),
                        },
                    ],
                });

                // Wait for the transaction to be processed
                execCommand("node regtest/regtest.mjs mine 1");
                await new Promise((resolve) => setTimeout(resolve, 5000));

                // Verify Bob's history
                const bobHistoryAfterSettling = await bob.wallet.getTransactionHistory();
                expect(bobHistoryAfterSettling).toBeDefined();
                expect(bobHistoryAfterSettling.length).toBe(1);
                const [bobsReceiveTxAfterSettling] = bobHistoryAfterSettling;
                expect(bobsReceiveTxAfterSettling.type).toBe(TxType.TxReceived);
                expect(bobsReceiveTxAfterSettling.amount).toBe(sendAmount);
                expect(bobsReceiveTxAfterSettling.settled).toBe(true);

                // Bob does a collaborative exit to alice's boarding address
                bobInputs = await bob.wallet.getVtxos();
                const amount = bobInputs.reduce((acc, input) => acc + input.value, 0);
                const bobExitTxid = await bob.wallet.settle({
                    inputs: bobInputs,
                    outputs: [
                        {
                            address: boardingAddress!,
                            amount: BigInt(amount),
                        },
                    ],
                });

                expect(bobExitTxid).toBeDefined();

                // Wait for the transaction to be processed
                execCommand("node regtest/regtest.mjs mine 1");
                await new Promise((resolve) => setTimeout(resolve, 5000));

                // Check bob's history
                const bobHistoryAfterExit = await bob.wallet.getTransactionHistory();
                expect(bobHistoryAfterExit).toBeDefined();
                expect(bobHistoryAfterExit.length).toBe(2);
                const [bobsExitTx] = bobHistoryAfterExit;
                expect(bobsExitTx.type).toBe(TxType.TxSent);
                expect(bobsExitTx.amount).toBe(amount);

                // Check alice's history
                const aliceHistoryAfterExit = await alice.wallet.getTransactionHistory();
                expect(aliceHistoryAfterExit).toBeDefined();
                expect(aliceHistoryAfterExit.length).toBe(3);
                const [alicesExitTx] = aliceHistoryAfterExit;
                expect(alicesExitTx.type).toBe(TxType.TxReceived);
                expect(alicesExitTx.amount).toBe(amount);
            });

            it("should redeem a note", { timeout: 60000 }, async () => {
                // Create fresh wallet instance for this test
                const alice = await factory();
                const aliceOffchainAddress = await alice.wallet.getAddress();
                expect(aliceOffchainAddress).toBeDefined();

                const fundAmount = 1000;

                const arknote = execCommand(`${arkdExec} arkd note --amount ${fundAmount}`);

                const settleTxid = await alice.wallet.settle({
                    inputs: [ArkNote.fromString(arknote)],
                    outputs: [
                        {
                            address: aliceOffchainAddress!,
                            amount: BigInt(fundAmount),
                        },
                    ],
                });

                expect(settleTxid).toBeDefined();

                await new Promise((resolve) => setTimeout(resolve, 5000));

                const virtualCoins = await alice.wallet.getVtxos();
                expect(virtualCoins).toHaveLength(1);
                expect(virtualCoins[0].value).toBe(fundAmount);
            });

            it("should unroll", { timeout: 60000 }, async () => {
                const alice = await factory();

                const boardingAddress = await alice.wallet.getBoardingAddress();
                const offchainAddress = await alice.wallet.getAddress();

                // faucet
                execCommand(`node regtest/regtest.mjs faucet ${boardingAddress} 0.0001 --confirm`);

                // wait until indexer reflects the faucet instead of sleeping.
                await waitFor(async () => {
                    const b = await alice.wallet.getBoardingUtxos();
                    return b.length > 0;
                });

                const boardingInputs = await alice.wallet.getBoardingUtxos();
                expect(boardingInputs.length).toBeGreaterThanOrEqual(1);

                await alice.wallet.settle({
                    inputs: boardingInputs,
                    outputs: [
                        {
                            address: offchainAddress!,
                            amount: BigInt(10000),
                        },
                    ],
                });

                execCommand(`node regtest/regtest.mjs mine 1`);

                // wait until indexer reflects the new block instead of sleeping.
                await waitFor(async () => {
                    const v = await alice.wallet.getVtxos();
                    return v.length > 0;
                });

                const virtualCoins = await alice.wallet.getVtxos();
                expect(virtualCoins).toHaveLength(1);
                const vtxo = virtualCoins[0];
                expect(vtxo.txid).toBeDefined();

                const onchainAlice = await OnchainWallet.create(alice.identity, "regtest");

                execCommand(
                    `node regtest/regtest.mjs faucet ${onchainAlice.address} 0.001 --confirm`,
                );

                await new Promise((resolve) => setTimeout(resolve, 5000));

                const balanceBeforeExit = await alice.wallet.getBalance();

                // `sessionFor` over `Session.create`: it wires the exit observer,
                // so the repository learns the exit at DONE rather than waiting
                // for a delta sync that filters on creation time and would never
                // see it.
                const session = await Unroll.sessionFor(
                    alice.wallet,
                    { txid: vtxo.txid, vout: vtxo.vout },
                    onchainAlice,
                );

                for await (const done of session) {
                    switch (done.type) {
                        case Unroll.StepType.WAIT:
                        case Unroll.StepType.UNROLL:
                            execCommand(`node regtest/regtest.mjs mine 1`);
                            break;
                    }
                }

                const virtualCoinsAfterExit = await waitForUnrolledVtxos(alice.wallet);
                expect(virtualCoinsAfterExit).toHaveLength(1);
                expect(virtualCoinsAfterExit[0].isUnrolled).toBe(true);
                // Hidden from the default read: the exit is not something a send
                // or a settlement can build on.
                expect(await alice.wallet.getVtxos()).toHaveLength(0);

                // The money moved buckets, it did not disappear.
                const balanceAfterExit = await alice.wallet.getBalance();
                expect(balanceAfterExit.unrolled).toBe(vtxo.value);
                expect(balanceAfterExit.available).toBe(balanceBeforeExit.available - vtxo.value);
                expect(balanceAfterExit.total).toBe(balanceBeforeExit.total);
            });

            it("should unroll preconfirmed vtxo", { timeout: 120000 }, async () => {
                const alice = await factory();
                const offchainAddress = await alice.wallet.getAddress();

                // A direct virtual send, with no settle, leaves a preconfirmed coin.
                execCommand(
                    `${arkdExec} ark send --to ${offchainAddress} --amount 10000 --password secret`,
                );

                await waitFor(async () => {
                    const v = await alice.wallet.getVtxos();
                    return v.length > 0;
                });

                const vtxos = await alice.wallet.getVtxos();
                expect(vtxos).toHaveLength(1);
                const vtxo = vtxos[0];
                expect(vtxo.isPreconfirmed).toBe(true);

                const onchainAlice = await OnchainWallet.create(alice.identity, "regtest");
                execCommand(
                    `node regtest/regtest.mjs faucet ${onchainAlice.address} 0.001 --confirm`,
                );
                await waitFor(async () => (await onchainAlice.getBalance()) > 0);

                const session = await Unroll.sessionFor(
                    alice.wallet,
                    { txid: vtxo.txid, vout: vtxo.vout },
                    onchainAlice,
                );

                for await (const done of session) {
                    switch (done.type) {
                        case Unroll.StepType.WAIT:
                        case Unroll.StepType.UNROLL:
                            execCommand(`node regtest/regtest.mjs mine 1`);
                            break;
                    }
                }

                const after = await waitForUnrolledVtxos(alice.wallet);
                expect(after).toHaveLength(1);
                expect(after[0].isUnrolled).toBe(true);
                expect(await alice.wallet.getVtxos()).toHaveLength(0);
            });

            it("should reject complete-unroll before unilateral exit delay matures", {
                timeout: 120000,
            }, async () => {
                const alice = await factory();

                const boardingAddress = await alice.wallet.getBoardingAddress();
                const offchainAddress = await alice.wallet.getAddress();

                execCommand(`node regtest/regtest.mjs faucet ${boardingAddress} 0.0001 --confirm`);

                await waitFor(async () => {
                    const b = await alice.wallet.getBoardingUtxos();
                    return b.length > 0;
                });

                const boardingInputs = await alice.wallet.getBoardingUtxos();
                expect(boardingInputs.length).toBeGreaterThanOrEqual(1);

                await alice.wallet.settle({
                    inputs: boardingInputs,
                    outputs: [
                        {
                            address: offchainAddress!,
                            amount: BigInt(10000),
                        },
                    ],
                });

                execCommand(`node regtest/regtest.mjs mine 1`);

                await waitFor(async () => {
                    const v = await alice.wallet.getVtxos();
                    return v.length > 0;
                });

                const virtualCoins = await alice.wallet.getVtxos();
                expect(virtualCoins).toHaveLength(1);
                const vtxo = virtualCoins[0];
                expect(vtxo.txid).toBeDefined();

                const onchainAlice = await OnchainWallet.create(alice.identity, "regtest");

                execCommand(
                    `node regtest/regtest.mjs faucet ${onchainAlice.address} 0.001 --confirm`,
                );
                await waitFor(async () => {
                    const b = await onchainAlice.getBalance();
                    return b > 0;
                });

                const session = await Unroll.Session.create(
                    { txid: vtxo.txid, vout: vtxo.vout },
                    onchainAlice,
                    onchainAlice.provider,
                    new RestIndexerProvider("http://localhost:7070"),
                );

                for await (const done of session) {
                    switch (done.type) {
                        case Unroll.StepType.WAIT:
                        case Unroll.StepType.UNROLL:
                            execCommand(`node regtest/regtest.mjs mine 1`);
                            break;
                    }
                }

                const virtualCoinsAfterExit = await waitForUnrolledVtxos(alice.wallet);
                expect(virtualCoinsAfterExit).toHaveLength(1);
                const unrolled = virtualCoinsAfterExit[0];
                expect(unrolled.isUnrolled).toBe(true);

                const exits = VtxoScript.decode(unrolled.tapTree).exitPaths();
                expect(exits.length).toBeGreaterThan(0);

                const txStatus = await alice.wallet.onchainProvider.getTxStatus(unrolled.txid);
                // `expect` does not narrow, and the unconfirmed arm carries no
                // block fields — assert through the guard so it does.
                if (!txStatus.confirmed) throw new Error("unroll tx is not confirmed");

                // Keep this aligned with availableExitPath() selection logic,
                // which currently returns the first mature exit path.
                const exitTimelock = exits[0].params.timelock;
                const chainTip = await alice.wallet.onchainProvider.getChainTip();
                if (exitTimelock.type === "blocks") {
                    const requiredHeight = txStatus.blockHeight + Number(exitTimelock.value);
                    expect(chainTip.height).toBeLessThan(requiredHeight);
                } else {
                    const requiredTime = txStatus.blockTime + Number(exitTimelock.value);
                    expect(chainTip.time).toBeLessThan(requiredTime);
                }

                await expect(
                    Unroll.completeUnroll(alice.wallet, [unrolled.txid], onchainAlice.address),
                ).rejects.toThrow(/no available exit path found/i);
            });

            it("should complete unroll after unilateral exit delay", {
                timeout: 120000,
            }, async () => {
                const alice = await factory();

                const boardingAddress = await alice.wallet.getBoardingAddress();
                const offchainAddress = await alice.wallet.getAddress();

                execCommand(`node regtest/regtest.mjs faucet ${boardingAddress} 0.0001 --confirm`);

                await waitFor(async () => {
                    const b = await alice.wallet.getBoardingUtxos();
                    return b.length > 0;
                });

                const boardingInputs = await alice.wallet.getBoardingUtxos();
                expect(boardingInputs.length).toBeGreaterThanOrEqual(1);

                await alice.wallet.settle({
                    inputs: boardingInputs,
                    outputs: [
                        {
                            address: offchainAddress!,
                            amount: BigInt(10000),
                        },
                    ],
                });

                execCommand(`node regtest/regtest.mjs mine 1`);

                await waitFor(async () => {
                    const v = await alice.wallet.getVtxos();
                    return v.length > 0;
                });

                const virtualCoins = await alice.wallet.getVtxos();
                expect(virtualCoins).toHaveLength(1);
                const vtxo = virtualCoins[0];
                expect(vtxo.txid).toBeDefined();

                const onchainAlice = await OnchainWallet.create(alice.identity, "regtest");

                execCommand(
                    `node regtest/regtest.mjs faucet ${onchainAlice.address} 0.001 --confirm`,
                );
                await waitFor(async () => {
                    const b = await onchainAlice.getBalance();
                    return b > 0;
                });

                const session = await Unroll.Session.create(
                    { txid: vtxo.txid, vout: vtxo.vout },
                    onchainAlice,
                    onchainAlice.provider,
                    new RestIndexerProvider("http://localhost:7070"),
                );

                for await (const done of session) {
                    switch (done.type) {
                        case Unroll.StepType.WAIT:
                        case Unroll.StepType.UNROLL:
                            execCommand(`node regtest/regtest.mjs mine 1`);
                            break;
                    }
                }

                const virtualCoinsAfterExit = await waitForUnrolledVtxos(alice.wallet);
                expect(virtualCoinsAfterExit).toHaveLength(1);
                const unrolled = virtualCoinsAfterExit[0];
                expect(unrolled.isUnrolled).toBe(true);

                const exits = VtxoScript.decode(unrolled.tapTree).exitPaths();
                expect(exits.length).toBeGreaterThan(0);

                const txStatus = await alice.wallet.onchainProvider.getTxStatus(unrolled.txid);
                // `expect` does not narrow, and the unconfirmed arm carries no
                // block fields — assert through the guard so it does.
                if (!txStatus.confirmed) throw new Error("unroll tx is not confirmed");

                // Recomputing maturity here can disagree with completeUnroll's and mine nothing.
                await waitFor(
                    async () => {
                        try {
                            await prepareUnrollTransaction(
                                alice.wallet,
                                [unrolled.txid],
                                onchainAlice.address,
                            );
                            return true;
                        } catch (err) {
                            if (!/no available exit path found/i.test(String(err))) throw err;
                            execCommand(`node regtest/regtest.mjs mine 1`);
                            return false;
                        }
                    },
                    { timeout: 60_000, interval: 0 },
                );

                const beforeBalance = await onchainAlice.getBalance();
                const completeTxid = await Unroll.completeUnroll(
                    alice.wallet,
                    [unrolled.txid],
                    onchainAlice.address,
                );
                expect(completeTxid).toBeDefined();

                execCommand(`node regtest/regtest.mjs mine 1`);

                await waitFor(async () => {
                    const status = await alice.wallet.onchainProvider.getTxStatus(completeTxid);
                    return status.confirmed;
                });

                await waitFor(async () => {
                    const afterBalance = await onchainAlice.getBalance();
                    return afterBalance > beforeBalance;
                });
            });

            it("should exit collaboratively", { timeout: 60000 }, async () => {
                const alice = await factory();
                const onchainAlice = await createTestOnchainWallet();
                const aliceOffchainAddress = await alice.wallet.getAddress();

                // faucet offchain address
                const fundAmount = 10_000;
                execCommand(
                    `${arkdExec} ark send --to ${aliceOffchainAddress} --amount ${fundAmount} --password secret`,
                );

                await new Promise((resolve) => setTimeout(resolve, 1000));

                const feeInfo = await alice.wallet.arkProvider.getInfo();

                const exitTxid = await new Ramps(alice.wallet).offboard(
                    onchainAlice.wallet.address,
                    feeInfo.fees,
                );

                expect(exitTxid).toBeDefined();
            });

            it("should settle a recoverable VTXO", { timeout: 60000 }, async () => {
                const alice = await factory();
                const aliceOffchainAddress = await alice.wallet.getAddress();
                const boardingAddress = await alice.wallet.getBoardingAddress();
                expect(aliceOffchainAddress).toBeDefined();

                // faucet
                execCommand(`node regtest/regtest.mjs faucet ${boardingAddress} 0.001 --confirm`);

                await new Promise((resolve) => setTimeout(resolve, 5000));

                const boardingInputs = await alice.wallet.getBoardingUtxos();
                expect(boardingInputs.length).toBeGreaterThanOrEqual(1);

                await alice.wallet.settle({
                    inputs: boardingInputs,
                    outputs: [
                        {
                            address: aliceOffchainAddress!,
                            amount: BigInt(100_000),
                        },
                    ],
                });

                // give some time for the server to be swept
                await new Promise((resolve) => setTimeout(resolve, 10000));

                const vtxos = await alice.wallet.getVtxos({
                    withRecoverable: false,
                });
                expect(vtxos).toHaveLength(1);
                const vtxo = vtxos[0];
                expect(vtxo.txid).toBeDefined();
                expect(vtxo.isPreconfirmed).toBe(false);
                expect(vtxo.isSwept).toBe(false);

                // generate 25 blocks to make the vtxo swept (expiry set to 20 blocks)
                execCommand(`node regtest/regtest.mjs mine 25`);

                // wait until indexer reflects the swept instead of sleeping.
                await waitFor(async () => {
                    const v = await alice.wallet.getVtxos({
                        withRecoverable: true,
                    });
                    return v.some((c) => c.txid === vtxo.txid && c.isSwept);
                });

                // get vtxos including the recoverable ones
                const vtxosAfterSweep = await alice.wallet.getVtxos({
                    withRecoverable: true,
                });

                // assert
                expect(vtxosAfterSweep).toHaveLength(1);
                const vtxoAfterSweep = vtxosAfterSweep[0];
                expect(vtxoAfterSweep.txid).toBe(vtxo.txid);
                expect(vtxoAfterSweep.isSwept).toBe(true);
                expect(vtxoAfterSweep.spentBy).toBe("");

                const settleTxid = await alice.wallet.settle({
                    inputs: [vtxoAfterSweep],
                    outputs: [
                        {
                            address: aliceOffchainAddress!,
                            amount: BigInt(100_000),
                        },
                    ],
                });

                expect(settleTxid).toBeDefined();
            });

            it("should be notified of offchain incoming funds", { timeout: 10000 }, async () => {
                const alice = await factory();
                const aliceAddress = await alice.wallet.getAddress();
                expect(aliceAddress).toBeDefined();

                let notified = false;
                const fundAmount = 10000;

                // set up the notification
                alice.wallet.notifyIncomingFunds((notification) => {
                    const now = new Date();
                    expect(notification.type).toBe("vtxo");
                    let newVtxos: VirtualCoin[] = [];
                    if (notification.type === "vtxo") {
                        newVtxos = notification.newVtxos;
                    }
                    expect(newVtxos).toHaveLength(1);
                    expect(newVtxos[0].spentBy).toBeFalsy();
                    expect(newVtxos[0].value).toBe(fundAmount);
                    expect(newVtxos[0].isPreconfirmed).toBe(true);
                    const age = now.getTime() - newVtxos[0].createdAt.getTime();
                    expect(age).toBeLessThanOrEqual(4000);
                    notified = true;
                });

                // wait for the notification to be set up
                await new Promise((resolve) => setTimeout(resolve, 1000));

                // fund the offchain address using faucet
                faucetOffchain(aliceAddress!, fundAmount);

                // wait for the transaction to be processed
                await new Promise((resolve) => setTimeout(resolve, 6000));
                expect(notified).toBeTruthy();
            });

            it("should be notified of onchain incoming funds", { timeout: 60000 }, async () => {
                const alice = await factory();
                const aliceBoardingAddress = await alice.wallet.getBoardingAddress();
                expect(aliceBoardingAddress).toBeDefined();

                let notified = false;
                const fundAmount = 10000;

                // set up the notification
                alice.wallet.notifyIncomingFunds((notification) => {
                    const now = new Date();
                    expect(notification.type).toBe("utxo");
                    let utxos: Coin[] = [];
                    if (notification.type == "utxo") {
                        utxos = notification.coins;
                    }
                    expect(utxos).toHaveLength(1);
                    expect(utxos[0].value).toBe(fundAmount);
                    expect(utxos[0].status.confirmed).toBeTruthy();
                    expect(utxos[0].status.block_time).toBeDefined();
                    const age = now.getTime() - utxos[0].status.block_time! * 1000;
                    expect(age).toBeLessThanOrEqual(10000);
                    notified = true;
                });

                // wait for the notification to be set up
                await new Promise((resolve) => setTimeout(resolve, 1000));

                // fund the onchain address using faucet
                faucetOnchain(aliceBoardingAddress!, fundAmount);

                // wait for the transaction to be processed
                await new Promise((resolve) => setTimeout(resolve, 10000));

                expect(notified).toBeTruthy();
            });

            it("should wait for offchain incoming funds", { timeout: 6000 }, async () => {
                const alice = await factory();
                const aliceAddress = await alice.wallet.getAddress();
                expect(aliceAddress).toBeDefined();

                const now = new Date();
                const fundAmount = 10000;

                // faucet in a few moments
                setTimeout(() => faucetOffchain(aliceAddress!, fundAmount), 1000);

                // wait for coins to arrive
                const notification = await waitForIncomingFunds(alice.wallet);
                let newVtxos: VirtualCoin[] = [];
                if (notification.type === "vtxo") {
                    newVtxos = notification.newVtxos;
                }

                // assert
                expect(newVtxos).toHaveLength(1);
                expect(newVtxos[0].spentBy).toBeFalsy();
                expect(newVtxos[0].value).toBe(fundAmount);
                expect(newVtxos[0].isPreconfirmed).toBe(true);
                const age = now.getTime() - newVtxos[0].createdAt.getTime();
                expect(age).toBeLessThanOrEqual(4000);
            });

            it("should wait for onchain incoming funds", { timeout: 60000 }, async () => {
                const alice = await factory();
                const aliceBoardingAddress = await alice.wallet.getBoardingAddress();
                expect(aliceBoardingAddress).toBeDefined();

                const now = new Date();
                const fundAmount = 10000;

                // faucet in a few moments
                setTimeout(() => faucetOnchain(aliceBoardingAddress!, fundAmount), 1000);

                // wait for coins to arrive
                const notification = await waitForIncomingFunds(alice.wallet);
                let utxos: Coin[] = [];
                if (notification.type === "utxo") {
                    utxos = notification.coins;
                }

                // assert
                expect(utxos).toHaveLength(1);
                expect(utxos[0].value).toBe(fundAmount);
                expect(utxos[0].status.block_time).toBeDefined();
                const age = now.getTime() - utxos[0].status.block_time! * 1000;
                expect(age).toBeLessThanOrEqual(10000);
            });

            it("should send subdust amount", { timeout: 60000 }, async () => {
                const alice = await factory();
                const bob = await factory();

                const aliceOffchainAddress = await alice.wallet.getAddress();
                const bobOffchainAddress = await bob.wallet.getAddress();

                const fundAmount = 10_000;
                execCommand(
                    `${arkdExec} ark send --to ${aliceOffchainAddress} --amount ${fundAmount} --password secret`,
                );

                await new Promise((resolve) => setTimeout(resolve, 1000));

                // alice should send offchain tx with subdust output
                await alice.wallet.send({
                    address: bobOffchainAddress!,
                    amount: 1,
                });

                await new Promise((resolve) => setTimeout(resolve, 1000));

                // bob should have 1 sat in offchain balance
                const bobBalance = await bob.wallet.getBalance();
                expect(bobBalance.total).toBe(1);

                // bob shouldn't be able to send offchain tx with subdust output
                await expect(
                    bob.wallet.send({
                        address: bobOffchainAddress!,
                        amount: 1,
                    }),
                ).rejects.toThrow("Insufficient funds");

                // bob shouldn't be able to settle cause the total amount is less than the dust amount
                await expect(bob.wallet.settle()).rejects.toThrow();

                await alice.wallet.send({
                    address: bobOffchainAddress!,
                    amount: fundAmount - 1,
                });

                await new Promise((resolve) => setTimeout(resolve, 1000));

                // now bob should be able to settle
                await bob.wallet.settle();
            });

            it("should parse ark errors", { timeout: 60000 }, async () => {
                const provider = new RestOperatorProvider("http://localhost:7070");
                try {
                    await provider.submitTx("invalid", ["invalid"]);
                } catch (error: any) {
                    expect(error).toBeDefined();
                    expect(error).toBeInstanceOf(ArkError);
                    expect(error.message).toContain("INVALID_ARK_PSBT (1)");
                    expect(error.code).toBe(1);
                    expect(error.name).toBe("INVALID_ARK_PSBT");
                    expect(error.metadata).toStrictEqual({ tx: "invalid" });
                }
            });

            it("should register and delete intents", { timeout: 60000 }, async () => {
                const provider = new RestOperatorProvider("http://localhost:7070");

                // Create fresh wallet instances for this test
                const alice = await factory();
                const bob = await factory();
                expect(alice).toBeDefined();
                expect(bob).toBeDefined();

                // Get addresses
                // arkd v0.9.25 rejects x-only cosigner keys; signer sessions send them compressed.
                const bobPubkey = await bob.identity.compressedPublicKey();
                const aliceAddress = await alice.wallet.getAddress();
                const bobAddress = await bob.wallet.getAddress();
                expect(aliceAddress).toBeDefined();
                expect(bobAddress).toBeDefined();
                expect(bobPubkey).toBeDefined();

                const fundAmount = 10000;
                execCommand(
                    `${arkdExec} ark send --to ${aliceAddress} --amount ${fundAmount} --password secret`,
                );
                await new Promise((resolve) => setTimeout(resolve, 1000));

                // Check virtual coins after funding
                const virtualCoins = await alice.wallet.getVtxos();
                expect(virtualCoins).toHaveLength(1);
                const vtxo = virtualCoins[0];
                expect(vtxo.txid).toBeDefined();

                const cosignerPubkeys = [hex.encode(bobPubkey)];
                const onchainOutputsIndexes: number[] = [];
                const outputs = [
                    {
                        script: ArkAddress.decode(bobAddress).pkScript,
                        amount: BigInt(5000),
                    },
                ];

                const intent = await alice.wallet.makeRegisterIntentSignature(
                    virtualCoins,
                    outputs,
                    onchainOutputsIndexes,
                    cosignerPubkeys,
                );

                const deleteIntent = await alice.wallet.makeDeleteIntentSignature(virtualCoins);

                // register intent
                const registerResponse = await provider.registerIntent(intent);
                expect(registerResponse).toBeDefined();

                // should fail to register the same intent again
                try {
                    await provider.registerIntent(intent);
                } catch (error: any) {
                    expect(error).toBeDefined();
                    expect(error).toBeInstanceOf(ArkError);
                    expect(error.message).toContain("INTERNAL_ERROR (0)");
                    expect(error.message).toContain("already registered by another intent");
                    expect(error.code).toBe(0);
                    expect(error.name).toBe("INTERNAL_ERROR");
                }

                // delete intent
                await provider.deleteIntent(deleteIntent);
            });

            it("should finalize pending transactions", { timeout: 60000 }, async () => {
                const alice = await factory();
                const aliceOffchainAddress = await alice.wallet.getAddress();
                expect(aliceOffchainAddress).toBeDefined();

                const fundAmount = 21000; // 0.00021 BTC
                faucetOffchain(aliceOffchainAddress!, fundAmount);
                await new Promise((resolve) => setTimeout(resolve, 1000));

                const vtxos = await alice.wallet.getVtxos();
                expect(vtxos.length).toBeGreaterThan(0);
                const vtxo = vtxos[0];

                // should be empty initially
                const { finalized, pending } = await alice.wallet.finalizePendingTxs();
                expect(finalized).toHaveLength(0);
                expect(pending).toHaveLength(0);

                const arkProvider = new RestOperatorProvider("http://localhost:7070");
                const serverInfo = await arkProvider.getInfo();
                const checkpointTapscript = CSVMultisigTapscript.decode(
                    hex.decode(serverInfo.checkpointTapscript),
                );

                // build an offchain transaction manually
                const { arkTx, checkpoints } = buildOffchainTx(
                    [
                        {
                            ...vtxo,
                            tapLeafScript: vtxo.forfeitTapLeafScript,
                        },
                    ],
                    [
                        {
                            script: alice.wallet.offchainTapscript.pkScript,
                            amount: BigInt(fundAmount),
                        },
                    ],
                    checkpointTapscript,
                );

                const signedArkTx = await alice.identity.sign(arkTx);

                // submit the transaction (but don't finalize it yet - this creates a pending tx)
                const { arkTxid } = await arkProvider.submitTx(
                    base64.encode(signedArkTx.toPSBT()),
                    checkpoints.map((c) => base64.encode(c.toPSBT())),
                );
                expect(arkTxid).toBeDefined();

                await new Promise((resolve) => setTimeout(resolve, 1000));

                let incomingFunds: VirtualCoin[] = [];
                let incomingErr: Error | null = null;
                const incomingFundsPromise = (async () => {
                    try {
                        const result = await waitForIncomingFunds(alice.wallet);
                        if (result.type === "vtxo") {
                            incomingFunds = result.newVtxos;
                        }
                    } catch (err) {
                        incomingErr = err as Error;
                    }
                })();

                // Set the pending tx flag (normally set by buildAndSubmitOffchainTx)
                // so finalizePendingTxs doesn't early-exit.
                await alice.wallet.walletRepository.saveWalletState({
                    settings: { hasPendingTx: true },
                });

                const res = await alice.wallet.finalizePendingTxs();
                expect(res.finalized).toHaveLength(1);
                expect(res.finalized[0]).toBe(arkTxid);
                expect(res.pending).toHaveLength(1);
                expect(res.pending[0]).toBe(arkTxid);

                await incomingFundsPromise;

                expect(incomingErr).toBeNull();
                expect(incomingFunds).toHaveLength(1);
                expect(incomingFunds[0].txid).toBe(arkTxid);
            });

            it("Ramps should handle fees", { timeout: 60000 }, async () => {
                const alice = await factory();

                const boardingAddress = await alice.wallet.getBoardingAddress();

                // faucet 100_000 sats
                execCommand(`node regtest/regtest.mjs faucet ${boardingAddress} 0.001 --confirm`);

                await waitFor(async () => {
                    const coins = await alice.wallet.getBoardingUtxos();
                    return coins.length > 0 && coins.every((coin) => coin.status.confirmed);
                });

                try {
                    setFees({ onchainInput: "1000.0" });

                    const { fees } = await alice.wallet.arkProvider.getInfo();

                    expect(fees.intentFee.onchainInput).toBe("1000.0");

                    const settleTxid = await new Ramps(alice.wallet).onboard(fees);
                    expect(settleTxid).toBeDefined();

                    await waitFor(async () => (await alice.wallet.getVtxos()).length > 0);

                    const vtxos = await alice.wallet.getVtxos();
                    expect(vtxos).toHaveLength(1);
                    const vtxo = vtxos[0];
                    expect(vtxo.value).toBe(100000 - 1000);
                } finally {
                    clearFees();
                }
            });
        });
    }
});

describe("Delegate", () => {
    beforeEach(beforeEachFaucet, 20000);

    it("should delegate renewal of vtxos", { timeout: 60000 }, async () => {
        const alice = await createTestArkWalletWithDelegate();
        const boardingAddress = await alice.wallet.getBoardingAddress();
        execCommand(`node regtest/regtest.mjs faucet ${boardingAddress} 0.001 --confirm`);
        await new Promise((resolve) => setTimeout(resolve, 5000));

        await alice.wallet.settle();

        await waitFor(async () => (await alice.wallet.getVtxos()).length > 0);

        let vtxos = await alice.wallet.getVtxos();
        expect(vtxos).toHaveLength(1);
        const vtxoBeforeDelegate = vtxos[0];
        expect(vtxoBeforeDelegate.txid).toBeDefined();

        const delegateManager = await alice.wallet.getDelegateManager();
        await delegateManager?.delegate(
            // `delegate` takes ContractVtxo; the wallet's own read does not carry
            // `contractScript`, so name it the way the worker handler does.
            [{ ...vtxoBeforeDelegate, contractScript: vtxoBeforeDelegate.script }],
            await alice.wallet.getAddress(),
            new Date(Date.now() + 1000),
        );

        // wait for the delegate to be completed
        await new Promise((resolve) => setTimeout(resolve, 20_000));

        vtxos = await alice.wallet.getVtxos();
        expect(vtxos).toHaveLength(1);

        const vtxoAfterDelegate = vtxos[0];
        expect(vtxoAfterDelegate.txid).not.toBe(vtxoBeforeDelegate.txid);
        expect(vtxoAfterDelegate.value).toBe(vtxoBeforeDelegate.value);
    });
});

describe("Delegate Lifecycle", () => {
    beforeEach(beforeEachFaucet, 20000);

    it("should track and spend VTXOs across delegate add/remove ", {
        timeout: 120000,
    }, async () => {
        const walletRepository = new InMemoryWalletRepository();
        const contractRepository = new InMemoryContractRepository();
        const identity = createTestIdentity();

        const onchainProvider = new EsploraProvider("http://localhost:3000/api", {
            forcePolling: true,
            pollingInterval: 2000,
        });

        // Phase 1 — No delegate
        const wallet1 = await Wallet.create({
            identity,
            arkProvider: new RestOperatorProvider("http://localhost:7070"),
            onchainProvider,
            storage: { walletRepository, contractRepository },
            settlementConfig: false,
        });

        const addressA = await wallet1.getAddress();
        await wallet1.getContractManager();

        faucetOffchain(addressA, 10_000);
        await waitFor(async () => (await wallet1.getVtxos()).length > 0);

        const balance1 = await wallet1.getBalance();
        expect(balance1.total).toBeGreaterThanOrEqual(10_000);

        // Phase 2 — Add delegate
        const wallet2 = await Wallet.create({
            identity,
            arkProvider: new RestOperatorProvider("http://localhost:7070"),
            onchainProvider,
            storage: { walletRepository, contractRepository },
            delegateProvider: new RestDelegateProvider("http://localhost:7012"),
            settlementConfig: false,
        });

        const addressB = await wallet2.getAddress();
        expect(addressB).not.toBe(addressA);

        const manager2 = await wallet2.getContractManager();

        // Both contracts should be registered (default from phase 1 + delegate)
        const contracts2 = await manager2.getContracts({
            type: ["default", "delegate"],
        });
        expect(contracts2).toHaveLength(2);

        faucetOffchain(addressB, 10_000);
        await waitFor(async () => (await wallet2.getVtxos()).length >= 2);

        // VTXOs from both addresses should be visible
        const vtxos2 = await wallet2.getVtxos();
        expect(vtxos2.length).toBeGreaterThanOrEqual(2);

        // Create a bob wallet to receive funds
        const bob = await createTestArkWallet();
        const bobAddress = await bob.wallet.getAddress();

        // Capture delegate VTXOs before sending
        const contractsBefore = await manager2.getContractsWithVtxos({
            type: ["delegate"],
        });
        expect(contractsBefore).toHaveLength(1);
        const delegateVtxosBefore = contractsBefore[0].vtxos;
        expect(delegateVtxosBefore.length).toBeGreaterThan(0);

        // Sum all individual VTXO values to find the max single VTXO
        const allVtxos2 = await wallet2.getVtxos();
        const maxSingleVtxo = Math.max(...allVtxos2.map((v) => v.value));

        // Send more than any single VTXO so both pools must be consumed
        const sendAmount = maxSingleVtxo + 1_000;
        const txid2 = await wallet2.send({
            address: bobAddress,
            amount: sendAmount,
        });
        expect(txid2).toBeDefined();

        // Verify delegate VTXOs were spent
        // arkd commits the spend to its indexer after FinalizeTx returns.
        let spentDelegateOutpoints: typeof delegateVtxosBefore = [];
        await waitFor(async () => {
            const contractsAfter = await manager2.getContractsWithVtxos({
                type: ["delegate"],
            });
            const delegateVtxosAfter = contractsAfter[0].vtxos.filter((v) => !v.isSpent);
            spentDelegateOutpoints = delegateVtxosBefore.filter(
                (before) =>
                    !delegateVtxosAfter.some(
                        (after) => after.txid === before.txid && after.vout === before.vout,
                    ),
            );
            return spentDelegateOutpoints.length > 0;
        });
        expect(spentDelegateOutpoints.length).toBeGreaterThan(0);

        // Phase 3 — Remove delegate
        const wallet3 = await Wallet.create({
            identity,
            arkProvider: new RestOperatorProvider("http://localhost:7070"),
            onchainProvider,
            storage: { walletRepository, contractRepository },
            settlementConfig: false,
        });

        const manager3 = await wallet3.getContractManager();

        // Both contracts still persisted
        const contracts3 = await manager3.getContracts();
        expect(contracts3.length).toBeGreaterThanOrEqual(2);

        const unspentOf = async (type: "default" | "delegate") => {
            const contracts = await manager3.getContractsWithVtxos({ type: [type] });
            expect(contracts).toHaveLength(1);
            return contracts[0].vtxos.filter((v) => !v.isSpent);
        };

        // Phase 2's change alone satisfies `getVtxos().length >= 2`, so each faucet must
        // wait on its own contract: an incomplete or spent-inclusive baseline cannot fail.
        const defaultUnspentBefore = (await unspentOf("default")).length;
        const delegateUnspentBefore = (await unspentOf("delegate")).length;

        faucetOffchain(addressA, 10_000);
        await waitFor(async () => (await unspentOf("default")).length > defaultUnspentBefore);

        faucetOffchain(addressB, 10_000);
        await waitFor(async () => (await unspentOf("delegate")).length > delegateUnspentBefore);

        const vtxos3 = await wallet3.getVtxos();
        expect(vtxos3.length).toBeGreaterThanOrEqual(2);

        const delegateVtxos3Before = await unspentOf("delegate");
        expect(delegateVtxos3Before.length).toBeGreaterThan(0);

        // Send more than any single VTXO so delegate pool must be consumed
        const allVtxos3 = await wallet3.getVtxos();
        const maxSingleVtxo3 = Math.max(...allVtxos3.map((v) => v.value));
        const sendAmount3 = maxSingleVtxo3 + 1_000;

        // Spending still works — delegate VTXOs use forfeit path (Alice + Server)
        const txid3 = await wallet3.send({
            address: bobAddress,
            amount: sendAmount3,
        });
        expect(txid3).toBeDefined();

        // Verify delegate VTXOs were consumed via forfeit path
        let spentDelegate3: typeof delegateVtxos3Before = [];
        await waitFor(async () => {
            const delegateVtxos3After = await unspentOf("delegate");
            spentDelegate3 = delegateVtxos3Before.filter(
                (before) =>
                    !delegateVtxos3After.some(
                        (after) => after.txid === before.txid && after.vout === before.vout,
                    ),
            );
            return spentDelegate3.length > 0;
        });
        expect(spentDelegate3.length).toBeGreaterThan(0);
    });
});

describe("Cross-contract spending", () => {
    beforeEach(beforeEachFaucet, 20000);

    it("should spend VTXOs from both default and delegate contracts in a single send", {
        timeout: 120000,
    }, async () => {
        const walletRepository = new InMemoryWalletRepository();
        const contractRepository = new InMemoryContractRepository();
        const identity = createTestIdentity();

        const onchainProvider = new EsploraProvider("http://localhost:3000/api", {
            forcePolling: true,
            pollingInterval: 2000,
        });

        // Step 1 — No delegate: receive 1000 to default address
        const wallet1 = await Wallet.create({
            identity,
            arkProvider: new RestOperatorProvider("http://localhost:7070"),
            onchainProvider,
            storage: { walletRepository, contractRepository },
            settlementConfig: false,
        });

        const defaultAddress = await wallet1.getAddress();
        await wallet1.getContractManager();

        faucetOffchain(defaultAddress, 1_000);
        await waitFor(async () => (await wallet1.getVtxos()).length > 0);

        const balance1 = await wallet1.getBalance();
        expect(balance1.total).toBeGreaterThanOrEqual(1_000);

        // Step 2 — Enable delegate: receive 1000 to delegate address
        const wallet2 = await Wallet.create({
            identity,
            arkProvider: new RestOperatorProvider("http://localhost:7070"),
            onchainProvider,
            storage: { walletRepository, contractRepository },
            delegateProvider: new RestDelegateProvider("http://localhost:7012"),
            settlementConfig: false,
        });

        const delegateAddress = await wallet2.getAddress();
        expect(delegateAddress).not.toBe(defaultAddress);

        const manager = await wallet2.getContractManager();

        // Both contracts registered (default from step 1 + delegate)
        const contracts = await manager.getContracts({
            type: ["default", "delegate"],
        });
        expect(contracts).toHaveLength(2);

        faucetOffchain(delegateAddress, 1_000);
        await waitFor(async () => (await wallet2.getVtxos()).length >= 2);

        // Wallet should see VTXOs from both contracts
        const allVtxos = await wallet2.getVtxos();
        expect(allVtxos).toHaveLength(2);
        const totalBalance = allVtxos.reduce((sum, v) => sum + v.value, 0);
        // Each VTXO ≈ 1000 (delegate VTXO may be slightly less due to fee)
        expect(totalBalance).toBeGreaterThanOrEqual(1_500);

        // Snapshot delegate VTXOs before sending
        const contractsBefore = await manager.getContractsWithVtxos({
            type: ["delegate"],
        });
        const delegateVtxosBefore = contractsBefore[0].vtxos;
        expect(delegateVtxosBefore.length).toBeGreaterThan(0);

        // Step 3 — Spend 1500: exceeds any single VTXO, forces both pools
        const bob = await createTestArkWallet();
        const bobAddress = await bob.wallet.getAddress();

        const maxSingleVtxo = Math.max(...allVtxos.map((v) => v.value));
        // Send more than any single VTXO can cover
        const sendAmount = maxSingleVtxo + 100;

        const txid = await wallet2.send({
            address: bobAddress,
            amount: sendAmount,
        });
        expect(txid).toBeDefined();

        // Verify delegate VTXOs were consumed. arkd commits the spend to its
        // indexer after FinalizeTx returns, so a single read can predate it.
        let spentDelegateVtxos: typeof delegateVtxosBefore = [];
        await waitFor(async () => {
            const contractsAfter = await manager.getContractsWithVtxos({
                type: ["delegate"],
            });
            const delegateVtxosAfterUnspent = contractsAfter[0].vtxos.filter((v) => !v.isSpent);
            spentDelegateVtxos = delegateVtxosBefore.filter(
                (before) =>
                    !delegateVtxosAfterUnspent.some(
                        (after) => after.txid === before.txid && after.vout === before.vout,
                    ),
            );
            return spentDelegateVtxos.length > 0;
        });
        expect(spentDelegateVtxos.length).toBeGreaterThan(0);

        // Step 4 — Verify change landed on the delegate address
        // Named outpoint: "some VTXO is unspent" is already true pre-send.
        await waitFor(async () => {
            const delegateNow = await manager.getContractsWithVtxos({
                type: ["delegate"],
            });
            return delegateNow[0].vtxos.some((v) => v.txid === txid && !v.isSpent);
        });

        const vtxosAfter = await wallet2.getVtxos();
        const changeVtxos = vtxosAfter.filter((v) => !v.isSpent);
        // Change should exist (totalBalance - sendAmount > 0)
        expect(changeVtxos.length).toBeGreaterThan(0);

        // The change VTXO should be on the delegate contract
        // (the current address since delegate is active)
        const delegateContractAfter = await manager.getContractsWithVtxos({
            type: ["delegate"],
        });
        const delegateUnspentAfter = delegateContractAfter[0].vtxos.filter((v) => !v.isSpent);
        // At least one unspent VTXO on delegate = the change output
        expect(delegateUnspentAfter.length).toBeGreaterThan(0);
    });

    it("should spend VTXOs from both default and delegate contracts in a single send, funded after delegation", {
        timeout: 120000,
    }, async () => {
        const walletRepository = new InMemoryWalletRepository();
        const contractRepository = new InMemoryContractRepository();
        const identity = createTestIdentity();

        const onchainProvider = new EsploraProvider("http://localhost:3000/api", {
            forcePolling: true,
            pollingInterval: 2000,
        });

        // Step 1 — No delegate: receive 1000 to default address
        const wallet1 = await Wallet.create({
            identity,
            arkProvider: new RestOperatorProvider("http://localhost:7070"),
            onchainProvider,
            storage: { walletRepository, contractRepository },
            settlementConfig: false,
        });

        const defaultAddress = await wallet1.getAddress();
        await wallet1.getContractManager();

        // Step 2 — Enable delegate: receive 1000 to delegate address
        const wallet2 = await Wallet.create({
            identity,
            arkProvider: new RestOperatorProvider("http://localhost:7070"),
            onchainProvider,
            storage: { walletRepository, contractRepository },
            delegateProvider: new RestDelegateProvider("http://localhost:7012"),
            settlementConfig: false,
        });

        faucetOffchain(defaultAddress, 1_000);
        await waitFor(async () => (await wallet1.getVtxos()).length > 0);

        const balance1 = await wallet1.getBalance();
        expect(balance1.total).toBeGreaterThanOrEqual(1_000);

        const delegateAddress = await wallet2.getAddress();
        expect(delegateAddress).not.toBe(defaultAddress);

        const manager = await wallet2.getContractManager();

        // Both contracts registered (default from step 1 + delegate)
        const contracts = await manager.getContracts({
            type: ["default", "delegate"],
        });
        expect(contracts).toHaveLength(2);

        faucetOffchain(delegateAddress, 1_000);
        await waitFor(async () => (await wallet2.getVtxos()).length >= 2);

        // Wallet should see VTXOs from both contracts
        const allVtxos = await wallet2.getVtxos();
        expect(allVtxos).toHaveLength(2);
        const totalBalance = allVtxos.reduce((sum, v) => sum + v.value, 0);
        // Each VTXO ≈ 1000 (delegate VTXO may be slightly less due to fee)
        expect(totalBalance).toBeGreaterThanOrEqual(1_500);

        // Snapshot delegate VTXOs before sending
        const contractsBefore = await manager.getContractsWithVtxos({
            type: ["delegate"],
        });
        const delegateVtxosBefore = contractsBefore[0].vtxos;
        expect(delegateVtxosBefore.length).toBeGreaterThan(0);

        // Step 3 — Spend 1500: exceeds any single VTXO, forces both pools
        const bob = await createTestArkWallet();
        const bobAddress = await bob.wallet.getAddress();

        const maxSingleVtxo = Math.max(...allVtxos.map((v) => v.value));
        // Send more than any single VTXO can cover
        const sendAmount = maxSingleVtxo + 100;

        const txid = await wallet2.send({
            address: bobAddress,
            amount: sendAmount,
        });
        expect(txid).toBeDefined();

        // Verify delegate VTXOs were consumed
        let spentDelegateVtxos: typeof delegateVtxosBefore = [];
        await waitFor(async () => {
            const contractsAfter = await manager.getContractsWithVtxos({
                type: ["delegate"],
            });
            const delegateVtxosAfterUnspent = contractsAfter[0].vtxos.filter((v) => !v.isSpent);
            spentDelegateVtxos = delegateVtxosBefore.filter(
                (before) =>
                    !delegateVtxosAfterUnspent.some(
                        (after) => after.txid === before.txid && after.vout === before.vout,
                    ),
            );
            return spentDelegateVtxos.length > 0;
        });
        expect(spentDelegateVtxos.length).toBeGreaterThan(0);

        // Step 4 — Verify change landed on the delegate address
        await waitFor(async () => {
            const delegateNow = await manager.getContractsWithVtxos({
                type: ["delegate"],
            });
            return delegateNow[0].vtxos.some((v) => v.txid === txid && !v.isSpent);
        });

        const vtxosAfter = await wallet2.getVtxos();
        const changeVtxos = vtxosAfter.filter((v) => !v.isSpent);
        // Change should exist (totalBalance - sendAmount > 0)
        expect(changeVtxos.length).toBeGreaterThan(0);

        // The change VTXO should be on the delegate contract
        // (the current address since delegate is active)
        const delegateContractAfter = await manager.getContractsWithVtxos({
            type: ["delegate"],
        });
        const delegateUnspentAfter = delegateContractAfter[0].vtxos.filter((v) => !v.isSpent);
        // At least one unspent VTXO on delegate = the change output
        expect(delegateUnspentAfter.length).toBeGreaterThan(0);
    });
});
