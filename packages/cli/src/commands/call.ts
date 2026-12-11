import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { OnchainWallet, RestIndexerProvider } from "@arkade-os/sdk";
import {
    buildTemplateSpend,
    TemplateError,
    type TemplateSpend,
    templateOnchainSources,
    templateSources,
} from "@arkade-os/sdk/template";
import { parseVariables, readArgsFile } from "../args";
import { contextAccount, withContext } from "../context";
import { liveCoin } from "../chain";
import { type Command, UserError } from "../cli";
import {
    callable,
    encodePsbt,
    missingSigners,
    onchainProvider,
    type SpendBundle,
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
        const indexer = new RestIndexerProvider(ctx.netConfig.operatorUrl);
        const coin = await liveCoin(indexer, c.record);
        if (coin.status === "spent")
            throw new UserError(`${contract} has been spent by ${coin.by}`);
        const onchain = c.document.type === "onchain" ? onchainProvider(ctx) : undefined;
        const sources = onchain
            ? await templateOnchainSources(onchain, [coin.outpoint])
            : await templateSources(indexer, [coin.outpoint]);
        const feeRate =
            onchain && Math.max((await onchain.getFeeRate()) ?? 0, OnchainWallet.MIN_FEE_RATE);
        let spend: TemplateSpend;
        try {
            spend = await buildTemplateSpend({
                document: c.document,
                artifacts: c.artifacts,
                keys: { ...ctx.keys, exitDelay: ctx.operator.unilateralExitDelay },
                variables: Object.fromEntries(
                    Object.entries(variables).map(([k, v]) => [k, Buffer.from(v, "hex")]),
                ),
                sources,
                fee: { dust: ctx.operator.dust, ...(feeRate && { onchainFeeRate: feeRate }) },
                checkpointTapscript: Buffer.from(ctx.operator.checkpointTapscript, "hex"),
            });
        } catch (e) {
            if (e instanceof TemplateError) throw new UserError(`${c.file}: ${e.message}`);
            throw e;
        }
        const b: SpendBundle = {
            format: "arkade-spend/v1",
            network: ctx.network,
            contract,
            function: fn,
            kind: spend.kind,
            covenant: spend.covenant,
            arkTx: encodePsbt(spend.arkTx),
            checkpoints: spend.checkpoints.map(encodePsbt),
        };
        await signBundle(b, c, (await contextAccount(ctx)).wallet);
        const missing = missingSigners(b, c.program, c.leaf);
        if (missing.length === 0 && !values["sign-only"]) {
            return submitBundle(ctx, b);
        }
        const out = resolve(values.o ?? "spend.json");
        await writeBundle(out, b);
        io.out(`wrote ${out}`);
        if (missing.length > 0) io.out(`missing signatures from ${who(c.record, missing)}`);
    });
};
