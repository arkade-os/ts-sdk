import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { hex } from "@scure/base";
import {
    InMemoryContractRepository,
    InMemoryWalletRepository,
    MnemonicIdentity,
    ReadonlyWallet,
    RestOperatorProvider,
    SingleKey,
    Wallet,
} from "../src";
import { collectContracts } from "../src/repositories/contractRepository";
import {
    WATCH_EXCLUSIONS_KEY,
    parseWatchExclusions,
    serializeWatchExclusions,
    withoutExcluded,
} from "../src/wallet/watchExclusions";
import {
    awaitWalletBooted,
    installRestoreHarnessWithInfo,
    makeMockIndexer,
    makeMockOnchain,
    makeUnreachableExecutor,
    mockArkInfo,
    teardownRestoreHarness,
} from "./helpers/restoreWallet";

const ARKADE_SIGNER = "03301078808e4f7bc0dadfe29e34b1df8eaf0108ef06b1722274075ebc107a127a";
const ARKADE_DEPRECATED = "03fa73c6e4876ffb2dfc961d763cca9abc73d4b88efcb8f5e7ff92dc55e9aa553d";
const FOREIGN_DEPRECATED = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const RETIRED_DELEGATE = "2903b15efe236d9609da10e536fb32cdf1d144778797bbf32a9b94e86601be6a";
const NEW_SERVER = "ab".repeat(32);
const SINGLEKEY_HEX = "ce66c68f8875c0c98a502c666303dc183a21600130013c06f9d1edf60207abf2";
const MNEMONIC =
    "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

const x = (key: string) => key.slice(-64);
const ACTIVE = x(ARKADE_SIGNER);
const DEPRECATED = [x(ARKADE_DEPRECATED), x(FOREIGN_DEPRECATED)];

const info = {
    ...mockArkInfo,
    signerPubkey: ARKADE_SIGNER,
    deprecatedSigners: [
        { pubkey: ARKADE_DEPRECATED, cutoffDate: 0n },
        { pubkey: FOREIGN_DEPRECATED, cutoffDate: 0n },
    ],
};

type Candidates = {
    deprecatedSignerPubKeys: Uint8Array[];
    retiredDelegatePubKeys?: Uint8Array[];
};

type Internals = {
    _watchExclusions?: { deprecatedSigners: Set<string>; retiredDelegates: Set<string> };
    receiveCandidateDeps(): Candidates;
    watchedBoardingSigners(): Set<string>;
};

const internals = (wallet: ReadonlyWallet) => wallet as unknown as Internals;
const keys = (list: Uint8Array[] | undefined) => (list ?? []).map((k) => hex.encode(k));

type Repos = {
    walletRepository: InMemoryWalletRepository;
    contractRepository: InMemoryContractRepository;
};
const freshRepos = (): Repos => ({
    walletRepository: new InMemoryWalletRepository(),
    contractRepository: new InMemoryContractRepository(),
});

type BootOpts = {
    repos?: Repos;
    newWallet?: boolean;
    executor?: boolean;
    delegateKey?: string;
    hd?: boolean;
};

async function boot(opts: BootOpts = {}) {
    const repos = opts.repos ?? freshRepos();
    const indexer = makeMockIndexer(new Set());
    const wallet = await Wallet.create({
        identity: opts.hd
            ? MnemonicIdentity.fromMnemonic(MNEMONIC, { isMainnet: false })
            : SingleKey.fromHex(SINGLEKEY_HEX),
        walletMode: opts.hd ? "hd" : "static",
        arkProvider: new RestOperatorProvider("http://localhost:7070"),
        indexerProvider: indexer,
        onchainProvider: makeMockOnchain(),
        storage: repos,
        executorProvider: opts.executor === false ? undefined : makeUnreachableExecutor(),
        newWallet: opts.newWallet,
        ...(opts.delegateKey && {
            delegateProvider: {
                async getDelegateInfo() {
                    return { pubkey: opts.delegateKey!, fee: 0, address: "" };
                },
            } as unknown as Parameters<typeof Wallet.create>[0]["delegateProvider"],
        }),
    });
    await awaitWalletBooted(wallet);
    return { wallet, repos, indexer };
}

const storedRecord = async (repos: Repos) =>
    (await repos.walletRepository.getWalletState())?.settings?.[WATCH_EXCLUSIONS_KEY];

const rows = (repos: Repos) => collectContracts(repos.contractRepository, {});

const seed = async (repos: Repos, value: unknown) => {
    const state = (await repos.walletRepository.getWalletState()) ?? {};
    await repos.walletRepository.saveWalletState({
        ...state,
        settings: { ...state.settings, [WATCH_EXCLUSIONS_KEY]: value },
    });
};

describe("newWallet watch scope", () => {
    beforeEach(() => installRestoreHarnessWithInfo(info));
    afterEach(() => {
        teardownRestoreHarness();
        vi.restoreAllMocks();
    });

    it("1. records the retired keys and watches only the active signer", async () => {
        const { wallet, repos } = await boot({ newWallet: true, hd: true });
        try {
            expect(await storedRecord(repos)).toEqual({
                v: 1,
                deprecatedSigners: DEPRECATED,
                retiredDelegates: [RETIRED_DELEGATE],
            });

            const persisted = await rows(repos);
            expect(persisted.length).toBeGreaterThan(0);
            expect(new Set(persisted.map((c) => x(c.params.serverPubKey)))).toEqual(
                new Set([ACTIVE]),
            );
            expect(persisted.filter((c) => c.type === "delegate")).toEqual([]);
            expect(persisted.map((c) => c.script)).toContain(
                hex.encode(wallet.boardingTapscript.pkScript),
            );

            const deps = internals(wallet).receiveCandidateDeps();
            expect(deps.deprecatedSignerPubKeys).toEqual([]);
            expect(deps.retiredDelegatePubKeys).toEqual([]);
            expect([...internals(wallet).watchedBoardingSigners()]).toEqual([ACTIVE]);
        } finally {
            await wallet.dispose();
        }
    });

    it("without the flag, the full set is watched and nothing is recorded", async () => {
        const { wallet, repos } = await boot({ hd: true });
        try {
            expect(await storedRecord(repos)).toBeUndefined();
            const deps = internals(wallet).receiveCandidateDeps();
            expect(keys(deps.deprecatedSignerPubKeys)).toEqual(DEPRECATED);
            expect(keys(deps.retiredDelegatePubKeys)).toEqual([RETIRED_DELEGATE]);
            expect(internals(wallet).watchedBoardingSigners().size).toBe(3);
        } finally {
            await wallet.dispose();
        }
    });

    it("2. never records the configured delegator; it is watched once the app drops it", async () => {
        const first = await boot({
            newWallet: true,
            hd: true,
            delegateKey: `02${RETIRED_DELEGATE}`,
        });
        const { repos } = first;
        try {
            expect(await storedRecord(repos)).toEqual({
                v: 1,
                deprecatedSigners: DEPRECATED,
                retiredDelegates: [],
            });
            // Its delegate rows were persisted while it was configured.
            expect(
                (await rows(repos)).filter(
                    (c) => c.type === "delegate" && c.params.delegatePubKey === RETIRED_DELEGATE,
                ).length,
            ).toBeGreaterThan(0);
        } finally {
            await first.wallet.dispose();
        }

        const second = await boot({ repos, hd: true });
        try {
            const deps = internals(second.wallet).receiveCandidateDeps();
            expect(keys(deps.retiredDelegatePubKeys)).toEqual([RETIRED_DELEGATE]);
            expect(deps.deprecatedSignerPubKeys).toEqual([]);
        } finally {
            await second.wallet.dispose();
        }
    });

    it("3. ignores the flag on a used repository and warns", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const first = await boot({ hd: true });
        const { repos } = first;
        await first.wallet.dispose();

        const second = await boot({ repos, newWallet: true, hd: true });
        try {
            expect(await storedRecord(repos)).toBeUndefined();
            expect(internals(second.wallet)._watchExclusions).toBeUndefined();
            expect(
                keys(internals(second.wallet).receiveCandidateDeps().deprecatedSignerPubKeys),
            ).toEqual(DEPRECATED);
            expect(warn).toHaveBeenCalledWith(expect.stringContaining("newWallet ignored"));
        } finally {
            await second.wallet.dispose();
        }
    });

    it("4. a second boot without the flag reads the record", async () => {
        const first = await boot({ newWallet: true, hd: true });
        const { repos } = first;
        await first.wallet.dispose();

        const second = await boot({ repos, hd: true });
        try {
            expect(internals(second.wallet).receiveCandidateDeps().deprecatedSignerPubKeys).toEqual(
                [],
            );
            expect([...internals(second.wallet).watchedBoardingSigners()]).toEqual([ACTIVE]);
        } finally {
            await second.wallet.dispose();
        }
    });

    it("5. after a rotation the birth signer is watched and birth exclusions stay", async () => {
        const { wallet, repos } = await boot({ newWallet: true, hd: true });
        try {
            wallet.refreshDeprecatedSigners({
                deprecatedSigners: [
                    { pubkey: ARKADE_SIGNER, cutoffDate: 0n },
                    ...info.deprecatedSigners,
                ],
            });
            await wallet.rotateServerSigner(
                hex.decode(NEW_SERVER),
                mockArkInfo.checkpointTapscript,
            );

            expect(keys(internals(wallet).receiveCandidateDeps().deprecatedSignerPubKeys)).toEqual([
                ACTIVE,
            ]);
            expect(internals(wallet).watchedBoardingSigners()).toEqual(
                new Set([NEW_SERVER, ACTIVE]),
            );
            expect(
                ((await storedRecord(repos)) as { deprecatedSigners: string[] }).deprecatedSigners,
            ).toEqual(DEPRECATED);
            expect(
                (await rows(repos)).filter((c) => x(c.params.serverPubKey) === ACTIVE).length,
            ).toBeGreaterThan(0);
        } finally {
            await wallet.dispose();
        }
    });

    describe("6. prune", () => {
        it("drops the active signer from a seeded record at boot, persisted", async () => {
            const repos = freshRepos();
            await seed(repos, {
                v: 1,
                deprecatedSigners: [ACTIVE, ...DEPRECATED],
                retiredDelegates: [RETIRED_DELEGATE],
            });
            const { wallet } = await boot({ repos, hd: true });
            try {
                expect(await storedRecord(repos)).toEqual({
                    v: 1,
                    deprecatedSigners: DEPRECATED,
                    retiredDelegates: [RETIRED_DELEGATE],
                });
                expect([...internals(wallet)._watchExclusions!.deprecatedSigners]).toEqual(
                    DEPRECATED,
                );
            } finally {
                await wallet.dispose();
            }
        });

        it("drops a recorded signer the operator rotates back to", async () => {
            const { wallet, repos } = await boot({ newWallet: true, hd: true });
            try {
                await wallet.rotateServerSigner(
                    hex.decode(DEPRECATED[0]),
                    mockArkInfo.checkpointTapscript,
                );
                expect(await storedRecord(repos)).toEqual({
                    v: 1,
                    deprecatedSigners: [DEPRECATED[1]],
                    retiredDelegates: [RETIRED_DELEGATE],
                });
                // Watched again: it left the record. The other one stays out.
                expect(
                    keys(internals(wallet).receiveCandidateDeps().deprecatedSignerPubKeys),
                ).toEqual([DEPRECATED[0]]);
            } finally {
                await wallet.dispose();
            }
        });

        it("drops the configured delegator a seeded record still holds, persisted", async () => {
            const repos = freshRepos();
            await seed(repos, {
                v: 1,
                deprecatedSigners: DEPRECATED,
                retiredDelegates: [RETIRED_DELEGATE],
            });
            const { wallet } = await boot({
                repos,
                hd: true,
                delegateKey: `02${RETIRED_DELEGATE}`,
            });
            try {
                expect(await storedRecord(repos)).toEqual({
                    v: 1,
                    deprecatedSigners: DEPRECATED,
                    retiredDelegates: [],
                });
                expect(internals(wallet)._watchExclusions?.retiredDelegates).toEqual(new Set());
            } finally {
                await wallet.dispose();
            }
        });

        it("keeps a signer in use watched when its prune fails, and stores it later", async () => {
            const { wallet, repos } = await boot({ newWallet: true, hd: true });
            const atomic = repos.walletRepository.atomicWalletState!;
            const update = atomic.update.bind(atomic);
            let failPrune = true;
            vi.spyOn(atomic, "update").mockImplementation(async (updater) => {
                const before = (await repos.walletRepository.getWalletState()) ?? {};
                const after = updater(structuredClone(before));
                const prunes =
                    JSON.stringify(after.settings?.[WATCH_EXCLUSIONS_KEY]) !==
                    JSON.stringify(before.settings?.[WATCH_EXCLUSIONS_KEY]);
                if (prunes && failPrune) throw new Error("storage unavailable");
                return update(updater);
            });
            try {
                // Back to a recorded signer; the stored removal fails.
                await wallet.rotateServerSigner(
                    hex.decode(DEPRECATED[0]),
                    mockArkInfo.checkpointTapscript,
                );
                expect(internals(wallet)._watchExclusions?.deprecatedSigners).toEqual(
                    new Set([DEPRECATED[1]]),
                );
                expect(
                    ((await storedRecord(repos)) as { deprecatedSigners: string[] })
                        .deprecatedSigners,
                ).toEqual(DEPRECATED);

                // Away from it again, with storage back: its removal is written with this prune.
                failPrune = false;
                wallet.refreshDeprecatedSigners({
                    deprecatedSigners: [
                        { pubkey: `02${DEPRECATED[0]}`, cutoffDate: 0n },
                        ...info.deprecatedSigners,
                    ],
                });
                await wallet.rotateServerSigner(
                    hex.decode(NEW_SERVER),
                    mockArkInfo.checkpointTapscript,
                );
                expect(await storedRecord(repos)).toEqual({
                    v: 1,
                    deprecatedSigners: [DEPRECATED[1]],
                    retiredDelegates: [RETIRED_DELEGATE],
                });
                expect(internals(wallet).watchedBoardingSigners()).toContain(DEPRECATED[0]);
            } finally {
                await wallet.dispose();
            }
        });
    });

    it("7. a toReadonly() clone skips the excluded rows too", async () => {
        const { wallet, repos } = await boot({ newWallet: true });
        try {
            for (const row of await rows(repos)) {
                await repos.contractRepository.deleteContract(row.script);
            }
            const clone = await wallet.toReadonly();
            expect(internals(clone)._watchExclusions).toEqual(internals(wallet)._watchExclusions);
            expect(internals(clone)._watchExclusions).not.toBe(internals(wallet)._watchExclusions);

            await awaitWalletBooted(clone);
            const persisted = await rows(repos);
            expect(persisted.length).toBeGreaterThan(0);
            expect(new Set(persisted.map((c) => x(c.params.serverPubKey)))).toEqual(
                new Set([ACTIVE]),
            );
            await clone.dispose();
        } finally {
            await wallet.dispose();
        }
    });

    describe("8. restore()", () => {
        it("deletes the record before the manager is touched and widens the watch", async () => {
            const { wallet, repos } = await boot({ newWallet: true, hd: true });
            try {
                let seenAtManagerInit: unknown = "unset";
                const getContractManager = wallet.getContractManager.bind(wallet);
                vi.spyOn(wallet, "getContractManager").mockImplementation(async () => {
                    seenAtManagerInit = await storedRecord(repos);
                    return getContractManager();
                });

                await wallet.restore({ gapLimit: 2 });

                expect(seenAtManagerInit).toBeUndefined();
                expect(await storedRecord(repos)).toBeUndefined();
                expect(internals(wallet)._watchExclusions).toBeUndefined();
                expect(
                    keys(internals(wallet).receiveCandidateDeps().deprecatedSignerPubKeys),
                ).toEqual(DEPRECATED);
                // The baseline covers the full set without a reboot.
                expect(new Set((await rows(repos)).map((c) => x(c.params.serverPubKey)))).toEqual(
                    new Set([ACTIVE, ...DEPRECATED]),
                );
            } finally {
                await wallet.dispose();
            }
        }, 20_000);

        it("a scan that throws still leaves no record, and the full set watched", async () => {
            const { wallet, repos } = await boot({ newWallet: true, hd: true });
            try {
                const manager = await wallet.getContractManager();
                const refill = vi.spyOn(manager, "refillLookAhead");
                const notify = vi.spyOn(
                    wallet as unknown as { notifyBoardingRotation(): void },
                    "notifyBoardingRotation",
                );
                vi.spyOn(wallet.arkProvider, "getInfo").mockRejectedValue(new Error("scan failed"));
                await expect(wallet.restore()).rejects.toThrow("scan failed");
                expect(await storedRecord(repos)).toBeUndefined();
                expect(internals(wallet)._watchExclusions).toBeUndefined();
                expect(new Set((await rows(repos)).map((c) => x(c.params.serverPubKey)))).toEqual(
                    new Set([ACTIVE, ...DEPRECATED]),
                );
                expect(refill).toHaveBeenCalled();
                expect(notify).toHaveBeenCalled();
            } finally {
                await wallet.dispose();
            }
        }, 20_000);
    });

    it.each([
        ["wrong version", { v: 2, deprecatedSigners: DEPRECATED, retiredDelegates: [] }],
        ["bad key", { v: 1, deprecatedSigners: ["zz"], retiredDelegates: [] }],
        ["non-array", { v: 1, deprecatedSigners: DEPRECATED[0], retiredDelegates: [] }],
        ["missing list", { v: 1, deprecatedSigners: DEPRECATED }],
        ["not an object", "nope"],
    ])("9. a malformed record (%s) fails open", async (_name, value) => {
        const repos = freshRepos();
        await seed(repos, value);
        const { wallet } = await boot({ repos, hd: true });
        try {
            expect(internals(wallet)._watchExclusions).toBeUndefined();
            expect(keys(internals(wallet).receiveCandidateDeps().deprecatedSignerPubKeys)).toEqual(
                DEPRECATED,
            );
        } finally {
            await wallet.dispose();
        }
    });

    it("10. a record already present is kept, also under a concurrent create", async () => {
        const repos = freshRepos();
        const [a, b] = await Promise.all([
            boot({ repos, newWallet: true }),
            boot({ repos, newWallet: true }),
        ]);
        try {
            const record = await storedRecord(repos);
            expect(record).toEqual({
                v: 1,
                deprecatedSigners: DEPRECATED,
                retiredDelegates: [RETIRED_DELEGATE],
            });
            expect(internals(a.wallet)._watchExclusions).toEqual(
                internals(b.wallet)._watchExclusions,
            );
        } finally {
            await a.wallet.dispose();
            await b.wallet.dispose();
        }

        // A different pre-existing record is never overwritten by a flagged boot.
        const other = freshRepos();
        await seed(other, { v: 1, deprecatedSigners: [DEPRECATED[0]], retiredDelegates: [] });
        const c = await boot({ repos: other, newWallet: true });
        try {
            expect(await storedRecord(other)).toEqual({
                v: 1,
                deprecatedSigners: [DEPRECATED[0]],
                retiredDelegates: [],
            });
        } finally {
            await c.wallet.dispose();
        }
    });

    it("losing a concurrent create drops its own delegator from the winning record", async () => {
        const repos = freshRepos();
        // Another tab, configured without the delegator, writes its record between this
        // wallet's read and its birth write.
        const atomic = repos.walletRepository.atomicWalletState!;
        const update = atomic.update.bind(atomic);
        let raced = false;
        vi.spyOn(atomic, "update").mockImplementation(async (updater) => {
            const before = (await repos.walletRepository.getWalletState()) ?? {};
            const birthWrite =
                before.settings?.[WATCH_EXCLUSIONS_KEY] === undefined &&
                updater(structuredClone(before)).settings?.[WATCH_EXCLUSIONS_KEY] !== undefined;
            if (birthWrite && !raced) {
                raced = true;
                await seed(repos, {
                    v: 1,
                    deprecatedSigners: DEPRECATED,
                    retiredDelegates: [RETIRED_DELEGATE],
                });
            }
            return update(updater);
        });
        const { wallet } = await boot({
            repos,
            newWallet: true,
            hd: true,
            delegateKey: `02${RETIRED_DELEGATE}`,
        });
        try {
            expect(raced).toBe(true);
            expect(await storedRecord(repos)).toEqual({
                v: 1,
                deprecatedSigners: DEPRECATED,
                retiredDelegates: [],
            });
            expect(internals(wallet)._watchExclusions?.retiredDelegates).toEqual(new Set());
        } finally {
            await wallet.dispose();
        }
    });

    it("a readonly wallet honours the flag", async () => {
        const repos = freshRepos();
        const wallet = await ReadonlyWallet.create({
            identity: SingleKey.fromHex(SINGLEKEY_HEX),
            arkProvider: new RestOperatorProvider("http://localhost:7070"),
            indexerProvider: makeMockIndexer(new Set()),
            onchainProvider: makeMockOnchain(),
            storage: repos,
            newWallet: true,
        });
        try {
            expect((await storedRecord(repos)) as { deprecatedSigners: string[] }).toMatchObject({
                v: 1,
                deprecatedSigners: DEPRECATED,
            });
            expect(internals(wallet).watchedBoardingSigners()).toEqual(new Set([ACTIVE]));
        } finally {
            await wallet.dispose();
        }
    });
});

describe("11. watchExclusions module", () => {
    const record = { v: 1, deprecatedSigners: [], retiredDelegates: [] };

    it("parses a valid record and normalizes compressed keys", () => {
        const parsed = parseWatchExclusions({
            v: 1,
            deprecatedSigners: [ARKADE_DEPRECATED, x(FOREIGN_DEPRECATED).toUpperCase()],
            retiredDelegates: [RETIRED_DELEGATE],
        });
        expect(parsed?.deprecatedSigners).toEqual(new Set(DEPRECATED));
        expect(parsed?.retiredDelegates).toEqual(new Set([RETIRED_DELEGATE]));
    });

    it.each([
        undefined,
        null,
        "x",
        [],
        { ...record, v: 2 },
        { ...record, v: undefined },
        { ...record, deprecatedSigners: "x" },
        { ...record, retiredDelegates: [1] },
        { ...record, deprecatedSigners: ["00"] },
        // one bad key voids the whole record, it is not skipped
        { ...record, deprecatedSigners: [DEPRECATED[0], "zz"] },
    ])("fails open on %j", (value) => {
        expect(parseWatchExclusions(value)).toBeUndefined();
    });

    it("round-trips through serialize", () => {
        const parsed = parseWatchExclusions({
            v: 1,
            deprecatedSigners: [ARKADE_DEPRECATED],
            retiredDelegates: [],
        })!;
        expect(serializeWatchExclusions(parsed)).toEqual({
            v: 1,
            deprecatedSigners: [DEPRECATED[0]],
            retiredDelegates: [],
        });
    });

    it("withoutExcluded filters strings and bytes, and passes everything without a set", () => {
        const excluded = new Set([DEPRECATED[0]]);
        expect(withoutExcluded(DEPRECATED, excluded)).toEqual([DEPRECATED[1]]);
        expect(withoutExcluded([ARKADE_DEPRECATED, ARKADE_SIGNER], excluded)).toEqual([
            ARKADE_SIGNER,
        ]);
        const bytes = DEPRECATED.map((k) => hex.decode(k));
        expect(withoutExcluded(bytes, excluded)).toEqual([bytes[1]]);
        expect(withoutExcluded(DEPRECATED)).toEqual(DEPRECATED);
        expect(withoutExcluded(DEPRECATED, new Set())).toEqual(DEPRECATED);
    });
});
