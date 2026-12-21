import { readdirSync, readFileSync } from "node:fs";
import { compile as compileSource } from "@arkade-os/compiler";
import { compile } from "@arkade-os/sdk/compiler";
import { describe, expect, it } from "vitest";
import priceFloor from "./fixtures/price-floor.ark";
import { DIA, OCR2, OracleBeacon, Renewable } from "../src";

const arkFiles = (dir: string) =>
    readdirSync(new URL(`../${dir}/`, import.meta.url), { recursive: true })
        .map((f) => f.toString().replaceAll("\\", "/"))
        .filter((f) => f.endsWith(".ark"));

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
        expect([DIA.path, OCR2.path, OracleBeacon.path, Renewable.path]).toEqual([
            "@arkade-os/spellbook/lib/oracles/dia.ark",
            "@arkade-os/spellbook/lib/oracles/ocr2.ark",
            "@arkade-os/spellbook/lib/oracles/beacon.ark",
            "@arkade-os/spellbook/lib/lifecycle/renewable.ark",
        ]);
    });

    it("documents every spell in its topic folder's README", () => {
        const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
        const root = read("README.md");
        const topics = readdirSync(new URL("../lib/", import.meta.url), { withFileTypes: true })
            .filter((e) => e.isDirectory())
            .map((e) => e.name);
        for (const topic of topics) {
            expect(root, `root README links lib/${topic}/README.md`).toContain(
                `lib/${topic}/README.md`,
            );
            const readme = read(`lib/${topic}/README.md`);
            for (const f of arkFiles(`lib/${topic}`)) {
                expect(readme, `lib/${topic}/README.md names ${f}`).toContain(
                    `@arkade-os/spellbook/lib/${topic}/${f}`,
                );
            }
        }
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

    it("gives a contract extending Renewable the renew path written out by hand", async () => {
        const box = (head: string, renew: string) => `pragma arkade ^0.3.0;
${head}
contract Box(pubkey owner, int exit_delay, int renewal_window)${renew} {
  function exit(signature ownerSig) tapscript {
    require(older(exit_delay));
    require(checkSig(ownerSig, owner));
  }
}`;
        const inherited = await compileSource(
            {
                entry: "box.ark",
                files: {
                    "box.ark": box(
                        `import { Renewable } from "${Renewable.path}";`,
                        " is Renewable(renewal_window)",
                    ),
                    ...Renewable.files,
                },
            },
            { debug: false },
        );
        const written = await compileSource(
            {
                entry: "box.ark",
                files: {
                    "box.ark": box("", "").replace(
                        "{\n  function exit",
                        `{
  function renew() {
    requireRenewal(renewal_window);
  }
  function renew(signature operatorSig) tapscript {
    require(checkSig(operatorSig, tweak(operator, renew)));
  }
  function exit`,
                    ),
                },
            },
            { debug: false },
        );
        expect(inherited.diagnostics).toEqual([]);
        expect(written.diagnostics).toEqual([]);
        expect(inherited.artifact?.codeHash).toBe(written.artifact?.codeHash);
    });
});
