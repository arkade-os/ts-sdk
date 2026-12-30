/** Payment rails backed by an Arkade Intents solver. They live here because
 *  the SDK does not depend on this package; `PaymentRail` is structural, so
 *  the app registers them with `use()`. */
export {
    CROSS_ASSET_RAIL,
    crossAssetRail,
    type CrossAssetPhase,
    type CrossAssetRailDeps,
    type CrossAssetSwap,
} from "./crossAsset";

/** The v2 swap rails: `SwapClient`-backed, one dep each, and the router that
 *  registers them beside core's own. */
export {
    LIGHTNING_RAIL,
    lightningRail,
} from "./lightning";
export {
    ONCHAIN_SWAP_RAIL,
    claimFeeSats,
    onchainSwapRail,
    type OnchainSwapRailDeps,
} from "./onchainSwap";
export {
    SWAP_ROUTER_PRIORITY,
    createSwapPaymentRouter,
    type SwapPaymentRouterConfig,
} from "./router";
export {
    PAYMENT_STATUS,
    isTerminalStatus,
    paymentStatusOf,
} from "./status";
export {
    SwapPaymentFailedError,
    railAvailable,
    receiverExact,
    swapHandle,
    type SwapRailClient,
} from "./swapRail";
