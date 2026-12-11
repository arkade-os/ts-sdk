import { resolve } from "node:path";
import { type Command, UserError } from "../cli";
import { withContext } from "../context";
import { callable, missingSigners, openBundle, submitBundle, verifyBundle, who } from "../spend";

export const usage = "<spend.json>: submit a spend bundle once every party has signed";

export const run: Command["run"] = async (args, flags, io) => {
    const [file] = args;
    if (!file || args.length > 1) throw new UserError(`usage: arkade submit ${usage}`);
    const b = await openBundle(resolve(file), flags.network);
    await withContext(flags, io, async (ctx) => {
        const c = await callable(ctx, b.contract, b.function);
        const missing = missingSigners(b, c.program, c.leaf);
        if (missing.length > 0) {
            throw new UserError(
                `${file} is missing signatures from ${who(c.record, missing)}: each adds theirs with \`arkade sign ${file} --account <a>\``,
            );
        }
        await verifyBundle(ctx, c, b, file);
        await submitBundle(ctx, c, b);
    });
};
