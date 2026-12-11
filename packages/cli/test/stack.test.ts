import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { UserError } from "../src/cli";
import { BASE_SERVICES, fund, mine, STACK_PORTS, type Stack, up } from "../src/stack/compose";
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

    it("lets `arkade deploy` register with the executor on its public port", () => {
        expect(compose.services.executor.environment.EXECUTOR_PUBLIC_REGISTRY).toBe("true");
    });

    it("writes both timelock profiles and the mock pools", () => {
        const env = (f: string) => readFileSync(join(stackDir, f), "utf8");
        expect(env(".env.regtest")).toContain("ARKD_VTXO_TREE_EXPIRY=511");
        expect(env(".env.regtest")).toContain("ARKD_UNILATERAL_EXIT_DELAY=20");
        expect(env(".env.regtest")).toContain("AUTOMINE_INTERVAL=0");
        expect(env(".env.regtest.executor")).toContain("ARKD_VTXO_TREE_EXPIRY=1024");
        expect(env(".env.regtest.executor")).toContain(
            "EXECUTOR_IMAGE=ghcr.io/arkade-os/executor:v0.0.7-rc.1",
        );
        expect(existsSync(join(stackDir, "mock-pools", "pools-v2.json"))).toBe(true);
    });
});

const EXEC = `docker compose -p arkade -f ${join(stackDir, "docker-compose.yml")} --env-file ${join(stackDir, ".env.regtest")} exec -T`;
const BTC = `${EXEC} bitcoin bitcoin-cli -regtest -rpcuser=admin1 -rpcpassword=123`;

let calls: string[];
// Answers by the first key the command line contains; a function result throws.
function fake(answers: Record<string, string | (() => never)> = {}, executor = false): Stack {
    const exec: Exec = async (cmd, args) => {
        const line = [cmd, ...args].join(" ");
        calls.push(line);
        const hit = Object.entries(answers).find(([k]) => line.includes(k));
        if (typeof hit?.[1] === "function") {
            hit[1]();
            return { stdout: "" };
        }
        return { stdout: hit?.[1] ?? "" };
    };
    return { dir: stackDir, executor, exec };
}
const ps = (...rows: string[]) => ({ "docker ps": rows.join("\n") });

beforeEach(() => {
    calls = [];
});

describe("sync with the compose file", () => {
    it("guards exactly the published ports", () => {
        const ports = Object.values<any>(compose.services)
            .flatMap((s) => s.ports ?? [])
            .map((p: string) => Number(/:-?(\d+)\}?:/.exec(p)?.[1] ?? p.split(":")[0]));
        expect([...STACK_PORTS].sort()).toEqual(ports.sort());
    });

    it("names no container, so none can collide with another stack's", () => {
        for (const svc of Object.values<any>(compose.services)) {
            expect(svc.container_name).toBeUndefined();
        }
        for (const name of BASE_SERVICES) expect(compose.services[name]).toBeDefined();
    });
});

describe("mine and fund", () => {
    it("mines through compose exec on the project's bitcoin service", async () => {
        await mine(fake(), 3);
        expect(calls).toEqual([`${BTC} -generate 3`]);
    });

    it("reports a stopped stack as not up", async () => {
        const s = fake({
            [EXEC]: () => {
                throw new Error('service "bitcoin" is not running');
            },
        });
        await expect(mine(s, 1)).rejects.toThrow(/arkade stack is not up/);
        await expect(fund(s, "tark1qq", 1n)).rejects.toThrow(/arkade stack is not up/);
    });

    it("sends on-chain with sendtoaddress in BTC", async () => {
        const txid = await fund(
            fake({ [`${BTC} sendtoaddress`]: "abc123\n" }),
            "bcrt1qxyz",
            50_000n,
        );
        expect(calls).toContain(`${BTC} sendtoaddress bcrt1qxyz 0.0005`);
        expect(calls).toContain(`${BTC} -generate 1`);
        expect(txid).toBe("abc123");
    });

    it("sends off-chain with the ark client inside arkd", async () => {
        await fund(fake(), "tark1qq", 50_000n);
        expect(calls).toEqual([
            `${EXEC} arkd ark send --to tark1qq --amount 50000 --password secret`,
        ]);
    });
});

describe("fund off-chain", () => {
    it("explains an exhausted faucet instead of a raw CLI error", async () => {
        const s = fake({
            " ark send": () => {
                throw new Error("error: not enough funds to cover amount 1");
            },
        });
        await expect(fund(s, "tark1qq", 1n)).rejects.toThrow(/node reset/);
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

    it("ignores unrelated containers and the stack's own", async () => {
        const boom = () => {
            throw new Error("stop here");
        };
        const s = fake({
            ...ps("nbxplorer|introspector|0.0.0.0:5433->5432/tcp"),
            "docker compose": boom,
        });
        await expect(up(s)).rejects.toThrow(/stop here/);
        expect(calls.some((c) => c.startsWith("docker compose"))).toBe(true);
    });

    it("resets when the volumes were made under the other profile", async () => {
        writeFileSync(join(process.env.ARKADE_HOME as string, "stack-profile"), "executor");
        const s = fake({
            "docker volume ls": "arkade_ark_datadir",
            " up -d": () => {
                throw new Error("stop here");
            },
        });
        await expect(up(s)).rejects.toThrow(/stop here/);
        const down = calls.findIndex((c) => c.includes(" down "));
        expect(calls[down]).toContain("--volumes");
        expect(down).toBeLessThan(calls.findIndex((c) => c.includes(" up -d")));
    });

    it("forgets the dev accounts' wallets when it starts a chain from no volumes", async () => {
        const home = process.env.ARKADE_HOME as string;
        mkdirSync(join(home, "accounts/dev/dev0"), { recursive: true });
        mkdirSync(join(home, "accounts/keystore-ish"), { recursive: true });
        const s = fake({
            "docker volume ls": "",
            " up -d": () => {
                throw new Error("stop here");
            },
        });
        await expect(up(s)).rejects.toThrow(/stop here/);
        expect(existsSync(join(home, "accounts/dev"))).toBe(false);
        expect(existsSync(join(home, "accounts/keystore-ish"))).toBe(true);
    });

    it("keeps the volumes under the same profile", async () => {
        writeFileSync(join(process.env.ARKADE_HOME as string, "stack-profile"), "default");
        const s = fake({
            "docker volume ls": "arkade_ark_datadir",
            " up -d": () => {
                throw new Error("stop here");
            },
        });
        await expect(up(s)).rejects.toThrow(/stop here/);
        expect(calls.some((c) => c.includes(" down "))).toBe(false);
    });
});
