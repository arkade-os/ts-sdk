import { execFileSync } from "node:child_process";
import { cpSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const go = path.join(root, "go");
const dist = path.join(root, "dist");
rmSync(dist, { recursive: true, force: true });

const wasm = path.join(dist, "template-engine.wasm");
execFileSync("go", ["build", "-trimpath", "-buildvcs=false", "-ldflags=-s -w", "-o", wasm, "."], {
    cwd: go,
    stdio: "inherit",
    env: { ...process.env, GOOS: "js", GOARCH: "wasm" },
});
const goroot = execFileSync("go", ["env", "GOROOT"], { cwd: go, encoding: "utf8" }).trim();
cpSync(path.join(goroot, "lib", "wasm", "wasm_exec.js"), path.join(dist, "wasm_exec.js"));
