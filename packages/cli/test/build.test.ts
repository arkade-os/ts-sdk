import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "@arkade-os/compiler";
import { artifactId } from "@arkade-os/sdk/template";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { UserError } from "../src/cli";
import * as build from "../src/commands/build";
import { buildProject } from "../src/build";
import { loadProject, type Project } from "../src/project";

const fixture = fileURLToPath(new URL("./fixtures/project", import.meta.url));

let root: string;
let project: Project;
beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "arkade-build-"));
    cpSync(fixture, root, { recursive: true });
    project = await loadProject(root);
});

const read = (p: string) => readFileSync(join(root, p), "utf8");

describe("buildProject", () => {
    it("writes artifacts whose codeHash matches a second compile", async () => {
        await buildProject(project, { check: false });
        const source = read("contracts/Fixture.ark");
        const again = await compile(
            {
                entry: "contracts/Fixture.ark",
                files: {
                    "contracts/Fixture.ark": source,
                    "lib/Limits.ark": read("lib/Limits.ark"),
                },
            },
            { debug: false },
        );
        expect(JSON.parse(read("artifacts/Fixture.json")).codeHash).toBe(again.artifact?.codeHash);
    });

    it("resolves lib imports by relative path and by package name", async () => {
        const results = await buildProject(project, { check: false });
        expect(results.map((r) => r.contract).sort()).toEqual(["Fixture", "Packaged"]);
        expect(read("artifacts/Packaged.json")).toContain("Packaged");
    });

    it("fails --check on drift, naming the file", async () => {
        await buildProject(project, { check: false });
        await buildProject(project, { check: true });
        writeFileSync(
            join(root, "contracts/Fixture.ark"),
            read("contracts/Fixture.ark").replace("value, floor", "value + 1, floor"),
        );
        const err = await buildProject(project, { check: true }).catch((e) => e);
        expect(err).toBeInstanceOf(UserError);
        expect(err.message).toContain("artifacts/Fixture.json");
    });

    it("rewrites template artifact references and checks them", async () => {
        await expect(buildProject(project, { check: true })).rejects.toThrow(
            /templates\/Fixture\/spend\.json/,
        );
        await buildProject(project, { check: false });
        const id = await artifactId(read("artifacts/Fixture.json"));
        expect(
            JSON.parse(read("templates/Fixture/spend.json")).inputs[0].contract.definition,
        ).toEqual({ artifact: id });
        await buildProject(project, { check: true });
    });

    it("keeps a template reference to another contract's artifact", async () => {
        await buildProject(project, { check: false });
        const other = await artifactId(read("artifacts/Packaged.json"));
        const path = join(root, "templates/Fixture/spend.json");
        const doc = JSON.parse(readFileSync(path, "utf8"));
        doc.inputs.push({ contract: { definition: { artifact: other } } });
        writeFileSync(path, JSON.stringify(doc, null, 2));
        await buildProject(project, { check: false });
        const after = JSON.parse(readFileSync(path, "utf8"));
        expect(after.inputs[1].contract.definition.artifact).toBe(other);
        expect(after.inputs[0].contract.definition.artifact).not.toBe(other);
    });

    it("rejects an empty artifact reference, naming the file", async () => {
        writeFileSync(
            join(root, "templates/Fixture/spend.json"),
            JSON.stringify({ inputs: [{ contract: { definition: { artifact: "" } } }] }),
        );
        await expect(buildProject(project, { check: false })).rejects.toThrow(
            /templates\/Fixture\/spend\.json/,
        );
    });
});

describe("arkade build", () => {
    it("prints each compiler warning with its position and code", async () => {
        writeFileSync(
            join(root, "contracts/Raw.ark"),
            `pragma arkade ^0.2.0;

contract Raw(pubkey owner) {
  function exit(signature ownerSig) tapscript {
    require(older(144));
    require(checkSig(ownerSig, owner));
  }
}
`,
        );
        vi.spyOn(process, "cwd").mockReturnValue(root);
        const err: string[] = [];
        const io = { out() {}, err: (s: string) => void err.push(s), prompt: async () => "" };
        await build.run([], { network: "regtest", yes: false }, io);
        expect(err).toEqual([
            "contracts/Raw.ark:4:12: warning timelock-without-unit tapscript 'exit': older(144) is a raw BIP68 sequence; write blocks(n) or seconds(n) to state its unit",
        ]);
        vi.restoreAllMocks();
    });
});
