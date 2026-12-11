import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { CompileError, compile, type Diagnostic } from "@arkade-os/sdk/compiler";
import { artifactId } from "@arkade-os/sdk/template";
import { UserError } from "./cli";
import type { Project } from "./project";

export interface BuildResult {
    contract: string;
    artifactPath: string;
    changed: boolean;
    /** The compiler's warnings; errors fail the build instead. */
    diagnostics: Diagnostic[];
}

const ark = (dir: string): string[] =>
    existsSync(dir)
        ? readdirSync(dir, { recursive: true, encoding: "utf8" })
              .filter((f) => f.endsWith(".ark"))
              .map((f) => f.split("\\").join("/"))
        : [];

// ponytail: a regex over `import ... from "..."` lines; it misses imports the compiler accepts in
// other syntax. Upgrade: have the compiler report its unresolved imports and read those.
const importsOf = (source: string): string[] =>
    [...source.matchAll(/^\s*import\b[^"';]*["']([^"']+)["']/gm)].map((m) => m[1]);

// Package imports are read from the nearest node_modules above the project.
function readPackageFile(root: string, spec: string): string | undefined {
    for (let dir = root; ; dir = dirname(dir)) {
        const file = join(dir, "node_modules", spec);
        if (existsSync(file) && statSync(file).isFile()) return readFileSync(file, "utf8");
        if (dirname(dir) === dir) return undefined;
    }
}

function sources(project: Project, entry: string): Record<string, string> {
    const files: Record<string, string> = {};
    for (const f of ark(join(project.root, "lib"))) {
        const source = readFileSync(join(project.root, "lib", f), "utf8");
        files[`lib/${f}`] = source;
        files[`${project.name}/lib/${f}`] = source;
    }
    files[entry] = readFileSync(join(project.root, entry), "utf8");
    const queue = Object.values(files);
    for (let source = queue.pop(); source !== undefined; source = queue.pop()) {
        for (const spec of importsOf(source)) {
            if (spec.startsWith(".") || spec in files) continue;
            const text = readPackageFile(project.root, spec);
            if (text === undefined) continue;
            files[spec] = text;
            queue.push(text);
        }
    }
    return files;
}

const artifactRefs = (value: unknown, out: unknown[] = []): unknown[] => {
    if (Array.isArray(value)) for (const v of value) artifactRefs(v, out);
    else if (value && typeof value === "object") {
        for (const [k, v] of Object.entries(value)) {
            if (k === "artifact") out.push(v);
            else artifactRefs(v, out);
        }
    }
    return out;
};

// The compiler stamps every artifact with `updatedAt`; an artifact that differs only there keeps its
// committed text, so a rebuild without a source change leaves the file alone.
function artifactText(path: string, artifact: object): string {
    const text = `${JSON.stringify(artifact, null, 2)}\n`;
    if (!existsSync(path)) return text;
    const old = readFileSync(path, "utf8");
    const { updatedAt, ...rest } = JSON.parse(old);
    const { updatedAt: _, ...next } = artifact as { updatedAt?: string };
    return JSON.stringify(rest) === JSON.stringify(next) ? old : text;
}

function write(path: string, text: string, check: boolean, stale: string[]): boolean {
    const changed = !existsSync(path) || readFileSync(path, "utf8") !== text;
    if (changed) {
        stale.push(path);
        if (!check) {
            mkdirSync(dirname(path), { recursive: true });
            writeFileSync(path, text);
        }
    }
    return changed;
}

/**
 * Compiles every contract to `artifacts/<Name>.json`, a library's `test/fixtures/*.ark` fixtures
 * to `test/fixtures/artifacts/`, and points the templates in `templates/<Name>/` at the new
 * artifact id. With `check`, writes nothing and throws when a file is out of date.
 */
export async function buildProject(
    project: Project,
    opts: { check: boolean },
): Promise<BuildResult[]> {
    const [dir, out] =
        project.kind === "lib"
            ? ["test/fixtures", "test/fixtures/artifacts"]
            : ["contracts", "artifacts"];
    const stale: string[] = [];
    const results: BuildResult[] = [];
    const ids: Record<string, string> = {};
    for (const file of ark(join(project.root, dir))) {
        const contract = file.replace(/\.ark$/, "");
        const entry = `${dir}/${file}`;
        let output: Awaited<ReturnType<typeof compile>>;
        try {
            // singleOperatorKey only shapes the program, not the artifact.
            output = await compile(
                { entry, files: sources(project, entry) },
                { singleOperatorKey: true, debug: false },
            );
        } catch (e) {
            if (e instanceof CompileError) throw new UserError(`${entry}: ${e.message}`);
            throw e;
        }
        const artifactPath = join(project.root, out, `${contract}.json`);
        const changed = write(
            artifactPath,
            artifactText(artifactPath, output.artifact),
            opts.check,
            stale,
        );
        results.push({
            contract,
            artifactPath: relative(project.root, artifactPath),
            changed,
            diagnostics: output.diagnostics,
        });

        ids[contract] = await artifactId(output.artifact);
    }

    for (const { contract } of results) {
        const id = ids[contract];
        const others = new Set(
            Object.entries(ids)
                .filter(([c]) => c !== contract)
                .map(([, i]) => i),
        );
        const templates = join(project.root, "templates", contract);
        for (const f of existsSync(templates) ? readdirSync(templates) : []) {
            if (!f.endsWith(".json")) continue;
            const path = join(templates, f);
            let text = readFileSync(path, "utf8");
            for (const ref of artifactRefs(JSON.parse(text))) {
                if (typeof ref !== "string" || ref === "") {
                    throw new UserError(
                        `${relative(project.root, path)}: empty or invalid artifact reference`,
                    );
                }
                // A ref to another contract's artifact stays; any other ref is this contract's.
                if (ref !== id && !others.has(ref)) {
                    text = text.replaceAll(JSON.stringify(ref), JSON.stringify(id));
                }
            }
            write(path, text, opts.check, stale);
        }
    }
    if (opts.check && stale.length > 0) {
        throw new UserError(
            `out of date, run "arkade build": ${stale.map((p) => relative(project.root, p)).join(", ")}`,
        );
    }
    return results;
}
