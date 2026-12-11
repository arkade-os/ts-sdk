/**
 * Build and submit spends from `template/v1` documents, with the Executor's own builder. Needs the
 * optional peer `@arkade-os/template`, which is loaded on first use. Node only: the peer reads its
 * WebAssembly through `node:fs`.
 *
 * @module template
 */

import type { TemplateSource } from "@arkade-os/template";
import { base64, hex } from "@scure/base";
import { Script } from "@scure/btc-signer";
import { equalBytes } from "@scure/btc-signer/utils.js";

import { type CompilerArtifact, withLegacyOperatorLeaves } from "./arkade/artifact";
import { computeArkadeScriptPublicKey } from "./arkade/tweak";
import { submitOnchainSpend } from "./contracts/onchainSpend";
import { Extension, ExtensionNotFoundError } from "./extension";
import type { OperatorProvider } from "./providers/ark";
import type { EmulatorProvider } from "./providers/emulator";
import type { IndexerProvider } from "./providers/indexer";
import type { OnchainProvider } from "./providers/onchain";
import { scriptFromTapLeafScript } from "./script/base";
import { encodeVariables } from "./script/executor/executorTemplate";
import { CSVMultisigTapscript } from "./script/tapscript";
import {
    buildOffchainTx,
    combineTapscriptSigs,
    submitOffchainTx,
    submitViaEmulator,
} from "./utils/arkTransaction";
import { optionalPeerError } from "./utils/optionalPeer";
import { resolvePrevTxs } from "./utils/prevoutTx";
import { Transaction } from "./utils/transaction";
import {
    ConditionWitness,
    getArkPsbtFields,
    OperatorKeyTweak,
    PrevoutTxField,
    setArkPsbtField,
    VtxoTaprootTree,
} from "./utils/unknownFields";
import type { Outpoint } from "./wallet";
import { getNormalizedVtxos } from "./wallet/vtxo";

export type { TemplateSource };

/** A variable's value: `int` as a number or bigint, `bool` as a boolean, any other type as bytes. */
export type TemplateValue = Uint8Array | bigint | number | boolean;

export interface TemplateSpendInput {
    /** The `template/v1` document, of type `virtual` or `onchain`. */
    document: string | object;
    /** The artifacts the document references by id. */
    artifacts: (CompilerArtifact | string)[];
    /**
     * 33-byte compressed keys, and `exitDelay`, the operator's `unilateralExitDelay`, which a contract
     * with `<OPERATOR_EXIT_DELAY>` in any leaf needs.
     */
    keys: { server: Uint8Array; emulator?: Uint8Array; cosigner?: Uint8Array; exitDelay?: bigint };
    variables: Record<string, TemplateValue>;
    /** One per template input, in order. */
    sources: TemplateSource[];
    /** `onchainFeeRate` (sat/vB) is required for an `onchain` template; without `fee`, `dust` is 0. */
    fee?: { onchainFeeRate?: number; dust: bigint };
    /** `OperatorInfo.checkpointTapscript`, required for a `virtual` template. */
    checkpointTapscript?: Uint8Array;
    /**
     * The mode `programFromArtifact` derived the contracts with. Under `false`, as beside an
     * emulator, each `<OPERATOR_KEY:f>` builds as {@link legacyOperatorTemplate} spells it out.
     * Default `true`.
     */
    singleOperatorKey?: boolean;
}

export interface TemplateSpend {
    kind: "virtual" | "onchain";
    /** The ark transaction, or the onchain one. */
    arkTx: Transaction;
    /** One per input of a `virtual` spend, none for an `onchain` one. */
    checkpoints: Transaction[];
    /** An input's leaf names the emulator's key, so the emulator must cosign. */
    covenant: boolean;
    fee: bigint;
}

/** The builder rejected the template, a variable or a source. */
export class TemplateError extends Error {
    override readonly name = "TemplateError";
}

// The peer is imported on first use, so its TemplateError cannot be re-exported: it is rethrown as
// this module's own.
async function withPeer<T>(use: (peer: typeof import("@arkade-os/template")) => Promise<T>) {
    let peer: typeof import("@arkade-os/template");
    try {
        peer = await import("@arkade-os/template");
    } catch (error) {
        throw optionalPeerError(error, "@arkade-os/template", "template");
    }
    try {
        return await use(peer);
    } catch (error) {
        if (error instanceof peer.TemplateError) throw new TemplateError(error.message);
        throw error;
    }
}

const json = (value: string | object) =>
    typeof value === "string" ? value : JSON.stringify(value);

/** The id an Executor registers `document` under. */
export function templateId(document: string | object): Promise<string> {
    return withPeer((peer) => peer.templateId(json(document)));
}

/** The id a document references `artifact` by. */
export function artifactId(artifact: CompilerArtifact | string): Promise<string> {
    return withPeer((peer) => peer.artifactId(json(artifact)));
}

/**
 * `document` and `artifacts` as a builder must read them for contracts derived with
 * `singleOperatorKey: false`: the builder reads `<OPERATOR_KEY:f>` as the operator's key tweaked by
 * `f`, so each one is spelled out as the operator's key and the emulator's key tweaked by `f`, and
 * the document names the rewritten artifacts by their ids.
 * ponytail: a parent's `contracts` pin covers its child's leaves as compiled, so a child with
 * `<OPERATOR_KEY:f>` no longer matches it. Upgrade: a builder that reads the legacy mode itself.
 */
export async function legacyOperatorTemplate(
    document: string | object,
    artifacts: (CompilerArtifact | string)[],
): Promise<{ document: string; artifacts: string[] }> {
    const ids = new Map<string, string>();
    const rewritten = await Promise.all(
        artifacts.map(async (artifact) => {
            const parsed = typeof artifact === "string" ? JSON.parse(artifact) : artifact;
            const legacy = json(withLegacyOperatorLeaves(parsed));
            ids.set(await artifactId(artifact), await artifactId(legacy));
            return legacy;
        }),
    );
    // A definition is a reference to an artifact or an artifact inline.
    const spelled = JSON.stringify(
        typeof document === "string" ? JSON.parse(document) : document,
        (key, value) =>
            key !== "definition" || typeof value !== "object" || value === null
                ? value
                : typeof value.artifact === "string"
                  ? { ...value, artifact: ids.get(value.artifact) ?? value.artifact }
                  : Array.isArray(value.functions)
                    ? withLegacyOperatorLeaves(value)
                    : value,
    );
    return { document: spelled, artifacts: rewritten };
}

/**
 * Build the unsigned spend `input.document` describes. A `virtual` spend gets its checkpoints, and
 * each input carries the transaction that created its source.
 */
export async function buildTemplateSpend(input: TemplateSpendInput): Promise<TemplateSpend> {
    const { document, artifacts } =
        input.singleOperatorKey === false
            ? await legacyOperatorTemplate(input.document, input.artifacts)
            : { document: json(input.document), artifacts: input.artifacts.map(json) };
    const kind = (JSON.parse(document) as { type?: unknown }).type;
    if (kind !== "virtual" && kind !== "onchain") {
        throw new TemplateError(`only virtual and onchain templates are built, not ${kind}`);
    }
    const { keys, sources } = input;
    const { psbt, fee } = await withPeer((peer) =>
        peer.build({
            document,
            artifacts,
            keys: {
                server: hex.encode(keys.server),
                ...(keys.emulator && { emulator: hex.encode(keys.emulator) }),
                ...(keys.cosigner && { cosigner: hex.encode(keys.cosigner) }),
                exitDelay: keys.exitDelay,
            },
            variables: encodeVariables(input.variables),
            sources,
            fee: input.fee ?? { dust: 0n },
        }),
    );
    const tx = Transaction.fromPSBT(base64.decode(psbt));
    const covenant = namesEmulatorKey(tx, keys);

    if (kind === "onchain") {
        // The emulator checks each input against the transaction that created it.
        if (covenant) {
            sources.forEach((s, i) => setArkPsbtField(tx, i, PrevoutTxField, hex.decode(s.tx)));
        }
        return { kind, arkTx: tx, checkpoints: [], covenant, fee };
    }

    if (!input.checkpointTapscript) {
        throw new Error("a virtual template needs the operator's checkpointTapscript");
    }
    const { arkTx, checkpoints } = buildOffchainTx(
        sources.map((source, i) => ({
            txid: source.txid,
            vout: source.vout,
            value: Number(source.amount),
            tapLeafScript: tx.getInput(i).tapLeafScript![0],
            tapTree: getArkPsbtFields(tx, i, VtxoTaprootTree)[0],
            operatorKeyTweaks: getArkPsbtFields(tx, i, OperatorKeyTweak)[0],
            prevArkTx: hex.decode(source.tx),
            conditionWitness: getArkPsbtFields(tx, i, ConditionWitness)[0],
        })),
        Array.from({ length: tx.outputsLength }, (_, i) => tx.getOutput(i)),
        CSVMultisigTapscript.decode(input.checkpointTapscript),
        { lockTime: tx.lockTime, sequences: sources.map((_, i) => tx.getInput(i).sequence!) },
    );
    return { kind, arkTx, checkpoints, covenant, fee };
}

// Without an emulator of its own the operator holds the emulator key and runs the script itself.
function namesEmulatorKey(tx: Transaction, { server, emulator }: TemplateSpendInput["keys"]) {
    if (!emulator || equalBytes(emulator, server)) return false;
    let packet;
    try {
        packet = Extension.fromTx(tx).getEmulatorPacket();
    } catch (error) {
        if (error instanceof ExtensionNotFoundError) return false;
        throw error;
    }
    return (packet?.entries ?? []).some(({ vin, script }) => {
        const key = computeArkadeScriptPublicKey(emulator, script);
        const leaf = scriptFromTapLeafScript(tx.getInput(vin).tapLeafScript![0]);
        return Script.decode(leaf).some((op) => op instanceof Uint8Array && equalBytes(op, key));
    });
}

const seconds = (date: Date | string) => Math.floor(new Date(date).getTime() / 1000);

/** The sources of virtual outputs: each one's amount, assets and expiry, and its creating tx. */
export async function templateSources(
    indexer: IndexerProvider,
    outpoints: Outpoint[],
): Promise<TemplateSource[]> {
    const { vtxos } = await getNormalizedVtxos(indexer, { outpoints });
    const txs = await resolvePrevTxs(
        outpoints.map((o) => o.txid),
        indexer,
    );
    return outpoints.map(({ txid, vout }) => {
        const vtxo = vtxos.find((v) => v.txid === txid && v.vout === vout);
        if (!vtxo) throw new Error(`the indexer knows no virtual output ${txid}:${vout}`);
        return {
            txid,
            vout,
            tx: hex.encode(txs.get(txid)!),
            amount: BigInt(vtxo.value),
            assets: vtxo.assets?.map(({ assetId, amount }) => ({ id: assetId, amount })),
            expiry: vtxo.expiresAt && seconds(vtxo.expiresAt),
            createdAt: vtxo.createdAt && seconds(vtxo.createdAt),
            swept: vtxo.isSwept,
        };
    });
}

/** The sources of onchain outputs, read from the transactions that created them. */
export function templateOnchainSources(
    onchain: OnchainProvider,
    outpoints: Outpoint[],
): Promise<TemplateSource[]> {
    return Promise.all(
        outpoints.map(async ({ txid, vout }) => {
            const raw = await onchain.getRawTransaction(txid);
            const amount = Transaction.fromRaw(raw).getOutput(vout).amount!;
            return { txid, vout, tx: hex.encode(raw), amount };
        }),
    );
}

/**
 * Submit a signed spend and return its txid. A `virtual` spend goes through the emulator when it is
 * a covenant, else to the operator; the signatures on its checkpoints are merged into the
 * operator's, so each party can sign offline. An `onchain` spend is finalized and broadcast.
 */
export async function submitTemplateSpend(
    spend: TemplateSpend,
    providers: {
        operator: OperatorProvider;
        emulator?: EmulatorProvider;
        onchain?: OnchainProvider;
    },
): Promise<string> {
    const { arkTx, checkpoints, covenant } = spend;
    if (spend.kind === "onchain") {
        if (!providers.onchain) throw new Error("an onchain spend needs an onchain provider");
        return submitOnchainSpend(arkTx, new Set(), {
            arkProvider: providers.operator,
            emulator: providers.emulator,
            viaOperator: !covenant,
            onchainProvider: providers.onchain,
        });
    }
    if (covenant) {
        if (!providers.emulator) throw new Error("a covenant spend needs an emulator provider");
        const { txid } = await submitViaEmulator(
            providers.emulator,
            { arkTx, checkpoints },
            undefined,
            { inputIndexes: [] },
        );
        return txid;
    }
    // Two-step: one-shot cannot finalize a checkpoint only the operator signs, as an arkd-run
    // covenant's is. The checkpoints go out unsigned so arkd does not finalize them at submit.
    const signed = new Map(checkpoints.map((c) => [c.id, c]));
    const { arkTxid } = await submitOffchainTx(
        providers.operator,
        { arkTx, checkpoints: checkpoints.map(withoutTapscriptSigs) },
        {
            signArkTx: async (tx) => ({ arkTx: tx }),
            signCheckpoint: async (server) => {
                const ours = signed.get(server.id)!;
                return ours.getInput(0).tapScriptSig?.length
                    ? combineTapscriptSigs(ours, server)
                    : server;
            },
        },
        undefined,
        { oneShot: false },
    );
    return arkTxid;
}

function withoutTapscriptSigs(checkpoint: Transaction): Transaction {
    const copy = checkpoint.clone();
    copy.updateInput(0, { tapScriptSig: undefined });
    return copy;
}
