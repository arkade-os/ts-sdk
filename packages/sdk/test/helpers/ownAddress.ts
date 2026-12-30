import type { ReadonlyWallet } from "../../src";

/** The address of the wallet's own script, whatever `getAddress()` answers. */
export function ownAddress(
    wallet: Pick<ReadonlyWallet, "offchainTapscript" | "network" | "operatorPubkey">,
): string {
    return wallet.offchainTapscript.address(wallet.network.hrp, wallet.operatorPubkey).encode();
}
