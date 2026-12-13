import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { vmIt } from "../../../sdk/test/helpers/vm";
import { linkWorkspace } from "../workspace";

const BIN = fileURLToPath(new URL("../../dist/bin.js", import.meta.url));
const ESPLORA = "http://localhost:3000/api";
// The counter's owner, apart from the escrow's dev0 and dev2.
const OWNER = ["--account", "dev:dev3"];
// BIP 341's unspendable key: the exit only needs a standard output to pay.
const DESTINATION = "512050929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0";

const tmp = mkdtempSync(join(tmpdir(), "arkade-lifecycle-"));
// Accounts and the stack's profile marker live here, not in ~/.arkade, so `node up` starts a new
// chain; no other ARKADE_* variable of the developer's shell picks a network, operator or key.
const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("ARKADE_"))),
    ARKADE_HOME: join(tmp, "home"),
};
const project = (kind: string) => join(tmp, kind, "demo");

/** Runs the built `arkade` in `cwd` and returns what it printed. */
async function arkade(cwd: string, ...args: string[]): Promise<string> {
    try {
        const run = promisify(execFile);
        return (await run(process.execPath, [BIN, ...args], { cwd, env, maxBuffer: 1 << 26 }))
            .stdout;
    } catch (e) {
        const { stdout, stderr } = e as { stdout?: string; stderr?: string };
        throw new Error(`arkade ${args.join(" ")}:\n${stdout}\n${stderr}`);
    }
}

let up = false;
let failed = false;
afterEach(({ task }) => {
    if (task.result?.state === "fail") failed = true;
});
afterAll(async () => {
    // A failed run leaves the stack up for its logs: `docker compose -p arkade logs`.
    if (up && !failed) {
        await arkade(project("stateful"), "node", "down");
        // The chain's dev wallets were this run's ARKADE_HOME: the next `node up` starts anew.
        await promisify(execFile)("docker", ["compose", "-p", "arkade", "down", "--volumes"]);
    }
    rmSync(tmp, { recursive: true, force: true });
}, 120_000);

describe.sequential("arkade, from init to an exit on chain", () => {
    for (const kind of ["lib", "stateless", "stateful"]) {
        it(`makes a ${kind} project that builds and passes its tests`, {
            timeout: 600_000,
        }, async () => {
            mkdirSync(join(tmp, kind));
            await arkade(join(tmp, kind), "init", "demo", "--kind", kind);
            linkWorkspace(project(kind));
            await arkade(project(kind), "build", "--check");
            await arkade(project(kind), "test");
        });
    }

    it("brings the local stack up", { timeout: 900_000 }, async () => {
        up = true;
        await arkade(project("stateless"), "node", "up");
    });

    it("releases an escrow to the seller once both parties sign", {
        timeout: 300_000,
    }, async () => {
        const app = project("stateless");
        await arkade(app, "deploy");
        await arkade(app, "call", "Escrow", "release", "--sign-only", "-o", "spend.json");
        await arkade(app, "sign", "spend.json", "--account", "dev:dev2");
        const txid = /submitted Escrow\.release: ([0-9a-f]{64})/.exec(
            await arkade(app, "submit", "spend.json"),
        )?.[1];
        expect(txid).toBeDefined();
        expect(await arkade(app, "inspect", "Escrow")).toContain(
            `live coin  none, spent by ${txid}`,
        );
    });

    it("deploys a counter", { timeout: 300_000 }, async () => {
        const app = project("stateful");
        // As the Counter's own e2e does: a coin of a batch of its own funds the counter, so the
        // unroll takes none of the faucet's off-chain sends along.
        writeFileSync(
            join(app, "settle.ts"),
            'import { account } from "@arkade-os/cli";\nawait (await account()).wallet.settle();\n',
        );
        await arkade(app, "run", "settle.ts", ...OWNER);
        await arkade(app, "deploy", ...OWNER);
    });

    vmIt(
        "counts an increment of the counter",
        async () => {
            const app = project("stateful");
            await arkade(app, "call", "Counter", "increment", ...OWNER);
            expect(await arkade(app, "inspect", "Counter")).toContain("packet 2: 0100000000000000");
        },
        120_000,
    );

    it("unrolls the counter and pays its owner's exit on chain", { timeout: 600_000 }, async () => {
        const app = project("stateful");
        // Each unroll step waits for a block.
        let unrolled = false;
        const unrolling = arkade(app, "unroll", "Counter", ...OWNER).finally(
            () => (unrolled = true),
        );
        unrolling.catch(() => {});
        while (!unrolled) {
            await arkade(app, "node", "mine", "1");
            await new Promise((r) => setTimeout(r, 1_000));
        }
        expect(await unrolling).toMatch(/DONE [0-9a-f]{64}/);

        const exit = () =>
            arkade(
                app,
                "call",
                "Counter",
                "unilateral_exit",
                ...OWNER,
                "--var",
                `destination=${DESTINATION}`,
                "--var",
                "max_fee=1000",
            );
        const early = await exit().then(
            () => "",
            (e: Error) => e.message,
        );
        const left = /(\d+) more blocks? until unilateralExit's delay/.exec(early)?.[1];
        expect(left, early).toBeDefined();
        await arkade(app, "node", "mine", left as string);
        const txid = /submitted Counter\.unilateral_exit: ([0-9a-f]{64})/.exec(await exit())?.[1];
        expect(txid).toBeDefined();
        await arkade(app, "node", "mine", "1");
        await vi.waitFor(
            async () => {
                const tx = (await (await fetch(`${ESPLORA}/tx/${txid}`)).json()) as {
                    status: { confirmed: boolean };
                    vout: { scriptpubkey: string }[];
                };
                expect(tx.status.confirmed).toBe(true);
                expect(tx.vout[0].scriptpubkey).toBe(DESTINATION);
            },
            { timeout: 30_000, interval: 500 },
        );
    });
});
