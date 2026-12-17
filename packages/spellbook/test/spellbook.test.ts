import { readdirSync, readFileSync } from "node:fs";
import { compile as compileSource } from "@arkade-os/compiler";
import { compile } from "@arkade-os/sdk/compiler";
import { describe, expect, it } from "vitest";
import priceFloor from "./fixtures/price-floor.ark";
import quicknetRelease from "./fixtures/quicknet.ark";
import { DIA, Quicknet } from "../src";

const arkFiles = (dir: string) =>
    readdirSync(new URL(`../${dir}/`, import.meta.url)).filter((f) => f.endsWith(".ark"));

describe("spellbook", () => {
    it.skipIf(arkFiles("contracts").length === 0)(
        "ships contract artifacts that match their source",
        async () => {
            for (const f of arkFiles("contracts")) {
                const { artifact, diagnostics } = await compileSource(
                    { entry: `@arkade-os/spellbook/contracts/${f}`, files: DIA.files },
                    { debug: false },
                );
                expect(diagnostics).toEqual([]);
                const committed = JSON.parse(
                    readFileSync(
                        new URL(`../contracts/${f.replace(/\.ark$/, ".json")}`, import.meta.url),
                        "utf8",
                    ),
                );
                expect(artifact?.codeHash).toBe(committed.codeHash);
            }
        },
    );

    it("puts every .ark file in the book", () => {
        const onDisk = ["lib", "contracts"].flatMap((dir) =>
            arkFiles(dir).map((f) => `@arkade-os/spellbook/${dir}/${f}`),
        );
        expect(Object.keys(DIA.files).sort()).toEqual(onDisk.sort());
    });

    it("compiles an independent Quicknet consumer with one operator key", async () => {
        const entry = "contracts/release.ark";
        const { program, diagnostics } = await compile(
            { entry, files: { [entry]: quicknetRelease, ...Quicknet.files } },
            { singleOperatorKey: true },
        );
        expect(diagnostics).toEqual([]);
        expect(program.functions.release).toBeDefined();
    });

    it("compiles a contract that verifies DIA intents", async () => {
        const { program, diagnostics } = await compile(
            {
                entry: "contracts/price-floor.ark",
                files: { "contracts/price-floor.ark": priceFloor, ...DIA.files },
            },
            { singleOperatorKey: false },
        );
        expect(diagnostics).toEqual([]);
        expect(Object.keys(program.functions)).toEqual(expect.arrayContaining(["spend", "exit"]));
    });
});
