import { Bytes } from "@scure/btc-signer/utils.js";
import { TapLeafScript, VtxoScript } from "./base";
import { CSVMultisigTapscript, MultisigTapscript, RelativeTimelock } from "./tapscript";
import { hex } from "@scure/base";

/**
 * DefaultVtxo is the default implementation of a VtxoScript.
 * It contains one function that needs the operator's signature and one exit path.
 * - `forfeit()` = (Alice + Server)
 * - `exit()` = (Alice) after csvTimelock
 */
export namespace DefaultVtxo {
    /**
     * Options is the options for the DefaultVtxo.Script class.
     * csvTimelock is the exit path timelock, default is 144 blocks (1 day).
     */
    export interface Options {
        pubKey: Bytes;
        serverPubKey: Bytes;
        csvTimelock: RelativeTimelock;
    }

    /**
     * DefaultVtxo.Script is the class letting to create the vtxo script.
     * @example
     * ```typescript
     * const vtxoScript = new DefaultVtxo.Script({
     *     pubKey: new Uint8Array(32),
     *     serverPubKey: new Uint8Array(32),
     *     csvTimelock: {
     *         value: 605184n,
     *         type: "seconds"
     *     }
     * });
     *
     * console.log("script pub key:", vtxoScript.pkScript)
     * ```
     */
    export class Script extends VtxoScript {
        static readonly DEFAULT_TIMELOCK: RelativeTimelock = {
            value: 144n,
            type: "blocks",
        }; // 1 day in blocks

        readonly forfeitScript: string;
        readonly exitScript: string;

        /**
         * Create the default virtual output script, with one function that needs the operator's
         * signature and one exit path.
         * @param extraLeaves functions after those two, e.g. an executor's renewal function with
         * Arkade Script, which keeps the wallet's functions and adds one it never signs.
         * @param leadingLeaves the same before them: where a leaf sits decides the address.
         */
        constructor(
            readonly options: Options,
            extraLeaves: Bytes[] = [],
            leadingLeaves: Bytes[] = [],
        ) {
            const { pubKey, serverPubKey, csvTimelock } = options;

            const forfeitScript = MultisigTapscript.encode({
                pubkeys: [pubKey, serverPubKey],
            }).script;

            const exitScript = CSVMultisigTapscript.encode({
                timelock: csvTimelock,
                pubkeys: [pubKey],
            }).script;

            super([...leadingLeaves, forfeitScript, exitScript, ...extraLeaves]);

            this.forfeitScript = hex.encode(forfeitScript);
            this.exitScript = hex.encode(exitScript);
        }

        /** Return the forfeit tapleaf script. */
        forfeit(): TapLeafScript {
            return this.findLeaf(this.forfeitScript);
        }

        /** Return the unilateral exit tapleaf script. */
        exit(): TapLeafScript {
            return this.findLeaf(this.exitScript);
        }
    }
}
