import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { compile as compileSource } from "@arkade-os/compiler";
import { compile } from "@arkade-os/sdk/compiler";
import { describe, expect, it } from "vitest";
import priceFloor from "./fixtures/price-floor.ark";
import quicknetRelease from "./fixtures/quicknet.ark";
import {
    BeaconBatch,
    BeaconMember,
    BeaconOrder,
    DIA,
    ElasticBank,
    ElasticLiquidity,
    ElasticPartialBank,
    ElasticPartialLiquidity,
    Evmnet,
    OCR2,
    Quicknet,
    TokenVault,
    Vault,
} from "../src";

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
                const warnings = diagnostics.map((d) => [d.severity, d.code, d.file]);
                const count = ["beacon_member.ark", "beacon_order.ark"].includes(f) ? 3 : 0;
                expect(warnings).toEqual(
                    Array(count).fill([
                        "warning",
                        "unsigned-spend-path",
                        `@arkade-os/spellbook/contracts/${f}`,
                    ]),
                );
                const committed = JSON.parse(
                    readFileSync(
                        new URL(`../contracts/${f.replace(/\.ark$/, ".json")}`, import.meta.url),
                        "utf8",
                    ),
                );
                expect(artifact).toBeDefined();
                expect({ ...artifact, updatedAt: undefined }).toEqual(committed);
            }
        },
    );

    it("puts every .ark file in the book", () => {
        const onDisk = ["lib", "contracts"].flatMap((dir) =>
            arkFiles(dir).map((f) => `@arkade-os/spellbook/${dir}/${f}`),
        );
        expect(Object.keys(DIA.files).sort()).toEqual(onDisk.sort());
    });

    it("loads every spell with its imported sources", () => {
        for (const spell of [
            DIA,
            OCR2,
            Vault,
            BeaconMember,
            BeaconOrder,
            Quicknet,
            Evmnet,
            TokenVault,
            ElasticBank,
            ElasticLiquidity,
            ElasticPartialBank,
            ElasticPartialLiquidity,
            BeaconBatch,
        ]) {
            expect(spell.files).toBe(DIA.files);
            expect(spell.files[spell.path]).toContain("pragma arkade");
        }
    });

    it("pins the Arkade 0.3 treasury and its relative liquidity import", () => {
        expect(ElasticBank.path).toBe("@arkade-os/spellbook/lib/beacon_elastic_bank.ark");
        expect(ElasticLiquidity.path).toBe("@arkade-os/spellbook/lib/beacon_elastic_liquidity.ark");
        const digest = (path: string) =>
            createHash("sha256").update(ElasticBank.files[path]).digest("hex");
        expect(digest(ElasticBank.path)).toBe(
            "6b850956f4afba56813c9c827e79158345281057c4a2487d27f3bc788ba829fa",
        );
        expect(digest(ElasticLiquidity.path)).toBe(
            "36f7901c572b30a2b03348358a9e2dd11fbc4ae4af57db9c9a1948918f819ecd",
        );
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
