import { spawn as nodeSpawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type Command, type Flags, type Io, UserError } from "../cli";
import { loadProject, networkConfig } from "../project";
import { ensureUp, type Stack } from "../stack/compose";
import { realExec } from "../stack/exec";

export const usage =
    "[--e2e [--executor]] [-- <vitest args>]: run the project's tests (default: isolated, no stack)";

export interface Suite {
    args: string[];
    stack?: "default" | "executor";
}

export const SUITES: Record<"isolated" | "e2e" | "executor", Suite> = {
    isolated: { args: ["run", "--exclude", "test/e2e/**"] },
    e2e: {
        args: ["run", "test/e2e", "--exclude", "test/e2e/executor/**"],
        stack: "default",
    },
    executor: { args: ["run", "test/e2e/executor"], stack: "executor" },
};

export type Spawn = (cmd: string, args: string[], env: NodeJS.ProcessEnv) => Promise<number>;

const realSpawn: Spawn = (cmd, args, env) =>
    new Promise((resolve, reject) => {
        const child = nodeSpawn(cmd, args, { stdio: "inherit", env });
        child.on("error", reject);
        child.on("close", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
    });

export async function testCommand(
    args: string[],
    _flags: Flags,
    io: Io,
    spawn: Spawn = realSpawn,
    up: (s: Stack) => Promise<void> = ensureUp,
): Promise<number> {
    const dash = args.indexOf("--");
    const own = dash < 0 ? args : args.slice(0, dash);
    const rest = dash < 0 ? [] : args.slice(dash + 1);
    const e2e = own.includes("--e2e");
    const executor = own.includes("--executor");
    if (executor && !e2e) throw new UserError("--executor needs --e2e");
    const suite = SUITES[e2e ? (executor ? "executor" : "e2e") : "isolated"];

    const project = await loadProject(process.cwd());
    const vitest = join(project.root, "node_modules", ".bin", "vitest");
    if (!existsSync(vitest)) throw new UserError("vitest not found: run npm install first");

    if (suite.stack) {
        await up({
            dir: project.root,
            executor: suite.stack === "executor",
            exec: realExec,
            log: io.out,
        });
    }
    const net = networkConfig(project, "regtest");
    return spawn(vitest, [...suite.args, ...rest], {
        ...process.env,
        ARKADE_NETWORK: "regtest",
        ARKADE_OPERATOR_URL: net.operatorUrl,
        ARKADE_EXECUTOR_URL: net.executorUrl ?? "",
        ARKADE_ESPLORA_URL: net.esploraUrl ?? "",
    });
}

export const run: Command["run"] = async (args, flags, io) => testCommand(args, flags, io);
