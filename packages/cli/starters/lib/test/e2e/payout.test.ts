import { readFileSync } from "node:fs";
import { fund } from "@arkade-os/cli";
import {
    ArkAddress,
    arkade,
    InMemoryContractRepository,
    InMemoryWalletRepository,
    RestIndexerProvider,
    RestOperatorProvider,
    SingleKey,
    type VirtualCoin,
    Wallet,
} from "@arkade-os/sdk";
import { expect, it, vi } from "vitest";

const operatorUrl = process.env.ARKADE_OPERATOR_URL || "http://localhost:7070";
const indexer = new RestIndexerProvider(operatorUrl);
const artifact = JSON.parse(
    readFileSync(new URL("../fixtures/artifacts/PayoutFixture.json", import.meta.url), "utf8"),
);
const AMOUNT = 10_000n;

it("pays the coin out only to the pinned receiver, in full", { timeout: 120_000 }, async () => {
    // A throwaway wallet: the contract's key is one the wallet hands out, and it signs for it.
    const wallet = await Wallet.create({
        identity: SingleKey.fromRandomBytes(),
        service: { operatorUrl },
        storage: {
            walletRepository: new InMemoryWalletRepository(),
            contractRepository: new InMemoryContractRepository(),
        },
        settlementConfig: false,
    });
    try {
        const descriptor = await wallet.getNextSigningDescriptor();
        if (!descriptor) throw new Error("the wallet has no signing key");
        const owner = await wallet.signerForDescriptor(descriptor);
        const receiver = ArkAddress.decode(await wallet.getAddress());
        const ark = await arkade.Arkade.connect({
            arkade: new RestOperatorProvider(operatorUrl),
            indexer,
            identity: owner,
        });
        // The local stack has no emulator: its operator runs Arkade Script under its own key.
        const program = arkade.programFromArtifact(artifact, { singleOperatorKey: true });
        const contract = ark.contract(program, {
            owner: await owner.xOnlyPublicKey(),
            receiver: receiver.vtxoTaprootKey,
        });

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
    } finally {
        await wallet.dispose();
    }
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
