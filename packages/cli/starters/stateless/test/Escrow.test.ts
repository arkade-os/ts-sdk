import { readFileSync } from "node:fs";
import { exitPaths } from "@arkade-os/cli";
import { arkade, type OperatorInfo, Transaction } from "@arkade-os/sdk";
import { compile } from "@arkade-os/sdk/compiler";
import { buildTemplateSpend } from "@arkade-os/sdk/template";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const artifact = JSON.parse(read("../artifacts/Escrow.json"));
// The local stack's operator as it reports itself, and an escrow deployed against it.
const fixture = JSON.parse(read("./fixtures/regtest.json"));
const bytes = (hex: string) => Buffer.from(hex, "hex");
const hexOf = (b?: Uint8Array) => Buffer.from(b as Uint8Array).toString("hex");
const AMOUNT = 10_000n;

const operator = {
    ...fixture.operator,
    unilateralExitDelay: BigInt(fixture.operator.unilateralExitDelay),
    dust: BigInt(fixture.operator.dust),
} as OperatorInfo;
const server = bytes(operator.signerPubkey);
const { params } = fixture;
// The constructor values as template variables: keys compressed, ints as numbers.
const variables = {
    ...params,
    buyer: bytes(params.buyer),
    seller: bytes(params.seller),
    buyer_program: bytes(params.buyer_program),
    seller_program: bytes(params.seller_program),
};

async function escrow() {
    const ark = await arkade.Arkade.connect({ arkade: { getInfo: async () => operator } });
    // The local stack has no emulator: its operator runs Arkade Script under its own key.
    const program = arkade.programFromArtifact(artifact, { singleOperatorKey: true });
    // The SDK takes x-only keys.
    return ark.contract(program, {
        ...variables,
        buyer: variables.buyer.subarray(1),
        seller: variables.seller.subarray(1),
    });
}

/** Builds `templates/Escrow/<fn>.json` on a coin funding the escrow, as deploy does. */
async function build(fn: string, extra: Record<string, Uint8Array | number> = {}) {
    const funding = new Transaction({ version: 3 });
    funding.addInput({ txid: new Uint8Array(32).fill(7), index: 0 });
    funding.addOutput({ script: (await escrow()).pkScript, amount: AMOUNT });
    return buildTemplateSpend({
        document: read(`../templates/Escrow/${fn}.json`),
        artifacts: [artifact],
        keys: { server, emulator: server, exitDelay: operator.unilateralExitDelay },
        variables: { ...variables, ...extra },
        sources: [
            {
                txid: funding.id,
                vout: 0,
                tx: Buffer.from(funding.toBytes()).toString("hex"),
                amount: AMOUNT,
            },
        ],
        fee: { dust: operator.dust, onchainFeeRate: 1 },
        checkpointTapscript: bytes(operator.checkpointTapscript),
    });
}

describe("Escrow", () => {
    it("compiles to the committed artifact", async () => {
        const entry = "contracts/Escrow.ark";
        const { artifact: built, diagnostics } = await compile(
            { entry, files: { [entry]: read(`../${entry}`) } },
            { singleOperatorKey: true, debug: false },
        );
        expect(built.codeHash).toBe(artifact.codeHash);
        // ponytail: compiler 0.2.0 reports unsigned-spend-path on renew, which the operator alone
        // signs by design (see the contract); compiler 0.3 removes the lint, then expect [].
        const expected = (d: { code: string; message: string }) =>
            d.code === "unsigned-spend-path" && d.message.includes("'renew'");
        expect(diagnostics.filter((d) => !expected(d))).toEqual([]);
    });

    it("derives the address its params had", async () => {
        expect((await escrow()).address).toBe(fixture.address);
    });

    it("releases the whole coin to the seller's program", async () => {
        const { arkTx, checkpoints } = await build("release");
        const payout = arkTx.getOutput(0);
        expect(hexOf(payout.script)).toBe(`5120${params.seller_program}`);
        expect(payout.amount).toBe(AMOUNT);
        expect(checkpoints).toHaveLength(1);
    });

    it("refunds the whole coin to the buyer's program, locked until refund_locktime", async () => {
        const { arkTx, checkpoints } = await build("refund");
        const payout = arkTx.getOutput(0);
        expect(hexOf(payout.script)).toBe(`5120${params.buyer_program}`);
        expect(payout.amount).toBe(AMOUNT);
        // The checkpoint spends the coin through the refund leaf, whose CLTV it must satisfy.
        for (const tx of [arkTx, ...checkpoints]) {
            expect(tx.lockTime).toBeGreaterThanOrEqual(params.refund_locktime);
        }
    });

    it("lets each party exit on chain, no sooner than the operator's exit delay", () => {
        expect(exitPaths(artifact)).toEqual([
            expect.objectContaining({ function: "unilateralRelease", csv: "<exit_delay>" }),
            expect.objectContaining({ function: "unilateralRefund", csv: "<refund_delay>" }),
        ]);
        for (const delay of [params.exit_delay, params.refund_delay]) {
            expect(BigInt(delay)).toBeGreaterThanOrEqual(operator.unilateralExitDelay);
        }
    });

    it("pays the unilateral refund where the buyer says, less the network fee", async () => {
        const destination = `5120${params.buyer_program}`;
        const { kind, arkTx } = await build("unilateral_refund", {
            destination: bytes(destination),
            max_fee: 1_000,
        });
        expect(kind).toBe("onchain");
        const payout = arkTx.getOutput(0);
        expect(hexOf(payout.script)).toBe(destination);
        expect(AMOUNT - (payout.amount as bigint)).toBeLessThanOrEqual(1_000n);
        expect(arkTx.getInput(0).sequence).toBe(params.refund_delay);
    });
});
