import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { parseArgs } from "node:util";
import type { NetworkName } from "@arkade-os/sdk";
import * as account from "./commands/account";
import * as build from "./commands/build";
import * as builtins from "./commands/builtins";
import * as call from "./commands/call";
import * as deploy from "./commands/deploy";
import * as init from "./commands/init";
import * as inspect from "./commands/inspect";
import * as node from "./commands/node";
import * as script from "./commands/run";
import * as sign from "./commands/sign";
import * as submit from "./commands/submit";
import * as test from "./commands/test";
import * as unroll from "./commands/unroll";

export interface Io {
    out(s: string): void;
    err(s: string): void;
    prompt(q: string, opts?: { hidden?: boolean }): Promise<string>;
}

export interface Flags {
    network: NetworkName;
    account?: string;
    yes: boolean;
}

export interface Command {
    usage: string;
    run(args: string[], flags: Flags, io: Io): Promise<void | number>;
}

/** An expected failure: printed without a stack, exit code 1. */
export class UserError extends Error {
    // Matched by name: a script's own copy of @arkade-os/cli throws its own class.
    override name = "UserError";
}

export const commands: Record<string, Command> = {
    account,
    build,
    builtins,
    call,
    deploy,
    init,
    inspect,
    node,
    run: script,
    sign,
    submit,
    test,
    unroll,
};

const NETWORKS = ["bitcoin", "testnet", "signet", "mutinynet", "regtest"];

const stdio: Io = {
    out: (s) => void process.stdout.write(`${s}\n`),
    err: (s) => void process.stderr.write(`${s}\n`),
    async prompt(q, opts) {
        const muted = opts?.hidden ? new Writable({ write: (_c, _e, cb) => cb() }) : undefined;
        const rl = createInterface({ input: process.stdin, output: muted ?? process.stderr });
        if (muted) process.stderr.write(q);
        try {
            return await rl.question(muted ? "" : q);
        } finally {
            rl.close();
            if (muted) process.stderr.write("\n");
        }
    },
};

const usage = () =>
    [
        "usage: arkade <command> [--network <name>] [--account <source:name>] [--yes]",
        "",
        ...Object.entries(commands).map(([name, c]) => `  ${name.padEnd(10)} ${c.usage}`),
    ].join("\n");

// Global flags are pulled out wherever they appear before `--`; the rest goes to the command.
function split(argv: string[]): { args: string[]; flags: Flags } {
    const { tokens } = parseArgs({
        args: argv,
        strict: false,
        tokens: true,
        options: {
            network: { type: "string" },
            account: { type: "string" },
            yes: { type: "boolean" },
        },
    });
    const flags: Flags = { network: "regtest", yes: false };
    const drop = new Set<number>();
    for (const t of tokens) {
        if (t.kind === "option-terminator") break;
        if (t.kind !== "option") continue;
        if (t.name !== "network" && t.name !== "account" && t.name !== "yes") continue;
        drop.add(t.index);
        if (t.name === "yes") {
            flags.yes = true;
            continue;
        }
        const value = t.inlineValue ? t.value : argv[t.index + 1];
        if (!t.inlineValue) drop.add(t.index + 1);
        if (!value) throw new UserError(`--${t.name} needs a value`);
        if (t.name === "account") flags.account = value;
        else if (NETWORKS.includes(value)) flags.network = value as NetworkName;
        else throw new UserError(`unknown network "${value}" (${NETWORKS.join(", ")})`);
    }
    return { args: argv.filter((_, i) => !drop.has(i)), flags };
}

/** Runs the CLI and returns its exit code. */
export async function run(argv: string[], io: Io = stdio): Promise<number> {
    const command = argv[0] ? commands[argv[0]] : undefined;
    if (!command) {
        io.err(usage());
        return 2;
    }
    try {
        const { args, flags } = split(argv.slice(1));
        return (await command.run(args, flags, io)) ?? 0;
    } catch (e) {
        io.err(
            e instanceof Error && e.name === "UserError"
                ? e.message
                : ((e as Error).stack ?? String(e)),
        );
        return 1;
    }
}
