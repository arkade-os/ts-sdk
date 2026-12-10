import { arkade } from "@arkade-os/sdk";
import { sha256 } from "@noble/hashes/sha2.js";
import { hex } from "@scure/base";

import assetSwapDirectedNonceArtifact from "./contracts/asset-swap-directed-nonce.json";
import satsSwapDirectedNonceArtifact from "./contracts/sats-swap-directed-nonce.json";
import { ASSET_SWAP_DIRECTED_NONCE_V2 } from "./rfq-contract";

export { ASSET_SWAP_DIRECTED_NONCE_V2 } from "./rfq-contract";

// json imports widen "type": "pubkey" to string; the parsers validate at runtime
type CompilerArtifact = Parameters<typeof arkade.programFromArtifact>[0];

const singleKey = { singleOperatorKey: true };
const nonceV2SwapPrograms: AssetSwapContract["programs"] = {
    wantAsset: arkade.programFromArtifact(
        assetSwapDirectedNonceArtifact as CompilerArtifact,
        singleKey,
    ),
    wantBtc: arkade.programFromArtifact(
        satsSwapDirectedNonceArtifact as CompilerArtifact,
        singleKey,
    ),
};

const assetRfqNonceDomain = new TextEncoder().encode("arkade/asset-rfq-nonce/v1");

/** Public commitment to the private RFQ status lookup ID. */
export const assetRfqNonce = (rfqId: string): Uint8Array => {
    if (!/^[0-9a-f]{64}$/i.test(rfqId)) throw new Error("rfqId must be 32 bytes of hex");
    return sha256.create().update(assetRfqNonceDomain).update(hex.decode(rfqId)).digest();
};

export type AssetSwapContractVersion = typeof ASSET_SWAP_DIRECTED_NONCE_V2;

/** What a version's constructor args are built from; asset fields are in internal byte order. */
export interface AssetSwapArgInputs {
    receiver: Uint8Array;
    amount: bigint;
    asset?: { txid: Uint8Array; groupIndex: number };
    user: Uint8Array;
    server: Uint8Array;
    exitDelay?: bigint;
    /** The x-only key that a directed `fulfill` requires. */
    taker?: Uint8Array;
    nonce?: Uint8Array;
}

export interface AssetSwapContract {
    /** Exit is appended later; it is in neither. */
    programs: Record<"wantAsset" | "wantBtc", ReturnType<typeof arkade.parseProgram>>;
    args(inputs: AssetSwapArgInputs): ConstructorParameters<typeof arkade.ArkadeProgramScript>[1];
}

const sharedArgs = ({ user, server, exitDelay }: AssetSwapArgInputs) => ({
    user,
    server,
    ...(exitDelay && { exitDelay }),
});

const directedArgs = (inputs: AssetSwapArgInputs, version: string) => {
    if (inputs.taker === undefined) throw new Error(`${version} needs a taker key`);
    return {
        receiver: inputs.receiver,
        amount: inputs.amount,
        ...(inputs.asset && {
            assetTxid: inputs.asset.txid,
            assetGroupIndex: inputs.asset.groupIndex,
        }),
        ...sharedArgs(inputs),
        taker: inputs.taker,
    };
};

const nonceArgs = (version: string) => (inputs: AssetSwapArgInputs) => {
    if (inputs.nonce === undefined) throw new Error(`${version} needs a nonce`);
    return { ...directedArgs(inputs, version), nonce: inputs.nonce };
};

export const ASSET_SWAP_CONTRACTS: Readonly<Record<AssetSwapContractVersion, AssetSwapContract>> = {
    [ASSET_SWAP_DIRECTED_NONCE_V2]: {
        programs: nonceV2SwapPrograms,
        args: nonceArgs(ASSET_SWAP_DIRECTED_NONCE_V2),
    },
};

/** What an RFQ asset swap advertises. */
export const ASSET_SWAP_CONTRACT_VERSIONS = [ASSET_SWAP_DIRECTED_NONCE_V2] as const;

/** Throws on an id this build cannot derive, and on none: none meant `asset-swap-v2`. */
export const assetSwapContractVersion = (id: string | undefined): AssetSwapContractVersion => {
    if (id !== undefined && Object.hasOwn(ASSET_SWAP_CONTRACTS, id)) {
        return id as AssetSwapContractVersion;
    }
    throw new Error(`unknown contract version ${id}`);
};
