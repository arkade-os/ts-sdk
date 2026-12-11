import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const stack = join(dirname(fileURLToPath(import.meta.url)), "..", "starters", "stack");
const compose = parse(readFileSync(join(stack, "docker-compose.yml"), "utf8"));

describe("generated stack", () => {
    it("keeps base minus lnd, the ark tier, and the executor profile", () => {
        expect(Object.keys(compose.services).sort()).toEqual(
            [
                "arkd",
                "arkd-signer",
                "arkd-wallet",
                "bitcoin",
                "bitcoin-miner",
                "emulator",
                "executor",
                "fulcrum",
                "mempool_api",
                "mempool_mariadb",
                "mempool_mock_pools",
                "mempool_web",
                "nbxplorer",
                "postgres",
                "redis",
            ].sort(),
        );
        expect(compose.name).toBe("arkade");
        expect(compose.services.lnd).toBeUndefined();
        expect(compose.volumes.lnd_datadir).toBeUndefined();
    });

    it("gates only the emulator and executor behind the executor profile", () => {
        for (const [name, svc] of Object.entries<any>(compose.services)) {
            expect(svc.profiles).toEqual(
                name === "emulator" || name === "executor" ? ["executor"] : undefined,
            );
        }
    });

    it("writes both timelock profiles and the mock pools", () => {
        const env = (f: string) => readFileSync(join(stack, f), "utf8");
        expect(env(".env.regtest")).toContain("ARKD_VTXO_TREE_EXPIRY=20");
        expect(env(".env.regtest")).toContain("AUTOMINE_INTERVAL=0");
        expect(env(".env.regtest.executor")).toContain("ARKD_VTXO_TREE_EXPIRY=1024");
        expect(env(".env.regtest.executor")).toContain(
            "EXECUTOR_IMAGE=ghcr.io/arkade-os/executor:v0.0.7-rc.1",
        );
        expect(existsSync(join(stack, "mock-pools", "pools-v2.json"))).toBe(true);
    });
});
