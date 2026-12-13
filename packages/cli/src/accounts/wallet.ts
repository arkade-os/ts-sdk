import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { SQLInputValue } from "node:sqlite";
import {
    ESPLORA_URL,
    EsploraProvider,
    type Identity,
    type NetworkName,
    RestEmulatorProvider,
    RestIndexerProvider,
    RestOperatorProvider,
    Wallet,
} from "@arkade-os/sdk";
import {
    SQLiteContractRepository,
    SQLiteWalletRepository,
    type SQLExecutor,
} from "@arkade-os/sdk/repositories/sqlite";
import { UserError } from "../cli";
import type { NetworkConfig } from "../project";
import { arkadeHome } from "./keystore";

const bindable = (params?: unknown[]): SQLInputValue[] =>
    (params ?? []).map((p) => (p === undefined ? null : (p as SQLInputValue)));

function sqliteExecutor(path: string): SQLExecutor & { close(): void } {
    // The bundler rewrites a static `node:sqlite` import to `sqlite`, which does not resolve.
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const db = new DatabaseSync(path);
    return {
        close() {
            if (db.isOpen) db.close();
        },
        async run(sql, params) {
            db.prepare(sql).run(...bindable(params));
        },
        async get<T>(sql: string, params?: unknown[]) {
            return (db.prepare(sql).get(...bindable(params)) as T | undefined) ?? undefined;
        },
        async all<T>(sql: string, params?: unknown[]) {
            return db.prepare(sql).all(...bindable(params)) as T[];
        },
    };
}

/**
 * Opens the account's wallet over `<home>/accounts/<source>/<name>/<network>.sqlite`, where the
 * HD allocation watermark persists between runs. `hd` is the identity's seed (mnemonic) case.
 */
export async function openWallet(
    identity: Identity,
    hd: boolean,
    where: { source: string; name: string; network: NetworkName; netConfig: NetworkConfig },
): Promise<Wallet> {
    const { source, name, network, netConfig } = where;
    const dir = join(arkadeHome(), "accounts", source, name);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const db = sqliteExecutor(join(dir, `${network}.sqlite`));
    if (!netConfig.operatorUrl) throw new Error(`no operator URL for ${network}`);
    const opening = Wallet.create({
        identity,
        mode: hd ? "hd" : "static",
        operatorProvider: new RestOperatorProvider(netConfig.operatorUrl),
        indexerProvider: new RestIndexerProvider(netConfig.operatorUrl),
        // The SDK calls this with the operator's real network before it builds the wallet, so a
        // config pointing --network at another network's operator never gets a key.
        onchainProvider: (actual) => {
            if (actual !== network) {
                throw new UserError(`operator is on ${actual}, not ${network}`);
            }
            return new EsploraProvider(netConfig.esploraUrl ?? ESPLORA_URL[network]);
        },
        emulator: netConfig.emulatorUrl
            ? new RestEmulatorProvider(netConfig.emulatorUrl)
            : undefined,
        // A one-shot command must not leave renewal timers keeping the process alive.
        settlementConfig: false,
        // The local stack's batches are short-lived (1,024 seconds under `--executor`), below the
        // SDK's floor; elsewhere that floor guards the coins.
        ...(network === "regtest" && { minBatchExpirySeconds: 1n }),
        storage: {
            walletRepository: new SQLiteWalletRepository(db),
            contractRepository: new SQLiteContractRepository(db),
        },
    });
    let wallet: Wallet;
    try {
        wallet = await opening;
    } catch (e) {
        db.close();
        throw e;
    }
    // The repositories leave the database to its owner: it closes with the wallet.
    const dispose = wallet.dispose.bind(wallet);
    wallet.dispose = async () => {
        try {
            await dispose();
        } finally {
            db.close();
        }
    };
    return wallet;
}
