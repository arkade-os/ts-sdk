import { readFileSync } from "node:fs";
import { exitPaths } from "@arkade-os/cli";
import { arkade, Extension, type OperatorInfo, Transaction, UnknownPacket } from "@arkade-os/sdk";
import { compile, type Diagnostic } from "@arkade-os/sdk/compiler";
import { buildTemplateSpend } from "@arkade-os/sdk/template";
import { build } from "@arkade-os/template";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const artifact = JSON.parse(read("../artifacts/Counter.json"));
// The local stack's operator as it reports itself, and a counter deployed against it.
const fixture = JSON.parse(read("./fixtures/regtest.json"));
const bytes = (hex: string) => Buffer.from(hex, "hex");
const hexOf = (b?: Uint8Array) => Buffer.from(b as Uint8Array).toString("hex");
const AMOUNT = 10_000n;
// The count's packet type, as contracts/Counter.ark reads it: 8 bytes, little-endian.
const COUNT = 2;
const count = (n: bigint) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(n);
    return b;
};

const operator = {
    ...fixture.operator,
    unilateralExitDelay: BigInt(fixture.operator.unilateralExitDelay),
    dust: BigInt(fixture.operator.dust),
} as OperatorInfo;
const server = bytes(operator.signerPubkey);
const { params } = fixture;
// The constructor values as template variables: the key compressed, ints as numbers.
const variables = { ...params, owner: bytes(params.owner) };

async function counter() {
    const ark = await arkade.Arkade.connect({ arkade: { getInfo: async () => operator } });
    // The local stack has no emulator: its operator runs Arkade Script under its own key.
    const program = arkade.programFromArtifact(artifact, { singleOperatorKey: true });
    // The SDK takes x-only keys.
    return ark.contract(program, { ...variables, owner: variables.owner.subarray(1) });
}

/** A coin of the counter, made by a transaction whose packet 2 holds `n`. */
async function coin(n: bigint) {
    const tx = new Transaction({ version: 3 });
    tx.addInput({ txid: new Uint8Array(32).fill(7), index: 0 });
    tx.addOutput({ script: (await counter()).pkScript, amount: AMOUNT });
    tx.addOutput(Extension.create([new UnknownPacket(COUNT, count(n))]).txOut());
    return { txid: tx.id, vout: 0, tx: hexOf(tx.toBytes()), amount: AMOUNT };
}

/** Builds `templates/Counter/<fn>.json` on a coin of count 4. */
async function spend(fn: string, extra: Record<string, Uint8Array | number> = {}) {
    return buildTemplateSpend({
        document: read(`../templates/Counter/${fn}.json`),
        artifacts: [artifact],
        keys: { server, emulator: server, exitDelay: operator.unilateralExitDelay },
        variables: { ...variables, ...extra },
        sources: [await coin(4n)],
        fee: { dust: operator.dust, onchainFeeRate: 1 },
        checkpointTapscript: bytes(operator.checkpointTapscript),
    });
}

const countOf = (tx: Transaction) =>
    Extension.fromTx(tx).getPacketByType(COUNT)?.serialize() as Uint8Array;

describe("Counter", () => {
    it("compiles to the committed artifact", async () => {
        const entry = "contracts/Counter.ark";
        const { artifact: built, diagnostics } = await compile(
            { entry, files: { [entry]: read(`../${entry}`) } },
            { singleOperatorKey: true, debug: false },
        );
        expect(built.codeHash).toBe(artifact.codeHash);
        // ponytail: compiler 0.2.0 reports unsigned-spend-path on renew, which the operator alone
        // signs by design (see the contract); compiler 0.3 removes the lint, then expect [].
        const expected = (d: Diagnostic) =>
            d.code === "unsigned-spend-path" && d.message.includes("'renew'");
        expect(diagnostics.filter((d) => !expected(d))).toEqual([]);
    });

    it("derives the address its params had", async () => {
        expect((await counter()).address).toBe(fixture.address);
    });

    it("increments the count of the transaction that made the coin", async () => {
        const { arkTx, checkpoints } = await spend("increment");
        expect(hexOf(countOf(arkTx))).toBe(hexOf(count(5n)));
        expect(checkpoints).toHaveLength(1);
    });

    it("pays the next count to the coin's own address, with its whole value", async () => {
        const { arkTx } = await spend("increment");
        const next = arkTx.getOutput(0);
        expect(hexOf(next.script)).toBe(hexOf((await counter()).pkScript));
        expect(next.amount).toBe(AMOUNT);
    });

    it("renews the coin with its count", async () => {
        // A renewal is an executor's to build, so the builder itself is asked.
        const { psbt } = await build({
            document: read("../templates/Counter/renew.json"),
            artifacts: [JSON.stringify(artifact)],
            keys: { server: hexOf(server), exitDelay: operator.unilateralExitDelay },
            variables: {
                owner: params.owner,
                exit_delay: hexOf(arkade.BigNum.encode(BigInt(params.exit_delay))),
                renewal_window: hexOf(arkade.BigNum.encode(BigInt(params.renewal_window))),
            },
            sources: [await coin(4n)],
            fee: { dust: operator.dust },
        });
        const proof = Transaction.fromPSBT(Buffer.from(psbt, "base64"));
        // Proof input 0 is the message: the coin is input 1, and continues at output 0.
        expect(hexOf(proof.getOutput(0).script)).toBe(hexOf((await counter()).pkScript));
        expect(hexOf(countOf(proof))).toBe(hexOf(count(4n)));
    });

    it("lets the owner exit on chain, no sooner than the operator's exit delay", () => {
        expect(exitPaths(artifact)).toEqual([
            expect.objectContaining({ function: "unilateralExit", csv: "<exit_delay>" }),
        ]);
        expect(BigInt(params.exit_delay)).toBeGreaterThanOrEqual(operator.unilateralExitDelay);
    });

    it("pays the unilateral exit where the owner says, less the network fee", async () => {
        const destination = `5120${"ab".repeat(32)}`;
        const { kind, arkTx } = await spend("unilateral_exit", {
            destination: bytes(destination),
            max_fee: 1_000,
        });
        expect(kind).toBe("onchain");
        const payout = arkTx.getOutput(0);
        expect(hexOf(payout.script)).toBe(destination);
        expect(AMOUNT - (payout.amount as bigint)).toBeLessThanOrEqual(1_000n);
        expect(arkTx.getInput(0).sequence).toBe(params.exit_delay);
    });
});
