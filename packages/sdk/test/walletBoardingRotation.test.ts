import { collectContracts } from "../src/repositories/contractRepository";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { hex } from "@scure/base";
import {
    Wallet,
    MnemonicIdentity,
    SingleKey,
    InMemoryWalletRepository,
    InMemoryContractRepository,
    RestOperatorProvider,
    toXOnlySignerHex,
    ESPLORA_URL,
    EsploraProvider,
} from "../src";
import { jsonResponse } from "./helpers/response";
import { DefaultVtxo } from "../src/script/default";
import { timelockToSequence } from "../src/utils/timelock";
import { toOnchainCoinRow } from "../src/contracts/onchainCoins";
import { saveVtxosForContract } from "../src/contracts/vtxoOwnership";

/**
 * Per-derivation boarding rotation (plan §6-II).
 *
 * Mirrors the harness in `test/walletHdRotation.test.ts`: mock the minimum
 * `fetch` / `EventSource` surface so `Wallet.create` succeeds, then drive the
 * explicit boarding allocator (`getNewBoardingAddress`) directly. Boarding
 * coins are always reported empty by the onchain stub, so these tests exercise
 * allocation / boot / receive-drift only — spending is covered elsewhere.
 */

const MNEMONIC =
    "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const SINGLEKEY_HEX = "ce66c68f8875c0c98a502c666303dc183a21600130013c06f9d1edf60207abf2";
const SERVER_PUBKEY_HEX = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
// A second, unrelated server key — stands in for a previous ASP. Valid hex so
// `BoardingContractHandler.createScript` would succeed on it absent the filter.
const FOREIGN_SERVER_PUBKEY_HEX =
    "9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a4b3c2d1e0f9a8b";

const mockArkInfo = {
    signerPubkey: SERVER_PUBKEY_HEX,
    forfeitPubkey: SERVER_PUBKEY_HEX,
    batchExpiry: BigInt(144),
    unilateralExitDelay: BigInt(144),
    boardingExitDelay: BigInt(144),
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
        // Esplora onchain (boarding coins, txs, …) — empty.
        return reply([]);
    });
});

afterEach(() => {
    vi.unstubAllGlobals();
});

function makeHdWallet(
    walletRepo?: InMemoryWalletRepository,
    contractRepo?: InMemoryContractRepository,
    boardingTimelock?: { type: "blocks"; value: bigint },
) {
    return Wallet.create({
        identity: MnemonicIdentity.fromMnemonic(MNEMONIC, { isMainnet: false }),
        boardingTimelock,
        walletMode: "hd",
        arkProvider: new RestOperatorProvider("http://localhost:7070"),
        onchainProvider: new EsploraProvider(ESPLORA_URL.mutinynet),
        storage: {
            walletRepository: walletRepo ?? new InMemoryWalletRepository(),
            contractRepository: contractRepo ?? new InMemoryContractRepository(),
        },
    });
}

describe("Wallet boarding rotation", () => {
    describe("static / auto (no rotation)", () => {
        it("getNewBoardingAddress returns the fixed index-0 boarding address — no index burned", async () => {
            const walletRepo = new InMemoryWalletRepository();
            const wallet = await Wallet.create({
                identity: SingleKey.fromHex(SINGLEKEY_HEX),
                walletMode: "static",
                arkProvider: new RestOperatorProvider("http://localhost:7070"),
                onchainProvider: new EsploraProvider(ESPLORA_URL.mutinynet),
                storage: {
                    walletRepository: walletRepo,
                    contractRepository: new InMemoryContractRepository(),
                },
            });

            const fixed = await wallet.getBoardingAddress();
            const next = await wallet.getNewBoardingAddress();
            expect(next).toBe(fixed);
            // No HD watermark touched — static wallets never allocate.
            const state = await walletRepo.getWalletState();
            expect(state?.settings?.hd).toBeUndefined();

            await wallet.dispose();
        });
    });

    describe("HD rotation", () => {
        it("getBoardingAddress is a stable read (does not burn an index)", async () => {
            const walletRepo = new InMemoryWalletRepository();
            const wallet = await makeHdWallet(walletRepo);

            const a1 = await wallet.getBoardingAddress();
            const a2 = await wallet.getBoardingAddress();
            expect(a2).toBe(a1);

            const state = await walletRepo.getWalletState();
            expect(state?.settings?.hd?.lastIndexUsed).toBe(0);

            await wallet.dispose();
        });

        it("getNewBoardingAddress advances the index, persists a tagged boarding contract, and swaps the current tapscript", async () => {
            const walletRepo = new InMemoryWalletRepository();
            const contractRepo = new InMemoryContractRepository();
            const wallet = await makeHdWallet(walletRepo, contractRepo);

            const before = await wallet.getBoardingAddress();
            const rotated = await wallet.getNewBoardingAddress();

            // A fresh boarding address (different HD index).
            expect(rotated).not.toBe(before);
            // The current display swapped to it.
            expect(await wallet.getBoardingAddress()).toBe(rotated);
            // Shared watermark advanced (boot allocated 0; boarding took 1).
            const state = await walletRepo.getWalletState();
            expect(state?.settings?.hd?.lastIndexUsed).toBe(1);

            // The rotated boarding script is persisted as a tagged, active
            // `boarding` contract.
            const rotatedScript = hexEncode(wallet.boardingTapscript.pkScript);
            const row = (await collectContracts(contractRepo, {})).find(
                (c) => c.script === rotatedScript,
            );
            expect(row).toBeDefined();
            expect(row!.type).toBe("boarding");
            expect(row!.state).toBe("active");
            expect(row!.metadata?.source).toBe("wallet-receive");
            expect(typeof row!.metadata?.signingDescriptor).toBe("string");

            await wallet.dispose();
        });

        it("boot restores the most recently allocated boarding address across restarts", async () => {
            const walletRepo = new InMemoryWalletRepository();
            const contractRepo = new InMemoryContractRepository();

            const first = await makeHdWallet(walletRepo, contractRepo);
            const rotated = await first.getNewBoardingAddress();
            await first.dispose();

            // Restart on the same repos — boot picks the newest tagged
            // `boarding` contract and re-derives the boarding tapscript there.
            const second = await makeHdWallet(walletRepo, contractRepo);
            expect(await second.getBoardingAddress()).toBe(rotated);
            await second.dispose();
        });

        it("a boarding-only rotation does NOT drift the L2 receive address on reboot (receive-boot fix)", async () => {
            const walletRepo = new InMemoryWalletRepository();
            const contractRepo = new InMemoryContractRepository();

            const first = await makeHdWallet(walletRepo, contractRepo);
            const receiveBefore = await first.getAddress();

            // Boarding allocation advances the shared watermark with NO L2
            // `vtxo_received`, so the L2 receive must stay at index 0.
            await first.getNewBoardingAddress();
            expect(await first.getAddress()).toBe(receiveBefore);
            const stateAfter = await walletRepo.getWalletState();
            expect(stateAfter?.settings?.hd?.lastIndexUsed).toBe(1);
            await first.dispose();

            // Reboot: the watermark is 1 (consumed by boarding) and there is no
            // tagged L2 receive row. The boot must resolve receive to the
            // baseline index-0 key, NOT the boarding-consumed index.
            const second = await makeHdWallet(walletRepo, contractRepo);
            expect(await second.getAddress()).toBe(receiveBefore);
            await second.dispose();
        });
    });

    describe("rotate-on-board (settle trigger)", () => {
        // Fake settle inputs: boarding coins are the non-VTXO coins (no
        // `virtualStatus`); VTXOs carry one. The rotate-on-board helper keys
        // off exactly this discriminator, so we don't need a full settle.
        const boardingCoin = {
            txid: "ab".repeat(32),
            vout: 0,
            value: 100_000,
            status: { confirmed: true },
        };
        const vtxoCoin = {
            txid: "cd".repeat(32),
            vout: 0,
            value: 100_000,
            script: "51".repeat(17),
            virtualStatus: { state: "settled" },
        };

        it("rotates the boarding address after a settle that consumed a boarding input", async () => {
            const walletRepo = new InMemoryWalletRepository();
            const wallet = await makeHdWallet(walletRepo);

            const before = await wallet.getBoardingAddress();
            await (wallet as any).maybeRotateBoardingAfterBoard([boardingCoin]);
            const after = await wallet.getBoardingAddress();

            // The board burned an index and swapped the current boarding address.
            expect(after).not.toBe(before);
            const state = await walletRepo.getWalletState();
            expect(state?.settings?.hd?.lastIndexUsed).toBe(1);

            await wallet.dispose();
        });

        it("does NOT rotate after a settle that consumed only VTXOs (renewal / offboard)", async () => {
            const walletRepo = new InMemoryWalletRepository();
            const wallet = await makeHdWallet(walletRepo);

            const before = await wallet.getBoardingAddress();
            await (wallet as any).maybeRotateBoardingAfterBoard([vtxoCoin]);

            // No boarding input ⇒ no board ⇒ boarding address untouched.
            expect(await wallet.getBoardingAddress()).toBe(before);
            const state = await walletRepo.getWalletState();
            expect(state?.settings?.hd?.lastIndexUsed).toBe(0);

            await wallet.dispose();
        });

        it("ignores arknote string inputs without crashing, and still rotates on a mixed board", async () => {
            const walletRepo = new InMemoryWalletRepository();
            const wallet = await makeHdWallet(walletRepo);

            const before = await wallet.getBoardingAddress();
            // A string input alongside a boarding coin: the `typeof` guard must
            // skip the string before the `in` test (which throws on strings).
            await (wallet as any).maybeRotateBoardingAfterBoard(["arknote-string", boardingCoin]);

            expect(await wallet.getBoardingAddress()).not.toBe(before);

            await wallet.dispose();
        });

        it("does NOT rotate for a static / auto wallet (no descriptor provider) even after a board", async () => {
            const walletRepo = new InMemoryWalletRepository();
            const wallet = await Wallet.create({
                identity: SingleKey.fromHex(SINGLEKEY_HEX),
                walletMode: "static",
                arkProvider: new RestOperatorProvider("http://localhost:7070"),
                onchainProvider: new EsploraProvider(ESPLORA_URL.mutinynet),
                storage: {
                    walletRepository: walletRepo,
                    contractRepository: new InMemoryContractRepository(),
                },
            });

            const before = await wallet.getBoardingAddress();
            await (wallet as any).maybeRotateBoardingAfterBoard([boardingCoin]);

            expect(await wallet.getBoardingAddress()).toBe(before);
            const state = await walletRepo.getWalletState();
            expect(state?.settings?.hd).toBeUndefined();

            await wallet.dispose();
        });
    });

    describe("boarding-address discovery (server-pubkey filter)", () => {
        it("ignores boarding rows registered against a different ASP server", async () => {
            const contractRepo = new InMemoryContractRepository();
            const wallet = await makeHdWallet(new InMemoryWalletRepository(), contractRepo);

            // Read the wallet's own server key in the exact form the filter
            // compares against, so the test is independent of compressed vs
            // x-only encoding.
            const ownServerHex = hexEncode(wallet.boardingTapscript.options.serverPubKey);
            expect(ownServerHex).not.toBe(FOREIGN_SERVER_PUBKEY_HEX);

            const ownAddresses = new Set(await wallet.getBoardingAddresses());

            // A boarding row this wallet owns but that was registered against a
            // DIFFERENT server (e.g. a repo recovered while pointed at a
            // previous ASP). Params are otherwise valid, so without the server
            // filter `createScript` would succeed and surface a spurious
            // boarding address — the assertion below would then fail.
            await contractRepo.saveContract({
                type: "boarding",
                params: {
                    pubKey: SINGLEKEY_HEX,
                    serverPubKey: FOREIGN_SERVER_PUBKEY_HEX,
                    csvTimelock: "144",
                },
                script: "ab".repeat(32), // not consulted by getBoardingTapscripts
                address: "tb1pforeign-unused",
                state: "active",
                createdAt: 1,
            });

            const withForeign = new Set(await wallet.getBoardingAddresses());
            // The foreign-server row contributed no boarding address: it was
            // filtered out before its script was ever built.
            expect(withForeign).toEqual(ownAddresses);

            await wallet.dispose();
        });

        it("logs and skips a malformed boarding row without aborting discovery", async () => {
            const contractRepo = new InMemoryContractRepository();
            const wallet = await makeHdWallet(new InMemoryWalletRepository(), contractRepo);

            const ownServerHex = hexEncode(wallet.boardingTapscript.options.serverPubKey);
            const before = new Set(await wallet.getBoardingAddresses());

            const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
            // Passes the server filter (right server) but the owner key is
            // unparseable, so createScript throws inside discovery.
            await contractRepo.saveContract({
                type: "boarding",
                params: { pubKey: "not-hex", serverPubKey: ownServerHex, csvTimelock: "144" },
                script: "deadbeef",
                address: "tb1pbad-unused",
                state: "active",
                createdAt: 1,
            });

            const after = new Set(await wallet.getBoardingAddresses());
            // Discovery still returns the good addresses — the bad row didn't
            // abort it…
            expect(after).toEqual(before);
            // …and the malformed row was surfaced, not silently swallowed.
            expect(warn).toHaveBeenCalledWith(
                "Skipping malformed boarding contract",
                "deadbeef",
                expect.anything(),
            );

            warn.mockRestore();
            await wallet.dispose();
        });
    });

    // Grouped boarding discovery for the deprecated-signer migration (Section 7).
    describe("getBoardingUtxosForSigners (Section 7)", () => {
        it("returns a group for a deprecated-signer boarding row with its own serverPubKey and csvTimelock", async () => {
            const contractRepo = new InMemoryContractRepository();
            const wallet = await makeHdWallet(new InMemoryWalletRepository(), contractRepo);

            const currentSigner = toXOnlySignerHex(
                hexEncode(wallet.boardingTapscript.options.serverPubKey),
            );
            const depSigner = toXOnlySignerHex(FOREIGN_SERVER_PUBKEY_HEX);
            expect(depSigner).not.toBe(currentSigner);

            // An old-signer boarding row with a DIFFERENT per-row CSV delay (288
            // blocks) than the wallet's current boarding tapscript (144).
            await contractRepo.saveContract({
                type: "boarding",
                params: {
                    pubKey: SINGLEKEY_HEX,
                    serverPubKey: FOREIGN_SERVER_PUBKEY_HEX,
                    csvTimelock: "288",
                },
                script: "cd".repeat(32),
                address: "tb1pdep-unused",
                state: "active",
                createdAt: 1,
            });

            const groups = await wallet.getBoardingUtxosForSigners(
                new Set([currentSigner, depSigner]),
            );

            const rowScript = new DefaultVtxo.Script({
                pubKey: hex.decode(SINGLEKEY_HEX),
                serverPubKey: hex.decode(FOREIGN_SERVER_PUBKEY_HEX),
                csvTimelock: { type: "blocks", value: 288n },
            });
            const depGroup = groups.find(
                (g) => hexEncode(g.tapscript.pkScript) === hexEncode(rowScript.pkScript),
            );
            expect(depGroup).toBeDefined();
            // CSV decoded from THIS row's exit leaf — the per-row delay, not the
            // wallet's current 144.
            expect(depGroup!.csvTimelock).toEqual({ type: "blocks", value: 288n });

            await wallet.dispose();
        });

        it("excludes a deprecated-signer row when its key is not in the allowed set (current-only)", async () => {
            const contractRepo = new InMemoryContractRepository();
            const wallet = await makeHdWallet(new InMemoryWalletRepository(), contractRepo);

            const currentSigner = toXOnlySignerHex(
                hexEncode(wallet.boardingTapscript.options.serverPubKey),
            );
            const depSigner = toXOnlySignerHex(FOREIGN_SERVER_PUBKEY_HEX);

            await contractRepo.saveContract({
                type: "boarding",
                params: {
                    pubKey: SINGLEKEY_HEX,
                    serverPubKey: FOREIGN_SERVER_PUBKEY_HEX,
                    csvTimelock: "288",
                },
                script: "cd".repeat(32),
                address: "tb1pdep-unused",
                state: "active",
                createdAt: 1,
            });

            // Current-signer-only set: the deprecated row must NOT surface.
            const currentOnly = await wallet.getBoardingUtxosForSigners(new Set([currentSigner]));
            expect(currentOnly.some((g) => g.serverPubKey === depSigner)).toBe(false);

            // getBoardingUtxos() is the current-signer-only flatten and likewise
            // never touches the deprecated address (empty onchain stub → []).
            expect(await wallet.getBoardingUtxos()).toEqual([]);

            await wallet.dispose();
        });

        it("queries a deprecated index-zero boarding script persisted as a default contract", async () => {
            const contractRepo = new InMemoryContractRepository();
            const wallet = await makeHdWallet(new InMemoryWalletRepository(), contractRepo);
            const currentSigner = toXOnlySignerHex(
                hexEncode(wallet.boardingTapscript.options.serverPubKey),
            );
            const depSigner = toXOnlySignerHex(FOREIGN_SERVER_PUBKEY_HEX);
            const csvTimelock =
                wallet.boardingTapscript.options.csvTimelock ?? DefaultVtxo.Script.DEFAULT_TIMELOCK;
            const baseline = new DefaultVtxo.Script({
                pubKey: await wallet.identity.xOnlyPublicKey(),
                serverPubKey: hex.decode(FOREIGN_SERVER_PUBKEY_HEX),
                csvTimelock,
            });
            const address = baseline
                .address(wallet.network.hrp, baseline.options.serverPubKey)
                .encode();
            await contractRepo.saveContract({
                type: "default",
                params: {
                    pubKey: hexEncode(baseline.options.pubKey),
                    serverPubKey: FOREIGN_SERVER_PUBKEY_HEX,
                    csvTimelock: String(timelockToSequence(csvTimelock)),
                },
                script: hexEncode(baseline.pkScript),
                address,
                state: "active",
                createdAt: 1,
            });
            const getCoins = vi.spyOn(wallet.onchainProvider, "getCoins");

            await wallet.getBoardingUtxosForSigners(new Set([currentSigner, depSigner]));

            expect(getCoins).toHaveBeenCalledWith(baseline.onchainAddress(wallet.network));
            await wallet.dispose();
        });

        describe("current-signer default rows", () => {
            const OLD_CSV = { type: "blocks", value: 288n } as const;

            async function saveDefaultRow(
                wallet: Awaited<ReturnType<typeof makeHdWallet>>,
                contractRepo: InMemoryContractRepository,
                opts: {
                    pubKey?: Uint8Array;
                    scope?: "both";
                    csv?: { type: "blocks"; value: bigint };
                },
            ) {
                const csv = opts.csv ?? OLD_CSV;
                const script = new DefaultVtxo.Script({
                    pubKey: opts.pubKey ?? (await wallet.identity.xOnlyPublicKey()),
                    serverPubKey: wallet.boardingTapscript.options.serverPubKey,
                    csvTimelock: csv,
                });
                await contractRepo.saveContract({
                    type: "default",
                    params: {
                        pubKey: hexEncode(script.options.pubKey),
                        serverPubKey: hexEncode(script.options.serverPubKey),
                        csvTimelock: String(timelockToSequence(csv)),
                    },
                    script: hexEncode(script.pkScript),
                    address: script
                        .address(wallet.network.hrp, script.options.serverPubKey)
                        .encode(),
                    state: "active",
                    createdAt: 1,
                    ...(opts.scope ? { scope: opts.scope } : {}),
                });
                return script;
            }

            it("reads a coalesced (`both`) row whose delay differs from the current boarding delay", async () => {
                const contractRepo = new InMemoryContractRepository();
                const wallet = await makeHdWallet(new InMemoryWalletRepository(), contractRepo);
                const script = await saveDefaultRow(wallet, contractRepo, { scope: "both" });
                const getCoins = vi.spyOn(wallet.onchainProvider, "getCoins");

                expect(await wallet.getBoardingAddresses()).toContain(
                    script.onchainAddress(wallet.network),
                );
                await wallet.getBoardingUtxos();
                expect(getCoins).toHaveBeenCalledWith(script.onchainAddress(wallet.network));
                await wallet.dispose();
            });

            it("reads a coalesced row under a non-baseline key", async () => {
                const contractRepo = new InMemoryContractRepository();
                const wallet = await makeHdWallet(new InMemoryWalletRepository(), contractRepo);
                const script = await saveDefaultRow(wallet, contractRepo, {
                    pubKey: hex.decode(SINGLEKEY_HEX),
                    scope: "both",
                });

                expect(await wallet.getBoardingAddresses()).toContain(
                    script.onchainAddress(wallet.network),
                );
                await wallet.dispose();
            });

            // arkd refuses a settle input whose exit delay is below its current boardingExitDelay,
            // so one such coin would fail every settle that includes it.
            it.each([
                { name: "shorter", csv: { type: "blocks", value: 72n } as const, short: true },
                { name: "longer", csv: { type: "blocks", value: 288n } as const, short: false },
            ])(
                "settles a coalesced row coin only when its delay is not $name",
                async ({ csv, short }) => {
                    const contractRepo = new InMemoryContractRepository();
                    const wallet = await makeHdWallet(new InMemoryWalletRepository(), contractRepo);
                    const script = await saveDefaultRow(wallet, contractRepo, {
                        scope: "both",
                        csv,
                    });
                    const address = script.onchainAddress(wallet.network);
                    vi.spyOn(wallet.onchainProvider, "getCoins").mockImplementation(async (a) =>
                        a === address
                            ? [
                                  {
                                      txid: "aa".repeat(32),
                                      vout: 0,
                                      value: 10_000,
                                      status: { confirmed: true, block_height: 1, block_time: 1 },
                                  },
                              ]
                            : [],
                    );

                    // Balance and history still see it.
                    expect(await wallet.getBoardingUtxos()).toHaveLength(1);
                    expect(await wallet.getSelectableBoardingUtxos()).toHaveLength(short ? 0 : 1);
                    const group = (await wallet.getSelectableBoardingUtxoGroups()).find(
                        (g) => g.coins.length > 0,
                    );
                    expect(group?.shortDelay).toBe(short ? true : undefined);
                    await wallet.dispose();
                },
            );

            it("measures a short delay against the operator's, not a longer `boardingTimelock`", async () => {
                const contractRepo = new InMemoryContractRepository();
                const wallet = await makeHdWallet(new InMemoryWalletRepository(), contractRepo, {
                    type: "blocks",
                    value: 288n,
                });
                // The operator's 144 blocks: arkd accepts it.
                const script = await saveDefaultRow(wallet, contractRepo, {
                    scope: "both",
                    csv: { type: "blocks", value: 144n },
                });
                vi.spyOn(wallet.onchainProvider, "getCoins").mockImplementation(async (a) =>
                    a === script.onchainAddress(wallet.network)
                        ? [
                              {
                                  txid: "aa".repeat(32),
                                  vout: 0,
                                  value: 10_000,
                                  status: { confirmed: true, block_height: 1, block_time: 1 },
                              },
                          ]
                        : [],
                );

                expect(await wallet.getSelectableBoardingUtxos()).toHaveLength(1);
                await wallet.dispose();
            });

            it("does not read a unilateral exit at a coalesced row's address as a deposit", async () => {
                const contractRepo = new InMemoryContractRepository();
                const walletRepo = new InMemoryWalletRepository();
                const wallet = await makeHdWallet(walletRepo, contractRepo);
                const script = await saveDefaultRow(wallet, contractRepo, { scope: "both" });
                const [contract] = await collectContracts(contractRepo, {
                    script: hexEncode(script.pkScript),
                });
                const coin = (txid: string) => ({
                    txid,
                    vout: 0,
                    value: 10_000,
                    status: { confirmed: true, block_height: 1, block_time: 1 },
                });
                const exit = coin("aa".repeat(32));
                const deposit = coin("bb".repeat(32));
                // The indexer's unrolled VTXO: the row an exit leaves, without `fromExplorer`.
                const row = toOnchainCoinRow(exit, contract, script);
                await saveVtxosForContract(walletRepo, contract, [
                    { ...row, status: { ...row.status, fromExplorer: undefined } },
                ]);
                vi.spyOn(wallet.onchainProvider, "getCoins").mockImplementation(async (a) =>
                    a === script.onchainAddress(wallet.network) ? [exit, deposit] : [],
                );

                expect((await wallet.getBoardingUtxos()).map((u) => u.txid)).toEqual([
                    deposit.txid,
                ]);

                const address = script.onchainAddress(wallet.network);
                const tx = (txid: string) => ({
                    txid,
                    vin: [],
                    vout: [{ scriptpubkey_address: address, value: 10_000 }],
                    status: { confirmed: true, block_height: 1, block_time: 1 },
                });
                vi.spyOn(wallet.onchainProvider, "getTransactions").mockImplementation(async (a) =>
                    a === address ? ([tx(exit.txid), tx(deposit.txid)] as never) : [],
                );
                vi.spyOn(wallet.onchainProvider, "getTxOutspends").mockResolvedValue([
                    { spent: false },
                ] as never);
                const { boardingTxs } = await wallet.getBoardingTxs();
                expect(boardingTxs.map((t) => t.key.boardingTxid)).toEqual([deposit.txid]);
                await wallet.dispose();
            });

            it("skips a plain offchain default row", async () => {
                const contractRepo = new InMemoryContractRepository();
                const wallet = await makeHdWallet(new InMemoryWalletRepository(), contractRepo);
                const script = await saveDefaultRow(wallet, contractRepo, {});

                expect(await wallet.getBoardingAddresses()).not.toContain(
                    script.onchainAddress(wallet.network),
                );
                await wallet.dispose();
            });
        });
    });
});

// Local hex encoder to avoid importing @scure/base just for one call.
function hexEncode(bytes: Uint8Array): string {
    return Array.from(bytes)
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
}
