#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { reduceNetwork, unknownNetworks, type CardFile, type NetworkResult } from "./registry.ts";
import { NETWORKS } from "./types.ts";

const args = process.argv.slice(2);
const option = (name: string) =>
    args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const cwd = process.cwd();
const solversDir = join(cwd, "solvers");

function readCards(dir: string): CardFile[] {
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
        .filter((file) => file.endsWith(".json"))
        .map((file) => ({ file, raw: readFileSync(join(dir, file), "utf8") }));
}

function resolveCommit(): string {
    const explicit = option("commit") || process.env.GITHUB_SHA;
    if (explicit) return explicit;
    try {
        return execFileSync("git", ["rev-parse", "HEAD"], {
            cwd,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
        }).trim();
    } catch {
        return "0".repeat(40);
    }
}

function formatReport(results: NetworkResult[], unknown: string[]): string {
    const lines: string[] = [];
    for (const result of results) {
        if (result.ok) {
            lines.push(`${result.network}: OK (${result.index!.markets.length} markets)`);
            for (const held of result.excluded ?? []) {
                lines.push(
                    `  held out of the index (no v0 asset id; see the deprecation window): ${held}`,
                );
            }
        } else {
            lines.push(`${result.network}: FAILED`);
            for (const err of result.errors) {
                lines.push(`  ${err.file}:`);
                for (const message of err.messages) lines.push(`    - ${message}`);
            }
        }
    }
    if (unknown.length > 0) {
        lines.push(
            `unknown network directories (expected one of ${NETWORKS.join(", ")}): ${unknown.join(", ")}`,
        );
    }
    return lines.join("\n");
}

const generatedAt = option("generated-at");
const meta = {
    generatedAt: generatedAt ? Number(generatedAt) : Math.floor(Date.now() / 1000),
    commit: resolveCommit(),
};
const results = NETWORKS.map((network) =>
    reduceNetwork(readCards(join(solversDir, network)), network, meta),
);
const unknown = unknownNetworks(
    existsSync(solversDir)
        ? readdirSync(solversDir, { withFileTypes: true })
              .filter((entry) => entry.isDirectory())
              .map((entry) => entry.name)
        : [],
);
const report = formatReport(results, unknown);
console.log(report);

const summary = process.env.GITHUB_STEP_SUMMARY;
if (summary) {
    writeFileSync(summary, `## Registry reduce report\n\n\`\`\`\n${report}\n\`\`\`\n`, {
        flag: "a",
    });
}

if (!args.includes("--check")) {
    const outDir = option("out") ?? cwd;
    for (const result of results) {
        if (!result.ok) continue;
        const outPath = join(outDir, `${result.network}.json`);
        writeFileSync(outPath, `${JSON.stringify(result.index, null, 2)}\n`);
        console.log(`wrote ${outPath}`);
    }
}

if (results.some((r) => !r.ok) || unknown.length > 0) {
    console.error("\nOne or more networks failed validation.");
    process.exit(1);
}
