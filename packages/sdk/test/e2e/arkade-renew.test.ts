import { readFileSync } from "node:fs";
import { expect, describe, it, beforeEach } from "vitest";
import { hex } from "@scure/base";
import { sha256 } from "@scure/btc-signer/utils.js";
import {
    arkade,
    networks,
    RestOperatorProvider,
    RestEmulatorProvider,
    RestIndexerProvider,
    REGTEST_EMULATOR_PUBKEY,
    type VirtualCoin,
} from "../../src";
import {
    beforeEachFaucet,
    createTestArkWallet,
    createTestIdentity,
    faucetOffchain,
    waitFor,
} from "./utils";

const OPERATOR_URL = "http://localhost:7070";
const EMULATOR_URL = "http://localhost:7073";

describe("renewProgramContractOutputs", () => {
    const arkProvider = new RestOperatorProvider(OPERATOR_URL);
    const indexer = new RestIndexerProvider(OPERATOR_URL);
    const emulator = new RestEmulatorProvider(EMULATOR_URL);
    const fixture = (name: string) =>
        arkade.programFromArtifact(
            JSON.parse(
                readFileSync(
                    new URL(`../fixtures/arkadec/${name}.artifact.json`, import.meta.url),
                    "utf8",
                ),
            ),
        );
    const renewable = fixture("anyone_renews");

    beforeEach(beforeEachFaucet, 60000);

    /** A keeper's client: no identity, so nothing it renews can depend on a user key. */
    async function renewableContract() {
        const keeper = await arkade.Arkade.connect({
            arkade: arkProvider,
            emulator,
            indexer,
            network: networks.regtest,
        });
        const owner = await createTestIdentity().xOnlyPublicKey();
        return { keeper, contract: keeper.contract(renewable, { owner }) };
    }

    async function spendableAt(pkScript: Uint8Array, count: number, exclude: string[] = []) {
        let coins: VirtualCoin[] = [];
        await waitFor(async () => {
            const { vtxos } = await indexer.getVtxos({
                scripts: [hex.encode(pkScript)],
                spendableOnly: true,
            });
            coins = vtxos.filter((v) => !exclude.includes(`${v.txid}:${v.vout}`));
            return coins.length >= count;
        });
        return coins;
    }

    it("renews two covenant coins with no owner key", { timeout: 120000 }, async () => {
        const { keeper, contract } = await renewableContract();
        faucetOffchain(contract.address, 5000);
        faucetOffchain(contract.address, 7000);
        const coins = await spendableAt(contract.pkScript, 2);

        const { commitmentTxid } = await arkade.renewProgramContractOutputs(
            keeper,
            coins.map((coin) => ({ contract, coin })),
        );

        const outpoints = coins.map((c) => `${c.txid}:${c.vout}`);
        const renewed = await spendableAt(contract.pkScript, 2, outpoints);
        expect(renewed.map((c) => c.value).sort((a, b) => a - b)).toEqual([5000, 7000]);
        const { vtxos: old } = await indexer.getVtxos({
            outpoints: coins.map(({ txid, vout }) => ({ txid, vout })),
        });
        expect(old.map((v) => v.settledBy)).toEqual([commitmentTxid, commitmentTxid]);
    });

    it("renews a coin that carries an asset", { timeout: 180000 }, async () => {
        const { keeper, contract } = await renewableContract();
        const alice = await createTestArkWallet();
        faucetOffchain(await alice.wallet.getAddress(), 20_000);
        await waitFor(async () => (await alice.wallet.getBalance()).total >= 20_000);
        const { assetId } = await alice.wallet.assetManager.issue({ amount: 1000n });
        await waitFor(async () =>
            (await alice.wallet.getVtxos()).some((v) =>
                v.assets?.some((a) => a.assetId === assetId),
            ),
        );
        await alice.wallet.send({
            address: contract.address,
            amount: 2000,
            assets: [{ assetId, amount: 1000n }],
        });
        const [coin] = await spendableAt(contract.pkScript, 1);

        await arkade.renewProgramContractOutputs(keeper, [{ contract, coin }]);

        const [renewed] = await spendableAt(contract.pkScript, 1, [`${coin.txid}:${coin.vout}`]);
        expect(renewed.value).toBe(2000);
        expect(renewed.assets).toEqual([{ assetId, amount: 1000n }]);
    });

    it("renews a coin whose renew leaf has a hashlock condition", { timeout: 120000 }, async () => {
        const keeper = await arkade.Arkade.connect({
            arkade: arkProvider,
            emulator,
            indexer,
            network: networks.regtest,
        });
        const renew = renewable.functions.renew;
        const hashlocked = {
            ...renewable,
            params: [
                ...(renewable.params ?? []),
                { name: "hash", type: "bytes32" },
                { name: "preimage", type: "bytes" },
            ],
            functions: {
                ...renewable.functions,
                renew: {
                    ...renew,
                    tapscript: {
                        ...renew.tapscript,
                        asm: ["SHA256", "$hash", "EQUAL"],
                        witness: ["$preimage"],
                    },
                },
            },
        } as arkade.Program;
        const preimage = new Uint8Array(32).fill(9);
        const contract = keeper.contract(hashlocked, {
            owner: await createTestIdentity().xOnlyPublicKey(),
            hash: sha256(preimage),
            preimage,
        });
        faucetOffchain(contract.address, 5000);
        const [coin] = await spendableAt(contract.pkScript, 1);

        const { commitmentTxid } = await arkade.renewProgramContractOutputs(keeper, [
            { contract, coin },
        ]);

        const [renewed] = await spendableAt(contract.pkScript, 1, [`${coin.txid}:${coin.vout}`]);
        expect(renewed.value).toBe(5000);
        const { vtxos: old } = await indexer.getVtxos({
            outpoints: [{ txid: coin.txid, vout: coin.vout }],
        });
        expect(old[0].settledBy).toBe(commitmentTxid);
    });

    it("renews a coin whose covenant accepts only a register proof", {
        timeout: 120000,
    }, async () => {
        // Naming the emulator's key puts the leaf on the emulator route, where the delete proof is
        // refused; without it the operator's key is used and the operator runs the covenant.
        const keeper = await arkade.Arkade.connect({
            arkade: arkProvider,
            emulator,
            emulatorPubkey: REGTEST_EMULATOR_PUBKEY,
            indexer,
            network: networks.regtest,
        });
        const contract = keeper.contract(fixture("register_only"), {
            owner: await createTestIdentity().xOnlyPublicKey(),
        });
        expect(keeper.isOperatorKey(contract.keys.emulatorKey)).toBe(false);
        faucetOffchain(contract.address, 5000);
        const [coin] = await spendableAt(contract.pkScript, 1);

        const { commitmentTxid } = await arkade.renewProgramContractOutputs(keeper, [
            { contract, coin },
        ]);

        const [renewed] = await spendableAt(contract.pkScript, 1, [`${coin.txid}:${coin.vout}`]);
        expect(renewed.value).toBe(5000);
        const { vtxos: old } = await indexer.getVtxos({
            outpoints: [{ txid: coin.txid, vout: coin.vout }],
        });
        expect(old[0].settledBy).toBe(commitmentTxid);
    });

    it("withdraws an aborted renewal's intent, so a retry registers", {
        timeout: 120000,
    }, async () => {
        const caller = new AbortController();
        // Aborts once the intent is registered, before any batch can start.
        const abortsOnRegister = Object.assign(Object.create(arkProvider), {
            async registerIntent(intent: Parameters<RestOperatorProvider["registerIntent"]>[0]) {
                const intentId = await arkProvider.registerIntent(intent);
                caller.abort();
                return intentId;
            },
        }) as RestOperatorProvider;
        const keeper = await arkade.Arkade.connect({
            arkade: abortsOnRegister,
            emulator,
            indexer,
            network: networks.regtest,
        });
        const contract = keeper.contract(renewable, {
            owner: await createTestIdentity().xOnlyPublicKey(),
        });
        faucetOffchain(contract.address, 5000);
        const [coin] = await spendableAt(contract.pkScript, 1);

        await expect(
            arkade.renewProgramContractOutputs(keeper, [{ contract, coin }], {
                signal: caller.signal,
            }),
        ).rejects.toThrow(/aborted before the batch completed/);

        // A left intent would hold the coin, failing this with "duplicated input".
        const { commitmentTxid } = await arkade.renewProgramContractOutputs(keeper, [
            { contract, coin },
        ]);
        const { vtxos: old } = await indexer.getVtxos({
            outpoints: [{ txid: coin.txid, vout: coin.vout }],
        });
        expect(old[0].settledBy).toBe(commitmentTxid);
    });

    it("refuses a function that is not a covenant", { timeout: 60000 }, async () => {
        const { keeper, contract } = await renewableContract();
        faucetOffchain(contract.address, 5000);
        const [coin] = await spendableAt(contract.pkScript, 1);

        await expect(
            arkade.renewProgramContractOutputs(keeper, [{ contract, coin, fn: "unilateral" }]),
        ).rejects.toThrow(/unilateral has no Arkade Script/);
    });
});
