import { execFile } from "node:child_process";
import { join } from "node:path";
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
                err.message = stderr.trim() || stdout.trim() || err.message;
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

/** `docker compose` on the project's own files, so it only ever addresses this stack. */
export const compose = (s: Stack, args: string[], executor = s.executor) =>
    docker(s, [
        "compose",
        "-p",
        PROJECT,
        "-f",
        join(s.dir, "docker-compose.yml"),
        "--env-file",
        join(s.dir, s.executor ? ".env.regtest.executor" : ".env.regtest"),
        ...(executor ? ["--profile", "executor"] : []),
        ...args,
    ]);

const CLI = ["-regtest", "-rpcuser=admin1", "-rpcpassword=123"];

export const bitcoinCli = (s: Stack, args: string[]) =>
    compose(s, ["exec", "-T", "bitcoin", "bitcoin-cli", ...CLI, ...args]);

export const arkCli = (s: Stack, args: string[]) =>
    compose(s, ["exec", "-T", "arkd", "ark", ...args]);

/** Runs a command in one of the stack's services; a service that is not running means the stack is down. */
export async function inStack<T>(run: () => Promise<T>): Promise<T> {
    try {
        return await run();
    } catch (e) {
        if (
            e instanceof UserError ||
            !/not running|no container found|no such service/i.test((e as Error).message)
        ) {
            throw e;
        }
        throw new UserError("the arkade stack is not up: run `arkade node up`");
    }
}
