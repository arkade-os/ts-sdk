import { execFile } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { account, type DeploymentRecord, fund } from "@arkade-os/cli";
import { afterAll, expect, vi } from "vitest";

export const root = new URL("../../", import.meta.url).pathname;
const RECORD = join(root, "deployments/regtest/Counter.json");

/** The count's packet type, as contracts/Counter.ark reads it. */
export const COUNT = 2;

/** A count as packet 2 holds it: 8 bytes, little-endian. */
export function countBytes(n: bigint): Uint8Array {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(n);
    return b;
}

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

/** The live coin and its count, as `arkade inspect` shows them. */
export async function live(): Promise<{ outpoint: string; count: bigint }> {
    const out = await cli("inspect", "Counter");
    const outpoint = /live coin {2}([0-9a-f]{64}:\d+)/.exec(out)?.[1];
    const packet = new RegExp(`packet ${COUNT}: ([0-9a-f]{16})\\n`).exec(out)?.[1];
    if (!outpoint || !packet) throw new Error(`no live coin with a count:\n${out}`);
    return { outpoint, count: Buffer.from(packet, "hex").readBigUInt64LE() };
}

/**
 * A fresh counter that `owner` (the default account, dev0, when not given) owns and funds. A
 * network keeps one record per contract, so each call replaces it; the record found before the
 * suite is put back after it.
 */
export async function deploy(owner?: string): Promise<DeploymentRecord> {
    rmSync(RECORD, { force: true });
    await cli("deploy", ...(owner ? ["--account", owner] : []));
    return JSON.parse(readFileSync(RECORD, "utf8"));
}
const before = existsSync(RECORD) ? readFileSync(RECORD, "utf8") : undefined;
afterAll(() => (before ? writeFileSync(RECORD, before) : rmSync(RECORD, { force: true })));

/**
 * Settles all of a dev account's coins, with `sats` more paid through its boarding address, into
 * one coin of a batch of its own: the coins `arkade node up` funds it with lapse within minutes.
 */
export async function freshCoin(spec: string, sats: bigint): Promise<void> {
    const dev = await account(spec);
    try {
        const boarded = await fund(await dev.wallet.getBoardingAddress(), sats);
        await vi.waitFor(
            async () => {
                const utxo = (await dev.wallet.getBoardingUtxos()).find((u) => u.txid === boarded);
                expect(utxo?.status.confirmed).toBe(true);
            },
            { timeout: 30_000, interval: 500 },
        );
        await dev.wallet.settle();
    } finally {
        await dev.wallet.dispose();
    }
}
