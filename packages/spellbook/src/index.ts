/**
 * Reusable Arkade Language spells. Each export is one object whose `files` hold every spell's source,
 * keyed by package path, so they drop straight into a compile input with whatever the spell imports.
 *
 * @example
 * ```ts
 * import { compile } from "@arkade-os/sdk/compiler";
 * import { DIA } from "@arkade-os/spellbook";
 *
 * // Your source writes `import { DIA } from "@arkade-os/spellbook/lib/oracles/dia.ark";`
 * await compile(
 *     { entry: "contracts/mine.ark", files: { "contracts/mine.ark": src, ...DIA.files } },
 *     { singleOperatorKey: true },
 * );
 * ```
 *
 * @module spellbook
 */

import renewableSource from "../lib/lifecycle/renewable.ark";
import beaconSource from "../lib/oracles/beacon.ark";
import diaSource from "../lib/oracles/dia.ark";
import ocr2Source from "../lib/oracles/ocr2.ark";
import {
    type BeaconKeyState,
    type DecodedBeaconKeyState,
    decodeBeaconKeyState,
    diaKeyring,
    encodeBeaconKeyState,
    median4Witness,
} from "./oracles";

const DIA_PATH = "@arkade-os/spellbook/lib/oracles/dia.ark";
const OCR2_PATH = "@arkade-os/spellbook/lib/oracles/ocr2.ark";
const ORACLE_BEACON_PATH = "@arkade-os/spellbook/lib/oracles/beacon.ark";
const RENEWABLE_PATH = "@arkade-os/spellbook/lib/lifecycle/renewable.ark";

// ponytail: every spell's `files` is the whole book, as the compiler reads only what imports reach
// and the artifact stays the same. Ceiling: each compile input carries every spell's source.
const BOOK: Record<string, string> = {
    [DIA_PATH]: diaSource,
    [OCR2_PATH]: ocr2Source,
    [ORACLE_BEACON_PATH]: beaconSource,
    [RENEWABLE_PATH]: renewableSource,
};

/** Library verifying DIA's signed OracleUpdate intents: see `lib/oracles/dia.ark` and the README. */
export const DIA = {
    path: DIA_PATH,
    files: BOOK,
    keyring: diaKeyring,
};

/** Chainlink OCR2 median reports with four signatures. See `lib/oracles/ocr2.ark` and the README. */
export const OCR2 = { path: OCR2_PATH, files: BOOK, median4Witness };

/** Abstract contract for a singleton Arkade oracle beacon with delayed key rotation. See `lib/oracles/beacon.ark` and the README. */
export const OracleBeacon = {
    path: ORACLE_BEACON_PATH,
    files: BOOK,
    encodeKeyState: encodeBeaconKeyState,
    decodeKeyState: decodeBeaconKeyState,
};

export type { BeaconKeyState, DecodedBeaconKeyState };

/** Abstract contract giving an extending contract the delegated `renew` path. See `lib/lifecycle/renewable.ark` and the README. */
export const Renewable = { path: RENEWABLE_PATH, files: BOOK };
