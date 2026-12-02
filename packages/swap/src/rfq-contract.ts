export const RFQ_CONTRACT_VERSIONS_KEY = "contract_versions";
export const RFQ_CONTRACT_VERSION_KEY = "contract_version";
export const RFQ_CONTRACT_VERSION_UNSUPPORTED = "contract_version_unsupported";

export const ASSET_SWAP_V2 = "asset-swap-v2";
/** The public-offer covenant: `fulfill` pays the output at the deposit's own input index. */
export const ASSET_SWAP_V3 = "asset-swap-v3";
/** The directed covenant: `fulfill` also needs the quoting solver's `taker` signature. */
export const ASSET_SWAP_DIRECTED = "asset-swap-directed";
export const ASSET_SWAP_DIRECTED_NONCE = "asset-swap-directed-nonce";
/** The nonce covenant whose `fulfill` arkd co-signs alone, on its key tweaked by `fulfill`. */
export const ASSET_SWAP_DIRECTED_NONCE_V2 = "asset-swap-directed-nonce-v2";
/** A quote without a negotiated version uses this tree. */
export const ASSET_SWAP_BASELINE = ASSET_SWAP_V2;
