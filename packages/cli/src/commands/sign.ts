import { resolve } from "node:path";
import { type Command, UserError } from "../cli";
import { contextAccount, withContext } from "../context";
import { confirmBroadcast } from "../guard";
import {
    callable,
    missingSigners,
    openBundle,
    signBundle,
    summary,
    verifyBundle,
    who,
    writeBundle,
} from "../spend";

export const usage = "<spend.json> --account <a>: add the account's signatures to a spend bundle";

export const run: Command["run"] = async (args, flags, io) => {
    const [file] = args;
    if (!file || args.length > 1) throw new UserError(`usage: arkade sign ${usage}`);
    const path = resolve(file);
    const b = await openBundle(path, flags.network);
    await withContext(flags, io, async (ctx) => {
        const c = await callable(ctx, b.contract, b.function);
        await verifyBundle(ctx, c, b, file);
        for (const line of summary(b, c.record)) io.out(line);
        await confirmBroadcast(ctx, [], "sign");
        const account = await contextAccount(ctx);
        const signed = await signBundle(b, c, account.wallet);
        const missing = missingSigners(b, c.program, c.leaf);
        if (signed.length === 0) {
            throw new UserError(
                missing.length > 0
                    ? `${account.id} holds none of the keys ${file} is missing: ${who(c.record, missing)}`
                    : `${file} has every signature: run \`arkade submit ${file}\``,
            );
        }
        await writeBundle(path, b);
        io.out(
            missing.length > 0
                ? `signed ${file}; missing signatures from ${who(c.record, missing)}`
                : `signed ${file}; it is complete: run \`arkade submit ${file}\``,
        );
    });
};
