import { readFileSync } from "node:fs";
import { join } from "node:path";
import { account, argsFromVariables, type DeploymentRecord, mine } from "@arkade-os/cli";
import {
    arkade,
    EmulatorPacket,
    EsploraProvider,
    Extension,
    OnchainWallet,
    Proof,
    RestIndexerProvider,
    RestOperatorProvider,
    Transaction,
} from "@arkade-os/sdk";
import { buildTemplateSpend, submitTemplateSpend, templateSources } from "@arkade-os/sdk/template";
import { build } from "@arkade-os/template";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { COUNT, cli, countBytes, deploy, freshCoin, live, root } from "./counter.ts";

const operatorUrl = process.env.ARKADE_OPERATOR_URL || "http://localhost:7070";
const operator = new RestOperatorProvider(operatorUrl);
const indexer = new RestIndexerProvider(operatorUrl);
const esplora = process.env.ARKADE_ESPLORA_URL || "http://localhost:3000/api";
const explorer = new EsploraProvider(esplora);
const AMOUNT = 10_000;
const MAX_FEE = 1_000;

const int = (r: DeploymentRecord, name: string) =>
    Number(arkade.BigNum.decode(Buffer.from(r.variables[name], "hex")));
const txidIn = (out: string) => /submitted \S+: ([0-9a-f]{64})/.exec(out)?.[1] as string;
const artifact = JSON.parse(readFileSync(join(root, "artifacts/Counter.json"), "utf8"));
/** The operator's refusal of `fn`'s Arkade Script at token `at` of its asm, named by byte offset. */
async function refusedAt(r: DeploymentRecord, fn: string, at: (asm: string[]) => number) {
    const asm: string[] = artifact.functions.find((f: { name: string }) => f.name === fn).arkade
        .asm;
    const program = arkade.programFromArtifact(artifact, {
        singleOperatorKey: r.singleOperatorKey,
    });
    const ark = await arkade.Arkade.connect({ arkade: operator });
    const contract = ark.contract(program, argsFromVariables(artifact, r.variables));
    const script = contract.vtxoScript.functionByName(fn)?.arkadeScript as Uint8Array;
    const tokens = arkade.ArkadeScript.decode(script);
    const offset = arkade.ArkadeScript.encode(tokens.slice(0, at(asm))).length;
    return new RegExp(
        `failed to execute arkade script: .*opcode=${asm[at(asm)]} position=${offset}:`,
    );
}

beforeAll(async () => {
    await freshCoin("dev:dev0", 20_000n);
    await freshCoin("dev:dev1", 20_000n);
}, 120_000);

/** Mines until the explorer, which `arkade call` asks, is at `height` or above. */
async function mineTo(height: number) {
    const tip = (await explorer.getChainTip()).height;
    if (height > tip) await mine(height - tip);
    await vi.waitFor(
        async () => expect((await explorer.getChainTip()).height).toBeGreaterThanOrEqual(height),
        { timeout: 30_000, interval: 500 },
    );
}

/** `arkade unroll`, mining a block whenever it waits for one, until the coin is on chain. */
async function unroll(owner: string): Promise<{ txid: string; height: number }> {
    let done = false;
    const unrolling = cli("unroll", "Counter", "--account", owner);
    unrolling.then(
        () => (done = true),
        () => (done = true),
    );
    while (!done) {
        await mine(1);
        await new Promise((r) => setTimeout(r, 1_000));
    }
    const txid = /DONE ([0-9a-f]{64})/.exec(await unrolling)?.[1] as string;
    // The block's own height: the local explorer can give a fresh transaction a stale one.
    const height = await vi.waitFor(
        async () => {
            const { block_hash } = await (await fetch(`${esplora}/tx/${txid}/status`)).json();
            const block = await fetch(`${esplora}/block/${block_hash}`);
            expect(block.ok).toBe(true);
            return (await block.json()).height as number;
        },
        { timeout: 30_000, interval: 500 },
    );
    return { txid, height };
}

describe.sequential("Counter", () => {
    let r: DeploymentRecord;

    it("counts each increment in the packet of the coin it makes", {
        timeout: 120_000,
    }, async () => {
        // The README's flow: the default account, dev0, owns the counter.
        r = await deploy();
        expect(await live()).toEqual({ outpoint: `${r.funding.txid}:0`, count: 0n });
        await cli("call", "Counter", "increment");
        await cli("call", "Counter", "increment");
        expect((await live()).count).toBe(2n);
    });

    it("refuses a spend that skips a count", { timeout: 120_000 }, async () => {
        // increment.json, but adding 2: it builds, and the owner signs it.
        const document = readFileSync(
            join(root, "templates/Counter/increment.json"),
            "utf8",
        ).replace("OP_1ADD", "2 OP_ADD");
        const [txid, vout] = (await live()).outpoint.split(":");
        const info = await operator.getInfo();
        const server = Buffer.from(info.signerPubkey, "hex");
        const spend = await buildTemplateSpend({
            document,
            artifacts: [readFileSync(join(root, r.artifact.path), "utf8")],
            keys: { server, emulator: server, exitDelay: info.unilateralExitDelay },
            variables: Object.fromEntries(
                Object.entries(r.variables).map(([k, v]) => [k, Buffer.from(v, "hex")]),
            ),
            sources: await templateSources(indexer, [{ txid, vout: Number(vout) }]),
            fee: { dust: info.dust },
            checkpointTapscript: Buffer.from(info.checkpointTapscript, "hex"),
        });
        const owner = await account();
        try {
            const signer = await owner.wallet.signerForDescriptor(r.descriptors.owner);
            const arkTx = await signer.sign(spend.arkTx);
            const checkpoints = await Promise.all(spend.checkpoints.map((c) => signer.sign(c)));
            // The script's last check, the count's, fails.
            await expect(
                submitTemplateSpend({ ...spend, arkTx, checkpoints }, { operator }),
            ).rejects.toThrow(await refusedAt(r, "increment", (asm) => asm.length - 1));
        } finally {
            await owner.wallet.dispose();
        }
        expect((await live()).count).toBe(2n);
    });

    it("refuses a renewal that drops the count", { timeout: 120_000 }, async () => {
        // renew.json without the rule that copies the count: an executor builds this proof.
        const document = JSON.parse(
            readFileSync(join(root, "templates/Counter/renew.json"), "utf8"),
        );
        delete document.packets.rules;
        const [txid, vout] = (await live()).outpoint.split(":");
        const info = await operator.getInfo();
        const { psbt } = await build({
            document: JSON.stringify(document),
            artifacts: [readFileSync(join(root, r.artifact.path), "utf8")],
            keys: { server: info.signerPubkey, exitDelay: info.unilateralExitDelay },
            variables: r.variables,
            sources: await templateSources(indexer, [{ txid, vout: Number(vout) }]),
            fee: { dust: info.dust },
        });
        const body = Transaction.fromPSBT(Buffer.from(psbt, "base64"));
        // A cosigner nobody here will need: the registration fails first.
        const message: Proof.RegisterMessage = {
            type: "register",
            onchain_output_indexes: [],
            valid_at: 0,
            expire_at: 0,
            cosigners_public_keys: [
                "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
            ],
        };
        // An intent's message comes first, so the covenant runs for input 1, not 0.
        const packets = Extension.fromTx(body)
            .getPackets()
            .map((p) =>
                p instanceof EmulatorPacket
                    ? EmulatorPacket.create(p.entries.map((e) => ({ ...e, vin: e.vin + 1 })))
                    : p,
            );
        const outputs = Array.from({ length: body.outputsLength }, (_, i) => body.getOutput(i)).map(
            (o) =>
                Extension.isExtension(o.script as Uint8Array)
                    ? Extension.create(packets).txOut()
                    : o,
        );
        const proof = Proof.create(message, [body.getInput(0)], outputs);
        // renew's check that the renewal carries a count fails.
        const refused = await refusedAt(r, "renew", (asm) => asm.indexOf("OP_INSPECTPACKET") + 1);
        await expect(
            operator.registerIntent({
                proof: Buffer.from(proof.toPSBT()).toString("base64"),
                message,
            }),
        ).rejects.toThrow(refused);
        expect((await live()).count).toBe(2n);
    });

    it("follows its own coins, not one paid to its address with a forged count", {
        timeout: 120_000,
    }, async () => {
        const forger = await account("dev:dev1");
        try {
            await forger.wallet.send({
                address: r.address,
                amount: 5_000,
                extensions: [{ type: COUNT, payload: countBytes(99n) }],
            });
        } finally {
            await forger.wallet.dispose();
        }
        const { vtxos } = await indexer.getVtxos({ scripts: [r.pkScript], spendableOnly: true });
        expect(vtxos).toHaveLength(2);
        expect((await live()).count).toBe(2n);
        await cli("call", "Counter", "increment");
        expect((await live()).count).toBe(3n);
    });

    it("lets the owner leave on chain after the exit delay", { timeout: 300_000 }, async () => {
        // Its own batch coin funds the counter, so the unroll takes no faucet coin along.
        await freshCoin("dev:dev3", 20_000n);
        const r = await deploy("dev:dev3");
        const coin = await unroll("dev:dev3");
        const owner = await account("dev:dev3");
        await owner.wallet.dispose();
        const destination = Buffer.from(
            (await OnchainWallet.create(owner.identity, "regtest", explorer)).onchainP2TR.script,
        ).toString("hex");
        const exit = () =>
            cli(
                "call",
                "Counter",
                "unilateral_exit",
                "--account",
                "dev:dev3",
                "--var",
                `destination=${destination}`,
                "--var",
                `max_fee=${MAX_FEE}`,
            );
        await expect(exit()).rejects.toThrow(/more blocks? until unilateralExit's delay/);
        await mineTo(coin.height + int(r, "exit_delay") - 1);
        const txid = txidIn(await exit());
        await mine(1);
        await vi.waitFor(
            async () => expect((await explorer.getTxStatus(txid)).confirmed).toBe(true),
            { timeout: 30_000, interval: 500 },
        );
        const payout = Transaction.fromRaw(await explorer.getRawTransaction(txid)).getOutput(0);
        expect(Buffer.from(payout.script as Uint8Array).toString("hex")).toBe(destination);
        expect(payout.amount).toBeGreaterThanOrEqual(BigInt(AMOUNT - MAX_FEE));
    });
});
