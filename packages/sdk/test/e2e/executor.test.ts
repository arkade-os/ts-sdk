import { beforeAll, describe, expect, it } from "vitest";
import { base64, hex } from "@scure/base";
import { generateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { hash160 } from "@scure/btc-signer/utils.js";
import {
    assertClaimDelegation,
    ConditionWitness,
    EsploraProvider,
    getArkPsbtFields,
    InMemoryContractRepository,
    InMemoryWalletRepository,
    MnemonicIdentity,
    RestArkProvider,
    REGTEST_EMULATOR_PUBKEY,
    RestExecutorProvider,
    RestIndexerProvider,
    sealTemplateSecret,
    SingleKey,
    Transaction,
    UNIFIED_CLAIM_TEMPLATE_ID,
    UNIFIED_ONCHAIN_CLAIM_TEMPLATE_ID,
    UnifiedClaimDelegationError,
    unifiedClaimDelegation,
    UnifiedHTLC,
    type ExecutorInfo,
    type Identity,
    Wallet,
    timelockToSequence,
    watchExecutorContracts,
    type ExecutorWatchRegistration,
} from "../../src";
import { ArkAddress } from "../../src/script/address";
import { networks } from "../../src/networks";
import { ESPLORA_API_URL, faucetOnchain, mineBlocks, waitFor } from "./utils";
import { ownAddress } from "../helpers/ownAddress";

// The Executor of the sdk-executor stack (arkade-regtest `executor` profile), which seeds and
// trusts its default templates at startup.
const EXECUTOR_URL = process.env.EXECUTOR_URL ?? "http://localhost:7280";
const ESPLORA_URL = process.env.ESPLORA_URL ?? ESPLORA_API_URL;
const options = { renewalWindow: 256, maxFee: 100 };
// the renewal delegation's own window: the daemon's opens 256 s before the wallet's fallback
const renewalOptions = { renewalWindow: 512, maxFee: 100 };

const reachable = await fetch(`${EXECUTOR_URL}/v1/info`)
    .then((r) => r.ok)
    .catch(() => false);
if (!reachable) {
    // the sdk-executor stack runs one: only a local run may skip
    if (process.env.CI) throw new Error(`no Executor at ${EXECUTOR_URL}`);
    console.warn(`Executor e2e skipped: no Executor at ${EXECUTOR_URL}`);
}

const createWallet = (
    identity: Identity = SingleKey.fromRandomBytes(),
    extra: { walletMode?: "hd" } = {},
) =>
    Wallet.create({
        identity,
        ...extra,
        arkProvider: new RestArkProvider("http://localhost:7070"),
        onchainProvider: new EsploraProvider(ESPLORA_URL, {
            forcePolling: true,
            pollingInterval: 2000,
        }),
        storage: {
            walletRepository: new InMemoryWalletRepository(),
            contractRepository: new InMemoryContractRepository(),
        },
        settlementConfig: false,
        // the Executor stack's arkd runs short regtest delays
        minBatchExpirySeconds: 1n,
        executorProvider: new RestExecutorProvider(EXECUTOR_URL),
    });

// The steps share one wallet and run in order: each starts from the previous one's coins.
describe.skipIf(!reachable).sequential("Executor non-interactive boarding", () => {
    let identity: SingleKey;
    let alice: Wallet;
    let watch: ExecutorWatchRegistration;
    let renewalScript = "";

    const atRenewal = async () =>
        (await alice.getVtxos()).filter((v) => v.script === renewalScript && !v.isSpent);

    beforeAll(async () => {
        identity = SingleKey.fromRandomBytes();
        alice = await createWallet(identity);
    }, 60_000);

    it("registers a boarding watch at the address the daemon derives", {
        timeout: 60_000,
    }, async () => {
        const manager = (await alice.getExecutorManager())!;
        await manager.defaultTemplates();
        const own = await alice.getAddress();
        watch = await manager.registerBoarding(options);

        const daemon = new RestExecutorProvider(EXECUTOR_URL);
        expect((await daemon.getDelegation(watch.address)).delegation.inputs[0].address).toBe(
            watch.address,
        );
        expect(watch.delegation?.status).toBe("active");
        expect(watch.keys.emulatorPubkey).toBeUndefined();
        expect(await alice.getBoardingAddress()).toBe(watch.address);
        // boarding only: receives stay at the wallet's own address
        expect(await alice.getAddress()).toBe(own);
        // registering again returns the same watch, from the stored row
        const again = await manager.registerBoarding(options);
        expect(again.address).toBe(watch.address);
        expect(again.delegation).toBeUndefined();

        const cm = await alice.getContractManager();
        const [renewal] = (await cm.getContracts({ type: ["executor"] })).filter(
            (c) => c.params.template === "renewal",
        );
        renewalScript = renewal.script;
    });

    it("boards a deposit into the renewal contract, counted as the wallet's own", {
        timeout: 180_000,
    }, async () => {
        faucetOnchain(watch.address, 10_000);
        await waitFor(async () => (await alice.getBalance()).available === 10_000, {
            timeout: 170_000,
            interval: 2_000,
        });
        expect((await atRenewal()).map((v) => v.value)).toEqual([10_000]);
    });

    it("spends a boarded coin with a normal send", { timeout: 60_000 }, async () => {
        const bob = await createWallet();
        await alice.send({ recipients: [{ address: await bob.getAddress(), amount: 4_000 }] });
        await waitFor(async () => (await bob.getBalance()).available === 4_000, {
            timeout: 50_000,
        });
        // the renewal row is local here, so the change goes to the wallet's own address
        expect(await atRenewal()).toHaveLength(0);
    });

    it("renews a boarded coin into the wallet's own address", { timeout: 240_000 }, async () => {
        faucetOnchain(watch.address, 8_000);
        await waitFor(async () => (await atRenewal()).length === 1, {
            timeout: 170_000,
            interval: 2_000,
        });
        await (await alice.getVtxoManager()).renewVtxos();
        await waitFor(async () => (await atRenewal()).length === 0, { timeout: 60_000 });
        const own = hex.encode(ArkAddress.decode(await alice.getAddress()).pkScript);
        const unspent = (await alice.getVtxos()).filter((v) => !v.isSpent);
        expect(unspent.map((v) => v.script)).toEqual([own]);
        expect((await alice.getBalance()).available).toBe(14_000);
    });

    it("finds the boarded coins from the key alone, after registering again", {
        timeout: 120_000,
    }, async () => {
        faucetOnchain(watch.address, 5_000);
        await waitFor(async () => (await atRenewal()).length === 1, {
            timeout: 110_000,
            interval: 2_000,
        });
        const restored = await createWallet(identity);
        const again = await (await restored.getExecutorManager())!.registerBoarding(options);
        expect(again.address).toBe(watch.address);
        await waitFor(async () => (await restored.getBalance()).available === 19_000, {
            timeout: 30_000,
        });
    });
});

// An HD wallet rotates its boarding key once a deposit is boarded, and each key needs a watch of
// its own: what only the daemon, arkd and the indexer can confirm is that the daemon derives the
// rotated key's address, boards there, accepts the child key's renewal and is found by restore().
describe.skipIf(!reachable).sequential("Executor boarding on an HD wallet", () => {
    const mnemonic = generateMnemonic(wordlist);
    const hd = () =>
        createWallet(MnemonicIdentity.fromMnemonic(mnemonic, { isMainnet: false }), {
            walletMode: "hd",
        });
    const daemon = new RestExecutorProvider(EXECUTOR_URL);
    let alice: Wallet;
    let first = "";
    let second = "";

    const atExecutor = async (wallet: Wallet) => {
        const cm = await wallet.getContractManager();
        const scripts = new Set(
            (await cm.getContracts({ type: ["executor"] })).map((c) => c.script),
        );
        return (await wallet.getVtxos()).filter((v) => !v.isSpent && scripts.has(v.script));
    };

    beforeAll(async () => {
        alice = await hd();
    }, 60_000);

    it("rotates to a key the daemon watches once it boards a deposit", {
        timeout: 240_000,
    }, async () => {
        first = (await (await alice.getExecutorManager())!.registerBoarding(options)).address;
        faucetOnchain(first, 10_000);
        await waitFor(async () => (await alice.getBalance()).available === 10_000, {
            timeout: 170_000,
            interval: 2_000,
        });
        // the rotation registers the new key's watch before it swaps the displayed address
        await waitFor(async () => (await alice.getBoardingAddress()) !== first, {
            timeout: 60_000,
        });
        second = await alice.getBoardingAddress();
        expect((await daemon.getDelegation(second)).delegation.inputs[0].address).toBe(second);
    });

    it("boards a deposit at the rotated address", { timeout: 180_000 }, async () => {
        faucetOnchain(second, 7_000);
        await waitFor(async () => (await alice.getBalance()).available === 17_000, {
            timeout: 170_000,
            interval: 2_000,
        });
    });

    it("finds the coins of both keys from the seed, after registering again", {
        timeout: 120_000,
    }, async () => {
        const restored = await hd();
        await (await restored.getExecutorManager())!.registerBoarding(options);
        await restored.restore();
        await waitFor(async () => (await restored.getBalance()).available === 17_000, {
            timeout: 60_000,
        });
        // each coin sits at its own key's renewal contract
        expect(new Set((await atExecutor(restored)).map((v) => v.script)).size).toBe(2);

        // renewing spends both through the keys' own descriptors
        await (await restored.getVtxoManager()).renewVtxos();
        await waitFor(async () => (await atExecutor(restored)).length === 0, { timeout: 60_000 });
        expect((await restored.getBalance()).available).toBe(17_000);
    });
});

// The Executor renews a delegated coin in place while the wallet is offline: what only the
// daemon can confirm is that it does, on its own (the template re-spends into the same
// contract), before the wallet's fallback margin opens.
describe.skipIf(!reachable).sequential("Executor renewal delegation", () => {
    let alice: Wallet;
    let renewal: ExecutorWatchRegistration;
    let renewalScript = "";

    const atRenewal = async () =>
        (await alice.getVtxos()).find((v) => v.script === renewalScript && !v.isSpent);

    beforeAll(async () => {
        alice = await createWallet();
    }, 60_000);

    it("registers a renewal watch at the address the daemon derives", {
        timeout: 60_000,
    }, async () => {
        renewal = await (await alice.getExecutorManager())!.registerRenewal(renewalOptions);
        expect(renewal.delegation?.status).toBe("active");
        const daemon = new RestExecutorProvider(EXECUTOR_URL);
        expect((await daemon.getDelegation(renewal.address)).delegation.inputs[0].address).toBe(
            renewal.address,
        );
        // the delegated contract is watched, and is the address the wallet now shows
        const cm = await alice.getContractManager();
        const [row] = (await cm.getContracts({ type: ["executor"] })).filter(
            (c) => c.params.template === "renewal",
        );
        renewalScript = row.script;
        expect(await alice.getAddress()).toBe(renewal.address);
        expect(ownAddress(alice)).not.toBe(renewal.address);
    });

    // covers every wait below: two funding waits of 170 s and the renewal wait of 600 s
    it("holds a coin at the renewal contract, which the daemon renews in place", {
        timeout: 1_000_000,
    }, async () => {
        // the wallet funds its own delegated address, so the coin is its own to watch
        faucetOnchain(await alice.getBoardingAddress(), 10_000);
        await waitFor(async () => (await alice.getBalance()).boarding.confirmed === 10_000, {
            timeout: 170_000,
            interval: 2_000,
        });
        // settle pays getAddress(), which is the renewal contract
        await alice.settle();
        await waitFor(async () => (await atRenewal()) !== undefined, {
            timeout: 170_000,
            interval: 2_000,
        });
        const held = (await atRenewal())!;
        const outpoint = `${held.txid}:${held.vout}`;
        const expiresAt = held.expiresAt!.getTime();

        // inside the delegation's window the wallet's own renewal leaves the coin alone
        await (await alice.getVtxoManager()).renewVtxos().catch(() => undefined);
        const untouched = (await atRenewal())!;
        expect(`${untouched.txid}:${untouched.vout}`).toBe(outpoint);
        expect(untouched.expiresAt!.getTime()).toBe(expiresAt);

        // the daemon's window opens 512 s before expiry: it re-spends the coin into the same
        // contract with a later expiry, well before the wallet's 256 s fallback margin
        // one read per poll: mid-renewal the old coin can read as spent before the new one lands
        await waitFor(
            async () => {
                const current = await atRenewal();
                return current !== undefined && `${current.txid}:${current.vout}` !== outpoint;
            },
            { timeout: 600_000, interval: 5_000 },
        );
        const renewed = (await atRenewal())!;
        expect(renewed.script).toBe(renewalScript);
        expect(renewed.expiresAt!.getTime()).toBeGreaterThan(expiresAt);
    });

    // no second wait for the daemon: the test above pins its in-place renewal
    it("keeps the change of a send at the renewal contract", { timeout: 120_000 }, async () => {
        const shown = await alice.getAddress();
        const held = (await atRenewal())!;
        const bob = await createWallet();
        // named, so an own coin expiring sooner is not spent with it and the change keeps the
        // renewed expiry, clear of the wallet's fallback margin
        await alice.send({
            recipients: [{ address: await bob.getAddress(), amount: 3_000 }],
            selectedVtxos: [held],
        });
        await waitFor(async () => (await bob.getBalance()).available === 3_000, {
            timeout: 50_000,
        });

        await waitFor(async () => {
            const change = await atRenewal();
            return change !== undefined && change.txid !== held.txid;
        });
        expect(await alice.getAddress()).toBe(shown);

        // still the daemon's to renew: the wallet's own renewal leaves it alone
        const change = (await atRenewal())!;
        expect(change.value).toBe(held.value - 3_000);
        await (await alice.getVtxoManager()).renewVtxos().catch(() => undefined);
        const untouched = (await atRenewal())!;
        expect(`${untouched.txid}:${untouched.vout}`).toBe(`${change.txid}:${change.vout}`);
    });
});

// An HD wallet shows the twin of each receive key and registers it before rotating to it: what only
// the daemon can confirm is that it derives the child key's renewal address and accepts it.
describe.skipIf(!reachable).sequential("Executor receive address on an HD wallet", () => {
    const mnemonic = generateMnemonic(wordlist);
    const daemon = new RestExecutorProvider(EXECUTOR_URL);
    let alice: Wallet;
    let first = "";

    beforeAll(async () => {
        alice = await createWallet(MnemonicIdentity.fromMnemonic(mnemonic, { isMainnet: false }), {
            walletMode: "hd",
        });
    }, 60_000);

    it("shows the identity key's twin once renewal is registered", {
        timeout: 60_000,
    }, async () => {
        const renewal = await (await alice.getExecutorManager())!.registerRenewal(renewalOptions);
        // the upkeep the poll runs, which settlementConfig: false skips: it moves boarding off the
        // receive key, so a payment here is not taken for a deposit
        await alice.refreshExecutorWatches();
        first = await alice.getAddress();
        expect(first).toBe(renewal.address);
        expect(hex.encode(alice.boardingTapscript.options.pubKey)).not.toBe(
            hex.encode(alice.offchainTapscript.options.pubKey),
        );
    });

    it("rotates to a twin the daemon derives once a payment lands at the first", {
        timeout: 240_000,
    }, async () => {
        faucetOnchain(await alice.getBoardingAddress(), 10_000);
        await waitFor(async () => (await alice.getBalance()).boarding.confirmed === 10_000, {
            timeout: 170_000,
            interval: 2_000,
        });
        await alice.settle();

        await waitFor(async () => (await alice.getAddress()) !== first, { timeout: 60_000 });
        const next = await alice.getAddress();
        expect((await daemon.getDelegation(next)).delegation.inputs[0].address).toBe(next);
        // the first twin stays watched: its coin is still the wallet's, and the daemon's to renew
        expect((await daemon.getDelegation(first)).delegation.status).toBe("active");
        expect((await alice.getBalance()).available).toBeGreaterThan(0);
    });
});

// A watch no Executor serves: made-up batch cosigner and emulator keys, so no daemon boards its deposits
// and the wallet's own hold-back and fallback can be seen.
describe.skipIf(!reachable).sequential("Executor boarding fallback", () => {
    let alice: Wallet;
    let address = "";
    let script = "";

    beforeAll(async () => {
        alice = await createWallet();
        const info = await alice.getOperatorInfo({ requireLive: true });
        const seq = (delay: bigint) =>
            Number(timelockToSequence({ value: delay, type: delay < 512n ? "blocks" : "seconds" }));
        const keys = {
            batchCosignerPubkey: hex.encode(
                await SingleKey.fromRandomBytes().compressedPublicKey(),
            ),
            operatorPubkey: info.signerPubkey,
            emulatorPubkey: hex.encode(await SingleKey.fromRandomBytes().compressedPublicKey()),
        };
        const contracts = await watchExecutorContracts(
            alice,
            keys,
            {
                ...options,
                exitDelay: seq(info.unilateralExitDelay),
                boardingExitDelay: seq(info.boardingExitDelay),
            },
            { template: "boarding", status: "active", expiresAt: 0 },
        );
        const boarding = contracts.find((c) => c.params.template === "boarding")!;
        script = boarding.script;
        address = await alice.getBoardingAddress();
    }, 60_000);

    it("shows a deposit at a live watch and leaves it to the Executor", {
        timeout: 60_000,
    }, async () => {
        // the live watch is the wallet's boarding address
        expect(address).not.toBe(alice.ownBoardingAddress());
        faucetOnchain(address, 6_000);
        await waitFor(async () => (await alice.getBalance()).boarding.confirmed === 6_000, {
            timeout: 50_000,
            interval: 2_000,
        });
        await expect(alice.settle()).rejects.toThrow("No inputs found");
    });

    it("boards the deposit itself once the watch ends", { timeout: 120_000 }, async () => {
        const cm = await alice.getContractManager();
        const [row] = await cm.getContracts({ script });
        await cm.updateContract(script, {
            metadata: { ...row.metadata, delegationStatus: "cancelled" },
        });
        expect(await alice.getBoardingAddress()).toBe(alice.ownBoardingAddress());
        await alice.settle();
        await waitFor(async () => (await alice.getBalance()).available === 6_000, {
            timeout: 60_000,
        });
        // the boarding getter lists a settle's inputs until the chain shows them spent
        await waitFor(async () => (await alice.getBalance()).boarding.total === 0, {
            timeout: 50_000,
            interval: 2_000,
        });
    });
});

describe.skipIf(!reachable)("Executor watch a standalone emulator co-signs", () => {
    it("still registers, and yields the boarding address to the operator's own contract", {
        timeout: 60_000,
    }, async () => {
        const wallet = await createWallet();
        const manager = (await wallet.getExecutorManager())!;
        const before = await manager.registerBoarding(options, {
            emulatorPubkey: REGTEST_EMULATOR_PUBKEY,
        });
        expect(before.delegation?.status).toBe("active");
        expect(await wallet.getBoardingAddress()).toBe(before.address);

        const after = await manager.registerBoarding(options);
        expect(after.delegation?.status).toBe("active");
        expect(after.address).not.toBe(before.address);
        expect(await wallet.getBoardingAddress()).toBe(after.address);
    });

    it("has its boarded coin found from the key alone, by a wallet that registers the operator's own", {
        timeout: 300_000,
    }, async () => {
        const identity = SingleKey.fromRandomBytes();
        const before = await createWallet(identity);
        const watch = await (await before.getExecutorManager())!.registerBoarding(options, {
            emulatorPubkey: REGTEST_EMULATOR_PUBKEY,
        });
        faucetOnchain(watch.address, 10_000);
        await waitFor(async () => (await before.getBalance()).available === 10_000, {
            timeout: 170_000,
            interval: 2_000,
        });

        const restored = await createWallet(identity);
        const again = await (await restored.getExecutorManager())!.registerBoarding(options);
        expect(again.address).not.toBe(watch.address);
        await restored.restore();
        await waitFor(async () => (await restored.getBalance()).available === 10_000, {
            timeout: 60_000,
        });
    });
});

// Only the daemon can confirm that its engine runs UnifiedHTLC's claim, and watches the script the
// SDK derives: the receiver does nothing after registering.
describe.skipIf(!reachable).sequential("Executor unified claim", () => {
    const AMOUNT = 12_000;
    const daemon = new RestExecutorProvider(EXECUTOR_URL);
    const indexer = new RestIndexerProvider("http://localhost:7070");
    const senderKey = SingleKey.fromRandomBytes();
    let sender: Wallet;
    let info: ExecutorInfo;

    const lockupFor = async (preimage: Uint8Array) => {
        const receiverKey = SingleKey.fromRandomBytes();
        const receiver = await createWallet(receiverKey);
        const { unilateralExitDelay } = await sender.getOperatorInfo({ requireLive: true });
        const seconds = (value: bigint) => ({ type: "seconds" as const, value });
        const programOf = async (wallet: Wallet) =>
            ArkAddress.decode(await wallet.getAddress()).vtxoTaprootKey;
        const lockup = {
            rail: "arkade" as const,
            sender: await senderKey.xOnlyPublicKey(),
            receiver: await receiverKey.xOnlyPublicKey(),
            operatorKey: hex.decode(info.operatorPubkey).subarray(1),
            preimageHash: hash160(preimage),
            refundLocktime: BigInt(Math.floor(Date.now() / 1000) + 3600),
            claimDelay: seconds(unilateralExitDelay),
            jointRefundDelay: seconds(unilateralExitDelay),
            soloRefundDelay: seconds(unilateralExitDelay + 512n),
            senderScript: await programOf(sender),
            receiverScript: await programOf(receiver),
            minClaimSat: BigInt(AMOUNT),
            claimFeeCapSat: 0n,
        };
        return { lockup, receiver };
    };

    beforeAll(async () => {
        // the Executor seeds the template at startup, under the id the SDK pins
        const templates = await daemon.listTemplates();
        expect(templates.find((t) => t.id === UNIFIED_CLAIM_TEMPLATE_ID)?.status).toBe("active");
        info = await daemon.getInfo();

        sender = await createWallet(senderKey);
        faucetOnchain(await sender.getBoardingAddress(), 30_000);
        await waitFor(async () => (await sender.getBalance()).boarding.confirmed === 30_000, {
            timeout: 100_000,
            interval: 2_000,
        });
        await sender.settle();
        await waitFor(async () => (await sender.getBalance()).available === 30_000, {
            timeout: 60_000,
        });
    }, 180_000);

    it("claims a funded lockup for the receiver, revealing the preimage", {
        timeout: 120_000,
    }, async () => {
        const preimage = crypto.getRandomValues(new Uint8Array(32));
        const { lockup, receiver } = await lockupFor(preimage);
        const claim = unifiedClaimDelegation(lockup, preimage, info);
        assertClaimDelegation(
            await daemon.registerDelegation(claim.templateId, claim.variables),
            claim.script,
        );

        const { hrp } = ArkAddress.decode(await sender.getAddress());
        const address = UnifiedHTLC.script(lockup).address(hrp, lockup.operatorKey).encode();
        await sender.send({ recipients: [{ address, amount: AMOUNT }] });
        await waitFor(async () => (await receiver.getBalance()).available === AMOUNT, {
            timeout: 60_000,
        });

        const { vtxos } = await indexer.getVtxos({ scripts: [claim.script] });
        expect(vtxos.map((v) => v.isSpent)).toEqual([true]);
        const { txs } = await indexer.getVirtualTxs([vtxos[0].spentBy!]);
        const spend = Transaction.fromPSBT(base64.decode(txs[0]));
        expect(getArkPsbtFields(spend, 0, ConditionWitness).flat().map(hex.encode)).toContain(
            hex.encode(preimage),
        );
    });

    it("derives another address from a seal of another preimage", {
        timeout: 60_000,
    }, async () => {
        const preimage = crypto.getRandomValues(new Uint8Array(32));
        const { lockup } = await lockupFor(preimage);
        const claim = unifiedClaimDelegation(lockup, preimage, info);
        const other = sealTemplateSecret(
            hex.decode(info.sealingPubkey!),
            crypto.getRandomValues(new Uint8Array(32)),
            claim.templateId,
        );
        const delegation = await daemon.registerDelegation(claim.templateId, {
            ...claim.variables,
            preimage: hex.encode(other),
        });
        expect(() => assertClaimDelegation(delegation, claim.script)).toThrow(
            UnifiedClaimDelegationError,
        );
    });
});

// The Bitcoin rail: the daemon watches the HTLC's output on chain, claims it after one
// confirmation, and arkd co-signs and broadcasts the claim.
describe.skipIf(!reachable).sequential("Executor unified onchain claim", () => {
    const AMOUNT = 20_000;
    const FEE_CAP = 1_000;
    const daemon = new RestExecutorProvider(EXECUTOR_URL);
    const esplora = async (path: string) => (await fetch(`${ESPLORA_URL}${path}`)).json();
    const seconds = (value: bigint) => ({ type: "seconds" as const, value });

    it("claims a funded HTLC to the receiver's program, revealing the preimage", {
        timeout: 180_000,
    }, async () => {
        const templates = await daemon.listTemplates();
        expect(templates.find((t) => t.id === UNIFIED_ONCHAIN_CLAIM_TEMPLATE_ID)?.status).toBe(
            "active",
        );
        const info = await daemon.getInfo();
        const preimage = crypto.getRandomValues(new Uint8Array(32));
        const receiverScript = await SingleKey.fromRandomBytes().xOnlyPublicKey();
        const lockup = {
            rail: "bitcoin" as const,
            sender: await SingleKey.fromRandomBytes().xOnlyPublicKey(),
            receiver: await SingleKey.fromRandomBytes().xOnlyPublicKey(),
            operatorKey: hex.decode(info.operatorPubkey).subarray(1),
            preimageHash: hash160(preimage),
            refundLocktime: BigInt(Math.floor(Date.now() / 1000) + 3600),
            claimDelay: seconds(2048n),
            jointRefundDelay: seconds(1024n),
            soloRefundDelay: seconds(1024n),
            minExitDelay: seconds(1024n),
            senderScript: await SingleKey.fromRandomBytes().xOnlyPublicKey(),
            receiverScript,
            minClaimSat: BigInt(AMOUNT - FEE_CAP),
            claimFeeCapSat: BigInt(FEE_CAP),
        };
        const claim = unifiedClaimDelegation(lockup, preimage, info);
        assertClaimDelegation(
            await daemon.registerDelegation(claim.templateId, claim.variables),
            claim.script,
            claim.templateId,
        );

        const htlc = UnifiedHTLC.script(lockup).onchainAddress(networks.regtest);
        faucetOnchain(htlc, AMOUNT);
        type EsploraTx = {
            txid: string;
            vin: { txid: string; witness?: string[] }[];
            vout: { scriptpubkey: string; value: number }[];
        };
        const txsAt = async () => (await esplora(`/address/${htlc}/txs`)) as EsploraTx[];
        let funding: EsploraTx | undefined;
        await waitFor(
            async () => {
                funding = (await txsAt()).find((t) =>
                    t.vout.some((o) => o.scriptpubkey === claim.script),
                );
                return funding !== undefined;
            },
            { timeout: 30_000, interval: 1_000 },
        );
        // the claim is the one transaction at the address that spends the funding
        let tx: EsploraTx | undefined;
        await waitFor(
            async () => {
                mineBlocks(1);
                tx = (await txsAt()).find((t) => t.vin.some((i) => i.txid === funding!.txid));
                return tx !== undefined;
            },
            { timeout: 120_000, interval: 3_000 },
        );
        if (!tx) throw new Error("unreachable");
        expect(tx.vin[0].witness).toContain(hex.encode(preimage));
        const payout = tx.vout.find((o) => o.scriptpubkey === `5120${hex.encode(receiverScript)}`);
        expect(payout?.value).toBeGreaterThanOrEqual(AMOUNT - FEE_CAP);
    });
});
