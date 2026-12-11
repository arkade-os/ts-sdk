import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
    DEFAULT_ARKADE_EMULATOR_URL,
    DEFAULT_OPERATOR_URL,
    ESPLORA_URL,
    type NetworkName,
} from "@arkade-os/sdk";
import { UserError } from "./cli";

export interface NetworkConfig {
    operatorUrl?: string;
    emulatorUrl?: string;
    executorUrl?: string;
    esploraUrl?: string;
}

export interface ArkadeConfig {
    networks?: Partial<Record<NetworkName, NetworkConfig>>;
}

export interface Project {
    root: string;
    name: string;
    kind: "app" | "lib";
    config: ArkadeConfig;
}

const CONFIG = "arkade.config.ts";

// Other networks have no known public operator: the project config must name one.
export const BUILTIN_NETWORKS: Partial<Record<NetworkName, NetworkConfig>> = {
    regtest: {
        operatorUrl: "http://localhost:7070",
        executorUrl: "http://localhost:7280",
        esploraUrl: "http://localhost:3000/api",
    },
    bitcoin: {
        operatorUrl: DEFAULT_OPERATOR_URL,
        emulatorUrl: DEFAULT_ARKADE_EMULATOR_URL,
        esploraUrl: ESPLORA_URL.bitcoin,
    },
};

/** Walks up from `cwd` to the directory holding arkade.config.ts. */
export function findProjectRoot(cwd: string): string {
    for (let dir = resolve(cwd); ; dir = dirname(dir)) {
        if (existsSync(join(dir, CONFIG))) return dir;
        if (dirname(dir) === dir) {
            throw new UserError(`not inside an arkade project (no ${CONFIG} found from ${cwd})`);
        }
    }
}

export async function loadProject(cwd: string): Promise<Project> {
    const root = findProjectRoot(cwd);
    const config = (await import(pathToFileURL(join(root, CONFIG)).href)).default ?? {};
    const pkgPath = join(root, "package.json");
    const name = existsSync(pkgPath)
        ? (JSON.parse(readFileSync(pkgPath, "utf8")).name ?? basename(root))
        : basename(root);
    const kind =
        existsSync(join(root, "lib")) && !existsSync(join(root, "contracts")) ? "lib" : "app";
    return { root, name, kind, config };
}

export function networkConfig(
    project: Project,
    network: NetworkName,
): NetworkConfig & { operatorUrl: string } {
    const merged = { ...BUILTIN_NETWORKS[network], ...project.config.networks?.[network] };
    if (!merged.operatorUrl) {
        throw new UserError(
            `no operator URL for ${network}: set networks.${network}.operatorUrl in ${CONFIG}`,
        );
    }
    return { ...merged, operatorUrl: merged.operatorUrl };
}
