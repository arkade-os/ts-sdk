import { readdirSync, readFileSync } from "node:fs";
import { compile as compileSource } from "@arkade-os/compiler";
import { compile } from "@arkade-os/sdk/compiler";
import { describe, expect, it } from "vitest";
import priceFloor from "./fixtures/price-floor.ark";
import { DIA, Evmnet, OCR2, Quicknet, Renewable, Vault, VaultControl } from "../src";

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
        expect(
            [DIA, OCR2, Renewable, Quicknet, Evmnet, VaultControl, Vault].map(
                (spell) => spell.path,
            ),
        ).toEqual([
            "@arkade-os/spellbook/lib/oracles/dia.ark",
            "@arkade-os/spellbook/lib/oracles/ocr2.ark",
            "@arkade-os/spellbook/lib/lifecycle/renewable.ark",
            "@arkade-os/spellbook/lib/randomness/quicknet.ark",
            "@arkade-os/spellbook/lib/randomness/evmnet.ark",
            "@arkade-os/spellbook/lib/vaults/vault_control.ark",
            "@arkade-os/spellbook/lib/vaults/vault.ark",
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

    describe("Renewable", () => {
        const compileBox = (is: string, body: string) =>
            compileSource(
                {
                    entry: "box.ark",
                    files: {
                        "box.ark": `pragma arkade ^0.3.0;
import { Renewable } from "${Renewable.path}";
contract Box(pubkey owner, int exit_delay, int renewal_window)${is} {
  ${body}
  function exit(signature ownerSig) tapscript {
    require(older(exit_delay));
    require(checkSig(ownerSig, owner));
  }
}`,
                        ...Renewable.files,
                    },
                },
                { debug: false },
            );
        const samePacket = "require(tx.packet(7) == tx.inputs[this.activeInputIndex].packet(7));";

        it.each([
            ["as is", "", ""],
            [
                "with checkRenewal overridden",
                `override private function checkRenewal() { ${samePacket} }`,
                samePacket,
            ],
        ])("compiles to the renew path written out by hand, %s", async (_, override, check) => {
            const inherited = await compileBox(" is Renewable(renewal_window)", override);
            const written = await compileBox(
                "",
                `function renew() {
    requireRenewal(renewal_window);
    ${check}
  }
  function renew(signature operatorSig) tapscript {
    require(checkSig(operatorSig, tweak(operator, renew)));
  }`,
            );
            expect(inherited.diagnostics).toEqual([]);
            expect(written.diagnostics).toEqual([]);
            expect(inherited.artifact?.codeHash).toBe(written.artifact?.codeHash);
        });

        it.each([
            ["covenant", `override function renew() { ${samePacket} }`],
            [
                "leaf",
                `override function renew(signature operatorSig) tapscript {
    require(after(blocks(900000)));
    require(checkSig(operatorSig, tweak(operator, renew)));
  }`,
            ],
        ])("refuses an override of renew's %s", async (_, override) => {
            const { artifact, diagnostics } = await compileBox(
                " is Renewable(renewal_window)",
                override,
            );
            expect(artifact).toBeNull();
            expect(diagnostics.map((d) => d.message)).toEqual([
                expect.stringContaining("'renew' in 'Renewable' is not virtual"),
            ]);
        });
    });
});
