// The sdk's `contractSecrets.test.ts` proves the derivation; this, that no secret reaches a record.
import { describe, expect, it } from "vitest";
import { hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";

import {
    ArkAddress,
    ArkadeContractHandler,
    DescriptorIdentity,
    HDDescriptorProvider,
    HDWalletCapable,
    InMemoryWalletRepository,
    MnemonicIdentity,
    SingleKey,
    provisionClaimSecret,
    provisionRefundKey,
    type IWallet,
} from "@arkade-os/sdk";
import { UNIFIED_HTLC_V1 } from "../src/rfq-contract";
import { createRfqSwapRecord, rebuildRfqSwap } from "../src/rfqRecord";
import { swapSecretsToRecord } from "../src/store";
import { rfqClaimSecretOf, rfqSecretsProfile, rfqSignerOf } from "../src/rfqProfileParts";
import { LightningSendCorridor, onchainSendProfile } from "../src/rfqCorridors";
import { rfqCorridorHandlers, type RfqCorridorHandler } from "../src/rfqCorridor";
import { unifiedLightningSend } from "./e2e/unifiedLightningLockup";

const key = (fill: number): Uint8Array => schnorr.getPublicKey(new Uint8Array(32).fill(fill));
const p2tr = (program: Uint8Array): Uint8Array => Uint8Array.from([0x51, 0x20, ...program]);

const MNEMONIC =
    "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const OPERATOR_PUBKEY = key(3);
const REFUND_ADDRESS = new ArkAddress(OPERATOR_PUBKEY, key(21), "tark").encode();
const REFUND_LOCKTIME = Math.floor(Date.now() / 1000) + 60 * 24 * 3600;
const PAYMENT_HASH = "ab".repeat(32);
const RFQ_ID = "a1".repeat(32);
const STATIC_WALLET_KEY = "ce66c68f8875c0c98a502c666303dc183a21600130013c06f9d1edf60207abf2";

/** A wallet backed by the real allocator and the real deterministic signer. */
const hdWallet = async (): Promise<IWallet & HDWalletCapable> => {
    const identity = MnemonicIdentity.fromMnemonic(MNEMONIC, { isMainnet: false });
    const provider = await HDDescriptorProvider.create(identity, new InMemoryWalletRepository());
    return {
        identity,
        getAddress: async () => REFUND_ADDRESS,
        getCurrentSigningDescriptor: () => provider.getCurrentSigningDescriptor(),
        getNextSigningDescriptor: () => provider.getNextSigningDescriptor(),
        getUsedSigningDescriptors: async () => [],
        advanceSigningDescriptorWatermark: async () => {},
        signerForDescriptor: async (descriptor: string) =>
            new DescriptorIdentity({ descriptor, signer: provider, base: identity }),
    } as unknown as IWallet & HDWalletCapable;
};

const staticWallet = (): IWallet =>
    ({
        identity: SingleKey.fromHex(STATIC_WALLET_KEY),
        getAddress: async () => REFUND_ADDRESS,
    }) as unknown as IWallet;

const bothWallets = async (): Promise<IWallet[]> => [await hdWallet(), staticWallet()];

const sendLockup = (senderPubkey: Uint8Array, paymentHash: string) => {
    const script = unifiedLightningSend(
        {
            solverPubkey: key(1),
            refundLocktime: REFUND_LOCKTIME,
            operatorPubkey: OPERATOR_PUBKEY,
            paymentHash,
            claimDelay: 4096,
            senderPubkey,
            receiverPkScript: p2tr(key(1)),
            refundPkScript: ArkAddress.decode(REFUND_ADDRESS).pkScript,
        },
        1000,
    );
    return { script, address: script.address("tark", OPERATOR_PUBKEY).encode() };
};

const pendingSwap = <K extends string>(kind: K, lockupPkScript: Uint8Array, paymentHash: string) =>
    ({
        kind,
        rfqId: RFQ_ID,
        state: "pending",
        lockupPkScript,
        paymentHash,
        refundLocktime: REFUND_LOCKTIME,
        createdAt: 1,
        updatedAt: 1,
    }) as unknown as Parameters<typeof createRfqSwapRecord>[1];

/** Every string leaf of a record, however deep the corridor nested it. */
const stringLeaves = (value: unknown): string[] => {
    if (typeof value === "string") return [value];
    if (Array.isArray(value)) return value.flatMap(stringLeaves);
    if (value && typeof value === "object") return Object.values(value).flatMap(stringLeaves);
    return [];
};

describe("what an RFQ record stores about its corridor's keys", () => {
    it("projects only public fields from a derived claim secret, on either wallet", async () => {
        // An allowlist rather than a hex pattern: `preimageSaltHex` is 64 hex too.
        for (const wallet of await bothWallets()) {
            const projection = swapSecretsToRecord(await provisionClaimSecret(wallet));
            expect(projection.preimageHex).toBeUndefined();
            expect(Object.keys(projection)).toContain("signingDescriptor");
            for (const field of Object.keys(projection)) {
                expect(["signingDescriptor", "preimageSaltHex"]).toContain(field);
            }
        }
    });

    it("stores no secret VALUE on the derived arm, on either wallet", async () => {
        // On values, not names: the public `claimKey` / `refundKey` are 64 hex like the
        // preimage, so a "64 hex means secret" rule rejects a correct record.
        for (const wallet of await bothWallets()) {
            const secrets = await provisionClaimSecret(wallet);
            const paymentHash = hex.encode(secrets.paymentHash);
            const lockup = sendLockup(secrets.pubkey, paymentHash);
            const record = createRfqSwapRecord(
                {
                    kind: "onchain_send",
                    lockupAddress: lockup.address,
                    contractVersion: UNIFIED_HTLC_V1,
                    profile: {
                        ...rfqSecretsProfile(secrets, paymentHash),
                        ...onchainSendProfile({
                            htlc: { address: "bcrt1p-htlc" },
                            htlcParams: {
                                paymentHash,
                                claimKey: key(15),
                                refundKey: key(11),
                                refundLocktime: REFUND_LOCKTIME,
                            },
                            l1Network: "regtest",
                            minConfirmations: 2,
                            expectedAmount: 100_000,
                            payoutPkScript: p2tr(key(21)),
                            onchainHtlc: {
                                serverKey: hex.encode(OPERATOR_PUBKEY),
                                payoutPkScript: hex.encode(p2tr(key(21))),
                                refundPkScript: hex.encode(p2tr(key(11))),
                                refundDelay: 8192,
                                claimDelay: 8704,
                                maxNetworkFee: "1000",
                                boardingExitDelay: 4096,
                            },
                        }),
                    },
                },
                pendingSwap("onchain_send", lockup.script.pkScript, paymentHash),
            );

            const leaves = stringLeaves(record).map((s) => s.toLowerCase());
            expect(leaves).not.toContain(hex.encode(secrets.preimage));
            expect(leaves).not.toContain(STATIC_WALLET_KEY);

            const hashlock = record.profile.hashlock as Record<string, unknown>;
            expect(hashlock.preimageHex).toBeUndefined();
            expect(hashlock.preimageSaltHex).toBe(
                secrets.preimageSalt ? hex.encode(secrets.preimageSalt) : undefined,
            );
        }
    });

    it("gives a send-leg record a signer and a payment hash, and no preimage at all", async () => {
        // `provisionRefundKey` mints no preimage: a lightning send's P belongs to the payee.
        for (const wallet of await bothWallets()) {
            const secrets = await provisionRefundKey(wallet);
            const lockup = sendLockup(secrets.pubkey, PAYMENT_HASH);
            const record = createRfqSwapRecord(
                {
                    kind: "lightning_send",
                    lockupAddress: lockup.address,
                    contractVersion: UNIFIED_HTLC_V1,
                    profile: rfqSecretsProfile(secrets, PAYMENT_HASH),
                },
                pendingSwap("lightning_send", lockup.script.pkScript, PAYMENT_HASH),
            );

            expect(rfqSignerOf(record)).toEqual({ signingDescriptor: secrets.descriptor });
            expect(record.profile.hashlock).toEqual({ paymentHash: PAYMENT_HASH });
            expect(JSON.stringify(record)).not.toContain("preimage");
            expect(rfqClaimSecretOf(record)).toBeUndefined();
        }
    });
});

describe("a corridor with no hashlock at all", () => {
    // "Has none" must read as undefined, not throw: a throw means "came back corrupt".
    const KIND = "lightning_send" as const;

    it("round-trips a signer with no hashlock and no preimage anywhere", async () => {
        const secrets = await provisionRefundKey(staticWallet());
        const lockup = sendLockup(secrets.pubkey, PAYMENT_HASH);
        const profile = rfqSecretsProfile(secrets);
        expect(profile.hashlock).toBeUndefined();

        expect(rfqCorridorHandlers.unregister(KIND)).toBe(true);
        rfqCorridorHandlers.register({ kind: KIND, project: () => ({}), hydrate: () => ({}) });
        try {
            const record = createRfqSwapRecord(
                {
                    kind: KIND,
                    lockupAddress: lockup.address,
                    contractVersion: UNIFIED_HTLC_V1,
                    profile,
                },
                pendingSwap(KIND, lockup.script.pkScript, PAYMENT_HASH),
            );

            expect(record.profile.hashlock).toBeUndefined();
            expect(JSON.stringify(record)).not.toContain("preimage");
            expect(rfqSignerOf(record)?.signingDescriptor).toBe(secrets.descriptor);
            expect(rfqClaimSecretOf(record)).toBeUndefined();

            const { program, args, keys } = lockup.script;
            const rebuilt = rebuildRfqSwap(
                record,
                ArkadeContractHandler.serializeParams({ program, args, ...keys }),
            );
            expect(hex.encode(rebuilt.lockupPkScript)).toBe(hex.encode(lockup.script.pkScript));
        } finally {
            rfqCorridorHandlers.unregister(KIND);
            rfqCorridorHandlers.register(LightningSendCorridor as RfqCorridorHandler);
        }
    });
});
