import type { Identity, NetworkName, Wallet } from "@arkade-os/sdk";
import { UserError, type Io } from "../cli";
import type { NetworkConfig } from "../project";
import { devSource } from "./dev";
import { envSource } from "./env";
import { keystoreSource } from "./keystore";

export { arkadeHome } from "./keystore";

export interface Account {
    /** "source:name" */
    id: string;
    wallet: Wallet;
    identity: Identity;
}

export interface AccountContext {
    network: NetworkName;
    netConfig: NetworkConfig;
    io: Io;
}

export interface AccountSource {
    list(): Promise<string[]>;
    open(name: string, ctx: AccountContext): Promise<Account>;
}

export const sources: Record<string, AccountSource> = {
    keystore: keystoreSource,
    dev: devSource,
    env: envSource,
};

/** A bare name means `keystore:<name>`. */
export async function openAccount(spec: string, ctx: AccountContext): Promise<Account> {
    const i = spec.indexOf(":");
    const [source, name] = i < 0 ? ["keystore", spec] : [spec.slice(0, i), spec.slice(i + 1)];
    const s = sources[source];
    if (!s)
        throw new UserError(
            `unknown account source "${source}" (${Object.keys(sources).join(", ")})`,
        );
    return s.open(name, ctx);
}
