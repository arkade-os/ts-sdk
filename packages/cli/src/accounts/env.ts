import { SingleKey } from "@arkade-os/sdk";
import { UserError } from "../cli";
import type { AccountSource } from "./source";
import { openWallet } from "./wallet";

const TEST_NETWORKS = ["regtest", "testnet", "signet", "mutinynet"];

export const envSource: AccountSource = {
    async list() {
        return process.env.ARKADE_PRIVATE_KEY ? [""] : [];
    },
    async open(_name, { network, netConfig }) {
        if (!TEST_NETWORKS.includes(network)) {
            throw new UserError(`ARKADE_PRIVATE_KEY is not accepted on ${network}`);
        }
        const key = process.env.ARKADE_PRIVATE_KEY;
        if (!key) throw new UserError("ARKADE_PRIVATE_KEY is not set");
        const identity = SingleKey.fromHex(key);
        // One database per key: a static wallet's state must not mix across keys.
        const name = Buffer.from(await identity.xOnlyPublicKey())
            .toString("hex")
            .slice(0, 16);
        const wallet = await openWallet(identity, false, {
            source: "env",
            name,
            network,
            netConfig,
        });
        return { id: "env:", wallet, identity };
    },
};
