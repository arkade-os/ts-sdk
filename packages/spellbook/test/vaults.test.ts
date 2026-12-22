import { compile } from "@arkade-os/compiler";
import { compile as compile3 } from "@arkade-os/compiler-0.3.0";
import { expect, it } from "vitest";
import { Vault } from "../src";
import claimVault from "./fixtures/claim-vault.ark";

it.each([
    ["0.2", compile],
    ["0.3", compile3],
])("compiles a claim vault on compiler %s", async (_, build) => {
    const { artifact, diagnostics } = await build({
        entry: "claim-vault.ark",
        files: { "claim-vault.ark": claimVault, ...Vault.files },
    });
    // Compiler 0.2 warns that no key signs either spend. Burning claims is what authorizes them.
    expect(diagnostics.filter((d) => d.code !== "unsigned-spend-path")).toEqual([]);
    expect(artifact?.functions.map((fn) => fn.name)).toEqual(["redeem", "close"]);
});
