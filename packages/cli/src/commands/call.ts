import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { OnchainWallet, RestIndexerProvider } from "@arkade-os/sdk";
import { parseVariables, readArgsFile } from "../args";
import { liveCoin } from "../chain";
import { type Command, UserError } from "../cli";
import { contextAccount, withContext } from "../context";
import { exitPaths, exitReadiness, resolveDelays } from "../exits";
import {
    buildBundle,
    callable,
    missingSigners,
    onchainProvider,
    signBundle,
    submitBundle,
    who,
    writeBundle,
} from "../spend";

export const usage =
    "<Contract> <fn> [--var k=v]... [--args f.json|-] [--sign-only] [-o spend.json]: spend a contract";

function parse(args: string[]) {
    try {
        return parseArgs({
            args,
            allowPositionals: true,
            options: {
                var: { type: "string", multiple: true },
                args: { type: "string" },
                "sign-only": { type: "boolean" },
                o: { type: "string", short: "o" },
            },
        });
    } catch (e) {
        throw new UserError(`${(e as Error).message}\nusage: arkade call ${usage}`);
    }
}

export const run: Command["run"] = async (args, flags, io) => {
    const { values, positionals } = parse(args);
    const [contract, fn] = positionals;
    if (!contract || !fn || positionals.length > 2) {
        throw new UserError(`usage: arkade call ${usage}`);
    }
    const json = values.args === undefined ? undefined : await readArgsFile(values.args);
    await withContext(flags, io, async (ctx) => {
        const c = await callable(ctx, contract, fn);
        const variables = parseVariables(
            c.document.variables ?? {},
            c.record.variables,
            json,
            values.var ?? [],
        );
        const onchain = c.document.type === "onchain" ? onchainProvider(ctx) : undefined;
        const exit = exitPaths(c.artifact).find((p) => p.leaf === c.leaf);
        if (onchain && exit) {
            const coin = await liveCoin(
                new RestIndexerProvider(ctx.netConfig.operatorUrl),
                c.record,
            );
            const delays = resolveDelays(
                exit,
                c.record.variables,
                ctx.operator.unilateralExitDelay,
            );
            const reasons =
                coin.status === "live"
                    ? await exitReadiness(onchain, coin.outpoint, exit, delays)
                    : [];
            if (reasons.length > 0) {
                throw new UserError(reasons.join("\n").replace("<Contract>", contract));
            }
        }
        const rate =
            onchain && Math.max((await onchain.getFeeRate()) ?? 0, OnchainWallet.MIN_FEE_RATE);
        const fee = { dust: String(ctx.operator.dust), ...(rate && { onchainFeeRate: rate }) };
        const b = await buildBundle(ctx, c, fn, variables, fee);
        await signBundle(b, c, (await contextAccount(ctx)).wallet);
        const missing = missingSigners(b, c.program, c.leaf);
        if (missing.length === 0 && !values["sign-only"]) {
            return submitBundle(ctx, c, b);
        }
        const out = resolve(values.o ?? "spend.json");
        if (existsSync(out)) {
            throw new UserError(
                `${out} already exists; it may hold other parties' signatures: choose another -o or remove it`,
            );
        }
        await writeBundle(out, b);
        io.out(`wrote ${out}`);
        if (missing.length > 0) io.out(`missing signatures from ${who(c.record, missing)}`);
    });
};
