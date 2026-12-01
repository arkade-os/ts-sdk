/**
 * The contract row an RFQ lockup registers as — one definition, two writers (`request*Send` and
 * `RfqSwapManager.ensureRegistered`). `createContract` is first-writer-wins, so the second write
 * is a no-op only while both write the SAME row, hence this module.
 */
import { registerContractCoverage, type CoverageRegistrationOptions } from "./coverage";
import { hex } from "@scure/base";
import {
    ArkAddress,
    ArkadeContractHandler,
    UnifiedHTLC,
    VHTLCV2ContractHandler,
    arkade,
    type IContractManager,
    type ArkTxInput,
    type VHTLC,
} from "@arkade-os/sdk";
import { UNIFIED_HTLC_V1 } from "./rfq-contract";

export type SwapLockupScript =
    | InstanceType<typeof VHTLC.ScriptV2>
    | InstanceType<typeof arkade.ArkadeProgramScript>;

export function isUnifiedLockup(script: SwapLockupScript): boolean {
    if (!(script instanceof arkade.ArkadeProgramScript)) return false;
    if (script.program === UnifiedHTLC.program) return true;

    try {
        const expected = new arkade.ArkadeProgramScript(
            UnifiedHTLC.program,
            script.args,
            script.keys,
        );
        return (
            hex.encode(script.pkScript) === hex.encode(expected.pkScript) &&
            expected.compiled.every(({ name, leafScript }) => {
                const actual = script.functionByName(name);
                return (
                    actual !== undefined && hex.encode(actual.leafScript) === hex.encode(leafScript)
                );
            })
        );
    } catch {
        return false;
    }
}

export function lockupTerms(script: SwapLockupScript) {
    if (!(script instanceof arkade.ArkadeProgramScript)) {
        return {
            ...script.options,
            senderPkScript: script.options.nonInteractiveParameters?.senderPkScript,
        };
    }
    const { preimageHash, refundLocktime, senderScript } = script.args;
    if (
        !(preimageHash instanceof Uint8Array) ||
        preimageHash.length !== 20 ||
        typeof refundLocktime !== "bigint" ||
        !(senderScript instanceof Uint8Array) ||
        senderScript.length !== 32
    )
        throw new Error("invalid unified HTLC arguments");
    const senderPkScript = new Uint8Array(34);
    senderPkScript.set([0x51, 0x20]);
    senderPkScript.set(senderScript, 2);
    return { preimageHash, refundLocktime, senderPkScript, server: script.keys.operatorKey };
}

export function lockupSpendPath(
    script: SwapLockupScript,
    name: "claim" | "refundWithoutReceiver",
): Pick<ArkTxInput, "tapLeafScript" | "operatorKeyTweaks"> {
    if (!(script instanceof arkade.ArkadeProgramScript)) return { tapLeafScript: script[name]() };
    const fn = script.functionByName(name);
    if (!fn) throw new Error(`unified HTLC missing ${name} leaf`);
    return { tapLeafScript: fn.tapLeafScript, operatorKeyTweaks: script.operatorKeyTweaks(fn) };
}

export function lockupEarlyRefundLeaf(script: SwapLockupScript): string | undefined {
    if (!(script instanceof arkade.ArkadeProgramScript)) return script.nonInteractiveRefundScript;
    const leaf = script.functionByName("nonInteractiveRefund");
    return leaf === undefined ? undefined : hex.encode(leaf.leafScript);
}

/** The contract type a swap lockup registers under: the SDK's handler for `VHTLC.ScriptV2`.
 *
 * @deprecated Lockup registration is internal to `accept()`; no replacement. Moved off the package root to `@arkade-os/swap/protocol`.
 */
export const SWAP_LOCKUP_CONTRACT_TYPE = "vhtlc-v2";

/** @deprecated Lockup registration is internal to `accept()`; no replacement. Moved off the package root to `@arkade-os/swap/protocol`. */
export const SWAP_LOCKUP_CONTRACT_LABEL = "Arkade RFQ swap lockup";
/** @deprecated Lockup registration is internal to `accept()`; no replacement. Moved off the package root to `@arkade-os/swap/protocol`. */
export const SWAP_LOCKUP_CONTRACT_KIND = "rfq-swap-lockup";

/** The write seam registration needs; a real `ContractManager` satisfies it.
 *
 * @deprecated Lockup registration is internal to `accept()`; no replacement. Moved off the package root to `@arkade-os/swap/protocol`.
 */
export type LockupContractWriter = Pick<IContractManager, "createContract">;

/** The read seam {@link lockupContractParams} needs.
 *
 * @deprecated Lockup registration is internal to `accept()`; no replacement. Moved off the package root to `@arkade-os/swap/protocol`.
 */
export type LockupContractReader = Pick<IContractManager, "getContracts">;

/**
 * No row for a lockup a record claims was funded. The record is fine and its money may be at the
 * address; the wallet's copy of the covenant is missing (store cleared, or a different store
 * registered it). The remedy is a store, not a re-quote.
 *
 * @deprecated Lockup registration is internal to `accept()`; no replacement. Moved off the package root to `@arkade-os/swap/protocol`.
 */
export class LockupContractMissing extends Error {
    /** The lockup whose row is absent. */
    readonly address: string;
    /** Its pkScript hex — the key the row would have been under. */
    readonly script: string;
    constructor(address: string, script: string) {
        super(
            `no contract row for lockup ${address} (script ${script}); its covenant cannot be ` +
                `rebuilt from this wallet's contract store`,
        );
        this.name = "LockupContractMissing";
        this.address = address;
        this.script = script;
    }
}

/**
 * The lockup could not be written locally: "the quote is fine and your own store failed", unlike
 * {@link SwapRefusal} / {@link AddressMismatch} ("never fund it"). Thrown by `client.accept()`.
 *
 * Nothing is funded yet and on receive legs the invoice never left, so retrying the request is
 * the recovery. `script` lets a caller still holding the swap retry `registerLockupContract`
 * alone; it is NOT enough to resume a request that threw here (no invoice or `secrets`).
 */
export class LockupRegistrationFailed extends Error {
    /** The lockup address that was never registered — never fund it: nothing
     * is watching it. */
    readonly address: string;
    /** The covenant to pass back to `registerLockupContract` when retrying the write.
     * Use `instanceof VHTLC.ScriptV2` before accessing VHTLC-specific members such as `options`. */
    readonly script: SwapLockupScript;
    constructor(script: SwapLockupScript, address: string, cause: unknown) {
        super(`failed to register the lockup contract for ${address}`, { cause });
        this.name = "LockupRegistrationFailed";
        this.address = address;
        this.script = script;
    }
}

/**
 * Register a lockup covenant so its VTXOs are watched and — via `vhtlc-v2`'s handler, never
 * generically spendable — kept out of ordinary coin selection.
 *
 * The row carries script-level facts only: rows are keyed by script and first-writer-wins, so
 * anything per-swap written here is stale from the second swap onward. Taking the derived script
 * means the row cannot describe a script other than its key.
 *
 * @throws {LockupRegistrationFailed} so a caller can tell local storage trouble from a bad quote.
 *
 * @deprecated Lockup registration is internal to `accept()`; no replacement. Moved off the package root to `@arkade-os/swap/protocol`.
 */
export async function registerLockupContract(
    contracts: LockupContractWriter,
    script: SwapLockupScript,
    address: string,
    options: CoverageRegistrationOptions = {},
): Promise<void> {
    try {
        const program = script instanceof arkade.ArkadeProgramScript;
        if (program && !isUnifiedLockup(script)) {
            throw new Error("unsupported Arkade HTLC lockup program");
        }
        const type = program ? ArkadeContractHandler.type : SWAP_LOCKUP_CONTRACT_TYPE;
        const params = program
            ? ArkadeContractHandler.serializeParams({
                  program: script.program,
                  args: script.args,
                  ...script.keys,
              })
            : VHTLCV2ContractHandler.serializeParams(script.options);
        await registerContractCoverage(
            hex.encode(script.pkScript),
            () =>
                contracts.createContract({
                    type,
                    params,
                    script: hex.encode(script.pkScript),
                    address,
                    label: SWAP_LOCKUP_CONTRACT_LABEL,
                    metadata: {
                        genericallySpendable: false,
                        kind: SWAP_LOCKUP_CONTRACT_KIND,
                        ...(program ? { contractVersion: UNIFIED_HTLC_V1 } : {}),
                    },
                }),
            options,
        );
    } catch (error) {
        throw new LockupRegistrationFailed(script, address, error);
    }
}

/**
 * The stored covenant parameters of a funded lockup — the other half of `rebuildRfqSwap`. The row
 * is the wallet's own copy of the tree (`createContract` refuses params that do not reproduce the
 * script), which is why an RFQ swap record stores no tree parameters.
 *
 * Looked up by script, decoded from the address here, so a bad address fails as such rather than
 * as a missing row.
 *
 * @throws {LockupContractMissing} when there is no row.
 *
 * @deprecated Lockup registration is internal to `accept()`; no replacement. Moved off the package root to `@arkade-os/swap/protocol`.
 */
export async function lockupContractParams(
    contracts: LockupContractReader,
    lockupAddress: string,
    contractVersion?: string,
): Promise<Record<string, string>> {
    if (contractVersion !== undefined && contractVersion !== UNIFIED_HTLC_V1) {
        throw new Error(`unsupported HTLC contract version ${contractVersion}`);
    }
    const script = hex.encode(ArkAddress.decode(lockupAddress).pkScript);
    const [row] = await contracts.getContracts({ script });
    if (!row) throw new LockupContractMissing(lockupAddress, script);
    if (row.type === ArkadeContractHandler.type) {
        if (
            contractVersion !== UNIFIED_HTLC_V1 ||
            row.metadata?.contractVersion !== UNIFIED_HTLC_V1
        ) {
            throw new Error(`Arkade lockup contract version mismatch for ${lockupAddress}`);
        }
    } else if (contractVersion === UNIFIED_HTLC_V1) {
        throw new Error(`expected a unified HTLC lockup contract for ${lockupAddress}`);
    }
    return row.params;
}
