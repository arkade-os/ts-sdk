/**
 * Resolves an {@link OperatorConfig}: one way to say which operator to use, shared by
 * {@link Arkade.connect} and `Wallet.create`, so the two cannot drift.
 *
 * @module arkade/service
 */

import {
    DEFAULT_ARKADE_EMULATOR_URL,
    DEFAULT_ARKADE_SERVER_URL,
    type NetworkName,
} from "../networks";
import { type OperatorInfo, type OperatorProvider, RestOperatorProvider } from "../providers/ark";
import { type EmulatorProvider, RestEmulatorProvider } from "../providers/emulator";
import { type IndexerProvider, RestIndexerProvider } from "../providers/indexer";
import { ESPLORA_URL, EsploraProvider, type OnchainProvider } from "../providers/onchain";

/**
 * Which operator to connect to.
 *
 * - `{ network: "bitcoin" }`: the hosted mainnet deployment, including the operator's cosigner
 *   that emulates Arkade Script ({@link DEFAULT_ARKADE_EMULATOR_URL}). Mainnet is the only network
 *   with a one-liner.
 * - `{ operatorUrl, emulatorUrl? }`: a specific operator. A custom operator does not imply the default
 *   emulator: without `emulatorUrl`, Arkade Script runs only for contracts built on a key the
 *   operator holds.
 */
export type OperatorConfig = { network: "bitcoin" } | { operatorUrl: string; emulatorUrl?: string };

/** @deprecated Use {@link OperatorConfig}. */
export type ArkadeService = OperatorConfig;

/** The providers and operator info an {@link OperatorConfig} resolves to. */
export interface ResolvedOperator {
    arkProvider: OperatorProvider;
    indexerProvider: IndexerProvider;
    onchainProvider: OnchainProvider;
    /** The operator's cosigner that emulates Arkade Script; absent for an `operatorUrl` config
     * without `emulatorUrl`. */
    emulator?: EmulatorProvider;
    info: OperatorInfo;
}

/** @deprecated Use {@link ResolvedOperator}. */
export type ResolvedArkadeService = ResolvedOperator;

/** The URL of the operator a config names. */
export function resolveOperatorUrl(config: OperatorConfig): string {
    return "operatorUrl" in config ? config.operatorUrl : DEFAULT_ARKADE_SERVER_URL;
}

/**
 * Resolve an operator config into providers and the operator's info.
 *
 * Pass `opts.arkProvider`/`opts.info` to reuse what the caller already holds (no second
 * `getInfo`). A `network` config whose operator reports another network throws: the caller named
 * the network, and silently using another one is the expensive failure.
 */
export async function resolveOperator(
    config: OperatorConfig,
    opts: { arkProvider?: OperatorProvider; info?: OperatorInfo } = {},
): Promise<ResolvedOperator> {
    const operatorUrl = resolveOperatorUrl(config);
    const arkProvider = opts.arkProvider ?? new RestOperatorProvider(operatorUrl);
    const info = opts.info ?? (await arkProvider.getInfo());

    if ("network" in config && config.network !== info.network) {
        throw new Error(
            `Operator network mismatch: requested '${config.network}' but the operator at ${operatorUrl} reports '${info.network}'`,
        );
    }

    const esploraUrl = ESPLORA_URL[info.network as NetworkName];
    if (!esploraUrl) {
        throw new Error(`No default Esplora URL for the operator's network '${info.network}'`);
    }

    let emulator: EmulatorProvider | undefined;
    if ("network" in config) {
        emulator = new RestEmulatorProvider(DEFAULT_ARKADE_EMULATOR_URL);
    } else if (config.emulatorUrl) {
        emulator = new RestEmulatorProvider(config.emulatorUrl);
    }

    return {
        arkProvider,
        indexerProvider: new RestIndexerProvider(operatorUrl),
        onchainProvider: new EsploraProvider(esploraUrl),
        emulator,
        info,
    };
}

/** @deprecated Use {@link resolveOperator}. */
export const resolveArkadeService = resolveOperator;
