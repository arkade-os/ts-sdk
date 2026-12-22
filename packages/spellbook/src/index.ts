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

import diaSource from "../lib/dia.ark";
import ocr2Source from "../lib/ocr2.ark";
import evmnetSource from "../lib/randomness/evmnet.ark";
import quicknetSource from "../lib/randomness/quicknet.ark";
import { diaKeyring, median4Witness } from "./oracles";
import { evmnetTimeOfRound, quicknetTimeOfRound, verifyEvmnet, verifyQuicknet } from "./randomness";

const DIA_PATH = "@arkade-os/spellbook/lib/dia.ark";
const OCR2_PATH = "@arkade-os/spellbook/lib/ocr2.ark";
const QUICKNET_PATH = "@arkade-os/spellbook/lib/randomness/quicknet.ark";
const EVMNET_PATH = "@arkade-os/spellbook/lib/randomness/evmnet.ark";

// ponytail: every spell's `files` is the whole book, as the compiler reads only what imports reach
// and the artifact stays the same. Ceiling: each compile input carries every spell's source.
const BOOK: Record<string, string> = {
    [DIA_PATH]: diaSource,
    [OCR2_PATH]: ocr2Source,
    [QUICKNET_PATH]: quicknetSource,
    [EVMNET_PATH]: evmnetSource,
};

/** Library verifying DIA's signed OracleUpdate intents: see `lib/dia.ark` and the README. */
export const DIA = {
    path: DIA_PATH,
    files: BOOK,
    keyring: diaKeyring,
};

/** Chainlink OCR2 median reports with four signatures. See `lib/ocr2.ark` and the README. */
export const OCR2 = { path: OCR2_PATH, files: BOOK, median4Witness };

/**
 * Library verifying drand Quicknet rounds, with its `timeOfRound` and `verify` in TypeScript. See
 * `lib/randomness/quicknet.ark` and the README beside it.
 */
export const Quicknet = {
    path: QUICKNET_PATH,
    files: BOOK,
    timeOfRound: quicknetTimeOfRound,
    verify: verifyQuicknet,
};

/** The same functions for drand's EVMnet, whose BN254 signatures only fit test funds. */
export const Evmnet = {
    path: EVMNET_PATH,
    files: BOOK,
    timeOfRound: evmnetTimeOfRound,
    verify: verifyEvmnet,
};
