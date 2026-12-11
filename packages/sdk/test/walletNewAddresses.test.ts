import { collectContracts } from "../src/repositories/contractRepository";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
    Wallet,
    MnemonicIdentity,
    SingleKey,
    HDDescriptorProvider,
    InMemoryWalletRepository,
    InMemoryContractRepository,
    RestOperatorProvider,
    WalletCannotAllocateAddressError,
    signingDescriptorIndex,
    deriveDescriptorLeafPubKey,
    isAddressAllocationCapable,
    getNetwork,
    ESPLORA_URL,
    EsploraProvider,
} from "../src";
import { buildReceiveContract } from "../src/wallet/walletReceiveRotator";
import type { DescriptorProvider } from "../src/identity/descriptorProvider";
import {
    DEFAULT_MESSAGE_TAG,
    WalletMessageHandler,
} from "../src/wallet/serviceWorker/wallet-message-handler";
import { ExpoWallet } from "../src/wallet/expo/wallet";
import { ServiceWorkerWallet } from "../src/wallet/serviceWorker/wallet";
import { jsonResponse } from "./helpers/response";
import { scopedWalletRequest, testWalletBinding } from "./helpers/walletRequest";

/**
 * The explicit multi-type address allocator (`getNewAddresses`).
 *
 * Reuses the harness in `test/walletBoardingRotation.test.ts`: mock the minimum
 * `fetch` / `EventSource` surface so `Wallet.create` succeeds, then drive the
 * allocator directly. The behaviour under test is allocation and persistence,
 * so the onchain stub reports no coins throughout.
 */

const MNEMONIC =
    "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const SINGLEKEY_HEX = "ce66c68f8875c0c98a502c666303dc183a21600130013c06f9d1edf60207abf2";
const SERVER_PUBKEY_HEX = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";

const mockArkInfo = {
    signerPubkey: SERVER_PUBKEY_HEX,
    forfeitPubkey: SERVER_PUBKEY_HEX,
    batchExpiry: BigInt(144),
    unilateralExitDelay: BigInt(144),
    boardingExitDelay: BigInt(512),
    roundInterval: BigInt(144),
    network: "mutinynet",
    dust: BigInt(1000),
    forfeitAddress: "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx",
    checkpointTapscript:
        "039d0440b2752079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798ac",
};

const { mockFetch } = vi.hoisted(() => ({
    mockFetch: vi.fn(),
}));

vi.mock("../src/utils/fetch", () => ({
    fetch: mockFetch,
    baseFetch: mockFetch,
}));

const MockEventSource = vi.fn().mockImplementation((url: string) => ({
    url,
    onmessage: null,
    onerror: null,
    close: vi.fn(),
}));

beforeEach(() => {
    vi.stubGlobal("EventSource", MockEventSource);
    mockFetch.mockReset();
    mockFetch.mockImplementation((url: string) => {
        const reply = (body: unknown) => Promise.resolve(jsonResponse(body));
        if (url.includes("/info")) return reply(mockArkInfo);
        if (url.includes("subscribe") || url.includes("subscriptions"))
            return reply({ subscriptionId: "sub-1" });
        if (url.includes("vtxo") || url.includes("scripts")) return reply({ vtxos: [] });
        return reply([]);
    });
});

afterEach(() => {
    vi.unstubAllGlobals();
});

function makeHdWallet(
    walletRepo?: InMemoryWalletRepository,
    contractRepo?: InMemoryContractRepository,
) {
    return Wallet.create({
        identity: MnemonicIdentity.fromMnemonic(MNEMONIC, { isMainnet: false }),
        walletMode: "hd",
        arkProvider: new RestOperatorProvider("http://localhost:7070"),
        onchainProvider: new EsploraProvider(ESPLORA_URL.mutinynet),
        storage: {
            walletRepository: walletRepo ?? new InMemoryWalletRepository(),
            contractRepository: contractRepo ?? new InMemoryContractRepository(),
        },
    });
}

function makeStaticWallet(walletRepo?: InMemoryWalletRepository) {
    return Wallet.create({
        identity: SingleKey.fromHex(SINGLEKEY_HEX),
        walletMode: "static",
        arkProvider: new RestOperatorProvider("http://localhost:7070"),
        onchainProvider: new EsploraProvider(ESPLORA_URL.mutinynet),
        storage: {
            walletRepository: walletRepo ?? new InMemoryWalletRepository(),
            contractRepository: new InMemoryContractRepository(),
        },
    });
}

async function watermark(repo: InMemoryWalletRepository): Promise<number | undefined> {
    return (await repo.getWalletState())?.settings?.hd?.lastIndexUsed;
}

/**
 * A wallet driven by a `DescriptorProvider` that is NOT an
 * `HDDescriptorProvider` — the `walletMode: <provider>` shape. It delegates to
 * a real HD provider so the descriptors it hands out are genuinely rangeable,
 * but the wallet cannot recognise it by type. Only the provider itself can
 * allocate for such a wallet: `lookAheadConfig()` refuses to wire the band for
 * anything that is not an `HDDescriptorProvider`, so the contract manager has
 * no `allocate` hook to call.
 */
async function makeCustomProviderWallet(walletRepo: InMemoryWalletRepository) {
    const identity = MnemonicIdentity.fromMnemonic(MNEMONIC, { isMainnet: false });
    const inner = await HDDescriptorProvider.create(identity, walletRepo);
    const custom: DescriptorProvider = {
        getNextSigningDescriptor: () => inner.getNextSigningDescriptor(),
        isOurs: (d) => inner.isOurs(d),
        signWithDescriptor: (r) => inner.signWithDescriptor(r),
        signMessageWithDescriptor: (d, m, t) => inner.signMessageWithDescriptor(d, m, t),
    };
    return Wallet.create({
        identity,
        walletMode: custom,
        arkProvider: new RestOperatorProvider("http://localhost:7070"),
        onchainProvider: new EsploraProvider(ESPLORA_URL.mutinynet),
        storage: {
            walletRepository: walletRepo,
            contractRepository: new InMemoryContractRepository(),
        },
    });
}

/**
 * As {@link makeCustomProviderWallet}, but its allocation can be switched off
 * mid-test — the "provider declined to allocate" path, which is the only way a
 * wallet that HAS rotated can end up answering from its display addresses.
 */
async function makeDecliningProviderWallet(walletRepo: InMemoryWalletRepository) {
    const identity = MnemonicIdentity.fromMnemonic(MNEMONIC, { isMainnet: false });
    const inner = await HDDescriptorProvider.create(identity, walletRepo);
    const state = { declining: false };
    const custom: DescriptorProvider = {
        getNextSigningDescriptor: () =>
            (state.declining
                ? Promise.resolve(undefined)
                : inner.getNextSigningDescriptor()) as unknown as Promise<string>,
        isOurs: (d) => inner.isOurs(d),
        signWithDescriptor: (r) => inner.signWithDescriptor(r),
        signMessageWithDescriptor: (d, m, t) => inner.signMessageWithDescriptor(d, m, t),
    };
    const wallet = await Wallet.create({
        identity,
        walletMode: custom,
        arkProvider: new RestOperatorProvider("http://localhost:7070"),
        onchainProvider: new EsploraProvider(ESPLORA_URL.mutinynet),
        storage: {
            walletRepository: walletRepo,
            contractRepository: new InMemoryContractRepository(),
        },
    });
    return { wallet, state, provider: custom };
}

describe("Wallet.getNewAddresses", () => {
    describe("HD allocation", () => {
        it("mints every requested type at ONE shared HD index", async () => {
            const walletRepo = new InMemoryWalletRepository();
            const wallet = await makeHdWallet(walletRepo);

            const before = await watermark(walletRepo);
            const minted = await wallet.getNewAddresses({ types: ["default", "boarding"] });

            expect(minted).toHaveLength(2);
            expect(minted.map((m) => m.contract.type)).toEqual(["default", "boarding"]);

            // The whole point: two addresses, ONE index burned.
            const descriptors = new Set(minted.map((m) => m.signingDescriptor));
            expect(descriptors.size).toBe(1);
            expect(await watermark(walletRepo)).toBe((before ?? -1) + 1);

            // Surfaced directly so callers keeping it beside an invoice do not
            // have to reach through untyped contract metadata and cast.
            for (const m of minted) {
                expect(m.signingDescriptor).toBe(m.contract.metadata?.signingDescriptor);
            }

            await wallet.dispose();
        });

        it("defaults to a single offchain address when no types are given", async () => {
            const wallet = await makeHdWallet();

            const minted = await wallet.getNewAddresses();

            expect(minted).toHaveLength(1);
            expect(minted[0].contract.type).toBe("default");

            await wallet.dispose();
        });

        it("returns a different address on every call with no payment in between", async () => {
            const wallet = await makeHdWallet();

            const first = await wallet.getNewAddresses();
            const second = await wallet.getNewAddresses();

            // The reported bug: rotation used to require a `vtxo_received`, so
            // two receive addresses could not be outstanding at once.
            expect(second[0].address).not.toBe(first[0].address);
            expect(signingDescriptorIndex(second[0].signingDescriptor)).toBeGreaterThan(
                signingDescriptorIndex(first[0].signingDescriptor),
            );

            await wallet.dispose();
        });

        it("still slides the look-ahead band when one type fails midway", async () => {
            const wallet = await makeHdWallet();
            const manager = await wallet.getContractManager();

            // The watermark moves before any contract is written, so a failure
            // partway through still leaves the band trailing the stream.
            const refill = vi.spyOn(manager, "refillLookAhead");
            let calls = 0;
            vi.spyOn(manager, "createContract").mockImplementation(async () => {
                if (++calls === 2) throw new Error("registration failed");
                return { type: "default", params: {}, script: "", address: "" } as never;
            });

            await expect(
                wallet.getNewAddresses({ types: ["default", "boarding"] }),
            ).rejects.toThrow("registration failed");
            expect(refill).toHaveBeenCalled();

            vi.restoreAllMocks();
            await wallet.dispose();
        });

        it("persists each minted address as an active, watched contract", async () => {
            const contractRepo = new InMemoryContractRepository();
            const wallet = await makeHdWallet(new InMemoryWalletRepository(), contractRepo);

            const [minted] = await wallet.getNewAddresses();

            const row = (await collectContracts(contractRepo, {})).find(
                (c) => c.script === minted.contract.script,
            );
            expect(row).toBeDefined();
            expect(row!.state).toBe("active");
            // Carried so `signerForDescriptor` can recover the per-index key.
            expect(typeof row!.metadata?.signingDescriptor).toBe("string");

            await wallet.dispose();
        });

        it("hands out the onchain address for boarding, not the row's Arkade encoding", async () => {
            const wallet = await makeHdWallet();

            const minted = await wallet.getNewAddresses({ types: ["default", "boarding"] });
            const offchain = minted.find((m) => m.contract.type === "default")!;
            const boarding = minted.find((m) => m.contract.type === "boarding")!;

            // A boarding contract row stores the ark-encoded address, so the
            // usable onchain address has to come from `address`, not `contract`.
            expect(boarding.address.startsWith("tb1")).toBe(true);
            expect(boarding.contract.address.startsWith("tark1")).toBe(true);
            expect(boarding.address).not.toBe(boarding.contract.address);

            // Offchain has no such split.
            expect(offchain.address).toBe(offchain.contract.address);
            expect(offchain.address.startsWith("tark1")).toBe(true);

            await wallet.dispose();
        });

        it("rejects an empty types list instead of burning an index for nothing", async () => {
            const walletRepo = new InMemoryWalletRepository();
            const wallet = await makeHdWallet(walletRepo);

            const before = await watermark(walletRepo);
            // Reporting success while allocating nothing would leave an
            // unexplained gap in the index stream.
            await expect(wallet.getNewAddresses({ types: [] })).rejects.toThrow(
                /at least one address type/,
            );
            expect(await watermark(walletRepo)).toBe(before);

            await wallet.dispose();
        });

        it("allocates through a custom DescriptorProvider, not just the built-in HD one", async () => {
            const walletRepo = new InMemoryWalletRepository();
            const wallet = await makeCustomProviderWallet(walletRepo);

            // The provider can allocate, so `forceNew` must be honoured rather
            // than mistaken for a wallet with no HD stream.
            const first = await wallet.getNewAddresses({ forceNew: true });
            const second = await wallet.getNewAddresses({ forceNew: true });

            expect(second[0].address).not.toBe(first[0].address);
            expect(second[0].address).not.toBe(await wallet.getAddress());

            await wallet.dispose();
        });
    });

    describe("display neutrality", () => {
        it("does not change getAddress() or getBoardingAddress()", async () => {
            const wallet = await makeHdWallet();

            const receiveBefore = await wallet.getAddress();
            const boardingBefore = await wallet.getBoardingAddress();

            const minted = await wallet.getNewAddresses({ types: ["default", "boarding"] });
            expect(minted.map((m) => m.address)).not.toContain(receiveBefore);

            expect(await wallet.getAddress()).toBe(receiveBefore);
            expect(await wallet.getBoardingAddress()).toBe(boardingBefore);

            await wallet.dispose();
        });

        it("is not adopted as the display address across a restart", async () => {
            const walletRepo = new InMemoryWalletRepository();
            const contractRepo = new InMemoryContractRepository();

            const first = await makeHdWallet(walletRepo, contractRepo);
            const receiveBefore = await first.getAddress();
            const boardingBefore = await first.getBoardingAddress();
            await first.getNewAddresses({ types: ["default", "boarding"] });
            await first.dispose();

            // Minted rows are written UNTAGGED, so neither boot lookup adopts
            // them — a side address must never hijack the advertised one.
            const second = await makeHdWallet(walletRepo, contractRepo);
            expect(await second.getAddress()).toBe(receiveBefore);
            expect(await second.getBoardingAddress()).toBe(boardingBefore);
            await second.dispose();
        });
    });

    describe("public wallet wrappers", () => {
        // One minted entry, shaped like the real thing. Everything here is
        // plain data on purpose: it has to survive structured clone on the way
        // back from the worker.
        const minted = [
            {
                address: "tark1qminted",
                signingDescriptor: "tr([73c5da0a/86'/1'/0']tpubD6/0/7)",
                contract: {
                    type: "default",
                    params: { pubKey: "aa" },
                    script: "5120aa",
                    address: "tark1qminted",
                    state: "active",
                    createdAt: 1,
                },
            },
        ];

        it("the worker handler mints through the wallet it owns", async () => {
            const handler = new WalletMessageHandler();
            const getNewAddresses = vi.fn().mockResolvedValue(minted);
            const wallet = {
                getNewAddresses,
                identity: SingleKey.fromHex(SINGLEKEY_HEX),
                network: getNetwork("mutinynet"),
                indexerProvider: {},
            };
            const binding = testWalletBinding(
                await wallet.identity.xOnlyPublicKey(),
                "http://localhost:7070",
                wallet.network.name,
            );
            await handler.start(
                {
                    wallet: wallet as never,
                    readonlyWallet: wallet as never,
                    arkProvider: {} as never,
                    walletRequestBinding: binding,
                },
                { walletRepository: new InMemoryWalletRepository() },
            );
            const response: any = await handler.handleMessage(
                scopedWalletRequest(
                    {
                        id: "1",
                        tag: DEFAULT_MESSAGE_TAG,
                        type: "GET_NEW_ADDRESSES",
                        payload: { types: ["default", "boarding"], forceNew: true },
                    } as any,
                    binding,
                ),
            );

            // The worker is the single writer of the HD watermark, so the page
            // must be able to reach the whole operation, not just the index.
            expect(getNewAddresses).toHaveBeenCalledWith({
                types: ["default", "boarding"],
                forceNew: true,
            });
            expect(response.type).toBe("NEW_ADDRESSES");
            expect(response.payload.addresses).toEqual(minted);
        });

        // Deliberately no "refuses before init" test: `handleMessage` gates on
        // `readonlyWallet` before the switch, so such a test passes with the
        // `GET_NEW_ADDRESSES` case deleted entirely — it covers the pre-existing
        // guard, not this message.

        it("every wallet shape answers the AddressAllocationCapable probe", async () => {
            const wallet = await makeHdWallet();
            const expo = Object.create(ExpoWallet.prototype) as ExpoWallet;

            // Feature detection, not policy: a consumer holding an `IWallet`
            // has no other way to ask whether minting is reachable, since
            // `getNewAddresses` is deliberately not on `IWallet` itself.
            expect(isAddressAllocationCapable(wallet)).toBe(true);
            expect(isAddressAllocationCapable(expo)).toBe(true);
            expect(isAddressAllocationCapable(ServiceWorkerWallet.prototype)).toBe(true);

            // A wallet predating the capability must read as "cannot", not
            // throw at the call site.
            expect(isAddressAllocationCapable({ getAddress: () => "" })).toBe(false);
            expect(isAddressAllocationCapable(undefined)).toBe(false);

            await wallet.dispose();
        });

        it("ExpoWallet forwards to the wallet it wraps", async () => {
            const getNewAddresses = vi.fn().mockResolvedValue(minted);
            const expo = Object.create(ExpoWallet.prototype) as ExpoWallet;
            (expo as any).wallet = { getNewAddresses };

            const opts = { types: ["boarding"] as const, forceNew: true };
            await expect(expo.getNewAddresses(opts)).resolves.toEqual(minted);
            expect(getNewAddresses).toHaveBeenCalledWith(opts);
        });
    });

    describe("a rotated wallet whose provider declines to allocate", () => {
        // The wallet still has display addresses, but they belong to HD
        // children — not to the identity key. Answering with the identity
        // descriptor pairs a rotated address with a signer that holds the
        // wrong key, which surfaces only when the spend is attempted.
        it("reports the descriptor that actually owns the boarding address", async () => {
            const walletRepo = new InMemoryWalletRepository();
            const { wallet, state } = await makeDecliningProviderWallet(walletRepo);

            // Rotate the DISPLAY boarding address off index 0.
            const baseline = await wallet.getBoardingAddress();
            const rotated = await wallet.getNewBoardingAddress();
            expect(rotated).not.toBe(baseline);

            state.declining = true;
            const [boarding] = await wallet.getNewAddresses({ types: ["boarding"] });

            expect(boarding.address).toBe(await wallet.getBoardingAddress());
            // The reported descriptor must be the row's own, not `tr(identity)`.
            expect(boarding.signingDescriptor).toBe(boarding.contract.metadata?.signingDescriptor);
            expect(signingDescriptorIndex(boarding.signingDescriptor)).toBeGreaterThan(0);
            // And it must actually resolve to a signer for that address.
            const signer = await wallet.signerForDescriptor(boarding.signingDescriptor);
            expect(await signer.xOnlyPublicKey()).toEqual(
                deriveDescriptorLeafPubKey(boarding.signingDescriptor),
            );

            await wallet.dispose();
        });

        it("returns the wallet's real display receive address, not the identity one", async () => {
            const walletRepo = new InMemoryWalletRepository();
            const { wallet, state, provider } = await makeDecliningProviderWallet(walletRepo);

            // Rotate the DISPLAY receive address the way WalletReceiveRotator
            // does: persist the contract, then commit the tapscript.
            //
            // Allocated straight from the provider, not via
            // `wallet.getNextSigningDescriptor()` — that answers the identity
            // descriptor for any non-`HDDescriptorProvider` wallet and never
            // advances, so the rotation would land back on index 0, whose leaf
            // key IS the identity key, making the assertion below vacuous.
            await provider.getNextSigningDescriptor();
            const descriptor = (await provider.getNextSigningDescriptor())!;
            expect(signingDescriptorIndex(descriptor)).toBeGreaterThan(0);
            const built = buildReceiveContract(
                wallet.offchainTapscript,
                descriptor,
                wallet.network.hrp,
                true,
            );
            await (await wallet.getContractManager()).createContract(built.params);
            wallet.setOffchainTapscriptForRotation(built.tapscript);
            const displayed = await wallet.getAddress();

            state.declining = true;
            const [receive] = await wallet.getNewAddresses();

            // Rebuilding the script from the identity key instead of reading
            // the display row would hand back a DIFFERENT address here.
            expect(receive.address).toBe(displayed);
            expect(receive.signingDescriptor).toBe(descriptor);

            await wallet.dispose();
        });
    });

    describe("wallets with no HD stream", () => {
        it("throws when forceNew is set", async () => {
            const wallet = await makeStaticWallet();

            await expect(wallet.getNewAddresses({ forceNew: true })).rejects.toThrow(
                WalletCannotAllocateAddressError,
            );

            await wallet.dispose();
        });

        it("returns the current addresses and burns nothing without forceNew", async () => {
            const walletRepo = new InMemoryWalletRepository();
            const wallet = await makeStaticWallet(walletRepo);

            const minted = await wallet.getNewAddresses({ types: ["default", "boarding"] });

            expect(minted.find((m) => m.contract.type === "default")!.address).toBe(
                await wallet.getAddress(),
            );
            expect(minted.find((m) => m.contract.type === "boarding")!.address).toBe(
                await wallet.getBoardingAddress(),
            );
            // No HD watermark exists to move.
            expect(await watermark(walletRepo)).toBeUndefined();

            await wallet.dispose();
        });

        it("returns the genuine persisted baseline rows, not synthesized ones", async () => {
            const contractRepo = new InMemoryContractRepository();
            const wallet = await Wallet.create({
                identity: SingleKey.fromHex(SINGLEKEY_HEX),
                walletMode: "static",
                arkProvider: new RestOperatorProvider("http://localhost:7070"),
                onchainProvider: new EsploraProvider(ESPLORA_URL.mutinynet),
                storage: {
                    walletRepository: new InMemoryWalletRepository(),
                    contractRepository: contractRepo,
                },
            });

            // The contract manager is built lazily and registers the index-0
            // baselines as it comes up, so force that first — snapshotting
            // before it exists would compare against an empty repository and
            // prove nothing.
            await wallet.getContractManager();
            const before = await collectContracts(contractRepo, {});
            expect(before.length).toBeGreaterThan(0);
            const beforeByScript = new Map(before.map((c) => [c.script, c.createdAt]));

            const [minted] = await wallet.getNewAddresses();

            // `createContract` is first-wins on script, so a static wallet gets
            // back the very row registered at construction: same script, same
            // `createdAt`, and no new row written.
            expect(beforeByScript.has(minted.contract.script)).toBe(true);
            expect(minted.contract.createdAt).toBe(beforeByScript.get(minted.contract.script));
            expect(await collectContracts(contractRepo, {})).toHaveLength(before.length);
            expect(minted.contract.state).toBe("active");

            await wallet.dispose();
        });
    });
});
