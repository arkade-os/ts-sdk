import type { Command } from "../cli";
import { buildProject } from "../build";
import { loadProject } from "../project";

export const usage = "compile contracts into artifacts/; --check fails on drift";

export const run: Command["run"] = async (args, _flags, io) => {
    const project = await loadProject(process.cwd());
    const results = await buildProject(project, { check: args.includes("--check") });
    for (const r of results) io.out(`${r.changed ? "built" : "up to date"} ${r.artifactPath}`);
};
