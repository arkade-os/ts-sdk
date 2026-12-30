import { arkade, timelockToSequence, type RelativeTimelock } from "@arkade-os/sdk";
import { OutScript } from "@scure/btc-signer";
import { equalBytes, sha256 } from "@scure/btc-signer/utils.js";
import artifact from "./unified-htlc.json";

const LOCKTIME_THRESHOLD = 500_000_000n;
const MAX_SATOSHIS = 2_100_000_000_000_000n;
const MAX_ASSET_AMOUNT = 0xffff_ffff_ffff_ffffn;

/**
 * Swap-owned nine-leaf HTLC. `receiverScript` and `senderScript` are full `scriptPubKey`
 * bytes. On `rail: "arkade"`, an optional `asset` lockup may set `minClaimSat` to `0n`.
 * An L1 unroll currently drops Arkade assets, so asset lockups settle offchain.
 *
 * The Taproot-only `unified-htlc-v1` contract stays on `@arkade-os/sdk` as `UnifiedHTLC`.
 */
export namespace UnifiedHTLC {
    export interface AssetLockup {
        /** 32-byte genesis transaction id in display order, as on `asset.AssetId.txid`. */
        txid: Uint8Array;
        /** Asset group index in `0..65535`. */
        groupIndex: number;
        /** Minimum asset units a non-interactive claim must pay (`1..2^64-1`). */
        amount: bigint;
    }

    interface Terms {
        sender: Uint8Array;
        receiver: Uint8Array;
        operatorKey: Uint8Array;
        preimageHash: Uint8Array;
        refundLocktime: bigint;
        claimDelay: RelativeTimelock;
        jointRefundDelay: RelativeTimelock;
        soloRefundDelay: RelativeTimelock;
        /** Full serialized locking script of the refund output. */
        senderScript: Uint8Array;
        /** Full serialized locking script of the claim output. */
        receiverScript: Uint8Array;
        /** Minimum satoshis a non-interactive claim must pay (`0n` allowed when `asset` is set). */
        minClaimSat: bigint;
        claimFeeCapSat: bigint;
        asset?: AssetLockup;
    }

    export type Options = Terms &
        ({ rail: "arkade" } | { rail: "bitcoin"; minExitDelay: RelativeTimelock });

    export const program: arkade.Program = arkade.programFromArtifact(
        artifact as arkade.CompilerArtifact,
        { singleOperatorKey: true },
    );

    /**
     * Decompose a serialized `scriptPubKey` into the `{ version, program }` fields the contract
     * commits to. Arkade requires a valid P2TR key; Bitcoin accepts P2TR, P2WPKH, P2WSH, P2PKH,
     * and P2SH.
     */
    export function scriptPubKey(
        pkScript: Uint8Array,
        rail: Options["rail"] = "bitcoin",
        role = "scriptPubKey",
    ): { version: number; program: Uint8Array } {
        if (!(pkScript instanceof Uint8Array) || pkScript.length === 0) {
            throw new Error(`UnifiedHTLC: ${role} must be non-empty scriptPubKey bytes`);
        }
        let decoded: ReturnType<typeof decodeOut>;
        try {
            decoded = decodeOut(pkScript);
        } catch {
            throw new Error(`UnifiedHTLC: ${role} is not a standard Bitcoin scriptPubKey`);
        }
        if (!equalBytes(pkScript, OutScript.encode(decoded))) {
            throw new Error(`UnifiedHTLC: ${role} is not canonically encoded`);
        }
        if (rail === "arkade") {
            if (decoded.type !== "tr") {
                throw new Error(`UnifiedHTLC: Arkade ${role} must be P2TR`);
            }
            return { version: 1, program: decoded.pubkey };
        }
        switch (decoded.type) {
            case "tr":
                return { version: 1, program: decoded.pubkey };
            case "wpkh":
            case "wsh":
                return { version: 0, program: decoded.hash };
            case "pkh":
            case "sh":
                return { version: -1, program: sha256(pkScript) };
            default:
                throw new Error(`UnifiedHTLC: unsupported Bitcoin ${role}`);
        }
    }

    export function args(options: Options): Record<string, arkade.ArkadeParamValue> {
        const { claimSequence, jointRefundSequence, soloRefundSequence } = validateCommon(
            options,
            options.asset !== undefined,
        );
        const senderOut = scriptPubKey(options.senderScript, options.rail, "senderScript");
        const receiverOut = scriptPubKey(options.receiverScript, options.rail, "receiverScript");

        let assetTxid = new Uint8Array(32);
        let assetGidx = 0;
        let minAssetAmount = 0n;
        if (options.asset !== undefined) {
            if (options.rail === "bitcoin") {
                throw new Error("UnifiedHTLC: Bitcoin asset lockups are not supported");
            }
            const { txid, groupIndex, amount } = options.asset;
            if (!(txid instanceof Uint8Array) || txid.length !== 32 || !txid.some((b) => b !== 0)) {
                throw new Error("UnifiedHTLC: asset.txid must be a non-zero 32-byte txid");
            }
            if (!Number.isInteger(groupIndex) || groupIndex < 0 || groupIndex > 0xffff) {
                throw new Error("UnifiedHTLC: asset.groupIndex must be in 0..65535");
            }
            if (amount <= 0n || amount > MAX_ASSET_AMOUNT) {
                throw new Error("UnifiedHTLC: asset.amount must be a positive uint64");
            }
            // OP_INSPECTOUTASSETLOOKUP reads the genesis txid in internal byte order.
            assetTxid = Uint8Array.from(txid).reverse();
            assetGidx = groupIndex;
            minAssetAmount = amount;
        }

        return {
            sender: options.sender,
            receiver: options.receiver,
            operatorKey: options.operatorKey,
            preimageHash: options.preimageHash,
            refundLocktime: options.refundLocktime,
            claimDelay: claimSequence,
            jointRefundDelay: jointRefundSequence,
            soloRefundDelay: soloRefundSequence,
            "senderScript.version": senderOut.version,
            "senderScript.program": senderOut.program,
            "receiverScript.version": receiverOut.version,
            "receiverScript.program": receiverOut.program,
            minClaimSat: options.minClaimSat,
            claimFeeCapSat: options.claimFeeCapSat,
            "asset.txid": assetTxid,
            "asset.gidx": assetGidx,
            minAssetAmount,
        };
    }

    export function script(options: Options): InstanceType<typeof arkade.ArkadeProgramScript> {
        return new arkade.ArkadeProgramScript(program, args(options), {
            operatorKey: options.operatorKey,
        });
    }
}

const decodeOut = (pkScript: Uint8Array) => OutScript.decode(pkScript);

function validateCommon(
    options: Pick<
        UnifiedHTLC.Options,
        | "refundLocktime"
        | "minClaimSat"
        | "claimFeeCapSat"
        | "claimDelay"
        | "jointRefundDelay"
        | "soloRefundDelay"
    > &
        ({ rail: "arkade" } | { rail: "bitcoin"; minExitDelay: RelativeTimelock }),
    allowZeroSats: boolean,
) {
    const { refundLocktime, claimDelay, jointRefundDelay, soloRefundDelay } = options;
    if (refundLocktime <= 0n || refundLocktime > 0xffff_ffffn) {
        throw new Error("UnifiedHTLC: refundLocktime must be a positive uint32");
    }
    if (allowZeroSats) {
        if (options.minClaimSat < 0n || options.minClaimSat > MAX_SATOSHIS) {
            throw new Error("UnifiedHTLC: minClaimSat must be a nonnegative Bitcoin amount");
        }
    } else if (options.minClaimSat <= 0n || options.minClaimSat > MAX_SATOSHIS) {
        throw new Error("UnifiedHTLC: minClaimSat must be a positive Bitcoin amount");
    }
    if (options.claimFeeCapSat < 0n || options.claimFeeCapSat > MAX_SATOSHIS) {
        throw new Error("UnifiedHTLC: claimFeeCapSat must be a nonnegative Bitcoin amount");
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
    return { claimSequence, jointRefundSequence, soloRefundSequence };
}

function sequence(name: string, delay: RelativeTimelock): bigint {
    if (delay.value <= 0n) throw new Error(`UnifiedHTLC: ${name} must be greater than zero`);
    return BigInt(timelockToSequence(delay));
}
