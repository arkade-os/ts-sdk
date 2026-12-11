import { existsSync, readdirSync, readFileSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
    arkade,
    decodeTapscript,
    ESPLORA_URL,
    EsploraProvider,
    ForeignDescriptorError,
    type Identity,
    type NetworkName,
    RestEmulatorProvider,
    RestOperatorProvider,
    scriptFromTapLeafScript,
    Transaction,
    type Wallet,
} from "@arkade-os/sdk";
import { submitTemplateSpend } from "@arkade-os/sdk/template";
import type { ScalarType } from "./args";
import { UserError } from "./cli";
import type { ArkadeContext } from "./context";
import { confirmBroadcast } from "./guard";
import { type DeploymentRecord, readRecord } from "./records";

/** A spend that travels between the parties who sign it; the checkpoints go with the ark tx. */
export interface SpendBundle {
    format: "arkade-spend/v1";
    network: NetworkName;
    contract: string;
    function: string;
    kind: "virtual" | "onchain";
    covenant: boolean;
    /** Base64 PSBTs. */
    arkTx: string;
    checkpoints: string[];
}

/** Atomic, so an interrupted write leaves the signatures already collected. */
export async function writeBundle(path: string, b: SpendBundle): Promise<void> {
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify(b, null, 4)}\n`);
    await rename(tmp, path);
}

export async function readBundle(path: string): Promise<SpendBundle> {
    let b: SpendBundle;
    try {
        b = JSON.parse(await readFile(path, "utf8"));
    } catch (e) {
        throw new UserError(`${path}: ${(e as Error).message}`);
    }
    if (b?.format !== "arkade-spend/v1") {
        throw new UserError(`${path} is not an arkade-spend/v1 bundle`);
    }
    return b;
}

/** The bundle at `path`, refused unless it spends on `network`. */
export async function openBundle(path: string, network: NetworkName): Promise<SpendBundle> {
    const b = await readBundle(path);
    if (b.network !== network) {
        throw new UserError(`${path} spends on ${b.network}: pass --network ${b.network}`);
    }
    return b;
}

const decode = (psbt: string) => Transaction.fromPSBT(Buffer.from(psbt, "base64"));
export const encodePsbt = (tx: Transaction) => Buffer.from(tx.toPSBT()).toString("base64");
const hexOf = (b: Uint8Array) => Buffer.from(b).toString("hex");

// The operator's key, plain or tweaked by a covenant, is signed for at submit.
const isOperator = (ref: arkade.SignerRef) =>
    typeof ref === "string"
        ? ref === "$operatorKey"
        : "tweak" in ref && ref.tweak === "$operatorKey";

/**
 * The x-only keys of `fn` (a leaf, as the program names it) without a signature on every input yet.
 * The operator's and the emulator's are never missing: they sign at submit.
 */
export function missingSigners(b: SpendBundle, program: arkade.Program, fn: string): string[] {
    const def = program.functions[fn];
    if (!def) throw new UserError(`${b.contract} has no function ${fn}`);
    // The leaf's keys are the signers in order, with the emulator's inserted where it signs.
    const parties = def.tapscript.signers.map((ref) => !isOperator(ref));
    if (def.arkadeScript && def.tapscript.emulator !== null) {
        parties.splice(def.tapscript.emulatorIndex ?? parties.length, 0, false);
    }
    const missing = new Set<string>();
    for (const tx of [b.arkTx, ...b.checkpoints].map(decode)) {
        for (let i = 0; i < tx.inputsLength; i++) {
            const input = tx.getInput(i);
            const leaf = input.tapLeafScript?.[0];
            if (!leaf) throw new UserError(`${b.contract}.${b.function}: input ${i} has no leaf`);
            const keys = decodeTapscript(scriptFromTapLeafScript(leaf)).params.pubkeys.map(hexOf);
            if (keys.length !== parties.length) {
                throw new UserError(`${b.contract}.${b.function} does not spend the leaf ${fn}`);
            }
            const signed = new Set((input.tapScriptSig ?? []).map(([{ pubKey }]) => hexOf(pubKey)));
            for (const [j, k] of keys.entries()) if (parties[j] && !signed.has(k)) missing.add(k);
        }
    }
    return [...missing];
}

/** What `sign` and `submit` read back from the project for a bundle. */
export interface Callable {
    record: DeploymentRecord;
    artifacts: arkade.CompilerArtifact[];
    program: arkade.Program;
    /** The `template/v1` document. */
    document: { type?: string; variables?: Record<string, ScalarType>; inputs?: unknown[] };
    /** The leaf the template spends, as the program names it. */
    leaf: string;
    file: string;
}

/** The deployment, artifacts and template of `templates/<contract>/<fn>.json`. */
export async function callable(
    ctx: ArkadeContext,
    contract: string,
    fn: string,
): Promise<Callable> {
    const record = await readRecord(ctx, contract);
    const file = `templates/${contract}/${fn}.json`;
    const path = join(ctx.project.root, file);
    if (!existsSync(path)) throw new UserError(`no template for ${contract}.${fn} at ${file}`);
    const document = JSON.parse(readFileSync(path, "utf8"));
    const dir = join(ctx.project.root, "artifacts");
    const byName = new Map<string, arkade.CompilerArtifact>(
        readdirSync(dir)
            .filter((f) => f.endsWith(".json"))
            .map((f) => [f.slice(0, -5), JSON.parse(readFileSync(join(dir, f), "utf8"))]),
    );
    const artifact = JSON.parse(readFileSync(join(ctx.project.root, record.artifact.path), "utf8"));
    const program = arkade.programFromArtifact(artifact, {
        singleOperatorKey: record.singleOperatorKey,
        contracts: Object.keys(artifact.contracts ?? {}).flatMap((c) => byName.get(c) ?? []),
    });
    const spend = (document.inputs?.[0] as { spend?: { leaf?: string } } | undefined)?.spend;
    return {
        record,
        artifacts: [...byName.values()],
        program,
        document,
        leaf: spend?.leaf ?? fn,
        file,
    };
}

/**
 * Adds the signatures still missing for the keys the record maps to a descriptor `wallet` holds;
 * returns those keys.
 */
export async function signBundle(
    b: SpendBundle,
    c: Callable,
    wallet: Pick<Wallet, "signerForDescriptor">,
): Promise<string[]> {
    const missing = missingSigners(b, c.program, c.leaf);
    let arkTx = decode(b.arkTx);
    let checkpoints = b.checkpoints.map(decode);
    const signed: string[] = [];
    for (const ref of c.program.functions[c.leaf].tapscript.signers) {
        const descriptor = typeof ref === "string" ? c.record.descriptors[ref.slice(1)] : undefined;
        if (!descriptor) continue;
        let identity: Identity;
        try {
            identity = await wallet.signerForDescriptor(descriptor);
        } catch (e) {
            if (e instanceof ForeignDescriptorError) continue;
            throw e;
        }
        const key = hexOf(await identity.xOnlyPublicKey());
        if (!missing.includes(key) || signed.includes(key)) continue;
        arkTx = await identity.sign(arkTx);
        checkpoints = await Promise.all(checkpoints.map((tx) => identity.sign(tx)));
        signed.push(key);
    }
    b.arkTx = encodePsbt(arkTx);
    b.checkpoints = checkpoints.map(encodePsbt);
    return signed;
}

/** Names each key by the record's param bound to it. */
export const who = (r: DeploymentRecord, keys: string[]): string =>
    keys
        .map((k) => {
            const name = Object.keys(r.variables).find((n) => r.variables[n].slice(2) === k);
            return name ? `${name} (${k})` : k;
        })
        .join(", ");

export const onchainProvider = (ctx: ArkadeContext) =>
    new EsploraProvider(ctx.netConfig.esploraUrl ?? ESPLORA_URL[ctx.network]);

function feeOf(tx: Transaction): bigint {
    let fee = 0n;
    for (let i = 0; i < tx.inputsLength; i++) fee += tx.getInput(i).witnessUtxo!.amount;
    for (let i = 0; i < tx.outputsLength; i++) fee -= tx.getOutput(i).amount!;
    return fee;
}

/** What the bundle pays, to whom, and its fee. */
export function summary(b: SpendBundle): string[] {
    const tx = decode(b.arkTx);
    const lines = [`${b.contract}.${b.function} on ${b.network}`];
    for (let i = 0; i < tx.outputsLength; i++) {
        const { script, amount } = tx.getOutput(i);
        lines.push(`  to   ${hexOf(script!)}  ${amount} sats`);
    }
    return [...lines, `  fee  ${feeOf(tx)} sats`];
}

/** Confirms on mainnet, submits, and prints the txid. */
export async function submitBundle(ctx: ArkadeContext, b: SpendBundle): Promise<void> {
    await confirmBroadcast(ctx, summary(b));
    const { emulatorUrl, operatorUrl } = ctx.netConfig;
    const arkTx = decode(b.arkTx);
    const txid = await submitTemplateSpend(
        { ...b, arkTx, checkpoints: b.checkpoints.map(decode), fee: feeOf(arkTx) },
        {
            operator: new RestOperatorProvider(operatorUrl),
            emulator: emulatorUrl ? new RestEmulatorProvider(emulatorUrl) : undefined,
            onchain: b.kind === "onchain" ? onchainProvider(ctx) : undefined,
        },
    );
    ctx.io.out(`submitted ${b.contract}.${b.function}: ${txid}`);
}
