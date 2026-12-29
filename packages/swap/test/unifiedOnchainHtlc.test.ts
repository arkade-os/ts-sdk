import { describe, expect, it, vi } from "vitest";
import {
    CSVMultisigTapscript,
    SingleKey,
    Transaction,
    UnifiedHTLC,
    type IWallet,
    type OperatorInfo,
} from "@arkade-os/sdk";
import { hex } from "@scure/base";
import {
    claimCovenantOnchainFill,
    covenantOnchainHtlc,
    deriveCovenantOnchainSend,
    UNIFIED_ONCHAIN_CLAIM_VSIZE,
    UNIFIED_V2_CLAIM_VSIZE,
    verifyCovenantClaimFee,
    verifyCovenantOnchainWindow,
} from "../src/unifiedOnchainHtlc";
import { ONCHAIN_CLAIM_MARGIN_SECONDS, paymentHashOf, type ChainSource } from "../src/onchainHtlc";
const now = 1_800_000_000;
const preimage = new Uint8Array(32).fill(4);
const pubkey = (value: number) =>
    SingleKey.fromHex(value.toString(16).padStart(64, "0")).xOnlyPublicKey();
const operatorInfo = (server: Uint8Array) =>
    ({
        network: "regtest",
        signerPubkey: "02" + hex.encode(server),
        unilateralExitDelay: 8192n,
        forfeitPubkey: "02" + hex.encode(server),
        checkpointTapscript: hex.encode(
            CSVMultisigTapscript.encode({
                timelock: { type: "blocks", value: 10n },
                pubkeys: [server],
            }).script,
        ),
    }) as OperatorInfo;

async function quoteTerms() {
    const [sender, receiver, server] = await Promise.all([pubkey(1), pubkey(2), pubkey(3)]);
    const payoutPkScript = hex.decode("5120" + hex.encode(receiver));
    return {
        profile: {
            htlc_pubkey: hex.encode(sender),
            htlc_locktime: now + 7200,
            htlc_refund_pk_script: "5120" + hex.encode(sender),
            htlc_refund_delay: 16384,
            htlc_claim_delay: 16896,
            min_confirmations: 1,
            max_network_fee: "1000",
        },
        payoutPubkey: receiver,
        payoutPkScript,
        maxNetworkFee: 1000n,
        boardingExitDelay: 8192n,
        serverKey: server,
        paymentHash: paymentHashOf(preimage),
        l1Network: "regtest" as const,
        takeAmount: 12_000n,
    };
}

describe("unified HTLC Bitcoin leg", () => {
    it("pins the net payout, fee, and exact nine-leaf L1 address across restoration", async () => {
        const quote = await quoteTerms();
        const { htlc, htlcParams, onchainHtlc, l1Network } = deriveCovenantOnchainSend(quote);

        expect(htlc.covenant).toMatchObject({ minClaimSat: 11_000n, claimFeeCapSat: 1_000n });
        expect(UnifiedHTLC.script(htlc.covenant).leaves).toHaveLength(9);
        expect(htlc.address).toBe(
            "bcrt1p98r9ny7u40ksgvcjutxm9wjg3nrs2gwc298f7cwfzxh29c6g6ngsqxmrdj",
        );
        expect(covenantOnchainHtlc(htlcParams, onchainHtlc, quote.takeAmount, l1Network)).toEqual(
            htlc,
        );
        const repriced = deriveCovenantOnchainSend({
            ...quote,
            maxNetworkFee: 1_001n,
            profile: { ...quote.profile, max_network_fee: "1001" },
        });
        expect(repriced.htlc.address).not.toBe(htlc.address);
    });

    it.each([
        ["fee echo", { max_network_fee: "999" }, /match the request/],
        ["CLTV unit", { htlc_locktime: 600_000 }, /uint32 timestamp/],
        ["refund delay", { htlc_refund_delay: 7680 }, /invalid refund or claim delay/],
        ["claim delay", { htlc_claim_delay: 16384 }, /invalid refund or claim delay/],
        ["CSV encoding", { htlc_claim_delay: 16897 }, /BIP68/],
        ["refund output", { htlc_refund_pk_script: "0014" + "00".repeat(20) }, /P2TR/],
        ["assets", { asset: { id: "xyz", amount: "1" } }, /requires BTC/],
    ])("refuses a mismatched %s", async (_field, patch, message) => {
        const quote = await quoteTerms();
        expect(() =>
            deriveCovenantOnchainSend({
                ...quote,
                profile: { ...quote.profile, ...patch },
            }),
        ).toThrow(message);
    });

    it.each([
        ["0014" + "11".repeat(20), 330n],
        ["0020" + "22".repeat(32), 330n],
        ["a914" + "33".repeat(20) + "87", 540n],
        ["76a914" + "44".repeat(20) + "88ac", 546n],
    ] as const)("checks the dust floor for %s", async (script, dust) => {
        const quote = await quoteTerms();
        const payoutPkScript = hex.decode(script);
        const derive = (amount: bigint) =>
            deriveCovenantOnchainSend({
                ...quote,
                contractVersion: "unified-htlc-v2",
                payoutPkScript,
                takeAmount: quote.maxNetworkFee + amount,
            });
        expect(() => derive(dust - 1n)).toThrow(/relayable/);
        expect(derive(dust).htlc.covenant.minClaimSat).toBe(dust);
        expect(() => deriveCovenantOnchainSend({ ...quote, payoutPkScript })).toThrow(/version/);
    });

    it("requires both Arkade refund paths to leave enough L1 solo-refund recourse", async () => {
        const { htlc } = deriveCovenantOnchainSend(await quoteTerms());
        const terms = {
            now,
            validUntil: now + 90,
            arkadeRefundLocktime: now + 32_000,
            arkadeRefundDelay: 32_256,
            minConfirmations: 1,
            htlc,
        };
        expect(() => verifyCovenantOnchainWindow(terms)).not.toThrow();
        expect(() => verifyCovenantOnchainWindow({ ...terms, validUntil: now + 1800 })).toThrow(
            /accepted too late/,
        );
        expect(() =>
            verifyCovenantOnchainWindow({
                ...terms,
                arkadeRefundDelay: 8192,
            }),
        ).toThrow(/solo refund/);
        expect(() =>
            verifyCovenantOnchainWindow({
                ...terms,
                arkadeRefundLocktime: now + 18_000,
            }),
        ).toThrow(/solo refund/);
        expect(() =>
            verifyCovenantOnchainWindow({
                ...terms,
                htlc: { ...htlc, refundLocktime: now + 16_000 },
            }),
        ).toThrow(/co-sign window/);
    });

    it.each([
        ["unified-htlc-v1", UNIFIED_ONCHAIN_CLAIM_VSIZE, 0x51],
        ["unified-htlc-v2", UNIFIED_V2_CLAIM_VSIZE, 0x51],
        ["unified-htlc-v2", UNIFIED_V2_CLAIM_VSIZE, 0],
    ] as const)(
        "budgets the serialized %s claim at maximum amount and fee widths (%i vB, opcode %i)",
        async (contractVersion, claimVsize, opcode) => {
            const quote = await quoteTerms();
            quote.payoutPkScript[0] = opcode;
            const takeAmount = 2_100_000_000_000_000n;
            const maxNetworkFee = 1_000_000_000_000_000n;
            const { htlc } = deriveCovenantOnchainSend({
                ...quote,
                contractVersion,
                takeAmount,
                maxNetworkFee,
                profile: {
                    ...quote.profile,
                    htlc_locktime: 0xffff_ffff,
                    max_network_fee: maxNetworkFee.toString(),
                },
            });
            const info = operatorInfo(quote.serverKey);
            const rateAtBudget = Math.floor(Number(maxNetworkFee) / claimVsize);

            await expect(
                verifyCovenantClaimFee(info, htlc, takeAmount, rateAtBudget),
            ).resolves.toBeUndefined();
            await expect(
                verifyCovenantClaimFee(info, htlc, takeAmount, rateAtBudget + 1),
            ).rejects.toThrow(/below the minimum claim budget/);
        },
    );

    it.each([-1n, 1n])("withholds a v2 claim when funding differs by %s sat", async (delta) => {
        const quote = await quoteTerms();
        const { htlc } = deriveCovenantOnchainSend({
            ...quote,
            contractVersion: "unified-htlc-v2",
        });
        const getRawTransaction = vi.fn();
        const beforeSubmit = vi.fn();
        await expect(
            claimCovenantOnchainFill({
                chain: { getRawTransaction } as unknown as ChainSource,
                wallet: {} as IWallet,
                htlc,
                utxo: { txid: "bb".repeat(32), vout: 0, amount: quote.takeAmount + delta },
                preimage,
                feeRateSatVb: 1,
                now,
                beforeSubmit,
            }),
        ).rejects.toThrow(/quoted amount/);
        expect(getRawTransaction).not.toHaveBeenCalled();
        expect(beforeSubmit).not.toHaveBeenCalled();
    });

    it("enforces the fee target on the first claim and retries with the committed fee", async () => {
        const quote = await quoteTerms();
        const { htlc } = deriveCovenantOnchainSend(quote);
        const fund = new Transaction();
        fund.addInput({ txid: new Uint8Array(32), index: 0 });
        fund.addOutput({ script: htlc.pkScript, amount: quote.takeAmount });
        fund.updateInput(0, { finalScriptWitness: [new Uint8Array(64)] });
        const cosignOnchainTx = vi.fn(async (_tx: Transaction) => "claim-txid");
        const wallet = {
            getOperatorInfo: vi.fn(async () => operatorInfo(quote.serverKey)),
            cosignOnchainTx,
        } as unknown as IWallet;
        const chain = {
            getRawTransaction: vi.fn(async () => fund.toBytes(true, true)),
            broadcast: vi.fn(),
        } as unknown as ChainSource;
        const args = {
            chain,
            wallet,
            htlc,
            utxo: { txid: fund.id, vout: 0, amount: quote.takeAmount },
            preimage,
            feeRateSatVb: 1,
            now,
        };

        await expect(claimCovenantOnchainFill({ ...args, feeRateSatVb: 1000 })).rejects.toThrow(
            /feerate/,
        );
        await expect(
            claimCovenantOnchainFill({ ...args, preimage: new Uint8Array(32), republish: true }),
        ).rejects.toThrow(/preimage/);
        await expect(
            claimCovenantOnchainFill({
                ...args,
                utxo: { ...args.utxo, amount: args.utxo.amount + 1n },
                republish: true,
            }),
        ).rejects.toThrow(/funding does not match/);
        expect(cosignOnchainTx).not.toHaveBeenCalled();

        const first = await claimCovenantOnchainFill(args);
        expect(first.txid).toBe("claim-txid");
        expect(cosignOnchainTx).toHaveBeenNthCalledWith(1, expect.any(Transaction), {
            validUntil: htlc.refundLocktime - ONCHAIN_CLAIM_MARGIN_SECONDS + 1,
        });
        expect(cosignOnchainTx.mock.calls[0]?.[0].getOutput(0)).toMatchObject({
            script: quote.payoutPkScript,
            amount: 11_000n,
        });

        const retry = await claimCovenantOnchainFill({
            ...args,
            feeRateSatVb: 1000,
            republish: true,
        });
        expect(retry).toEqual(first);
        expect(retry.feeRateSatVb).toBeLessThan(1000);
        expect(cosignOnchainTx).toHaveBeenNthCalledWith(2, expect.any(Transaction), undefined);
        expect(cosignOnchainTx.mock.calls[1]?.[0].getOutput(0)).toMatchObject({
            script: quote.payoutPkScript,
            amount: 11_000n,
        });
    });

    it("records a submission right before co-signing, and never for a refused claim", async () => {
        const quote = await quoteTerms();
        const { htlc } = deriveCovenantOnchainSend(quote);
        const fund = new Transaction();
        fund.addInput({ txid: new Uint8Array(32), index: 0 });
        fund.addOutput({ script: htlc.pkScript, amount: quote.takeAmount });
        fund.updateInput(0, { finalScriptWitness: [new Uint8Array(64)] });
        const order: string[] = [];
        const wallet = {
            getOperatorInfo: vi.fn(async () => operatorInfo(quote.serverKey)),
            cosignOnchainTx: vi.fn(async (_tx: Transaction) => {
                order.push("cosign");
                return "claim-txid";
            }),
        } as unknown as IWallet;
        const chain = {
            getRawTransaction: vi.fn(async () => fund.toBytes(true, true)),
        } as unknown as ChainSource;
        const args = {
            chain,
            wallet,
            htlc,
            utxo: { txid: fund.id, vout: 0, amount: quote.takeAmount },
            preimage,
            feeRateSatVb: 1,
            now,
            beforeSubmit: vi.fn(async () => {
                order.push("recorded");
            }),
        };

        await expect(claimCovenantOnchainFill({ ...args, feeRateSatVb: 1000 })).rejects.toThrow(
            /feerate/,
        );
        expect(args.beforeSubmit).not.toHaveBeenCalled();

        await expect(
            claimCovenantOnchainFill({
                ...args,
                beforeSubmit: async () => {
                    throw new Error("store unavailable");
                },
            }),
        ).rejects.toThrow(/store unavailable/);
        expect(order).toEqual([]);

        await claimCovenantOnchainFill(args);
        expect(order).toEqual(["recorded", "cosign"]);
    });

    it.each(["getOperatorInfo", "beforeSubmit"] as const)(
        "checks the refund margin after waiting for %s",
        async (delayAt) => {
            const quote = await quoteTerms();
            const { htlc } = deriveCovenantOnchainSend(quote);
            const fund = new Transaction();
            fund.addInput({ txid: new Uint8Array(32), index: 0 });
            fund.addOutput({ script: htlc.pkScript, amount: quote.takeAmount });
            fund.updateInput(0, { finalScriptWitness: [new Uint8Array(64)] });
            const cosignOnchainTx = vi.fn(async (_tx: Transaction) => "claim-txid");
            vi.useFakeTimers();
            vi.setSystemTime((htlc.refundLocktime - ONCHAIN_CLAIM_MARGIN_SECONDS) * 1000);
            try {
                const wallet = {
                    getOperatorInfo: vi.fn(async () => {
                        if (delayAt === "getOperatorInfo") vi.advanceTimersByTime(1000);
                        return operatorInfo(quote.serverKey);
                    }),
                    cosignOnchainTx,
                } as unknown as IWallet;
                const chain = {
                    getRawTransaction: vi.fn(async () => fund.toBytes(true, true)),
                } as unknown as ChainSource;
                await expect(
                    claimCovenantOnchainFill({
                        chain,
                        wallet,
                        htlc,
                        utxo: { txid: fund.id, vout: 0, amount: quote.takeAmount },
                        preimage,
                        feeRateSatVb: 1,
                        beforeSubmit: async () => {
                            if (delayAt === "beforeSubmit") vi.advanceTimersByTime(1000);
                        },
                    }),
                ).rejects.toThrow(/deadline .* expired/);
                expect(wallet.getOperatorInfo).toHaveBeenCalledOnce();
                expect(cosignOnchainTx).not.toHaveBeenCalled();
            } finally {
                vi.useRealTimers();
            }
        },
    );
});
