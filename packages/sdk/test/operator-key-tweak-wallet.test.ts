import { describe, expect, it, vi } from "vitest";
import { base64, hex } from "@scure/base";
import {
    arkade,
    ArkadeContractHandler,
    OperatorKeyTweak,
    ContractManager,
    getArkPsbtFields,
    InMemoryContractRepository,
    InMemoryWalletRepository,
    networks,
    ProviderUnavailableError,
    SingleKey,
    Wallet,
    type Contract,
    type ExtendedVirtualCoin,
    type IndexerProvider,
    ESPLORA_URL,
    EsploraProvider,
} from "../src";
import { Transaction } from "../src/utils/transaction";
import { prepareOwnedInput } from "../src/contracts/onchainSpend";
import { SQLiteWalletRepository } from "../src/repositories/sqlite/walletRepository";
import { collectScriptVtxos } from "../src/repositories/walletRepository";
import { deriveContractTapscripts, extendVirtualCoinForContract } from "../src/wallet/utils";
import { createNodeSQLExecutor } from "../../../config/test-helpers/nodeSqlExecutor";
import { jsonResponse } from "./helpers/response";
import { MockEventSource } from "./mocks/eventSource";
import { createMockExtendedVtxo, TEST_PUB_KEY, TEST_SERVER_PUB_KEY } from "./contracts/helpers";

const { mockFetch } = vi.hoisted(() => ({ mockFetch: vi.fn() }));

vi.mock("../src/utils/fetch", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../src/utils/fetch")>()),
    fetch: mockFetch,
    baseFetch: mockFetch,
}));

const ARK_INFO = {
    signerPubkey: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
    forfeitPubkey: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
    batchExpiry: 144n,
    unilateralExitDelay: 144n,
    boardingExitDelay: 144n,
    roundInterval: 144n,
    network: "mutinynet",
    dust: 1000n,
    forfeitAddress: "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx",
    checkpointTapscript:
        "039d0440b2752079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798ac",
};

const EMULATOR_KEY = hex.decode("f8352deebdf5658d95875d89656112b1dd150f176c702eea4f91a91527e48e26");
const RECEIVER = hex.decode("79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798");
const AMOUNT = 9_000n;
const VALUE = 10_000;

const payTo = [
    "DUP",
    "INSPECTOUTPUTSCRIPTPUBKEY",
    1,
    "EQUALVERIFY",
    "$receiver",
    "EQUALVERIFY",
    "INSPECTOUTPUTVALUE",
    "$amount",
    "EQUAL",
] as arkade.AsmToken[];

const args = {
    receiver: RECEIVER,
    amount: AMOUNT,
    server: TEST_SERVER_PUB_KEY,
    user: TEST_PUB_KEY,
};
const PAY_HASH = arkade.arkadeScriptHash(arkade.resolveAsm(payTo, args));

const params = [
    { name: "receiver", type: "pubkey" },
    { name: "amount", type: "int" },
    { name: "server", type: "pubkey" },
    { name: "user", type: "pubkey" },
] as const;

/** `pay` names the operator key only tweaked by its Arkade Script: a `collab` spend reveals it. */
const tweakOnly = {
    version: 1,
    params,
    functions: {
        collab: { tapscript: { signers: ["$user", "$server"] } },
        pay: {
            tapscript: { signers: [{ tweak: "$server", fn: "pay" }], emulator: null },
            arkadeScript: { asm: payTo },
        },
    },
} as unknown as arkade.Program;

const plainOperatorKey = {
    version: 1,
    params,
    functions: {
        collab: { tapscript: { signers: ["$user", "$server"] } },
        pay: { tapscript: { signers: ["$server"] }, arkadeScript: { asm: payTo } },
    },
} as unknown as arkade.Program;

/** `tweakOnly` with a second leaf a wallet may spend through, and a unilateral exit. */
const secondLeaf = {
    ...tweakOnly,
    functions: {
        ...(tweakOnly as unknown as { functions: object }).functions,
        collab2: { tapscript: { signers: ["$user", "$server"], cltv: 500_000_001n } },
        exit: { tapscript: { signers: ["$user"], csv: { type: "blocks", value: 10n } } },
    },
} as unknown as arkade.Program;

function contractFor(program: arkade.Program): Contract {
    const serialized = ArkadeContractHandler.serializeParams({
        program,
        args,
        operatorKey: TEST_SERVER_PUB_KEY,
        userKey: TEST_PUB_KEY,
        emulatorKey: EMULATOR_KEY,
    });
    const script = ArkadeContractHandler.createScript(serialized);
    return {
        type: "arkade",
        params: serialized,
        script: hex.encode(script.pkScript),
        address: script.address(networks.mutinynet.hrp, TEST_SERVER_PUB_KEY).encode(),
        state: "active",
        createdAt: 1,
        metadata: { genericallySpendable: true },
    };
}

// Offline: the repository rows stand in for a sync, as in spendability-gate.test.ts.
const offlineIndexer = () =>
    ({
        getVtxos: async () => {
            throw new ProviderUnavailableError("operator down");
        },
        subscribeForScripts: async () => "sub-1",
        unsubscribeForScripts: async () => undefined,
        getSubscription: async function* () {},
    }) as unknown as IndexerProvider;

async function seededWallet(program: arkade.Program) {
    mockFetch.mockImplementation(async (url: string) => {
        if (url.includes("/info")) return jsonResponse(ARK_INFO);
        if (url.includes("subscri")) return jsonResponse({ subscriptionId: "sub-1" });
        return jsonResponse([]);
    });
    vi.stubGlobal("EventSource", MockEventSource);

    const contract = contractFor(program);
    const walletRepository = new InMemoryWalletRepository();
    const contractRepository = new InMemoryContractRepository();
    await contractRepository.saveContract(contract);
    const vtxoScript = ArkadeContractHandler.createScript(contract.params);
    await walletRepository.saveVtxos(contract.address, [
        createMockExtendedVtxo({
            txid: "cd".repeat(32),
            vout: 0,
            value: VALUE,
            script: contract.script,
            ...deriveContractTapscripts(contract),
        }),
    ]);

    const wallet = await Wallet.create({
        onchainProvider: new EsploraProvider(ESPLORA_URL.mutinynet),
        // Key 1: its x-only pubkey is TEST_PUB_KEY, the program's `$user`, so the
        // router can actually sign the contract's `collab` function.
        identity: SingleKey.fromHex("00".repeat(31) + "01"),
        indexerProvider: offlineIndexer(),
        storage: { walletRepository, contractRepository },
        oneShotSubmit: false,
    });
    return { wallet, contract, vtxoScript };
}

const coinOf = async (wallet: Wallet, contract: Contract): Promise<ExtendedVirtualCoin> => {
    const [coin] = (await wallet.getVtxos()).filter((v) => v.script === contract.script);
    expect(coin).toBeDefined();
    return coin;
};

/** `coin` as another store hands it over when it is spent through `fn`: without tweaks. */
function spentThrough(
    contract: Contract,
    coin: ExtendedVirtualCoin,
    fn: string,
): ExtendedVirtualCoin {
    const leaf = ArkadeContractHandler.createScript(contract.params).functionByName(fn)!;
    const { operatorKeyTweaks: _, ...bare } = coin;
    return {
        ...bare,
        forfeitTapLeafScript: leaf.tapLeafScript,
        proofTapLeafScript: leaf.tapLeafScript,
    };
}

const mockCoin = (contract: Contract) =>
    createMockExtendedVtxo({
        txid: "ab".repeat(32),
        vout: 0,
        value: VALUE,
        script: contract.script,
        ...deriveContractTapscripts(contract),
    });

async function managerFor(contract: Contract) {
    const contractRepository = new InMemoryContractRepository();
    await contractRepository.saveContract(contract);
    return ContractManager.create({
        indexerProvider: offlineIndexer(),
        contractRepository,
        walletRepository: new InMemoryWalletRepository(),
    });
}

const output = { script: new Uint8Array([0x51, 0x20, ...RECEIVER]), amount: BigInt(VALUE - 500) };

describe("arkadetweak on wallet-level spends", () => {
    it("annotation carries the contract's operator key tweaks", () => {
        expect(deriveContractTapscripts(contractFor(tweakOnly)).operatorKeyTweaks).toEqual([
            PAY_HASH,
        ]);
        expect(
            deriveContractTapscripts(contractFor(plainOperatorKey)).operatorKeyTweaks,
        ).toBeUndefined();
    });

    it("stamps the tweaks onto the coins read back for spending", async () => {
        const { wallet, contract } = await seededWallet(tweakOnly);
        expect((await coinOf(wallet, contract)).operatorKeyTweaks).toEqual([PAY_HASH]);
    });

    it("re-derives the tweaks a column-mapped repository cannot store", async () => {
        const contract = contractFor(tweakOnly);
        const walletRepository = new SQLiteWalletRepository(createNodeSQLExecutor());
        const contractRepository = new InMemoryContractRepository();
        await contractRepository.saveContract(contract);
        await walletRepository.saveVtxos(contract.address, [
            createMockExtendedVtxo({
                txid: "ab".repeat(32),
                vout: 0,
                value: VALUE,
                script: contract.script,
                ...deriveContractTapscripts(contract),
            }),
        ]);

        const [row] = await collectScriptVtxos(walletRepository, contract.script);
        expect(row.operatorKeyTweaks).toBeUndefined();

        const manager = await ContractManager.create({
            indexerProvider: offlineIndexer(),
            contractRepository,
            walletRepository,
        });
        const [{ vtxos }] = await manager.getStoredContractsWithVtxos();
        expect(vtxos[0].operatorKeyTweaks).toEqual([PAY_HASH]);
        await manager.dispose();
    });

    it("sets OperatorKeyTweak on the virtual transaction's input of an offchain send, never on its checkpoint", async () => {
        const { wallet, contract } = await seededWallet(tweakOnly);
        const submit = vi
            .spyOn(wallet.arkProvider, "submitTx")
            .mockRejectedValue(new Error("captured"));

        await expect(
            wallet.buildAndSubmitOffchainTx([await coinOf(wallet, contract)], [output]),
        ).rejects.toThrow("captured");

        const [arkTxB64, checkpointsB64] = submit.mock.calls[0] as [string, string[]];
        const arkTx = Transaction.fromPSBT(base64.decode(arkTxB64));
        expect(getArkPsbtFields(arkTx, 0, OperatorKeyTweak)).toEqual([[PAY_HASH]]);
        const checkpoint = Transaction.fromPSBT(base64.decode(checkpointsB64[0]));
        expect(getArkPsbtFields(checkpoint, 0, OperatorKeyTweak)).toEqual([]);
    });

    it("re-derives the tweaks of an offchain send's coin that arrives without them", async () => {
        const { wallet, contract } = await seededWallet(tweakOnly);
        // As the service worker's repository read hands it over.
        const { operatorKeyTweaks: _, ...bare } = await coinOf(wallet, contract);
        const submit = vi
            .spyOn(wallet.arkProvider, "submitTx")
            .mockRejectedValue(new Error("captured"));

        await expect(wallet.buildAndSubmitOffchainTx([bare], [output])).rejects.toThrow("captured");

        const arkTx = Transaction.fromPSBT(base64.decode(submit.mock.calls[0][0] as string));
        expect(getArkPsbtFields(arkTx, 0, OperatorKeyTweak)).toEqual([[PAY_HASH]]);
    });

    it("re-derives the tweaks of a settle input that arrives without them", async () => {
        const { wallet, contract } = await seededWallet(tweakOnly);
        const { operatorKeyTweaks: _, ...bare } = await coinOf(wallet, contract);
        const register = vi
            .spyOn(wallet, "makeRegisterIntentSignature")
            .mockRejectedValue(new Error("captured"));

        await expect(
            wallet.settle({
                inputs: [bare],
                outputs: [{ address: await wallet.getAddress(), amount: BigInt(VALUE) }],
            }),
        ).rejects.toThrow("captured");

        const [inputs] = register.mock.calls[0];
        expect((inputs[0] as ExtendedVirtualCoin).operatorKeyTweaks).toEqual([PAY_HASH]);
    });

    it("leaves a coin spent through another leaf without the derived tweaks", async () => {
        const contract = contractFor(tweakOnly);
        const contractRepository = new InMemoryContractRepository();
        await contractRepository.saveContract(contract);
        const manager = await ContractManager.create({
            indexerProvider: offlineIndexer(),
            contractRepository,
            walletRepository: new InMemoryWalletRepository(),
        });
        const pay = ArkadeContractHandler.createScript(contract.params).functionByName("pay")!;
        const coin = createMockExtendedVtxo({
            txid: "ab".repeat(32),
            vout: 0,
            value: VALUE,
            script: contract.script,
            ...deriveContractTapscripts(contract),
            forfeitTapLeafScript: pay.tapLeafScript,
            proofTapLeafScript: pay.tapLeafScript,
        });
        delete coin.operatorKeyTweaks;

        const [out] = await manager.withOperatorKeyTweaks([coin]);
        expect(out.operatorKeyTweaks).toBeUndefined();
        await manager.dispose();
    });

    it("re-derives the tweaks of a coin spent through another collaborative leaf", async () => {
        const contract = contractFor(secondLeaf);
        const manager = await managerFor(contract);
        const coin = spentThrough(contract, mockCoin(contract), "collab2");

        const [first] = await manager.withOperatorKeyTweaks([coin]);
        expect(first.operatorKeyTweaks).toEqual([PAY_HASH]);
        first.operatorKeyTweaks![0].fill(0);
        const [second] = await manager.withOperatorKeyTweaks([coin]);
        expect(second.operatorKeyTweaks).toEqual([PAY_HASH]);
        await manager.dispose();
    });

    it.each([
        ["a unilateral exit", "exit", "exit"],
        ["a proof leaf that differs from its forfeit leaf", "collab2", "exit"],
    ])("adds no tweaks to a coin carrying %s", async (_, forfeit, proof) => {
        const contract = contractFor(secondLeaf);
        const manager = await managerFor(contract);
        const coin = mockCoin(contract);

        const [out] = await manager.withOperatorKeyTweaks([
            {
                ...spentThrough(contract, coin, forfeit),
                proofTapLeafScript: spentThrough(contract, coin, proof).proofTapLeafScript,
            },
        ]);
        expect(out.operatorKeyTweaks).toBeUndefined();
        await manager.dispose();
    });

    it("keeps the per-leaf tweaks off annotated coins", async () => {
        const contract = contractFor(secondLeaf);
        const manager = await managerFor(contract);
        const {
            forfeitTapLeafScript: _f,
            proofTapLeafScript: _p,
            tapTree: _t,
            operatorKeyTweaks: _o,
            ...raw
        } = createMockExtendedVtxo({ script: contract.script });

        for (const coin of [
            ...(await manager.annotateVtxos([raw])),
            extendVirtualCoinForContract(raw, contract),
        ]) {
            expect(coin.operatorKeyTweaks).toEqual([PAY_HASH]);
            expect(coin).not.toHaveProperty("operatorKeyTweaksByLeaf");
        }
        await manager.dispose();
    });

    it("re-derives the tweaks of a settle input spent through another collaborative leaf", async () => {
        const { wallet, contract } = await seededWallet(secondLeaf);
        const coin = spentThrough(contract, await coinOf(wallet, contract), "collab2");
        const register = vi
            .spyOn(wallet, "makeRegisterIntentSignature")
            .mockRejectedValue(new Error("captured"));

        await expect(
            wallet.settle({
                inputs: [coin],
                outputs: [{ address: await wallet.getAddress(), amount: BigInt(VALUE) }],
            }),
        ).rejects.toThrow("captured");

        const [inputs] = register.mock.calls[0];
        expect((inputs[0] as ExtendedVirtualCoin).operatorKeyTweaks).toEqual([PAY_HASH]);
    });

    it("adds no field to an offchain send of a coin whose functions all name the plain operator key", async () => {
        const { wallet, contract } = await seededWallet(plainOperatorKey);
        const submit = vi
            .spyOn(wallet.arkProvider, "submitTx")
            .mockRejectedValue(new Error("captured"));

        await expect(
            wallet.buildAndSubmitOffchainTx([await coinOf(wallet, contract)], [output]),
        ).rejects.toThrow("captured");

        const arkTx = Transaction.fromPSBT(base64.decode(submit.mock.calls[0][0] as string));
        expect(getArkPsbtFields(arkTx, 0, OperatorKeyTweak)).toEqual([]);
    });

    it("sets OperatorKeyTweak on the proof input the coin lands on", async () => {
        const { wallet, contract } = await seededWallet(tweakOnly);
        const registration = await wallet.makeRegisterIntentSignature(
            [await coinOf(wallet, contract)],
            [output],
            [],
            [],
        );
        const proof = Transaction.fromPSBT(base64.decode(registration.proof));
        expect(getArkPsbtFields(proof, 1, OperatorKeyTweak)).toEqual([[PAY_HASH]]);
        expect(getArkPsbtFields(proof, 0, OperatorKeyTweak)).toEqual([]);
    });

    it("sets OperatorKeyTweak on the onchain input the handler's path selects", () => {
        const contract = contractFor(tweakOnly);
        const script = ArkadeContractHandler.createScript(contract.params);
        const path = ArkadeContractHandler.selectPath(script, contract, {
            collaborative: true,
            currentTime: Date.now(),
        })!;
        expect(path.operatorKeyTweaks).toEqual([PAY_HASH]);

        const tx = new Transaction({ version: 2, allowUnknown: true, allowUnknownInputs: true });
        tx.addInput({ txid: hex.decode("ef".repeat(32)), index: 0 });
        prepareOwnedInput(tx, {
            index: 0,
            coin: { value: VALUE, script: contract.script },
            path,
            tapTree: script.encode(),
        });
        expect(getArkPsbtFields(tx, 0, OperatorKeyTweak)).toEqual([[PAY_HASH]]);
    });

    it("adds no onchain field when every function names the plain operator key", () => {
        const contract = contractFor(plainOperatorKey);
        const script = ArkadeContractHandler.createScript(contract.params);
        const path = ArkadeContractHandler.selectPath(script, contract, {
            collaborative: true,
            currentTime: Date.now(),
        })!;
        expect(path.operatorKeyTweaks).toBeUndefined();

        const tx = new Transaction({ version: 2, allowUnknown: true, allowUnknownInputs: true });
        tx.addInput({ txid: hex.decode("ef".repeat(32)), index: 0 });
        prepareOwnedInput(tx, {
            index: 0,
            coin: { value: VALUE, script: contract.script },
            path,
            tapTree: script.encode(),
        });
        expect(getArkPsbtFields(tx, 0, OperatorKeyTweak)).toEqual([]);
    });

    it("hands each read its own copy of the hashes", async () => {
        const contract = contractFor(tweakOnly);
        const walletRepository = new InMemoryWalletRepository();
        const contractRepository = new InMemoryContractRepository();
        await contractRepository.saveContract(contract);
        await walletRepository.saveVtxos(contract.address, [
            createMockExtendedVtxo({
                txid: "ab".repeat(32),
                vout: 0,
                value: VALUE,
                script: contract.script,
                ...deriveContractTapscripts(contract),
            }),
        ]);
        const manager = await ContractManager.create({
            indexerProvider: offlineIndexer(),
            contractRepository,
            walletRepository,
        });

        const [{ vtxos: first }] = await manager.getStoredContractsWithVtxos();
        first[0].operatorKeyTweaks![0].fill(0);
        const [{ vtxos: second }] = await manager.getStoredContractsWithVtxos();
        expect(second[0].operatorKeyTweaks).toEqual([PAY_HASH]);
        await manager.dispose();
    });

    it("adds no tweaks to a function the operator does not cosign", () => {
        const withExit = {
            ...tweakOnly,
            functions: {
                ...(tweakOnly as unknown as { functions: object }).functions,
                exit: { tapscript: { signers: ["$user"], csv: { type: "blocks", value: 10n } } },
            },
        } as unknown as arkade.Program;
        const contract = contractFor(withExit);
        const script = ArkadeContractHandler.createScript(contract.params);

        const paths = ArkadeContractHandler.getAllSpendingPaths(script, contract, {
            collaborative: false,
            currentTime: Date.now(),
        });
        expect(paths).toHaveLength(1);
        expect(paths[0].operatorKeyTweaks).toBeUndefined();
    });
});
