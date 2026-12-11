import { cpSync, existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { buildProject } from "../build";
import { type Command, UserError } from "../cli";
import { loadProject } from "../project";

export const usage = "<name> [--kind stateless|stateful|lib]: create a project in ./<name>";

const KINDS = ["stateless", "stateful", "lib"];
// npm's package name rule, so the name is safe in package.json and in import paths.
const NAME = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

const own = findPackageJSON(import.meta.url) as string;
const STARTERS = join(dirname(own), "starters");
const versionOf = (pkg: string) =>
    JSON.parse(readFileSync(findPackageJSON(pkg, import.meta.url) as string, "utf8")).version;

/** The command that runs a package binary, by the package manager that ran the CLI. */
function packageManager(): { install: string; exec: string } {
    const pm = process.env.npm_config_user_agent?.split("/")[0];
    if (pm === "pnpm" || pm === "yarn") return { install: `${pm} install`, exec: pm };
    return { install: "npm install", exec: "npx" };
}

export const run: Command["run"] = async (args, _flags, io) => {
    let parsed: ReturnType<typeof parse>;
    try {
        parsed = parse(args);
    } catch (e) {
        throw new UserError(`${(e as Error).message}\nusage: arkade init ${usage}`);
    }
    const name = parsed.positionals[0];
    if (!name || parsed.positionals.length > 1 || name.length > 214 || !NAME.test(name)) {
        throw new UserError(`usage: arkade init ${usage} (<name> is an npm package name)`);
    }
    const kind = parsed.values.kind ?? (await io.prompt(`kind (${KINDS.join(", ")}): `)).trim();
    if (!KINDS.includes(kind)) throw new UserError(`--kind is one of ${KINDS.join(", ")}`);

    const folder = name.split("/").pop() as string;
    const dir = resolve(process.cwd(), folder);
    if (existsSync(dir) && readdirSync(dir).length > 0) throw new UserError(`${dir} is not empty`);

    // A library gets the stack too: its e2e tests spend its fixture there.
    const layers = kind === "lib" ? ["common", "stack", "lib"] : ["common", "app", "stack", kind];
    for (const layer of layers) cpSync(join(STARTERS, layer), dir, { recursive: true });
    // npm never packs a .gitignore, so the starter ships it without the dot.
    renameSync(join(dir, "gitignore"), join(dir, ".gitignore"));
    const values: Record<string, string> = {
        name,
        cliVersion: JSON.parse(readFileSync(own, "utf8")).version,
        sdkVersion: versionOf("@arkade-os/sdk"),
        compilerVersion: versionOf("@arkade-os/compiler"),
        templateVersion: versionOf("@arkade-os/template"),
    };
    for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) {
        if (!e.isFile()) continue;
        const path = join(e.parentPath, e.name);
        const text = readFileSync(path, "utf8");
        const filled = text.replace(/\{\{(\w+)\}\}/g, (m, key: string) => values[key] ?? m);
        if (filled !== text) writeFileSync(path, filled);
    }
    // A library's fixture imports it by the package's name, which the artifact's fingerprint
    // covers, so its artifact is built for this name rather than shipped.
    if (kind === "lib") await buildProject(await loadProject(dir), { check: false });

    const pm = packageManager();
    io.out(`created ${folder}/, a ${kind} project\n`);
    io.out(`  cd ${folder}`);
    io.out(`  ${pm.install}`);
    io.out(`  ${pm.exec} arkade test            isolated tests`);
    io.out(`  ${pm.exec} arkade test --e2e      end-to-end on the local regtest stack (Docker)`);
    if (kind !== "lib") io.out(`  ${pm.exec} arkade deploy          run scripts/deploy.ts`);
};

const parse = (args: string[]) =>
    parseArgs({ args, options: { kind: { type: "string" } }, allowPositionals: true });
