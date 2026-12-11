import { UserError } from "./cli";
import { currentContext } from "./context";
import { type ArkadeConfig, findProjectRoot } from "./project";
import { fund as fundStack, mine as mineStack, type Stack } from "./stack/compose";
import { realExec } from "./stack/exec";

export type { ArkadeConfig, NetworkConfig } from "./project";
export { type ArkadeContext, context } from "./context";
export { account, argsFromVariables, type DeployParam, deploy, type KeyRef } from "./deploy";
export { type ExitPath, exitPaths } from "./exits";
export type { DeploymentRecord } from "./records";

/** Types an `arkade.config.ts`. */
export function defineConfig(c: ArkadeConfig): ArkadeConfig {
    return c;
}

function stack(): Stack {
    const ctx = currentContext();
    // A test that `arkade test` runs has no context, only the network it sets in the environment.
    if (!ctx && process.env.ARKADE_NETWORK !== "regtest") {
        throw new UserError(
            "mine and fund run in a script (`arkade run`) or a test (`arkade test`)",
        );
    }
    if (ctx && ctx.network !== "regtest") {
        throw new UserError(`mine and fund drive the local regtest stack, not ${ctx.network}`);
    }
    return {
        dir: ctx?.project.root ?? findProjectRoot(process.cwd()),
        executor: false,
        exec: realExec,
    };
}

/** Mines `n` blocks on the local regtest stack. */
export const mine = async (n = 1): Promise<void> => mineStack(stack(), n);

/** Pays `sats` from the local stack's faucet: off-chain to an Arkade address, else on-chain. */
export const fund = async (address: string, sats: bigint): Promise<string> =>
    fundStack(stack(), address, sats);
