import { readdirSync } from "node:fs";
import { compile as compileSource } from "@arkade-os/compiler";
import { compile } from "@arkade-os/sdk/compiler";
import { describe, expect, it } from "vitest";
import payout from "./fixtures/payout.ark";
import relay from "./fixtures/relay.ark";
import { Forward, Outputs } from "../src";
import forwardJson from "../contracts/forward.json";
import { arkade } from "@arkade-os/sdk";

describe("spellbook", () => {
    it("ships contract artifacts that match their source", async () => {
        const { artifact, diagnostics } = await compileSource(
            { entry: Forward.path, files: Forward.files },
            { debug: false },
        );
        expect(diagnostics).toEqual([]);
        expect(artifact?.codeHash).toBe(Forward.artifact.codeHash);
        expect(Forward.files).toMatchObject(forwardJson.source.files);
    });

    it("puts every .ark file in the book", () => {
        const onDisk = ["lib", "contracts"].flatMap((dir) =>
            readdirSync(new URL(`../${dir}/`, import.meta.url))
                .filter((f) => f.endsWith(".ark"))
                .map((f) => `@arkade-os/spellbook/${dir}/${f}`),
        );
        expect(Object.keys(Outputs.files).sort()).toEqual(onDisk.sort());
    });

    it("resolves a library imported by package path from a nested folder", async () => {
        const { program, diagnostics } = await compile({
            entry: "contracts/payout.ark",
            files: { "contracts/payout.ark": payout, ...Outputs.files },
        });
        expect(diagnostics).toEqual([]);
        expect(Object.keys(program.functions)).toEqual(expect.arrayContaining(["pay", "exit"]));
    });

    it("links `new Forward` to the shipped artifact", async () => {
        const result = await compile({
            entry: "contracts/relay.ark",
            files: { "contracts/relay.ark": relay, ...Forward.files },
        });
        expect(result.diagnostics).toEqual([]);
        expect(result.contracts.map((c) => c.codeHash)).toEqual([Forward.artifact.codeHash]);
        expect(() =>
            arkade.programFromArtifact(result.artifact, { contracts: [Forward.artifact] }),
        ).not.toThrow();
    });
});
