import { describe, it, expect, vi } from "vitest";
import { hex } from "@scure/base";
import { CSVMultisigTapscript } from "../src/script/tapscript";
import {
    Wallet,
    ReadonlyWallet,
    InMemoryWalletRepository,
    InMemoryContractRepository,
    ProviderUnavailableError,
    isRetryableProviderError,
    type OperatorProvider,
    type IndexerProvider,
    type OnchainProvider,
    type ReadonlyWalletConfig,
} from "../src";
import type { OperatorInfo } from "../src/providers/ark";
import { FetchError } from "../src/utils/fetch";
import { ReadonlySingleKey } from "../src/identity/singleKey";
import { SingleKey } from "../src/identity/singleKey";
import {
    OPERATOR_INFO_SNAPSHOT_KEY,
    MalformedArkInfoSnapshotError,
    hydrateArkInfo,
    loadArkInfoSnapshot,
    parseStoredArkInfoSnapshot,
    resolveArkInfo,
    saveArkInfoSnapshot,
    saveValidatedArkInfoSnapshot,
    serializeArkInfoSnapshot,
} from "../src/wallet/arkInfoSnapshot";
import { ownAddress } from "./helpers/ownAddress";

// 33-byte compressed key (setupWalletConfig slices the parity byte off).
const serverKeyHex = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const privKeyHex = "ce66c68f8875c0c98a502c666303dc183a21600130013c06f9d1edf60207abf2";

function makeArkInfo(overrides: Partial<OperatorInfo> = {}): OperatorInfo {
    return {
        boardingExitDelay: 144n,
        checkpointTapscript:
            "039d0440b2752079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798ac",
        deprecatedSigners: [{ cutoffDate: 1_700_000_000n, pubkey: "02" + "ab".repeat(32) }],
        digest: "digest-abc",
        dust: 1000n,
        fees: { intentFee: { offchainInput: "1", onchainOutput: "2" }, txFeeRate: "3" },
        forfeitAddress: "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx",
        forfeitPubkey: serverKeyHex,
        network: "mutinynet",
        scheduledSession: {
            duration: 10n,
            fees: { intentFee: {}, txFeeRate: "0" },
            nextEndTime: 20n,
            nextStartTime: 15n,
            period: 30n,
        },
        serviceStatus: { round: "ok" },
        sessionDuration: 3600n,
        signerPubkey: serverKeyHex,
        unilateralExitDelay: 144n,
        utxoMaxAmount: -1n,
        utxoMinAmount: 0n,
        version: "1.2.3",
        vtxoMaxAmount: -1n,
        vtxoMinAmount: 0n,
        ...overrides,
    };
}

describe("serializeArkInfoSnapshot / hydrateArkInfo", () => {
    it("round-trips every field except serviceStatus (reset to {})", () => {
        const info = makeArkInfo();
        const snapshot = serializeArkInfoSnapshot(info, 111);
        const hydrated = hydrateArkInfo(snapshot);
        expect(hydrated).toEqual({ ...info, serviceStatus: {} });
    });

    it("produces a JSON-safe snapshot (no bigints survive)", () => {
        const snapshot = serializeArkInfoSnapshot(makeArkInfo(), 111);
        expect(() => JSON.stringify(snapshot)).not.toThrow();
        // bigints are stringified
        expect(snapshot.arkInfo.unilateralExitDelay).toBe("144");
        expect(snapshot.arkInfo.utxoMaxAmount).toBe("-1");
        expect(snapshot.arkInfo.deprecatedSigners[0].cutoffDate).toBe("1700000000");
        expect(snapshot.arkInfo.scheduledSession?.period).toBe("30");
        expect(snapshot.version).toBe(1);
        expect(snapshot.savedAt).toBe(111);
        expect(snapshot.source).toBe("arkade.getInfo");
    });

    it("round-trips when scheduledSession is absent", () => {
        const info = makeArkInfo({ scheduledSession: undefined });
        const hydrated = hydrateArkInfo(serializeArkInfoSnapshot(info, 1));
        expect(hydrated.scheduledSession).toBeUndefined();
        expect(hydrated).toEqual({ ...info, serviceStatus: {} });
    });

    it("round-trips vtxoTreeExpiry when advertised", () => {
        const info = makeArkInfo({ vtxoTreeExpiry: 604_672n });
        const snapshot = serializeArkInfoSnapshot(info, 1);
        expect(snapshot.arkInfo.vtxoTreeExpiry).toBe("604672");
        expect(hydrateArkInfo(snapshot).vtxoTreeExpiry).toBe(604_672n);
    });

    it("keeps vtxoTreeExpiry undefined when not advertised — never 0n", () => {
        const snapshot = serializeArkInfoSnapshot(makeArkInfo(), 1);
        expect(snapshot.arkInfo.vtxoTreeExpiry).toBeUndefined();
        expect(hydrateArkInfo(snapshot).vtxoTreeExpiry).toBeUndefined();
    });

    it("accepts a v1 snapshot written before vtxoTreeExpiry existed", () => {
        const raw = JSON.parse(JSON.stringify(serializeArkInfoSnapshot(makeArkInfo(), 1)));
        delete raw.arkInfo.vtxoTreeExpiry;
        expect(() => parseStoredArkInfoSnapshot(raw)).not.toThrow();
        expect(hydrateArkInfo(parseStoredArkInfoSnapshot(raw)).vtxoTreeExpiry).toBeUndefined();
    });

    it("round-trips the transaction limits when advertised", () => {
        const info = makeArkInfo({ maxTxWeight: 40_000n, maxOpReturnOutputs: 3n });
        const snapshot = serializeArkInfoSnapshot(info, 1);
        expect(snapshot.arkInfo.maxTxWeight).toBe("40000");
        expect(snapshot.arkInfo.maxOpReturnOutputs).toBe("3");
        expect(hydrateArkInfo(snapshot)).toEqual({ ...info, serviceStatus: {} });
    });

    it("keeps the transaction limits undefined when not advertised — never 0n", () => {
        // 0n would say the operator accepts no transaction and forbids
        // OP_RETURN outright, which is the opposite of "did not say".
        const snapshot = serializeArkInfoSnapshot(makeArkInfo(), 1);
        expect(hydrateArkInfo(snapshot).maxTxWeight).toBeUndefined();
        expect(hydrateArkInfo(snapshot).maxOpReturnOutputs).toBeUndefined();
    });

    it("accepts a snapshot written before the transaction limits existed", () => {
        const raw = JSON.parse(
            JSON.stringify(
                serializeArkInfoSnapshot(
                    makeArkInfo({ maxTxWeight: 40_000n, maxOpReturnOutputs: 3n }),
                    1,
                ),
            ),
        );
        delete raw.arkInfo.maxTxWeight;
        delete raw.arkInfo.maxOpReturnOutputs;
        const hydrated = hydrateArkInfo(parseStoredArkInfoSnapshot(raw));
        expect(hydrated.maxTxWeight).toBeUndefined();
        expect(hydrated.maxOpReturnOutputs).toBeUndefined();
    });
});

describe("parseStoredArkInfoSnapshot", () => {
    it("accepts a well-formed snapshot", () => {
        const snapshot = serializeArkInfoSnapshot(makeArkInfo(), 1);
        expect(parseStoredArkInfoSnapshot(JSON.parse(JSON.stringify(snapshot)))).toEqual(snapshot);
    });

    it.each([
        ["non-object", 42],
        ["wrong version", { version: 2 }],
        ["missing savedAt", { version: 1, source: "arkade.getInfo", arkInfo: {} }],
        ["wrong source", { version: 1, savedAt: 1, source: "x", arkInfo: {} }],
    ])("rejects %s", (_label, raw) => {
        expect(() => parseStoredArkInfoSnapshot(raw)).toThrow(MalformedArkInfoSnapshotError);
    });

    it("rejects a non-decimal bigint field", () => {
        const snapshot = serializeArkInfoSnapshot(makeArkInfo(), 1);
        (snapshot.arkInfo as any).dust = "not-a-number";
        expect(() => parseStoredArkInfoSnapshot(snapshot)).toThrow(MalformedArkInfoSnapshotError);
    });

    it("rejects a missing string field", () => {
        const snapshot = serializeArkInfoSnapshot(makeArkInfo(), 1);
        delete (snapshot.arkInfo as any).signerPubkey;
        expect(() => parseStoredArkInfoSnapshot(snapshot)).toThrow(MalformedArkInfoSnapshotError);
    });

    it("rejects a malformed deprecatedSigners entry", () => {
        const snapshot = serializeArkInfoSnapshot(makeArkInfo(), 1);
        (snapshot.arkInfo as any).deprecatedSigners = [{ pubkey: "02ab" }];
        expect(() => parseStoredArkInfoSnapshot(snapshot)).toThrow(MalformedArkInfoSnapshotError);
    });

    it("rejects a malformed scheduledSession", () => {
        const snapshot = serializeArkInfoSnapshot(makeArkInfo(), 1);
        (snapshot.arkInfo.scheduledSession as any).period = 30; // number, not decimal string
        expect(() => parseStoredArkInfoSnapshot(snapshot)).toThrow(MalformedArkInfoSnapshotError);
    });
});

describe("loadArkInfoSnapshot / saveArkInfoSnapshot", () => {
    it("returns null when nothing has been persisted", async () => {
        const repo = new InMemoryWalletRepository();
        expect(await loadArkInfoSnapshot(repo)).toBeNull();
    });

    it("round-trips through the repository", async () => {
        const repo = new InMemoryWalletRepository();
        const info = makeArkInfo();
        await saveArkInfoSnapshot(repo, info, 999);
        const loaded = await loadArkInfoSnapshot(repo);
        expect(loaded).toEqual(serializeArkInfoSnapshot(info, 999));
    });

    it("preserves unrelated settings keys", async () => {
        const repo = new InMemoryWalletRepository();
        await repo.saveWalletState({ settings: { hasPendingTx: true }, lastSyncTime: 42 });
        await saveArkInfoSnapshot(repo, makeArkInfo(), 1);
        const state = await repo.getWalletState();
        expect(state?.settings?.hasPendingTx).toBe(true);
        expect(state?.lastSyncTime).toBe(42);
        expect(state?.settings?.[OPERATOR_INFO_SNAPSHOT_KEY]).toBeDefined();
    });

    it("persists under a fixed key", () => {
        expect(OPERATOR_INFO_SNAPSHOT_KEY).toBe("operatorInfoSnapshot");
    });

    it("reads a snapshot from the old key", async () => {
        const repo = new InMemoryWalletRepository();
        const snapshot = serializeArkInfoSnapshot(makeArkInfo(), 7);
        await repo.saveWalletState({ settings: { arkInfoSnapshot: snapshot } });
        expect(await loadArkInfoSnapshot(repo)).toEqual(snapshot);
    });

    it("prefers the new key once a save writes it, and leaves the old key", async () => {
        const repo = new InMemoryWalletRepository();
        const old = serializeArkInfoSnapshot(makeArkInfo(), 7);
        await repo.saveWalletState({ settings: { arkInfoSnapshot: old } });
        await saveArkInfoSnapshot(repo, makeArkInfo(), 8);
        expect((await loadArkInfoSnapshot(repo))?.savedAt).toBe(8);
        expect((await repo.getWalletState())?.settings?.arkInfoSnapshot).toEqual(old);
    });

    it("falls back on a null new key and rejects any other falsy value", async () => {
        const repo = new InMemoryWalletRepository();
        const arkInfoSnapshot = serializeArkInfoSnapshot(makeArkInfo(), 7);
        await repo.saveWalletState({
            settings: { arkInfoSnapshot, [OPERATOR_INFO_SNAPSHOT_KEY]: null },
        });
        expect(await loadArkInfoSnapshot(repo)).toEqual(arkInfoSnapshot);

        await repo.saveWalletState({
            settings: { arkInfoSnapshot, [OPERATOR_INFO_SNAPSHOT_KEY]: 0 },
        });
        await expect(loadArkInfoSnapshot(repo)).rejects.toThrow(MalformedArkInfoSnapshotError);
    });

    it("throws terminally when the stored snapshot is malformed", async () => {
        const repo = new InMemoryWalletRepository();
        await repo.saveWalletState({ settings: { [OPERATOR_INFO_SNAPSHOT_KEY]: { version: 2 } } });
        await expect(loadArkInfoSnapshot(repo)).rejects.toThrow(MalformedArkInfoSnapshotError);
    });
});

describe("resolveArkInfo", () => {
    const live = (info: OperatorInfo) => ({ getInfo: async () => info });
    const failing = (err: unknown) => ({
        getInfo: async () => {
            throw err;
        },
    });

    it("returns live info WITHOUT writing the cache (persistence is deferred)", async () => {
        const repo = new InMemoryWalletRepository();
        const info = makeArkInfo();
        const resolved = await resolveArkInfo(live(info), repo);
        expect(resolved.source).toBe("live");
        expect(resolved.info).toEqual(info);
        // resolve must not persist — that only happens post-validation.
        expect(await loadArkInfoSnapshot(repo)).toBeNull();
    });

    it("falls back to the cached snapshot on a retryable failure", async () => {
        const repo = new InMemoryWalletRepository();
        const info = makeArkInfo();
        await saveArkInfoSnapshot(repo, info, 700);
        const resolved = await resolveArkInfo(failing(new ProviderUnavailableError("503")), repo);
        expect(resolved.source).toBe("cache");
        expect(resolved.info).toEqual({ ...info, serviceStatus: {} });
    });

    it("treats a transport FetchError as retryable", async () => {
        const repo = new InMemoryWalletRepository();
        await saveArkInfoSnapshot(repo, makeArkInfo(), 1);
        const resolved = await resolveArkInfo(
            failing(new FetchError("Network request failed", { url: "x" })),
            repo,
        );
        expect(resolved.source).toBe("cache");
    });

    it("throws a typed unavailable error on retryable failure with no cache", async () => {
        const repo = new InMemoryWalletRepository();
        await expect(
            resolveArkInfo(failing(new ProviderUnavailableError("503")), repo),
        ).rejects.toBeInstanceOf(ProviderUnavailableError);
    });

    it("propagates a terminal failure unchanged (no cache fallback)", async () => {
        const repo = new InMemoryWalletRepository();
        await saveArkInfoSnapshot(repo, makeArkInfo(), 1); // cache present, but must be ignored
        const terminal = new Error("400 bad request");
        await expect(resolveArkInfo(failing(terminal), repo)).rejects.toBe(terminal);
    });

    it("surfaces a malformed cache as terminal on retryable failure", async () => {
        const repo = new InMemoryWalletRepository();
        await repo.saveWalletState({ settings: { [OPERATOR_INFO_SNAPSHOT_KEY]: { version: 9 } } });
        await expect(
            resolveArkInfo(failing(new ProviderUnavailableError("503")), repo),
        ).rejects.toThrow(MalformedArkInfoSnapshotError);
    });
});

describe("saveValidatedArkInfoSnapshot", () => {
    it("persists the snapshot", async () => {
        const repo = new InMemoryWalletRepository();
        const info = makeArkInfo();
        await saveValidatedArkInfoSnapshot(repo, info, 321);
        expect(await loadArkInfoSnapshot(repo)).toEqual(serializeArkInfoSnapshot(info, 321));
    });

    it("swallows storage failures (best-effort — must not fail boot)", async () => {
        const repo = new InMemoryWalletRepository();
        repo.saveWalletState = async () => {
            throw new Error("disk full");
        };
        await expect(saveValidatedArkInfoSnapshot(repo, makeArkInfo(), 1)).resolves.toBeUndefined();
    });
});

describe("isRetryableProviderError", () => {
    it("classifies unavailable + transport errors as retryable, others terminal", () => {
        expect(isRetryableProviderError(new ProviderUnavailableError("x"))).toBe(true);
        expect(isRetryableProviderError(new FetchError("x", { url: "y" }))).toBe(true);
        // the rejection shape AbortSignal.timeout produces (the /v1/info budget)
        expect(
            isRetryableProviderError(new DOMException("The operation timed out.", "TimeoutError")),
        ).toBe(true);
        expect(isRetryableProviderError(new Error("400"))).toBe(false);
        expect(isRetryableProviderError(new MalformedArkInfoSnapshotError("x"))).toBe(false);
    });
});

describe("wallet boot: cache fallback derives identical construction metadata", () => {
    const readonlyIdentity = async () =>
        ReadonlySingleKey.fromPublicKey(await SingleKey.fromHex(privKeyHex).compressedPublicKey());

    const indexerStub = () =>
        ({
            subscribeForScripts: async () => "sub-1",
            unsubscribeForScripts: async () => undefined,
            getSubscription: async function* () {},
        }) as Partial<IndexerProvider> as IndexerProvider;

    async function createWallet(
        getInfo: OperatorProvider["getInfo"],
        repos: {
            walletRepository: InMemoryWalletRepository;
            contractRepository: InMemoryContractRepository;
        },
        indexer: Partial<IndexerProvider> = {},
        onchainProvider: ReadonlyWalletConfig["onchainProvider"] = {} as OnchainProvider,
    ) {
        return ReadonlyWallet.create({
            identity: await readonlyIdentity(),
            arkProvider: { getInfo } as Partial<OperatorProvider> as OperatorProvider,
            indexerProvider: { ...indexerStub(), ...indexer } as IndexerProvider,
            onchainProvider,
            storage: repos,
        });
    }

    it("online boot marks source=live and persists a snapshot; offline boot reuses it", async () => {
        const repos = {
            walletRepository: new InMemoryWalletRepository(),
            contractRepository: new InMemoryContractRepository(),
        };
        const info = makeArkInfo();

        const online = await createWallet(async () => info, repos);
        expect(online.serverInfoSource).toBe("live");
        const onlineAddress = ownAddress(online);

        // Operator now unreachable → construct from the snapshot written above.
        const offline = await createWallet(async () => {
            throw new ProviderUnavailableError("operator down");
        }, repos);
        expect(offline.serverInfoSource).toBe("cache");
        expect(ownAddress(offline)).toBe(onlineAddress);
        expect(offline.network).toEqual(online.network);
        expect(offline.dustAmount).toBe(online.dustAmount);
    });

    it("hands an onchain provider factory the network, from the cache when offline", async () => {
        const repos = {
            walletRepository: new InMemoryWalletRepository(),
            contractRepository: new InMemoryContractRepository(),
        };
        await saveArkInfoSnapshot(repos.walletRepository, makeArkInfo(), 1);
        const provider = {} as OnchainProvider;
        const factory = vi.fn(() => provider);

        const wallet = await createWallet(
            async () => {
                throw new ProviderUnavailableError("operator down");
            },
            repos,
            {},
            factory,
        );

        expect(wallet.serverInfoSource).toBe("cache");
        expect(factory).toHaveBeenCalledWith("mutinynet");
        expect(wallet.onchainProvider).toBe(provider);
    });

    it("fails with the typed unavailable error when offline with no cache", async () => {
        const repos = {
            walletRepository: new InMemoryWalletRepository(),
            contractRepository: new InMemoryContractRepository(),
        };
        await expect(
            createWallet(async () => {
                throw new ProviderUnavailableError("operator down");
            }, repos),
        ).rejects.toBeInstanceOf(ProviderUnavailableError);
    });

    it("keeps network validation terminal even on the cached path", async () => {
        const repos = {
            walletRepository: new InMemoryWalletRepository(),
            contractRepository: new InMemoryContractRepository(),
        };
        // Seed a cached snapshot for an unsupported network.
        await saveArkInfoSnapshot(repos.walletRepository, makeArkInfo({ network: "bogusnet" }), 1);
        await expect(
            createWallet(async () => {
                throw new ProviderUnavailableError("operator down");
            }, repos),
        ).rejects.toThrow(/Unsupported network/);
    });

    it("does NOT cache a live response that fails construction validation", async () => {
        const repos = {
            walletRepository: new InMemoryWalletRepository(),
            contractRepository: new InMemoryContractRepository(),
        };
        // Live getInfo succeeds but returns an unsupported network, so
        // construction throws after resolveArkInfo returned. The cache must
        // stay empty — a terminal live response must never poison it.
        await expect(
            createWallet(async () => makeArkInfo({ network: "bogusnet" }), repos),
        ).rejects.toThrow(/Unsupported network/);
        expect(await loadArkInfoSnapshot(repos.walletRepository)).toBeNull();
    });

    it("getOutputIndexer normalizes, and binds the wallet's own indexer", async () => {
        // The seam exists so a plugin never builds a second provider. Two
        // claims: the call lands on THIS wallet's indexer, and what comes back
        // has been through `getNormalizedVtxos` — the guarantee
        // `check-provider-boundary.mjs` enforces for SDK logic and that a raw
        // provider would let a plugin skip.
        const getVtxos = vi.fn(async () => ({
            // a row from the operator with the optional facts absent
            vtxos: [{ txid: "ab".repeat(32), vout: 0, value: 1000 }],
        }));
        const getVirtualTxs = vi.fn(async () => ({ txs: ["deadbeef"] }));
        const repos = {
            walletRepository: new InMemoryWalletRepository(),
            contractRepository: new InMemoryContractRepository(),
        };
        const wallet = await createWallet(async () => makeArkInfo(), repos, {
            getVtxos,
            getVirtualTxs,
        } as unknown as Partial<IndexerProvider>);

        const reader = await wallet.getOutputIndexer();
        const { vtxos } = await reader.getVtxos({ scripts: ["5120aa"], spendableOnly: true });

        expect(getVtxos).toHaveBeenCalledWith({ scripts: ["5120aa"], spendableOnly: true });
        expect(vtxos[0]).toMatchObject({
            isSpent: false,
            isSwept: false,
            isPreconfirmed: false,
            spentBy: "",
            commitmentTxIds: [],
        });

        await expect(reader.getVirtualTxs(["cd".repeat(32)])).resolves.toEqual({
            txs: ["deadbeef"],
        });
        expect(getVirtualTxs).toHaveBeenCalledWith(["cd".repeat(32)], undefined);
    });

    it("getOperatorInfo reports the server's CURRENT info, not the boot snapshot", async () => {
        // The fields callers come here for — signerPubkey, checkpointTapscript,
        // fees — are the ones a mid-session rotation moves. Pinning to boot
        // would hand a plugin a superseded signer to build a covenant against.
        const repos = {
            walletRepository: new InMemoryWalletRepository(),
            contractRepository: new InMemoryContractRepository(),
        };
        let served = makeArkInfo();
        const wallet = await createWallet(async () => served, repos);
        expect((await wallet.getOperatorInfo()).digest).toBe("digest-abc");

        served = makeArkInfo({ digest: "digest-rotated" });
        expect((await wallet.getOperatorInfo()).digest).toBe("digest-rotated");
        // The wallet's own pinned epoch is untouched by the read.
        expect(wallet.dustAmount).toBe(makeArkInfo().dust);
    });

    it("getOperatorInfo({ requireLive: true }) fails closed instead of serving the cache", async () => {
        // The covenant-derivation contract (PR #803 review): a caller about to
        // bind signerPubkey into a script must never get a snapshot answer.
        const repos = {
            walletRepository: new InMemoryWalletRepository(),
            contractRepository: new InMemoryContractRepository(),
        };
        const info = makeArkInfo();
        let reachable = true;
        const wallet = await createWallet(async () => {
            if (!reachable) throw new ProviderUnavailableError("operator down");
            return info;
        }, repos);

        reachable = false;
        // the ordinary read still answers from the boot snapshot…
        expect((await wallet.getOperatorInfo()).digest).toBe(info.digest);
        // …the live-only read refuses to
        await expect(wallet.getOperatorInfo({ requireLive: true })).rejects.toThrow(
            /operator down/,
        );
        // and the connection state reflects the failed-over ordinary read, not boot
        expect(wallet.getProviderConnectionState().mode).toBe("degraded");

        reachable = true;
        await wallet.getOperatorInfo({ requireLive: true });
        expect(wallet.getProviderConnectionState().mode).not.toBe("degraded");
    });

    it("getOperatorInfo falls back to the cached snapshot when the operator goes away", async () => {
        const repos = {
            walletRepository: new InMemoryWalletRepository(),
            contractRepository: new InMemoryContractRepository(),
        };
        const info = makeArkInfo();
        let reachable = true;
        const wallet = await createWallet(async () => {
            if (!reachable) throw new ProviderUnavailableError("operator down");
            return info;
        }, repos);

        reachable = false;
        // Boot persisted the snapshot, so an offline read still answers —
        // minus serviceStatus, which is live health and deliberately uncached.
        expect(await wallet.getOperatorInfo()).toEqual({ ...info, serviceStatus: {} });
    });

    it("getOperatorInfo propagates a terminal failure rather than serving the cache", async () => {
        const repos = {
            walletRepository: new InMemoryWalletRepository(),
            contractRepository: new InMemoryContractRepository(),
        };
        const terminal = new Error("400 bad request");
        let live = true;
        const wallet = await createWallet(async () => {
            if (!live) throw terminal;
            return makeArkInfo();
        }, repos);

        live = false;
        await expect(wallet.getOperatorInfo()).rejects.toBe(terminal);
    });

    it("full Wallet.create does not cache a live response with invalid checkpoint metadata", async () => {
        const walletRepository = new InMemoryWalletRepository();
        const contractRepository = new InMemoryContractRepository();
        // Network/signer pass in setupWalletConfig, but Wallet.create parses
        // checkpointTapscript later and throws — the cache must stay empty.
        await expect(
            Wallet.create({
                identity: SingleKey.fromHex(privKeyHex),
                arkProvider: {
                    getInfo: async () => makeArkInfo({ checkpointTapscript: "zz" }),
                } as Partial<OperatorProvider> as OperatorProvider,
                indexerProvider: indexerStub(),
                onchainProvider: {} as OnchainProvider,
                storage: { walletRepository, contractRepository },
            }),
        ).rejects.toThrow(/checkpointTapscript/);
        expect(await loadArkInfoSnapshot(walletRepository)).toBeNull();
    });

    it("full Wallet.create rejects a sub-floor checkpoint exit delay [P720-2] and does not cache", async () => {
        const walletRepository = new InMemoryWalletRepository();
        const contractRepository = new InMemoryContractRepository();
        // Well-formed, decodable, and pinned to the advertised forfeitPubkey —
        // only the timelock (1 block) is out of policy.
        const oneBlockCheckpoint = hex.encode(
            CSVMultisigTapscript.encode({
                timelock: { type: "blocks", value: 1n },
                pubkeys: [hex.decode(serverKeyHex).slice(1)],
            }).script,
        );
        await expect(
            Wallet.create({
                identity: SingleKey.fromHex(privKeyHex),
                arkProvider: {
                    getInfo: async () => makeArkInfo({ checkpointTapscript: oneBlockCheckpoint }),
                } as Partial<OperatorProvider> as OperatorProvider,
                indexerProvider: indexerStub(),
                onchainProvider: {} as OnchainProvider,
                storage: { walletRepository, contractRepository },
            }),
        ).rejects.toThrow(/checkpoint exit delay rejected/);
        expect(await loadArkInfoSnapshot(walletRepository)).toBeNull();
    });

    it("full Wallet.create rejects a negative unilateralExitDelay and does not cache", async () => {
        const walletRepository = new InMemoryWalletRepository();
        const contractRepository = new InMemoryContractRepository();
        await expect(
            Wallet.create({
                identity: SingleKey.fromHex(privKeyHex),
                arkProvider: {
                    getInfo: async () => makeArkInfo({ unilateralExitDelay: -200n }),
                } as Partial<OperatorProvider> as OperatorProvider,
                indexerProvider: indexerStub(),
                onchainProvider: {} as OnchainProvider,
                storage: { walletRepository, contractRepository },
            }),
        ).rejects.toThrow(/invalid blocks timelock -200/);
        expect(await loadArkInfoSnapshot(walletRepository)).toBeNull();
    });

    it("full Wallet.create rejects a checkpoint script pinned to the wrong pubkey [P720-2] and does not cache", async () => {
        const walletRepository = new InMemoryWalletRepository();
        const contractRepository = new InMemoryContractRepository();
        // Well-formed and in-policy timelock, but the embedded pubkey does not
        // match the response's own forfeitPubkey — a malformed/malicious
        // response, caught even at first-contact self-consistency.
        const wrongPubkeyCheckpoint = hex.encode(
            CSVMultisigTapscript.encode({
                timelock: { type: "seconds", value: 604_672n },
                pubkeys: [new Uint8Array(32).fill(0xab)],
            }).script,
        );
        await expect(
            Wallet.create({
                identity: SingleKey.fromHex(privKeyHex),
                arkProvider: {
                    getInfo: async () =>
                        makeArkInfo({ checkpointTapscript: wrongPubkeyCheckpoint }),
                } as Partial<OperatorProvider> as OperatorProvider,
                indexerProvider: indexerStub(),
                onchainProvider: {} as OnchainProvider,
                storage: { walletRepository, contractRepository },
            }),
        ).rejects.toThrow(/does not match the advertised forfeitPubkey/);
        expect(await loadArkInfoSnapshot(walletRepository)).toBeNull();
    });
});
