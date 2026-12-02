import { UnifiedHTLC } from "@arkade-os/sdk";
import { ripemd160 } from "@noble/hashes/legacy.js";
import { hex } from "@scure/base";
import {
    type LightningReceiveContractParams,
    type LightningSendContractParams,
    unilateralRefundWithoutReceiverDelay,
} from "../../src/rfq";

type SpendTerms = {
    operatorPubkey: Uint8Array;
    paymentHash: string;
    refundLocktime: number;
    claimDelay: number;
};

function unifiedLockup(
    terms: SpendTerms,
    amount: number,
    sender: Uint8Array,
    receiver: Uint8Array,
    senderPkScript: Uint8Array,
    receiverPkScript: Uint8Array,
    soloRefundDelay: number,
) {
    const claimDelay = { type: "seconds", value: BigInt(terms.claimDelay) } as const;
    return UnifiedHTLC.script({
        rail: "arkade",
        sender,
        receiver,
        operatorKey: terms.operatorPubkey,
        preimageHash: ripemd160(hex.decode(terms.paymentHash)),
        refundLocktime: BigInt(terms.refundLocktime),
        claimDelay,
        jointRefundDelay: claimDelay,
        soloRefundDelay: { type: "seconds", value: BigInt(soloRefundDelay) },
        senderScript: senderPkScript.slice(2),
        receiverScript: receiverPkScript.slice(2),
        minClaimSat: BigInt(amount),
        claimFeeCapSat: 0n,
    });
}

export function unifiedLightningSend(
    terms: Omit<LightningSendContractParams, "emulatorPubkey" | "legacy">,
    amount: number,
): ReturnType<typeof UnifiedHTLC.script> {
    return unifiedLockup(
        terms,
        amount,
        terms.senderPubkey,
        terms.solverPubkey,
        terms.refundPkScript,
        terms.receiverPkScript,
        terms.refundWithoutReceiverDelay ?? unilateralRefundWithoutReceiverDelay(terms.claimDelay),
    );
}

export function unifiedLightningReceive(
    terms: Omit<LightningReceiveContractParams, "emulatorPubkey" | "legacy"> & {
        refundWithoutReceiverDelay: number;
    },
    amount: number,
): ReturnType<typeof UnifiedHTLC.script> {
    return unifiedLockup(
        terms,
        amount,
        terms.solverPubkey,
        terms.payoutPubkey,
        terms.solverRefundPkScript,
        terms.payoutPkScript,
        terms.refundWithoutReceiverDelay,
    );
}
