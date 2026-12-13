import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGES = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * Points a project `arkade init` made at this monorepo's `@arkade-os/sdk` and `cli` instead of their
 * npm releases, then installs it with pnpm. Build those packages first: a link serves their `dist/`.
 */
export function linkWorkspace(dir: string): void {
    const path = join(dir, "package.json");
    const pkg = JSON.parse(readFileSync(path, "utf8"));
    for (const deps of [pkg.dependencies, pkg.devDependencies]) {
        for (const name of ["sdk", "cli"]) {
            if (deps?.[`@arkade-os/${name}`]) {
                deps[`@arkade-os/${name}`] = `link:${join(PACKAGES, name)}`;
            }
        }
    }
    writeFileSync(path, `${JSON.stringify(pkg, null, 4)}\n`);
    // Newer pnpm fails an install that skips a build script; the only one, esbuild's, just checks
    // its binary.
    execFileSync("pnpm", ["install", "--config.strict-dep-builds=false"], {
        cwd: dir,
        stdio: "inherit",
    });
    // ponytail: @arkade-os/vm is not on npm, so the project lists none; the checkout's link, where
    // there is one, stands in until it is.
    const vm = join(PACKAGES, "..", "node_modules", "@arkade-os", "vm");
    if (existsSync(vm)) symlinkSync(vm, join(dir, "node_modules", "@arkade-os", "vm"));
}
