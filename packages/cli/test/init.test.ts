import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildProject } from "../src/build";
import type { Diagnostic } from "@arkade-os/sdk/compiler";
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
// The kinds whose contract has a delegated renew path.
const RENEWS = new Set(["stateless", "stateful"]);
const APP = [...COMMON, "README.md", "scripts/deploy.ts", "deployments/.gitkeep"];
const FILES = {
    stateless: [
        ...APP,
        "contracts/Escrow.ark",
        "artifacts/Escrow.json",
        ...["release", "refund", "renew", "unilateral_release", "unilateral_refund"].map(
            (fn) => `templates/Escrow/${fn}.json`,
        ),
        "test/Escrow.test.ts",
        "test/fixtures/regtest.json",
        "test/e2e/escrow.ts",
        "test/e2e/escrow.test.ts",
        "test/e2e/executor/escrow-renew.test.ts",
    ],
    stateful: [
        ...APP,
        "contracts/Counter.ark",
        "artifacts/Counter.json",
        ...["increment", "renew", "unilateral_exit"].map((fn) => `templates/Counter/${fn}.json`),
        "test/Counter.test.ts",
        "test/fixtures/regtest.json",
        "test/e2e/counter.ts",
        "test/e2e/counter.test.ts",
        "test/e2e/executor/counter-renew.test.ts",
    ],
    lib: [
        ...COMMON,
        "README.md",
        "lib/payout.ark",
        "src/index.ts",
        "test/fixtures/PayoutFixture.ark",
        "test/fixtures/artifacts/PayoutFixture.json",
        "test/payout.test.ts",
        "test/e2e/payout.test.ts",
    ],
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
    for (const kind of ["stateless", "stateful", "lib"] as const) {
        it(`creates a ${kind} project whose contracts build, unchanged and without warnings`, async () => {
            await init.run(["demo", "--kind", kind], flags, capture().io);
            const dir = join(cwd, "demo");
            const files = filesIn(dir);
            expect(files).toEqual(expect.arrayContaining(FILES[kind]));
            expect(readJson(join(dir, "package.json")).name).toBe("demo");
            for (const f of files)
                expect(readFileSync(join(dir, f), "utf8"), f).not.toContain("{{");
            const built = await buildProject(await loadProject(dir), { check: true });
            // ponytail: compiler 0.2.0 reports unsigned-spend-path on a delegated renew leaf, which
            // the operator alone signs so an executor can renew; compiler 0.3 removes the lint, and
            // then no kind may report anything.
            const expected = (d: Diagnostic) =>
                RENEWS.has(kind) &&
                d.code === "unsigned-spend-path" &&
                d.message.includes("'renew'");
            expect(built.flatMap((r) => r.diagnostics).filter((d) => !expected(d))).toEqual([]);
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
        expect(pkg.devDependencies["@arkade-os/cli"]).toBe(version("cli"));
    });

    it("pins the compiler exactly, at the version that built the starter artifacts", async () => {
        // `build --check` compares whole artifacts, compiler version included.
        const pinned = readJson(join(packages, "cli", "package.json")).dependencies[
            "@arkade-os/compiler"
        ];
        await init.run(["demo", "--kind", "stateless"], flags, capture().io);
        const dir = join(cwd, "demo");
        expect(readJson(join(dir, "package.json")).dependencies["@arkade-os/compiler"]).toBe(
            pinned,
        );
        expect(readJson(join(dir, "artifacts/Escrow.json")).compiler.version).toBe(pinned);
    });

    it("makes a library that publishes dist and lib, and whose fixture imports it by name", async () => {
        await init.run(["@me/demo", "--kind", "lib"], flags, capture().io);
        const dir = join(cwd, "demo");
        expect(readJson(join(dir, "package.json")).files).toEqual(["dist", "lib"]);
        expect(filesIn(dir)).not.toContain("scripts/deploy.ts");
        const { source } = readJson(join(dir, "test/fixtures/artifacts/PayoutFixture.json"));
        expect(Object.keys(source.files)).toContain("@me/demo/lib/payout.ark");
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
