import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { UserError } from "../src/cli";
import { BUILTIN_NETWORKS, findProjectRoot, loadProject, networkConfig } from "../src/project";

const fixture = fileURLToPath(new URL("./fixtures/project", import.meta.url));

describe("project", () => {
    it("finds the root from a subdirectory", () => {
        expect(findProjectRoot(`${fixture}/contracts`)).toBe(fixture);
    });

    it("refuses to run outside a project", () => {
        expect(() => findProjectRoot(tmpdir())).toThrow(UserError);
        expect(() => findProjectRoot(tmpdir())).toThrow(
            /not inside an arkade project \(no arkade\.config\.ts found from /,
        );
    });

    it("loads name, kind and config", async () => {
        const p = await loadProject(fixture);
        expect(p).toMatchObject({ root: fixture, name: "fixture-project", kind: "app" });
        expect(networkConfig(p, "regtest").operatorUrl).toBe("http://example.test:7070");
    });

    it("falls back to built-in networks and names the missing key otherwise", async () => {
        const p = await loadProject(fixture);
        expect(networkConfig(p, "bitcoin").operatorUrl).toBe(BUILTIN_NETWORKS.bitcoin?.operatorUrl);
        expect(() => networkConfig(p, "mutinynet")).toThrow(/networks\.mutinynet\.operatorUrl/);
    });
});
