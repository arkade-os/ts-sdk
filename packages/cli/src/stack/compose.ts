import { rmSync } from "node:fs";
import { join } from "node:path";
import { arkadeHome } from "../accounts/keystore";
import { UserError } from "../cli";
import {
    ARKD_PASSWORD,
    arkCli,
    bitcoinCli,
    docker,
    ensureOwned,
    PROJECT,
    type Stack,
} from "./exec";
import {
    ARKD_URL,
    httpOk,
    prefundDevAccounts,
    setupArkd,
    setupBitcoin,
    waitFor,
    waitHttp,
} from "./setup";

export type { Exec, Stack } from "./exec";

// Mirror of the compose file's published host ports and container names, so `up` can tell which
// other Docker stack is in the way. The tests keep it in step with the generated file.
export const STACK_PORTS = [
    18443, 18444, 28332, 28333, 32838, 39372, 50001, 50003, 8123, 8999, 3000, 6060, 7070, 7071,
    7073, 7280, 7281,
];
export const STACK_CONTAINERS = [
    "bitcoin",
    "bitcoin-miner",
    "postgres",
    "nbxplorer",
    "fulcrum",
    "mempool_mock_pools",
    "mempool_mariadb",
    "mempool_api",
    "mempool_web",
    "arkd-wallet",
    "arkd-signer",
    "redis",
    "arkd",
    "emulator",
    "executor",
];
const BASE_SERVICES = STACK_CONTAINERS.slice(0, 9);

const compose = (s: Stack, args: string[], executor = s.executor) =>
    docker(s, [
        "compose",
        "-p",
        PROJECT,
        "-f",
        join(s.dir, "docker-compose.yml"),
        "--env-file",
        join(s.dir, s.executor ? ".env.regtest.executor" : ".env.regtest"),
        ...(executor ? ["--profile", "executor"] : []),
        ...args,
    ]);

interface Running {
    name: string;
    project: string;
    ports: number[];
}

async function running(s: Stack): Promise<Running[]> {
    const out = await docker(s, [
        "ps",
        "--format",
        '{{.Names}}|{{.Label "com.docker.compose.project"}}|{{.Ports}}',
    ]);
    return out
        .split("\n")
        .filter(Boolean)
        .map((row) => {
            const [name = "", project = "", ports = ""] = row.split("|");
            const published = [
                ...ports.matchAll(/(?:\d+\.\d+\.\d+\.\d+|\[::\]):(\d+)(?:-(\d+))?->/g),
            ].flatMap(([, lo, hi]) =>
                Array.from({ length: Number(hi ?? lo) - Number(lo) + 1 }, (_, i) => Number(lo) + i),
            );
            return { name, project, ports: published };
        });
}

function assertNoConflict(rows: Running[]) {
    const owners = new Set(
        rows
            .filter(
                (r) =>
                    r.project !== PROJECT &&
                    (STACK_CONTAINERS.includes(r.name) ||
                        r.ports.some((p) => STACK_PORTS.includes(p))),
            )
            .map((r) => r.project || r.name),
    );
    if (owners.size) {
        const who = [...owners].map((o) => `the ${o} stack`).join(" and ");
        throw new UserError(`ports are taken by ${who}: stop it before \`arkade node up\``);
    }
}

// Volumes hold arkd's wallet, and the dev wallets' local state belongs to that chain.
async function wipe(s: Stack) {
    await compose(s, ["down", "--remove-orphans", "--volumes"], true);
    rmSync(join(arkadeHome(), "accounts", "dev"), { recursive: true, force: true });
}

export async function up(s: Stack): Promise<void> {
    const log = s.log ?? (() => {});
    const rows = await running(s);
    assertNoConflict(rows);
    const ours = rows.filter((r) => r.project === PROJECT);
    // arkd's timelock type differs between the profiles
    if (
        ours.some((r) => r.name === "arkd") &&
        ours.some((r) => r.name === "executor") !== s.executor
    ) {
        log("switching profile: resetting the stack");
        await wipe(s);
    }
    log("starting the stack");
    await compose(s, ["up", "-d", ...BASE_SERVICES]);
    await setupBitcoin(s);
    await compose(s, ["up", "-d"]);
    await setupArkd(s);
    if (s.executor) {
        await waitHttp("emulator", "http://localhost:7073/v1/info");
        await waitHttp("executor", "http://localhost:7280/v1/info");
    }
    await prefundDevAccounts(s);
    log("the stack is up");
}

export async function down(s: Stack): Promise<void> {
    await compose(s, ["down", "--remove-orphans"], true);
}

export async function reset(s: Stack): Promise<void> {
    await wipe(s);
    await up(s);
}

export async function mine(s: Stack, n: number): Promise<void> {
    await ensureOwned(s, "bitcoin");
    await bitcoinCli(s, ["-generate", String(n)]);
}

const btc = (sats: bigint) => {
    const frac = (sats % 100_000_000n).toString().padStart(8, "0").replace(/0+$/, "");
    return `${sats / 100_000_000n}${frac && `.${frac}`}`;
};

/** `tark1…`/`ark1…` goes off-chain from the arkd container's ark client, anything else on-chain. */
export async function fund(s: Stack, address: string, sats: bigint): Promise<string> {
    if (sats <= 0n) throw new UserError("amount must be positive");
    if (/^t?ark1/.test(address)) {
        await ensureOwned(s, "arkd");
        return (
            await arkCli(s, [
                "send",
                "--to",
                address,
                "--amount",
                String(sats),
                "--password",
                ARKD_PASSWORD,
            ])
        ).trim();
    }
    await ensureOwned(s, "bitcoin");
    const txid = (await bitcoinCli(s, ["sendtoaddress", address, btc(sats)])).trim();
    await bitcoinCli(s, ["-generate", "1"]);
    return txid;
}

/** Running with this profile and answering; the other profile counts as down, `up` resets it. */
export async function isUp(s: Stack): Promise<boolean> {
    const names = (await running(s)).filter((r) => r.project === PROJECT).map((r) => r.name);
    if (!names.includes("arkd") || !names.includes("bitcoin")) return false;
    if (names.includes("executor") !== s.executor) return false;
    return waitFor(() => httpOk(`${ARKD_URL}/v1/info`), 1, 0);
}

export async function ensureUp(s: Stack): Promise<void> {
    if (!(await isUp(s))) await up(s);
}
