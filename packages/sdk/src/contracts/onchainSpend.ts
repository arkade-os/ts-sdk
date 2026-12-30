import { base64, hex } from "@scure/base";
import { Script, SigHash, TaprootControlBlock } from "@scure/btc-signer";
import { tapLeafHash } from "@scure/btc-signer/payment.js";
import { equalBytes } from "@scure/btc-signer/utils.js";
import { scriptFromTapLeafScript } from "../script/base";
import { Extension, ExtensionNotFoundError } from "../extension";
import type { OperatorProvider } from "../providers/ark";
import {
    ONCHAIN_COSIGN_AMBIGUOUS_PREFIX,
    ONCHAIN_COSIGN_REJECTED_PREFIX,
    ONCHAIN_COSIGN_UNSUPPORTED_PREFIX,
    OnchainCosignAmbiguousError,
    OnchainCosignRejectedError,
    OnchainCosignUnsupportedError,
} from "../providers/ark";
import type { EmulatorProvider } from "../providers/emulator";
import type { OnchainProvider } from "../providers/onchain";
import { Transaction } from "../utils/transaction";
import { TxWeightEstimator } from "../utils/txSizeEstimator";
import {
    OperatorKeyTweak,
    ConditionWitness,
    PrevoutTxField,
    VtxoTaprootTree,
    getArkPsbtFields,
    isArkPsbtField,
    setArkPsbtField,
} from "../utils/unknownFields";
import { computeArkadeScriptPublicKey } from "../arkade/tweak";
import type { VirtualCoin } from "../wallet";
import { assertSendDeadline } from "../wallet/sendDeadline";
import type { Contract, PathSelection } from "./types";
import { exitSequence } from "./handlers/helpers";
import { ExecutorContractHandler } from "./handlers/executor";
import { isOnchainScoped, scopeOf } from "./scope";
import { isExplorerCoin } from "./onchainCoins";
import { sequenceToTimelock, timelockToSequence } from "../utils/timelock";
import { decodeTapscript, type RelativeTimelock } from "../script/tapscript";

export const DEFAULT_COSIGN_MARGIN_BLOCKS = 6;

/** arkd's `maxCosignOnchainTxInputs`, foreign inputs included. */
export const MAX_COSIGN_INPUTS = 64;

/** Upper bound on the renew window; short-CSV networks use a quarter of the CSV instead. */
export const ONCHAIN_RENEW_WINDOW_BLOCKS = 144;

export type ChainTip = { height: number; time: number };

/** The contract's exit CSV; undefined means no CSV exit path (never cosignable). */
export function exitCsvOf(contract: Contract): RelativeTimelock | undefined {
    const sequence = exitSequence(contract);
    return sequence === undefined ? undefined : sequenceToTimelock(sequence);
}

export const ONCHAIN_COSIGN_PREFLIGHT_PREFIX = "Onchain cosign preflight failed: ";

export class OnchainCosignPreflightError extends Error {
    constructor(
        readonly reason: string,
        options?: { cause?: unknown },
    ) {
        super(`${ONCHAIN_COSIGN_PREFLIGHT_PREFIX}${reason}`, options);
        this.name = "OnchainCosignPreflightError";
    }
}

export type OwnedOnchainInput = {
    index: number;
    coin: Pick<VirtualCoin, "value" | "script">;
    path: PathSelection;
    tapTree: Uint8Array;
};

export function prepareOwnedInput(
    tx: Transaction,
    { index, coin, path, tapTree }: OwnedOnchainInput,
): void {
    // scure merges key maps, and arkd requires exactly one leaf. Dropping PSBT-only
    // fields leaves the tx, and so other inputs' signatures, untouched.
    const { tapLeafScript, tapScriptSig, unknown } = tx.getInput(index);
    if (tapLeafScript || tapScriptSig) {
        tx.updateInput(index, { tapLeafScript: undefined, tapScriptSig: undefined }, true);
    }
    const kept = unknown?.filter(
        (field) =>
            ![VtxoTaprootTree, ConditionWitness, OperatorKeyTweak].some((coder) =>
                isArkPsbtField(field, coder),
            ),
    );
    if (kept && kept.length !== unknown!.length) {
        tx.updateInput(index, { unknown: undefined }, true);
        tx.updateInput(index, { unknown: kept });
    }
    tx.updateInput(index, {
        witnessUtxo: { amount: BigInt(coin.value), script: hex.decode(coin.script) },
        tapLeafScript: [path.leaf],
        sighashType: SigHash.DEFAULT,
    });
    setArkPsbtField(tx, index, VtxoTaprootTree, tapTree);
    if (path.extraWitness?.length) {
        setArkPsbtField(tx, index, ConditionWitness, path.extraWitness);
    }
    if (path.operatorKeyTweaks?.length) {
        setArkPsbtField(tx, index, OperatorKeyTweak, path.operatorKeyTweaks);
    }
}

export function emulatorInputIndexes(tx: Transaction): Set<number> {
    try {
        return new Set(
            Extension.fromTx(tx)
                .getEmulatorPacket()
                ?.entries.map((e) => e.vin) ?? [],
        );
    } catch (e) {
        if (e instanceof ExtensionNotFoundError) return new Set();
        throw e;
    }
}

/** Emulator packet inputs the operator cosigns itself, mapped to the keys that sign before it. */
export function operatorCosignedInputs(
    tx: Transaction,
    operatorKeys: Uint8Array[],
): Map<number, Uint8Array[]> {
    let entries;
    try {
        entries = Extension.fromTx(tx).getEmulatorPacket()?.entries ?? [];
    } catch (e) {
        if (e instanceof ExtensionNotFoundError) return new Map();
        throw e;
    }
    const operated = new Map<number, Uint8Array[]>();
    for (const { vin, script } of entries) {
        const leaf = tx.getInput(vin)?.tapLeafScript?.[0];
        if (!leaf) continue;
        let leafKeys: Uint8Array[];
        try {
            leafKeys = decodeTapscript(scriptFromTapLeafScript(leaf)).params.pubkeys;
        } catch {
            continue;
        }
        const tweakedKeys = operatorKeys.map((key) => computeArkadeScriptPublicKey(key, script));
        if (!leafKeys.some((leafKey) => tweakedKeys.some((key) => equalBytes(key, leafKey))))
            continue;
        const held = [...operatorKeys, ...tweakedKeys];
        operated.set(
            vin,
            leafKeys.filter((leafKey) => !held.some((key) => equalBytes(key, leafKey))),
        );
    }
    return operated;
}

/** Check PSBT signature entries before submission. The operator verifies the signatures. */
export function assertOperatorPacketSignatures(
    tx: Transaction,
    operated: ReadonlyMap<number, Uint8Array[]>,
): void {
    for (const [vin, requiredKeys] of operated) {
        if (requiredKeys.length === 0) continue;
        const { tapLeafScript, tapScriptSig } = tx.getInput(vin);
        const leaf = tapLeafScript?.[0];
        const leafHash = leaf && tapLeafHash(scriptFromTapLeafScript(leaf), leaf[1].at(-1));
        const missing = requiredKeys.find(
            (key) =>
                !tapScriptSig?.some(
                    ([sig]) =>
                        leafHash &&
                        equalBytes(sig.leafHash, leafHash) &&
                        equalBytes(sig.pubKey, key),
                ),
        );
        if (missing) {
            throw new OnchainCosignPreflightError(
                `input ${vin} requires a signature from cosigner ${hex.encode(missing)} before the operator can cosign`,
            );
        }
    }
}

function dropPrevoutTxs(tx: Transaction): void {
    for (let i = 0; i < tx.inputsLength; i++) {
        const { unknown } = tx.getInput(i);
        const kept = unknown?.filter((u) => PrevoutTxField.decode(u) === null);
        if (kept && kept.length !== unknown!.length) {
            tx.updateInput(i, { unknown: undefined }, true);
            if (kept.length > 0) tx.updateInput(i, { unknown: kept });
        }
    }
}

const SECONDS_PER_BLOCK = 600;

/** Exit CSV estimate in blocks, or confirmation header time against tip MTP; undefined if unconfirmed. */
function untilExitMaturity(
    coin: VirtualCoin,
    csv: RelativeTimelock,
    tip: ChainTip,
): { remaining: number; perBlock: number; csv: number } | undefined {
    if (!coin.status.confirmed) return undefined;
    const value = Number(csv.value);
    if (csv.type === "blocks") {
        const at = coin.status.block_height;
        return at === undefined
            ? undefined
            : { remaining: at + value - tip.height, perBlock: 1, csv: value };
    }
    // Confirmation header time delays the client estimate relative to BIP-68 MTP.
    // arkd independently enforces maturity and margin; only a definite rejection permits fallback.
    const at = coin.status.block_time;
    return at === undefined
        ? undefined
        : { remaining: at + value - tip.time, perBlock: SECONDS_PER_BLOCK, csv: value };
}

export function assertCosignable(
    coin: VirtualCoin,
    csv: RelativeTimelock | undefined,
    tip: ChainTip,
    marginBlocks = DEFAULT_COSIGN_MARGIN_BLOCKS,
): void {
    const outpoint = `${coin.txid}:${coin.vout}`;
    if (!csv) {
        throw new OnchainCosignPreflightError(
            `${outpoint} has no CSV exit path; cosign margin cannot be evaluated`,
        );
    }
    // arkd cosigns an unconfirmed input: its exit cannot have matured.
    if (!coin.status.confirmed) return;
    const left = untilExitMaturity(coin, csv, tip);
    if (!left) {
        const unit = csv.type === "blocks" ? "height" : "time";
        throw new OnchainCosignPreflightError(`${outpoint} has no confirmation ${unit}`);
    }
    if (left.remaining <= marginBlocks * left.perBlock) {
        throw new OnchainCosignPreflightError(
            `${outpoint} is within ${marginBlocks} blocks of exit maturity`,
        );
    }
}

/**
 * A boarding script: a `boarding` contract, an executor boarding watch, or the `default` row an
 * equal-delay boarding script coalesced onto (widened to `both`). Scope alone does not qualify: any
 * contract type may be onchain-scoped, and its coins are not the wallet's to re-board. A `default`
 * row's CSV must match the boarding CSV, which makes its script byte-identical to that key's
 * boarding script.
 */
function isBoardingContract(contract: Contract, boardingCsv: RelativeTimelock): boolean {
    if (!isOnchainScoped(contract)) return false;
    if (contract.type === "boarding") return true;
    if (contract.type === ExecutorContractHandler.type) {
        return contract.params.template === "boarding";
    }
    if (contract.type !== "default" || scopeOf(contract) !== "both") return false;
    return exitSequence(contract) === timelockToSequence(boardingCsv);
}

/**
 * Automatic sweeps take boarding coins only, in the last stretch before cosign is refused.
 * Unrolled outputs are a user's exit: re-boarding them would undo it, so they stay manual. A
 * `both` contract holds both kinds on one script, so only explorer rows count as boarding.
 */
export function needsOnchainSweep(
    coin: VirtualCoin,
    contract: Contract,
    boardingCsv: RelativeTimelock,
    tip: ChainTip,
    marginBlocks = DEFAULT_COSIGN_MARGIN_BLOCKS,
): boolean {
    if (!isBoardingContract(contract, boardingCsv) || !isExplorerCoin(coin)) return false;
    const csv = exitCsvOf(contract);
    const left = csv && untilExitMaturity(coin, csv, tip);
    if (!left) return false;
    const margin = marginBlocks * left.perBlock;
    const window = Math.min(ONCHAIN_RENEW_WINDOW_BLOCKS * left.perBlock, Math.floor(left.csv / 4));
    return left.remaining > margin && left.remaining <= margin + window;
}

/** scure's finalizeIdx cannot place a ConditionWitness, so those inputs are laid out here. */
function finalizeOwnedInput(tx: Transaction, index: number): void {
    const condition = getArkPsbtFields(tx, index, ConditionWitness)[0];
    if (!condition) {
        tx.finalizeIdx(index);
        return;
    }
    const input = tx.getInput(index);
    const leaf = input.tapLeafScript?.[0];
    if (!leaf) throw new Error(`input ${index} has no tap leaf to finalize`);
    const script = scriptFromTapLeafScript(leaf);
    const ops = Script.decode(script);
    const position = (pubKey: Uint8Array) =>
        ops.findIndex((op) => op instanceof Uint8Array && equalBytes(op, pubKey));
    const sigs = (input.tapScriptSig ?? [])
        .map(([{ pubKey }, sig]) => ({ sig, pos: position(pubKey) }))
        .filter((s) => s.pos !== -1)
        .sort((a, b) => a.pos - b.pos)
        .map((s) => s.sig)
        .reverse();
    if (sigs.length === 0) throw new Error(`input ${index} has no signatures to finalize`);
    tx.updateInput(index, {
        finalScriptWitness: [...sigs, ...condition, script, TaprootControlBlock.encode(leaf[0])],
    });
}

/** arkd's cosign errors raised before it signs (v0.9.22); any other name may follow a broadcast. */
const DEFINITE_COSIGN_REJECTIONS: ReadonlySet<string> = new Set([
    "INVALID_ARK_PSBT",
    "TX_NOT_FOUND",
    "TX_TOO_LARGE",
]);

/** A rejection naming no error arkd raises before signing: the tx may have been broadcast. */
export function isCosignRejectedAfterSigning(e: unknown): boolean {
    return e instanceof OnchainCosignRejectedError && !isCosignFallback(e);
}

/**
 * True only when the coins were definitely not spent, so paying another way is safe, as
 * `sendOnchain` and `cosignOnchainTx` callers may. `Ramps.offboardExact` still rethrows every
 * `OnchainCosignRejectedError` after signing (see README "Onchain cosigning").
 */
export function isCosignFallback(e: unknown): boolean {
    if (e instanceof OnchainCosignRejectedError) {
        return !!e.arkErrorName && DEFINITE_COSIGN_REJECTIONS.has(e.arkErrorName);
    }
    return e instanceof OnchainCosignUnsupportedError || e instanceof OnchainCosignPreflightError;
}

/** Structured clone across the service-worker bus strips error classes; restore them by message prefix. */
export function rehydrateCosignError(e: unknown): unknown {
    if (
        !(e instanceof Error) ||
        e instanceof OnchainCosignRejectedError ||
        e instanceof OnchainCosignAmbiguousError ||
        e instanceof OnchainCosignUnsupportedError ||
        e instanceof OnchainCosignPreflightError
    ) {
        return e;
    }
    const { message } = e;
    if (message.startsWith(ONCHAIN_COSIGN_REJECTED_PREFIX)) {
        const rest = message.slice(ONCHAIN_COSIGN_REJECTED_PREFIX.length);
        const named = rest.match(/^\[([A-Z0-9_]+)\] ([\s\S]*)$/);
        return named
            ? new OnchainCosignRejectedError(named[2], named[1])
            : new OnchainCosignRejectedError(rest);
    }
    if (message.startsWith(ONCHAIN_COSIGN_AMBIGUOUS_PREFIX)) {
        return new OnchainCosignAmbiguousError(
            message.slice(ONCHAIN_COSIGN_AMBIGUOUS_PREFIX.length),
        );
    }
    if (message.startsWith(ONCHAIN_COSIGN_PREFLIGHT_PREFIX)) {
        return new OnchainCosignPreflightError(
            message.slice(ONCHAIN_COSIGN_PREFLIGHT_PREFIX.length),
        );
    }
    if (message.startsWith(ONCHAIN_COSIGN_UNSUPPORTED_PREFIX))
        return new OnchainCosignUnsupportedError();
    return e;
}

export function estimateOnchainCosignFee(nIn: number, nOut: number, feeRate: number): number {
    const estimator = TxWeightEstimator.create();
    // 2-of-2 leaf: two 64-byte sigs; the estimator adds the first one's length byte itself.
    for (let i = 0; i < nIn; i++) estimator.addTapscriptInput(2 * 64 + 1, 68, 65);
    for (let i = 0; i < nOut; i++) estimator.addP2TROutput();
    return Number(estimator.vsize().fee(BigInt(Math.ceil(feeRate))));
}

export type OnchainSpendDeps = {
    arkProvider?: Pick<OperatorProvider, "cosignOnchainTx">;
    emulator?: Pick<EmulatorProvider, "submitOnchainTx">;
    /** The operator runs the contract inputs' Arkade Script, so they go to its cosign endpoint. */
    viaOperator?: boolean;
    validUntil?: number;
    beforeSubmit?: () => void;
    onchainProvider: Pick<OnchainProvider, "broadcastTransaction" | "getRawTransaction">;
};

export async function submitOnchainSpend(
    tx: Transaction,
    arkInputs: Set<number>,
    deps: OnchainSpendDeps,
): Promise<string> {
    const emulated = emulatorInputIndexes(tx);
    const viaEmulator = emulated.size > 0 && !deps.viaOperator;
    const beforeFirstSubmit = () => {
        assertSendDeadline(deps.validUntil);
        deps.beforeSubmit?.();
    };
    if (viaEmulator) {
        if (!deps.emulator) {
            throw new Error("emulator inputs present but no emulator provider configured");
        }
        const psbt = base64.encode(tx.toPSBT());
        beforeFirstSubmit();
        const { signedTx } = await deps.emulator.submitOnchainTx(psbt);
        tx = Transaction.fromPSBT(base64.decode(signedTx));
    }
    // arkd refuses a finalized input as unsigned, and finalizes every input itself.
    if (arkInputs.size > 0 || (emulated.size > 0 && deps.viaOperator)) {
        if (!deps.arkProvider) {
            throw new Error("arkd-cosigned inputs present but no arkProvider configured");
        }
        if (!deps.arkProvider.cosignOnchainTx) throw new OnchainCosignUnsupportedError();
        // The operator attaches its own prevout txs to a packet's tx without deduping, and its
        // signer then refuses the duplicate keys as "invalid tx".
        if (emulated.size > 0) dropPrevoutTxs(tx);
        const psbt = base64.encode(tx.toPSBT());
        // A packet already sent to the emulator may have disclosed its witness.
        if (!viaEmulator) beforeFirstSubmit();
        return deps.arkProvider.cosignOnchainTx(psbt);
    }
    for (let i = 0; i < tx.inputsLength; i++) {
        if (!tx.getInput(i).finalScriptWitness) finalizeOwnedInput(tx, i);
    }
    const raw = hex.encode(tx.extract());
    if (!viaEmulator) beforeFirstSubmit();
    return deps.onchainProvider.broadcastTransaction(raw);
}
