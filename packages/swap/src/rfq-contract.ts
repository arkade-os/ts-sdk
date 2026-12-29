export const RFQ_CONTRACT_VERSIONS_KEY = "contract_versions";
export const RFQ_CONTRACT_VERSION_KEY = "contract_version";
export const RFQ_CONTRACT_VERSION_UNSUPPORTED = "contract_version_unsupported";

export const UNIFIED_HTLC_V1 = "unified-htlc-v1";
export const UNIFIED_HTLC_V2 = "unified-htlc-v2";
export type UnifiedHtlcVersion = typeof UNIFIED_HTLC_V1 | typeof UNIFIED_HTLC_V2;

export const ASSET_SWAP_V2 = "asset-swap-v2";
/** The nonce covenant whose `fulfill` arkd co-signs alone, on its key tweaked by `fulfill`. */
export const ASSET_SWAP_DIRECTED_NONCE_V2 = "asset-swap-directed-nonce-v2";
/** A quote without a negotiated version uses this tree. */
export const ASSET_SWAP_BASELINE = ASSET_SWAP_V2;
