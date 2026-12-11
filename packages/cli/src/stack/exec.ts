import { execFile } from "node:child_process";
import { UserError } from "../cli";

export type Exec = (
    cmd: string,
    args: string[],
    opts?: { input?: string },
) => Promise<{ stdout: string }>;

export interface Stack {
    /** The project root holding docker-compose.yml and .env.regtest[.executor]. */
    dir: string;
    executor: boolean;
    exec: Exec;
    log?: (line: string) => void;
}

export const PROJECT = "arkade";
export const ARKD_PASSWORD = "secret";

export const realExec: Exec = (cmd, args, opts) =>
    new Promise((resolve, reject) => {
        const child = execFile(
            cmd,
            args,
            { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
            (err, stdout, stderr) => {
                if (!err) return resolve({ stdout });
                err.message = stderr.trim() || err.message;
                reject(err);
            },
        );
        child.stdin?.end(opts?.input);
    });

/** `docker <args>`; a missing docker binary is a UserError. */
export async function docker(s: Stack, args: string[]): Promise<string> {
    try {
        return (await s.exec("docker", args)).stdout;
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") {
            throw new UserError(
                "Docker is required: install it and make sure `docker` is on the PATH",
            );
        }
        throw e;
    }
}

const CLI = ["-regtest", "-rpcuser=admin1", "-rpcpassword=123"];

export const bitcoinCli = (s: Stack, args: string[]) =>
    docker(s, ["exec", "bitcoin", "bitcoin-cli", ...CLI, ...args]);

export const arkCli = (s: Stack, args: string[]) => docker(s, ["exec", "arkd", "ark", ...args]);

/** Refuses a container that is not this stack's: a name is shared with other Docker stacks. */
export async function ensureOwned(s: Stack, container: string): Promise<void> {
    let project = "";
    try {
        project = (
            await docker(s, [
                "inspect",
                "-f",
                '{{ index .Config.Labels "com.docker.compose.project" }}',
                container,
            ])
        ).trim();
    } catch (e) {
        if (e instanceof UserError) throw e;
    }
    if (project !== PROJECT) {
        throw new UserError(
            `the arkade stack is not up: run \`arkade node up\` (${container} is not its container)`,
        );
    }
}
