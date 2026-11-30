import { beforeAll, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { base64, hex } from "@scure/base";
import { hash160 } from "@scure/btc-signer/utils.js";
import {
    arkade,
    EsploraProvider,
    InMemoryContractRepository,
    InMemoryWalletRepository,
    networks,
    RestIndexerProvider,
    RestOperatorProvider,
    SingleKey,
    Transaction,
    UnifiedHTLC,
    Wallet,
    type VirtualCoin,
} from "../../src";
import {
    coreBlockCount,
    execCommand,
    faucetOnchain,
    mineBlocks,
    randomP2TR,
    waitFor,
} from "./utils";

const operatorUrl = `http://localhost:${process.env.ARKD_PORT ?? "7070"}`;
const esploraUrl = `http://localhost:${process.env.MEMPOOL_WEB_PORT ?? "3000"}/api`;
const operator = new RestOperatorProvider(operatorUrl);
const indexer = new RestIndexerProvider(operatorUrl);
const explorer = new EsploraProvider(esploraUrl);
const AMOUNT = 12_000n;
const FEE = 1_000n;

let exitDelay: bigint;
beforeAll(async () => {
    exitDelay = (await operator.getInfo()).boardingExitDelay;
    expect(exitDelay).toBeLessThan(512n);
});

it("co-signs a covenant claim on both rails with each rail's fee cap", {
    timeout: 120_000,
}, async () => {
    const ark = await lockup("arkade");
    const [vtxo] = await fundArkade(ark.contract);
    const arkClaim = () =>
        ark.contract.functions.nonInteractiveClaim({ tapscript: [ark.preimage] }).from(vtxo);

    await expect(
        arkClaim()
            .to(ark.receiverPkScript, AMOUNT - FEE)
            .change(randomP2TR())
            .send(),
    ).rejects.toMatchObject({
        name: "INVALID_ARK_PSBT",
        message: expect.stringContaining("OP_VERIFY"),
    });
    const { txid: arkTxid } = await arkClaim().to(ark.receiverPkScript, AMOUNT).send();
    expect(await vtxosAt(ark.receiverPkScript)).toContainEqual(
        expect.objectContaining({ txid: arkTxid, value: Number(AMOUNT) }),
    );

    const btc = await lockup("bitcoin");
    const utxo = await fundOnchain(btc.contract.vtxoScript.onchainAddress(networks.regtest));
    const claim = (fee: bigint) =>
        btc.contract.functions
            .nonInteractiveClaim({ tapscript: [btc.preimage] })
            .from(utxo)
            .to(btc.receiverPkScript, AMOUNT - fee)
            .onchainFee(fee)
            .sendOnchain();

    await expect(claim(FEE + 1n)).rejects.toMatchObject({
        name: "OnchainCosignRejectedError",
        arkErrorName: "INVALID_ARK_PSBT",
        serverMessage: expect.stringContaining("OP_VERIFY"),
    });
    const tx = await confirmedTransaction(await claim(FEE));
    expect(tx.getOutput(0)).toMatchObject({ script: btc.receiverPkScript, amount: AMOUNT - FEE });
});

it("co-signs a receiver-authorized Arkade refund to the pinned sender", {
    timeout: 120_000,
}, async () => {
    const ark = await lockup("arkade");
    const [vtxo] = await fundArkade(ark.contract);
    const { txid } = await ark.contract.functions
        .nonInteractiveRefund()
        .from(vtxo)
        .to(ark.senderPkScript, AMOUNT)
        .send();
    expect(await vtxosAt(ark.senderPkScript)).toContainEqual(
        expect.objectContaining({ txid, value: Number(AMOUNT) }),
    );
});

it("returns the full Bitcoin lockup to its sender before the timeout with receiver consent", {
    timeout: 120_000,
}, async () => {
    const refundHeight = coreBlockCount() + 10;
    const btc = await lockup("bitcoin", BigInt(refundHeight));
    const utxo = await fundOnchain(btc.contract.vtxoScript.onchainAddress(networks.regtest));
    const pusher = await Wallet.create({
        identity: SingleKey.fromRandomBytes(),
        arkProvider: operator,
        indexerProvider: indexer,
        onchainProvider: explorer,
        storage: {
            walletRepository: new InMemoryWalletRepository(),
            contractRepository: new InMemoryContractRepository(),
        },
        settlementConfig: false,
    });
    const pusherCoin = await fundOnchain(await pusher.getBoardingAddress(), 100_000n);
    const change = randomP2TR();
    const submit = async (payout: Uint8Array) => {
        const tx = await btc.contract.functions
            .nonInteractiveRefund()
            .from(utxo)
            .to(payout, AMOUNT)
            .onchainFee(0n)
            .buildOnchain();
        const pusherAmount = BigInt(pusherCoin.value);
        tx.addInput({
            txid: hex.decode(pusherCoin.txid),
            index: pusherCoin.vout,
            witnessUtxo: { amount: pusherAmount, script: pusher.boardingTapscript.pkScript },
        });
        tx.addOutput({ script: change, amount: pusherAmount - FEE });
        return pusher.cosignOnchainTx(await btc.receiver.sign(tx, [0]));
    };

    const cosign = vi.spyOn(operator, "cosignOnchainTx");
    try {
        await expect(submit(randomP2TR())).rejects.toMatchObject({
            name: "OnchainCosignRejectedError",
            arkErrorName: "INVALID_ARK_PSBT",
            serverMessage: expect.stringContaining("OP_EQUALVERIFY"),
        });
        expect(coreBlockCount()).toBeLessThan(refundHeight);
        const tx = await confirmedTransaction(await submit(btc.senderPkScript));
        expect(cosign).toHaveBeenCalledTimes(2);
        const unsignedByOperator = Transaction.fromPSBT(base64.decode(cosign.mock.calls[1][0]));
        expect(unsignedByOperator.getInput(0).tapScriptSig?.map(([key]) => key.pubKey)).toEqual([
            await btc.receiver.xOnlyPublicKey(),
        ]);
        expect(unsignedByOperator.getInput(1).tapScriptSig).toHaveLength(1);
        expect(tx.getOutput(0)).toMatchObject({ script: btc.senderPkScript, amount: AMOUNT });
        expect(tx.getOutput(tx.outputsLength - 1)).toMatchObject({
            script: change,
            amount: BigInt(pusherCoin.value) - FEE,
        });
    } finally {
        cosign.mockRestore();
        await pusher.dispose();
    }
});

it("accepts a joint Bitcoin refund both with the operator and after CSV without it", {
    timeout: 180_000,
}, async () => {
    const btc = await lockup("bitcoin");
    const address = btc.contract.vtxoScript.onchainAddress(networks.regtest);
    const cosign = vi.spyOn(operator, "cosignOnchainTx");
    try {
        const cooperative = await fundOnchain(address);
        const signedRefund = await signJointRefund(btc, cooperative, "refund");
        const refunded = await confirmedTransaction(
            await operator.cosignOnchainTx(base64.encode(signedRefund.toPSBT())),
        );
        expect(refunded.getOutput(0)).toMatchObject({
            script: btc.senderPkScript,
            amount: AMOUNT - FEE,
        });
        expect(cosign).toHaveBeenCalledTimes(1);

        const unilateral = await fundOnchain(address);
        const signedUnilateral = await signJointRefund(btc, unilateral, "unilateralRefund");
        signedUnilateral.finalize();
        const rawRefund = hex.encode(signedUnilateral.extract());
        const beforeDelay = execFileSync(
            process.execPath,
            ["regtest/regtest.mjs", "rpc", "testmempoolaccept", JSON.stringify([rawRefund])],
            { encoding: "utf8", timeout: 30_000 },
        );
        expect(JSON.parse(beforeDelay)).toMatchObject([
            { allowed: false, "reject-reason": "non-BIP68-final" },
        ]);
        mineBlocks(Number(exitDelay));
        const afterDelay = await confirmedTransaction(
            await explorer.broadcastTransaction(rawRefund),
        );
        expect(afterDelay.getOutput(0)).toMatchObject({
            script: btc.senderPkScript,
            amount: AMOUNT - FEE,
        });
        expect(cosign).toHaveBeenCalledTimes(1);
    } finally {
        cosign.mockRestore();
    }
});

async function lockup(rail: "arkade" | "bitcoin", refundLocktime = 2_000_000_000n) {
    const preimage = crypto.getRandomValues(new Uint8Array(32));
    const sender = SingleKey.fromRandomBytes();
    const receiver = SingleKey.fromRandomBytes();
    const senderPkScript = randomP2TR();
    const receiverPkScript = randomP2TR();
    const ark = await arkade.Arkade.connect({
        arkade: operator,
        indexer,
        onchain: explorer,
        identity: receiver,
        network: networks.regtest,
    });
    const bitcoin = rail === "bitcoin";
    const options: UnifiedHTLC.Options = {
        sender: await sender.xOnlyPublicKey(),
        receiver: await receiver.xOnlyPublicKey(),
        operatorKey: ark.serverKey,
        preimageHash: hash160(preimage),
        refundLocktime,
        senderScript: senderPkScript.slice(2),
        receiverScript: receiverPkScript.slice(2),
        claimDelay: { type: "blocks", value: exitDelay + (bitcoin ? 10n : 0n) },
        jointRefundDelay: { type: "blocks", value: exitDelay },
        soloRefundDelay: { type: "blocks", value: exitDelay + (bitcoin ? 0n : 10n) },
        minClaimSat: AMOUNT - 2n * FEE,
        ...(bitcoin
            ? {
                  rail: "bitcoin" as const,
                  claimFeeCapSat: FEE,
                  minExitDelay: { type: "blocks" as const, value: exitDelay },
              }
            : { rail: "arkade" as const, claimFeeCapSat: 0n }),
    };
    const contract = ark.contract(UnifiedHTLC.program, UnifiedHTLC.args(options));
    expect(contract.pkScript).toEqual(UnifiedHTLC.script(options).pkScript);
    expect(contract.vtxoScript.compiled).toHaveLength(9);
    return { contract, preimage, sender, receiver, senderPkScript, receiverPkScript };
}

async function vtxosAt(script: Uint8Array) {
    let vtxos: VirtualCoin[] = [];
    await waitFor(
        async () => {
            ({ vtxos } = await indexer.getVtxos({
                scripts: [hex.encode(script)],
                spendableOnly: true,
            }));
            return vtxos.length > 0;
        },
        { timeout: 30_000 },
    );
    return vtxos;
}

async function fundArkade(contract: arkade.ArkadeContract) {
    const note = execCommand("node regtest/regtest.mjs arkd note --amount 200000");
    execCommand(`node regtest/regtest.mjs ark redeem-notes -n ${note} --password secret`, 30_000);
    execCommand(
        `node regtest/regtest.mjs ark send --to ${contract.address} --amount ${AMOUNT} --password secret`,
    );
    return vtxosAt(contract.pkScript);
}

async function fundOnchain(address: string, sats = AMOUNT) {
    faucetOnchain(address, Number(sats));
    let coin: Awaited<ReturnType<EsploraProvider["getCoins"]>>[number] | undefined;
    await waitFor(
        async () => {
            coin = (await explorer.getCoins(address)).find((utxo) => utxo.status.confirmed);
            return coin !== undefined;
        },
        { timeout: 60_000 },
    );
    if (!coin) throw new Error(`no confirmed coin at ${address}`);
    expect(coin.value).toBe(Number(sats));
    return coin;
}

async function confirmedTransaction(txid: string) {
    await expect
        .poll(
            async () => {
                try {
                    return await explorer.getTxStatus(txid);
                } catch {
                    return undefined;
                }
            },
            { timeout: 30_000 },
        )
        .toBeDefined();
    mineBlocks(1);
    await expect
        .poll(async () => (await explorer.getTxStatus(txid)).confirmed, {
            timeout: 30_000,
        })
        .toBe(true);
    return Transaction.fromRaw(await explorer.getRawTransaction(txid));
}

async function signJointRefund(
    htlc: Awaited<ReturnType<typeof lockup>>,
    coin: Awaited<ReturnType<typeof fundOnchain>>,
    leaf: "refund" | "unilateralRefund",
) {
    const tx = await htlc.contract.functions[leaf]()
        .from(coin)
        .to(htlc.senderPkScript, AMOUNT - FEE)
        .onchainFee(FEE)
        .buildOnchain();
    return htlc.receiver.sign(await htlc.sender.sign(tx, [0]), [0]);
}
