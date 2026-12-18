export * from "./types";
export * from "./predicates";
export * from "./targets";
export * from "./amount";
export * from "./handle";
export { PaymentRouter, AmbiguousRouteError } from "./router";
export { arkRail } from "./rails/ark";
export { arkAssetRail, ASSET_CARRIER_SATS } from "./rails/arkAsset";
export { onchainRail, walletFeeSource } from "./rails/onchain";
export { collabExitRail, COLLAB_EXIT_RAIL, CollabExitReturnedError } from "./rails/collabExit";

import { PaymentRouter } from "./router";
import { arkRail } from "./rails/ark";
import { arkAssetRail } from "./rails/arkAsset";
import { onchainRail, walletFeeSource } from "./rails/onchain";
import { collabExitRail, COLLAB_EXIT_RAIL } from "./rails/collabExit";
import type { Wallet } from "../index";

/**
 * Default payment router with the Wallet-only rails: `ark` (off-chain BTC send),
 * `ark-asset` (off-chain asset send), `collab-exit` (the executor's non-interactive
 * collaborative exit) and `onchain` (the interactive one).
 * Solver-routed rails live in `@arkade-os/swap` and are registered by the app.
 *
 * The default priority is `["ark", "ark-asset", "collab-exit", "onchain"]`.
 * `ark` and `ark-asset` never compete — the amount decides which is
 * available — so their order between themselves is immaterial. `collab-exit`
 * drops itself for what the executor cannot take, a wallet without one included,
 * for an amount outside the operator's limits,
 * and for a send the wallet's onchain coins can pay at once; `onchain` takes it. See
 * {@link collabExitRail} for what its handle reports and what the recipient gets.
 * `remove(COLLAB_EXIT_RAIL)` keeps every exit interactive, and an onchain send unambiguous under
 * `tieBreak: "require-choice"`.
 */
export function createDefaultPaymentRouter(wallet: Wallet): PaymentRouter {
    return new PaymentRouter({
        wallet,
        prefs: { priority: ["ark", "ark-asset", COLLAB_EXIT_RAIL, "onchain"] },
    })
        .use(arkRail())
        .use(arkAssetRail())
        .use(onchainRail({ feeInfo: walletFeeSource(wallet) }))
        .use(
            collabExitRail({
                feeInfo: walletFeeSource(wallet),
                executor: () => wallet.getExecutorManager(),
            }),
        );
}
