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
