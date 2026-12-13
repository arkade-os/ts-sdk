import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
    ArkAddress,
    ArkError,
    EsploraProvider,
    Extension,
    arkade,
    ForeignDescriptorError,
    getArkPsbtFields,
    type Identity,
    PrevArkTxField,
    OnchainWallet,
    RestEmulatorProvider,
    RestExecutorProvider,
    RestIndexerProvider,
    RestOperatorProvider,
    scriptFromTapLeafScript,
    Transaction,
    UnknownPacket,
    Unroll,
    VtxoScript,
    VtxoTaprootTree,
    verifyTapscriptSignatures,
    Wallet,
} from "@arkade-os/sdk";
import { artifactId, buildTemplateSpend, submitTemplateSpend } from "@arkade-os/sdk/template";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildProject } from "../src/build";
import type { Io } from "../src/cli";
import * as call from "../src/commands/call";
import * as inspect from "../src/commands/inspect";
import * as sign from "../src/commands/sign";
import * as submit from "../src/commands/submit";
import * as unroll from "../src/commands/unroll";
import { CONTEXT, createContext } from "../src/context";
import { account, deploy } from "../src/index";
import { loadProject } from "../src/project";
import { missingSigners, readBundle, summary, writeBundle } from "../src/spend";

vi.mock("@arkade-os/sdk/template", async (original) => {
    const sdk = await original<typeof import("@arkade-os/sdk/template")>();
    return {
        ...sdk,
        buildTemplateSpend: vi.fn(sdk.buildTemplateSpend),
        submitTemplateSpend: vi.fn(async () => "cd".repeat(32)),
    };
});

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

const io: Io = { out() {}, err() {}, prompt: async () => "" };
const flags = (account?: string) => ({ network: "regtest" as const, yes: true, account });
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const PAYOUT = "f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9";
const release = (payout = PAYOUT) => ["Fixture", "release", "--var", `payout=${payout}`];

let built: string;
beforeAll(async () => {
    built = mkdtempSync(join(tmpdir(), "arkade-call-"));
    cpSync(fileURLToPath(new URL("fixtures/call", import.meta.url)), built, { recursive: true });
    await buildProject(await loadProject(built), { check: false });
});

let root: string;
let funding: Transaction;
let spentBy: string | undefined;
const keys = new Map<string, string>();
beforeEach(async () => {
    process.env.ARKADE_HOME = mkdtempSync(join(tmpdir(), "arkade-home-"));
    root = mkdtempSync(join(tmpdir(), "arkade-call-"));
    cpSync(built, root, { recursive: true });
    vi.spyOn(process, "cwd").mockReturnValue(root);
    spentBy = undefined;
    vi.spyOn(RestOperatorProvider.prototype, "getInfo").mockResolvedValue(INFO as never);
    // Each account is a static wallet over its identity's key.
    vi.spyOn(Wallet, "create").mockImplementation(async (config) => {
        const identity = config.identity as Identity;
        const own = `tr(${hex(await identity.xOnlyPublicKey())})`;
        return {
            getNextSigningDescriptor: async () => own,
            signerForDescriptor: async (d: string) => {
                if (d !== own) throw new ForeignDescriptorError(d);
                return identity;
            },
            send: async ({ address, amount }: { address: string; amount: number }) => {
                funding = new Transaction({ version: 3 });
                funding.addInput({ txid: new Uint8Array(32).fill(7), index: 0 });
                funding.addOutput({
                    script: ArkAddress.decode(address).pkScript,
                    amount: BigInt(amount),
                });
                return funding.id;
            },
            dispose: async () => {},
        } as unknown as Wallet;
    });
    vi.spyOn(RestIndexerProvider.prototype, "getVtxos").mockImplementation(async () => ({
        vtxos: [{ txid: funding.id, vout: 0, value: 10_000, spentBy } as never],
    }));
    vi.spyOn(RestIndexerProvider.prototype, "getVirtualTxs").mockImplementation(async () => ({
        txs: [Buffer.from(funding.toPSBT()).toString("base64")],
    }));

    await deployFixture("dev:dev2");
});

/** Deploys Fixture with dev1 as the buyer. */
async function deployFixture(seller: string) {
    const ctx = await createContext(flags(), io, root);
    (globalThis as { [CONTEXT]?: unknown })[CONTEXT] = ctx;
    const buyerKey = await (await account("dev:dev1")).nextKey();
    const sellerKey = await (await account(seller)).nextKey();
    await deploy("Fixture", { buyer: buyerKey, seller: sellerKey }, { fund: 10_000n });
    delete (globalThis as { [CONTEXT]?: unknown })[CONTEXT];
    keys.set("dev1", buyerKey.descriptor.slice(3, -1));
    keys.set(seller.slice(4), sellerKey.descriptor.slice(3, -1));
}

afterEach(() => {
    vi.restoreAllMocks();
    vi.mocked(submitTemplateSpend).mockClear();
});

const program = () =>
    arkade.programFromArtifact(
        JSON.parse(readFileSync(join(root, "artifacts/Fixture.json"), "utf8")),
        { singleOperatorKey: true },
    );

describe("call", () => {
    it("writes a bundle missing the keys the account does not hold", async () => {
        const out = join(root, "spend.json");
        await call.run([...release(), "-o", out], flags("dev:dev1"), io);
        expect(missingSigners(await readBundle(out), program(), "release")).toEqual([
            keys.get("dev2"),
        ]);
        expect(submitTemplateSpend).not.toHaveBeenCalled();
    });

    it("keeps the Ark fields of every PSBT in the bundle", async () => {
        const out = join(root, "spend.json");
        await call.run([...release(), "-o", out], flags("dev:dev1"), io);
        const b = await readBundle(out);
        for (const psbt of [b.arkTx, ...b.checkpoints]) {
            const tx = Transaction.fromPSBT(Buffer.from(psbt, "base64"));
            expect(Buffer.from(tx.toPSBT()).toString("base64")).toBe(psbt);
        }
        const arkTx = Transaction.fromPSBT(Buffer.from(b.arkTx, "base64"));
        expect(getArkPsbtFields(arkTx, 0, VtxoTaprootTree)).toHaveLength(1);
        expect(getArkPsbtFields(arkTx, 0, PrevArkTxField)).toEqual([funding.toBytes()]);
    });

    it("submits once the account holds every key, unless --sign-only", async () => {
        rmSync(join(root, "deployments"), { recursive: true });
        await deployFixture("dev:dev1");
        const out = join(root, "spend.json");
        await call.run([...release(), "--sign-only", "-o", out], flags("dev:dev1"), io);
        expect(missingSigners(await readBundle(out), program(), "release")).toEqual([]);
        expect(submitTemplateSpend).not.toHaveBeenCalled();
        await call.run(release(), flags("dev:dev1"), io);
        expect(submitTemplateSpend).toHaveBeenCalledOnce();
    });

    it("reports the operator's refusal without a stack", async () => {
        rmSync(join(root, "deployments"), { recursive: true });
        await deployFixture("dev:dev1");
        const locked = "closure is CLTV locked, 117 > 107 (block height)";
        vi.mocked(submitTemplateSpend).mockRejectedValueOnce(
            new ArkError(11, locked, "FORFEIT_CLOSURE_LOCKED"),
        );
        await expect(call.run(release(), flags("dev:dev1"), io)).rejects.toMatchObject({
            name: "UserError",
            message: `the operator refused Fixture.release: ${locked}`,
        });
    });

    it("builds against an operator whose exit delay is in seconds", async () => {
        // Mainnet operators report seconds; the builder must derive the address deploy did.
        vi.mocked(RestOperatorProvider.prototype.getInfo).mockResolvedValue({
            ...INFO,
            unilateralExitDelay: 1024n,
        } as never);
        rmSync(join(root, "deployments"), { recursive: true });
        await deployFixture("dev:dev2");
        const out = join(root, "spend.json");
        await call.run([...release(), "-o", out], flags("dev:dev1"), io);
        expect(missingSigners(await readBundle(out), program(), "release")).toEqual([
            keys.get("dev2"),
        ]);
    });

    it("never overwrites a bundle file", async () => {
        const out = join(root, "spend.json");
        await call.run([...release(), "-o", out], flags("dev:dev1"), io);
        const first = readFileSync(out, "utf8");
        await expect(call.run([...release(), "-o", out], flags("dev:dev1"), io)).rejects.toThrow(
            /spend\.json already exists; it may hold other parties' signatures/,
        );
        expect(readFileSync(out, "utf8")).toBe(first);
    });

    it("refuses a spent contract", async () => {
        spentBy = "ef".repeat(32);
        await expect(call.run(release(), flags("dev:dev1"), io)).rejects.toThrow(
            /has been spent by/,
        );
    });

    it("names the missing template", async () => {
        await expect(call.run(["Fixture", "nope"], flags("dev:dev1"), io)).rejects.toThrow(
            /no template .*templates\/Fixture\/nope\.json/,
        );
    });

    it("names a template the builder refuses, and the stage that refused it", async () => {
        const file = join(root, "templates/Fixture/release.json");
        writeFileSync(file, readFileSync(file, "utf8").replace('"virtual"', '"proof"'));
        await expect(call.run(release(), flags("dev:dev1"), io)).rejects.toMatchObject({
            name: "UserError",
            message: expect.stringMatching(/release\.json: build: a proof template is not built/),
        });
    });

    it("names the missing @arkade-os/vm without a stack", async () => {
        // As the SDK reports a template's expression without its optional peer installed.
        const hint = "@arkade-os/sdk/template needs the optional peer @arkade-os/vm";
        const missing = Object.assign(new Error("Cannot find package '@arkade-os/vm'"), {
            code: "ERR_MODULE_NOT_FOUND",
        });
        vi.mocked(buildTemplateSpend).mockRejectedValueOnce(new Error(hint, { cause: missing }));
        await expect(call.run(release(), flags("dev:dev1"), io)).rejects.toMatchObject({
            name: "UserError",
            message: `templates/Fixture/release.json: ${hint}`,
        });
    });
});

describe("summary", () => {
    it("names each destination by its address, beside its script", async () => {
        const out = join(root, "spend.json");
        await call.run([...release(), "-o", out], flags("dev:dev1"), io);
        const b = await readBundle(out);
        const record = JSON.parse(
            readFileSync(join(root, "deployments/regtest/Fixture.json"), "utf8"),
        );
        const operator = Buffer.from(SIGNER, "hex").subarray(1);
        const ark = new ArkAddress(operator, Buffer.from(PAYOUT, "hex"), "tark").encode();
        expect(summary(b, record)).toContain(`  to   ${ark} (5120${PAYOUT})  10000 sats`);
        expect(summary({ ...b, kind: "onchain" }, record)).toContainEqual(
            expect.stringMatching(
                new RegExp(`^  to   bcrt1p\\w+ \\(5120${PAYOUT}\\)  10000 sats$`),
            ),
        );
    });
});

describe("readBundle", () => {
    it("refuses a malformed bundle, naming it", async () => {
        const out = join(root, "spend.json");
        await call.run([...release(), "-o", out], flags("dev:dev1"), io);
        const b = await readBundle(out);
        for (const bad of [
            { ...b, variables: null },
            { ...b, variables: { ...b.variables, payout: "xyz" } },
            { ...b, arkTx: "bm90IGEgcHNidA==" },
            { ...b, checkpoints: [42] },
        ]) {
            writeFileSync(out, JSON.stringify(bad));
            await expect(readBundle(out)).rejects.toThrow(out);
        }
    });

    it("missingSigners names a leaf it cannot read", async () => {
        const out = join(root, "spend.json");
        await call.run([...release(), "-o", out], flags("dev:dev1"), io);
        const b = await readBundle(out);
        const arkTx = Transaction.fromPSBT(Buffer.from(b.arkTx, "base64"));
        const opTrue = new VtxoScript([Uint8Array.of(0x51)]);
        const { amount } = arkTx.getInput(0).witnessUtxo!;
        arkTx.updateInput(0, { tapLeafScript: undefined }, true);
        arkTx.updateInput(
            0,
            {
                witnessUtxo: { script: opTrue.pkScript, amount },
                tapLeafScript: [opTrue.findLeaf("51")],
            },
            true,
        );
        const unreadable = { ...b, arkTx: Buffer.from(arkTx.toPSBT()).toString("base64") };
        expect(() => missingSigners(unreadable, program(), "release")).toThrow(
            /input 0 spends a leaf that is not an N-of-N multisig/,
        );
    });
});

describe("sign and submit", () => {
    /** dev1's bundle paying `payout`, then signed by each of `signers`. */
    async function bundle(signers: string[], payout = PAYOUT, out = join(root, "spend.json")) {
        await call.run([...release(payout), "-o", out], flags("dev:dev1"), io);
        for (const s of signers) await sign.run([out], flags(s), io);
        return out;
    }

    it("sign adds the account's signatures in place", async () => {
        const b = await readBundle(await bundle(["dev:dev2"]));
        expect(missingSigners(b, program(), "release")).toEqual([]);
        for (const psbt of [b.arkTx, ...b.checkpoints]) {
            const tx = Transaction.fromPSBT(Buffer.from(psbt, "base64"));
            verifyTapscriptSignatures(tx, 0, [keys.get("dev1")!, keys.get("dev2")!]);
        }
    });

    it("sign refuses an account holding none of the missing keys", async () => {
        await expect(bundle(["dev:dev3"])).rejects.toThrow(/dev:dev3 holds none of the keys/);
    });

    it("submit refuses a bundle missing signatures", async () => {
        await expect(submit.run([await bundle([])], flags(), io)).rejects.toThrow(
            /missing signatures from/,
        );
        expect(submitTemplateSpend).not.toHaveBeenCalled();
    });

    it("submit sends a complete bundle", async () => {
        await submit.run([await bundle(["dev:dev2"])], flags(), io);
        expect(submitTemplateSpend).toHaveBeenCalledOnce();
    });

    it("sign and submit refuse a bundle the template does not build", async () => {
        const honest = await readBundle(await bundle(["dev:dev2"]));
        const other = "c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
        const rewritten = await readBundle(
            await bundle(["dev:dev2"], other, join(root, "other.json")),
        );
        const out = join(root, "tampered.json");
        for (const tampered of [
            { ...honest, arkTx: rewritten.arkTx, checkpoints: rewritten.checkpoints },
            { ...honest, variables: { ...honest.variables, payout: other } },
        ]) {
            await writeBundle(out, tampered);
            await expect(sign.run([out], flags("dev:dev2"), io)).rejects.toThrow(
                /is not the spend templates\/Fixture\/release\.json builds/,
            );
            await expect(submit.run([out], flags(), io)).rejects.toThrow(
                /is not the spend templates\/Fixture\/release\.json builds/,
            );
        }
        expect(submitTemplateSpend).not.toHaveBeenCalled();
    });

    it("sign and submit refuse a bundle signing over other prevouts or sighash types", async () => {
        const out = await bundle(["dev:dev2"]);
        const honest = await readBundle(out);
        const decode = (p: string) => Transaction.fromPSBT(Buffer.from(p, "base64"));
        const encode = (tx: Transaction) => Buffer.from(tx.toPSBT()).toString("base64");
        const arkTx = decode(honest.arkTx);
        arkTx.updateInput(0, { sighashType: 0x81 }, true); // ALL|ANYONECANPAY
        const checkpoint = decode(honest.checkpoints[0]);
        const prevout = checkpoint.getInput(0).witnessUtxo!;
        checkpoint.updateInput(
            0,
            { witnessUtxo: { ...prevout, amount: prevout.amount + 1n } },
            true,
        );
        for (const b of [
            { ...honest, arkTx: encode(arkTx) },
            { ...honest, checkpoints: [encode(checkpoint)] },
        ]) {
            await writeBundle(out, b);
            for (const run of [
                () => sign.run([out], flags("dev:dev2"), io),
                () => submit.run([out], flags(), io),
            ]) {
                await expect(run()).rejects.toThrow(/is not the spend/);
            }
        }
        expect(submitTemplateSpend).not.toHaveBeenCalled();
    });

    it("refuse a contract or function that is a path", async () => {
        const out = await bundle(["dev:dev2"]);
        const honest = await readBundle(out);
        for (const b of [
            { ...honest, function: "../x" },
            { ...honest, contract: "../Fixture" },
        ]) {
            await writeBundle(out, b);
            for (const run of [
                () => sign.run([out], flags("dev:dev2"), io),
                () => submit.run([out], flags(), io),
            ]) {
                await expect(run()).rejects.toThrow(/is not a plain name/);
            }
        }
        await expect(call.run(["Fixture", "../x"], flags("dev:dev1"), io)).rejects.toThrow(
            /is not a plain name/,
        );
        expect(submitTemplateSpend).not.toHaveBeenCalled();
    });
});

describe("inspect", () => {
    const inspected = async (contract = "Fixture") => {
        const lines: string[] = [];
        const capture: Io = { ...io, out: (l) => void lines.push(l) };
        await inspect.run([contract], flags(), capture);
        return lines.join("\n");
    };
    const createdBy = (tx: Transaction) =>
        vi.spyOn(RestIndexerProvider.prototype, "getVirtualTxs").mockResolvedValue({
            txs: [Buffer.from(tx.toPSBT()).toString("base64")],
        });

    it("shows the live coin and the exit paths", async () => {
        const text = await inspected();
        expect(text).toContain(`live coin  ${funding.id}:0`);
        expect(text).toMatch(
            /exit exit: older <OPERATOR_EXIT_DELAY> \(144 blocks\); signed by buyer .*, seller /,
        );
    });

    it("prints the re-derived address", async () => {
        const { address } = JSON.parse(
            readFileSync(join(root, "deployments/regtest/Fixture.json"), "utf8"),
        );
        expect(await inspected()).toContain(`derived  ${address}`);
    });

    it("says so when no leaf is free of the operator", async () => {
        writeFileSync(
            join(root, "contracts/Plain.ark"),
            `pragma arkade ^0.2.0;

contract Plain(pubkey buyer) {
  function release(signature buyerSig, signature operatorSig) tapscript {
    require(checkMultisig([buyer, operator], [buyerSig, operatorSig]));
  }
}
`,
        );
        await buildProject(await loadProject(root), { check: false });
        const ctx = await createContext(flags(), io, root);
        (globalThis as { [CONTEXT]?: unknown })[CONTEXT] = ctx;
        const buyer = await (await account("dev:dev1")).nextKey();
        await deploy("Plain", { buyer }, { fund: 10_000n });
        delete (globalThis as { [CONTEXT]?: unknown })[CONTEXT];
        expect(await inspected("Plain")).toContain("no unilateral exit path");
    });

    it("prints numbers in decimal and each exit's delay as consensus reads it", async () => {
        writeFileSync(
            join(root, "contracts/Timed.ark"),
            `pragma arkade ^0.2.0;

contract Timed(pubkey buyer, int delay) {
  function exit(signature buyerSig) tapscript {
    require(older(delay));
    require(checkSig(buyerSig, buyer));
  }
}
`,
        );
        await buildProject(await loadProject(root), { check: false });
        const ctx = await createContext(flags(), io, root);
        (globalThis as { [CONTEXT]?: unknown })[CONTEXT] = ctx;
        const buyer = await (await account("dev:dev1")).nextKey();
        await deploy("Timed", { buyer, delay: 300 }, { fund: 10_000n });
        delete (globalThis as { [CONTEXT]?: unknown })[CONTEXT];
        const text = await inspected("Timed");
        expect(text).toContain("  delay = 300\n");
        expect(text).toContain("exit exit: older <delay> (300 blocks)");
    });

    it("prints the packets of the transaction that created the coin", async () => {
        const tx = new Transaction();
        tx.addInput({ txid: "e".repeat(64), index: 0 });
        tx.addOutput(Extension.create([new UnknownPacket(0x42, Uint8Array.of(1, 2))]).txOut());
        createdBy(tx);
        expect(await inspected()).toContain("packet 66: 0102");
    });

    it("prints no packet for a transaction without an extension", async () => {
        expect(await inspected()).not.toContain("packet");
    });

    it("names a creating transaction that does not decode", async () => {
        vi.spyOn(RestIndexerProvider.prototype, "getVirtualTxs").mockResolvedValue({
            txs: ["bm90IGEgcHNidA=="],
        });
        await expect(inspected()).rejects.toThrow(/cannot read ark tx/);
    });

    it("flags an address that does not match the record", async () => {
        const file = join(root, "deployments/regtest/Fixture.json");
        const record = JSON.parse(readFileSync(file, "utf8"));
        writeFileSync(file, JSON.stringify({ ...record, address: "tark1other" }));
        await expect(inspected()).rejects.toThrow(/does not match the record/);
    });
});

describe("unroll", () => {
    const steps = () => {
        const done = async () => {};
        const queue = [
            { type: Unroll.StepType.UNROLL, tx: { id: "tx1" }, do: done },
            { type: Unroll.StepType.WAIT, txid: "tx1", do: done },
            { type: Unroll.StepType.DONE, vtxoTxid: funding.id, do: done },
        ];
        return { next: async () => queue.shift() } as unknown as Unroll.Session;
    };

    it("prints each step and suggests mining on regtest", async () => {
        vi.spyOn(OnchainWallet, "create").mockResolvedValue({ address: "bcrt1fees" } as never);
        const session = vi.spyOn(Unroll, "sessionFor").mockResolvedValue(steps());
        const lines: string[] = [];
        await unroll.run(["Fixture"], flags(), { ...io, out: (l) => void lines.push(l) });
        expect(session.mock.calls[0][1]).toEqual({ txid: funding.id, vout: 0 });
        expect(lines.join("\n")).toMatch(/UNROLL tx1[^]*WAIT tx1[^]*arkade node mine 1[^]*DONE /);
    });

    it("refuses a spent contract", async () => {
        spentBy = "cp";
        vi.spyOn(RestIndexerProvider.prototype, "getVtxos").mockResolvedValue({
            vtxos: [{ txid: funding.id, vout: 0, value: 10_000, spentBy: "cp" } as never],
        });
        await expect(unroll.run(["Fixture"], flags(), io)).rejects.toThrow(/has been spent by/);
    });
});

describe("call of an exit", () => {
    beforeEach(() => {
        writeFileSync(
            join(root, "templates/Fixture/exit.json"),
            JSON.stringify({
                format: "template/v1",
                type: "onchain",
                inputs: [{ spend: { function: "exit", leaf: "exit" } }],
            }),
        );
    });

    it("asks to unroll a coin that is not on chain", async () => {
        vi.spyOn(EsploraProvider.prototype, "getTxStatus").mockRejectedValue(new Error("404"));
        await expect(call.run(["Fixture", "exit"], flags("dev:dev1"), io)).rejects.toThrow(
            "not on chain yet: run arkade unroll Fixture",
        );
    });

    it("says how many blocks of the delay are left", async () => {
        vi.spyOn(EsploraProvider.prototype, "getTxStatus").mockResolvedValue({
            confirmed: true,
            blockHeight: 96,
            blockTime: 0,
        });
        vi.spyOn(EsploraProvider.prototype, "getChainTip").mockResolvedValue({
            height: 100,
            time: 0,
            hash: "",
        });
        await expect(call.run(["Fixture", "exit"], flags("dev:dev1"), io)).rejects.toThrow(
            /139 more blocks/,
        );
    });
});

describe("on a network with an emulator", () => {
    // Another key than the operator's: the emulator, not the operator, runs the covenant.
    const EMULATOR = "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
    const pinned = ["Pinned", "release", "--var", `payout=${PAYOUT}`];

    beforeEach(async () => {
        // A fresh folder: Node caches the config module the outer setup imported.
        const fresh = mkdtempSync(join(tmpdir(), "arkade-call-"));
        cpSync(root, fresh, { recursive: true });
        root = fresh;
        vi.mocked(process.cwd).mockReturnValue(root);
        writeFileSync(
            join(root, "arkade.config.ts"),
            `export default { networks: { regtest: { operatorUrl: "http://operator.test", emulatorUrl: "http://emulator.test" } } };`,
        );
        vi.spyOn(RestEmulatorProvider.prototype, "getInfo").mockResolvedValue({
            signerPubkey: EMULATOR,
        } as never);
        writeFileSync(
            join(root, "contracts/Pinned.ark"),
            `pragma arkade ^0.2.0;

contract Pinned(pubkey buyer, pubkey seller, bytes32 payout) {
  function release() {
    require(tx.outputs[0].script.program == payout, "payee");
  }

  function release(signature buyerSig, signature sellerSig, signature operatorSig) tapscript {
    require(checkMultisig([buyer, seller, tweak(operator, release)], [buyerSig, sellerSig, operatorSig]));
  }

  function exit(signature buyerSig, signature sellerSig) tapscript {
    require(older(operatorExitDelay));
    require(checkMultisig([buyer, seller], [buyerSig, sellerSig]));
  }
}
`,
        );
        const template = JSON.parse(
            readFileSync(join(root, "templates/Fixture/release.json"), "utf8"),
        );
        template.inputs[0].contract.definition.artifact = "unbuilt";
        template.inputs[0].contract.arguments.payout = "<payout>";
        mkdirSync(join(root, "templates/Pinned"));
        writeFileSync(join(root, "templates/Pinned/release.json"), JSON.stringify(template));
        // Delegated, so that deploy registers it.
        writeFileSync(
            join(root, "templates/Pinned/delegated.json"),
            JSON.stringify({ ...template, delegation: { schedule: {} } }),
        );
        await buildProject(await loadProject(root), { check: false });
        const executor = RestExecutorProvider.prototype;
        vi.spyOn(executor, "registerArtifact").mockResolvedValue({} as never);
        vi.spyOn(executor, "registerTemplate").mockResolvedValue({ id: "t1" } as never);
        vi.spyOn(executor, "registerDelegation").mockResolvedValue({ id: 7 } as never);
        const ctx = await createContext(flags(), io, root);
        (globalThis as { [CONTEXT]?: unknown })[CONTEXT] = ctx;
        const buyer = await (await account("dev:dev1")).nextKey();
        const seller = await (await account("dev:dev2")).nextKey();
        await deploy(
            "Pinned",
            { buyer, seller, payout: PAYOUT },
            { fund: 10_000n, register: true },
        );
        delete (globalThis as { [CONTEXT]?: unknown })[CONTEXT];
    });

    it("splices the emulator's key into the leaf, lists only the parties, and submits as a covenant", async () => {
        const record = JSON.parse(
            readFileSync(join(root, "deployments/regtest/Pinned.json"), "utf8"),
        );
        expect(record).toMatchObject({
            singleOperatorKey: false,
            operator: { signerPubkey: SIGNER, emulatorPubkey: EMULATOR },
        });
        const out = join(root, "spend.json");
        await call.run([...pinned, "-o", out], flags("dev:dev1"), io);
        const b = await readBundle(out);
        expect(b.covenant).toBe(true);
        const artifact = JSON.parse(readFileSync(join(root, "artifacts/Pinned.json"), "utf8"));
        const program = arkade.programFromArtifact(artifact, { singleOperatorKey: false });
        expect(missingSigners(b, program, "release")).toEqual([keys.get("dev2")]);
        const arkTx = Transaction.fromPSBT(Buffer.from(b.arkTx, "base64"));
        const leaf = arkTx.getInput(0).tapLeafScript![0];
        const tweaked = arkade.computeArkadeScriptPublicKey(
            Buffer.from(EMULATOR, "hex"),
            Extension.fromTx(arkTx).getEmulatorPacket()!.entries[0].script,
        );
        expect(hex(scriptFromTapLeafScript(leaf))).toContain(hex(tweaked));

        await sign.run([out], flags("dev:dev2"), io);
        await submit.run([out], flags(), io);
        const [spend, providers] = vi.mocked(submitTemplateSpend).mock.calls[0];
        expect(spend.covenant).toBe(true);
        expect(providers.emulator).toBeInstanceOf(RestEmulatorProvider);
    });

    it("registers the artifact and template with the executor as call builds them", async () => {
        const executor = vi.mocked(RestExecutorProvider.prototype);
        const [artifact] = executor.registerArtifact.mock.calls[0];
        expect(String(artifact)).toContain("<EMULATOR_KEY:release>");
        const [document] = executor.registerTemplate.mock.calls[0];
        expect(JSON.parse(String(document)).inputs[0].contract.definition.artifact).toBe(
            artifactId(String(artifact)),
        );
    });
});
