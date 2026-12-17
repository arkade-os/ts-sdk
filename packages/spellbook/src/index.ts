/**
 * Reusable Arkade Language spells. Each export is one object whose `files` hold every spell's source,
 * keyed by package path, so they drop straight into a compile input with whatever the spell imports.
 *
 * @example
 * ```ts
 * import { compile } from "@arkade-os/sdk/compiler";
 * import { DIA } from "@arkade-os/spellbook";
 *
 * // Your source writes `import { DIA } from "@arkade-os/spellbook/lib/dia.ark";`
 * await compile(
 *     { entry: "contracts/mine.ark", files: { "contracts/mine.ark": src, ...DIA.files } },
 *     { singleOperatorKey: true },
 * );
 * ```
 *
 * @module spellbook
 */

import { diaKeyring, median4Witness } from "./oracles";
import ocr2 from "../lib/ocr2.ark";
import dia from "../lib/dia.ark";
import evmnet from "../lib/evmnet.ark";
import quicknet from "../lib/quicknet.ark";

const sources = {
    "lib/dia.ark": dia,
    "lib/ocr2.ark": ocr2,
    "lib/evmnet.ark": evmnet,
    "lib/quicknet.ark": quicknet,
};

const prefix = "@arkade-os/spellbook/";
const files = Object.freeze(
    Object.fromEntries(
        Object.entries(sources).map(([name, text]) => [
            prefix + name,
            text.replaceAll("\r\n", "\n"),
        ]),
    ),
);

function spell(name: keyof typeof sources) {
    return Object.freeze({ path: prefix + name, files });
}

/** Signed DIA OracleUpdate intents. */
export const DIA = Object.freeze({ ...spell("lib/dia.ark"), keyring: diaKeyring });
/** Chainlink OCR2 median reports with four signatures. */
export const OCR2 = Object.freeze({ ...spell("lib/ocr2.ark"), median4Witness });
/** Pinned drand Quicknet verifier and round clock. */
export const Quicknet = spell("lib/quicknet.ark");
/** Pinned drand EVMnet verifier and round clock for test funds only (BN254). */
export const Evmnet = spell("lib/evmnet.ark");
