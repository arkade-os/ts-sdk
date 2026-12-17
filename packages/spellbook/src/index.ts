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
import vault from "../lib/vault.ark";
import vaultControl from "../lib/vault_control.ark";
import evmnet from "../lib/evmnet.ark";
import quicknet from "../lib/quicknet.ark";
import tokenVault from "../lib/token_vault.ark";
import beaconBatch from "../lib/beacon_batch.ark";
import partialBank from "../lib/beacon_elastic_partial_bank.ark";
import partialLiquidity from "../lib/beacon_elastic_partial_liquidity.ark";
import elasticBank from "../lib/beacon_elastic_bank.ark";
import elasticLiquidity from "../lib/beacon_elastic_liquidity.ark";
import member from "../contracts/beacon_member.ark";
import order from "../contracts/beacon_order.ark";

const sources = {
    "lib/vault.ark": vault,
    "lib/vault_control.ark": vaultControl,
    "lib/dia.ark": dia,
    "lib/ocr2.ark": ocr2,
    "lib/evmnet.ark": evmnet,
    "lib/quicknet.ark": quicknet,
    "lib/token_vault.ark": tokenVault,
    "lib/beacon_batch.ark": beaconBatch,
    "lib/beacon_elastic_partial_bank.ark": partialBank,
    "lib/beacon_elastic_partial_liquidity.ark": partialLiquidity,
    "lib/beacon_elastic_bank.ark": elasticBank,
    "lib/beacon_elastic_liquidity.ark": elasticLiquidity,
    "contracts/beacon_member.ark": member,
    "contracts/beacon_order.ark": order,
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
/** Reusable singleton, supply and proportional-claim checks for Arkade 0.2. */
export const Vault = spell("lib/vault.ark");
export const VaultControl = spell("lib/vault_control.ark");
/** Pinned drand Quicknet verifier and round clock. */
export const Quicknet = spell("lib/quicknet.ark");
/** Pinned drand EVMnet verifier and round clock for test funds only (BN254). */
export const Evmnet = spell("lib/evmnet.ark");
/** Abstract fee-retaining, share-denominated vault for Arkade 0.3. */
export const TokenVault = spell("lib/token_vault.ark");
/** Arkade 0.3 treasury with four independent vaults and one share supply. */
export const ElasticBank = spell("lib/beacon_elastic_bank.ark");
/** Arkade 0.3 liquidity orders for deposits, redemptions and partial cash exits. */
export const ElasticLiquidity = spell("lib/beacon_elastic_liquidity.ark");
export const ElasticPartialBank = spell("lib/beacon_elastic_partial_bank.ark");
export const ElasticPartialLiquidity = spell("lib/beacon_elastic_partial_liquidity.ark");
/** Control-token and renewal helpers for a batched TokenVault. */
export const BeaconBatch = spell("lib/beacon_batch.ark");
/** A member's authenticated subscription, redemption or refund stage. */
export const BeaconMember = spell("contracts/beacon_member.ark");
/** Fixed-size orders with a return script, deadline and a committed batch slot. */
export const BeaconOrder = spell("contracts/beacon_order.ark");
