import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { arkadeHome } from "../accounts/keystore";
import { UserError } from "../cli";
import {
    ARKD_PASSWORD,
    arkCli,
    bitcoinCli,
    compose,
    docker,
    inStack,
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

// Mirror of the compose file's published host ports, so `up` can tell which other Docker stack
// is in the way. The tests keep it in step with the generated file.
export const STACK_PORTS = [
    18443, 18444, 28332, 28333, 32838, 39372, 50001, 50003, 8123, 8999, 3000, 6060, 7070, 7071,
    7073, 7280, 7281,
];
export const BASE_SERVICES = [
    "bitcoin",
    "bitcoin-miner",
    "postgres",
    "nbxplorer",
    "fulcrum",
    "mempool_mock_pools",
    "mempool_mariadb",
    "mempool_api",
    "mempool_web",
];

interface Running {
    service: string;
    project: string;
    ports: number[];
}

async function running(s: Stack): Promise<Running[]> {
    const out = await docker(s, [
        "ps",
        "--format",
        '{{.Label "com.docker.compose.service"}}|{{.Label "com.docker.compose.project"}}|{{.Ports}}',
    ]);
    return out
        .split("\n")
        .filter(Boolean)
        .map((row) => {
            const [service = "", project = "", ports = ""] = row.split("|");
            const published = [
                ...ports.matchAll(/(?:\d+\.\d+\.\d+\.\d+|\[::\]):(\d+)(?:-(\d+))?->/g),
            ].flatMap(([, lo, hi]) =>
                Array.from({ length: Number(hi ?? lo) - Number(lo) + 1 }, (_, i) => Number(lo) + i),
            );
            return { service, project, ports: published };
        });
}

function assertNoConflict(rows: Running[]) {
    const owners = new Set(
        rows
            .filter((r) => r.project !== PROJECT && r.ports.some((p) => STACK_PORTS.includes(p)))
            .map((r) => r.project || "non-compose"),
    );
    if (owners.size) {
        const who = [...owners].map((o) => `the ${o} stack`).join(" and ");
        throw new UserError(`ports are taken by ${who}: stop it before \`arkade node up\``);
    }
}

// Which profile the volumes were made under; a project is one machine-wide stack, so one marker.
const marker = () => join(arkadeHome(), "stack-profile");
const profileOf = (s: Stack) => (s.executor ? "executor" : "default");

const devAccounts = () => join(arkadeHome(), "accounts", "dev");

// Volumes hold arkd's wallet, and the dev wallets' local state belongs to that chain.
async function wipe(s: Stack) {
    await compose(s, ["down", "--remove-orphans", "--volumes"], true);
    rmSync(devAccounts(), { recursive: true, force: true });
    rmSync(marker(), { force: true });
}

export async function up(s: Stack): Promise<void> {
    const log = s.log ?? (() => {});
    assertNoConflict(await running(s));
    const volumes = await docker(s, [
        "volume",
        "ls",
        "-q",
        "--filter",
        `label=com.docker.compose.project=${PROJECT}`,
    ]);
    const previous = (() => {
        try {
            return readFileSync(marker(), "utf8");
        } catch {
            return undefined;
        }
    })();
    // arkd's timelock type differs between the profiles
    if (volumes.trim() && previous !== profileOf(s)) {
        log("switching profile: resetting the stack");
        await wipe(s);
    }
    // A new chain: the dev wallets' local state belongs to one whose volumes are gone.
    if (!volumes.trim()) rmSync(devAccounts(), { recursive: true, force: true });
    log("starting the stack");
    mkdirSync(arkadeHome(), { recursive: true });
    writeFileSync(marker(), profileOf(s));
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
    await inStack(() => bitcoinCli(s, ["-generate", String(n)]));
}

const btc = (sats: bigint) => {
    const frac = (sats % 100_000_000n).toString().padStart(8, "0").replace(/0+$/, "");
    return `${sats / 100_000_000n}${frac && `.${frac}`}`;
};

/** `tark1…`/`ark1…` goes off-chain from the arkd container's ark client, anything else on-chain. */
export async function fund(s: Stack, address: string, sats: bigint): Promise<string> {
    if (sats <= 0n) throw new UserError("amount must be positive");
    if (/^t?ark1/.test(address)) {
        try {
            return (
                await inStack(() =>
                    arkCli(s, [
                        "send",
                        "--to",
                        address,
                        "--amount",
                        String(sats),
                        "--password",
                        ARKD_PASSWORD,
                    ]),
                )
            ).trim();
        } catch (e) {
            // ponytail: the faucet's coins lapse a few minutes after `up` and cannot be settled again, so
            // the only renewal is a reset; a fresh faucet per call is the upgrade.
            if (!/not enough funds/.test((e as Error).message)) throw e;
            throw new UserError(
                "the faucet has no spendable coins left (its coins expire a few minutes after `up`): run `arkade node reset`",
            );
        }
    }
    const txid = (await inStack(() => bitcoinCli(s, ["sendtoaddress", address, btc(sats)]))).trim();
    await bitcoinCli(s, ["-generate", "1"]);
    return txid;
}

/** Running with this profile and answering; the other profile counts as down, `up` resets it. */
export async function isUp(s: Stack): Promise<boolean> {
    const names = (await running(s)).filter((r) => r.project === PROJECT).map((r) => r.service);
    if (!names.includes("arkd") || !names.includes("bitcoin")) return false;
    if (names.includes("executor") !== s.executor) return false;
    return waitFor(() => httpOk(`${ARKD_URL}/v1/info`), 1, 0);
}

export async function ensureUp(s: Stack): Promise<void> {
    if (!(await isUp(s))) await up(s);
}
