import {
    type arkade,
    assertAllowedSighashTypes,
    buildOffchainTx,
    type CSVMultisigTapscript,
    EmulatorPacket,
    Extension,
    PrevArkTxField,
    setArkPsbtField,
    type Transaction,
} from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { numberToBytesLE } from "@noble/curves/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes } from "@noble/hashes/utils.js";
import { base64, hex } from "@scure/base";
import { tapLeafHash } from "@scure/btc-signer/payment.js";
import { RawOutput, RawWitness, Script, VarBytes } from "@scure/btc-signer/script.js";
import { point, requireThat } from "./protocol.js";

export interface SignTxParams {
    tx: string;
    checkpoints: string[];
    inputs: {
        index: number;
        sign: true;
        function: string;
        contract: { codeHash: string; url: string; args: Record<string, string> };
    }[];
}

export interface SignTxResult {
    signatures: { index: number; signature: string }[];
}

/** Wallet-local registration for this connection. Pin the verified artifact, operator,
 * live asset-free outpoint and payout program independently of every request. */
export interface ContractReturnPolicy {
    contract: InstanceType<typeof arkade.ArkadeProgramScript>;
    codeHash: string;
    url: string;
    function: string;
    sourceTx: Transaction;
    vout: number;
    checkpoint: CSVMultisigTapscript.Type;
    payoutProgram: string;
    isWalletScript: (script: Uint8Array) => boolean;
}

export interface ContractReturnReview {
    digest: string;
    outpoint: string;
    amount: number;
    payoutProgram: string;
    codeHash: string;
}

const u32 = (n: number) => numberToBytesLE(n, 4);
const hash = (parts: Uint8Array[]) => sha256(concatBytes(...parts));

/** BIP342 DEFAULT with no annex or code separator. Emulator witnesses are excluded. */
export function arkadeSighash(tx: Transaction, index: number, leaf: Uint8Array): Uint8Array {
    if (!Number.isInteger(index) || index < 0 || index >= tx.inputsLength)
        throw new Error("Missing signature input");
    assertAllowedSighashTypes(tx);
    const inputs = Array.from({ length: tx.inputsLength }, (_, i) => {
        const { txid, index, witnessUtxo, sequence } = tx.getInput(i);
        if (!txid || index === undefined || !witnessUtxo)
            throw new Error("Requires complete transaction inputs");
        return { txid, index, witnessUtxo, sequence: sequence ?? 0xffffffff };
    });
    const outputs = Array.from({ length: tx.outputsLength }, (_, i) => {
        const { script, amount } = tx.getOutput(i);
        if (!script || amount === undefined) throw new Error("Missing transaction output");
        if (!Extension.isExtension(script)) return RawOutput.encode({ amount, script });
        const packets = Extension.fromBytes(script)
            .getPackets()
            .map((p) => {
                if (p.type() !== EmulatorPacket.PACKET_TYPE) return p;
                return EmulatorPacket.create(
                    EmulatorPacket.fromBytes(p.serialize()).entries.map(({ vin, script }) => ({
                        vin,
                        script,
                    })),
                );
            });
        return RawOutput.encode({ amount, script: Extension.create(packets).serialize() });
    });
    return schnorr.utils.taggedHash(
        "ArkadeTapSighash",
        Uint8Array.of(0, 0),
        u32(tx.version >>> 0),
        u32(tx.lockTime),
        hash(inputs.map((i) => concatBytes(i.txid.slice().reverse(), u32(i.index)))),
        hash(inputs.map((i) => numberToBytesLE(i.witnessUtxo.amount, 8))),
        hash(inputs.map((i) => VarBytes.encode(i.witnessUtxo.script))),
        hash(inputs.map((i) => u32(i.sequence))),
        hash(outputs),
        Uint8Array.of(2),
        u32(index),
        tapLeafHash(leaf, 0xc0),
        Uint8Array.of(0),
        u32(0xffffffff),
    );
}

function rebuild(policy: ContractReturnPolicy, signature: Uint8Array = new Uint8Array(64)) {
    const { contract, codeHash, sourceTx, vout, payoutProgram, checkpoint, url } = policy;
    const fn = contract.functionByName(policy.function);
    const key = contract.keys.userKey;
    if (
        !fn?.arkadeScript ||
        key?.length !== 32 ||
        hex.encode(fn.arkadeScript) !== hex.encode(Script.encode([key, "CHECKSIG"]))
    )
        throw new Error("Expected a single CHECKSIG for the connection key");
    const { script, amount } = sourceTx.getOutput(vout);
    point(payoutProgram);
    const payout = hex.decode("5120" + payoutProgram);
    if (policy.isWalletScript(payout) !== true) throw new Error("Payout is not a wallet script");
    if (
        !script ||
        hex.encode(contract.pkScript) !== hex.encode(script) ||
        policy.isWalletScript(script) !== false ||
        hex.encode(script) === hex.encode(payout)
    )
        throw new Error("Expected a registered non-wallet contract coin");
    if (!amount || amount < 0n || amount > 2_100_000_000_000_000n)
        throw new Error("Invalid return amount");
    for (let i = 0; i < sourceTx.outputsLength; i++)
        if (sourceTx.getOutput(i).script?.[0] === 0x6a)
            throw new Error("Funding transactions carrying data or assets are unsupported");

    const packet = EmulatorPacket.create([
        { vin: 0, script: fn.arkadeScript, witness: RawWitness.encode([signature]) },
    ]);
    const { arkTx, checkpoints } = buildOffchainTx(
        [
            {
                txid: sourceTx.id,
                vout,
                value: Number(amount),
                tapLeafScript: fn.tapLeafScript,
                tapTree: contract.encode(),
                operatorKeyTweaks: contract.operatorKeyTweaks(fn),
            },
        ],
        [
            { script: payout, amount },
            { script: Extension.create([packet]).serialize(), amount: 0n },
        ],
        checkpoint,
    );
    setArkPsbtField(arkTx, 0, PrevArkTxField, sourceTx.toBytes());
    const args = Object.fromEntries(
        Object.entries(contract.args)
            .filter(([name]) => name !== "operatorKey" && name !== "OPERATOR_EXIT_DELAY")
            .map(([name, value]) => [
                name,
                value instanceof Uint8Array ? hex.encode(value) : String(value),
            ]),
    );
    const params: SignTxParams = {
        tx: base64.encode(arkTx.toPSBT()),
        checkpoints: checkpoints.map((tx) => base64.encode(tx.toPSBT())),
        inputs: [{ index: 0, sign: true, function: fn.name, contract: { codeHash, url, args } }],
    };
    return { params, arkTx, leaf: fn.leafScript, amount: Number(amount), key };
}

/** The app proposes returning all sats to the wallet with one empty signature slot. */
export function buildContractReturn(policy: ContractReturnPolicy): SignTxParams {
    return rebuild(policy).params;
}

function matches(value: unknown, expected: unknown): boolean {
    if (!expected || typeof expected !== "object") return value === expected;
    if (!value || typeof value !== "object") return false;
    if (Array.isArray(expected)) {
        if (!Array.isArray(value) || value.length !== expected.length) return false;
    } else if (Array.isArray(value)) return false;
    return (
        Object.keys(value).length === Object.keys(expected).length &&
        Object.entries(expected).every(
            ([k, v]) => Object.hasOwn(value, k) && matches(Reflect.get(value, k), v),
        )
    );
}

/** The checkpoint spends the contract. The Ark transaction spends the checkpoint.
 * Require the entire canonical pair, including PSBT fields and the previous transaction. */
export function reviewContractReturn(
    params: unknown,
    policy: ContractReturnPolicy,
): ContractReturnReview {
    const expected = rebuild(policy);
    requireThat(
        matches(params, expected.params),
        "Request differs from the wallet's registered contract return",
    );
    return {
        digest: hex.encode(arkadeSighash(expected.arkTx, 0, expected.leaf)),
        amount: expected.amount,
        outpoint: policy.sourceTx.id + ":" + policy.vout,
        payoutProgram: policy.payoutProgram,
        codeHash: policy.codeHash,
    };
}

/** App-side assembly. The wallet signature authorizes the covenant, not operator submission. */
export function completeContractReturn(
    policy: ContractReturnPolicy,
    params: SignTxParams,
    result: SignTxResult,
) {
    const { digest } = reviewContractReturn(params, policy);
    if (!Array.isArray(result.signatures)) throw new Error("Missing covenant signatures");
    const sig = result.signatures[0];
    if (
        result.signatures.length !== 1 ||
        sig?.index !== 0 ||
        typeof sig.signature !== "string" ||
        !/^[0-9a-f]{128}$/.test(sig.signature)
    )
        throw new Error("Expected one covenant signature");
    const signature = hex.decode(sig.signature);
    const signed = rebuild(policy, signature);
    if (
        !schnorr.verify(signature, hex.decode(digest), signed.key) ||
        digest !== hex.encode(arkadeSighash(signed.arkTx, 0, signed.leaf))
    )
        throw new Error("Invalid covenant signature");
    return { tx: signed.params.tx, checkpoints: signed.params.checkpoints, txid: signed.arkTx.id };
}
