import { OutScript } from "@scure/btc-signer";
import { equalBytes, sha256 } from "@scure/btc-signer/utils.js";
import { type CompilerArtifact, programFromArtifact } from "../../arkade/artifact";
import { ArkadeProgramScript, type ArkadeParamValue, type Program } from "../../arkade/program";
import { timelockToSequence } from "../../utils/timelock";
import type { RelativeTimelock } from "../tapscript";
import artifact from "./unified-htlc.json";
import bitcoinV2 from "./unified-htlc-v2.json";

const LOCKTIME_THRESHOLD = 500_000_000n;
const MAX_SATOSHIS = 2_100_000_000_000_000n;

/** A nine-leaf HTLC with rail-specific timing validation. */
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
        senderScript: Uint8Array;
        /** The Taproot program on v1, or payoutProgram(payoutPkScript) on Bitcoin v2. */
        receiverScript: Uint8Array;
        minClaimSat: bigint;
        claimFeeCapSat: bigint;
        /** Reserved for a contract that enforces asset conservation across the group. */
        asset?: { txid: Uint8Array; groupIndex: number; amount: bigint };
    }

    export type Options = Terms &
        (
            | { rail: "arkade" }
            | {
                  rail: "bitcoin";
                  minExitDelay: RelativeTimelock;
                  /** Raw v2 scriptPubKey. Set `receiverScript` to `payoutProgram(payoutPkScript)`. Omit for v1. */
                  payoutPkScript?: Uint8Array;
              }
        );

    export const program: Program = programFromArtifact(artifact as CompilerArtifact, {
        singleOperatorKey: true,
    });

    const bitcoinProgram = programFromArtifact(bitcoinV2 as CompilerArtifact, {
        singleOperatorKey: true,
    });

    /** V2 non-interactive claims spend exactly `minClaimSat + claimFeeCapSat` and pay exactly `minClaimSat`. */
    export function programFor(options: Options): Program {
        return options.rail === "bitcoin" && options.payoutPkScript !== undefined
            ? bitcoinProgram
            : program;
    }

    function inspectPayout(script: Uint8Array) {
        const output = OutScript.decode(script);
        if (!equalBytes(script, OutScript.encode(output)))
            throw new Error("Noncanonical Bitcoin payout");
        switch (output.type) {
            case "tr":
                return { version: 1, program: output.pubkey };
            case "wpkh":
            case "wsh":
                return { version: 0, program: output.hash };
            case "sh":
            case "pkh":
                // OP_INSPECTOUTPUTSCRIPTPUBKEY hashes the entire legacy script, including its type.
                return { version: -1, program: sha256(script) };
            default:
                throw new Error("Unsupported Bitcoin payout");
        }
    }

    export function payoutProgram(pkScript: Uint8Array): Uint8Array {
        return inspectPayout(pkScript).program;
    }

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
            throw new Error("UnifiedHTLC: v1 and v2 do not support asset lockups");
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

        const payout =
            options.rail === "bitcoin" && options.payoutPkScript !== undefined
                ? inspectPayout(options.payoutPkScript)
                : undefined;
        if (payout && !equalBytes(payout.program, options.receiverScript)) {
            throw new Error("UnifiedHTLC: receiver program does not match payout script");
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
            ...(payout
                ? {
                      "receiverScript.version": payout.version,
                      "receiverScript.program": payout.program,
                  }
                : { receiverScript: options.receiverScript }),
            minClaimSat: options.minClaimSat,
            claimFeeCapSat: options.claimFeeCapSat,
            // A bound asset passes its txid byte-reversed, the order the asset lookup reads.
            "asset.txid": new Uint8Array(32),
            "asset.gidx": 0,
            minAssetAmount: 0n,
        };
    }

    export function script(options: Options): ArkadeProgramScript {
        return new ArkadeProgramScript(programFor(options), args(options), {
            operatorKey: options.operatorKey,
        });
    }
}

function sequence(name: string, delay: RelativeTimelock): bigint {
    if (delay.value <= 0n) throw new Error(`UnifiedHTLC: ${name} must be greater than zero`);
    return BigInt(timelockToSequence(delay));
}
