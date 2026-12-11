/**
 * Resolves an {@link OperatorConfig}: one way to say which operator to use, shared by
 * {@link Arkade.connect} and `Wallet.create`, so the two cannot drift.
 *
 * @module arkade/service
 */

import {
    ARKADE_EMULATOR_URL,
    OPERATOR_URL,
    type NetworkName,
    type OperatorNetworkName,
} from "../networks";
import { type OperatorInfo, type OperatorProvider, RestOperatorProvider } from "../providers/ark";
import { type EmulatorProvider, RestEmulatorProvider } from "../providers/emulator";
import { type IndexerProvider, RestIndexerProvider } from "../providers/indexer";
import { defaultOnchainProvider } from "../providers/electrum";
import type { OnchainProvider } from "../providers/onchain";

/**
 * Which operator to connect to.
 *
 * - `{ network }`: Arkade's hosted operator on that network ({@link OPERATOR_URL}), including its
 *   cosigner that emulates Arkade Script where the network has one ({@link ARKADE_EMULATOR_URL}).
 * - `{ operatorUrl, emulatorUrl? }`: a specific operator. A custom operator does not imply the default
 *   emulator: without `emulatorUrl`, Arkade Script runs only for contracts built on a key the
 *   operator holds.
 */
export type OperatorConfig =
    | { network: OperatorNetworkName }
    | { operatorUrl: string; emulatorUrl?: string };

/** @deprecated Use {@link OperatorConfig}. */
export type ArkadeService = OperatorConfig;

/** The providers and operator info an {@link OperatorConfig} resolves to. */
export interface ResolvedOperator {
    arkProvider: OperatorProvider;
    indexerProvider: IndexerProvider;
    /** `defaultOnchainProvider` for the operator's network, built on first read, which throws for a
     * network with none, such as testnet. */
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
    if ("operatorUrl" in config) return config.operatorUrl;
    const url: string | undefined = OPERATOR_URL[config.network];
    if (!url) throw new Error(`No hosted operator for network '${config.network}'`);
    return url;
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

    const emulatorUrl =
        "network" in config ? ARKADE_EMULATOR_URL[config.network] : config.emulatorUrl;
    const emulator = emulatorUrl ? new RestEmulatorProvider(emulatorUrl) : undefined;

    return {
        arkProvider,
        indexerProvider: new RestIndexerProvider(operatorUrl),
        // Read lazily: a caller with its own provider must not need a default, which testnet lacks.
        get onchainProvider() {
            return defaultOnchainProvider(info.network as NetworkName);
        },
        emulator,
        info,
    };
}

/** @deprecated Use {@link resolveOperator}. */
export const resolveArkadeService = resolveOperator;
