import { hex } from "@scure/base";
import {
    Contract,
    ContractHandler,
    DerivedContractTapscripts,
    PathContext,
    PathSelection,
    TapscriptDeriving,
} from "../types";
import { isCltvSatisfied, isCsvSpendable } from "./helpers";
import { scriptFromTapLeafScript } from "../../script/base";
import { timelockToSequence } from "../../utils/timelock";
import { extractPubKey } from "../../identity/descriptor";
import {
    ArkadeProgramScript,
    type CompiledProgramFunction,
    deserializeArkadeContractParams,
    resolveTimelockValue,
    resolveCsvTimelock,
    serializeArkadeContractParams,
    staticWitness,
    type ArkadeContractParams,
} from "../../arkade/program";

/**
 * Extract the raw x-only pubkey hex the wallet signs with from the path
 * context, best-effort (mirrors the VHTLC handler's role resolution).
 */
function walletKeyFrom(context: PathContext): string | undefined {
    if (!context.walletDescriptor) return undefined;
    try {
        return extractPubKey(context.walletDescriptor).toLowerCase();
    } catch {
        return undefined;
    }
}

/** The `arkadetweak` field of a spend through `fn`, omitted when no function needs one. */
function tweaksOf(
    script: ArkadeProgramScript,
    fn: CompiledProgramFunction,
): { operatorKeyTweaks?: Uint8Array[] } {
    const operatorKeyTweaks = script.operatorKeyTweaks(fn);
    return operatorKeyTweaks.length > 0 ? { operatorKeyTweaks } : {};
}

/**
 * List the functions of a compiled program that a wallet can spend through in the given context.
 *
 * Functions with Arkade Script are left out: they need call arguments and the operator to run
 * their script, so they are spent through `ArkadeContract.functions.<name>(...)`, never through
 * the wallet's generic selection. The other functions follow the same conventions as the
 * built-in handlers:
 *
 * - In a `collaborative` context: functions without a CSV delay, and CLTV functions once
 *   satisfied.
 * - Otherwise: only functions that don't need the operator's signature, with their CSV and
 *   CLTV gates applied (`checkTimelocks: false` skips the gates, for `getAllSpendingPaths`).
 * - When the context identifies the wallet key and a function needs signers besides the
 *   operator, the wallet must be one of them.
 */
function pathsFor(
    script: ArkadeProgramScript,
    context: PathContext,
    opts: { checkTimelocks: boolean },
): PathSelection[] {
    const walletKey = walletKeyFrom(context);
    const operatorHex = hex.encode(script.keys.operatorKey);
    const paths: PathSelection[] = [];

    for (const fn of script.compiled) {
        if (fn.arkadeScript) continue;

        const witness = staticWitness(fn.def.tapscript.witness, script.args);
        if (witness === null) continue;

        const signerHexes = fn.signerKeys.map((s) => hex.encode(s));
        const requiresOperator = signerHexes.includes(operatorHex);
        const otherSigners = signerHexes.filter((s) => s !== operatorHex);

        // If we know who the wallet is and the function needs signers besides the operator,
        // the wallet must be one of them.
        if (walletKey && otherSigners.length > 0 && !otherSigners.includes(walletKey)) {
            continue;
        }

        // `$param` timelock values resolved against the constructor args.
        const csvDef = fn.def.tapscript.csv;
        const csv = csvDef ? resolveCsvTimelock(csvDef, script.args) : undefined;
        const cltv =
            fn.def.tapscript.cltv !== undefined
                ? resolveTimelockValue(fn.def.tapscript.cltv, script.args)
                : undefined;

        if (context.collaborative) {
            // CSV leaves are unilateral-exit paths by convention.
            if (csv) continue;
            if (opts.checkTimelocks && cltv !== undefined && !isCltvSatisfied(context, cltv)) {
                continue;
            }
            paths.push({
                leaf: fn.tapLeafScript,
                ...(witness.length > 0 ? { extraWitness: witness } : {}),
                ...tweaksOf(script, fn),
            });
            continue;
        }

        // Outside a collaborative context, the operator won't cosign.
        if (requiresOperator) continue;
        const sequence = csv ? Number(timelockToSequence(csv)) : undefined;
        if (opts.checkTimelocks && csv && !isCsvSpendable(context, sequence)) continue;
        if (opts.checkTimelocks && cltv !== undefined && !isCltvSatisfied(context, cltv)) {
            continue;
        }
        // No operatorKeyTweaks: the operator never sees a spend it doesn't cosign.
        paths.push({
            leaf: fn.tapLeafScript,
            ...(sequence !== undefined ? { sequence } : {}),
            ...(witness.length > 0 ? { extraWitness: witness } : {}),
        });
    }

    return paths;
}

/**
 * Generic handler for artifact/program-based Arkade contracts.
 *
 * Persists the full {@link ArkadeContractParams} (Program JSON, args,
 * signer keys) as string params, so any contract created via
 * `arkade.contract(program, args)` participates in the standard contract
 * pipeline: ContractManager persistence and validation, watcher events,
 * repository-backed balances, and offline script re-derivation. Rebuild a
 * callable contract from a stored row with `ArkadeContract.fromContract`.
 */
export const ArkadeContractHandler: ContractHandler<ArkadeContractParams, ArkadeProgramScript> &
    TapscriptDeriving<ArkadeProgramScript> = {
    type: "arkade",

    createScript(params: Record<string, string>): ArkadeProgramScript {
        const typed = this.deserializeParams(params);
        return new ArkadeProgramScript(typed.program, typed.args, {
            operatorKey: typed.operatorKey,
            userKey: typed.userKey,
            emulatorKey: typed.emulatorKey,
        });
    },

    serializeParams(params: ArkadeContractParams): Record<string, string> {
        return serializeArkadeContractParams(params);
    },

    deserializeParams(params: Record<string, string>): ArkadeContractParams {
        return deserializeArkadeContractParams(params);
    },

    selectPath(
        script: ArkadeProgramScript,
        _contract: Contract,
        context: PathContext,
    ): PathSelection | null {
        const paths = pathsFor(script, context, { checkTimelocks: true });
        return paths.length > 0 ? paths[0] : null;
    },

    getAllSpendingPaths(
        script: ArkadeProgramScript,
        _contract: Contract,
        context: PathContext,
    ): PathSelection[] {
        return pathsFor(script, context, { checkTimelocks: false });
    },

    getSpendablePaths(
        script: ArkadeProgramScript,
        _contract: Contract,
        context: PathContext,
    ): PathSelection[] {
        return pathsFor(script, context, { checkTimelocks: true });
    },

    /**
     * Opt-in, never opt-out. A program cannot say whether its funds are
     * escrowed — an escrow's collaborative cancel leaf is indistinguishable from
     * an ordinary spend — so the answer is read from the row the registering code
     * wrote. Anything but an explicit `true` (absent, malformed, or a row written
     * before this gate existed) is not generically spendable: `createContract` is
     * first-writer-wins, so a fail-open marker would let one unmarked
     * registration permanently open the gate for every contract sharing the script.
     */
    isGenericallySpendable(contract: Contract): boolean {
        return contract.metadata?.genericallySpendable === true;
    },

    /**
     * The tapscripts to annotate this contract's virtual outputs with. The first choice is the
     * first function a `collaborative` context offers, like `forfeit()` on the built-in scripts.
     * Without one, it is the first function with Arkade Script, whose forfeit transaction the
     * operator cosigns during a batch swap. Failing both, it is the first declared function.
     * Tweaks by leaf cover the `collaborative` functions only, so no other spend reveals them.
     */
    deriveTapscripts(script: ArkadeProgramScript, _contract: Contract): DerivedContractTapscripts {
        const collaborative = pathsFor(
            script,
            { collaborative: true, currentTime: 0 },
            { checkTimelocks: false },
        );
        const byLeaf = new Map(
            collaborative.flatMap(({ leaf, operatorKeyTweaks }) =>
                operatorKeyTweaks
                    ? [[hex.encode(scriptFromTapLeafScript(leaf)), operatorKeyTweaks] as const]
                    : [],
            ),
        );
        let [selection] = collaborative;
        if (!selection) {
            const fn = script.compiled.find((f) => f.arkadeScript) ?? script.compiled[0];
            selection = { leaf: fn.tapLeafScript, ...tweaksOf(script, fn) };
        }
        return {
            forfeitTapLeafScript: selection.leaf,
            proofTapLeafScript: selection.leaf,
            tapTree: script.encode(),
            ...(selection.operatorKeyTweaks
                ? { operatorKeyTweaks: selection.operatorKeyTweaks }
                : {}),
            ...(byLeaf.size > 0 ? { operatorKeyTweaksByLeaf: byLeaf } : {}),
        };
    },
};
