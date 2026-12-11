import { describe, expect, it } from "vitest";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { base64, hex } from "@scure/base";
import { Script } from "@scure/btc-signer";
import { hash160 } from "@scure/btc-signer/utils.js";

import delegatedVtxo from "../src/script/executor/delegated_vtxo.json";
import emulatorDelegatedVtxo from "../src/script/executor/emulator/delegated_vtxo.json";
import { defaultContract, encodeVariables } from "../src/script/executor/executorTemplate";
import { VtxoScript } from "../src/script/base";
import {
    CLTVMultisigTapscript,
    ConditionMultisigTapscript,
    CSVMultisigTapscript,
} from "../src/script/tapscript";
import {
    artifactId,
    buildTemplateSpend,
    submitTemplateSpend,
    templateSources,
    type TemplateSource,
    type TemplateSpendInput,
} from "../src/template";
import { optionalPeerError } from "../src/utils/optionalPeer";
import type { OperatorProvider } from "../src/providers/ark";
import type { IndexerProvider } from "../src/providers/indexer";
import { Transaction } from "../src/utils/transaction";
import {
    ConditionWitness,
    getArkPsbtFields,
    PrevArkTxField,
    VtxoTaprootTree,
} from "../src/utils/unknownFields";

const pubkey = (byte: number) => secp256k1.getPublicKey(new Uint8Array(32).fill(byte), true);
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

// Renews a delegated VTXO into a fixed output: the one path whose signatures are all injected.
async function renewal(withEmulator = false): Promise<{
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
    const artifact = withEmulator ? emulatorDelegatedVtxo : delegatedVtxo;
    const document = payout(
        {
            name: "funds",
            contract: {
                definition: { artifact: await artifactId(artifact) },
                arguments: {
                    owner: "<owner>",
                    exitDelay: "<exit_delay>",
                    renewalWindow: "<renewal_window>",
                    maxFee: "<max_fee>",
                },
            },
            spend: { function: "renew", leaf: "renew" },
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
        const { input, source } = await renewal();
        const spend = await buildTemplateSpend(input);

        expect(spend.kind).toBe("virtual");
        expect(spend.covenant).toBe(false);
        expect(spend.checkpoints).toHaveLength(spend.arkTx.inputsLength);
        const out = spend.arkTx.getOutput(0);
        expect(hex.encode(out.script!)).toBe(`5120${program}`);
        expect(out.amount).toBe(source.amount);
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
                            arguments: { hash: "$(<preimage> OP_HASH160)" },
                        },
                        spend: {
                            function: "claim",
                            leaf: "claim",
                            witness: { preimage: "<preimage>" },
                        },
                    },
                    { preimage: "bytes32" },
                ),
            ),
            artifacts: [],
            keys: { server },
            variables: { preimage },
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

    it("marks a spend through the emulator's key as a covenant", async () => {
        const { input } = await renewal(true);
        expect((await buildTemplateSpend(input)).covenant).toBe(true);
        // Without an emulator of its own, the operator holds the key and runs the script.
        const { input: operated } = await renewal();
        expect(
            (await buildTemplateSpend({ ...operated, keys: { server, emulator: server } }))
                .covenant,
        ).toBe(false);
    });

    it("merges pre-signed checkpoints into the operator's", async () => {
        const spend = await buildTemplateSpend((await renewal()).input);
        const sig = (byte: number) =>
            [
                { pubKey: new Uint8Array(32).fill(byte), leafHash: new Uint8Array(32).fill(byte) },
                new Uint8Array(64).fill(byte),
            ] as [{ pubKey: Uint8Array; leafHash: Uint8Array }, Uint8Array];
        spend.checkpoints[0].updateInput(0, { tapScriptSig: [sig(1)] });
        const decode = (psbts: string[]) =>
            psbts.map((p) => Transaction.fromPSBT(base64.decode(p)));
        let submitted: Transaction[] = [];
        let finalized: Transaction[] = [];
        const operator = {
            submitTx: async (arkTx: string, checkpoints: string[]) => {
                submitted = decode(checkpoints);
                const signed = decode(checkpoints);
                for (const c of signed) c.updateInput(0, { tapScriptSig: [sig(2)] });
                return {
                    arkTxid: spend.arkTx.id,
                    finalArkTx: arkTx,
                    signedCheckpointTxs: signed.map((c) => base64.encode(c.toPSBT())),
                };
            },
            finalizeTx: async (_: string, checkpoints: string[]) => {
                finalized = decode(checkpoints);
            },
        } as unknown as OperatorProvider;

        expect(await submitTemplateSpend(spend, { operator })).toBe(spend.arkTx.id);
        expect(submitted[0].getInput(0).tapScriptSig).toBeUndefined();
        const merged = finalized[0].getInput(0).tapScriptSig;
        expect(merged).toHaveLength(2);
        expect(merged).toEqual(expect.arrayContaining([sig(1), sig(2)]));
    });

    it("names the missing peer", () => {
        const missing = Object.assign(
            new Error("Cannot find package '@arkade-os/template' imported from dist/template.js"),
            { code: "ERR_MODULE_NOT_FOUND" },
        );
        expect(String(optionalPeerError(missing, "@arkade-os/template", "template"))).toContain(
            "npm install --save-exact @arkade-os/template",
        );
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
