import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { UserError } from "../src/cli";
import { fund, mine, STACK_CONTAINERS, STACK_PORTS, type Stack, up } from "../src/stack/compose";
import type { Exec } from "../src/stack/exec";

const stackDir = join(dirname(fileURLToPath(import.meta.url)), "..", "starters", "stack");
const compose = parse(readFileSync(join(stackDir, "docker-compose.yml"), "utf8"));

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
        const env = (f: string) => readFileSync(join(stackDir, f), "utf8");
        expect(env(".env.regtest")).toContain("ARKD_VTXO_TREE_EXPIRY=20");
        expect(env(".env.regtest")).toContain("AUTOMINE_INTERVAL=0");
        expect(env(".env.regtest.executor")).toContain("ARKD_VTXO_TREE_EXPIRY=1024");
        expect(env(".env.regtest.executor")).toContain(
            "EXECUTOR_IMAGE=ghcr.io/arkade-os/executor:v0.0.7-rc.1",
        );
        expect(existsSync(join(stackDir, "mock-pools", "pools-v2.json"))).toBe(true);
    });
});

const BTC = "docker exec bitcoin bitcoin-cli -regtest -rpcuser=admin1 -rpcpassword=123";
const INSPECT = "docker inspect";

let calls: string[];
// Answers by the first key the command line contains; a function result throws.
function fake(answers: Record<string, string | (() => never)> = {}, executor = false): Stack {
    const exec: Exec = async (cmd, args) => {
        const line = [cmd, ...args].join(" ");
        calls.push(line);
        const hit = Object.entries(answers).find(([k]) => line.includes(k));
        if (typeof hit?.[1] === "function") hit[1]();
        return { stdout: (hit?.[1] as string | undefined) ?? "" };
    };
    return { dir: stackDir, executor, exec };
}
const ps = (...rows: string[]) => ({ "docker ps": rows.join("\n") });

beforeEach(() => {
    calls = [];
});

describe("sync with the compose file", () => {
    it("guards exactly the published ports and container names", () => {
        const ports = Object.values<any>(compose.services)
            .flatMap((s) => s.ports ?? [])
            .map((p: string) => Number(/:-?(\d+)\}?:/.exec(p)?.[1] ?? p.split(":")[0]));
        expect([...STACK_PORTS].sort()).toEqual(ports.sort());
        const names = Object.values<any>(compose.services).map((s) => s.container_name);
        expect([...STACK_CONTAINERS].sort()).toEqual(names.sort());
    });
});

describe("mine and fund", () => {
    it("mines on the arkade stack's bitcoin container, after confirming it is ours", async () => {
        await mine(fake({ [INSPECT]: "arkade" }), 3);
        expect(calls[0]).toContain(INSPECT);
        expect(calls[0]).toContain("bitcoin");
        expect(calls[1]).toBe(`${BTC} -generate 3`);
    });

    it("refuses a container of another compose project", async () => {
        await expect(mine(fake({ [INSPECT]: "nigiri" }), 1)).rejects.toThrow(
            /arkade stack is not up/,
        );
        expect(calls).toHaveLength(1);
    });

    it("treats a missing container as the stack being down", async () => {
        const s = fake({
            [INSPECT]: () => {
                throw new Error("No such object");
            },
        });
        await expect(mine(s, 1)).rejects.toThrow(/arkade stack is not up/);
    });

    it("sends on-chain with sendtoaddress in BTC", async () => {
        const txid = await fund(
            fake({ [INSPECT]: "arkade", [`${BTC} sendtoaddress`]: "abc123\n" }),
            "bcrt1qxyz",
            50_000n,
        );
        expect(calls).toContain(`${BTC} sendtoaddress bcrt1qxyz 0.0005`);
        expect(calls).toContain(`${BTC} -generate 1`);
        expect(txid).toBe("abc123");
    });

    it("sends off-chain with the ark client inside arkd", async () => {
        await fund(fake({ [INSPECT]: "arkade" }), "tark1qq", 50_000n);
        expect(calls[0]).toContain(INSPECT);
        expect(calls[0]).toContain("arkd");
        expect(calls[1]).toBe(
            "docker exec arkd ark send --to tark1qq --amount 50000 --password secret",
        );
    });
});

describe("up", () => {
    beforeEach(() => {
        process.env.ARKADE_HOME = mkdtempSync(join(tmpdir(), "arkade-home-"));
    });

    it("asks for Docker when it is missing", async () => {
        const s = fake({
            docker: () => {
                throw Object.assign(new Error("spawn docker ENOENT"), { code: "ENOENT" });
            },
        });
        await expect(up(s)).rejects.toThrow(UserError);
        await expect(up(s)).rejects.toThrow(/Docker is required/);
    });

    it("refuses when arkade-regtest holds the ports", async () => {
        const s = fake(ps("bitcoin|arkade-regtest|0.0.0.0:18443-18444->18443-18444/tcp"));
        await expect(up(s)).rejects.toThrow(/ports are taken by the arkade-regtest stack/);
    });

    it("names whichever other project holds a port, ranges included", async () => {
        const s = fake(
            ps("chopsticks|nigiri|0.0.0.0:3000->3000/tcp, [::]:3000->3000/tcp", "other|x|"),
        );
        await expect(up(s)).rejects.toThrow(/ports are taken by the nigiri stack/);
        const ranged = fake(ps("node|nigiri|0.0.0.0:18440-18450->18440-18450/tcp"));
        await expect(up(ranged)).rejects.toThrow(/ports are taken by the nigiri stack/);
    });

    it("refuses a container name the stack needs even without a port", async () => {
        await expect(up(fake(ps("redis|introspector|")))).rejects.toThrow(
            /taken by the introspector stack/,
        );
    });

    it("ignores unrelated containers and the stack's own", async () => {
        const boom = () => {
            throw new Error("stop here");
        };
        const s = fake({
            ...ps("nbxplorer-x|introspector|0.0.0.0:5433->5432/tcp"),
            "docker compose": boom,
        });
        await expect(up(s)).rejects.toThrow(/stop here/);
        expect(calls.some((c) => c.startsWith("docker compose"))).toBe(true);
    });

    it("resets before switching profile", async () => {
        const s = fake({
            ...ps("arkd|arkade|0.0.0.0:7070->7070/tcp", "executor|arkade|"),
            " up -d": () => {
                throw new Error("stop here");
            },
        });
        await expect(up(s)).rejects.toThrow(/stop here/);
        const down = calls.findIndex((c) => c.includes(" down "));
        expect(calls[down]).toContain("--volumes");
        expect(down).toBeLessThan(calls.findIndex((c) => c.includes(" up -d")));
    });
});
