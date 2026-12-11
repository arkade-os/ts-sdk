import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { type Command, type Flags, type Io, UserError } from "../cli";
import { CONTEXT, withContext } from "../context";

export const usage = "<script.ts>: run a script against --network, with --account resolved";

/** Runs `file` with its context set where the `@arkade-os/cli` helpers read it. */
export function runScript(file: string, flags: Flags, io: Io): Promise<void> {
    return withContext(flags, io, async (ctx) => {
        if (!existsSync(file)) throw new UserError(`no script at ${file}`);
        const global = globalThis as { [CONTEXT]?: unknown };
        global[CONTEXT] = ctx;
        try {
            await import(pathToFileURL(file).href);
        } finally {
            delete global[CONTEXT];
        }
    });
}

export const run: Command["run"] = async (args, flags, io) => {
    if (!args[0]) throw new UserError(`usage: arkade run ${usage}`);
    await runScript(resolve(args[0]), flags, io);
};
