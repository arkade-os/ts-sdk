import { MnemonicIdentity } from "@arkade-os/sdk";
import { UserError } from "../cli";
import type { AccountSource } from "./source";
import { openWallet } from "./wallet";

// Public on purpose: these are regtest-only throwaway keys, like anvil's.
const MNEMONIC = "test test test test test test test test test test test junk";
const NAME = /^dev[0-9]$/;

export const devSource: AccountSource = {
    async list() {
        return Array.from({ length: 10 }, (_, i) => `dev${i}`);
    },
    async open(name, { network, netConfig }) {
        if (network !== "regtest") throw new UserError("dev accounts are regtest only");
        if (!NAME.test(name)) throw new UserError(`unknown dev account "${name}" (dev0..dev9)`);
        const identity = MnemonicIdentity.fromMnemonic(MNEMONIC, {
            isMainnet: false,
            passphrase: name,
        });
        const wallet = await openWallet(identity, true, {
            source: "dev",
            name,
            network,
            netConfig,
        });
        return { id: `dev:${name}`, wallet, identity };
    },
};
