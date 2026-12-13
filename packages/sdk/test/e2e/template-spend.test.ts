import { beforeAll, describe, expect, it } from "vitest";
import { base64, hex } from "@scure/base";
import { hash160 } from "@scure/btc-signer/utils.js";
import {
    arkade,
    ConditionWitness,
    EsploraProvider,
    getArkPsbtFields,
    InMemoryContractRepository,
    InMemoryWalletRepository,
    RestExecutorProvider,
    RestIndexerProvider,
    RestOperatorProvider,
    SingleKey,
    Transaction,
    UNIFIED_CLAIM_TEMPLATE_ID,
    unifiedClaimDelegation,
    UnifiedHTLC,
    Wallet,
    type Identity,
    type OperatorInfo,
    type Outpoint,
} from "../../src";
import type { CompilerArtifact } from "../../src/compiler";
import { ArkAddress } from "../../src/script/address";
import unifiedHtlc from "../../src/script/contracts/unified-htlc.json";
import { encodeVariables } from "../../src/script/executor/executorTemplate";
import unifiedClaim from "../../src/script/executor/unified_claim.json";
import {
    buildTemplateSpend,
    submitTemplateSpend,
    templateId,
    templateSources,
    type TemplateValue,
} from "../../src/template";
import { exitDelaySequence } from "../../src/utils/timelock";
import { vmIt } from "../helpers/vm";
import { ESPLORA_API_URL, faucetOnchain, OPERATOR_URL, waitFor } from "./utils";

// The Executor of the sdk-executor stack; its admin port takes template uploads.
const EXECUTOR_URL = process.env.EXECUTOR_URL ?? "http://localhost:7280";
const EXECUTOR_ADMIN_URL = process.env.EXECUTOR_ADMIN_URL ?? "http://localhost:7281";
const ESPLORA_URL = process.env.ESPLORA_URL ?? ESPLORA_API_URL;
const AMOUNT = 5_000;
const HTLC_AMOUNT = 12_000;

const reachable = await fetch(`${EXECUTOR_URL}/v1/info`)
    .then((r) => r.ok)
    .catch(() => false);
if (!reachable) {
    // the sdk-executor stack runs one: only a local run may skip
    if (process.env.CI) throw new Error(`no Executor at ${EXECUTOR_URL}`);
    console.warn(`Template spend e2e skipped: no Executor at ${EXECUTOR_URL}`);
}

// Pays its coin to `receiver_program` under an Arkade Script the operator runs, so no party signs.
// No `packets` and no `delegation`, so every Executor version normalizes it alike.
const PAYOUT = {
    format: "template/v1",
    type: "virtual",
    variables: { owner: "pubkey", receiver_program: "bytes32" },
    inputs: [
        {
            name: "funds",
            contract: {
                definition: {
                    contractName: "Payout",
                    constructorInputs: [
                        { name: "owner", type: "pubkey" },
                        { name: "receiverProgram", type: "bytes32" },
                    ],
                    structs: [],
                    functions: [
                        {
                            name: "pay",
                            arkade: {
                                inputs: [],
                                asm: [
                                    "OP_PUSHCURRENTINPUTINDEX",
                                    "OP_INSPECTOUTPUTSCRIPTPUBKEY",
                                    "1",
                                    "OP_EQUALVERIFY",
                                    "<receiverProgram>",
                                    "OP_EQUAL",
                                ],
                            },
                            leaves: [
                                {
                                    name: "pay",
                                    asm: ["<OPERATOR_KEY:pay>", "OP_CHECKSIG"],
                                    witness: [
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
                                        {
                                            name: "ownerSig",
                                            type: "signature",
                                            encoding: "schnorr-64",
                                        },
                                    ],
                                },
                            ],
                        },
                    ],
                },
                arguments: { owner: "<owner>", receiverProgram: "<receiver_program>" },
            },
            spend: { function: "pay", leaf: "pay" },
        },
    ],
    outputs: [{ name: "payout", value: { from: "funds" }, locking: "5120<receiver_program>" }],
};

const createWallet = (identity: Identity = SingleKey.fromRandomBytes()) =>
    Wallet.create({
        identity,
        arkProvider: new RestOperatorProvider(OPERATOR_URL),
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
    });

const programOf = async (wallet: Wallet) =>
    ArkAddress.decode(await wallet.getAddress()).vtxoTaprootKey;

// Each spend starts from a coin the shared sender pays to the template's contract.
describe.skipIf(!reachable).sequential("template/v1 spends by the SDK and the Executor", () => {
    const admin = new RestExecutorProvider(EXECUTOR_ADMIN_URL);
    const daemon = new RestExecutorProvider(EXECUTOR_URL);
    const operator = new RestOperatorProvider(OPERATOR_URL);
    const indexer = new RestIndexerProvider(OPERATOR_URL);
    const senderKey = SingleKey.fromRandomBytes();
    let sender: Wallet;
    let info: OperatorInfo;
    let hrp = "";

    const pay = (address: string, amount: number) =>
        sender.send({ recipients: [{ address, amount }] });

    const coinAt = async (script: string): Promise<Outpoint> => {
        let coin: Outpoint | undefined;
        await waitFor(async () => {
            const [vtxo] = (await indexer.getVtxos({ scripts: [script] })).vtxos;
            coin = vtxo && { txid: vtxo.txid, vout: vtxo.vout };
            return coin !== undefined;
        });
        return coin!;
    };

    // Built from the operator's keys alone, as the Executor's templates name them.
    const build = async (
        document: object,
        artifacts: CompilerArtifact[],
        variables: Record<string, TemplateValue>,
        coin: Outpoint,
    ) =>
        buildTemplateSpend({
            document,
            artifacts,
            keys: { server: hex.decode(info.signerPubkey), exitDelay: info.unilateralExitDelay },
            variables,
            sources: await templateSources(indexer, [coin]),
            checkpointTapscript: hex.decode(info.checkpointTapscript),
        });

    const balanceReaches = (wallet: Wallet, amount: number) =>
        waitFor(async () => (await wallet.getBalance()).available === amount, {
            timeout: 90_000,
            interval: 1_000,
        });

    beforeAll(async () => {
        info = await operator.getInfo();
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
        hrp = ArkAddress.decode(await sender.getAddress()).hrp;
    }, 180_000);

    it("registers the template under the id the SDK computes", async () => {
        expect((await admin.registerTemplate(PAYOUT)).id).toBe(templateId(PAYOUT));
    });

    it("the executor spends it", { timeout: 120_000 }, async () => {
        const receiver = await createWallet();
        const delegation = await daemon.registerDelegation(
            templateId(PAYOUT),
            encodeVariables({
                owner: await SingleKey.fromRandomBytes().compressedPublicKey(),
                receiver_program: await programOf(receiver),
            }),
        );
        await pay(delegation.inputs[0].address, AMOUNT);
        await balanceReaches(receiver, AMOUNT);
    });

    it("the SDK spends it", { timeout: 120_000 }, async () => {
        const receiver = await createWallet();
        // another owner than the Executor's delegation, so the Executor does not watch this coin
        const owner = await SingleKey.fromRandomBytes().compressedPublicKey();
        const receiverProgram = await programOf(receiver);
        const operatorKey = hex.decode(info.signerPubkey).subarray(1);
        const contract = new arkade.ArkadeProgramScript(
            arkade.programFromArtifact(
                PAYOUT.inputs[0].contract.definition as unknown as CompilerArtifact,
                { singleOperatorKey: true },
            ),
            {
                owner: owner.subarray(1),
                receiverProgram,
                operatorKey,
                OPERATOR_EXIT_DELAY: exitDelaySequence(info.unilateralExitDelay),
            },
            { operatorKey },
        );
        await pay(contract.address(hrp, operatorKey).encode(), AMOUNT);

        const spend = await build(
            PAYOUT,
            [],
            { owner, receiver_program: receiverProgram },
            await coinAt(hex.encode(contract.pkScript)),
        );
        expect(spend.covenant).toBe(false);
        await submitTemplateSpend(spend, { operator });
        await balanceReaches(receiver, AMOUNT);
    });

    // The Executor's half of this template is executor.test.ts's "Executor unified claim".
    vmIt(
        "the SDK claims a unified HTLC from the template the executor runs",
        async () => {
            expect(templateId(unifiedClaim)).toBe(UNIFIED_CLAIM_TEMPLATE_ID);
            const templates = await daemon.listTemplates();
            expect(templates.find((t) => t.id === UNIFIED_CLAIM_TEMPLATE_ID)?.status).toBe(
                "active",
            );
            const executor = await daemon.getInfo();
            const preimage = crypto.getRandomValues(new Uint8Array(32));
            const receiverKey = SingleKey.fromRandomBytes();
            const receiver = await createWallet(receiverKey);
            const seconds = (value: bigint) => ({ type: "seconds" as const, value });
            const lockup = {
                rail: "arkade" as const,
                sender: await senderKey.xOnlyPublicKey(),
                receiver: await receiverKey.xOnlyPublicKey(),
                operatorKey: hex.decode(executor.operatorPubkey).subarray(1),
                preimageHash: hash160(preimage),
                refundLocktime: BigInt(Math.floor(Date.now() / 1000) + 3600),
                claimDelay: seconds(info.unilateralExitDelay),
                jointRefundDelay: seconds(info.unilateralExitDelay),
                soloRefundDelay: seconds(info.unilateralExitDelay + 512n),
                senderScript: await programOf(sender),
                receiverScript: await programOf(receiver),
                minClaimSat: BigInt(HTLC_AMOUNT),
                claimFeeCapSat: 0n,
            };
            const claim = unifiedClaimDelegation(lockup, preimage, executor);
            await pay(
                UnifiedHTLC.script(lockup).address(hrp, lockup.operatorKey).encode(),
                HTLC_AMOUNT,
            );

            // the variables the delegation carries, with the preimage unsealed
            const variables = Object.fromEntries(
                Object.entries({ ...claim.variables, preimage: hex.encode(preimage) }).map(
                    ([name, value]) => [name, hex.decode(value)],
                ),
            );
            const spend = await build(
                unifiedClaim,
                [unifiedHtlc as CompilerArtifact],
                variables,
                await coinAt(claim.script),
            );
            const txid = await submitTemplateSpend(spend, { operator });
            await balanceReaches(receiver, HTLC_AMOUNT);

            const { txs } = await indexer.getVirtualTxs([txid]);
            const tx = Transaction.fromPSBT(base64.decode(txs[0]));
            expect(getArkPsbtFields(tx, 0, ConditionWitness).flat().map(hex.encode)).toContain(
                hex.encode(preimage),
            );
        },
        120_000,
    );
});
