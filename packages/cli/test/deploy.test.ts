import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
    type NetworkName,
    RestExecutorProvider,
    RestIndexerProvider,
    RestOperatorProvider,
    Wallet,
} from "@arkade-os/sdk";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildProject } from "../src/build";
import { type Io, run } from "../src/cli";
import { CONTEXT, createContext } from "../src/context";
import { account, deploy } from "../src/index";
import { loadProject } from "../src/project";

const SIGNER = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const INFO = {
    signerPubkey: SIGNER,
    forfeitPubkey: SIGNER,
    network: "regtest",
    unilateralExitDelay: 144n,
    boardingExitDelay: 604672n,
    dust: 330n,
    forfeitAddress: "bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080",
    checkpointTapscript:
        "039d0440b2752079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798ac",
    deprecatedSigners: [],
    digest: "d",
    fees: { intentFee: {}, txFeeRate: "0" },
    serviceStatus: {},
    sessionDuration: 3600n,
    utxoMaxAmount: -1n,
    utxoMinAmount: 0n,
    vtxoMaxAmount: -1n,
    vtxoMinAmount: 330n,
    version: "1",
};
const CONFIG = `export default { networks: {
    regtest: { operatorUrl: "http://operator.test" },
    mutinynet: { operatorUrl: "http://operator.test" },
} };`;

const ESCROW = `pragma arkade ^0.2.0;

contract Escrow(pubkey buyer, pubkey seller, int refundDelay) {
  function release(signature buyerSig, signature sellerSig, signature operatorSig) tapscript {
    require(checkMultisig([buyer, seller, operator], [buyerSig, sellerSig, operatorSig]));
  }

  function refund(signature buyerSig) tapscript {
    require(older(refundDelay));
    require(checkSig(buyerSig, buyer));
  }
}
`;
const BUYER = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const SELLER = "c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
const THIRD = "f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9";
const TXID = "ab".repeat(32);

const io: Io = { out() {}, err() {}, prompt: async () => "" };
const flags = (network: NetworkName = "regtest") => ({ network, yes: true });

function project(dirs: string[]): string {
    const root = mkdtempSync(join(tmpdir(), "arkade-deploy-"));
    writeFileSync(join(root, "arkade.config.ts"), CONFIG);
    for (const d of dirs) mkdirSync(join(root, d));
    return root;
}

let built: string;
beforeAll(async () => {
    built = project(["contracts"]);
    writeFileSync(join(built, "contracts/Escrow.ark"), ESCROW);
    await buildProject(await loadProject(built), { check: false });
});

let info: typeof INFO;
let walletCreate: ReturnType<typeof vi.spyOn>;
let send: ReturnType<typeof vi.fn>;
let dispose: ReturnType<typeof vi.fn>;
let finalizePending: ReturnType<typeof vi.fn>;
let getVtxos: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
    process.env.ARKADE_HOME = mkdtempSync(join(tmpdir(), "arkade-home-"));
    info = { ...INFO };
    vi.spyOn(RestOperatorProvider.prototype, "getInfo").mockImplementation(
        async () => info as never,
    );
    send = vi.fn(async () => TXID);
    dispose = vi.fn(async () => {});
    finalizePending = vi.fn(async () => ({ finalized: [], pending: [] }));
    walletCreate = vi.spyOn(Wallet, "create").mockImplementation(
        async () =>
            ({
                getNextSigningDescriptor: async () => `tr(${BUYER})`,
                finalizePendingTxs: finalizePending,
                send,
                dispose,
            }) as unknown as Wallet,
    );
    getVtxos = vi.spyOn(RestIndexerProvider.prototype, "getVtxos").mockResolvedValue({ vtxos: [] });
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    delete (globalThis as { [CONTEXT]?: unknown })[CONTEXT];
});

function copy(): string {
    const root = mkdtempSync(join(tmpdir(), "arkade-deploy-"));
    cpSync(built, root, { recursive: true });
    return root;
}

/** A copy of the built Escrow project, with its context set as `arkade run` sets it. */
async function start(network: NetworkName = "regtest", root = copy()) {
    const ctx = await createContext(flags(network), io, root);
    (globalThis as { [CONTEXT]?: unknown })[CONTEXT] = ctx;
    const record = () =>
        JSON.parse(readFileSync(join(root, `deployments/${network}/Escrow.json`), "utf8"));
    return { ctx, record, root };
}

const params = async (refundDelay = 144) => ({
    buyer: await (await account()).nextKey(),
    seller: `tr(${SELLER})`,
    refundDelay,
});

describe("createContext", () => {
    it("refuses a network mismatch", async () => {
        await expect(createContext(flags("mutinynet"), io, project(["contracts"]))).rejects.toThrow(
            /operator at http:\/\/operator\.test is on regtest, not mutinynet/,
        );
        expect(walletCreate).not.toHaveBeenCalled();
    });

    it("refuses a library project", async () => {
        await expect(createContext(flags(), io, project(["lib"]))).rejects.toThrow(
            /a library project has no deployments/,
        );
    });

    it("takes the template keys from the operator when there is no emulator", async () => {
        const ctx = await createContext(flags(), io, project(["contracts"]));
        expect(ctx.singleOperatorKey).toBe(true);
        expect(Buffer.from(ctx.keys.server).toString("hex")).toBe(SIGNER);
        expect(ctx.keys.emulator).toEqual(ctx.keys.server);
    });
});

describe("account", () => {
    it("opens only the regtest dev accounts in a test that arkade test runs", async () => {
        vi.spyOn(process, "cwd").mockReturnValue(copy());
        await expect(account("dev:dev1")).rejects.toThrow(/arkade test/);
        vi.stubEnv("ARKADE_NETWORK", "regtest");
        await expect(account("keystore:alice")).rejects.toThrow(/dev:dev0 to dev:dev9/);
        const dev1 = await account("dev:dev1");
        expect(dev1.id).toBe("dev:dev1");
        expect((await dev1.nextKey()).descriptor).toBe(`tr(${BUYER})`);
    });
});

describe("deploy", () => {
    it("funds the address and records the outpoint", async () => {
        const { record } = await start();
        const r = await deploy("Escrow", await params(), { fund: 10_000n });
        expect(send).toHaveBeenCalledOnce();
        expect(send.mock.calls[0][0]).toMatchObject({ address: r.address, amount: 10_000 });
        expect(record()).toEqual(r);
        expect(r).toMatchObject({
            format: "arkade-deployment/v1",
            network: "regtest",
            operator: { signerPubkey: SIGNER, emulatorPubkey: SIGNER },
            singleOperatorKey: true,
            artifact: { path: "artifacts/Escrow.json" },
            descriptors: { buyer: `tr(${BUYER})`, seller: `tr(${SELLER})` },
            variables: { buyer: `02${BUYER}`, seller: `02${SELLER}`, refundDelay: "9000" },
            funding: { status: "confirmed", amount: "10000", txid: TXID, vout: 0 },
        });
        expect(r.address).toMatch(/^tark1/);
    });

    it("writes the record before funding", async () => {
        const { record } = await start();
        send.mockRejectedValue(new Error("boom"));
        await expect(deploy("Escrow", await params(), { fund: 10_000n })).rejects.toThrow("boom");
        expect(record().funding).toEqual({ status: "pending", amount: "10000" });
    });

    it("resumes a pending deploy", async () => {
        const { record } = await start();
        send.mockRejectedValueOnce(new Error("boom"));
        await deploy("Escrow", await params(), { fund: 10_000n }).catch(() => {});
        getVtxos.mockResolvedValue({ vtxos: [{ txid: TXID, vout: 1, value: 10_000 }] });
        send.mockClear();
        const r = await deploy("Escrow", await params(), { fund: 10_000n });
        expect(send).not.toHaveBeenCalled();
        expect(getVtxos).toHaveBeenCalledWith({ scripts: [r.pkScript] });
        expect(record().funding).toEqual({
            status: "confirmed",
            amount: "10000",
            txid: TXID,
            vout: 1,
        });
    });

    it("refuses to resume a pending deploy to another address", async () => {
        await start();
        send.mockRejectedValueOnce(new Error("boom"));
        await deploy("Escrow", await params(), { fund: 10_000n }).catch(() => {});
        send.mockClear();
        await expect(deploy("Escrow", await params(145), { fund: 10_000n })).rejects.toThrow(
            /unfinished deploy to tark1\w+, which holds no coin; this run changes refundDelay\./,
        );
        expect(send).not.toHaveBeenCalled();
    });

    it("finalizes a send interrupted after submit before looking for the coin", async () => {
        const { record } = await start();
        send.mockRejectedValueOnce(new Error("crashed between submit and finalize"));
        await deploy("Escrow", await params(), { fund: 10_000n }).catch(() => {});
        finalizePending.mockImplementation(async () => {
            getVtxos.mockResolvedValue({ vtxos: [{ txid: TXID, vout: 0, value: 10_000 }] });
            return { finalized: [TXID], pending: [] };
        });
        await deploy("Escrow", await params(), { fund: 10_000n });
        expect(finalizePending).toHaveBeenCalledOnce();
        expect(send).toHaveBeenCalledOnce();
        expect(record().funding).toMatchObject({ status: "confirmed", txid: TXID, vout: 0 });
    });

    it("resumes a pending deploy under the key the HD account allocated for it", async () => {
        const { record } = await start();
        const allocated: string[] = [];
        walletCreate.mockImplementation(
            async () =>
                ({
                    getNextSigningDescriptor: async () => {
                        allocated.push(`tr(${[BUYER, THIRD][allocated.length]})`);
                        return allocated.at(-1);
                    },
                    signerForDescriptor: async (d: string) => {
                        if (!allocated.includes(d)) throw new Error("foreign descriptor");
                        return {};
                    },
                    finalizePendingTxs: finalizePending,
                    send,
                    dispose,
                }) as unknown as Wallet,
        );
        send.mockRejectedValueOnce(new Error("connection lost"));
        await deploy("Escrow", await params(), { fund: 10_000n }).catch(() => {});
        const pending = record();
        getVtxos.mockResolvedValue({ vtxos: [{ txid: TXID, vout: 0, value: 10_000 }] });
        const r = await deploy("Escrow", await params(), { fund: 10_000n });
        expect(allocated).toEqual([`tr(${BUYER})`, `tr(${THIRD})`]);
        expect(send).toHaveBeenCalledOnce();
        expect(r).toMatchObject({
            address: pending.address,
            descriptors: { buyer: `tr(${BUYER})` },
            funding: { status: "confirmed", txid: TXID, vout: 0 },
        });
    });

    it("refuses a pending deploy whose key the account does not hold", async () => {
        await start();
        send.mockRejectedValueOnce(new Error("boom"));
        await deploy("Escrow", await params(), { fund: 10_000n }).catch(() => {});
        send.mockClear();
        walletCreate.mockImplementation(
            async () =>
                ({
                    getNextSigningDescriptor: async () => `tr(${THIRD})`,
                    signerForDescriptor: async () => {
                        throw new Error("foreign descriptor");
                    },
                    send,
                    dispose,
                }) as unknown as Wallet,
        );
        const buyer = await (await account("dev:dev1")).nextKey();
        await expect(
            deploy("Escrow", { ...(await params()), buyer }, { fund: 10_000n }),
        ).rejects.toThrow(/this run changes buyer\./);
        expect(send).not.toHaveBeenCalled();
    });

    it("returns a funded deploy that derives the same address", async () => {
        const { root } = await start();
        const first = await deploy("Escrow", await params(), { fund: 10_000n });
        const bytes = readFileSync(join(root, "deployments/regtest/Escrow.json"), "utf8");
        send.mockClear();
        expect(await deploy("Escrow", await params(), { fund: 10_000n })).toEqual(first);
        expect(send).not.toHaveBeenCalled();
        expect(readFileSync(join(root, "deployments/regtest/Escrow.json"), "utf8")).toBe(bytes);
    });

    it("refuses a funded deploy whose params changed", async () => {
        const { root } = await start();
        await deploy("Escrow", await params(), { fund: 10_000n });
        const bytes = readFileSync(join(root, "deployments/regtest/Escrow.json"), "utf8");
        await expect(deploy("Escrow", await params(145), { fund: 10_000n })).rejects.toThrow(
            /deployments\/regtest\/Escrow\.json already records a funded Escrow at tark1\w+; move or delete it to deploy a new one/,
        );
        expect(send).toHaveBeenCalledOnce();
        expect(readFileSync(join(root, "deployments/regtest/Escrow.json"), "utf8")).toBe(bytes);
    });

    it("archives the record of a replaced operator and deploys anew", async () => {
        const { root } = await start();
        const old = await deploy("Escrow", await params(), { fund: 10_000n });
        info.signerPubkey = `02${SELLER}`;
        await start("regtest", root);
        const r = await deploy("Escrow", await params(), { fund: 10_000n });
        const dir = join(root, "deployments/regtest");
        const [archived, ...rest] = readdirSync(dir).filter((f) => f !== "Escrow.json");
        expect(rest).toEqual([]);
        expect(archived).toMatch(/^Escrow\.\d{8}T\d{6}\.json$/);
        expect(JSON.parse(readFileSync(join(dir, archived), "utf8"))).toEqual(old);
        expect(r.operator.signerPubkey).toBe(`02${SELLER}`);
        expect(send).toHaveBeenCalledTimes(2);
    });

    it("registers the artifact and delegates the templates an executor runs", async () => {
        const { root, record } = await start();
        const dir = join(root, "templates/Escrow");
        mkdirSync(dir, { recursive: true });
        const template = (type: string, more = {}) =>
            JSON.stringify({
                format: "template/v1",
                type,
                variables: { buyer: "pubkey", window: "int" },
                inputs: [{ contract: { definition: { artifact: "unbuilt" } } }],
                ...more,
            });
        // A party signs release, so no executor runs it: only renew is delegated.
        writeFileSync(join(dir, "release.json"), template("virtual"));
        writeFileSync(join(dir, "renew.json"), template("proof", { delegation: { schedule: {} } }));
        await buildProject(await loadProject(root), { check: false });
        const executor = RestExecutorProvider.prototype;
        const artifact = vi.spyOn(executor, "registerArtifact").mockResolvedValue({} as never);
        const upload = vi
            .spyOn(executor, "registerTemplate")
            .mockResolvedValue({ id: "t1" } as never);
        const delegate = vi
            .spyOn(executor, "registerDelegation")
            .mockResolvedValue({ id: 7 } as never);

        await deploy("Escrow", await params(), { fund: 10_000n, register: true });
        expect(artifact).toHaveBeenCalledOnce();
        expect(upload).toHaveBeenCalledExactlyOnceWith(
            readFileSync(join(dir, "renew.json"), "utf8"),
        );
        expect(delegate).toHaveBeenCalledExactlyOnceWith("t1", { buyer: record().variables.buyer });
        expect(record()).toMatchObject({ templates: { renew: "t1" }, delegation: "7" });
    });

    it("refuses to register without an executor", async () => {
        info.network = "mutinynet";
        await start("mutinynet");
        await expect(
            deploy("Escrow", { buyer: `tr(${BUYER})` }, { fund: 10_000n, register: true }),
        ).rejects.toThrow(/register needs networks\.mutinynet\.executorUrl/);
        expect(walletCreate).not.toHaveBeenCalled();
    });
});

describe("run and deploy commands", () => {
    const cli = async (args: string[], cwd: string) => {
        vi.spyOn(process, "cwd").mockReturnValue(cwd);
        const err: string[] = [];
        const code = await run(args, { ...io, err: (s) => void err.push(s) });
        return { code, err: err.join("\n") };
    };

    it("refuse in a library project", async () => {
        const root = project(["lib"]);
        for (const args of [["deploy"], ["run", "scripts/other.ts"]]) {
            const { code, err } = await cli(args, root);
            expect(code).toBe(1);
            expect(err).toMatch(/a library project has no deployments/);
        }
    });

    it("deploy runs scripts/deploy.ts with the context and disposes its accounts", async () => {
        const root = copy();
        const index = fileURLToPath(new URL("../src/index.ts", import.meta.url));
        mkdirSync(join(root, "scripts"));
        writeFileSync(
            join(root, "scripts/deploy.ts"),
            `import { account, context } from ${JSON.stringify(index)};
(globalThis as Record<string, unknown>).seen = context().network;
await account();
await account();
`,
        );
        expect(await cli(["deploy"], root)).toEqual({ code: 0, err: "" });
        expect((globalThis as Record<string, unknown>).seen).toBe("regtest");
        expect(dispose).toHaveBeenCalledOnce();
        expect((globalThis as { [CONTEXT]?: unknown })[CONTEXT]).toBeUndefined();
    });
});
