import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { NetworkName } from "@arkade-os/sdk";
import { UserError } from "./cli";
import type { ArkadeContext } from "./context";

/** `deployments/<network>/<Contract>.json`, committed: it is how a counterparty finds the contract. */
export interface DeploymentRecord {
    format: "arkade-deployment/v1";
    network: NetworkName;
    contract: string;
    operator: { signerPubkey: string; emulatorPubkey: string };
    singleOperatorKey: boolean;
    artifact: { path: string; codeHash: string; id: string };
    /** Constructor values as template variables, canonical hex. */
    variables: Record<string, string>;
    /** Constructor key param → descriptor. */
    descriptors: Record<string, string>;
    address: string;
    pkScript: string;
    funding: { status: "pending" | "confirmed"; amount: string; txid?: string; vout?: number };
    /** Function → template id, when registered. */
    templates?: Record<string, string>;
    delegation?: string;
    createdAt: string;
}

// Names arrive from argv and from spend bundles: a path in one would reach outside the project.
const NAME = /^[A-Za-z_][\w-]*$/;

/** `name`, refused unless it is a plain contract or function name. */
export function plainName(name: unknown): string {
    if (typeof name !== "string" || !NAME.test(name)) {
        throw new UserError(`${JSON.stringify(name)} is not a plain name`);
    }
    return name;
}

export const recordPath = (ctx: ArkadeContext, contract: string) =>
    join(ctx.project.root, "deployments", ctx.network, `${plainName(contract)}.json`);

/** The record as written, whatever operator it names; undefined when there is none. */
export async function loadRecord(
    ctx: ArkadeContext,
    contract: string,
): Promise<DeploymentRecord | undefined> {
    let text: string;
    try {
        text = await readFile(recordPath(ctx, contract), "utf8");
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw e;
    }
    const r = JSON.parse(text) as DeploymentRecord;
    if (r.format !== "arkade-deployment/v1") {
        throw new UserError(`${recordPath(ctx, contract)} is not an arkade-deployment/v1 record`);
    }
    return r;
}

export async function readRecord(ctx: ArkadeContext, contract: string): Promise<DeploymentRecord> {
    const r = await loadRecord(ctx, contract);
    if (!r) {
        throw new UserError(
            `no deployment of ${contract} on ${ctx.network}: run \`arkade deploy --network ${ctx.network}\``,
        );
    }
    assertSameOperator(r, ctx);
    return r;
}

/** Writes `data` to `path` and flushes it, so a rename or link that follows publishes it whole. */
export async function writeDurably(
    path: string,
    data: string,
    opts: { flag?: string; mode?: number } = {},
): Promise<void> {
    const file = await open(path, opts.flag ?? "w", opts.mode);
    try {
        await file.writeFile(data);
        await file.sync();
    } finally {
        await file.close();
    }
}

/** Atomic, so an interrupted write leaves the previous record whole. */
export async function writeRecord(ctx: ArkadeContext, r: DeploymentRecord): Promise<void> {
    const path = recordPath(ctx, r.contract);
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    try {
        await writeDurably(tmp, `${JSON.stringify(r, null, 4)}\n`);
        await rename(tmp, path);
    } catch (e) {
        await rm(tmp, { force: true });
        throw e;
    }
}

const hexOf = (b: Uint8Array) => Buffer.from(b).toString("hex");

export const sameOperator = (r: DeploymentRecord, ctx: ArkadeContext): boolean =>
    r.operator.signerPubkey === hexOf(ctx.keys.server) &&
    r.operator.emulatorPubkey === hexOf(ctx.keys.emulator);

/** The address commits to the operator's keys: under other keys the record names another contract. */
export function assertSameOperator(r: DeploymentRecord, ctx: ArkadeContext): void {
    if (sameOperator(r, ctx)) return;
    const signer = hexOf(ctx.keys.server);
    const emulator = hexOf(ctx.keys.emulator);
    const keys = (s: string, e: string) => (s === e ? s : `${s} (emulator ${e})`);
    throw new UserError(
        `${r.contract} was deployed against operator ${keys(r.operator.signerPubkey, r.operator.emulatorPubkey)}, the ${ctx.network} network now has ${keys(signer, emulator)}; redeploy`,
    );
}

/** Moves a record aside as `<Contract>.<createdAt>.json` in its folder, never deleting it. */
export async function archiveRecord(ctx: ArkadeContext, r: DeploymentRecord): Promise<string> {
    const path = recordPath(ctx, r.contract);
    const stamp = r.createdAt.replace(/[-:]/g, "").slice(0, 15);
    const to = join(dirname(path), `${r.contract}.${stamp}.json`);
    await rename(path, to);
    return to;
}
