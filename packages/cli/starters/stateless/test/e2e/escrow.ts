import { execFile } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { account, type DeploymentRecord, fund } from "@arkade-os/cli";
import { afterAll, expect, vi } from "vitest";

export const root = new URL("../../", import.meta.url).pathname;
const RECORD = join(root, "deployments/regtest/Escrow.json");

/** Runs the project's own `arkade`, as a user would, and returns what it printed. */
export async function cli(...args: string[]): Promise<string> {
    try {
        const bin = join(root, "node_modules/.bin/arkade");
        return (await promisify(execFile)(bin, args, { cwd: root })).stdout;
    } catch (e) {
        const { stdout, stderr } = e as { stdout?: string; stderr?: string };
        throw new Error(`arkade ${args.join(" ")}: ${stderr || stdout}`);
    }
}

/**
 * A fresh escrow that `buyer` (the default account, dev0, when not given) buys from dev2 and
 * funds. A network keeps one record per contract, so each call replaces it; the record found
 * before the suite is put back after it.
 */
export async function deploy(buyer?: string): Promise<DeploymentRecord> {
    rmSync(RECORD, { force: true });
    await cli("deploy", ...(buyer ? ["--account", buyer] : []));
    return JSON.parse(readFileSync(RECORD, "utf8"));
}
const before = existsSync(RECORD) ? readFileSync(RECORD, "utf8") : undefined;
afterAll(() => (before ? writeFileSync(RECORD, before) : rmSync(RECORD, { force: true })));

/**
 * Gives a dev account a coin of `sats` from a batch of its own, paid through its boarding address:
 * the coins `arkade node up` funds it with lapse within minutes.
 */
export async function freshCoin(spec: string, sats: bigint): Promise<void> {
    const dev = await account(spec);
    try {
        const boarded = await fund(await dev.wallet.getBoardingAddress(), sats);
        const input = await vi.waitFor(
            async () => {
                const utxo = (await dev.wallet.getBoardingUtxos()).find((u) => u.txid === boarded);
                expect(utxo?.status.confirmed).toBe(true);
                return utxo as NonNullable<typeof utxo>;
            },
            { timeout: 30_000, interval: 500 },
        );
        await dev.wallet.settle({
            inputs: [input],
            outputs: [{ address: await dev.wallet.getAddress(), amount: sats }],
        });
    } finally {
        await dev.wallet.dispose();
    }
}
