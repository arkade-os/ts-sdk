import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import {
    Arkade,
    arkade,
    deriveDescriptorLeafPubKey,
    type ExtensionPacket,
    RestExecutorProvider,
    RestIndexerProvider,
    type Wallet,
} from "@arkade-os/sdk";
import { artifactId, legacyOperatorTemplate } from "@arkade-os/sdk/template";
import { scriptNumHex } from "./args";
import { type Account, openAccount } from "./accounts/source";
import { buildProject } from "./build";
import { UserError } from "./cli";
import { type ArkadeContext, context, contextAccount, currentContext, reach } from "./context";
import { confirmBroadcast } from "./guard";
import { loadProject, networkConfig } from "./project";
import {
    archiveRecord,
    type DeploymentRecord,
    loadRecord,
    recordPath,
    sameOperator,
    writeRecord,
} from "./records";

/** A key from an account's wallet; the wallet signs for it later through its descriptor. */
export interface KeyRef {
    descriptor: string;
}

/** A descriptor string stands for its key, as a KeyRef does; any other string is hex bytes. */
export type DeployParam = KeyRef | string | bigint | number | boolean | Uint8Array;

// The wallet that allocated a KeyRef, kept off its public shape: a symbol key survives a spread and
// stays out of JSON, and Symbol.for reaches it from another copy of this package.
const HOLDER = Symbol.for("arkade.keyref.wallet");
type HeldKey = KeyRef & { [HOLDER]?: Pick<Wallet, "signerForDescriptor"> };

/**
 * Opens an account once per script: `spec`, else `--account`, else `dev:dev0` on regtest. A test
 * that `arkade test` runs opens a regtest dev account (`dev:dev0` to `dev:dev9`) on each call, and
 * closes it with `wallet.dispose()`.
 */
export async function account(spec?: string): Promise<Account & { nextKey(): Promise<KeyRef> }> {
    const ctx = currentContext();
    const a = ctx ? await contextAccount(ctx, spec) : await testAccount(spec);
    return {
        ...a,
        async nextKey() {
            const descriptor = await a.wallet.getNextSigningDescriptor();
            if (!descriptor) throw new UserError(`${a.id} has no signing key`);
            const key: HeldKey = { descriptor, [HOLDER]: a.wallet };
            return key;
        },
    };
}

// Without a context there is no --account and no prompt, so only the regtest dev keys open.
async function testAccount(spec = "dev:dev0"): Promise<Account> {
    if (process.env.ARKADE_NETWORK !== "regtest" || !spec.startsWith("dev:")) {
        throw new UserError(
            "outside a script (`arkade run`), account() opens only dev:dev0 to dev:dev9, in a test that `arkade test` runs",
        );
    }
    const netConfig = networkConfig(await loadProject(process.cwd()), "regtest");
    const io = { out() {}, err() {}, prompt: async () => "" };
    return openAccount(spec, { network: "regtest", netConfig, io });
}

const hexOf = (b: Uint8Array) => Buffer.from(b).toString("hex");

const descriptorOf = (p: DeployParam): string | undefined =>
    typeof p === "string"
        ? p.startsWith("tr(")
            ? p
            : undefined
        : typeof p === "object" && !(p instanceof Uint8Array)
          ? p.descriptor
          : undefined;

/** The constructor args the SDK takes, and the same values as template variables. */
function bind(artifact: arkade.CompilerArtifact, params: Record<string, DeployParam>) {
    const types = new Map(artifact.constructorInputs.map((i) => [i.name, i.type]));
    const args: Record<string, Uint8Array | bigint | number> = {};
    const variables: Record<string, string> = {};
    const descriptors: Record<string, string> = {};
    for (const [name, param] of Object.entries(params)) {
        const type = types.get(name);
        if (!type) {
            throw new UserError(`${artifact.contractName} has no constructor parameter ${name}`);
        }
        const descriptor = descriptorOf(param);
        let value: Uint8Array | bigint | number;
        if (descriptor) {
            try {
                value = deriveDescriptorLeafPubKey(descriptor);
            } catch {
                throw new UserError(`${name}: not a key descriptor: ${descriptor}`);
            }
            descriptors[name] = descriptor;
        } else if (typeof param === "string") {
            if (!/^([0-9a-f]{2})*$/i.test(param)) {
                throw new UserError(`${name}: expected hex bytes or a key descriptor`);
            }
            value = Buffer.from(param, "hex");
        } else if (typeof param === "boolean") {
            value = param ? 1 : 0;
        } else {
            value = param as Uint8Array | bigint | number;
        }
        if (type === "pubkey" && value instanceof Uint8Array) {
            // The SDK takes x-only keys, templates compressed ones.
            const compressed = value.length === 32 ? Buffer.concat([Buffer.of(2), value]) : value;
            args[name] = compressed.subarray(1);
            variables[name] = hexOf(compressed);
        } else {
            args[name] = value;
            variables[name] = value instanceof Uint8Array ? hexOf(value) : scriptNumHex(value);
        }
    }
    return { args, variables, descriptors };
}

function readArtifact(ctx: ArkadeContext, contract: string): string {
    const path = join(ctx.project.root, "artifacts", `${contract}.json`);
    if (!existsSync(path)) {
        throw new UserError(`no artifacts/${contract}.json: is there a contracts/${contract}.ark?`);
    }
    return readFileSync(path, "utf8");
}

/** The constructor args a record's template variables stand for. */
export function argsFromVariables(
    artifact: arkade.CompilerArtifact,
    variables: Record<string, string>,
): Record<string, Uint8Array | bigint | number> {
    const types = new Map(artifact.constructorInputs.map((i) => [i.name, i.type]));
    return Object.fromEntries(
        Object.entries(variables).map(([name, hex]) => {
            const bytes = Buffer.from(hex, "hex");
            const type = types.get(name);
            return [
                name,
                type === "pubkey"
                    ? bytes.subarray(1)
                    : type === "int"
                      ? arkade.BigNum.decode(bytes)
                      : type === "bool"
                        ? Number(arkade.BigNum.decode(bytes))
                        : bytes,
            ];
        }),
    );
}

/** The contract instance for `args`; `singleOperatorKey` is the network's unless a record says otherwise. */
export async function instantiate(
    ctx: ArkadeContext,
    artifact: arkade.CompilerArtifact,
    args: Record<string, Uint8Array | bigint | number>,
    singleOperatorKey = ctx.singleOperatorKey,
): Promise<arkade.ArkadeContract> {
    const program = arkade.programFromArtifact(artifact, {
        singleOperatorKey,
        contracts: Object.keys(artifact.contracts ?? {}).map((c) =>
            JSON.parse(readArtifact(ctx, c)),
        ),
    });
    const ark = await Arkade.connect({
        arkade: { getInfo: async () => ctx.operator },
        ...(!singleOperatorKey && { emulatorPubkey: hexOf(ctx.keys.emulator) }),
    });
    try {
        return ark.contract(program, args);
    } catch (e) {
        throw new UserError(`${artifact.contractName}: ${(e as Error).message}`);
    }
}

/**
 * An HD account allocates a fresh key on every run, so a rerun swaps each fresh key for the
 * record's key of that param when the same account holds it; any other param must match as given.
 */
async function adoptRecordedKeys(
    r: DeploymentRecord,
    params: Record<string, DeployParam>,
): Promise<Record<string, DeployParam>> {
    const adopted = { ...params };
    for (const [name, p] of Object.entries(params)) {
        const pending = r.descriptors[name];
        const wallet =
            typeof p === "object" && !(p instanceof Uint8Array) && (p as HeldKey)[HOLDER];
        if (!pending || !wallet || (p as KeyRef).descriptor === pending) continue;
        const holds = await wallet.signerForDescriptor(pending).then(
            () => true,
            () => false,
        );
        if (holds) adopted[name] = { descriptor: pending, [HOLDER]: wallet } as HeldKey;
    }
    return adopted;
}

// Anyone may pay the address: only a coin of the recorded amount is taken for the funding.
async function fundingCoin(ctx: ArkadeContext, r: DeploymentRecord) {
    const indexer = new RestIndexerProvider(ctx.netConfig.operatorUrl as string);
    const { vtxos } = await indexer.getVtxos({ scripts: [r.pkScript] });
    return vtxos.find((v) => BigInt(v.value) === BigInt(r.funding.amount));
}

/** Uploads the artifact and the contract's delegation templates, and delegates each. */
async function register(
    ctx: ArkadeContext,
    contract: string,
    artifact: string,
    variables: Record<string, string>,
): Promise<Pick<DeploymentRecord, "templates" | "delegation">> {
    const url = ctx.netConfig.executorUrl as string;
    const executor = new RestExecutorProvider(url);
    const dir = join(ctx.project.root, "templates", contract);
    const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")) : [];
    const hint = ctx.network === "regtest" ? " (`arkade node up --executor`)" : "";
    return reach(
        "executor",
        url,
        async () => {
            // The executor reads `<OPERATOR_KEY:f>` as the operator's key tweaked by `f`: a contract
            // derived beside an emulator goes up spelled out, as `call` builds it.
            const spelled = async (document: string) =>
                ctx.singleOperatorKey
                    ? { document, artifacts: [artifact] }
                    : legacyOperatorTemplate(document, [artifact]);
            await executor.registerArtifact((await spelled("{}")).artifacts[0]);
            const templates: Record<string, string> = {};
            let delegation: string | undefined;
            for (const f of files.sort()) {
                const document = readFileSync(join(dir, f), "utf8");
                const parsed = JSON.parse(document);
                // An executor runs only a delegation; a template a party signs is built by `call`.
                if (!parsed.delegation) continue;
                const { id } = await executor.registerTemplate((await spelled(document)).document);
                templates[f.replace(/\.json$/, "")] = id;
                const declared = Object.keys(parsed.variables ?? {}).filter((v) => v in variables);
                const { id: delegationId } = await executor.registerDelegation(
                    id,
                    Object.fromEntries(declared.map((v) => [v, variables[v]])),
                );
                delegation = String(delegationId);
            }
            return { templates, delegation };
        },
        hint,
    );
}

/**
 * Instantiates `contract` with `params` and funds it from the script's account, recording it in
 * `deployments/<network>/<Contract>.json`. The record is written `pending` before the funding is
 * broadcast, so a rerun after an interruption completes it instead of funding twice. A rerun that
 * derives a funded record's address returns that record; one that changes it is refused, unless the
 * network's operator changed, which archives the old record and deploys anew.
 */
export async function deploy(
    contract: string,
    params: Record<string, DeployParam>,
    opts: { fund: bigint; register?: boolean; extensions?: ExtensionPacket[] },
): Promise<DeploymentRecord> {
    const ctx = context();
    const { project, network, io } = ctx;
    if (opts.register && !ctx.netConfig.executorUrl) {
        throw new UserError(`register needs networks.${network}.executorUrl in arkade.config.ts`);
    }
    if (opts.fund <= 0n) throw new UserError("fund must be a positive amount of sats");
    await buildProject(project, { check: true });
    const text = readArtifact(ctx, contract);
    const artifact: arkade.CompilerArtifact = JSON.parse(text);
    const file = relative(project.root, recordPath(ctx, contract));
    const previous = await loadRecord(ctx, contract);
    // Another operator's record (`arkade node reset`, a key rotation) is archived, not reused.
    const replaced = previous && !sameOperator(previous, ctx) ? previous : undefined;
    const prior = replaced ? undefined : previous;
    const { args, variables, descriptors } = bind(
        artifact,
        prior ? await adoptRecordedKeys(prior, params) : params,
    );
    const instance = await instantiate(ctx, artifact, args);
    const address = instance.address;

    if (prior?.funding.status === "pending") {
        // A send cut off between submit and finalize is only finalized here: Wallet.create never
        // recovers it, so without this the indexer may not show the coin and it would fund twice.
        await (await account()).wallet.finalizePendingTxs();
        const coin = await fundingCoin(ctx, prior);
        if (coin) {
            const { amount } = prior.funding;
            prior.funding = { status: "confirmed", amount, txid: coin.txid, vout: coin.vout };
            await writeRecord(ctx, prior);
        }
    }
    if (prior) {
        const names = new Set([
            ...Object.keys(prior.variables),
            ...Object.keys(variables),
            ...Object.keys(prior.descriptors),
            ...Object.keys(descriptors),
        ]);
        const changed = [...names].filter(
            (n) => prior.variables[n] !== variables[n] || prior.descriptors[n] !== descriptors[n],
        );
        if (prior.artifact.codeHash !== (artifact.codeHash ?? "")) changed.push("the artifact");
        if (prior.singleOperatorKey !== ctx.singleOperatorKey) changed.push("singleOperatorKey");
        if (changed.length === 0 && prior.address !== address) changed.push("the address");
        const what = changed.join(", ");
        if (prior.funding.status === "confirmed") {
            if (changed.length > 0) {
                throw new UserError(
                    `${file} already records a funded ${contract} at ${prior.address}; move or delete it to deploy a new one (this run changes ${what})`,
                );
            }
            const { txid, vout } = prior.funding;
            io.out(`${contract} is deployed at ${prior.address} (${txid}:${vout})`);
            return prior;
        }
        if (changed.length > 0) {
            throw new UserError(
                `${file} records an unfinished deploy to ${prior.address}, which holds no coin; this run changes ${what}. If that deploy's funding never went out, move or delete ${file} and rerun`,
            );
        }
    }
    const r: DeploymentRecord = {
        ...(prior ?? {
            format: "arkade-deployment/v1",
            network,
            contract,
            operator: {
                signerPubkey: hexOf(ctx.keys.server),
                emulatorPubkey: hexOf(ctx.keys.emulator),
            },
            singleOperatorKey: ctx.singleOperatorKey,
            artifact: {
                path: `artifacts/${contract}.json`,
                codeHash: artifact.codeHash ?? "",
                id: await artifactId(text),
            },
            variables,
            descriptors,
            address,
            pkScript: hexOf(instance.pkScript),
            createdAt: new Date().toISOString(),
        }),
        funding: { status: "pending", amount: String(opts.fund) },
    };

    const payer = await account();
    const min = ctx.operator.vtxoMinAmount;
    await confirmBroadcast(ctx, [
        `deploy ${contract} on ${network} from ${payer.id}`,
        `  to      ${address}`,
        `  amount  ${opts.fund} sats`,
        `  fee     ${min > 1n ? `none, or up to ${min - 1n} sats of change under the operator's minimum` : "none"}`,
    ]);
    if (opts.register && !r.templates) {
        Object.assign(r, await register(ctx, contract, text, r.variables));
    }
    if (replaced) {
        const to = await archiveRecord(ctx, replaced);
        io.out(
            `the ${network} operator changed: archived ${file} as ${relative(project.root, to)}`,
        );
    }
    await writeRecord(ctx, r);
    const txid = await payer.wallet.send({
        address,
        amount: Number(opts.fund),
        extensions: opts.extensions?.map((p) => ({ type: p.type(), payload: p.serialize() })),
    });
    // The SDK puts the recipients first, before change and extension outputs.
    r.funding = { status: "confirmed", amount: String(opts.fund), txid, vout: 0 };
    await writeRecord(ctx, r);
    io.out(`deployed ${contract} at ${address} (${txid}:0)`);
    return r;
}
