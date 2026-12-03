import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";
import { hash160 } from "@scure/btc-signer/utils.js";
import { describe, expect, it } from "vitest";
import { UNIFIED_CLAIM_TEMPLATE_ID, UnifiedHTLC } from "../src";
import {
    DEFAULT_TEMPLATE_IDS,
    instantiate,
    type Template,
} from "../src/script/executor/executorTemplate";
import unifiedClaim from "../src/script/executor/unified_claim.json";

const secret = (byte: number) => new Uint8Array(32).fill(byte);
const compressed = (byte: number) => secp256k1.getPublicKey(secret(byte), true);
const xOnly = (byte: number) => schnorr.getPublicKey(secret(byte));
const seconds = (value: bigint) => ({ type: "seconds" as const, value });

const preimage = secret(9);
const lockup = {
    rail: "arkade",
    sender: xOnly(1),
    receiver: xOnly(2),
    operatorKey: xOnly(3),
    preimageHash: hash160(preimage),
    refundLocktime: 1_800_000_000n,
    claimDelay: seconds(1024n),
    jointRefundDelay: seconds(1024n),
    soloRefundDelay: seconds(2048n),
    senderScript: xOnly(4),
    receiverScript: xOnly(5),
    minClaimSat: 102_000n,
    claimFeeCapSat: 0n,
} satisfies UnifiedHTLC.Options;

const args = UnifiedHTLC.args(lockup);
const variables = {
    sender: compressed(1),
    receiver: compressed(2),
    preimage,
    refund_locktime: Number(args.refundLocktime),
    claim_delay: Number(args.claimDelay),
    joint_refund_delay: Number(args.jointRefundDelay),
    solo_refund_delay: Number(args.soloRefundDelay),
    receiver_program: lockup.receiverScript,
    sender_program: lockup.senderScript,
    min_claim_sat: Number(args.minClaimSat),
    claim_fee_cap_sat: Number(args.claimFeeCapSat),
    asset_txid: new Uint8Array(32),
    asset_gidx: 0,
    min_asset_amount: 0,
};
const keys = {
    operatorPubkey: hex.encode(compressed(3)),
    batchCosignerPubkey: hex.encode(compressed(6)),
};

const doc = unifiedClaim as unknown as Template;
const build = (
    preimageHash = "$(<preimage> OP_HASH160)",
    values: Parameters<typeof instantiate>[2] = variables,
) => {
    const { contract } = doc.inputs[0];
    return instantiate(
        doc,
        { ...contract, arguments: { ...contract.arguments, preimageHash } },
        values,
        keys,
    );
};

describe("unified claim template", () => {
    it("derives the UnifiedHTLC lockup, hashing the preimage", () => {
        expect(build().pkScript).toEqual(UnifiedHTLC.script(lockup).pkScript);
    });

    it("refuses any other expression, and a missing variable", () => {
        expect(() => build("$(<preimage> OP_SHA256)")).toThrow("unsupported expression");
        const { preimage: _, ...without } = variables;
        expect(() => build(undefined, without)).toThrow("missing constructor value preimageHash");
    });

    it("is not a default template, which every wallet registers and requires", () => {
        expect(Object.values(DEFAULT_TEMPLATE_IDS)).not.toContain(UNIFIED_CLAIM_TEMPLATE_ID);
    });
});
