import { join } from "node:path";
import type { Command } from "../cli";
import { findProjectRoot } from "../project";
import { runScript } from "./run";

export const usage = "run scripts/deploy.ts, which records deployments/<network>/";

export const run: Command["run"] = (_args, flags, io) =>
    runScript(join(findProjectRoot(process.cwd()), "scripts", "deploy.ts"), flags, io);
