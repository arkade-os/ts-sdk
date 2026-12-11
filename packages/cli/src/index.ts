import { UserError } from "./cli";
import { context } from "./context";
import type { ArkadeConfig } from "./project";
import { fund as fundStack, mine as mineStack, type Stack } from "./stack/compose";
import { realExec } from "./stack/exec";

export type { ArkadeConfig, NetworkConfig } from "./project";
export { type ArkadeContext, context } from "./context";
export { account, type DeployParam, deploy, type KeyRef } from "./deploy";
export type { DeploymentRecord } from "./records";

/** Types an `arkade.config.ts`. */
export function defineConfig(c: ArkadeConfig): ArkadeConfig {
    return c;
}

function stack(): Stack {
    const ctx = context();
    if (ctx.network !== "regtest") {
        throw new UserError(`mine and fund drive the local regtest stack, not ${ctx.network}`);
    }
    return { dir: ctx.project.root, executor: false, exec: realExec };
}

/** Mines `n` blocks on the local regtest stack. */
export const mine = (n = 1): Promise<void> => mineStack(stack(), n);

/** Pays `sats` from the local stack's faucet: off-chain to an Arkade address, else on-chain. */
export const fund = (address: string, sats: bigint): Promise<string> =>
    fundStack(stack(), address, sats);
