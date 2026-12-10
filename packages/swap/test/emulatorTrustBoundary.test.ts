/**
 * The maker-flow entrypoint that needs the emulator's key — `createOffer`
 * (offer.ts) — must never reach the emulator over the network: per policy,
 * clients have no network path to it, only the solver and covclaimd do. The
 * emulator's x-only key is instead a caller-supplied parameter, sourced out
 * of band from the solver's signed registry/corridor card.
 */
import { describe, expect, it, vi } from "vitest";
import { hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import { ArkAddress, CSVMultisigTapscript, SingleKey, asset, type IWallet } from "@arkade-os/sdk";

// cancel.test.ts's pattern: spread the real module, override only the
// network seam these functions must never touch (RestEmulatorProvider).
vi.mock("@arkade-os/sdk", async (importOriginal) => {
    const mod = await importOriginal<typeof import("@arkade-os/sdk")>();
    return {
        ...mod,
        RestEmulatorProvider: class {
            constructor() {
                throw new Error(
                    "RestEmulatorProvider must never be constructed by a maker-flow " +
                        "entrypoint — the emulator pubkey is caller-supplied now, never " +
                        "fetched live by this package",
                );
            }
        },
    };
});

import { createOffer, decodeOffer } from "../src/offer";

const key = (fill: number): Uint8Array => schnorr.getPublicKey(new Uint8Array(32).fill(fill));

const OPERATOR_PUBKEY = key(3);
const EMULATOR_PUBKEY = key(9);
const EMULATOR_PUBKEY_HEX = "02" + hex.encode(EMULATOR_PUBKEY);
const REFUND_ADDRESS = new ArkAddress(OPERATOR_PUBKEY, key(21), "tark").encode();

/** What this wallet answers for the server it is connected to. `createOffer`
 * registers the covenant with the contract manager, and `Arkade.connect`
 * decodes `checkpointTapscript`. */
const ARK_INFO = {
    signerPubkey: hex.encode(OPERATOR_PUBKEY),
    unilateralExitDelay: 4096n,
    network: "regtest",
    checkpointTapscript: hex.encode(
        CSVMultisigTapscript.encode({
            timelock: { type: "blocks", value: 10n },
            pubkeys: [OPERATOR_PUBKEY],
        }).script,
    ),
};

const wallet = {
    // a complete signing identity: provisioning now refuses a wallet that
    // cannot sign, since it could never refund the leg it funds
    identity: SingleKey.fromRandomBytes(),
    getAddress: async () => REFUND_ADDRESS,
    getOperatorInfo: async () => ARK_INFO,
    getContractManager: async () => ({
        createContract: async (params: Record<string, unknown>) => ({
            ...params,
            state: "active",
            createdAt: 0,
        }),
        setContractWatchState: async () => {},
    }),
} as unknown as IWallet;

describe("createOffer never touches the emulator", () => {
    it("embeds the caller-supplied emulatorPubkey, without constructing RestEmulatorProvider", async () => {
        const wantAsset = asset.AssetId.fromString("aa".repeat(32) + "0000");
        const offer = await createOffer(wallet, {
            wantAmount: 1000n,
            wantAsset,
            emulatorPubkey: EMULATOR_PUBKEY_HEX,
        });
        expect(decodeOffer(hex.decode(offer.offerHex)).emulatorPubkey).toEqual(EMULATOR_PUBKEY);
    });
});
