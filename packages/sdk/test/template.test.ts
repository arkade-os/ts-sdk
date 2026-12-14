import { describe, expect, it } from "vitest";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { base64, hex } from "@scure/base";
import { Script } from "@scure/btc-signer";
import { hash160 } from "@scure/btc-signer/utils.js";

import renewDocument from "../src/script/executor/renew.json";
import delegatedVtxo from "../src/script/executor/delegated_vtxo.json";
import emulatorDelegatedVtxo from "../src/script/executor/emulator/delegated_vtxo.json";
import {
    DEFAULT_TEMPLATE_IDS,
    defaultContract,
    encodeVariables,
} from "../src/script/executor/executorTemplate";
import { scriptFromTapLeafScript, VtxoScript } from "../src/script/base";
import { programFromArtifact } from "../src/arkade/artifact";
import type { CompilerArtifact } from "../src/compiler";
import { ArkadeProgramScript } from "../src/arkade/program";
import {
    CLTVMultisigTapscript,
    ConditionMultisigTapscript,
    CSVMultisigTapscript,
    MultisigTapscript,
} from "../src/script/tapscript";
import {
    artifactId,
    buildTemplateSpend,
    legacyOperatorTemplate,
    templateId,
    submitTemplateSpend,
    templateSources,
    type TemplateSource,
    type TemplateSpendInput,
} from "../src/template";
import { SingleKey } from "../src/identity/singleKey";
import { verifyTapscriptSignatures } from "../src/utils/arkTransaction";
import type { OperatorProvider } from "../src/providers/ark";
import type { EmulatorProvider } from "../src/providers/emulator";
import type { IndexerProvider } from "../src/providers/indexer";
import { Transaction } from "../src/utils/transaction";
import {
    ConditionWitness,
    getArkPsbtFields,
    OperatorKeyTweak,
    PrevArkTxField,
    VtxoTaprootTree,
} from "../src/utils/unknownFields";

const pubkey = (byte: number) => secp256k1.getPublicKey(new Uint8Array(32).fill(byte), true);
const signer = (byte: number) => SingleKey.fromPrivateKey(new Uint8Array(32).fill(byte));
const server = pubkey(1);
const owner = pubkey(2);
const emulator = pubkey(3);
const program = "ab".repeat(32);
const checkpointTapscript = CSVMultisigTapscript.encode({
    timelock: { type: "blocks", value: 144n },
    pubkeys: [server.subarray(1)],
}).script;

/** An output of `amount` at `pkScript`, created by a transaction the source carries. */
function sourceAt(pkScript: Uint8Array, amount: bigint): TemplateSource {
    const tx = new Transaction({ version: 3 });
    tx.addInput({ txid: new Uint8Array(32).fill(7), index: 0 });
    tx.addOutput({ script: pkScript, amount });
    return { txid: tx.id, vout: 0, tx: hex.encode(tx.toBytes()), amount };
}

function payout(input: object, variables: Record<string, string>) {
    return {
        format: "template/v1",
        type: "virtual",
        variables,
        inputs: [input],
        outputs: [{ name: "payout", value: { from: "funds" }, locking: `5120${program}` }],
    };
}

// Spends a delegated VTXO into a fixed output: `forfeit` needs the owner's signature, `renew` only
// injected ones.
async function delegated(
    leaf: "forfeit" | "renew",
    withEmulator = false,
): Promise<{
    input: TemplateSpendInput;
    source: TemplateSource;
}> {
    const params = { exitDelay: 144, renewalWindow: 86_400, maxFee: 1_000 };
    const contract = defaultContract(
        "renewal",
        {
            operatorPubkey: hex.encode(server),
            batchCosignerPubkey: hex.encode(server),
            ...(withEmulator && { emulatorPubkey: hex.encode(emulator) }),
        },
        owner,
        params,
    );
    const source = sourceAt(contract.pkScript, 10_000n);
    const artifact = (withEmulator ? emulatorDelegatedVtxo : delegatedVtxo) as CompilerArtifact;
    const document = payout(
        {
            name: "funds",
            contract: {
                definition: { artifact: artifactId(artifact) },
                arguments: {
                    owner: "<owner>",
                    exitDelay: "<exit_delay>",
                    renewalWindow: "<renewal_window>",
                    maxFee: "<max_fee>",
                },
            },
            spend: { function: leaf, leaf },
        },
        { owner: "pubkey", exit_delay: "int", renewal_window: "int", max_fee: "int" },
    );
    return {
        source,
        input: {
            document,
            artifacts: [artifact],
            keys: withEmulator ? { server, emulator } : { server },
            variables: {
                owner,
                exit_delay: params.exitDelay,
                renewal_window: params.renewalWindow,
                max_fee: params.maxFee,
            },
            sources: [source],
            checkpointTapscript,
        },
    };
}

describe("@arkade-os/sdk/template", () => {
    it("encodes variables canonically", () => {
        expect(
            encodeVariables({ zero: 0, one: 1n, minus: -1, yes: true, no: false, key: owner }),
        ).toEqual({ zero: "", one: "01", minus: "81", yes: "01", no: "", key: hex.encode(owner) });
    });

    it("builds a virtual spend with checkpoints", async () => {
        const { input, source } = await delegated("forfeit");
        const spend = await buildTemplateSpend(input);

        expect(spend.kind).toBe("virtual");
        expect(spend.covenant).toBe(false);
        expect(spend.checkpoints).toHaveLength(spend.arkTx.inputsLength);
        const out = spend.arkTx.getOutput(0);
        expect(hex.encode(out.script!)).toBe(`5120${program}`);
        expect(out.amount).toBe(source.amount);
        // The `renew` covenant tweaks the operator's key in a leaf this spend does not use.
        expect(getArkPsbtFields(spend.arkTx, 0, OperatorKeyTweak)).toHaveLength(1);
        const sourceScript = Transaction.fromRaw(hex.decode(source.tx)).getOutput(0).script;
        spend.checkpoints.forEach((checkpoint, i) => {
            const input = spend.arkTx.getInput(i);
            expect(hex.encode(input.txid!)).toBe(checkpoint.id);
            expect(input.index).toBe(0);
            expect(hex.encode(checkpoint.getInput(0).txid!)).toBe(source.txid);
            expect(checkpoint.getInput(0).witnessUtxo?.script).toEqual(sourceScript);
        });
    });

    it("keeps Ark PSBT fields", async () => {
        const preimage = new Uint8Array(32).fill(9);
        const leaf = ConditionMultisigTapscript.encode({
            conditionScript: Script.encode(["HASH160", hash160(preimage), "EQUAL"]),
            pubkeys: [server.subarray(1)],
        }).script;
        const source = sourceAt(new VtxoScript([leaf]).pkScript, 5_000n);
        const definition = {
            contractName: "HashLock",
            constructorInputs: [{ name: "hash", type: "bytes20" }],
            structs: [],
            functions: [
                {
                    name: "claim",
                    leaves: [
                        {
                            name: "claim",
                            asm: [
                                "OP_HASH160",
                                "<hash>",
                                "OP_EQUAL",
                                "OP_VERIFY",
                                "<OPERATOR_KEY>",
                                "OP_CHECKSIG",
                            ],
                            witness: [
                                { name: "preimage", type: "bytes32", encoding: "raw" },
                                {
                                    name: "operatorSig",
                                    type: "signature",
                                    encoding: "schnorr-64",
                                    injected: true,
                                },
                            ],
                        },
                    ],
                },
            ],
        };
        const spend = await buildTemplateSpend({
            document: JSON.stringify(
                payout(
                    {
                        name: "funds",
                        contract: {
                            definition,
                            arguments: { hash: "<preimage_hash>" },
                        },
                        spend: {
                            function: "claim",
                            leaf: "claim",
                            witness: { preimage: "<preimage>" },
                        },
                    },
                    { preimage: "bytes32", preimage_hash: "bytes20" },
                ),
            ),
            artifacts: [],
            keys: { server },
            variables: { preimage, preimage_hash: hash160(preimage) },
            sources: [source],
            checkpointTapscript,
        });

        const arkTx = Transaction.fromPSBT(spend.arkTx.toPSBT());
        expect(getArkPsbtFields(arkTx, 0, ConditionWitness)).toEqual([[preimage]]);
        expect(getArkPsbtFields(arkTx, 0, VtxoTaprootTree)).toHaveLength(1);
        expect(getArkPsbtFields(arkTx, 0, PrevArkTxField)).toEqual([hex.decode(source.tx)]);
        const checkpoint = Transaction.fromPSBT(spend.checkpoints[0].toPSBT());
        expect(getArkPsbtFields(checkpoint, 0, ConditionWitness)).toEqual([[preimage]]);
    });

    it("carries the builder's locktime", async () => {
        const lockTime = 800_000;
        const leaf = CLTVMultisigTapscript.encode({
            absoluteTimelock: BigInt(lockTime),
            pubkeys: [server.subarray(1)],
        }).script;
        const asm = [
            `${lockTime}`,
            "OP_CHECKLOCKTIMEVERIFY",
            "OP_DROP",
            "<OPERATOR_KEY>",
            "OP_CHECKSIG",
        ];
        const witness = [
            { name: "operatorSig", type: "signature", encoding: "schnorr-64", injected: true },
        ];
        const contract = {
            definition: {
                contractName: "Refund",
                constructorInputs: [],
                structs: [],
                functions: [{ name: "refund", leaves: [{ name: "refund", asm, witness }] }],
            },
            arguments: {},
        };
        const input = { name: "funds", contract, spend: { function: "refund", leaf: "refund" } };
        // The onchain spend is the builder's own transaction; the virtual one is rebuilt.
        for (const type of ["virtual", "onchain"] as const) {
            const document = {
                ...payout(input, {}),
                type,
                ...(type === "onchain" && { fees: { from: "funds", max: 1_000 } }),
            };
            const { arkTx } = await buildTemplateSpend({
                document,
                artifacts: [],
                keys: { server },
                variables: {},
                sources: [sourceAt(new VtxoScript([leaf]).pkScript, 5_000n)],
                fee: { onchainFeeRate: 1, dust: 330n },
                checkpointTapscript,
            });
            expect(arkTx.lockTime).toBe(lockTime);
            expect(arkTx.getInput(0).sequence).toBe(0xfffffffe);
        }
    });

    it("binds the operator's exit delay in a leaf the spend does not take", async () => {
        const exitDelay = 144n;
        const exit = CSVMultisigTapscript.encode({
            timelock: { type: "blocks", value: exitDelay },
            pubkeys: [owner.subarray(1)],
        }).script;
        const claim = MultisigTapscript.encode({ pubkeys: [server.subarray(1)] }).script;
        const witness = [
            { name: "operatorSig", type: "signature", encoding: "schnorr-64", injected: true },
        ];
        const definition = {
            contractName: "Exitable",
            constructorInputs: [{ name: "owner", type: "pubkey" }],
            structs: [],
            functions: [
                {
                    name: "claim",
                    leaves: [{ name: "claim", asm: ["<OPERATOR_KEY>", "OP_CHECKSIG"], witness }],
                },
                {
                    name: "exit",
                    leaves: [
                        {
                            name: "exit",
                            asm: [
                                "<OPERATOR_EXIT_DELAY>",
                                "OP_CHECKSEQUENCEVERIFY",
                                "OP_DROP",
                                "<owner>",
                                "OP_CHECKSIG",
                            ],
                            witness: [
                                { name: "ownerSig", type: "signature", encoding: "schnorr-64" },
                            ],
                        },
                    ],
                },
            ],
        };
        const input = {
            name: "funds",
            contract: { definition, arguments: { owner: "<owner>" } },
            spend: { function: "claim", leaf: "claim" },
        };
        const build = (keys: TemplateSpendInput["keys"]) =>
            buildTemplateSpend({
                document: payout(input, { owner: "pubkey" }),
                artifacts: [],
                keys,
                variables: { owner },
                sources: [sourceAt(new VtxoScript([claim, exit]).pkScript, 5_000n)],
                checkpointTapscript,
            });

        await expect(build({ server })).rejects.toThrow(/missing operator exit delay/);
        const { arkTx } = await build({ server, exitDelay });
        expect(hex.encode(arkTx.getOutput(0).script!)).toBe(`5120${program}`);
    });

    it("marks a spend through the emulator's key as a covenant", async () => {
        const { input } = await delegated("renew", true);
        expect((await buildTemplateSpend(input)).covenant).toBe(true);
        // Without an emulator of its own, the operator holds the key and runs the script.
        const { input: operated } = await delegated("renew");
        expect(
            (await buildTemplateSpend({ ...operated, keys: { server, emulator: server } }))
                .covenant,
        ).toBe(false);
    });

    it("submits a user-signed spend with the operator's checkpoint signatures", async () => {
        const spend = await buildTemplateSpend((await delegated("forfeit")).input);
        // The owner signs offline, the ark tx and every checkpoint.
        const ownerKey = signer(2);
        const signed = {
            ...spend,
            arkTx: await ownerKey.sign(spend.arkTx),
            checkpoints: await Promise.all(spend.checkpoints.map((c) => ownerKey.sign(c))),
        };
        const decode = (psbts: string[]) =>
            psbts.map((p) => Transaction.fromPSBT(base64.decode(p)));
        let submitted: Transaction[] = [];
        let finalized: Transaction[] = [];
        const operator = {
            submitTx: async (arkTx: string, checkpoints: string[]) => {
                submitted = decode([arkTx, ...checkpoints]);
                const cosigned = await Promise.all(
                    decode(checkpoints).map((c) => signer(1).sign(c)),
                );
                return {
                    arkTxid: spend.arkTx.id,
                    finalArkTx: arkTx,
                    signedCheckpointTxs: cosigned.map((c) => base64.encode(c.toPSBT())),
                };
            },
            finalizeTx: async (_: string, checkpoints: string[]) => {
                finalized = decode(checkpoints);
            },
        } as unknown as OperatorProvider;

        expect(await submitTemplateSpend(signed, { operator })).toBe(spend.arkTx.id);
        const [ownerX, serverX] = [owner, server].map((k) => hex.encode(k.subarray(1)));
        verifyTapscriptSignatures(submitted[0], 0, [ownerX]);
        expect(submitted[1].getInput(0).tapScriptSig).toBeUndefined();
        verifyTapscriptSignatures(finalized[0], 0, [ownerX, serverX]);
    });

    it("builds a contract derived with the emulator's key beside the operator's", async () => {
        const { input } = await delegated("renew");
        const v = input.variables;
        const legacy = new ArkadeProgramScript(
            programFromArtifact(delegatedVtxo, { singleOperatorKey: false }),
            {
                operatorKey: server.subarray(1),
                owner: owner.subarray(1),
                exitDelay: BigInt(v.exit_delay as number),
                renewalWindow: BigInt(v.renewal_window as number),
                maxFee: BigInt(v.max_fee as number),
            },
            { operatorKey: server.subarray(1), emulatorKey: emulator.subarray(1) },
        );
        const funds = {
            ...input,
            keys: { server, emulator },
            sources: [sourceAt(legacy.pkScript, 10_000n)],
        };

        await expect(buildTemplateSpend(funds)).rejects.toThrow(
            /source script differs from the contract/,
        );
        const spend = await buildTemplateSpend({ ...funds, singleOperatorKey: false });
        expect(spend.covenant).toBe(true);
        const renew = legacy.compiled.find((f) => f.name === "renew")!;
        expect(scriptFromTapLeafScript(spend.arkTx.getInput(0).tapLeafScript![0])).toEqual(
            renew.leafScript,
        );
    });

    it("submits a covenant spend through the emulator, never to the operator", async () => {
        const spend = await buildTemplateSpend((await delegated("renew", true)).input);
        expect(spend.covenant).toBe(true);
        const operator = {
            submitTx: async () => {
                throw new Error("a covenant spend reached the operator");
            },
        } as unknown as OperatorProvider;
        let sent: [string, string[]] | undefined;
        const emulator = {
            submitTx: async (arkTx: string, checkpoints: string[]) => {
                sent = [arkTx, checkpoints];
                return { signedArkTx: arkTx, signedCheckpointTxs: checkpoints };
            },
        } as unknown as EmulatorProvider;

        await expect(submitTemplateSpend(spend, { operator })).rejects.toThrow(
            /a covenant spend needs an emulator provider/,
        );
        expect(await submitTemplateSpend(spend, { operator, emulator })).toBe(spend.arkTx.id);
        expect(sent).toEqual([
            base64.encode(spend.arkTx.toPSBT()),
            spend.checkpoints.map((c) => base64.encode(c.toPSBT())),
        ]);
    });

    it("refuses a proof template", async () => {
        const { input } = await delegated("forfeit");
        const proof = { ...(input.document as object), type: "proof" };
        await expect(buildTemplateSpend({ ...input, document: proof })).rejects.toMatchObject({
            stage: "build",
            code: "unsupported",
            message: expect.stringMatching(/proof template is not built/),
        });
    });

    it("computes ids synchronously", () => {
        expect(artifactId(delegatedVtxo)).toBe(
            "5b5dbca392888e75dd9de2b026afc0eaaac4af5bbc1c7261b700626f2a828f1a",
        );
        expect(templateId(renewDocument)).toBe(DEFAULT_TEMPLATE_IDS.renewal);
    });

    it("refuses a document with a duplicate key as an invalid template", () => {
        expect(() => legacyOperatorTemplate('{"a":1,"a":2}', [])).toThrow(/decode: .*duplicate/i);
    });

    it("spells out <OPERATOR_KEY:f> for an executor beside an emulator", () => {
        const { document, artifacts } = legacyOperatorTemplate(renewDocument, [delegatedVtxo]);
        const [artifact] = artifacts.map((a) => JSON.parse(a));
        const renew = artifact.functions
            .find((f: { name: string }) => f.name === "renew")
            .leaves.find((l: { name: string }) => l.name === "renew");
        expect(renew.asm.join(" ")).toContain(
            "<OPERATOR_KEY> OP_CHECKSIGVERIFY <EMULATOR_KEY:renew> OP_CHECKSIG",
        );
        const referenced = JSON.stringify(JSON.parse(document));
        expect(referenced).toContain(artifactId(artifacts[0]));
        expect(referenced).not.toContain(artifactId(delegatedVtxo));
        expect(templateId(document)).not.toBe(templateId(renewDocument));
    });

    it("refuses an int beyond the script number range", async () => {
        const { input } = await delegated("forfeit");
        await expect(
            buildTemplateSpend({ ...input, variables: { ...input.variables, max_fee: 2 ** 60 } }),
        ).rejects.toMatchObject({
            stage: "bind",
            code: "invalid_variables",
            message: expect.stringMatching(/max_fee/),
        });
    });

    it("refuses a non-integer number variable", async () => {
        const { input } = await delegated("forfeit");
        for (const n of [Number.NaN, 1.5]) {
            await expect(
                buildTemplateSpend({ ...input, variables: { ...input.variables, max_fee: n } }),
            ).rejects.toMatchObject({
                stage: "bind",
                code: "invalid_variables",
                message: expect.stringMatching(/variable max_fee/),
            });
        }
    });

    it("templateSources reads creating txs", async () => {
        const creating = new Transaction({ version: 3 });
        creating.addInput({ txid: new Uint8Array(32).fill(7), index: 0 });
        creating.addOutput({ script: hex.decode(`5120${program}`), amount: 4_000n });
        creating.addOutput({ script: hex.decode(`5120${program}`), amount: 6_000n });
        const expiresAt = new Date(1_900_000_000_000);
        const indexer = {
            getVtxos: async () => ({
                vtxos: [{ txid: creating.id, vout: 1, value: 6_000, expiresAt }],
            }),
            getVirtualTxs: async () => ({ txs: [base64.encode(creating.toPSBT())] }),
        } as unknown as IndexerProvider;

        const [source] = await templateSources(indexer, [{ txid: creating.id, vout: 1 }]);

        expect(Transaction.fromRaw(hex.decode(source.tx)).id).toBe(creating.id);
        expect(source).toMatchObject({ txid: creating.id, vout: 1, amount: 6_000n });
        expect(source.expiry).toBe(1_900_000_000);
    });
});
