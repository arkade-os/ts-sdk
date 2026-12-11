import { readFileSync } from "node:fs";
import { account, fund, mine } from "@arkade-os/cli";
import {
    ArkAddress,
    arkade,
    EsploraProvider,
    OnchainWallet,
    RestIndexerProvider,
    RestOperatorProvider,
    Unroll,
    type VirtualCoin,
} from "@arkade-os/sdk";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const operatorUrl = process.env.ARKADE_OPERATOR_URL || "http://localhost:7070";
const operator = new RestOperatorProvider(operatorUrl);
const indexer = new RestIndexerProvider(operatorUrl);
const explorer = new EsploraProvider(process.env.ARKADE_ESPLORA_URL || "http://localhost:3000/api");
const artifact = JSON.parse(
    readFileSync(new URL("../fixtures/artifacts/PayoutFixture.json", import.meta.url), "utf8"),
);
const AMOUNT = 10_000n;
const FEE = 1_000n;

let owner: Awaited<ReturnType<typeof account>>;
beforeAll(async () => {
    owner = await account("dev:dev1");
}, 60_000);
afterAll(() => owner?.wallet.dispose());

/** A PayoutFixture whose owner key comes from dev1's wallet, paying out to dev1. */
async function fixture() {
    const { descriptor } = await owner.nextKey();
    const signer = await owner.wallet.signerForDescriptor(descriptor);
    const receiver = ArkAddress.decode(await owner.wallet.getAddress());
    const ark = await arkade.Arkade.connect({
        arkade: operator,
        indexer,
        onchain: explorer,
        identity: signer,
    });
    // The local stack has no emulator: its operator runs Arkade Script under its own key.
    const program = arkade.programFromArtifact(artifact, { singleOperatorKey: true });
    const contract = ark.contract(program, {
        owner: await signer.xOnlyPublicKey(),
        receiver: receiver.vtxoTaprootKey,
    });
    return { contract, receiver };
}

it("pays the coin out only to the pinned receiver, in full", { timeout: 120_000 }, async () => {
    const { contract, receiver } = await fixture();
    await fund(contract.address, AMOUNT);
    const [coin] = await coinsAt(contract.pkScript);
    const pay = () => contract.functions.pay().from(coin);

    // The operator names the opcode that failed: the payee check, then the value check.
    const refusedAt = (opcode: string) => ({
        name: "INVALID_ARK_PSBT",
        message: expect.stringContaining(opcode),
    });
    await expect(pay().to(contract.pkScript, AMOUNT).send()).rejects.toMatchObject(
        refusedAt("OP_EQUALVERIFY"),
    );
    await expect(
        pay()
            .to(receiver.pkScript, AMOUNT - 1_000n)
            .change(contract.pkScript)
            .send(),
    ).rejects.toMatchObject(refusedAt("OP_GREATERTHANOREQUAL"));
    const { txid } = await pay().to(receiver.pkScript, AMOUNT).send();
    expect(await coinsAt(receiver.pkScript)).toContainEqual(
        expect.objectContaining({ txid, value: Number(AMOUNT) }),
    );
});

it("lets the owner exit on chain alone after the exit delay", { timeout: 300_000 }, async () => {
    const { contract } = await fixture();
    // A coin paid straight out of a batch: unrolling one the faucet paid would put the faucet's
    // earlier spends on chain too, and with them every coin they paid.
    const boarded = await fund(await owner.wallet.getBoardingAddress(), AMOUNT);
    const input = await vi.waitFor(
        async () => {
            const utxo = (await owner.wallet.getBoardingUtxos()).find((u) => u.txid === boarded);
            expect(utxo?.status.confirmed).toBe(true);
            return utxo as NonNullable<typeof utxo>;
        },
        { timeout: 30_000, interval: 500 },
    );
    await owner.wallet.settle({
        inputs: [input],
        outputs: [{ address: contract.address, amount: AMOUNT }],
    });
    const [coin] = await coinsAt(contract.pkScript);

    // dev1's own on-chain wallet pays the unroll's fees and receives the exit.
    const onchain = await OnchainWallet.create(owner.identity, "regtest", explorer);
    await fund(onchain.address, 100_000n);
    await vi.waitFor(async () => expect(await onchain.getBalance()).toBeGreaterThan(0), {
        timeout: 30_000,
        interval: 500,
    });

    // Each transaction of the batch's tree down to the coin goes on chain, mined as it is broadcast.
    const session = await Unroll.sessionFor(owner.wallet, coin, onchain);
    for (;;) {
        const step = await session.next();
        if (step.type === Unroll.StepType.WAIT) await mine(1);
        await step.do();
        if (step.type === Unroll.StepType.DONE) break;
        await new Promise((r) => setTimeout(r, 1_000)); // lets the explorer see the broadcast
    }

    const exit = () =>
        contract.functions
            .exit()
            .from({ txid: coin.txid, vout: coin.vout, value: coin.value })
            .to(onchain.onchainP2TR.script, AMOUNT - FEE)
            .onchainFee(FEE)
            .sendOnchain();
    // Bitcoin Core refuses it before the delay; the explorer passes on only the RPC error.
    await expect(exit()).rejects.toThrow(/sendrawtransaction/);
    // The default profile's exit delay is in blocks.
    await mine(Number((await operator.getInfo()).unilateralExitDelay));
    const txid = await exit();
    await mine(1);
    await vi.waitFor(async () => expect((await explorer.getTxStatus(txid)).confirmed).toBe(true), {
        timeout: 30_000,
        interval: 500,
    });
});

async function coinsAt(script: Uint8Array): Promise<VirtualCoin[]> {
    let coins: VirtualCoin[] = [];
    await vi.waitFor(
        async () => {
            ({ vtxos: coins } = await indexer.getVtxos({
                scripts: [Buffer.from(script).toString("hex")],
                spendableOnly: true,
            }));
            expect(coins.length).toBeGreaterThan(0);
        },
        { timeout: 30_000, interval: 500 },
    );
    return coins;
}
