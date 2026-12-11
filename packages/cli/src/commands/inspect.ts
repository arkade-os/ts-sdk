import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type arkade, Extension, RestIndexerProvider, Transaction } from "@arkade-os/sdk";
import { liveCoin } from "../chain";
import { type Command, UserError } from "../cli";
import { withContext } from "../context";
import { argsFromVariables, instantiate } from "../deploy";
import { describeExits, exitPaths } from "../exits";
import { readRecord } from "../records";

export const usage = "<Contract>: show a deployment, its live coin and its unilateral exits";

const hexOf = (b: Uint8Array) => Buffer.from(b).toString("hex");

// A transaction without an extension output has no packets.
function packetLines(psbt: string): string[] {
    try {
        const tx = Transaction.fromPSBT(Buffer.from(psbt, "base64"));
        return Extension.fromTx(tx)
            .getPackets()
            .map((p) => `  packet ${p.type()}: ${hexOf(p.serialize())}`);
    } catch {
        return [];
    }
}

export const run: Command["run"] = async (args, flags, io) => {
    const [contract] = args;
    if (!contract || args.length > 1) throw new UserError(`usage: arkade inspect ${usage}`);
    await withContext(flags, io, async (ctx) => {
        const r = await readRecord(ctx, contract);
        const artifact: arkade.CompilerArtifact = JSON.parse(
            readFileSync(join(ctx.project.root, r.artifact.path), "utf8"),
        );
        const derived = (
            await instantiate(
                ctx,
                artifact,
                argsFromVariables(artifact, r.variables),
                r.singleOperatorKey,
            )
        ).address;
        io.out(`${contract} on ${ctx.network}`);
        io.out(`address  ${r.address}`);
        for (const [name, value] of Object.entries(r.variables)) io.out(`  ${name} = ${value}`);

        const indexer = new RestIndexerProvider(ctx.netConfig.operatorUrl);
        const coin = await liveCoin(indexer, r);
        if (coin.status === "spent") {
            io.out(`live coin  none, spent by ${coin.by}`);
        } else {
            const { txid, vout } = coin.outpoint;
            io.out(`live coin  ${txid}:${vout}`);
            const {
                txs: [psbt],
            } = await indexer.getVirtualTxs([txid]);
            if (psbt) for (const line of packetLines(psbt)) io.out(line);
        }
        for (const line of describeExits(exitPaths(artifact), r.variables)) io.out(line);
        if (derived !== r.address) {
            throw new UserError(
                `the address derived from the artifact and variables is ${derived}, which does not match the record's ${r.address}`,
            );
        }
    });
};
