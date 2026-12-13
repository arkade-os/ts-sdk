import { hex, utf8 } from "@scure/base";
import { TAP_LEAF_VERSION } from "@scure/btc-signer/payment.js";
import { type TapLeafScript, TapTreeCoder, VtxoScript } from "../../script/base.js";
import { decodeTapscript } from "../../script/tapscript.js";
import { toXOnly } from "../../utils/keys.js";
import { exitDelaySequence } from "../../utils/timelock.js";
import { computeArkadeScriptPublicKey } from "../tweak.js";
import { type Definition, serviceKey } from "./definition.js";
import { assemble, encodeInt, type Value } from "./expression.js";
import { errorText, fail, type TemplateKeys } from "./types.js";

/** A contract's taproot output and scripts, for its definition, arguments and keys. */
export interface DerivedContract {
    pkScript: Uint8Array;
    /** The given tree's order if any, else function then leaf order. */
    tapscripts: Uint8Array[];
    /** arkd's `TapTree` encoding of `tapscripts`, the bytes of the PSBT's taptree field. */
    tapTree: Uint8Array;
    /** Function name → its Arkade Script. */
    covenants: Map<string, Uint8Array>;
    leaf(fn: string, leaf: string): TapLeafScript;
}

const MAX_TAPTREE = 8 << 10;

const badTree = (reason: string): never => fail("build", "ineligible", `bad taptree: ${reason}`);

function build(what: string, tokens: string[], lookup: (name: string) => Value): Uint8Array {
    try {
        return assemble(tokens, lookup);
    } catch (error) {
        return fail("build", "invalid_template", `${what}: ${errorText(error)}`);
    }
}

function field(args: Map<string, Value>, name: string): Value {
    const value = args.get(name);
    if (!value) throw new Error(`unknown constructor value "${name}"`);
    return value;
}

/** A constructor field; a `pubkey` as its x-only key. */
function keyField(args: Map<string, Value>, name: string): Value {
    const value = field(args, name);
    return value.type === "pubkey" ? { type: "bytes32", raw: toXOnly(value.raw) } : value;
}

function cosigner(keys: TemplateKeys): Uint8Array {
    if (!keys.cosigner) throw new Error("no batch cosigner key");
    return keys.cosigner;
}

/** The leaves of a BIP-371 tree, each a closure arkd accepts, none repeated. */
function treeLeaves(raw: Uint8Array): Uint8Array[] {
    if (raw.length > MAX_TAPTREE) badTree(`taptree of ${raw.length} bytes exceeds ${MAX_TAPTREE}`);
    let scripts: Uint8Array[];
    try {
        // arkd reads a leaf as base tapscript whatever its version and depth.
        scripts = TapTreeCoder.decode(raw).map((leaf) => leaf.script);
        if (scripts.length === 0) throw new Error("no leaf");
        for (const script of scripts) decodeTapscript(script);
    } catch (error) {
        return badTree(errorText(error));
    }
    const seen = new Set<string>();
    for (const script of scripts) {
        const h = hex.encode(script);
        if (seen.has(h)) badTree(`leaf ${h} is repeated`);
        seen.add(h);
    }
    return scripts;
}

/**
 * Builds the covenants and leaves of `def` as the Executor does: service keys x-only, a cosigner
 * key in a covenant as the ASCII of its compressed hex, `<KEY:fn>` tweaked by `fn`'s covenant. A
 * given `taptree` must hold every declared leaf; its leaves and order are taken.
 */
export function deriveContract(
    def: Definition,
    args: Map<string, Value>,
    keys: TemplateKeys,
    taptree?: Uint8Array,
): DerivedContract {
    const covenants = new Map<string, Uint8Array>();
    const covenantLookup = (name: string): Value =>
        serviceKey(name) === "BATCH_COSIGNER_KEY"
            ? { type: "bytes", raw: utf8.decode(hex.encode(cosigner(keys))) }
            : keyField(args, name);
    for (const fn of def.functions) {
        if (fn.arkade) {
            covenants.set(fn.name, build(`function "${fn.name}"`, fn.arkade.asm, covenantLookup));
        }
    }

    const tweak = (key: Uint8Array | undefined, fn: string, what: string): Value => {
        const covenant = covenants.get(fn);
        if (!covenant) throw new Error(`function "${fn}" has no covenant`);
        if (!key) throw new Error(`no ${what} key`);
        return { type: "bytes32", raw: computeArkadeScriptPublicKey(key, covenant) };
    };
    const leafLookup = (name: string): Value => {
        const parts = name.split(":");
        switch (serviceKey(name)) {
            case "OPERATOR_KEY":
                return { type: "bytes32", raw: toXOnly(keys.server) };
            case "BATCH_COSIGNER_KEY":
                return { type: "bytes32", raw: toXOnly(cosigner(keys)) };
            case "OPERATOR_EXIT_DELAY":
                return { type: "int", raw: encodeInt(Number(exitDelaySequence(keys.exitDelay))) };
        }
        if (parts.length === 2 && parts[0] === "EMULATOR_KEY") {
            return tweak(keys.emulator, parts[1], "emulator");
        }
        if (parts.length === 2 && parts[0] === "OPERATOR_KEY") {
            return tweak(keys.server, parts[1], "operator");
        }
        if (parts.length === 3 && parts[0] === "TWEAK") {
            return tweak(field(args, parts[1]).raw, parts[2], parts[1]);
        }
        return keyField(args, name);
    };

    const declared: { fn: string; leaf: string; script: Uint8Array }[] = [];
    const seen = new Set<string>();
    for (const fn of def.functions) {
        for (const leaf of fn.leaves) {
            const what = `leaf ${fn.name}/${leaf.name}`;
            const script = build(what, leaf.asm, leafLookup);
            const h = hex.encode(script);
            if (seen.has(h)) fail("build", "invalid_template", `duplicate ${what}`);
            seen.add(h);
            declared.push({ fn: fn.name, leaf: leaf.name, script });
        }
    }

    let tapscripts = declared.map((d) => d.script);
    if (taptree !== undefined) {
        tapscripts = treeLeaves(taptree);
        const inTree = new Set(tapscripts.map((script) => hex.encode(script)));
        for (const d of declared) {
            if (!inTree.has(hex.encode(d.script))) {
                badTree(`leaf ${d.fn}/${d.leaf} is not in the taptree`);
            }
        }
    }

    const vtxo = new VtxoScript(tapscripts);
    const n = tapscripts.length;
    return {
        pkScript: vtxo.pkScript,
        tapscripts,
        // arkd's depths: leaf i at i+1, the last beside the one before it, a lone leaf at 0.
        tapTree: TapTreeCoder.encode(
            tapscripts.map((script, i) => ({
                depth: Math.min(i + 1, n - 1),
                version: TAP_LEAF_VERSION,
                script: script as Uint8Array<ArrayBuffer>,
            })),
        ),
        covenants,
        leaf(fn, leaf) {
            const found = declared.find((d) => d.fn === fn && d.leaf === leaf);
            if (!found) throw new Error(`no leaf ${fn}/${leaf}`);
            return vtxo.findLeaf(hex.encode(found.script));
        },
    };
}
