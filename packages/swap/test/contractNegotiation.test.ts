import { describe, expect, it, vi } from "vitest";
import { hex } from "@scure/base";
import { asset } from "@arkade-os/sdk";
import { requestArkadeSwap, requestVersionedQuote, SwapRefusal, type RfqQuote } from "../src/rfq";
import {
    bindingFromOffer,
    createOffer,
    decodeOffer,
    deriveOffer,
    offerContract,
} from "../src/offer";
import { ASSET_SWAP_V2 } from "../src/program";
import { ASSET_SWAP_DIRECTED_NONCE_V2, assetRfqNonce } from "../src/protocol";
import type { AttestingRfqTransport } from "../src/client/transport";
import { canFailoverQuote } from "../src/client/solverRouting";
import { SolverResponseInvalid } from "../src/transportErrors";
import { acceptWallet, SOLVER_DISCOVERY_KEY } from "./client/fixtures";

vi.mock("../src/offer", async (original) => {
    const actual = await original<typeof import("../src/offer")>();
    return { ...actual, createOffer: vi.fn(actual.createOffer) };
});

const wantAsset = asset.AssetId.fromString("aa".repeat(32) + "0000");
const emulatorPubkey = "02466d7fcae563e5cb09a0d1870bb580344804617879a14949cf22285f1bae3f27";
const TAKER = SOLVER_DISCOVERY_KEY;
const RFQ_ID = "11".repeat(32);

const quoteOf = (
    offer: { address: string; swapPkScript: Uint8Array },
    contractVersion?: string,
): RfqQuote => ({
    v: 1,
    type: "rfq_quote",
    rfq_id: RFQ_ID,
    pair: `arkade:BTC->arkade:${wantAsset}`,
    from_amount: "700",
    to_amount: "50000",
    solver_pubkey: TAKER,
    valid_until: 1_800_000_060,
    ...(contractVersion !== undefined ? { contract_version: contractVersion } : {}),
    profile: { offer_address: offer.address, offer_pk_script: hex.encode(offer.swapPkScript) },
});

const setup = async (
    contractVersion: string | null = ASSET_SWAP_DIRECTED_NONCE_V2,
    attestedResponder: string | null = TAKER,
) => {
    const f = await acceptWallet();
    const quoted = await deriveOffer(f.wallet, {
        wantAmount: 50_000n,
        wantAsset,
        contractVersion: ASSET_SWAP_DIRECTED_NONCE_V2,
        taker: hex.decode(TAKER),
        nonce: assetRfqNonce(RFQ_ID),
    });
    const requestQuote = vi.fn(async (_payload: Record<string, unknown>) =>
        quoteOf(quoted, contractVersion ?? undefined),
    );
    const transport: AttestingRfqTransport = {
        ...(attestedResponder === null ? {} : { attestedResponder }),
        requestQuote,
        status: async () => null,
        close: async () => {},
    };
    vi.mocked(createOffer).mockClear();
    const request = (cosigner?: string) =>
        requestArkadeSwap(f.wallet, transport, {
            wantAsset,
            amount: 700n,
            ...(cosigner === undefined ? {} : { emulatorPubkey: cosigner }),
            rfqId: RFQ_ID,
            now: 1_800_000_000,
        });
    return { ...f, quoted, request, requestQuote };
};

describe("requestArkadeSwap contract version negotiation", () => {
    it("advertises only asset-swap-directed-nonce-v2, naming no co-signer", async () => {
        const f = await setup();
        await f.request();
        const [sent] = f.requestQuote.mock.calls[0]!;
        expect(sent.contract_versions).toEqual([ASSET_SWAP_DIRECTED_NONCE_V2]);
        expect(sent.profile).not.toHaveProperty("emulator_pubkey");
    });

    it("throws when an RFQ asset swap names a co-signer other than the operator", async () => {
        const f = await setup();
        await expect(f.request(emulatorPubkey)).rejects.toThrow("co-signed by the operator alone");
        expect(f.requestQuote).not.toHaveBeenCalled();
    });

    it("takes the operator's own compressed key as the co-signer", async () => {
        const f = await setup();
        const result = await f.request(`02${hex.encode(f.quoted.operatorPubkey)}`);
        expect(result.address).toBe(f.quoted.address);
        expect(f.requestQuote.mock.calls[0]![0].profile).not.toHaveProperty("emulator_pubkey");
    });

    it("derives a nonce-v2 offer bound to the requested RFQ id and the attested taker", async () => {
        const f = await setup();
        const result = await f.request();
        expect(result.address).toBe(f.quoted.address);
        const decoded = decodeOffer(hex.decode(result.offerHex));
        expect(decoded.nonce).toEqual(assetRfqNonce(RFQ_ID));
        expect(decoded.taker).toEqual(hex.decode(TAKER));
        expect(result.offerHex).not.toContain(RFQ_ID);
        expect(bindingFromOffer(decoded, f.quoted.operatorPubkey).version).toBe(
            ASSET_SWAP_DIRECTED_NONCE_V2,
        );
        expect(createOffer).toHaveBeenCalledWith(
            f.wallet,
            expect.objectContaining({ taker: hex.decode(TAKER) }),
        );
        expect(f.contracts.map((row) => row.script)).toEqual([hex.encode(result.swapPkScript)]);
    });

    it("byte-identity pin: both RFQ derivations produce one offer, script and address", async () => {
        const f = await setup();
        const result = await f.request();
        const bytesOf = (o: { offerHex: string; swapPkScript: Uint8Array; address: string }) => ({
            offerHex: o.offerHex,
            swapPkScript: hex.encode(o.swapPkScript),
            address: o.address,
        });
        const pinned = {
            offerHex:
                "010022512064dea8c0695189eed6a6ee578c30f68790b00256b8c9b84934b234f19d35a69c020008000000000000c350030022aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa00000500225120d793631af7aa0e709439dd47fc001acd0b0727670b6670ea528ac83cb0127f4a07002055355ca83c973f1d97ce0e3843c85d78905af16b4dc531bc488e57212d230116040020462779ad4aad39514614751a71085f2f10e1c7a593e4e030efb5b8721ce55b0b080020531fe6068134503d2723133227c867ac8fa6c83c537e9a44c3c5bdbdcb1fe3370c00090100000000000010000d0020c364092805253fb5a151c212bb362faff55b2992e7b6913609dc3207d039b280",
            swapPkScript: "512064dea8c0695189eed6a6ee578c30f68790b00256b8c9b84934b234f19d35a69c",
            address:
                "tark1qpf3lesxsy69q0f8yvfnyf7gv7kglfkg83fhaxjyc0zmm0wtrl3nwex74rqxj5vfamt2dmjh3sc0dpuskqp9dwxfhpynfv357xwntf5uvukqhc",
        };
        expect(bytesOf(f.quoted)).toEqual(pinned);
        expect(bytesOf(result)).toEqual(pinned);
    });

    it("refuses a quote over a transport that attests nobody, before creating the offer", async () => {
        const f = await setup(ASSET_SWAP_DIRECTED_NONCE_V2, null);
        await expect(f.request()).rejects.toMatchObject({
            name: "QuoteVerificationFailed",
            check: "responder",
        });
        expect(createOffer).not.toHaveBeenCalled();
        expect(f.contracts).toHaveLength(0);
    });

    it("refuses a quote that names no contract version, before creating the offer", async () => {
        const f = await setup(null);
        const error = await f.request().catch((e: unknown) => e);
        expect(error).toBeInstanceOf(SolverResponseInvalid);
        expect(canFailoverQuote(error)).toBe(true);
        expect((error as Error).message).toContain("solver negotiated no contract version");
        expect(createOffer).not.toHaveBeenCalled();
    });

    it.each(["asset-swap-v3", ASSET_SWAP_V2, "asset-swap-directed", "asset-swap-directed-nonce"])(
        "refuses a quote echoing %s, before creating the offer",
        async (version) => {
            const f = await setup(version);
            const error = await f.request().catch((e: unknown) => e);
            expect(error).toBeInstanceOf(SolverResponseInvalid);
            expect((error as Error).message).toBe(
                `solver chose contract version ${version}, not one of ${ASSET_SWAP_DIRECTED_NONCE_V2}`,
            );
            expect(createOffer).not.toHaveBeenCalled();
        },
    );

    it("does not ask again without the list after a bare unsupported_payload", async () => {
        const f = await setup(null);
        f.requestQuote.mockRejectedValueOnce(new SwapRefusal("unsupported_payload"));
        await expect(f.request()).rejects.toMatchObject({ reason: "unsupported_payload" });
        expect(f.requestQuote).toHaveBeenCalledTimes(1);
    });

    it("does not retry any other refusal", async () => {
        const f = await setup();
        f.requestQuote.mockRejectedValueOnce(new SwapRefusal("no_liquidity"));
        await expect(f.request()).rejects.toMatchObject({ reason: "no_liquidity" });
        expect(f.requestQuote).toHaveBeenCalledTimes(1);
    });

    it("does not retry a solver that read the list and supports none of it", async () => {
        const f = await setup();
        f.requestQuote.mockRejectedValueOnce(
            new SwapRefusal("unsupported_payload", undefined, {
                errorCode: "contract_version_unsupported",
            }),
        );
        await expect(f.request()).rejects.toMatchObject({
            errorCode: "contract_version_unsupported",
        });
        expect(f.requestQuote).toHaveBeenCalledTimes(1);
    });
});

describe("requestVersionedQuote", () => {
    const advertised = [ASSET_SWAP_DIRECTED_NONCE_V2, ASSET_SWAP_V2];
    const request = { rfq_id: "33".repeat(32), contract_versions: advertised };
    const answering = (contractVersion?: string) => ({
        requestQuote: vi.fn(async (_payload: Record<string, unknown>) =>
            quoteOf({ address: "tark1quoted", swapPkScript: new Uint8Array(34) }, contractVersion),
        ),
        status: async () => null,
        close: async () => {},
    });

    it("rejects an empty list before sending anything", async () => {
        const transport = answering(ASSET_SWAP_DIRECTED_NONCE_V2);
        await expect(requestVersionedQuote(transport, request, [])).rejects.toThrow(
            "contractVersions is empty",
        );
        expect(transport.requestQuote).not.toHaveBeenCalled();
    });

    it("refuses a contract version it did not advertise, naming the offered list", async () => {
        await expect(
            requestVersionedQuote(answering("asset-swap-v9"), request, advertised),
        ).rejects.toThrow(
            `solver chose contract version asset-swap-v9, not one of ${advertised.join(", ")}`,
        );
    });

    it("reads a quote naming none as the baseline when the baseline was advertised", async () => {
        await expect(
            requestVersionedQuote(answering(), request, advertised),
        ).resolves.toMatchObject({ contractVersion: ASSET_SWAP_V2 });
    });

    it("asks once more without the list when the baseline was advertised", async () => {
        const transport = answering();
        transport.requestQuote.mockRejectedValueOnce(new SwapRefusal("unsupported_payload"));
        const result = await requestVersionedQuote(transport, request, advertised);
        expect(result.contractVersion).toBe(ASSET_SWAP_V2);
        const [[first], [second]] = transport.requestQuote.mock.calls;
        expect(second).not.toHaveProperty("contract_versions");
        expect(second?.rfq_id).not.toBe(first?.rfq_id);
        expect(result.rfqId).toBe(second?.rfq_id);
    });

    it("refuses a retried quote that names a contract version nobody advertised", async () => {
        const transport = answering(ASSET_SWAP_DIRECTED_NONCE_V2);
        transport.requestQuote.mockRejectedValueOnce(new SwapRefusal("unsupported_payload"));
        await expect(requestVersionedQuote(transport, request, advertised)).rejects.toThrow(
            "but none was advertised",
        );
    });
});

describe("offer contract version default", () => {
    it("derives the legacy tree when createOffer is given no contract version", async () => {
        const f = await acceptWallet();
        const created = await createOffer(f.wallet, {
            wantAmount: 50_000n,
            wantAsset,
            emulatorPubkey,
        });
        const previous = await deriveOffer(f.wallet, {
            wantAmount: 50_000n,
            wantAsset,
            emulatorPubkey,
            contractVersion: "asset-swap-v2",
        });
        expect(created.address).toBe(previous.address);
        expect(hex.encode(offerContract(previous.binding, previous.operatorPubkey).pkScript)).toBe(
            hex.encode(previous.swapPkScript),
        );
    });

    it("refuses asset-swap-v3 as an unknown version, and registers nothing", async () => {
        const f = await acceptWallet();
        const params = {
            wantAmount: 50_000n,
            wantAsset,
            emulatorPubkey,
            contractVersion: "asset-swap-v3" as never,
        };
        await expect(deriveOffer(f.wallet, params)).rejects.toThrow(
            "unknown contract version asset-swap-v3",
        );
        await expect(createOffer(f.wallet, params)).rejects.toThrow(
            "unknown contract version asset-swap-v3",
        );
        expect(f.contracts).toHaveLength(0);
    });
});
