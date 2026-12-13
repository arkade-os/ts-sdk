import { existsSync, readdirSync, readFileSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
    ArkAddress,
    ArkError,
    arkade,
    decodeTapscript,
    ESPLORA_URL,
    EsploraProvider,
    ForeignDescriptorError,
    getNetwork,
    type Identity,
    type NetworkName,
    RestEmulatorProvider,
    RestIndexerProvider,
    RestOperatorProvider,
    scriptFromTapLeafScript,
    Transaction,
    type Wallet,
} from "@arkade-os/sdk";
import {
    buildTemplateSpend,
    submitTemplateSpend,
    TemplateError,
    type TemplateSpend,
    templateOnchainSources,
    templateSources,
} from "@arkade-os/sdk/template";
import { Address, OutScript } from "@scure/btc-signer";
import type { ScalarType } from "./args";
import { liveCoin } from "./chain";
import { UserError } from "./cli";
import type { ArkadeContext } from "./context";
import { confirmBroadcast } from "./guard";
import { type DeploymentRecord, plainName, readRecord } from "./records";

/** A spend that travels between the parties who sign it; the checkpoints go with the ark tx. */
export interface SpendBundle {
    format: "arkade-spend/v1";
    network: NetworkName;
    contract: string;
    function: string;
    kind: "virtual" | "onchain";
    covenant: boolean;
    /** The template's variables the build used, canonical hex. */
    variables: Record<string, string>;
    /** The build's fee inputs: `dust` in sats, `onchainFeeRate` in sat/vB. */
    fee: { dust: string; onchainFeeRate?: number };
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
    const vars = b?.variables;
    if (
        b?.format !== "arkade-spend/v1" ||
        vars === null ||
        typeof vars !== "object" ||
        Array.isArray(vars) ||
        !Object.values(vars).every((v) => typeof v === "string" && /^([0-9a-f]{2})*$/i.test(v)) ||
        !/^\d+$/.test(b.fee?.dust) ||
        !Array.isArray(b.checkpoints)
    ) {
        throw new UserError(`${path} is not an arkade-spend/v1 bundle`);
    }
    try {
        for (const psbt of [b.arkTx, ...b.checkpoints]) decode(psbt);
    } catch (e) {
        throw new UserError(`${path} holds a malformed PSBT: ${(e as Error).message}`);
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
            // ponytail: reads only the N-of-N leaf shapes decodeTapscript knows (plain, CSV, CLTV,
            // condition); a threshold leaf is refused, and reading its keys this way would ask
            // every key to sign. Upgrade: take the signers from the program's compiled leaf.
            let keys: string[];
            try {
                keys = decodeTapscript(scriptFromTapLeafScript(leaf)).params.pubkeys.map(hexOf);
            } catch {
                throw new UserError(
                    `${b.contract}.${b.function}: input ${i} spends a leaf that is not an N-of-N multisig`,
                );
            }
            if (keys.length !== parties.length) {
                throw new UserError(`${b.contract}.${b.function} does not spend the leaf ${fn}`);
            }
            const signed = new Set((input.tapScriptSig ?? []).map(([{ pubKey }]) => hexOf(pubKey)));
            for (const [j, k] of keys.entries()) if (parties[j] && !signed.has(k)) missing.add(k);
        }
    }
    return [...missing];
}

/** A contract function's deployment, artifacts and template, as the project holds them. */
export interface Callable {
    record: DeploymentRecord;
    artifact: arkade.CompilerArtifact;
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
    const file = `templates/${contract}/${plainName(fn)}.json`;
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
        artifact,
        artifacts: [...byName.values()],
        program,
        document,
        leaf: spend?.leaf ?? fn,
        file,
    };
}

// The SDK reports its missing optional peer as a plain Error, caused by the failed import.
const missingVm = (e: unknown) =>
    e instanceof Error &&
    (e.cause as { code?: unknown } | undefined)?.code === "ERR_MODULE_NOT_FOUND" &&
    e.message.includes("@arkade-os/vm");

/** Builds what `c`'s template describes from the contract's live coin, unsigned. */
export async function buildBundle(
    ctx: ArkadeContext,
    c: Callable,
    fn: string,
    variables: Record<string, string>,
    fee: SpendBundle["fee"],
): Promise<SpendBundle> {
    const indexer = new RestIndexerProvider(ctx.netConfig.operatorUrl);
    const coin = await liveCoin(indexer, c.record);
    if (coin.status === "spent") {
        throw new UserError(`${c.record.contract} has been spent by ${coin.by}`);
    }
    const sources =
        c.document.type === "onchain"
            ? await templateOnchainSources(onchainProvider(ctx), [coin.outpoint])
            : await templateSources(indexer, [coin.outpoint]);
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
            fee: { ...fee, dust: BigInt(fee.dust) },
            checkpointTapscript: Buffer.from(ctx.operator.checkpointTapscript, "hex"),
            singleOperatorKey: c.record.singleOperatorKey,
        });
    } catch (e) {
        if (e instanceof TemplateError || missingVm(e)) {
            throw new UserError(`${c.file}: ${(e as Error).message}`);
        }
        throw e;
    }
    return {
        format: "arkade-spend/v1",
        network: ctx.network,
        contract: c.record.contract,
        function: fn,
        kind: spend.kind,
        covenant: spend.covenant,
        variables,
        fee,
        arkTx: encodePsbt(spend.arkTx),
        checkpoints: spend.checkpoints.map(encodePsbt),
    };
}

// The txid leaves out every signature, so a signed bundle matches its unsigned rebuild; beside it,
// what each input's signature commits to: its leaf, its prevout and its sighash type.
function signedOver(psbt: string): string {
    const tx = decode(psbt);
    const parts: unknown[] = [tx.id];
    for (let i = 0; i < tx.inputsLength; i++) {
        const { tapLeafScript, witnessUtxo, sighashType = 0 } = tx.getInput(i);
        // SIGHASH_ALL (1) signs what DEFAULT (0) does.
        parts.push(tapLeafScript, witnessUtxo, sighashType === 1 ? 0 : sighashType);
    }
    return JSON.stringify(parts, (_, v) =>
        v instanceof Uint8Array ? hexOf(v) : typeof v === "bigint" ? String(v) : v,
    );
}

const built = (b: SpendBundle) =>
    [b.kind, b.covenant, ...[b.arkTx, ...b.checkpoints].map(signedOver)].join();

/**
 * Refuses a bundle whose transactions are not what its template builds from the live coin with the
 * bundle's variables and fee, so a party never signs or submits a spend someone else rewrote.
 */
export async function verifyBundle(ctx: ArkadeContext, c: Callable, b: SpendBundle, file: string) {
    const rebuilt = await buildBundle(ctx, c, b.function, b.variables, b.fee);
    if (built(rebuilt) !== built(b)) {
        throw new UserError(
            `${file} is not the spend ${c.file} builds from ${b.contract}'s live coin with the bundle's variables: refusing it`,
        );
    }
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

export const onchainProvider = (ctx: Pick<ArkadeContext, "network" | "netConfig">) =>
    new EsploraProvider(ctx.netConfig.esploraUrl ?? ESPLORA_URL[ctx.network]);

function feeOf(tx: Transaction): bigint {
    let fee = 0n;
    for (let i = 0; i < tx.inputsLength; i++) fee += tx.getInput(i).witnessUtxo!.amount;
    for (let i = 0; i < tx.outputsLength; i++) fee -= tx.getOutput(i).amount!;
    return fee;
}

/** The address an output pays, beside its script: an Ark address off chain, a bitcoin one on chain. */
function destination(b: SpendBundle, r: DeploymentRecord, script: Uint8Array): string {
    const network = getNetwork(b.network);
    let address: string | undefined;
    try {
        const out = OutScript.decode(script);
        if (b.kind === "onchain") address = Address(network).encode(out);
        else if (out.type === "tr") {
            const operator = Buffer.from(r.operator.signerPubkey, "hex").subarray(1);
            address = new ArkAddress(operator, out.pubkey, network.hrp).encode();
        }
    } catch {
        // A data or anchor output has no address.
    }
    return address ? `${address} (${hexOf(script)})` : hexOf(script);
}

/** What the bundle pays, to whom, its fee, and the variables it sets beyond the record's. */
export function summary(b: SpendBundle, r: DeploymentRecord): string[] {
    const tx = decode(b.arkTx);
    const lines = [`${b.contract}.${b.function} on ${b.network}`];
    for (const [name, value] of Object.entries(b.variables)) {
        if (r.variables[name] !== value) lines.push(`  set  ${name} = ${value}`);
    }
    for (let i = 0; i < tx.outputsLength; i++) {
        const { script, amount } = tx.getOutput(i);
        lines.push(`  to   ${destination(b, r, script!)}  ${amount} sats`);
    }
    return [...lines, `  fee  ${feeOf(tx)} sats`];
}

/** Confirms on mainnet, submits, and prints the txid. */
export async function submitBundle(ctx: ArkadeContext, c: Callable, b: SpendBundle): Promise<void> {
    await confirmBroadcast(ctx, summary(b, c.record));
    const { emulatorUrl, operatorUrl } = ctx.netConfig;
    const arkTx = decode(b.arkTx);
    let txid: string;
    try {
        txid = await submitTemplateSpend(
            { ...b, arkTx, checkpoints: b.checkpoints.map(decode), fee: feeOf(arkTx) },
            {
                operator: new RestOperatorProvider(operatorUrl),
                emulator: emulatorUrl ? new RestEmulatorProvider(emulatorUrl) : undefined,
                onchain: b.kind === "onchain" ? onchainProvider(ctx) : undefined,
            },
        );
    } catch (e) {
        // A timelock not yet reached or a failing script: the operator's reason is the answer.
        if (!(e instanceof ArkError)) throw e;
        throw new UserError(`the operator refused ${b.contract}.${b.function}: ${e.message}`);
    }
    ctx.io.out(`submitted ${b.contract}.${b.function}: ${txid}`);
}
