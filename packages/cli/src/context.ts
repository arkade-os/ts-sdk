import {
    FetchError,
    type NetworkName,
    type OperatorInfo,
    RestEmulatorProvider,
    RestOperatorProvider,
} from "@arkade-os/sdk";
import { type Account, openAccount } from "./accounts/source";
import { type Flags, type Io, UserError } from "./cli";
import { loadProject, type NetworkConfig, networkConfig, type Project } from "./project";

/** What a script run by `arkade run` or `arkade deploy` works against. */
export interface ArkadeContext {
    project: Project;
    network: NetworkName;
    netConfig: NetworkConfig;
    flags: Flags;
    io: Io;
    operator: OperatorInfo;
    /** Compressed keys, as templates take them. */
    keys: { server: Uint8Array; emulator: Uint8Array };
    /** No emulator: the operator runs Arkade Script under its own key. */
    singleOperatorKey: boolean;
    /** The accounts the script opened, by spec: each opens once and is disposed after the script. */
    accounts: Map<string, Promise<Account>>;
}

/**
 * A global, not a module variable: the script imports the project's own `@arkade-os/cli`, which may
 * be another copy than the one running it.
 */
export const CONTEXT = Symbol.for("arkade.context");

/** The context `arkade run` set, if any: a test that `arkade test` runs has none. */
export const currentContext = (): ArkadeContext | undefined =>
    (globalThis as { [CONTEXT]?: ArkadeContext })[CONTEXT];

export function context(): ArkadeContext {
    const ctx = currentContext();
    if (!ctx) throw new UserError("no arkade context: run this script with `arkade run <file>`");
    return ctx;
}

/** A connection failure to a service becomes a UserError naming it. */
export async function reach<T>(
    what: string,
    url: string,
    call: () => Promise<T>,
    hint = "",
): Promise<T> {
    try {
        return await call();
    } catch (e) {
        if (!(e instanceof FetchError)) throw e;
        throw new UserError(`cannot reach the ${what} at ${url}: is it running?${hint}`);
    }
}

/** Loads the project and asks the network's operator for its keys, before any account opens. */
export async function createContext(flags: Flags, io: Io, cwd: string): Promise<ArkadeContext> {
    const project = await loadProject(cwd);
    if (project.kind === "lib") {
        throw new UserError(
            "a library project has no deployments: deploy from the app that imports it",
        );
    }
    const netConfig = networkConfig(project, flags.network);
    const { operatorUrl, emulatorUrl } = netConfig;
    const operator = await reach(
        "operator",
        operatorUrl,
        () => new RestOperatorProvider(operatorUrl).getInfo(),
        flags.network === "regtest" ? " (`arkade node up`)" : "",
    );
    if (operator.network !== flags.network) {
        throw new UserError(
            `the operator at ${operatorUrl} is on ${operator.network}, not ${flags.network}`,
        );
    }
    const emulator = emulatorUrl
        ? await reach("emulator", emulatorUrl, () =>
              new RestEmulatorProvider(emulatorUrl).getInfo(),
          )
        : operator;
    return {
        project,
        network: flags.network,
        netConfig,
        flags,
        io,
        operator,
        keys: {
            server: Buffer.from(operator.signerPubkey, "hex"),
            emulator: Buffer.from(emulator.signerPubkey, "hex"),
        },
        singleOperatorKey: !emulatorUrl,
        accounts: new Map(),
    };
}

/** Runs `use` against a fresh context, then closes every account it opened. */
export async function withContext<T>(
    flags: Flags,
    io: Io,
    use: (ctx: ArkadeContext) => Promise<T>,
): Promise<T> {
    const ctx = await createContext(flags, io, process.cwd());
    try {
        return await use(ctx);
    } finally {
        for (const opening of ctx.accounts.values()) {
            await opening.then(
                (a) => a.wallet.dispose(),
                () => {},
            );
        }
    }
}

/** Opens an account once per context: `spec`, else `--account`, else `dev:dev0` on regtest. */
export async function contextAccount(ctx: ArkadeContext, spec?: string): Promise<Account> {
    const name = spec ?? ctx.flags.account ?? (ctx.network === "regtest" ? "dev:dev0" : undefined);
    if (!name) throw new UserError(`name the account with --account on ${ctx.network}`);
    let opening = ctx.accounts.get(name);
    if (!opening) {
        opening = openAccount(name, { network: ctx.network, netConfig: ctx.netConfig, io: ctx.io });
        ctx.accounts.set(name, opening);
    }
    return opening;
}
