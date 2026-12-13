import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Flags, Io } from "../src/cli";
import { SUITES, testCommand } from "../src/commands/test";
import { fund, mine } from "../src/index";
import { mine as mineStack } from "../src/stack/compose";

vi.mock("../src/stack/compose", async (original) => ({
    ...(await original<typeof import("../src/stack/compose")>()),
    mine: vi.fn(async () => {}),
}));

const flags: Flags = { network: "regtest", yes: false };
const io: Io = { out() {}, err() {}, prompt: async () => "" };

describe("arkade test", () => {
    let root: string;
    let calls: { cmd: string; args: string[]; env: NodeJS.ProcessEnv }[];
    let ups: boolean[];
    const spawn = async (cmd: string, args: string[], env: NodeJS.ProcessEnv) => {
        calls.push({ cmd, args, env });
        return 3;
    };
    const ensureUp = async (s: { executor: boolean }) => void ups.push(s.executor);

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), "arkade-test-"));
        writeFileSync(join(root, "arkade.config.ts"), "export default {};\n");
        mkdirSync(join(root, "node_modules", ".bin"), { recursive: true });
        const bin = join(root, "node_modules", ".bin", "vitest");
        writeFileSync(bin, "");
        chmodSync(bin, 0o755);
        vi.spyOn(process, "cwd").mockReturnValue(root);
        calls = [];
        ups = [];
    });
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
    });

    it("lets the tests it runs mine and fund the project's stack", async () => {
        vi.stubEnv("ARKADE_NETWORK", "regtest");
        await mine(2);
        expect(mineStack).toHaveBeenCalledWith(expect.objectContaining({ dir: root }), 2);
        vi.stubEnv("ARKADE_NETWORK", "");
        await expect(fund("tark1qq", 1n)).rejects.toThrow(/arkade test/);
    });

    it("runs the isolated suite without the stack", async () => {
        await testCommand([], flags, io, spawn, ensureUp);
        expect(calls[0]?.cmd).toBe(join(root, "node_modules", ".bin", "vitest"));
        expect(calls[0]?.args).toEqual(SUITES.isolated.args);
        expect(ups).toEqual([]);
    });

    it("brings the default stack up for --e2e and passes the network env", async () => {
        await testCommand(["--e2e"], flags, io, spawn, ensureUp);
        expect(ups).toEqual([false]);
        expect(calls[0]?.args).toEqual(SUITES.e2e.args);
        expect(calls[0]?.env).toMatchObject({
            ARKADE_NETWORK: "regtest",
            ARKADE_OPERATOR_URL: "http://localhost:7070",
            ARKADE_EXECUTOR_URL: "http://localhost:7280",
            ARKADE_ESPLORA_URL: "http://localhost:3000/api",
        });
    });

    it("runs the executor suite on the executor stack", async () => {
        await testCommand(["--e2e", "--executor"], flags, io, spawn, ensureUp);
        expect(ups).toEqual([true]);
        expect(calls[0]?.args).toEqual(SUITES.executor.args);
    });

    it("passes arguments after -- through untouched", async () => {
        await testCommand(["--", "-t", "foo", "--e2e"], flags, io, spawn, ensureUp);
        expect(calls[0]?.args).toEqual([...SUITES.isolated.args, "-t", "foo", "--e2e"]);
        expect(ups).toEqual([]);
    });

    it("says to install dependencies when vitest is missing", async () => {
        const missing = mkdtempSync(join(tmpdir(), "arkade-test-"));
        writeFileSync(join(missing, "arkade.config.ts"), "export default {};\n");
        vi.spyOn(process, "cwd").mockReturnValue(missing);
        await expect(testCommand(["--e2e"], flags, io, spawn, ensureUp)).rejects.toThrow(
            /run npm install/,
        );
        expect(ups).toEqual([]);
    });

    it("returns the child's exit code", async () => {
        expect(await testCommand([], flags, io, spawn, ensureUp)).toBe(3);
    });
});
