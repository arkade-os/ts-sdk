import { afterEach, describe, expect, it, vi } from "vitest";
import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";
import { mnemonicToSeedSync } from "@scure/bip39";
import { HDKey, networks } from "@bitcoinerlab/descriptors-scure";
import { SingleKey } from "../src/identity/singleKey";
import { SeedIdentity } from "../src/identity/seedIdentity";

// Swap preimages are derived from the zero-aux Schnorr signatures, so these
// bytes must never change. Captured from the @noble/secp256k1 implementation.
const SK = "b7e151628aed2a6abf7158809cf4f3c762e7160f38b4da56a784d9045190cfef";
const MNEMONIC =
    "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const MSG = hex.decode("243f6a8885a308d313198a2e03707344a4093822299f31d0082efa98ec4e6c89");
const PINNED = {
    skSchnorrDet:
        "eb8eadc001fa1f3d08f19db7027ddb0affa61c0357d4b577f8bb1978837382c85ae9ccc675360d9055cb2a2bda001bc5c62df9b5ed936caccfd00b169ede131d",
    skEcdsa:
        "b205a970e2fed06001bcd3864ce7a2c63291b531525d693dc2deeb92c91627de5c0cccd156282e5a477cd3541e210f4eb65eb3549b9f63725f92432f084dfed0",
    seedSchnorrDet:
        "feb0a8115680d9302a8038069f3b0a3cc16872af3ca3d3a6e99a2ead4c58264ff73884b006a4b0da95f0b2965af32e11183f100a527269eb61a82c5585fa2fb0",
    seedDescSchnorrDet:
        "4042361e6cc9ed56c025d3dad7e83c4c4e1a806903369c63fa17b988b7162817dbac7e845fa31d40fff323bb201aebc46f9ca088b184e726e6075fd711dc810d",
    seedEcdsa:
        "b5933b9592698e5d09c1b1cba54bbc43478d0299e17c2b4f194e992e721ecf23050b31c887b6e71be4907c96aca57db1d44be0ebf7a81ea24380cbbe39382bec",
};

const seedIdentity = () => SeedIdentity.fromSeed(mnemonicToSeedSync(MNEMONIC), { isMainnet: true });
const childDescriptor = (id: SeedIdentity) => id.descriptor.replace("/*)", "/7)");
const childPublicKey = () =>
    HDKey.fromMasterSeed(mnemonicToSeedSync(MNEMONIC), networks.bitcoin.bip32).derive(
        "m/86'/0'/0'/0/7",
    ).publicKey!;

describe("identity message signing", () => {
    afterEach(() => vi.unstubAllGlobals());

    it("matches BIP-340 vector 0 (zero aux_rand)", async () => {
        const key = SingleKey.fromHex("03".padStart(64, "0"));
        const sig = await key.signSchnorrDeterministic(new Uint8Array(32));
        expect(hex.encode(sig)).toBe(
            "e907831f80848d1069a5371b402410364bdf1c5f8307b0084c55f1ce2dca821525f66a4a85ea8b71e482a74f382d2ce5ebeee8fdb2172f477df4900d310536c0",
        );
    });

    it("keeps deterministic signatures byte-identical", async () => {
        const key = SingleKey.fromHex(SK);
        const id = seedIdentity();
        expect(hex.encode(await key.signSchnorrDeterministic(MSG))).toBe(PINNED.skSchnorrDet);
        expect(hex.encode(await key.signMessage(MSG, "ecdsa"))).toBe(PINNED.skEcdsa);
        expect(hex.encode(await id.signSchnorrDeterministic(MSG))).toBe(PINNED.seedSchnorrDet);
        expect(
            hex.encode(await id.signSchnorrDeterministicWithDescriptor(childDescriptor(id), MSG)),
        ).toBe(PINNED.seedDescSchnorrDet);
        expect(hex.encode(await id.signMessage(MSG, "ecdsa"))).toBe(PINNED.seedEcdsa);
    });

    // Hermes has getRandomValues but no crypto.subtle (#1375). In Node `subtle`
    // is a prototype getter, so `delete` would not remove it.
    it("signs on every path without crypto.subtle", async () => {
        const getRandomValues = globalThis.crypto.getRandomValues.bind(globalThis.crypto);
        vi.stubGlobal("crypto", { getRandomValues });

        const key = SingleKey.fromHex(SK);
        const id = seedIdentity();
        const desc = childDescriptor(id);
        const skPub = await key.xOnlyPublicKey();
        const skCompressed = await key.compressedPublicKey();
        const idPub = await id.xOnlyPublicKey();
        const idCompressed = await id.compressedPublicKey();
        const childCompressed = childPublicKey();
        const msgShort = new TextEncoder().encode("arkade");

        for (const msg of [MSG, msgShort]) {
            const schnorrCases: [Uint8Array, Uint8Array][] = [
                [await key.signMessage(msg), skPub],
                [await id.signMessage(msg), idPub],
                [await id.signDescriptorMessage(desc, msg), childCompressed.subarray(1)],
            ];
            for (const [sig, pub] of schnorrCases) {
                expect(schnorr.verify(sig, msg, pub)).toBe(true);
            }
            const ecdsaCases: [Uint8Array, Uint8Array][] = [
                [await key.signMessage(msg, "ecdsa"), skCompressed],
                [await id.signMessage(msg, "ecdsa"), idCompressed],
                [await id.signDescriptorMessage(desc, msg, "ecdsa"), childCompressed],
            ];
            for (const [sig, pub] of ecdsaCases) {
                expect(secp256k1.verify(sig, msg, pub, { prehash: false })).toBe(true);
            }
        }

        expect(hex.encode(await key.signSchnorrDeterministic(MSG))).toBe(PINNED.skSchnorrDet);
        expect(hex.encode(await id.signSchnorrDeterministic(MSG))).toBe(PINNED.seedSchnorrDet);
        expect(hex.encode(await id.signSchnorrDeterministicWithDescriptor(desc, MSG))).toBe(
            PINNED.seedDescSchnorrDet,
        );
    });
});
