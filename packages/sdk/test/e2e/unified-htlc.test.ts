import { beforeAll, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { base64, hex } from "@scure/base";
import { RawWitness } from "@scure/btc-signer";
import { hash160 } from "@scure/btc-signer/utils.js";
import {
    arkade,
    asset as assetExt,
    Batch,
    EmulatorPacket,
    EsploraProvider,
    Extension,
    getArkPsbtFields,
    InMemoryContractRepository,
    InMemoryWalletRepository,
    networks,
    OperatorKeyTweak,
    Proof,
    RestIndexerProvider,
    RestOperatorProvider,
    SingleKey,
    Transaction,
    TreeSignerSession,
    UnifiedHTLC,
    Wallet,
    withPrevTxs,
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

it.each([
    ["P2WPKH", "0014", 20, ""],
    ["P2WSH", "0020", 32, ""],
    ["P2TR", "5120", 32, ""],
    ["P2SH", "a914", 20, "87"],
    ["P2PKH", "76a914", 20, "88ac"],
] as const)(
    "co-signs Bitcoin claims and refunds to external %s scripts",
    { timeout: 180_000 },
    async (_, prefix, size, suffix) => {
        const payload = randomP2TR().slice(2, 2 + size);
        const externalScript = hex.decode(prefix + hex.encode(payload) + suffix);
        const refundHeight = coreBlockCount() + 10;
        const btc = await lockup("bitcoin", {
            refundLocktime: BigInt(refundHeight),
            receiverPkScript: externalScript,
            senderPkScript: externalScript,
        });

        const claimUtxo = await fundOnchain(
            btc.contract.vtxoScript.onchainAddress(networks.regtest),
        );
        if (prefix === "0020") {
            await expect(
                btc.contract.functions
                    .nonInteractiveClaim({ tapscript: [btc.preimage] })
                    .from(claimUtxo)
                    .to(hex.decode("5120" + hex.encode(payload)), AMOUNT - FEE)
                    .onchainFee(FEE)
                    .sendOnchain(),
            ).rejects.toMatchObject({
                name: "OnchainCosignRejectedError",
                arkErrorName: "INVALID_ARK_PSBT",
            });
        }
        const claimed = await confirmedTransaction(
            await btc.contract.functions
                .nonInteractiveClaim({ tapscript: [btc.preimage] })
                .from(claimUtxo)
                .to(externalScript, AMOUNT - FEE)
                .onchainFee(FEE)
                .sendOnchain(),
        );
        expect(claimed.getOutput(0)).toMatchObject({
            script: externalScript,
            amount: AMOUNT - FEE,
        });

        const refundUtxo = await fundOnchain(
            btc.contract.vtxoScript.onchainAddress(networks.regtest),
        );
        const pusher = await fundedPusher();
        try {
            const refundTx = await btc.contract.functions
                .nonInteractiveRefund()
                .from(refundUtxo)
                .to(externalScript, AMOUNT)
                .onchainFee(0n)
                .buildOnchain();
            pusher.addFee(refundTx);
            const refunded = await confirmedTransaction(
                await pusher.wallet.cosignOnchainTx(await btc.receiver.sign(refundTx, [0])),
            );
            expect(refunded.getOutput(0)).toMatchObject({ script: externalScript, amount: AMOUNT });
        } finally {
            await pusher.wallet.dispose();
        }
    },
);

it("co-signs a receiver-authorized Arkade refund to the pinned sender", {
    timeout: 120_000,
}, async () => {
    const ark = await lockup("arkade", { minClaimSat: AMOUNT + 1n });
    const [vtxo] = await fundArkade(ark.contract);
    await expect(
        ark.contract.functions
            .nonInteractiveClaim({ tapscript: [ark.preimage] })
            .from(vtxo)
            .to(ark.receiverPkScript, AMOUNT)
            .send(),
    ).rejects.toMatchObject({
        name: "INVALID_ARK_PSBT",
        message: expect.stringContaining("OP_VERIFY"),
    });

    const refund = () => ark.contract.functions.nonInteractiveRefund().from(vtxo);
    await expect(refund().to(randomP2TR(), AMOUNT).send()).rejects.toMatchObject({
        name: "INVALID_ARK_PSBT",
        message: expect.stringContaining("OP_EQUALVERIFY"),
    });
    await expect(
        refund()
            .to(ark.senderPkScript, AMOUNT - FEE)
            .change(randomP2TR())
            .send(),
    ).rejects.toMatchObject({
        name: "INVALID_ARK_PSBT",
        message: expect.stringContaining("OP_VERIFY"),
    });
    const { txid } = await refund().to(ark.senderPkScript, AMOUNT).send();
    expect(await vtxosAt(ark.senderPkScript)).toContainEqual(
        expect.objectContaining({ txid, value: Number(AMOUNT) }),
    );
});

it("reveals both operator tweaks when spending the Arkade signature claim", {
    timeout: 120_000,
}, async () => {
    const htlc = await lockup("arkade");
    const [coin] = await fundArkade(htlc.contract);
    const claim = () =>
        htlc.contract.functions
            .claim({ tapscript: [htlc.preimage] })
            .from(coin)
            .to(htlc.receiverPkScript, AMOUNT);

    const { arkTx, checkpoints } = await claim().build();
    const expected = ["nonInteractiveClaim", "nonInteractiveRefund"].map((name) =>
        hex.encode(
            arkade.arkadeScriptHash(htlc.contract.vtxoScript.functionByName(name)!.arkadeScript!),
        ),
    );
    const revealed = getArkPsbtFields(arkTx, 0, OperatorKeyTweak);
    expect(revealed.map((hashes) => hashes.map(hex.encode).sort())).toEqual([expected.sort()]);

    const unknown = arkTx.getInput(0).unknown!;
    arkTx.updateInput(0, { unknown: undefined }, true);
    arkTx.updateInput(0, {
        unknown: unknown.filter((field) => OperatorKeyTweak.decode(field) === null),
    });
    const signed = await htlc.receiver.sign(arkTx, [0]);
    await expect(
        operator.submitTx(
            base64.encode(signed.toPSBT()),
            checkpoints.map((checkpoint) => base64.encode(checkpoint.toPSBT())),
        ),
    ).rejects.toMatchObject({
        name: "INVALID_VTXO_SCRIPT",
        message: expect.stringContaining("signer pubkey not found"),
    });

    const { txid } = await claim().send();
    expect(await vtxosAt(htlc.receiverPkScript)).toContainEqual(
        expect.objectContaining({ txid, value: Number(AMOUNT) }),
    );
});

it("enforces the Arkade timestamp refund against median time past", {
    timeout: 180_000,
}, async () => {
    const locked = await lockup("arkade");
    const [lockedCoin] = await fundArkade(locked.contract);
    await expect(
        locked.contract.functions
            .nonInteractiveRefundWithoutReceiver()
            .from(lockedCoin)
            .to(locked.senderPkScript, AMOUNT)
            .send(),
    ).rejects.toMatchObject({
        name: "FORFEIT_CLOSURE_LOCKED",
        message: expect.stringMatching(/closure is CLTV locked, 2000000000 > \d+ \(block time\)/),
    });

    const { mediantime } = JSON.parse(
        execCommand("node regtest/regtest.mjs rpc getblockchaininfo"),
    );
    const refundTime = mediantime - 1;
    const mature = await lockup("arkade", { refundLocktime: BigInt(refundTime) });
    const [coin] = await fundArkade(mature.contract);
    const refund = () =>
        mature.contract.functions
            .nonInteractiveRefundWithoutReceiver()
            .from(coin)
            .to(mature.senderPkScript, AMOUNT);
    const { arkTx, checkpoints } = await refund().build();
    for (const tx of [arkTx, ...checkpoints]) expect(tx.lockTime).toBe(refundTime);
    const { txid } = await refund().send();
    expect(await vtxosAt(mature.senderPkScript)).toContainEqual(
        expect.objectContaining({ txid, value: Number(AMOUNT) }),
    );
});

it("carries Arkade assets with minClaimSat = 0, enforces the claim minimum, and rejects burning or reissuance", {
    timeout: 180_000,
}, async () => {
    const minimum = 500n;
    const short = 200n;
    const wallet = await freshWallet();
    try {
        fundArkadeAddress(await wallet.getAddress(), 80_000n);
        await waitFor(async () => (await wallet.getBalance()).total >= 80_000);
        const { assetId: ctrlId } = await wallet.assetManager.issue({ amount: 1n });
        const balanceOf = async (id: string) =>
            BigInt((await wallet.getBalance()).assets?.find((a) => a.assetId === id)?.amount ?? 0);
        await waitFor(async () => (await balanceOf(ctrlId)) === 1n);

        const { assetId } = await wallet.assetManager.issue({
            amount: minimum + short,
            controlAssetId: ctrlId,
        });
        await waitFor(async () => (await balanceOf(assetId)) === minimum + short);

        const { txid, groupIndex } = assetExt.AssetId.fromString(assetId);
        const htlc = await lockup("arkade", {
            minClaimSat: 0n,
            asset: { txid, groupIndex, amount: minimum },
        });
        const fund = (units: bigint) =>
            wallet.send({
                address: htlc.contract.address,
                amount: Number(AMOUNT),
                assets: [{ assetId, amount: units }],
            });
        await fund(minimum);
        await waitFor(async () => (await balanceOf(assetId)) === short);
        await fund(short);
        const coins = await vtxosAt(htlc.contract.pkScript, 2);
        const holding = (units: bigint) =>
            coins.find((coin) =>
                coin.assets?.some(
                    (asset) => asset.assetId === assetId && BigInt(asset.amount) === units,
                ),
            )!;
        const fullCoin = holding(minimum);
        const shortCoin = holding(short);
        const transfer = (units: bigint, keep: boolean) => ({
            assetId,
            inputs: [{ vin: 0, amount: units }],
            outputs: keep ? [{ vout: 0, amount: units }] : [],
        });
        const claim = (coin: VirtualCoin, units: bigint, keep = true) =>
            htlc.contract.functions
                .nonInteractiveClaim({ tapscript: [htlc.preimage] })
                .from(coin)
                .withAsset(transfer(units, keep))
                .to(htlc.receiverPkScript, AMOUNT)
                .send();
        const refund = (coin: VirtualCoin, units: bigint, keep = true) =>
            htlc.contract.functions
                .nonInteractiveRefund()
                .from(coin)
                .withAsset(transfer(units, keep))
                .to(htlc.senderPkScript, AMOUNT)
                .send();

        for (const spend of [claim, refund]) {
            await expect(spend(fullCoin, minimum, false)).rejects.toMatchObject({
                name: "INVALID_ARK_PSBT",
                message: expect.stringContaining("OP_NUMEQUALVERIFY"),
            });
        }
        await expect(refund(fullCoin, short)).rejects.toMatchObject({
            name: "ASSET_INPUT_INVALID",
            message: expect.stringContaining("amount mismatch"),
        });
        await expect(claim(shortCoin, short)).rejects.toMatchObject({
            name: "INVALID_ARK_PSBT",
            message: expect.stringContaining("OP_VERIFY"),
        });

        // Lock the control asset itself and prove nonInteractiveClaim cannot reissue the controlled asset.
        const ctrlParsed = assetExt.AssetId.fromString(ctrlId);
        const ctrlHtlc = await lockup("arkade", {
            minClaimSat: 0n,
            asset: { txid: ctrlParsed.txid, groupIndex: ctrlParsed.groupIndex, amount: 1n },
        });
        await wallet.send({
            address: ctrlHtlc.contract.address,
            amount: Number(AMOUNT),
            assets: [{ assetId: ctrlId, amount: 1n }],
        });
        const [ctrlCoin] = await vtxosAt(ctrlHtlc.contract.pkScript, 1);
        await expect(
            ctrlHtlc.contract.functions
                .nonInteractiveClaim({ tapscript: [ctrlHtlc.preimage] })
                .from(ctrlCoin)
                .withAsset({
                    assetId: ctrlId,
                    inputs: [{ vin: 0, amount: 1n }],
                    outputs: [{ vout: 0, amount: 1n }],
                })
                .withAsset({
                    assetId,
                    inputs: [],
                    outputs: [{ vout: 0, amount: 1_000n }],
                })
                .to(ctrlHtlc.receiverPkScript, AMOUNT)
                .send(),
        ).rejects.toMatchObject({
            name: "INVALID_ARK_PSBT",
            message: expect.stringContaining("OP_NUMEQUALVERIFY"),
        });

        const claimed = await claim(fullCoin, minimum);
        const refunded = await refund(shortCoin, short);
        expect(await vtxosAt(htlc.receiverPkScript)).toContainEqual(
            expect.objectContaining({
                txid: claimed.txid,
                value: Number(AMOUNT),
                assets: [{ assetId, amount: minimum }],
            }),
        );
        expect(await vtxosAt(htlc.senderPkScript)).toContainEqual(
            expect.objectContaining({
                txid: refunded.txid,
                value: Number(AMOUNT),
                assets: [{ assetId, amount: short }],
            }),
        );
    } finally {
        await wallet.dispose();
    }
});

it("returns the full Bitcoin lockup to its sender before the timeout with receiver consent", {
    timeout: 120_000,
}, async () => {
    const refundHeight = coreBlockCount() + 10;
    const btc = await lockup("bitcoin", { refundLocktime: BigInt(refundHeight) });
    const utxo = await fundOnchain(btc.contract.vtxoScript.onchainAddress(networks.regtest));
    const pusher = await fundedPusher();
    const submit = async (payout: Uint8Array) => {
        const tx = await btc.contract.functions
            .nonInteractiveRefund()
            .from(utxo)
            .to(payout, AMOUNT)
            .onchainFee(0n)
            .buildOnchain();
        pusher.addFee(tx);
        return pusher.wallet.cosignOnchainTx(await btc.receiver.sign(tx, [0]));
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
            script: pusher.change,
            amount: BigInt(pusher.coin.value) - FEE,
        });
    } finally {
        cosign.mockRestore();
        await pusher.wallet.dispose();
    }
});

it("accepts the same Bitcoin CLTV refund after maturity", {
    timeout: 180_000,
}, async () => {
    const refundHeight = coreBlockCount() + 6;
    const btc = await lockup("bitcoin", { refundLocktime: BigInt(refundHeight) });
    const coin = await fundOnchain(btc.contract.vtxoScript.onchainAddress(networks.regtest));
    const refund = () => btc.contract.functions.nonInteractiveRefundWithoutReceiver().from(coin);
    const pusher = await fundedPusher();
    const submitted = vi.spyOn(operator, "cosignOnchainTx");
    try {
        const tx = await refund().to(btc.senderPkScript, AMOUNT).onchainFee(0n).buildOnchain();
        pusher.addFee(tx);
        const height = coreBlockCount();
        expect(height).toBeLessThan(refundHeight);
        await expect(pusher.wallet.cosignOnchainTx(tx)).rejects.toMatchObject({
            name: "OnchainCosignAmbiguousError",
            detail: expect.stringContaining("something went wrong"),
        });
        expect(submitted).toHaveBeenCalledTimes(1);
        const [[signedRefund]] = submitted.mock.calls;
        expect(
            JSON.parse(
                execCommand(`node regtest/regtest.mjs rpc gettxout ${coin.txid} ${coin.vout}`),
            ),
        ).toMatchObject({ confirmations: expect.any(Number) });

        mineBlocks(refundHeight - height);
        await expect(
            refund()
                .to(btc.senderPkScript, AMOUNT - FEE)
                .onchainFee(FEE)
                .sendOnchain(),
        ).rejects.toMatchObject({
            name: "OnchainCosignRejectedError",
            arkErrorName: "INVALID_ARK_PSBT",
            serverMessage: expect.stringContaining("OP_VERIFY"),
        });
        const confirmed = await confirmedTransaction(await operator.cosignOnchainTx(signedRefund));
        expect(confirmed.getOutput(0)).toMatchObject({
            script: btc.senderPkScript,
            amount: AMOUNT,
        });
    } finally {
        submitted.mockRestore();
        await pusher.wallet.dispose();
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

        const delayed = await lockup("bitcoin");
        const unilateral = await fundOnchain(
            delayed.contract.vtxoScript.onchainAddress(networks.regtest),
        );
        const signedUnilateral = await signJointRefund(delayed, unilateral, "unilateralRefund");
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
            script: delayed.senderPkScript,
            amount: AMOUNT - FEE,
        });
        expect(cosign).toHaveBeenCalledTimes(1);
    } finally {
        cosign.mockRestore();
    }
});

it("opens the Bitcoin solo refund before the solo claim and ends co-signing at the exit", {
    timeout: 180_000,
}, async () => {
    const refundable = await lockup("bitcoin");
    const claimable = await lockup("bitcoin");
    const refundCoin = await fundOnchain(
        refundable.contract.vtxoScript.onchainAddress(networks.regtest),
    );
    const claimCoin = await fundOnchain(
        claimable.contract.vtxoScript.onchainAddress(networks.regtest),
    );
    mineBlocks(Number(exitDelay));

    const refund = await refundable.contract.functions
        .unilateralRefundWithoutReceiver()
        .from(refundCoin)
        .to(refundable.senderPkScript, AMOUNT - FEE)
        .onchainFee(FEE)
        .buildOnchain();
    const signed = await refundable.sender.sign(refund, [0]);
    signed.finalize();
    const refunded = await confirmedTransaction(
        await explorer.broadcastTransaction(hex.encode(signed.extract())),
    );
    expect(refunded.getOutput(0)).toMatchObject({
        script: refundable.senderPkScript,
        amount: AMOUNT - FEE,
    });
    await expect(
        claimable.contract.functions
            .nonInteractiveClaim({ tapscript: [claimable.preimage] })
            .from(claimCoin)
            .to(claimable.receiverPkScript, AMOUNT - FEE)
            .onchainFee(FEE)
            .sendOnchain(),
    ).rejects.toMatchObject({
        name: "OnchainCosignRejectedError",
        arkErrorName: "INVALID_ARK_PSBT",
        serverMessage: expect.stringMatching(/: input 0 has an available exit closure$/),
    });

    mineBlocks(10);
    const claimTxid = await claimable.contract.functions
        .unilateralClaim({ tapscript: [claimable.preimage] })
        .from(claimCoin)
        .to(claimable.receiverPkScript, AMOUNT - FEE)
        .onchainFee(FEE)
        .sendOnchain();
    expect((await confirmedTransaction(claimTxid)).getOutput(0)).toMatchObject({
        script: claimable.receiverPkScript,
        amount: AMOUNT - FEE,
    });
});

it("validates and settles a covenant claim in an offchain batch", {
    timeout: 120_000,
}, async () => {
    const htlc = await lockup("arkade");
    const [coin] = await fundArkade(htlc.contract);
    const fn = htlc.contract.vtxoScript.functionByName("nonInteractiveClaim")!;
    const [input] = await withPrevTxs(
        [
            {
                ...coin,
                tapTree: htlc.contract.tapTree,
                forfeitTapLeafScript: fn.tapLeafScript,
                proofTapLeafScript: fn.tapLeafScript,
                extraWitness: [htlc.preimage],
                operatorKeyTweaks: htlc.contract.vtxoScript.operatorKeyTweaks(fn),
            },
        ],
        indexer,
    );
    const script = fn.arkadeScript!;
    const outputs = [
        { script: htlc.receiverPkScript, amount: AMOUNT },
        Extension.create([
            EmulatorPacket.create([
                {
                    vin: 1,
                    script,
                    witness: RawWitness.encode([]),
                },
            ]),
        ]).txOut(),
    ];
    const session = TreeSignerSession.random();
    const sessionKey = hex.encode(await session.getPublicKey());
    const register: Proof.RegisterMessage = {
        type: "register",
        onchain_output_indexes: [],
        valid_at: 0,
        expire_at: 0,
        cosigners_public_keys: [sessionKey],
    };
    const proof = (message: Proof.RegisterMessage | Proof.DeleteMessage) =>
        base64.encode(Proof.create(message, [input], outputs).toPSBT());
    const deleteMessage: Proof.DeleteMessage = { type: "delete", expire_at: 0 };
    await expect(
        operator.deleteIntent({ message: deleteMessage, proof: proof(deleteMessage) }),
    ).rejects.toMatchObject({ name: "INVALID_INTENT_PROOF" });
    const offboard = { ...register, onchain_output_indexes: [0] };
    await expect(
        operator.registerIntent({ message: offboard, proof: proof(offboard) }),
    ).rejects.toMatchObject({ name: "INVALID_INTENT_PROOF" });

    const abort = new AbortController();
    try {
        const events = Batch.prime(
            operator.getEventStream(abort.signal, [sessionKey, `${coin.txid}:${coin.vout}`]),
        );
        const unsigned = proof(register);
        const intentId = await operator.registerIntent({ message: register, proof: unsigned });
        const handler = arkade.createArkadeBatchHandler(
            intentId,
            [{ ...input, arkadeScriptBytes: script }],
            undefined,
            unsigned,
            register,
            session,
            operator,
            undefined,
            networks.regtest,
        );
        await Batch.join(events, handler, { abortController: abort });
        expect(await vtxosAt(htlc.receiverPkScript)).toContainEqual(
            expect.objectContaining({ value: Number(AMOUNT) }),
        );
    } finally {
        abort.abort();
    }
});

async function lockup(
    rail: "arkade" | "bitcoin",
    {
        refundLocktime = 2_000_000_000n,
        minClaimSat = AMOUNT - 2n * FEE,
        asset,
        senderPkScript = randomP2TR(),
        receiverPkScript = randomP2TR(),
    }: Partial<Pick<UnifiedHTLC.Options, "refundLocktime" | "minClaimSat" | "asset">> & {
        senderPkScript?: Uint8Array;
        receiverPkScript?: Uint8Array;
    } = {},
) {
    const preimage = crypto.getRandomValues(new Uint8Array(32));
    const sender = SingleKey.fromRandomBytes();
    const receiver = SingleKey.fromRandomBytes();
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
        senderScript: senderPkScript,
        receiverScript: receiverPkScript,
        claimDelay: { type: "blocks", value: exitDelay + (bitcoin ? 10n : 0n) },
        jointRefundDelay: { type: "blocks", value: exitDelay },
        soloRefundDelay: { type: "blocks", value: exitDelay + (bitcoin ? 0n : 10n) },
        minClaimSat,
        ...(asset ? { asset } : {}),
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

async function vtxosAt(script: Uint8Array, count = 1) {
    let vtxos: VirtualCoin[] = [];
    await waitFor(
        async () => {
            ({ vtxos } = await indexer.getVtxos({
                scripts: [hex.encode(script)],
                spendableOnly: true,
            }));
            return vtxos.length >= count;
        },
        { timeout: 30_000 },
    );
    return vtxos;
}

function fundArkadeAddress(address: string, sats = AMOUNT) {
    const note = execCommand("node regtest/regtest.mjs arkd note --amount 200000");
    execCommand(`node regtest/regtest.mjs ark redeem-notes -n ${note} --password secret`, 30_000);
    execCommand(
        `node regtest/regtest.mjs ark send --to ${address} --amount ${sats} --password secret`,
    );
}

async function fundArkade(contract: arkade.ArkadeContract) {
    fundArkadeAddress(contract.address);
    return vtxosAt(contract.pkScript);
}

function freshWallet() {
    return Wallet.create({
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
}

async function fundedPusher() {
    const wallet = await freshWallet();
    const coin = await fundOnchain(await wallet.getBoardingAddress(), 100_000n);
    const change = randomP2TR();
    const addFee = (tx: Transaction) => {
        const amount = BigInt(coin.value);
        tx.addInput({
            txid: hex.decode(coin.txid),
            index: coin.vout,
            witnessUtxo: { amount, script: wallet.boardingTapscript.pkScript },
        });
        tx.addOutput({ script: change, amount: amount - FEE });
    };
    return { wallet, coin, change, addFee };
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
