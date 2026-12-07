import { describe, it, expect, vi } from "vitest";
import { hex } from "@scure/base";
import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import { bytesToNumberBE } from "@noble/curves/utils.js";
import {
    contractHandlers,
    ContractManager,
    ExecutorContractHandler,
    InMemoryContractRepository,
    InMemoryWalletRepository,
    networks,
    type Contract,
    type ExecutorDefault,
} from "../../../src";
import { deriveContractTapscripts, extendCoinWithTapscript } from "../../../src/wallet/utils";
import { resolveUnilateralPath } from "../../../src/wallet/exit/path";
import { exitCsvOf } from "../../../src/contracts/onchainSpend";
import { sequenceToTimelock } from "../../../src/utils/timelock";
import {
    defaultTemplateId,
    defaultVariables,
    instantiate,
} from "../../../src/script/executor/executorTemplate";
import { ArkadeScript } from "../../../src/arkade/script";
import { computeArkadeScriptPublicKey } from "../../../src/arkade/tweak";
import { concatBytes } from "@scure/btc-signer/utils.js";
import vectors from "../../fixtures/executor/vectors.json";
import { createMockExtendedVtxo, createMockIndexerProvider, createMockVtxo } from "../helpers";
import type { DiscoveryDeps } from "../../../src/contracts/types";

const keys = {
    batchCosignerPubkey: vectors.batchCosignerPubkey,
    operatorPubkey: vectors.operatorPubkey,
    emulatorPubkey: vectors.emulatorPubkey,
};
const operatorXOnly = hex.decode(vectors.operatorPubkey).subarray(1);
// the variables of the vectors: 512 s and 1024 s in BIP 68, a day, 500 sats
const delegation = {
    exitDelay: 0x400001,
    renewalWindow: 86400,
    maxFee: 500,
    boardingExitDelay: 0x400002,
};

const params = (template: ExecutorDefault): Record<string, string> => ({
    template,
    owner: vectors.owner,
    exitDelay: String(delegation.exitDelay),
    renewalWindow: String(delegation.renewalWindow),
    maxFee: String(delegation.maxFee),
    ...(template === "boarding" ? { boardingExitDelay: String(delegation.boardingExitDelay) } : {}),
    batchCosignerPubKey: vectors.batchCosignerPubkey,
    serverPubKey: vectors.operatorPubkey,
    emulatorPubKey: vectors.emulatorPubkey,
});

const contractOf = (template: ExecutorDefault): Contract => {
    const script = ExecutorContractHandler.createScript(params(template));
    return {
        type: "executor",
        params: params(template),
        script: hex.encode(script.pkScript),
        address: script.address("tark", operatorXOnly).encode(),
        state: "active",
        createdAt: 0,
    };
};

const leaves = (template: ExecutorDefault) =>
    vectors[template].tapscripts.map((s) => hex.decode(s));
const script = (leaf: [unknown, Uint8Array]) => leaf[1].subarray(0, -1);

describe("ExecutorContractHandler", () => {
    it("is registered under type 'executor' and counts as generic spending", () => {
        expect(contractHandlers.get("executor")).toBe(ExecutorContractHandler);
        expect(ExecutorContractHandler.isGenericallySpendable?.(contractOf("renewal"))).toBe(true);
    });

    it("derives the template variables of the Go engine, boarding needing its exit delay", () => {
        const owner = hex.decode(vectors.owner);
        expect(defaultVariables("renewal", owner, delegation)).toEqual(vectors.renewal.variables);
        expect(defaultVariables("boarding", owner, delegation)).toEqual(vectors.boarding.variables);
        const { boardingExitDelay: _, ...renewalOnly } = delegation;
        expect(() => defaultVariables("boarding", owner, renewalOnly)).toThrow(
            "boarding needs an exit delay",
        );
    });

    it("derives the renewal leaves and address of the Go engine", () => {
        const s = ExecutorContractHandler.createScript(params("renewal"));
        expect(s.scripts.map((l) => hex.encode(l))).toEqual(vectors.renewal.tapscripts);
        expect(hex.encode(s.pkScript)).toBe(vectors.renewal.pkScript);
        expect(s.address("tark", operatorXOnly).encode()).toBe(vectors.renewal.address);
    });

    it("derives the boarding leaves and onchain address of the Go engine", () => {
        const s = ExecutorContractHandler.createScript(params("boarding"));
        expect(s.scripts.map((l) => hex.encode(l))).toEqual(vectors.boarding.tapscripts);
        expect(s.onchainAddress(networks.regtest)).toBe(vectors.boarding.address);
    });

    it("pushes a pubkey into an Arkade script x-only", () => {
        const owner = hex.decode(vectors.owner);
        const doc = {
            inputs: [
                {
                    contract: {
                        definition: {
                            contractName: "PubkeyCovenant",
                            constructorInputs: [{ name: "owner", type: "pubkey" }],
                            functions: [
                                {
                                    name: "pay",
                                    arkade: { inputs: [], asm: ["<owner>", "OP_DROP", "OP_1"] },
                                    leaves: [
                                        {
                                            name: "pay",
                                            asm: [
                                                "<OPERATOR_KEY>",
                                                "OP_CHECKSIGVERIFY",
                                                "<EMULATOR_KEY:pay>",
                                                "OP_CHECKSIG",
                                            ],
                                        },
                                    ],
                                },
                            ],
                        },
                        arguments: { owner: "<owner>" },
                    },
                },
            ],
            outputs: [],
        };
        const covenant = concatBytes(
            ArkadeScript.encode([owner.subarray(1)]),
            new Uint8Array([0x75, 0x51]),
        );
        const tweaked = computeArkadeScriptPublicKey(hex.decode(vectors.emulatorPubkey), covenant);
        const [leaf] = instantiate(doc, doc.inputs[0].contract, { owner }, keys).scripts;
        expect(hex.encode(leaf)).toBe(
            `20${vectors.operatorPubkey.slice(2)}ad20${hex.encode(tweaked)}ac`,
        );
    });

    it("reads a row stored before the key rename and writes it back under the new name", () => {
        const { batchCosignerPubKey, ...rest } = params("renewal");
        const typed = ExecutorContractHandler.deserializeParams({
            ...rest,
            cosignerPubKey: batchCosignerPubKey,
        });
        expect(ExecutorContractHandler.serializeParams(typed)).toEqual(params("renewal"));
    });

    it("round-trips its params and refuses unknown templates, x-only keys and bad numbers", () => {
        for (const template of ["renewal", "boarding"] as const) {
            const p = params(template);
            const typed = ExecutorContractHandler.deserializeParams(p);
            expect(ExecutorContractHandler.serializeParams(typed)).toEqual(p);
        }
        const p = params("renewal");
        expect(() =>
            ExecutorContractHandler.deserializeParams({ ...p, template: "renewal_watch" }),
        ).toThrow(/unknown executor template/);
        expect(() =>
            ExecutorContractHandler.deserializeParams({ ...p, owner: vectors.owner.slice(2) }),
        ).toThrow(/compressed/);
        expect(() => ExecutorContractHandler.deserializeParams({ ...p, maxFee: "-1" })).toThrow(
            /maxFee/,
        );
        expect(() =>
            ExecutorContractHandler.deserializeParams({
                ...params("boarding"),
                boardingExitDelay: "",
            }),
        ).toThrow(/boardingExitDelay/);
    });

    it.each(["renewal", "boarding"] as const)(
        "spends %s through the wallet's own functions, never the function with Arkade Script",
        (template) => {
            const contract = contractOf(template);
            const s = ExecutorContractHandler.createScript(contract.params);
            const [forfeit, exit, covenant] = leaves(template);
            const all = (collaborative: boolean) =>
                ExecutorContractHandler.getAllSpendingPaths(s, contract, {
                    collaborative,
                    currentTime: 0,
                }).map((p) => script(p.leaf));

            expect(all(true)).toEqual([forfeit, exit]);
            expect(all(false)).toEqual([exit]);
            expect([...all(true), ...all(false)]).not.toContainEqual(covenant);
            const selected = ExecutorContractHandler.selectPath(s, contract, {
                collaborative: true,
                currentTime: 0,
            });
            expect(selected && script(selected.leaf)).toEqual(forfeit);
        },
    );

    it("gates the exit on its CSV", () => {
        const contract = contractOf("renewal");
        const s = ExecutorContractHandler.createScript(contract.params);
        const confirmedAt = 1_700_000_000;
        const at = (seconds: number) => ({
            collaborative: false,
            currentTime: (confirmedAt + seconds) * 1000,
            chainTime: confirmedAt + seconds,
            vtxo: createMockVtxo({
                status: { confirmed: true, block_time: confirmedAt, block_height: 100 },
            }),
        });
        expect(ExecutorContractHandler.selectPath(s, contract, at(10))).toBeNull();
        const path = ExecutorContractHandler.selectPath(s, contract, at(600));
        expect(path && script(path.leaf)).toEqual(leaves("renewal")[1]);
        expect(path?.sequence).toBe(delegation.exitDelay);
    });

    it("gives the onchain cosign preflight each template's exit CSV", () => {
        expect(exitCsvOf(contractOf("renewal"))).toEqual(sequenceToTimelock(delegation.exitDelay));
        expect(exitCsvOf(contractOf("boarding"))).toEqual(
            sequenceToTimelock(delegation.boardingExitDelay),
        );
    });

    it("pre-signs an unroll of a delegated coin through the owner exit", async () => {
        const contract = contractOf("renewal");
        const repository = new InMemoryContractRepository();
        await repository.saveContract(contract);
        const resolved = await resolveUnilateralPath({
            vtxo: { txid: "00".repeat(32), vout: 0, tapTree: new Uint8Array() },
            scriptHex: contract.script,
            contractRepository: repository,
            currentTime: Date.now(),
        });
        expect(script(resolved.selection.leaf)).toEqual(leaves("renewal")[1]);
        expect(resolved.selection.sequence).toBe(delegation.exitDelay);
    });
});

describe("an Executor contract the operator signs alone", () => {
    const operatorOnly = (template: ExecutorDefault): Contract => {
        const { emulatorPubKey: _, ...p } = params(template);
        const s = ExecutorContractHandler.createScript(p);
        return { ...contractOf(template), params: p, script: hex.encode(s.pkScript) };
    };
    const paths = (template: ExecutorDefault, contract = operatorOnly(template)) =>
        ExecutorContractHandler.getAllSpendingPaths(
            ExecutorContractHandler.createScript(contract.params),
            contract,
            { collaborative: true, currentTime: 0 },
        );

    it.each(["renewal", "boarding"] as const)(
        "derives the %s leaves, script and template id of the Go engine",
        (template) => {
            const { params: p, script: pkScript } = operatorOnly(template);
            const s = ExecutorContractHandler.createScript(p);
            expect(s.scripts.map((l) => hex.encode(l))).toEqual(
                vectors.operatorOnly[template].tapscripts,
            );
            expect(pkScript).toBe(vectors.operatorOnly[template].pkScript);
            expect(defaultTemplateId(template, {})).toBe(vectors.operatorOnly[template].templateId);
            const typed = ExecutorContractHandler.deserializeParams(p);
            expect(ExecutorContractHandler.serializeParams(typed)).toEqual(p);
        },
    );

    it.each(["renewal", "boarding"] as const)(
        "reveals through forfeit the hash that tweaks the operator's key in the %s function, never through the exit",
        (template) => {
            const [forfeit, exit] = paths(template);
            expect(exit.operatorKeyTweaks).toBeUndefined();
            const [hash, ...others] = forfeit.operatorKeyTweaks!;
            const { Point } = secp256k1;
            const tweaked = schnorr.utils
                .lift_x(bytesToNumberBE(operatorXOnly))
                .add(Point.BASE.multiply(bytesToNumberBE(hash) % Point.CURVE().n));
            expect(others).toEqual([]);
            expect(`20${hex.encode(schnorr.utils.pointToBytes(tweaked))}ac`).toBe(
                vectors.operatorOnly[template].tapscripts[0],
            );
            for (const path of paths(template, contractOf(template))) {
                expect(path.operatorKeyTweaks).toBeUndefined();
            }
        },
    );

    it("carries the hash on the deposits and coins the wallet spends itself", async () => {
        const [forfeit] = paths("boarding");
        const deposit = extendCoinWithTapscript(
            ExecutorContractHandler.createScript(operatorOnly("boarding").params),
            { txid: "aa".repeat(32), vout: 0, value: 1000, status: { confirmed: true } },
        );
        expect(deposit.operatorKeyTweaks).toEqual(forfeit.operatorKeyTweaks);

        for (const [contract, reveals] of [
            [operatorOnly("renewal"), true],
            [contractOf("renewal"), false],
        ] as const) {
            const contractRepository = new InMemoryContractRepository();
            await contractRepository.saveContract(contract);
            const manager = await ContractManager.create({
                indexerProvider: createMockIndexerProvider(),
                contractRepository,
                walletRepository: new InMemoryWalletRepository(),
            });
            const { operatorKeyTweaks: _, ...leaves } = deriveContractTapscripts(contract);
            const [coin] = await manager.withOperatorKeyTweaks([
                createMockExtendedVtxo({ script: contract.script, ...leaves }),
            ]);
            expect(coin.operatorKeyTweaks).toEqual(
                reveals ? paths("renewal")[0].operatorKeyTweaks : undefined,
            );
            manager.dispose?.();
        }
    });
});

describe("ExecutorContractHandler.discoverRange", () => {
    // the vectors' owner is 2G; 3G owns nothing
    const owned = `tr(${vectors.owner.slice(2)})`;
    const other = "tr(f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9)";
    const entries = [
        { index: 0, descriptor: other },
        { index: 1, descriptor: owned },
    ];

    function depsWith(found: { renewal?: boolean; boarding?: boolean }): DiscoveryDeps {
        const indexerProvider = createMockIndexerProvider();
        indexerProvider.getVtxos = vi.fn(async ({ scripts }: { scripts?: string[] }) => ({
            vtxos:
                found.renewal && scripts?.includes(vectors.renewal.pkScript)
                    ? [createMockVtxo({ script: vectors.renewal.pkScript })]
                    : [],
        })) as never;
        return {
            indexerProvider,
            onchainProvider: {
                getTransactions: vi.fn(async (address: string) =>
                    found.boarding && address === vectors.boarding.address
                        ? [{ txid: "aa".repeat(32), vout: [], status: { confirmed: true } }]
                        : [],
                ),
            } as never,
            network: { hrp: "tark" },
            onchainNetwork: networks.regtest,
            serverPubKey: operatorXOnly,
            csvTimelocks: [],
            executorWatches: [{ keys, params: delegation }],
        };
    }

    it.each([
        ["boarded coins at its renewal contract", { renewal: true }],
        ["boarding history alone, no coin left and none boarded yet", { boarding: true }],
    ])("finds both contracts of a rotated key's watch from %s", async (_, found) => {
        const out = await ExecutorContractHandler.discoverRange!(entries, depsWith(found));
        expect(out.get(0)).toEqual([]);
        const contracts = out.get(1)!;
        expect(contracts.map((c) => c.script)).toEqual([
            vectors.renewal.pkScript,
            vectors.boarding.pkScript,
        ]);
        expect(contracts[0].address).toBe(vectors.renewal.address);
        expect(contracts.map((c) => c.scope)).toEqual(["offchain", "onchain"]);
        expect(contracts.map((c) => c.metadata)).toEqual([
            { signingDescriptor: owned },
            { signingDescriptor: owned },
        ]);
    });

    it("answers every index empty without delegations, asking nothing", async () => {
        const deps = { ...depsWith({ renewal: true }), executorWatches: undefined };
        const out = await ExecutorContractHandler.discoverRange!(entries, deps);
        expect([...out.entries()]).toEqual([
            [0, []],
            [1, []],
        ]);
        expect(deps.indexerProvider.getVtxos).not.toHaveBeenCalled();
    });
});
