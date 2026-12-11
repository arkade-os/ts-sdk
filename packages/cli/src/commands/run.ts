import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { type Command, type Flags, type Io, UserError } from "../cli";
import { CONTEXT, createContext } from "../context";

export const usage = "<script.ts>: run a script against --network, with --account resolved";

/** Runs `file` with its context set where the `@arkade-os/cli` helpers read it. */
export async function runScript(file: string, flags: Flags, io: Io): Promise<void> {
    const ctx = await createContext(flags, io, process.cwd());
    if (!existsSync(file)) throw new UserError(`no script at ${file}`);
    const global = globalThis as { [CONTEXT]?: unknown };
    global[CONTEXT] = ctx;
    try {
        await import(pathToFileURL(file).href);
    } finally {
        delete global[CONTEXT];
        for (const opening of ctx.accounts.values()) {
            await opening.then(
                (a) => a.wallet.dispose(),
                () => {},
            );
        }
    }
}

export const run: Command["run"] = async (args, flags, io) => {
    if (!args[0]) throw new UserError(`usage: arkade run ${usage}`);
    await runScript(resolve(args[0]), flags, io);
};
