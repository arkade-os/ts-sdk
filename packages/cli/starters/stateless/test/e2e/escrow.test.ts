import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { account, type DeploymentRecord, mine } from "@arkade-os/cli";
import {
    arkade,
    EsploraProvider,
    OnchainWallet,
    RestIndexerProvider,
    RestOperatorProvider,
    Transaction,
} from "@arkade-os/sdk";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { cli, deploy, freshCoin, root } from "./escrow.ts";

const operatorUrl = process.env.ARKADE_OPERATOR_URL || "http://localhost:7070";
const operator = new RestOperatorProvider(operatorUrl);
const indexer = new RestIndexerProvider(operatorUrl);
const explorer = new EsploraProvider(process.env.ARKADE_ESPLORA_URL || "http://localhost:3000/api");
const AMOUNT = 10_000;
const MAX_FEE = 1_000;

const int = (r: DeploymentRecord, name: string) =>
    Number(arkade.BigNum.decode(Buffer.from(r.variables[name], "hex")));
const txidIn = (out: string) => /submitted \S+: ([0-9a-f]{64})/.exec(out)?.[1] as string;

let spends: string;
let destination: { buyer: string; seller: string };
beforeAll(async () => {
    spends = mkdtempSync(join(tmpdir(), "escrow-"));
    await freshCoin(100_000n);
    // Where each party's on-chain exit goes: its own key's on-chain address.
    const onchain = async (spec: string) => {
        const a = await account(spec);
        await a.wallet.dispose();
        const { script } = (await OnchainWallet.create(a.identity, "regtest", explorer))
            .onchainP2TR;
        return Buffer.from(script).toString("hex");
    };
    destination = { buyer: await onchain("dev:dev1"), seller: await onchain("dev:dev2") };
}, 120_000);
afterAll(() => rmSync(spends, { recursive: true, force: true }));

/** The coins at `script` that the indexer shows unspent. */
async function coinsAt(script: string) {
    const { vtxos } = await indexer.getVtxos({ scripts: [script], spendableOnly: true });
    return vtxos;
}

/** Mines until the explorer, which `arkade call` asks, is at `height` or above. */
async function mineTo(height: number) {
    const tip = (await explorer.getChainTip()).height;
    if (height > tip) await mine(height - tip);
    await vi.waitFor(
        async () => expect((await explorer.getChainTip()).height).toBeGreaterThanOrEqual(height),
        { timeout: 30_000, interval: 500 },
    );
}

/**
 * Moves the escrow's coin into a batch of its own through `renew`, with no key, as an executor
 * would. An unroll puts every off-chain transaction between a coin and its batch on chain, and
 * with it every other coin those paid: the deploy's send would take the funding wallet along.
 */
async function renew(r: DeploymentRecord) {
    const artifact = JSON.parse(readFileSync(join(root, r.artifact.path), "utf8"));
    const keeper = await arkade.Arkade.connect({ arkade: operator, indexer });
    const types = new Map<string, string>(
        artifact.constructorInputs.map((i: { name: string; type: string }) => [i.name, i.type]),
    );
    const args = Object.fromEntries(
        Object.entries(r.variables).map(([name, value]) => {
            const bytes = Buffer.from(value, "hex");
            const type = types.get(name);
            return [
                name,
                type === "pubkey"
                    ? bytes.subarray(1)
                    : type === "int"
                      ? arkade.BigNum.decode(bytes)
                      : bytes,
            ];
        }),
    );
    const program = arkade.programFromArtifact(artifact, {
        singleOperatorKey: r.singleOperatorKey,
    });
    const contract = keeper.contract(program, args);
    const [coin] = await coinsAt(r.pkScript);
    await arkade.renewProgramContractOutputs(keeper, [{ contract, coin }]);
}

/** `arkade unroll`, mining a block whenever it waits for one, until the coin is on chain. */
async function unroll(): Promise<{ txid: string; height: number }> {
    let done = false;
    const unrolling = cli("unroll", "Escrow", "--account", "dev:dev1");
    unrolling.then(
        () => (done = true),
        () => (done = true),
    );
    while (!done) {
        await mine(1);
        await new Promise((r) => setTimeout(r, 1_000));
    }
    const txid = /DONE ([0-9a-f]{64})/.exec(await unrolling)?.[1] as string;
    const status = await vi.waitFor(
        async () => {
            const s = await explorer.getTxStatus(txid);
            expect(s.confirmed).toBe(true);
            return s as { blockHeight: number };
        },
        { timeout: 30_000, interval: 500 },
    );
    return { txid, height: status.blockHeight };
}

/** The confirmed on-chain transaction `txid`, once mined. */
async function confirmed(txid: string) {
    await mine(1);
    await vi.waitFor(async () => expect((await explorer.getTxStatus(txid)).confirmed).toBe(true), {
        timeout: 30_000,
        interval: 500,
    });
    return Transaction.fromRaw(await explorer.getRawTransaction(txid));
}

describe.sequential("Escrow", () => {
    it("releases to the seller once buyer and seller both sign", { timeout: 120_000 }, async () => {
        const r = await deploy();
        const spend = join(spends, "release.json");
        // dev1 builds and signs on one machine, dev2 signs the file on another.
        await cli("call", "Escrow", "release", "--sign-only", "-o", spend, "--account", "dev:dev1");
        await expect(cli("submit", spend)).rejects.toThrow(/missing signatures from seller/);
        await cli("sign", spend, "--account", "dev:dev2");
        const txid = txidIn(await cli("submit", spend));

        const paid = await vi.waitFor(async () => {
            const [coin] = await coinsAt(`5120${r.variables.seller_program}`);
            expect(coin).toBeDefined();
            return coin;
        });
        expect(paid).toMatchObject({ txid, value: AMOUNT });
        expect(await coinsAt(r.pkScript)).toEqual([]);
    });

    it("refunds the buyer only from refund_locktime", { timeout: 120_000 }, async () => {
        const r = await deploy();
        await expect(cli("call", "Escrow", "refund", "--account", "dev:dev1")).rejects.toThrow(
            /the operator refused Escrow\.refund: .*CLTV locked/,
        );
        await mineTo(int(r, "refund_locktime"));
        const txid = txidIn(await cli("call", "Escrow", "refund", "--account", "dev:dev1"));

        const paid = await vi.waitFor(async () => {
            const [coin] = await coinsAt(`5120${r.variables.buyer_program}`);
            expect(coin).toBeDefined();
            return coin;
        });
        expect(paid).toMatchObject({ txid, value: AMOUNT });
    });

    it("releases on chain with both signatures, after the exit delay", {
        timeout: 300_000,
    }, async () => {
        const r = await deploy();
        await renew(r);
        const coin = await unroll();
        const spend = join(spends, "unilateral_release.json");
        const release = () =>
            cli(
                "call",
                "Escrow",
                "unilateral_release",
                "--sign-only",
                "-o",
                spend,
                "--account",
                "dev:dev1",
                "--var",
                `destination=${destination.seller}`,
                "--var",
                `max_fee=${MAX_FEE}`,
            );
        await expect(release()).rejects.toThrow(/more blocks? until unilateralRelease's delay/);
        await mineTo(coin.height + int(r, "exit_delay") - 1);
        await release();
        await cli("sign", spend, "--account", "dev:dev2");

        const tx = await confirmed(txidIn(await cli("submit", spend)));
        const payout = tx.getOutput(0);
        expect(Buffer.from(payout.script as Uint8Array).toString("hex")).toBe(destination.seller);
        expect(payout.amount).toBeGreaterThanOrEqual(BigInt(AMOUNT - MAX_FEE));
    });

    it("refunds on chain to the buyer alone, not before refund_locktime", {
        timeout: 300_000,
    }, async () => {
        const r = await deploy();
        await renew(r);
        const coin = await unroll();
        const refund = () =>
            cli(
                "call",
                "Escrow",
                "unilateral_refund",
                "--account",
                "dev:dev1",
                "--var",
                `destination=${destination.buyer}`,
                "--var",
                `max_fee=${MAX_FEE}`,
            );
        await expect(refund()).rejects.toThrow(/more blocks? until unilateralRefund's delay/);
        // refund_delay, counted from the unroll, outlasts refund_locktime.
        const ready = coin.height + int(r, "refund_delay") - 1;
        expect(ready).toBeGreaterThanOrEqual(int(r, "refund_locktime"));
        await mineTo(ready);

        const tx = await confirmed(txidIn(await refund()));
        const payout = tx.getOutput(0);
        expect(Buffer.from(payout.script as Uint8Array).toString("hex")).toBe(destination.buyer);
        expect(payout.amount).toBeGreaterThanOrEqual(BigInt(AMOUNT - MAX_FEE));
    });
});
