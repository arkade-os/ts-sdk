import {
    OnchainHTLC,
    Transaction,
    UnifiedHTLC,
    arkade,
    networkFromOperatorInfo,
    toXOnly,
    type IWallet,
    type OperatorInfo,
} from "@arkade-os/sdk";
import { ripemd160 } from "@noble/hashes/legacy.js";
import { hex } from "@scure/base";
import { TaprootControlBlock } from "@scure/btc-signer";
import { decodeRfqAmount, toSafeNumber } from "./client/rfqAmount";
import { UNIFIED_HTLC_V1 } from "./rfq-contract";
import {
    L1_NETWORKS,
    LOCKTIME_THRESHOLD,
    ONCHAIN_CLAIM_MARGIN_SECONDS,
    ONCHAIN_DUST_SATS,
    ONCHAIN_ORDER_MARGIN_SECONDS,
    ONCHAIN_SECONDS_PER_BLOCK,
    paymentHashOf,
    taprootProgram,
    type ChainSource,
    type HtlcUtxo,
    type OnchainHtlcParams,
    type OnchainNetwork,
    type WatchedOnchainHtlc,
} from "./onchainHtlc";

export interface OnchainHtlcTerms {
    serverKey: string;
    payoutPkScript: string;
    refundPkScript: string;
    refundDelay: number;
    claimDelay: number;
    maxNetworkFee: string;
    boardingExitDelay?: number;
}

export type CovenantOnchainHtlc = WatchedOnchainHtlc & {
    covenant: OnchainHTLC.Options;
    contractVersion?: typeof UNIFIED_HTLC_V1;
};

const seconds = (value: unknown, field: string) => {
    if (
        typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value <= 0 ||
        value % 512 !== 0
    ) {
        throw new Error(field + " must be a positive BIP68 delay in seconds");
    }
    return { type: "seconds" as const, value: BigInt(value) };
};

export function readOnchainHtlcTerms(input: {
    profile: Record<string, unknown>;
    payoutPkScript: Uint8Array;
    maxNetworkFee: bigint;
    serverKey: Uint8Array;
    boardingExitDelay: bigint;
    contractVersion?: string;
}): OnchainHtlcTerms {
    const { profile } = input;
    if (
        profile.asset !== undefined ||
        typeof input.boardingExitDelay !== "bigint" ||
        input.boardingExitDelay < 512n
    ) {
        throw new Error("OnchainHTLC requires BTC and an operator using second-based exit delays");
    }
    if (profile.max_network_fee !== input.maxNetworkFee.toString()) {
        throw new Error("the quoted max_network_fee must match the request");
    }
    if (typeof profile.htlc_refund_pk_script !== "string") {
        throw new Error("OnchainHTLC quote is missing htlc_refund_pk_script");
    }
    const refundDelay = seconds(profile.htlc_refund_delay, "htlc_refund_delay");
    const claimDelay = seconds(profile.htlc_claim_delay, "htlc_claim_delay");
    if (refundDelay.value < input.boardingExitDelay || claimDelay.value <= refundDelay.value) {
        throw new Error("OnchainHTLC quote has an invalid refund or claim delay");
    }
    return {
        serverKey: hex.encode(input.serverKey),
        payoutPkScript: hex.encode(input.payoutPkScript),
        refundPkScript: profile.htlc_refund_pk_script,
        refundDelay: Number(refundDelay.value),
        claimDelay: Number(claimDelay.value),
        maxNetworkFee: input.maxNetworkFee.toString(),
        ...(input.contractVersion === UNIFIED_HTLC_V1
            ? { boardingExitDelay: Number(input.boardingExitDelay) }
            : {}),
    };
}

function covenantScript(covenant: OnchainHTLC.Options, contractVersion?: string) {
    if (contractVersion !== UNIFIED_HTLC_V1) return OnchainHTLC.script(covenant);
    if (covenant.minExitDelay === undefined) {
        throw new Error("unified HTLC requires the operator's Bitcoin boarding exit delay");
    }
    return UnifiedHTLC.script({
        rail: "bitcoin",
        sender: covenant.sender,
        receiver: covenant.receiver,
        operatorKey: covenant.server,
        preimageHash: covenant.preimageHash,
        refundLocktime: covenant.refundLocktime,
        claimDelay: covenant.claimDelay,
        jointRefundDelay: covenant.refundDelay,
        soloRefundDelay: covenant.refundDelay,
        senderScript: covenant.senderScript,
        receiverScript: covenant.receiverScript,
        minClaimSat: covenant.amount,
        claimFeeCapSat: covenant.fee,
        minExitDelay: covenant.minExitDelay,
    });
}

export function covenantOnchainHtlc(
    params: OnchainHtlcParams,
    terms: OnchainHtlcTerms,
    expectedAmount: bigint,
    network: OnchainNetwork,
    contractVersion?: string,
): CovenantOnchainHtlc {
    if (
        !Number.isInteger(params.refundLocktime) ||
        params.refundLocktime < LOCKTIME_THRESHOLD ||
        params.refundLocktime > 0xffffffff
    ) {
        throw new Error("OnchainHTLC refund locktime must be a uint32 timestamp");
    }
    if (!Object.hasOwn(L1_NETWORKS, network)) throw new Error("unknown L1 network " + network);
    const fee = decodeRfqAmount(terms.maxNetworkFee, "max_network_fee");
    const amount = expectedAmount - fee;
    if (fee <= 0n || amount < ONCHAIN_DUST_SATS) {
        throw new Error("OnchainHTLC fee must be positive and leave a relayable payout");
    }
    const paymentHash = hex.decode(params.paymentHash);
    if (paymentHash.length !== 32) throw new Error("payment_hash must be 32 bytes");
    const covenant: OnchainHTLC.Options = {
        sender: toXOnly(params.refundKey, "L1 refund key"),
        receiver: toXOnly(params.claimKey, "L1 claim key"),
        server: toXOnly(hex.decode(terms.serverKey), "operator key"),
        preimageHash: ripemd160(paymentHash),
        refundLocktime: BigInt(params.refundLocktime),
        refundDelay: seconds(terms.refundDelay, "htlc_refund_delay"),
        claimDelay: seconds(terms.claimDelay, "htlc_claim_delay"),
        receiverScript: taprootProgram(hex.decode(terms.payoutPkScript), "payout_pk_script"),
        senderScript: taprootProgram(hex.decode(terms.refundPkScript), "htlc_refund_pk_script"),
        amount,
        fee,
        ...(contractVersion === UNIFIED_HTLC_V1
            ? { minExitDelay: seconds(terms.boardingExitDelay, "boarding_exit_delay") }
            : {}),
    };
    const script = covenantScript(covenant, contractVersion);
    return {
        address: script.onchainAddress(L1_NETWORKS[network]),
        pkScript: script.pkScript,
        paymentHash: params.paymentHash,
        refundLocktime: params.refundLocktime,
        covenant,
        ...(contractVersion === UNIFIED_HTLC_V1 ? { contractVersion } : {}),
    };
}

export function deriveCovenantOnchainSend(input: {
    profile: Record<string, unknown>;
    payoutPkScript: Uint8Array;
    maxNetworkFee: bigint;
    serverKey: Uint8Array;
    boardingExitDelay: bigint;
    payoutPubkey: Uint8Array;
    paymentHash: string;
    l1Network: OnchainNetwork;
    takeAmount: bigint;
    contractVersion?: string;
}) {
    const { profile } = input;
    const { htlc_pubkey, htlc_locktime, min_confirmations } = profile;
    if (
        typeof htlc_pubkey !== "string" ||
        typeof htlc_locktime !== "number" ||
        typeof min_confirmations !== "number"
    ) {
        throw new Error("OnchainHTLC quote is missing a binding field");
    }
    const onchainHtlc = readOnchainHtlcTerms(input);
    const htlcParams: OnchainHtlcParams = {
        claimKey: input.payoutPubkey,
        refundKey: toXOnly(hex.decode(htlc_pubkey), "solver L1 refund key"),
        paymentHash: input.paymentHash,
        refundLocktime: htlc_locktime,
    };
    return {
        htlc: covenantOnchainHtlc(
            htlcParams,
            onchainHtlc,
            input.takeAmount,
            input.l1Network,
            input.contractVersion,
        ),
        htlcParams,
        onchainHtlc,
        htlcLocktime: htlc_locktime,
        minConfirmations: min_confirmations,
        l1Network: input.l1Network,
    };
}

export function verifyCovenantOnchainWindow(input: {
    now: number;
    validUntil: number;
    arkadeRefundLocktime: number;
    arkadeRefundDelay?: number;
    minConfirmations: number;
    htlc: CovenantOnchainHtlc;
}): void {
    const confirmTime = input.minConfirmations * ONCHAIN_SECONDS_PER_BLOCK;
    if (
        input.htlc.refundLocktime <=
        input.validUntil + confirmTime + ONCHAIN_CLAIM_MARGIN_SECONDS
    ) {
        throw new Error("the quote can be accepted too late for a safe L1 claim");
    }
    const refundDelay = Number(input.htlc.covenant.refundDelay.value);
    if (input.htlc.refundLocktime + ONCHAIN_CLAIM_MARGIN_SECONDS >= input.now + refundDelay) {
        throw new Error("L1 refund locktime would outlast the operator's co-sign window");
    }
    const fundingWindow = Math.max(
        0,
        Math.max(input.validUntil, input.htlc.refundLocktime) - input.now,
    );
    const recourse = fundingWindow + confirmTime + refundDelay + ONCHAIN_ORDER_MARGIN_SECONDS;
    if (
        input.arkadeRefundLocktime < input.now + recourse ||
        input.arkadeRefundDelay === undefined ||
        input.arkadeRefundDelay < recourse
    ) {
        throw new Error("Arkade refund opens before the L1 solo refund has time to confirm");
    }
}

async function buildCovenantOnchainClaim(
    info: OperatorInfo,
    htlc: CovenantOnchainHtlc,
    utxo: HtlcUtxo,
    preimage: Uint8Array,
    funding: Uint8Array,
): Promise<{ tx: Transaction; vsize: number }> {
    const { covenant } = htlc;
    const payout = utxo.amount - covenant.fee;
    const runtime = await arkade.Arkade.connect({
        arkade: { getInfo: async () => info },
        network: networkFromOperatorInfo(info),
        onchain: {
            getRawTransaction: async () => funding,
            broadcastTransaction: async () => {
                throw new Error("claim builder cannot broadcast");
            },
        },
    });
    const script = covenantScript(covenant, htlc.contractVersion);
    const contract = new arkade.ArkadeContract(runtime, script.program, script.args, script.keys);
    const tx = await contract.functions
        .nonInteractiveClaim({ tapscript: [preimage] })
        .from({ txid: utxo.txid, vout: utxo.vout, value: toSafeNumber(utxo.amount, "L1 funding") })
        .to(hex.decode("5120" + hex.encode(covenant.receiverScript)), payout)
        .onchainFee(covenant.fee)
        .buildOnchain();

    const sized = tx.clone();
    const [control, leaf] = tx.getInput(0).tapLeafScript![0];
    sized.updateInput(
        0,
        {
            finalScriptWitness: [
                new Uint8Array(64),
                preimage,
                leaf.slice(0, -1),
                TaprootControlBlock.encode(control),
            ],
        },
        true,
    );
    return { tx, vsize: sized.vsize };
}

export async function verifyCovenantClaimFee(
    info: OperatorInfo,
    htlc: CovenantOnchainHtlc,
    amount: bigint,
    minimumSatVb: number,
): Promise<void> {
    const funding = new Transaction();
    funding.addInput({ txid: new Uint8Array(32), index: 0 });
    funding.addOutput({ script: htlc.pkScript, amount });
    // The preview uses the real claim builder, with fixed-size dummy prevout and witness data.
    const { vsize } = await buildCovenantOnchainClaim(
        info,
        htlc,
        { txid: funding.id, vout: 0, amount },
        new Uint8Array(32),
        funding.toBytes(),
    );
    if (Number(htlc.covenant.fee) < Math.ceil(minimumSatVb * vsize)) {
        throw new Error("L1 fee cap is below the minimum claim budget");
    }
}

export async function claimCovenantOnchainFill(input: {
    wallet: IWallet;
    chain: ChainSource;
    htlc: CovenantOnchainHtlc;
    utxo: HtlcUtxo;
    preimage: Uint8Array;
    feeRateSatVb: number;
    republish?: boolean;
    now?: number;
}): Promise<{ txid: string; feeRateSatVb: number }> {
    const { wallet, chain, htlc, utxo, preimage } = input;
    const getRawTransaction = chain.getRawTransaction?.bind(chain);
    if (!getRawTransaction)
        throw new Error("onchain claim requires reading the funding transaction");
    if (preimage.length !== 32 || paymentHashOf(preimage) !== htlc.paymentHash) {
        throw new Error("preimage does not match the HTLC");
    }
    const now = input.now ?? Math.floor(Date.now() / 1000);
    if (!input.republish && htlc.refundLocktime - now < ONCHAIN_CLAIM_MARGIN_SECONDS) {
        throw new Error("L1 refund opens too soon to claim safely");
    }
    const { covenant } = htlc;
    const payout = utxo.amount - covenant.fee;
    if (payout < covenant.amount) throw new Error("HTLC funding is below the quoted amount");
    const [info, funding] = await Promise.all([
        wallet.getOperatorInfo(),
        getRawTransaction(utxo.txid),
    ]);
    const fundingTx = Transaction.fromRaw(funding);
    const output = fundingTx.getOutput(utxo.vout);
    if (
        fundingTx.id !== utxo.txid ||
        output.amount !== utxo.amount ||
        !output.script ||
        hex.encode(output.script) !== hex.encode(htlc.pkScript)
    ) {
        throw new Error("L1 funding does not match the negotiated HTLC output");
    }

    const { tx, vsize } = await buildCovenantOnchainClaim(info, htlc, utxo, preimage, funding);
    const feeRateSatVb = Number(covenant.fee) / vsize;
    if (feeRateSatVb < input.feeRateSatVb) {
        throw new Error("negotiated L1 fee is below the required claim feerate");
    }
    const txid = await wallet.cosignOnchainTx(tx);
    return { txid, feeRateSatVb };
}
