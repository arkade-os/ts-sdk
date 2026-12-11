import { readdirSync, readFileSync } from "node:fs";
import { compile } from "@arkade-os/sdk/compiler";
import { describe, expect, it } from "vitest";
import { files } from "../src/index.ts";

const fixtures = new URL("./fixtures/", import.meta.url);
const arkIn = (dir: URL) => readdirSync(dir).filter((f) => f.endsWith(".ark"));

describe("library", () => {
    it("exports every lib/*.ark file", () => {
        expect(Object.keys(files).sort()).toEqual(
            arkIn(new URL("../lib/", import.meta.url))
                .map((f) => `{{name}}/lib/${f}`)
                .sort(),
        );
    });

    // Compiled from the exported files, as a contract that imports the library compiles it.
    it.each(arkIn(fixtures))("%s matches its committed artifact", async (file) => {
        const entry = `test/fixtures/${file}`;
        const source = readFileSync(new URL(file, fixtures), "utf8");
        const { artifact, diagnostics } = await compile(
            { entry, files: { [entry]: source, ...files } },
            { singleOperatorKey: true, debug: false },
        );
        expect(diagnostics).toEqual([]);
        const committed = JSON.parse(
            readFileSync(new URL(`artifacts/${file.replace(/\.ark$/, ".json")}`, fixtures), "utf8"),
        );
        expect(artifact.codeHash).toBe(committed.codeHash);
    });
});
