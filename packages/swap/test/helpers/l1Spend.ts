import * as btc from "@scure/btc-signer";

/** A spend of an L1 HTLC output that reveals `P` only when `witness` carries it: all
 * `readOnchainHtlcSpend` reads. Unsigned; nothing in a unit test checks the witness. */
export const l1Spend = (
    funding: { txid: string; vout: number; amount: bigint },
    witness: Uint8Array[],
    payoutPkScript: Uint8Array,
    fee = 400n,
) => {
    const tx = new btc.Transaction({ allowUnknownInputs: true, allowUnknownOutputs: true });
    tx.addOutput({ script: payoutPkScript, amount: funding.amount - fee });
    tx.addInput({ txid: funding.txid, index: funding.vout, finalScriptWitness: witness });
    return { txid: tx.id, txHex: tx.hex, vsize: tx.vsize, payoutAmount: funding.amount - fee };
};
