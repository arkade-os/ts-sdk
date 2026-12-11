import { type Command, UserError } from "../cli";
import { findProjectRoot } from "../project";
import { down, fund, mine, reset, type Stack, up } from "../stack/compose";
import { realExec } from "../stack/exec";

export const usage =
    "up [--executor]|down|reset [--executor]|mine [n]|fund <address> <sats>: the local regtest stack";

export const run: Command["run"] = async (args, _flags, io) => {
    const executor = args.includes("--executor");
    const [sub, ...rest] = args.filter((a) => a !== "--executor");
    let dir = process.cwd();
    try {
        dir = findProjectRoot(dir);
    } catch (e) {
        // mine and fund need no project files
        if (sub === "up" || sub === "down" || sub === "reset") throw e;
    }
    const s: Stack = { dir, executor, exec: realExec, log: io.out };
    if (sub === "up") await up(s);
    else if (sub === "down") await down(s);
    else if (sub === "reset") await reset(s);
    else if (sub === "mine") {
        const n = Number(rest[0] ?? 1);
        if (!Number.isInteger(n) || n < 1) throw new UserError("usage: arkade node mine [n]");
        await mine(s, n);
        io.out(`mined ${n} block${n === 1 ? "" : "s"}`);
    } else if (sub === "fund") {
        if (!rest[0] || !/^[0-9]+$/.test(rest[1] ?? "")) {
            throw new UserError("usage: arkade node fund <address> <sats>");
        }
        io.out(await fund(s, rest[0], BigInt(rest[1] as string)));
    } else {
        throw new UserError(`usage: arkade node ${usage}`);
    }
};
