import { arkade, CSVMultisigTapscript, toXOnly, Transaction } from "@arkade-os/sdk";
import { sha256 } from "@noble/hashes/sha2.js";
import { utf8ToBytes } from "@noble/hashes/utils.js";
import { hex } from "@scure/base";
import artifact from "../../sdk/test/fixtures/arkadec/single_sig.artifact.json" with {
    type: "json",
};
import {
    buildContractReturn,
    completeContractReturn,
    type ContractReturnPolicy,
    reviewContractReturn,
    type SignTxParams,
    type SignTxResult,
} from "../src/transaction.js";

type DemoInfo = { operatorPubkey: string; key: string; payoutProgram: string };

export function demoReturnPolicy({
    operatorPubkey,
    key,
    payoutProgram,
}: DemoInfo): ContractReturnPolicy {
    // arkadec 0.1 hashes the script fields in emitted order. No URL from the app is fetched.
    const { source, compiler, fingerprint, updatedAt, codeHash, ...script } = artifact;
    if ("sha256:" + hex.encode(sha256(utf8ToBytes(JSON.stringify(script)))) !== codeHash)
        throw new Error("Unexpected SingleSig artifact");
    const operatorKey = toXOnly(hex.decode(operatorPubkey));
    const userKey = hex.decode(key);
    const contract = new arkade.ArkadeProgramScript(
        arkade.programFromArtifact(script, { singleOperatorKey: true }),
        { user: userKey, operatorKey, OPERATOR_EXIT_DELAY: 144n },
        { userKey, operatorKey },
    );

    // Each side reconstructs this fictional funding coin from public data.
    const sourceTx = new Transaction({ version: 3 });
    sourceTx.addInput({ txid: "55".repeat(32), index: 1 });
    sourceTx.addOutput({ script: contract.pkScript, amount: 10_000n });
    return {
        contract,
        sourceTx,
        vout: 0,
        payoutProgram,
        codeHash,
        function: "spend",
        url: "https://raw.githubusercontent.com/arkade-os/ts-sdk/1d70dc8be39f08f7efc4feb54801cf2dffd5c106/packages/sdk/test/fixtures/arkadec/single_sig.artifact.json",
        checkpoint: CSVMultisigTapscript.encode({
            timelock: { type: "blocks", value: 144n },
            pubkeys: [operatorKey],
        }),
        isWalletScript: (s) => hex.encode(s) === "5120" + payoutProgram,
    };
}

export function buildDemoReturn(info: DemoInfo) {
    return buildContractReturn(demoReturnPolicy(info));
}

export function reviewDemoReturn(info: DemoInfo, params: unknown) {
    return reviewContractReturn(params, demoReturnPolicy(info));
}

export function completeDemoReturn(info: DemoInfo, params: SignTxParams, result: SignTxResult) {
    return completeContractReturn(demoReturnPolicy(info), params, result);
}
