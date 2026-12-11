import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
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

export const recordPath = (ctx: ArkadeContext, contract: string) =>
    join(ctx.project.root, "deployments", ctx.network, `${contract}.json`);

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

/** Atomic, so an interrupted write leaves the previous record whole. */
export async function writeRecord(ctx: ArkadeContext, r: DeploymentRecord): Promise<void> {
    const path = recordPath(ctx, r.contract);
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify(r, null, 4)}\n`);
    await rename(tmp, path);
}

/** The address commits to the operator's keys: under other keys the record names another contract. */
export function assertSameOperator(r: DeploymentRecord, ctx: ArkadeContext): void {
    const signer = Buffer.from(ctx.keys.server).toString("hex");
    const emulator = Buffer.from(ctx.keys.emulator).toString("hex");
    if (r.operator.signerPubkey === signer && r.operator.emulatorPubkey === emulator) return;
    const keys = (s: string, e: string) => (s === e ? s : `${s} (emulator ${e})`);
    throw new UserError(
        `${r.contract} was deployed against operator ${keys(r.operator.signerPubkey, r.operator.emulatorPubkey)}, the ${ctx.network} network now has ${keys(signer, emulator)}; redeploy`,
    );
}
