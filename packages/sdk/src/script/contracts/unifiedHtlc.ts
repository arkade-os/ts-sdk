import { type CompilerArtifact, programFromArtifact } from "../../arkade/artifact";
import { ArkadeProgramScript, type ArkadeParamValue, type Program } from "../../arkade/program";
import { timelockToSequence } from "../../utils/timelock";
import type { RelativeTimelock } from "../tapscript";
import artifact from "./unified-htlc.json";

const LOCKTIME_THRESHOLD = 500_000_000n;
const MAX_SATOSHIS = 2_100_000_000_000_000n;

/** A nine-leaf HTLC with rail-specific timing validation and a shared Taproot tree. */
export namespace UnifiedHTLC {
    interface Terms {
        sender: Uint8Array;
        receiver: Uint8Array;
        operatorKey: Uint8Array;
        preimageHash: Uint8Array;
        refundLocktime: bigint;
        claimDelay: RelativeTimelock;
        jointRefundDelay: RelativeTimelock;
        soloRefundDelay: RelativeTimelock;
        /** The pinned 32-byte Taproot output programs. */
        senderScript: Uint8Array;
        receiverScript: Uint8Array;
        minClaimSat: bigint;
        claimFeeCapSat: bigint;
        /** Refused by {@link args} until the contract restricts a held asset group's other outputs
         * (arkade-os/compiler#322). That rule changes the `codeHash`, and so the address of every
         * lockup, Bitcoin-only ones included. */
        asset?: { txid: Uint8Array; groupIndex: number; amount: bigint };
    }

    export type Options = Terms &
        ({ rail: "arkade" } | { rail: "bitcoin"; minExitDelay: RelativeTimelock });

    export const program: Program = programFromArtifact(artifact as CompilerArtifact, {
        singleOperatorKey: true,
    });

    export function args(options: Options): Record<string, ArkadeParamValue> {
        const { refundLocktime, claimDelay, jointRefundDelay, soloRefundDelay } = options;
        if (refundLocktime <= 0n || refundLocktime > 0xffff_ffffn) {
            throw new Error("UnifiedHTLC: refundLocktime must be a positive uint32");
        }
        if (options.minClaimSat <= 0n || options.minClaimSat > MAX_SATOSHIS) {
            throw new Error("UnifiedHTLC: minClaimSat must be a positive Bitcoin amount");
        }
        if (options.claimFeeCapSat < 0n || options.claimFeeCapSat > MAX_SATOSHIS) {
            throw new Error("UnifiedHTLC: claimFeeCapSat must be a nonnegative Bitcoin amount");
        }
        if (options.asset) {
            throw new Error(
                "UnifiedHTLC: asset lockups wait on the asset-group rule (arkade-os/compiler#322)",
            );
        }
        if (claimDelay.type !== jointRefundDelay.type || claimDelay.type !== soloRefundDelay.type) {
            throw new Error("UnifiedHTLC: all relative delays must use the same unit");
        }
        const claimSequence = sequence("claimDelay", claimDelay);
        const jointRefundSequence = sequence("jointRefundDelay", jointRefundDelay);
        const soloRefundSequence = sequence("soloRefundDelay", soloRefundDelay);
        if (options.rail === "arkade") {
            if (options.claimFeeCapSat !== 0n) {
                throw new Error("UnifiedHTLC: Arkade claimFeeCapSat must be zero");
            }
            if (claimSequence >= soloRefundSequence || jointRefundSequence < claimSequence) {
                throw new Error("UnifiedHTLC: Arkade claimDelay must open first");
            }
        } else {
            if (soloRefundSequence >= claimSequence || jointRefundSequence < soloRefundSequence) {
                throw new Error("UnifiedHTLC: Bitcoin soloRefundDelay must open first");
            }
            const { minExitDelay } = options;
            if (
                !minExitDelay ||
                minExitDelay.type !== soloRefundDelay.type ||
                minExitDelay.value <= 0n ||
                soloRefundDelay.value < minExitDelay.value
            ) {
                throw new Error(
                    "UnifiedHTLC: soloRefundDelay must reach minExitDelay in the same unit",
                );
            }
            if (soloRefundDelay.type === "seconds" && refundLocktime < LOCKTIME_THRESHOLD) {
                throw new Error(
                    "UnifiedHTLC: refundLocktime must be a timestamp when arkd uses seconds",
                );
            }
        }

        return {
            sender: options.sender,
            receiver: options.receiver,
            operatorKey: options.operatorKey,
            preimageHash: options.preimageHash,
            refundLocktime,
            claimDelay: claimSequence,
            jointRefundDelay: jointRefundSequence,
            soloRefundDelay: soloRefundSequence,
            senderScript: options.senderScript,
            receiverScript: options.receiverScript,
            minClaimSat: options.minClaimSat,
            claimFeeCapSat: options.claimFeeCapSat,
            // A bound asset passes its txid byte-reversed, the order the asset lookup reads.
            "asset.txid": new Uint8Array(32),
            "asset.gidx": 0,
            minAssetAmount: 0n,
        };
    }

    export function script(options: Options): ArkadeProgramScript {
        return new ArkadeProgramScript(program, args(options), {
            operatorKey: options.operatorKey,
        });
    }
}

function sequence(name: string, delay: RelativeTimelock): bigint {
    if (delay.value <= 0n) throw new Error(`UnifiedHTLC: ${name} must be greater than zero`);
    return BigInt(timelockToSequence(delay));
}
