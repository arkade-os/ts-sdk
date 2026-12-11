import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildProject } from "../src/build";
import type { Flags, Io } from "../src/cli";
import * as init from "../src/commands/init";
import { loadProject } from "../src/project";

const flags: Flags = { network: "regtest", yes: false };
const capture = (answer = "") => {
    const out: string[] = [];
    const io: Io = { out: (s) => void out.push(s), err() {}, prompt: async () => answer };
    return { io, out };
};

const COMMON = [
    "AGENTS.md",
    "CLAUDE.md",
    ".claude/skills/arkade/SKILL.md",
    ".gitignore",
    "arkade.config.ts",
    "package.json",
    "tsconfig.json",
    "vitest.config.ts",
    "docker-compose.yml",
    ".env.regtest",
    ".env.regtest.executor",
];
const APP = [...COMMON, "README.md", "scripts/deploy.ts", "deployments/.gitkeep"];
const FILES = {
    stateless: APP,
    stateful: APP,
};

const filesIn = (dir: string) =>
    readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => relative(dir, join(e.parentPath, e.name)));
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const packages = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

let cwd: string;
beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "arkade-init-"));
    vi.spyOn(process, "cwd").mockReturnValue(cwd);
});
afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
});

describe("init", () => {
    for (const kind of ["stateless", "stateful"] as const) {
        it(`creates a ${kind} project whose artifacts match their sources`, async () => {
            await init.run(["demo", "--kind", kind], flags, capture().io);
            const dir = join(cwd, "demo");
            const files = filesIn(dir);
            expect(files).toEqual(expect.arrayContaining(FILES[kind]));
            expect(readJson(join(dir, "package.json")).name).toBe("demo");
            for (const f of files)
                expect(readFileSync(join(dir, f), "utf8"), f).not.toContain("{{");
            await buildProject(await loadProject(dir), { check: true });
        });
    }

    it("pins the SDK, compiler, template and CLI it runs on", async () => {
        await init.run(["@me/demo", "--kind", "stateless"], flags, capture().io);
        const pkg = readJson(join(cwd, "demo", "package.json"));
        expect(pkg.name).toBe("@me/demo");
        const version = (p: string) => readJson(join(packages, p, "package.json")).version;
        expect(pkg.dependencies).toMatchObject({
            "@arkade-os/sdk": version("sdk"),
            "@arkade-os/template": version("template"),
        });
        expect(pkg.dependencies["@arkade-os/compiler"]).toMatch(/^\d+\.\d+\.\d+$/);
        expect(pkg.devDependencies["@arkade-os/cli"]).toBe(version("cli"));
    });

    it("refuses a directory that is not empty", async () => {
        mkdirSync(join(cwd, "demo"));
        writeFileSync(join(cwd, "demo", "notes.txt"), "");
        await expect(
            init.run(["demo", "--kind", "stateless"], flags, capture().io),
        ).rejects.toThrow(/not empty/);
    });

    it("asks for the kind when none is given, and refuses an unknown one", async () => {
        await init.run(["demo"], flags, capture("stateful").io);
        expect(filesIn(join(cwd, "demo"))).toContain("scripts/deploy.ts");
        await expect(init.run(["other"], flags, capture("pool").io)).rejects.toThrow(
            /stateless, stateful, lib/,
        );
    });

    it("prints next steps for the package manager that ran it", async () => {
        vi.stubEnv("npm_config_user_agent", "pnpm/10.25.0 npm/? node/v24.0.0 darwin arm64");
        const pnpm = capture();
        await init.run(["a", "--kind", "stateless"], flags, pnpm.io);
        expect(pnpm.out.join("\n")).toMatch(/pnpm install\n.*pnpm arkade test/s);
        vi.stubEnv("npm_config_user_agent", "");
        const npm = capture();
        await init.run(["b", "--kind", "stateless"], flags, npm.io);
        expect(npm.out.join("\n")).toMatch(/npm install\n.*npx arkade test/s);
    });

    it("tells agents to give every party an exit and to document what trust remains", async () => {
        await init.run(["demo", "--kind", "stateless"], flags, capture().io);
        const agents = readFileSync(join(cwd, "demo", "AGENTS.md"), "utf8");
        expect(agents).toContain("unilateral exit");
        expect(agents).toContain("trust assumption");
    });
});
