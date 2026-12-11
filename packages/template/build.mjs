import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { cpSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const goDir = path.join(root, "go");
const dist = path.join(root, "dist");
rmSync(dist, { recursive: true, force: true });
mkdirSync(dist);

execFileSync(
    "go",
    ["build", "-trimpath", "-ldflags=-s -w", "-o", path.join(dist, "template.wasm"), "."],
    { cwd: goDir, stdio: "inherit", env: { ...process.env, GOOS: "js", GOARCH: "wasm" } },
);
// Asked from inside go/ so a toolchain switched in by go.mod supplies its own GOROOT.
const goroot = execFileSync("go", ["env", "GOROOT"], { cwd: goDir, encoding: "utf8" }).trim();
cpSync(path.join(goroot, "lib", "wasm", "wasm_exec.js"), path.join(dist, "wasm_exec.js"));
const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
execFileSync(process.execPath, [tsc, "-p", "tsconfig.json"], { cwd: root, stdio: "inherit" });
