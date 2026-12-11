import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
    type arkade,
    Extension,
    ExtensionNotFoundError,
    RestIndexerProvider,
    Transaction,
} from "@arkade-os/sdk";
import { liveCoin } from "../chain";
import { type Command, UserError } from "../cli";
import { withContext } from "../context";
import { argsFromVariables, instantiate } from "../deploy";
import { describeExits, exitPaths } from "../exits";
import { readRecord } from "../records";

export const usage = "<Contract>: show a deployment, its live coin and its unilateral exits";

const hexOf = (b: Uint8Array) => Buffer.from(b).toString("hex");

function packetLines(txid: string, psbt: string): string[] {
    let tx: Transaction;
    try {
        tx = Transaction.fromPSBT(Buffer.from(psbt, "base64"));
    } catch (e) {
        throw new UserError(`cannot read ark tx ${txid}: ${(e as Error).message}`);
    }
    try {
        return Extension.fromTx(tx)
            .getPackets()
            .map((p) => `  packet ${p.type()}: ${hexOf(p.serialize())}`);
    } catch (e) {
        if (e instanceof ExtensionNotFoundError) return [];
        throw new UserError(`cannot read the packets of ark tx ${txid}: ${(e as Error).message}`);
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
        const args = argsFromVariables(artifact, r.variables);
        const derived = (await instantiate(ctx, artifact, args, r.singleOperatorKey)).address;
        io.out(`${contract} on ${ctx.network}`);
        io.out(`address  ${r.address}`);
        io.out(`derived  ${derived}`);
        // Numbers in decimal, keys and bytes in hex, as a counterparty checks them.
        for (const [name, value] of Object.entries(r.variables)) {
            const arg = args[name];
            io.out(
                `  ${name} = ${typeof arg === "bigint" || typeof arg === "number" ? arg : value}`,
            );
        }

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
            if (psbt) for (const line of packetLines(txid, psbt)) io.out(line);
        }
        const exits = describeExits(
            exitPaths(artifact),
            r.variables,
            ctx.operator.unilateralExitDelay,
        );
        for (const line of exits) io.out(line);
        if (derived !== r.address) {
            throw new UserError(
                `the address derived from the artifact and variables is ${derived}, which does not match the record's ${r.address}`,
            );
        }
    });
};
