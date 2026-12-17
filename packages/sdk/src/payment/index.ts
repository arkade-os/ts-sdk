export * from "./types";
export * from "./predicates";
export * from "./targets";
export * from "./amount";
export * from "./handle";
export { PaymentRouter, AmbiguousRouteError } from "./router";
export { arkRail } from "./rails/ark";
export { arkAssetRail, ASSET_CARRIER_SATS } from "./rails/arkAsset";
export { onchainRail, walletFeeSource } from "./rails/onchain";
export { collabExitRail, COLLAB_EXIT_RAIL } from "./rails/collabExit";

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
 * and for an amount outside the operator's limits; `onchain` takes it. Its handle
 * ends at `sent`, not `settled`, and its payout is short of the amount when the
 * executor's fee rose since the quote (by up to the quoted fee, or 500 sats if
 * that is more):
 * `remove(COLLAB_EXIT_RAIL)` keeps every exit interactive. It also drops itself for a send
 * the wallet's onchain coins can pay at once, with no batch, which `onchain` then takes.
 *
 * With an executor, an onchain send can have two rails, so `tieBreak: "require-choice"`
 * throws {@link AmbiguousRouteError}: the two differ in what `settled` waits for, whether the app
 * must stay open, and the fee guarantee. Choose through `options()`, or `remove(COLLAB_EXIT_RAIL)`.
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
