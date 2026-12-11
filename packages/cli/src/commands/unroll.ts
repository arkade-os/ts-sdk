import { type OnchainProvider, OnchainWallet, RestIndexerProvider, Unroll } from "@arkade-os/sdk";
import { liveCoin } from "../chain";
import { type Command, UserError } from "../cli";
import { contextAccount, withContext } from "../context";
import { confirmBroadcast } from "../guard";
import { readRecord } from "../records";
import { onchainProvider } from "../spend";

export const usage =
    "<Contract>: put the contract's live coin on chain, paying fees from the account";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Whether the node knows `txid`. ponytail: the explorer lags the node by seconds, so it is asked ten
 * times a second apart; a longer lag leaves the broadcast's own error to stand.
 */
async function published(explorer: OnchainProvider, txid: string): Promise<boolean> {
    for (let i = 0; i < 10; i++) {
        try {
            await explorer.getTxStatus(txid);
            return true;
        } catch {
            await sleep(1000);
        }
    }
    return false;
}

export const run: Command["run"] = async (args, flags, io) => {
    const [contract] = args;
    if (!contract || args.length > 1) throw new UserError(`usage: arkade unroll ${usage}`);
    await withContext(flags, io, async (ctx) => {
        const record = await readRecord(ctx, contract);
        const coin = await liveCoin(new RestIndexerProvider(ctx.netConfig.operatorUrl), record);
        if (coin.status === "spent")
            throw new UserError(`${contract} has been spent by ${coin.by}`);
        const { wallet, identity } = await contextAccount(ctx);
        // The account's own coins pay the fees; the wallet is no contract key.
        const explorer = onchainProvider(ctx);
        const bumper = await OnchainWallet.create(identity, ctx.network, explorer);
        const { txid, vout } = coin.outpoint;
        await confirmBroadcast(ctx, [
            `unroll ${contract} ${txid}:${vout} on ${ctx.network}`,
            `  fees from ${bumper.address}`,
        ]);
        const session = await Unroll.sessionFor(wallet, coin.outpoint, bumper);
        // Driven by hand so each step prints before it blocks: a WAIT lasts until a block is mined.
        for (;;) {
            const step = await session.next();
            if (step.type === Unroll.StepType.DONE) {
                io.out(`DONE ${step.vtxoTxid}`);
                io.out(`next: arkade call ${contract} <exit function>`);
                if (ctx.network === "regtest") {
                    io.out(
                        "`arkade node mine <n>` passes an exit delay; `call` says how many blocks are left",
                    );
                }
                await step.do();
                return;
            }
            if (step.type === Unroll.StepType.WAIT) {
                io.out(`WAIT ${step.txid}`);
                if (ctx.network === "regtest") io.out("  mine it: arkade node mine 1");
            } else {
                io.out(`UNROLL ${step.tx.id}`);
            }
            try {
                await step.do();
            } catch (e) {
                // An unroll through a coin spent off chain makes the operator publish that spend's
                // checkpoint itself, so the step's transaction may be out already: then wait for it.
                if (
                    step.type !== Unroll.StepType.UNROLL ||
                    !(await published(explorer, step.tx.id))
                )
                    throw e;
                io.out(`  already published: ${step.tx.id}`);
            }
            await sleep(1000);
        }
    });
};
