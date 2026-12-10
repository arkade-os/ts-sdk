import { describe, expect, it } from "vitest";
import { base64, hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import { asset, Extension, Transaction, UnknownPacket } from "@arkade-os/sdk";
import {
    bindingFromOffer,
    decodeOffer,
    encodeOffer,
    offerContract,
    Offer,
    OFFER_PACKET_TYPE,
    recordOfferBinding,
    type OfferBinding,
} from "../src/offer";
import {
    ASSET_SWAP_DIRECTED_NONCE_V2,
    assetRfqNonce,
    type AssetSwapContractVersion,
} from "../src/program";
import {
    classifyDepositSpend,
    classifySpend,
    packetRecoverySource,
    restoreAssetSwaps,
    spendTxidsOf,
    type OfferRecoverySource,
    type RestoreIndexer,
    type Tx,
} from "../src/restore";
import type { AssetSwap } from "../src/store";

const ASSET_ID = "f1".repeat(34);
const OTHER_ASSET_ID = "a2".repeat(34);

// real points: the covenant is compiled for every fixture, so the offer's
// swapPkScript is the script the spends below are classified against
const key = (seed: string) => schnorr.getPublicKey(hex.decode(seed.repeat(32)));
const OPERATOR_KEY = key("11");
const MAKER_KEY = key("22");
const EMULATOR_KEY = key("33");
// a real taproot output key: the spend psbts below pay it, and @scure rejects
// a script whose key is not a point
const MAKER_PK_SCRIPT = new Uint8Array([0x51, 0x20, ...key("55")]);

const makeOffer = (
    side: "want-asset" | "want-btc",
    wantAmount: bigint,
    /** Present adds the exit closure, so the offer compiles to three leaves. */
    exitDelay?: { type: "blocks" | "seconds"; value: bigint },
): Offer => {
    const binding: Omit<Offer, "swapPkScript"> = {
        wantAmount,
        ...(side === "want-asset"
            ? { wantAsset: asset.AssetId.fromString(ASSET_ID) }
            : { offerAsset: asset.AssetId.fromString(ASSET_ID) }),
        makerPkScript: MAKER_PK_SCRIPT,
        makerPublicKey: MAKER_KEY,
        emulatorPubkey: EMULATOR_KEY,
        ...(exitDelay ? { exitDelay } : {}),
    };
    return {
        ...binding,
        swapPkScript: offerContract(binding, OPERATOR_KEY).pkScript,
    };
};

/** `makeOffer`'s terms quoted to one taker, under asset-swap-directed-nonce-v2. */
const directedOffer = (...args: Parameters<typeof makeOffer>): Offer => {
    const { swapPkScript: _, ...terms } = makeOffer(...args);
    const bound = { ...terms, taker: key("66"), nonce: assetRfqNonce("cd".repeat(32)) };
    const script = offerContract(bound, OPERATOR_KEY, ASSET_SWAP_DIRECTED_NONCE_V2);
    return { ...bound, swapPkScript: script.pkScript };
};

const scriptOf = (offer: Offer) => hex.encode(offer.swapPkScript);

const nonceBound = (version: AssetSwapContractVersion, emulatorPubkey = EMULATOR_KEY) => {
    const { swapPkScript: _, ...terms } = makeOffer("want-asset", BigInt(992));
    const nonce = assetRfqNonce("cd".repeat(32));
    const bound = { ...terms, emulatorPubkey, taker: key("66"), nonce };
    const script = offerContract(bound, OPERATOR_KEY, version);
    const offer: Offer = { ...bound, swapPkScript: script.pkScript };
    return { offer, script };
};

/** A funding PSBT: covenant output + the offer packet in the extension. */
const fundingPsbt = (offer: Offer): { psbt: string; txid: string } => {
    const tx = new Transaction({ allowUnknownOutputs: true });
    tx.addInput({ txid: new Uint8Array(32), index: 0 });
    tx.addOutput({ script: offer.swapPkScript, amount: BigInt(10_000) });
    const payload = encodeOffer(offer);
    const ext = Extension.create([new UnknownPacket(OFFER_PACKET_TYPE, payload)]).txOut();
    tx.addOutput({ script: ext.script, amount: ext.amount });
    return { psbt: base64.encode(tx.toPSBT()), txid: tx.id };
};

/**
 * A spend of one or more deposits, each input carrying the covenant leaf it
 * took. This is what the classifier reads: `cancel` and `exit` return the
 * deposit, `fulfill` is the solver paying for it.
 */
const spendPsbt = (
    spends: {
        offer: Offer;
        deposit: { txid: string; vout: number };
        via: "cancel" | "fulfill" | "exit";
        script?: ReturnType<typeof offerContract>;
    }[],
): { psbt: string; txid: string } => {
    const tx = new Transaction({ allowUnknownOutputs: true, allowUnknownInputs: true });
    for (const { offer, deposit, via, script } of spends) {
        const compiled = script ?? offerContract(offer, OPERATOR_KEY);
        const leaf = compiled.functionByName(via)!.tapLeafScript;
        tx.addInput({
            txid: hex.decode(deposit.txid),
            index: deposit.vout,
            tapLeafScript: [leaf],
        });
    }
    tx.addOutput({ script: MAKER_PK_SCRIPT, amount: BigInt(9_000) });
    return { psbt: base64.encode(tx.toPSBT()), txid: tx.id };
};

const walletTx = (redeemTxid: string, type: string, overrides: Partial<Tx> = {}): Tx => ({
    boardingTxid: "",
    createdAt: 1_700_000_000,
    redeemTxid,
    roundTxid: "",
    type,
    ...overrides,
});

type FakeIndexer = RestoreIndexer & { calls: string[][] };

// typed against the production contract so a change to RestoreIndexer breaks
// these fakes at compile time instead of leaving them on a stale shape
const makeIndexer = (psbts: { psbt: string; txid: string }[], vtxos: any[]): FakeIndexer => {
    const calls: string[][] = [];
    const byTxid = new Map(psbts.map((p) => [p.txid, p.psbt]));
    return {
        calls,
        getVirtualTxs: async (txids: string[]) => {
            calls.push(txids);
            return { txs: txids.map((id) => byTxid.get(id)).filter(Boolean) as string[] };
        },
        getVtxos: async () => ({ vtxos }),
    } as unknown as FakeIndexer;
};

const depositVtxo = (offer: Offer, txid: string, extra: Record<string, unknown> = {}) => ({
    txid,
    vout: 0,
    script: scriptOf(offer),
    value: 10_000,
    createdAt: new Date(1_700_000_000_000),
    isSpent: false,
    isSwept: false,
    isPreconfirmed: false,
    spentBy: "",
    arkTxId: "",
    commitmentTxIds: [],
    ...extra,
});

const spentVtxo = (offer: Offer, txid: string, spentBy: string, extra = {}) =>
    depositVtxo(offer, txid, { isSpent: true, spentBy, ...extra });

const scan = (
    indexer: RestoreIndexer,
    txs: Tx[],
    existingIds = new Set<string>(),
    scanned?: Set<string>,
) => restoreAssetSwaps(indexer, txs, existingIds, { operatorPubkey: OPERATOR_KEY, scanned });

describe("classifySpend", () => {
    it("reads the leaf, not what the transaction moved", async () => {
        // the case a net-delta reading gets wrong: an asset offer's cancel takes
        // the asset out of the covenant and puts the same asset back, so every
        // wallet-level asset figure nets to zero and looks exactly like a fill
        const offer = directedOffer("want-btc", BigInt(21_000));
        const deposit = { txid: "ab".repeat(32), vout: 0 };
        const cancel = spendPsbt([{ offer, deposit, via: "cancel" }]);
        const fill = spendPsbt([{ offer, deposit, via: "fulfill" }]);

        const parse = (psbt: string) => Transaction.fromPSBT(base64.decode(psbt));
        expect(classifySpend(offer, OPERATOR_KEY, parse(cancel.psbt), deposit)).toBe("cancelled");
        expect(classifySpend(offer, OPERATOR_KEY, parse(fill.psbt), deposit)).toBe("fulfilled");
    });

    it("reads the leaf off a binding as off the offer, a directed one included", () => {
        const undirected = makeOffer("want-asset", BigInt(21_000));
        const { offer: directed } = nonceBound(ASSET_SWAP_DIRECTED_NONCE_V2);
        const deposit = { txid: "ab".repeat(32), vout: 0 };
        const parse = (psbt: string) => Transaction.fromPSBT(base64.decode(psbt));
        for (const offer of [undirected, directed]) {
            const binding = bindingFromOffer(offer, OPERATOR_KEY);
            const cancel = parse(spendPsbt([{ offer, deposit, via: "cancel" }]).psbt);
            const fill = parse(spendPsbt([{ offer, deposit, via: "fulfill" }]).psbt);
            expect(classifySpend(binding, OPERATOR_KEY, cancel, deposit)).toBe("cancelled");
            expect(classifySpend(binding, OPERATOR_KEY, fill, deposit)).toBe("fulfilled");
            expect(classifyDepositSpend(binding, key("44"), [fill], deposit)).toBe("fulfilled");
        }
    });

    it("reports a unilateral exit as cancelled — the deposit came back either way", async () => {
        // An unclassified exit would be worse than imprecise: no status is
        // written, so the swap stays `pending`, the restore scan re-queues it
        // forever, and retireOfferContract never runs — leaving a dead script
        // in the subscription and the failsafe poll for the wallet's lifetime.
        const offer = directedOffer("want-btc", BigInt(21_000), {
            type: "blocks",
            value: BigInt(144),
        });
        const deposit = { txid: "ab".repeat(32), vout: 0 };
        const parse = (psbt: string) => Transaction.fromPSBT(base64.decode(psbt));

        const exit = spendPsbt([{ offer, deposit, via: "exit" }]);
        expect(classifySpend(offer, OPERATOR_KEY, parse(exit.psbt), deposit)).toBe("cancelled");

        // the other two leaves still answer for themselves on a 3-leaf offer
        const cancel = spendPsbt([{ offer, deposit, via: "cancel" }]);
        const fill = spendPsbt([{ offer, deposit, via: "fulfill" }]);
        expect(classifySpend(offer, OPERATOR_KEY, parse(cancel.psbt), deposit)).toBe("cancelled");
        expect(classifySpend(offer, OPERATOR_KEY, parse(fill.psbt), deposit)).toBe("fulfilled");
    });

    it("leaves an exit-less offer with nothing to match the exit leaf against", async () => {
        // functionByName("exit") is undefined there, and a filter that let an
        // undefined leaf through would match any spend carrying no tapleaf
        const withExit = directedOffer("want-btc", BigInt(21_000), {
            type: "blocks",
            value: BigInt(144),
        });
        const withoutExit = directedOffer("want-btc", BigInt(21_000));
        const deposit = { txid: "ab".repeat(32), vout: 0 };
        const exitSpend = Transaction.fromPSBT(
            base64.decode(spendPsbt([{ offer: withExit, deposit, via: "exit" }]).psbt),
        );
        // the exit leaf of a DIFFERENT covenant is not this offer's route back
        expect(classifySpend(withoutExit, OPERATOR_KEY, exitSpend, deposit)).toBe("indeterminate");
    });

    it("classifies each deposit by its own input when one tx spends several", async () => {
        // a solver batching fills, or any tx touching two of a maker's offers:
        // per-input leaves answer per deposit, where a transaction-level rollup
        // would give both deposits the same answer
        const cancelled = directedOffer("want-btc", BigInt(21_000));
        const filled = directedOffer("want-btc", BigInt(22_000));
        const a = { txid: "ab".repeat(32), vout: 0 };
        const b = { txid: "cd".repeat(32), vout: 1 };
        const { psbt } = spendPsbt([
            { offer: cancelled, deposit: a, via: "cancel" },
            { offer: filled, deposit: b, via: "fulfill" },
        ]);
        const parsed = Transaction.fromPSBT(base64.decode(psbt));

        expect(classifySpend(cancelled, OPERATOR_KEY, parsed, a)).toBe("cancelled");
        expect(classifySpend(filled, OPERATOR_KEY, parsed, b)).toBe("fulfilled");
    });

    it("classifies across both halves of a real spend, where only the checkpoint holds the outpoint", async () => {
        // the shape regtest produces: `spentBy` is the checkpoint, which takes
        // the deposit outpoint and carries the covenant leaf, and `arkTxId`
        // spends the checkpoint's output — same leaf, different outpoint. A
        // classifier handed only the ark tx answers `indeterminate` for every
        // real spend, which is precisely the bug the e2e caught.
        const offer = directedOffer("want-btc", BigInt(21_000));
        const deposit = { txid: "ab".repeat(32), vout: 0 };
        const checkpoint = spendPsbt([{ offer, deposit, via: "cancel" }]);
        // the ark tx spends the checkpoint, not the deposit
        const arkTx = spendPsbt([
            { offer, deposit: { txid: checkpoint.txid, vout: 0 }, via: "cancel" },
        ]);
        const parse = (psbt: string) => Transaction.fromPSBT(base64.decode(psbt));

        expect(classifySpend(offer, OPERATOR_KEY, parse(arkTx.psbt), deposit)).toBe(
            "indeterminate",
        );
        expect(classifyDepositSpend(offer, OPERATOR_KEY, [parse(arkTx.psbt)], deposit)).toBe(
            "indeterminate",
        );
        // given both, the checkpoint answers
        expect(
            classifyDepositSpend(
                offer,
                OPERATOR_KEY,
                [parse(checkpoint.psbt), parse(arkTx.psbt)],
                deposit,
            ),
        ).toBe("cancelled");
    });

    it("orders the candidate txids checkpoint-first", () => {
        expect(spendTxidsOf({ spentBy: "ck", arkTxId: "ark" })).toEqual(["ck", "ark"]);
        expect(spendTxidsOf({ arkTxId: "ark" })).toEqual(["ark"]);
        expect(spendTxidsOf({})).toEqual([]);
    });

    it("is indeterminate for a wrong server key or a spend by neither leaf", async () => {
        const offer = directedOffer("want-asset", BigInt(992));
        const deposit = { txid: "ab".repeat(32), vout: 0 };
        const { psbt } = spendPsbt([{ offer, deposit, via: "cancel" }]);
        const parsed = Transaction.fromPSBT(base64.decode(psbt));

        // a rotated server key rebuilds a different covenant: say so rather than
        // classify against a script the deposit was never funded to
        expect(classifySpend(offer, key("44"), parsed, deposit)).toBe("indeterminate");
        // right tx, wrong outpoint — the deposit is not among its inputs
        expect(classifySpend(offer, OPERATOR_KEY, parsed, { txid: "ef".repeat(32), vout: 0 })).toBe(
            "indeterminate",
        );
    });
});

describe("restoreAssetSwaps", () => {
    it("rebuilds a fulfilled BTC->asset swap from the funding tx offer packet and its spend", async () => {
        const offer = directedOffer("want-asset", BigInt(992));
        const funding = fundingPsbt(offer);
        const fill = spendPsbt([
            { offer, deposit: { txid: funding.txid, vout: 0 }, via: "fulfill" },
        ]);
        const txs = [
            walletTx(funding.txid, "sent"),
            walletTx(fill.txid, "received", { createdAt: 1_700_000_100 }),
        ];
        const indexer = makeIndexer([funding, fill], [spentVtxo(offer, funding.txid, fill.txid)]);

        const { restored } = await scan(indexer, txs);

        expect(restored).toHaveLength(1);
        expect(restored[0]).toMatchObject({
            id: funding.txid,
            fundingTxid: funding.txid,
            fromAsset: "btc",
            toAsset: ASSET_ID,
            fromAmount: "10000",
            toAmount: "992",
            swapPkScript: scriptOf(offer),
            binding: recordOfferBinding(bindingFromOffer(offer, OPERATOR_KEY)),
            status: "fulfilled",
            spentTxid: fill.txid,
            createdAt: 1_700_000_000_000,
            completedAt: 1_700_000_100_000,
        });
    });

    it("rebuilds a directed swap from its packet as a binding, with no TLV kept", async () => {
        const { offer } = nonceBound(ASSET_SWAP_DIRECTED_NONCE_V2);
        const funding = fundingPsbt(offer);
        const indexer = makeIndexer([funding], [depositVtxo(offer, funding.txid)]);

        const { restored } = await scan(indexer, [walletTx(funding.txid, "sent")]);

        expect(restored).toHaveLength(1);
        expect(restored[0].offerHex).toBeUndefined();
        expect(restored[0].binding).toEqual(
            recordOfferBinding(bindingFromOffer(offer, OPERATOR_KEY)),
        );
        expect(restored[0].status).toBe("pending");
    });

    it("marks a spend that took the cancel leaf as cancelled", async () => {
        const offer = directedOffer("want-asset", BigInt(992));
        const funding = fundingPsbt(offer);
        const cancel = spendPsbt([
            { offer, deposit: { txid: funding.txid, vout: 0 }, via: "cancel" },
        ]);
        const txs = [walletTx(funding.txid, "sent"), walletTx(cancel.txid, "received")];
        const indexer = makeIndexer(
            [funding, cancel],
            [spentVtxo(offer, funding.txid, cancel.txid)],
        );

        const {
            restored: [restored],
        } = await scan(indexer, txs);

        expect(restored).toMatchObject({ status: "cancelled", spentTxid: cancel.txid });
        expect(restored.completedAt).toBeUndefined();
    });

    it("marks an asset->BTC cancel as cancelled, though it returns the deposit asset", async () => {
        // the regression this classifier exists for: with the deposit registered
        // as a contract, the asset leaves and returns within the wallet's own
        // coins, so every net asset figure for this tx is zero — identical to a
        // fill. The leaf is not.
        const offer = directedOffer("want-btc", BigInt(21_000));
        const funding = fundingPsbt(offer);
        const cancel = spendPsbt([
            { offer, deposit: { txid: funding.txid, vout: 0 }, via: "cancel" },
        ]);
        const vtxo = spentVtxo(offer, funding.txid, cancel.txid, {
            assets: [{ assetId: ASSET_ID, amount: BigInt(500) }],
        });
        const indexer = makeIndexer([funding, cancel], [vtxo]);

        const {
            restored: [restored],
        } = await scan(indexer, [walletTx(funding.txid, "sent")]);

        expect(restored).toMatchObject({ status: "cancelled", fromAsset: ASSET_ID });
    });

    it("rebuilds an asset->BTC swap with the deposit amount from the covenant vtxo assets", async () => {
        const offer = directedOffer("want-btc", BigInt(21_000));
        const funding = fundingPsbt(offer);
        const fill = spendPsbt([
            { offer, deposit: { txid: funding.txid, vout: 0 }, via: "fulfill" },
        ]);
        const vtxo = spentVtxo(offer, funding.txid, fill.txid, {
            assets: [{ assetId: ASSET_ID, amount: BigInt(500) }],
        });
        const indexer = makeIndexer([funding, fill], [vtxo]);

        const {
            restored: [restored],
        } = await scan(indexer, [walletTx(funding.txid, "sent"), walletTx(fill.txid, "received")]);

        expect(restored).toMatchObject({
            fromAsset: ASSET_ID,
            toAsset: "btc",
            fromAmount: "500",
            toAmount: "21000",
            status: "fulfilled",
        });
    });

    it("rebuilds an asset<->asset swap, deposit identified by the funding rider", async () => {
        // a want-asset offer whose funding vtxo carries a different asset: the
        // TLV names no deposit, so its identity comes from the vtxo's own rider
        const offer = directedOffer("want-asset", BigInt(992)); // wants ASSET_ID
        const funding = fundingPsbt(offer);
        const fill = spendPsbt([
            { offer, deposit: { txid: funding.txid, vout: 0 }, via: "fulfill" },
        ]);
        const vtxo = spentVtxo(offer, funding.txid, fill.txid, {
            assets: [{ assetId: OTHER_ASSET_ID, amount: BigInt(500) }],
        });
        const indexer = makeIndexer([funding, fill], [vtxo]);

        const {
            restored: [restored],
        } = await scan(indexer, [walletTx(funding.txid, "sent"), walletTx(fill.txid, "received")]);

        expect(restored).toMatchObject({
            fromAsset: OTHER_ASSET_ID,
            toAsset: ASSET_ID,
            fromAmount: "500",
            toAmount: "992",
            status: "fulfilled",
        });
    });

    it("keeps an unspent deposit pending and a swept one recoverable", async () => {
        const offer = directedOffer("want-asset", BigInt(992));
        const funding = fundingPsbt(offer);
        for (const [extra, status] of [
            [{}, "pending"],
            [{ isSwept: true }, "recoverable"],
        ]) {
            const vtxo = depositVtxo(offer, funding.txid, extra as Record<string, unknown>);
            const indexer = makeIndexer([funding], [vtxo]);
            const {
                restored: [restored],
            } = await scan(indexer, [walletTx(funding.txid, "sent")]);
            expect(restored.status).toBe(status);
            expect(restored.spentTxid).toBeUndefined();
        }
    });

    describe("a swept deposit settled in a round", () => {
        // arkd's shape for it: no forfeit, so no `spentBy`/`arkTxId`, and `isSwept` stays set.
        const ROUND = "c0".repeat(32);
        const recovered = (offer: Offer, txid: string) =>
            depositVtxo(offer, txid, { isSwept: true, isSpent: true, settledBy: ROUND });

        it("is cancelled when the round is in the wallet's history", async () => {
            const offer = directedOffer("want-asset", BigInt(992));
            const funding = fundingPsbt(offer);
            const indexer = makeIndexer([funding], [recovered(offer, funding.txid)]);

            const result = await scan(indexer, [
                walletTx(funding.txid, "sent"),
                walletTx("", "received", { roundTxid: ROUND }),
            ]);

            expect(result.restored).toMatchObject([{ status: "cancelled", spentTxid: ROUND }]);
            expect(result.scannedTxids).toEqual([funding.txid]);
        });

        it("is cancelled when the wallet ran the round, though history lacks it", async () => {
            const offer = directedOffer("want-asset", BigInt(992));
            const funding = fundingPsbt(offer);
            const indexer = makeIndexer([funding], [recovered(offer, funding.txid)]);

            const result = await restoreAssetSwaps(
                indexer,
                [walletTx(funding.txid, "sent")],
                new Set(),
                { operatorPubkey: OPERATOR_KEY, recoveredIn: new Set([ROUND]) },
            );

            expect(result.restored).toMatchObject([{ status: "cancelled", spentTxid: ROUND }]);
        });

        it("is left unscanned when the round is not the wallet's", async () => {
            const offer = directedOffer("want-asset", BigInt(992));
            const funding = fundingPsbt(offer);
            const indexer = makeIndexer([funding], [recovered(offer, funding.txid)]);

            const result = await scan(indexer, [walletTx(funding.txid, "sent")]);

            expect(result).toEqual({ restored: [], scannedTxids: [] });
        });
    });

    it("classifies a swept deposit's offchain spend rather than reading it recoverable", async () => {
        const offer = directedOffer("want-asset", BigInt(992));
        const funding = fundingPsbt(offer);
        const cancel = spendPsbt([
            { offer, deposit: { txid: funding.txid, vout: 0 }, via: "cancel" },
        ]);
        const indexer = makeIndexer(
            [funding, cancel],
            [spentVtxo(offer, funding.txid, cancel.txid, { isSwept: true })],
        );

        const result = await scan(indexer, [walletTx(funding.txid, "sent")]);

        expect(result.restored).toMatchObject([{ status: "cancelled", spentTxid: cancel.txid }]);
    });

    it("leaves a spend it cannot classify unscanned, rather than guessing", async () => {
        // the spender is not fetchable yet. Persisting a guess here is what made
        // a mislabel permanent: a stored swap is skipped by every later scan.
        const offer = directedOffer("want-asset", BigInt(992));
        const funding = fundingPsbt(offer);
        const indexer = makeIndexer([funding], [spentVtxo(offer, funding.txid, "not-fetchable")]);

        const result = await scan(indexer, [walletTx(funding.txid, "sent")]);

        expect(result).toEqual({ restored: [], scannedTxids: [] });

        // once the spender is fetchable the same candidate resolves
        const cancel = spendPsbt([
            { offer, deposit: { txid: funding.txid, vout: 0 }, via: "cancel" },
        ]);
        const later = makeIndexer([funding, cancel], [spentVtxo(offer, funding.txid, cancel.txid)]);
        const retry = await scan(later, [walletTx(funding.txid, "sent")]);
        expect(retry.restored).toMatchObject([{ status: "cancelled" }]);
        expect(retry.scannedTxids).toEqual([funding.txid]);
    });

    it("skips sent txs without an offer packet and already-known swaps", async () => {
        const offer = directedOffer("want-asset", BigInt(992));
        const funding = fundingPsbt(offer);
        const plainTx = new Transaction({ allowUnknownOutputs: true });
        plainTx.addInput({ txid: new Uint8Array(32), index: 1 });
        plainTx.addOutput({ script: offer.swapPkScript, amount: BigInt(500) });
        const plain = { psbt: base64.encode(plainTx.toPSBT()), txid: plainTx.id };

        // known id: never fetched, never restored
        const known = await scan(
            makeIndexer([funding], []),
            [walletTx(funding.txid, "sent")],
            new Set([funding.txid]),
        );
        expect(known).toEqual({ restored: [], scannedTxids: [] });

        // plain sends and received txs produce nothing
        const indexer = makeIndexer([plain], []);
        const result = await scan(indexer, [
            walletTx(plainTx.id, "sent"),
            walletTx("other", "received"),
        ]);
        expect(result.restored).toEqual([]);
        expect(result.scannedTxids).toEqual([plainTx.id]);
        expect(indexer.calls).toEqual([[plainTx.id]]);
    });

    it("never re-fetches txids that already got an authoritative answer", async () => {
        const offer = directedOffer("want-asset", BigInt(992));
        const funding = fundingPsbt(offer);
        const indexer = makeIndexer([funding], []);

        const result = await scan(
            indexer,
            [walletTx(funding.txid, "sent")],
            new Set(),
            new Set([funding.txid]),
        );

        expect(result).toEqual({ restored: [], scannedTxids: [] });
        expect(indexer.calls).toEqual([]);
    });

    it("leaves a txid unscanned while the declared deposit asset is missing from the vtxo", async () => {
        // a want-btc offer's TLV names the deposit asset; if the indexer hasn't
        // attached the rider yet, persisting now would burn a zero-amount record
        const offer = directedOffer("want-btc", BigInt(21_000));
        const funding = fundingPsbt(offer);
        const indexer = makeIndexer([funding], [spentVtxo(offer, funding.txid, "fill-txid")]);

        const result = await scan(indexer, [walletTx(funding.txid, "sent")]);

        expect(result).toEqual({ restored: [], scannedTxids: [] });
    });

    it("leaves a txid unscanned when its psbt is missing from the response", async () => {
        // two candidates requested, the indexer answers for only one: the missing
        // txid must stay unscanned or its swap could never be restored
        const offer = directedOffer("want-asset", BigInt(992));
        const funding = fundingPsbt(offer);
        const fill = spendPsbt([
            { offer, deposit: { txid: funding.txid, vout: 0 }, via: "fulfill" },
        ]);
        const indexer = makeIndexer([funding, fill], [spentVtxo(offer, funding.txid, fill.txid)]);

        const result = await scan(indexer, [
            walletTx(funding.txid, "sent"),
            walletTx("unanswered", "sent"),
        ]);

        expect(result.restored).toHaveLength(1);
        expect(result.scannedTxids).toEqual([funding.txid]);
    });

    it("leaves a txid unscanned while its funding vtxo is not yet indexed", async () => {
        // the offer packet is there but getVtxos lags behind the tx feed: marking
        // the txid scanned now would permanently orphan a still-pending swap
        const offer = directedOffer("want-asset", BigInt(992));
        const funding = fundingPsbt(offer);
        const indexer = makeIndexer([funding], []);

        const result = await scan(indexer, [walletTx(funding.txid, "sent")]);

        expect(result).toEqual({ restored: [], scannedTxids: [] });

        // once the indexer catches up, the same candidate restores normally
        const caughtUp = makeIndexer([funding], [depositVtxo(offer, funding.txid)]);
        const retry = await scan(caughtUp, [walletTx(funding.txid, "sent")]);
        expect(retry.restored).toHaveLength(1);
        expect(retry.scannedTxids).toEqual([funding.txid]);
    });

    it("leaves a failed fetch unscanned so it retries on a later scan", async () => {
        const funding = fundingPsbt(directedOffer("want-asset", BigInt(992)));
        const indexer = {
            getVirtualTxs: async () => {
                throw new Error("indexer down");
            },
            getVtxos: async () => ({ vtxos: [] }),
        } as any;

        const result = await scan(indexer, [walletTx(funding.txid, "sent")]);

        expect(result).toEqual({ restored: [], scannedTxids: [] });
    });

    it("keeps one chunk's failure from marking another chunk's txids scanned", async () => {
        // TXS_PER_REQUEST is 50, so 51 candidates split into two requests. If a
        // failed chunk let its txids be marked scanned, those swaps could never
        // be rebuilt — later scans skip answered txids.
        const offers = Array.from({ length: 51 }, (_, i) =>
            directedOffer("want-asset", BigInt(1_000 + i)),
        );
        const funded = offers.map((offer) => ({ offer, ...fundingPsbt(offer) }));
        const firstChunk = funded.slice(0, 50);
        const lastTxid = funded[50].txid;
        const byTxid = new Map(funded.map((f) => [f.txid, f.psbt]));

        const indexer = {
            getVirtualTxs: async (txids: string[]) => {
                if (txids.includes(lastTxid)) throw new Error("indexer down for this chunk");
                return { txs: txids.map((id) => byTxid.get(id)).filter(Boolean) as string[] };
            },
            getVtxos: async () => ({
                vtxos: funded.map((f) => depositVtxo(f.offer, f.txid)),
            }),
        } as unknown as FakeIndexer;

        const result = await scan(
            indexer,
            funded.map((f) => walletTx(f.txid, "sent")),
        );

        expect(result.restored).toHaveLength(50);
        expect(result.scannedTxids).toHaveLength(50);
        expect(result.scannedTxids).not.toContain(lastTxid);
        expect(new Set(result.scannedTxids)).toEqual(new Set(firstChunk.map((f) => f.txid)));
    });

    it("names the covenant's own address when given the network prefix", async () => {
        const offer = directedOffer("want-asset", BigInt(992));
        const funding = fundingPsbt(offer);
        const txs = [walletTx(funding.txid, "sent")];
        const indexer = makeIndexer([funding], [depositVtxo(offer, funding.txid)]);

        const named = await restoreAssetSwaps(indexer, txs, new Set(), {
            operatorPubkey: OPERATOR_KEY,
            hrp: "tark",
        });
        expect(named.restored[0]?.swapAddress).toBe(
            offerContract(offer, OPERATOR_KEY).address("tark", OPERATOR_KEY).encode(),
        );
        expect((await scan(indexer, txs)).restored[0]?.swapAddress).toBe("");
    });

    it("leaves a deposit unresolved when the operator key does not rebuild the funded script", async () => {
        const offer = directedOffer("want-asset", BigInt(992));
        const funding = fundingPsbt(offer);
        const txs = [walletTx(funding.txid, "sent")];
        const indexer = makeIndexer([funding], [depositVtxo(offer, funding.txid)]);
        const rotated = key("99");

        const result = await restoreAssetSwaps(indexer, txs, new Set(), {
            operatorPubkey: rotated,
            hrp: "tark",
        });
        expect(result).toEqual({ restored: [], scannedTxids: [] });

        const swept = makeIndexer([funding], [depositVtxo(offer, funding.txid, { isSwept: true })]);
        expect(
            await restoreAssetSwaps(swept, txs, new Set(), {
                operatorPubkey: rotated,
                hrp: "tark",
            }),
        ).toEqual({ restored: [], scannedTxids: [] });
    });
});

describe("restoreAssetSwaps — recovery sources", () => {
    const fundedWith = (offer: Offer, packets: UnknownPacket[] = []) => {
        const tx = new Transaction({ allowUnknownOutputs: true });
        tx.addInput({ txid: new Uint8Array(32).fill(9), index: packets.length });
        tx.addOutput({ script: offer.swapPkScript, amount: BigInt(10_000) });
        if (packets.length > 0) {
            const ext = Extension.create(packets).txOut();
            tx.addOutput({ script: ext.script, amount: ext.amount });
        }
        return { psbt: base64.encode(tx.toPSBT()), txid: tx.id };
    };
    const knowing = (fundingTxid: string, binding: OfferBinding): OfferRecoverySource => ({
        name: "backup",
        discover: async ({ candidateTxids }) => ({
            found: candidateTxids.includes(fundingTxid) ? [{ fundingTxid, binding }] : [],
            declined: [],
        }),
    });
    const restoreWith = (indexer: RestoreIndexer, txid: string, sources: OfferRecoverySource[]) =>
        restoreAssetSwaps(indexer, [walletTx(txid, "sent")], new Set(), {
            operatorPubkey: OPERATOR_KEY,
            sources,
        });

    it("restores a deposit another source knows and the packet scan does not", async () => {
        const { offer } = nonceBound(ASSET_SWAP_DIRECTED_NONCE_V2);
        const funding = fundedWith(offer);
        const binding = bindingFromOffer(offer, OPERATOR_KEY);
        const indexer = makeIndexer([funding], [depositVtxo(offer, funding.txid)]);

        const { restored, scannedTxids } = await restoreWith(indexer, funding.txid, [
            packetRecoverySource(indexer),
            knowing(funding.txid, binding),
        ]);

        expect(restored).toMatchObject([
            { fundingTxid: funding.txid, status: "pending", binding: recordOfferBinding(binding) },
        ]);
        expect(scannedTxids).toEqual([funding.txid]);
    });

    it("leaves an undecodable packet for a later build, and marks no packet or a foreign one scanned", async () => {
        const offer = directedOffer("want-asset", BigInt(992));
        const garbled = fundedWith(offer, [
            new UnknownPacket(OFFER_PACKET_TYPE, Uint8Array.of(0x06, 0, 1, 0)),
        ]);
        const foreign = fundedWith(directedOffer("want-asset", BigInt(993)), [
            new UnknownPacket(0x7f, Uint8Array.of(1)),
        ]);
        const plain = fundedWith(directedOffer("want-asset", BigInt(994)));
        const funded = [garbled, foreign, plain];
        const indexer = makeIndexer(funded, []);

        const result = await scan(
            indexer,
            funded.map((f) => walletTx(f.txid, "sent")),
        );

        expect(result.restored).toEqual([]);
        expect(new Set(result.scannedTxids)).toEqual(new Set([foreign.txid, plain.txid]));
    });

    it("keeps the first source's answer when two know the same deposit", async () => {
        const offer = directedOffer("want-asset", BigInt(992));
        const funding = fundingPsbt(offer);
        const indexer = makeIndexer([funding], [depositVtxo(offer, funding.txid)]);
        const other = bindingFromOffer(directedOffer("want-asset", BigInt(1)), OPERATOR_KEY);

        const { restored } = await restoreWith(indexer, funding.txid, [
            packetRecoverySource(indexer),
            knowing(funding.txid, other),
        ]);

        expect(restored).toMatchObject([
            { binding: recordOfferBinding(bindingFromOffer(offer, OPERATOR_KEY)) },
        ]);
    });

    it("still restores from the packet when another source throws", async () => {
        const offer = directedOffer("want-asset", BigInt(992));
        const funding = fundingPsbt(offer);
        const indexer = makeIndexer([funding], [depositVtxo(offer, funding.txid)]);
        const broken: OfferRecoverySource = {
            name: "broken",
            discover: async () => {
                throw new Error("backup unreachable");
            },
        };

        const { restored } = await restoreWith(indexer, funding.txid, [
            broken,
            packetRecoverySource(indexer),
        ]);

        expect(restored).toHaveLength(1);
    });

    // A source's binding is proven by the deposit at its script; the packet bytes it sends beside
    // it are not, and a v2 record is rebuilt from those bytes.
    const answering = (found: Awaited<ReturnType<OfferRecoverySource["discover"]>>["found"]) => ({
        name: "answering",
        discover: async () => ({ found, declined: [] }),
    });

    it("persists no packet that does not encode the binding it came with", async () => {
        const offer = makeOffer("want-asset", BigInt(992));
        const funding = fundedWith(offer);
        const binding = bindingFromOffer(offer, OPERATOR_KEY);
        const tampered = hex.encode(encodeOffer({ ...offer, wantAmount: BigInt(1) }));
        const indexer = makeIndexer([funding], [depositVtxo(offer, funding.txid)]);

        const { restored, scannedTxids } = await restoreWith(indexer, funding.txid, [
            answering([{ fundingTxid: funding.txid, binding, offerHex: tampered }]),
        ]);

        expect(restored.filter((swap) => swap.offerHex === tampered)).toEqual([]);
        expect(restored).toEqual([]);
        expect(scannedTxids).toEqual([]);
    });

    it("lets a later source answer once an inconsistent answer is refused", async () => {
        const offer = makeOffer("want-asset", BigInt(992));
        const funding = fundingPsbt(offer);
        const binding = bindingFromOffer(offer, OPERATOR_KEY);
        const tampered = hex.encode(encodeOffer({ ...offer, wantAmount: BigInt(1) }));
        const indexer = makeIndexer([funding], [depositVtxo(offer, funding.txid)]);

        const { restored } = await restoreWith(indexer, funding.txid, [
            answering([{ fundingTxid: funding.txid, binding, offerHex: tampered }]),
            packetRecoverySource(indexer),
        ]);

        expect(restored).toMatchObject([{ offerHex: hex.encode(encodeOffer(offer)) }]);
    });

    it("skips an answer bound under a removed version, and keeps the rest", async () => {
        const offer = directedOffer("want-asset", BigInt(992));
        const funding = fundingPsbt(offer);
        const indexer = makeIndexer([funding], [depositVtxo(offer, funding.txid)]);
        const removed: OfferBinding = {
            ...bindingFromOffer(offer, OPERATOR_KEY),
            version: "asset-swap-directed" as never,
        };

        const { restored } = await restoreWith(indexer, funding.txid, [
            answering([{ fundingTxid: funding.txid, binding: removed }]),
            packetRecoverySource(indexer),
        ]);

        expect(restored).toMatchObject([
            { binding: recordOfferBinding(bindingFromOffer(offer, OPERATOR_KEY)) },
        ]);
    });

    it("restores a ratio-carrying solverd packet byte for byte", async () => {
        // solverd's own encoder; a binding carries no ratio, so re-encoding one would drop them
        const vector =
            "0100225120b2a1cd158c7a7e2e6346b6d2d0c323eae90d9d6b8c6e2245de4170d953e2bca6020008000000000000c350030022aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa09000800000000000000010a0008000000000000000405002251203c72addb4fdf09af94f0c94d7fe92a386a7e70cf8a1d85916386bb2535c7b1b10700203c72addb4fdf09af94f0c94d7fe92a386a7e70cf8a1d85916386bb2535c7b1b1080020466d7fcae563e5cb09a0d1870bb580344804617879a14949cf22285f1bae3f27";
        const operator = hex.decode(
            "4f355bdcb7cc0af728ef3cceb9615d90684bb5b2ca5f859ab0f0b704075871aa",
        );
        const offer = decodeOffer(hex.decode(vector));
        const funding = fundingPsbt(offer);
        const indexer = makeIndexer([funding], [depositVtxo(offer, funding.txid)]);

        const { restored } = await restoreAssetSwaps(
            indexer,
            [walletTx(funding.txid, "sent")],
            new Set(),
            {
                operatorPubkey: operator,
            },
        );

        expect(offer.ratioNum).toBe(BigInt(1));
        expect(restored).toMatchObject([{ offerHex: vector }]);
    });
});

describe("restoreAssetSwaps — reopening records the scan left pending", () => {
    const record = (
        offer: Offer,
        fundingTxid: string,
        overrides: Partial<AssetSwap> = {},
    ): AssetSwap => ({
        id: fundingTxid,
        fromAsset: "btc",
        toAsset: ASSET_ID,
        fromAmount: "10000",
        toAmount: offer.wantAmount.toString(),
        swapAddress: "",
        swapPkScript: scriptOf(offer),
        offerHex: hex.encode(encodeOffer(offer)),
        fundingTxid,
        status: "pending",
        createdAt: 1_700_000_000_000,
        ...overrides,
    });

    /** The natural call once a record exists: its id is known and its funding
     * txid has already been scanned, so only `reopen` can re-ask. */
    const reask = (indexer: RestoreIndexer, reopen: AssetSwap[], txs: Tx[] = []) =>
        restoreAssetSwaps(indexer, txs, new Set(reopen.map((s) => s.id)), {
            operatorPubkey: OPERATOR_KEY,
            scanned: new Set(reopen.map((s) => s.fundingTxid)),
            reopen,
        });

    it("re-answers a record both skip lists would otherwise block forever", async () => {
        const offer = directedOffer("want-asset", BigInt(992));
        const funding = fundingPsbt(offer);
        const fill = spendPsbt([
            { offer, deposit: { txid: funding.txid, vout: 0 }, via: "fulfill" },
        ]);
        const indexer = makeIndexer([fill], [spentVtxo(offer, funding.txid, fill.txid)]);

        const result = await reask(indexer, [record(offer, funding.txid)]);

        expect(result.restored).toMatchObject([{ status: "fulfilled", spentTxid: fill.txid }]);
    });

    it("re-answers a directed record that carries only its binding", async () => {
        const { offer } = nonceBound(ASSET_SWAP_DIRECTED_NONCE_V2);
        const funding = fundingPsbt(offer);
        const deposit = { txid: funding.txid, vout: 0 };
        const fill = spendPsbt([{ offer, deposit, via: "fulfill" }]);
        const indexer = makeIndexer([fill], [spentVtxo(offer, funding.txid, fill.txid)]);
        const binding = recordOfferBinding(bindingFromOffer(offer, OPERATOR_KEY));

        const result = await reask(indexer, [
            record(offer, funding.txid, { offerHex: undefined, binding }),
        ]);

        expect(result.restored).toMatchObject([
            { status: "fulfilled", spentTxid: fill.txid, binding },
        ]);
    });

    it("never re-fetches the funding tx: the offer comes off the record", async () => {
        const offer = directedOffer("want-asset", BigInt(992));
        const funding = fundingPsbt(offer);
        const fill = spendPsbt([
            { offer, deposit: { txid: funding.txid, vout: 0 }, via: "fulfill" },
        ]);
        const indexer = makeIndexer([funding, fill], [spentVtxo(offer, funding.txid, fill.txid)]);

        await reask(indexer, [record(offer, funding.txid)]);

        expect(indexer.calls.flat()).not.toContain(funding.txid);
        expect(indexer.calls).toEqual([[fill.txid]]);
    });

    it("keeps the stored record when the deposit is still unspent", async () => {
        const offer = directedOffer("want-asset", BigInt(992));
        const funding = fundingPsbt(offer);
        const indexer = makeIndexer([], [depositVtxo(offer, funding.txid)]);

        const result = await reask(indexer, [
            record(offer, funding.txid, { status: "cancelling", spentTxid: "cc".repeat(32) }),
        ]);

        expect(result).toEqual({ restored: [], scannedTxids: [] });
    });

    it("resolves an in-flight cancel once its deposit is spent", async () => {
        // what a `cancelling` record exists for: the user cancelled, the wallet
        // closed before the spend landed, and `reopen` is what finishes it
        const offer = directedOffer("want-asset", BigInt(992));
        const funding = fundingPsbt(offer);
        const cancel = spendPsbt([
            { offer, deposit: { txid: funding.txid, vout: 0 }, via: "cancel" },
        ]);
        const indexer = makeIndexer([cancel], [spentVtxo(offer, funding.txid, cancel.txid)]);

        const result = await reask(indexer, [
            record(offer, funding.txid, { status: "cancelling", spentTxid: cancel.txid }),
        ]);

        expect(result.restored).toMatchObject([{ status: "cancelled", spentTxid: cancel.txid }]);
        expect(result.restored[0].completedAt).toBeUndefined();
    });

    it("preserves the fields only the stored record carries", async () => {
        // a `createOffer` record knows its swap address; the scan writes ""
        const offer = directedOffer("want-asset", BigInt(992));
        const funding = fundingPsbt(offer);
        const fill = spendPsbt([
            { offer, deposit: { txid: funding.txid, vout: 0 }, via: "fulfill" },
        ]);
        const indexer = makeIndexer([fill], [spentVtxo(offer, funding.txid, fill.txid)]);

        const result = await reask(indexer, [
            record(offer, funding.txid, { swapAddress: "tark1qsomething" }),
        ]);

        expect(result.restored[0]).toMatchObject({
            swapAddress: "tark1qsomething",
            status: "fulfilled",
        });
    });

    it("answers a funding tx once when it is also a scan candidate", async () => {
        // the shape arkade-os/wallet#962 leaves behind if it adopts `reopen`
        const offer = directedOffer("want-asset", BigInt(992));
        const funding = fundingPsbt(offer);
        const fill = spendPsbt([
            { offer, deposit: { txid: funding.txid, vout: 0 }, via: "fulfill" },
        ]);
        const indexer = makeIndexer([funding, fill], [spentVtxo(offer, funding.txid, fill.txid)]);
        const open = record(offer, funding.txid);

        const result = await restoreAssetSwaps(
            indexer,
            [walletTx(funding.txid, "sent")],
            new Set(),
            {
                operatorPubkey: OPERATOR_KEY,
                reopen: [open],
            },
        );

        expect(result.restored).toHaveLength(1);
        expect(result.restored[0]).toMatchObject({ id: funding.txid, status: "fulfilled" });
    });

    it("reports a swept deposit as recoverable on the run that catches it", async () => {
        const offer = directedOffer("want-asset", BigInt(992));
        const funding = fundingPsbt(offer);
        const indexer = makeIndexer([], [depositVtxo(offer, funding.txid, { isSwept: true })]);

        const result = await reask(indexer, [record(offer, funding.txid)]);

        expect(result.restored).toMatchObject([{ status: "recoverable" }]);
    });
});

describe("a nonce deposit", () => {
    const shapes = [ASSET_SWAP_DIRECTED_NONCE_V2] as const;

    it.each(shapes)(
        "restores a %s deposit from its packet and reads its spend",
        async (version) => {
            const { offer, script } = nonceBound(version);
            const funding = fundingPsbt(offer);
            const deposit = { txid: funding.txid, vout: 0 };
            for (const [via, status] of [
                ["fulfill", "fulfilled"],
                ["cancel", "cancelled"],
            ] as const) {
                const spend = spendPsbt([{ offer, deposit, via, script }]);
                const indexer = makeIndexer(
                    [funding, spend],
                    [spentVtxo(offer, funding.txid, spend.txid)],
                );
                const { restored } = await restoreAssetSwaps(
                    indexer,
                    [walletTx(funding.txid, "sent")],
                    new Set(),
                    { operatorPubkey: OPERATOR_KEY, hrp: "tark" },
                );
                expect(restored).toMatchObject([
                    {
                        status,
                        binding: { version },
                        swapAddress: script.address("tark", OPERATOR_KEY).encode(),
                    },
                ]);
            }
        },
    );

    it.each([
        ["asset-swap-directed-nonce", assetRfqNonce("cd".repeat(32))],
        ["asset-swap-directed", undefined],
    ] as const)("leaves a deposit under the removed %s unread", async (_, nonce) => {
        const { nonce: _v2, ...directed } = nonceBound(ASSET_SWAP_DIRECTED_NONCE_V2).offer;
        const offer: Offer = {
            ...directed,
            ...(nonce && { nonce }),
            swapPkScript: makeOffer("want-asset", BigInt(992)).swapPkScript,
        };
        const funding = fundingPsbt(offer);
        const indexer = makeIndexer([funding], [depositVtxo(offer, funding.txid)]);

        expect(await scan(indexer, [walletTx(funding.txid, "sent")])).toEqual({
            restored: [],
            scannedTxids: [],
        });
    });

    it("restores a v2 deposit whose emulator key is no curve point", async () => {
        const { offer, script } = nonceBound(ASSET_SWAP_DIRECTED_NONCE_V2, new Uint8Array(32));
        const funding = fundingPsbt(offer);
        const cancel = spendPsbt([
            { offer, deposit: { txid: funding.txid, vout: 0 }, via: "cancel", script },
        ]);
        const indexer = makeIndexer(
            [funding, cancel],
            [spentVtxo(offer, funding.txid, cancel.txid)],
        );

        const { restored } = await scan(indexer, [walletTx(funding.txid, "sent")]);

        expect(restored).toMatchObject([
            { status: "cancelled", binding: { version: ASSET_SWAP_DIRECTED_NONCE_V2 } },
        ]);
    });

    it.each(shapes)("re-answers a %s record from its binding or its offerHex", async (version) => {
        const { offer, script } = nonceBound(version);
        const funding = fundingPsbt(offer);
        const fill = spendPsbt([
            { offer, deposit: { txid: funding.txid, vout: 0 }, via: "fulfill", script },
        ]);
        const indexer = makeIndexer([fill], [spentVtxo(offer, funding.txid, fill.txid)]);
        const binding = recordOfferBinding(bindingFromOffer(offer, OPERATOR_KEY));
        expect(binding.version).toBe(version);
        for (const covenant of [{ binding }, { offerHex: hex.encode(encodeOffer(offer)) }]) {
            const record: AssetSwap = {
                id: funding.txid,
                fromAsset: "btc",
                toAsset: ASSET_ID,
                fromAmount: "10000",
                toAmount: "992",
                swapAddress: "",
                swapPkScript: scriptOf(offer),
                ...covenant,
                fundingTxid: funding.txid,
                status: "pending",
                createdAt: 1_700_000_000_000,
            };
            const result = await restoreAssetSwaps(indexer, [], new Set([funding.txid]), {
                operatorPubkey: OPERATOR_KEY,
                scanned: new Set([funding.txid]),
                reopen: [record],
            });
            expect(result.restored).toMatchObject([{ status: "fulfilled", spentTxid: fill.txid }]);
        }
    });

    it("reads a nonce-v2 fill as no spend of an undirected deposit, and back", () => {
        const plain = makeOffer("want-asset", BigInt(992));
        const old = { offer: plain, script: offerContract(plain, OPERATOR_KEY) };
        const v2 = nonceBound(ASSET_SWAP_DIRECTED_NONCE_V2);
        const deposit = { txid: "ab".repeat(32), vout: 0 };
        const fillOf = ({ offer, script }: ReturnType<typeof nonceBound>) =>
            Transaction.fromPSBT(
                base64.decode(spendPsbt([{ offer, deposit, via: "fulfill", script }]).psbt),
            );
        for (const [own, other] of [
            [old, v2],
            [v2, old],
        ]) {
            for (const source of [own.offer, bindingFromOffer(own.offer, OPERATOR_KEY)]) {
                expect(classifySpend(source, OPERATOR_KEY, fillOf(own), deposit)).toBe("fulfilled");
                expect(classifySpend(source, OPERATOR_KEY, fillOf(other), deposit)).toBe(
                    "indeterminate",
                );
            }
        }
    });
});
