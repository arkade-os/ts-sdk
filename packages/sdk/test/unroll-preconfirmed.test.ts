import { base64, hex } from "@scure/base";
import { describe, expect, it, vi } from "vitest";
import { ChainTx, ChainTxType } from "../src/providers/indexer";
import { P2A } from "../src/utils/anchor";
import { Transaction } from "../src/utils/transaction";
import { Unroll } from "../src/wallet/unroll";

const COMMITMENT = "aa".repeat(32);

const P2TR = (() => {
    const script = new Uint8Array(34);
    script[0] = 0x51;
    script[1] = 0x20;
    script.fill(2, 2);
    return script;
})();

/** Virtual tx spending `parent`. tapKeySig is enough for both finalizers. */
function virtualTx(parent: string): { txid: string; psbt: string } {
    const tx = new Transaction({ version: 3 });
    tx.addInput({
        txid: hex.decode(parent),
        index: 0,
        witnessUtxo: { script: P2TR, amount: 10_000n },
    });
    tx.addOutput({ script: P2TR, amount: 9_000n });
    tx.addOutput({ ...P2A, amount: 1_000n });
    tx.updateInput(0, { tapKeySig: new Uint8Array(64).fill(3) });
    return { txid: tx.id, psbt: base64.encode(tx.toPSBT()) };
}

function link(txid: string, type: ChainTxType, spends: string[]): ChainTx {
    return { txid, expiresAt: "", type, spends };
}

function sessionFor(
    chain: ChainTx[],
    psbts: Map<string, string>,
    status: (txid: string) => "confirmed" | "mempool" | "missing",
) {
    return new Unroll.Session(
        { txid: chain[0].txid, vout: 0, chain },
        {
            bumpP2A: vi.fn(async (tx: Transaction) => [tx.hex, "00"] as [string, string]),
        } as never,
        {
            getTxStatus: async (txid: string) => {
                const state = status(txid);
                if (state === "missing") throw new Error(`tx ${txid} not found`);
                if (state === "mempool") return { confirmed: false as const };
                return { confirmed: true as const, blockHeight: 1, blockTime: 1 };
            },
        } as never,
        {
            getVirtualTxs: async (txids: string[]) => ({
                txs: txids.flatMap((id) => {
                    const psbt = psbts.get(id);
                    return psbt ? [psbt] : [];
                }),
            }),
        } as never,
    );
}

/**
 * arkd lists a preconfirmed coin leaf-first: the ark tx, its checkpoint, then
 * the settled tree and the commitment. The checkpoint spends the tree output.
 */
function preconfirmedChain() {
    const tree = virtualTx(COMMITMENT);
    const checkpoint = virtualTx(tree.txid);
    const ark = virtualTx(checkpoint.txid);
    const psbts = new Map([
        [tree.txid, tree.psbt],
        [checkpoint.txid, checkpoint.psbt],
        [ark.txid, ark.psbt],
    ]);
    const chain = [
        link(ark.txid, ChainTxType.ARK, [checkpoint.txid]),
        link(checkpoint.txid, ChainTxType.CHECKPOINT, [`${tree.txid}:0`]),
        link(tree.txid, ChainTxType.TREE, [COMMITMENT]),
        link(COMMITMENT, ChainTxType.COMMITMENT, []),
    ];
    return { tree, checkpoint, ark, psbts, chain };
}

describe("Unroll.Session preconfirmed chain", () => {
    it("broadcasts the tree, then the checkpoint, then the ark tx", async () => {
        const { tree, checkpoint, ark, psbts, chain } = preconfirmedChain();
        const confirmed = new Set<string>([COMMITMENT]);
        const session = sessionFor(chain, psbts, (txid) =>
            confirmed.has(txid) ? "confirmed" : "missing",
        );

        const first = await session.next();
        expect(first.type).toBe(Unroll.StepType.UNROLL);
        if (first.type !== Unroll.StepType.UNROLL) throw new Error("expected unroll");
        expect(first.tx.id).toBe(tree.txid);

        confirmed.add(tree.txid);
        const second = await session.next();
        expect(second.type).toBe(Unroll.StepType.UNROLL);
        if (second.type !== Unroll.StepType.UNROLL) throw new Error("expected unroll");
        expect(second.tx.id).toBe(checkpoint.txid);

        confirmed.add(checkpoint.txid);
        const third = await session.next();
        expect(third.type).toBe(Unroll.StepType.UNROLL);
        if (third.type !== Unroll.StepType.UNROLL) throw new Error("expected unroll");
        expect(third.tx.id).toBe(ark.txid);
        expect(third.tx.getInput(0).finalScriptWitness?.length).toBeGreaterThan(0);

        confirmed.add(ark.txid);
        const done = await session.next();
        expect(done.type).toBe(Unroll.StepType.DONE);
    });

    it("waits while the tree is in the mempool", async () => {
        const { tree, psbts, chain } = preconfirmedChain();
        const session = sessionFor(chain, psbts, (txid) => {
            if (txid === COMMITMENT) return "confirmed";
            if (txid === tree.txid) return "mempool";
            return "missing";
        });

        const step = await session.next();
        expect(step.type).toBe(Unroll.StepType.WAIT);
        if (step.type !== Unroll.StepType.WAIT) throw new Error("expected wait");
        expect(step.txid).toBe(tree.txid);
    });

    it("throws when the next virtual tx is missing from the indexer", async () => {
        const { psbts, chain } = preconfirmedChain();
        psbts.clear();
        const session = sessionFor(chain, psbts, (txid) =>
            txid === COMMITMENT ? "confirmed" : "missing",
        );
        await expect(session.next()).rejects.toThrow(/not found/);
    });

    it("throws when the next virtual tx is not a PSBT", async () => {
        const { tree, psbts, chain } = preconfirmedChain();
        psbts.set(tree.txid, base64.encode(new TextEncoder().encode("not-a-psbt")));
        const session = sessionFor(chain, psbts, (txid) =>
            txid === COMMITMENT ? "confirmed" : "missing",
        );
        await expect(session.next()).rejects.toThrow();
    });
});
