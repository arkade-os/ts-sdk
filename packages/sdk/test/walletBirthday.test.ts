import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { hex } from "@scure/base";
import {
    AezeedIdentity,
    DefaultVtxo,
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
    awaitWalletBooted,
    installRestoreHarnessWithInfo,
    makeMockIndexer,
    makeMockOnchain,
    makeUnreachableExecutor,
    mockArkInfo,
    teardownRestoreHarness,
} from "./helpers/restoreWallet";

// 2026-12-21 10:00 CET: when Arkade's keys are pinned as retired.
const PIN = 1797843600;
const DAY = 86_400;
const NOW = PIN + 30 * DAY;
const at = (seconds: number) => new Date(seconds * 1000);

const ARKADE_SIGNER = "03301078808e4f7bc0dadfe29e34b1df8eaf0108ef06b1722274075ebc107a127a";
const PINNED_A = "03fa73c6e4876ffb2dfc961d763cca9abc73d4b88efcb8f5e7ff92dc55e9aa553d";
const PINNED_B = "03f823b9b2febc81f4af967e77aed2f541cbd3397c6d8f5a72e32eb7b471af889a";
const UNPINNED = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const RETIRED_DELEGATE = "2903b15efe236d9609da10e536fb32cdf1d144778797bbf32a9b94e86601be6a";
const SINGLEKEY_HEX = "ce66c68f8875c0c98a502c666303dc183a21600130013c06f9d1edf60207abf2";
const MNEMONIC =
    "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

const OTHER_SINGLEKEY_HEX = "11".repeat(32);

const x = (key: string) => key.slice(-64);
const ACTIVE = x(ARKADE_SIGNER);
const PINNED = [x(PINNED_A), x(PINNED_B)];

const infoWith = (deprecated: string[]) => ({
    ...mockArkInfo,
    signerPubkey: ARKADE_SIGNER,
    deprecatedSigners: deprecated.map((pubkey) => ({ pubkey, cutoffDate: 0n })),
});
const pinnedInfo = infoWith([PINNED_A, PINNED_B]);

type Candidates = {
    deprecatedSignerPubKeys: Uint8Array[];
    retiredDelegatePubKeys?: Uint8Array[];
};

type Internals = {
    receiveCandidateDeps(): Candidates;
    discoverableDeprecatedSigners(): Uint8Array[];
    watchedBoardingSigners(): Set<string>;
    _storedBirthday?: Date;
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

const aezeedBornAt = (seconds: number) =>
    AezeedIdentity.fromEntropy(
        {
            version: 0,
            birthday: at(seconds),
            entropy: hex.decode("81b637d86359e6960de795e41e0b4cfd"),
        },
        { isMainnet: false },
    );

type BootOpts = {
    repos?: Repos;
    birthday?: Date;
    delegateKey?: string;
    hd?: boolean;
    identity?: AezeedIdentity;
    key?: string;
    fundedOnchain?: Set<string>;
};

async function boot(opts: BootOpts = {}) {
    const repos = opts.repos ?? freshRepos();
    const hd = opts.hd || opts.identity !== undefined;
    const wallet = await Wallet.create({
        identity:
            opts.identity ?? (hd ? hdIdentity() : SingleKey.fromHex(opts.key ?? SINGLEKEY_HEX)),
        walletMode: hd ? "hd" : "static",
        arkProvider: new RestOperatorProvider("http://localhost:7070"),
        indexerProvider: makeMockIndexer(new Set()),
        onchainProvider: makeMockOnchain(opts.fundedOnchain),
        storage: repos,
        executorProvider: makeUnreachableExecutor(),
        birthday: opts.birthday,
        ...(opts.delegateKey && {
            delegateProvider: {
                async getDelegateInfo() {
                    return { pubkey: opts.delegateKey!, fee: 0, address: "" };
                },
            } as unknown as Parameters<typeof Wallet.create>[0]["delegateProvider"],
        }),
    });
    await awaitWalletBooted(wallet);
    return { wallet, repos };
}

type Keyed = { xOnlyPublicKey(): Promise<Uint8Array> };
const hdIdentity = () => MnemonicIdentity.fromMnemonic(MNEMONIC, { isMainnet: false });
const staticIdentity = (key = SINGLEKEY_HEX) => SingleKey.fromHex(key);
const ownerOf = async (identity: Keyed) => hex.encode(await identity.xOnlyPublicKey());
/** The stored shape, for the HD test identity unless told otherwise. */
const stored = async (seconds: unknown, identity: Keyed = hdIdentity()) => ({
    [await ownerOf(identity)]: seconds,
});

const storedValue = async (repos: Repos) =>
    (await repos.walletRepository.getWalletState())?.settings?.birthdays;
const storedBirthday = async (repos: Repos, identity: Keyed = hdIdentity()) =>
    (await storedValue(repos))?.[await ownerOf(identity)];

const rows = (repos: Repos) => collectContracts(repos.contractRepository, {});
// Boarding rows are never pruned. Equal delays here: the active signer's is its default row.
const receiveSigners = async (repos: Repos) =>
    new Set(
        (await rows(repos))
            .filter((c) => c.type !== "boarding")
            .map((c) => x(c.params.serverPubKey)),
    );
const boardingRowSigners = async (repos: Repos) =>
    new Set(
        (await rows(repos))
            .filter((c) => c.type === "boarding")
            .map((c) => x(c.params.serverPubKey)),
    );

const seed = async (repos: Repos, value: unknown) => {
    const state = (await repos.walletRepository.getWalletState()) ?? {};
    await repos.walletRepository.saveWalletState({
        ...state,
        settings: { ...state.settings, birthdays: value },
    });
};

const watched = (wallet: ReadonlyWallet) => {
    const deps = internals(wallet).receiveCandidateDeps();
    return {
        signers: keys(deps.deprecatedSignerPubKeys),
        delegates: keys(deps.retiredDelegatePubKeys),
        boarding: internals(wallet).watchedBoardingSigners(),
    };
};

// Every test boots wallets, some several: too slow for 5s on a loaded machine.
describe("wallet birthday", { timeout: 20_000 }, () => {
    beforeEach(() => {
        installRestoreHarnessWithInfo(pinnedInfo);
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(at(NOW));
    });
    afterEach(() => {
        vi.useRealTimers();
        teardownRestoreHarness();
        vi.restoreAllMocks();
    });

    it("a birthday after the pin prunes the receive keys, not boarding", async () => {
        const { wallet, repos } = await boot({ birthday: at(PIN + 1), hd: true });
        try {
            expect(await receiveSigners(repos)).toEqual(new Set([ACTIVE]));
            expect(await boardingRowSigners(repos)).toEqual(new Set(PINNED));
            expect((await rows(repos)).filter((c) => c.type === "delegate")).toEqual([]);
            expect((await rows(repos)).map((c) => c.script)).toContain(
                hex.encode(wallet.boardingTapscript.pkScript),
            );
            expect(watched(wallet)).toEqual({
                signers: [],
                delegates: [],
                boarding: new Set([ACTIVE, ...PINNED]),
            });
        } finally {
            await wallet.dispose();
        }
    });

    it("a birthday before the pin watches the full set, as with none", async () => {
        const before = await boot({ birthday: at(PIN - 1), hd: true });
        const none = await boot({ hd: true });
        try {
            expect(watched(before.wallet)).toEqual(watched(none.wallet));
            expect(watched(before.wallet).signers).toEqual(PINNED);
            expect(watched(before.wallet).delegates).toEqual([RETIRED_DELEGATE]);
            expect(await receiveSigners(before.repos)).toEqual(new Set([ACTIVE, ...PINNED]));
        } finally {
            await before.wallet.dispose();
            await none.wallet.dispose();
        }
    });

    it("a birthday at the pin keeps it", async () => {
        const { wallet } = await boot({ birthday: at(PIN), hd: true });
        try {
            expect(watched(wallet).signers).toEqual(PINNED);
            expect(watched(wallet).delegates).toEqual([RETIRED_DELEGATE]);
        } finally {
            await wallet.dispose();
        }
    });

    it("no birthday watches the full set", async () => {
        const { wallet, repos } = await boot({ hd: true });
        try {
            expect(await storedBirthday(repos)).toBeUndefined();
            expect(watched(wallet)).toEqual({
                signers: PINNED,
                delegates: [RETIRED_DELEGATE],
                boarding: new Set([ACTIVE, ...PINNED]),
            });
        } finally {
            await wallet.dispose();
        }
    });

    it("a signer with no cutoff is pruned by its pinned date", async () => {
        const { wallet } = await boot({ birthday: at(PIN + 1), hd: true });
        try {
            expect(watched(wallet).signers).not.toContain(PINNED[1]);
            expect(watched(wallet).boarding.has(PINNED[1])).toBe(true);
        } finally {
            await wallet.dispose();
        }
    });

    it("an unpinned deprecated signer stays watched whatever the birthday", async () => {
        installRestoreHarnessWithInfo(infoWith([PINNED_A, UNPINNED]));
        const { wallet, repos } = await boot({ birthday: at(PIN + 1), hd: true });
        try {
            expect(watched(wallet).signers).toEqual([x(UNPINNED)]);
            expect(watched(wallet).boarding).toEqual(new Set([ACTIVE, PINNED[0], x(UNPINNED)]));
            expect(await receiveSigners(repos)).toEqual(new Set([ACTIVE, x(UNPINNED)]));
        } finally {
            await wallet.dispose();
        }
    });

    describe("the configured delegator", () => {
        it("stays watched when it is the pinned retired one", async () => {
            const { wallet, repos } = await boot({
                birthday: at(PIN + 1),
                hd: true,
                delegateKey: `02${RETIRED_DELEGATE}`,
            });
            try {
                expect(watched(wallet).delegates).toEqual([]);
                expect(
                    (await rows(repos)).filter(
                        (c) =>
                            c.type === "delegate" && c.params.delegatePubKey === RETIRED_DELEGATE,
                    ).length,
                ).toBeGreaterThan(0);

                const manager = await wallet.getContractManager();
                const scan = vi.spyOn(manager, "scanContracts");
                await wallet.restore({ gapLimit: 2 });
                const deps = scan.mock.calls[0][0].deps;
                expect(hex.encode(deps.delegatePubKey!)).toBe(RETIRED_DELEGATE);
                expect(keys(deps.retiredDelegatePubKeys)).toEqual([RETIRED_DELEGATE]);
            } finally {
                await wallet.dispose();
            }
        });
    });

    describe("persistence", () => {
        it("applies the stored birthday on the next create without the option", async () => {
            const first = await boot({ birthday: at(PIN + 1), hd: true });
            const { repos } = first;
            await first.wallet.dispose();
            expect(await storedValue(repos)).toEqual(await stored(PIN + 1));

            const second = await boot({ repos, hd: true });
            try {
                expect(internals(second.wallet)._storedBirthday).toEqual(at(PIN + 1));
                expect(watched(second.wallet).signers).toEqual([]);
                expect(watched(second.wallet).boarding).toEqual(new Set([ACTIVE, ...PINNED]));
            } finally {
                await second.wallet.dispose();
            }
        });

        it("the earliest wins, in both directions", async () => {
            const repos = freshRepos();
            for (const [passed, expected] of [
                [PIN + 10, PIN + 10],
                [PIN + 20, PIN + 10],
                [PIN - 5, PIN - 5],
                [PIN + 30, PIN - 5],
            ]) {
                const { wallet } = await boot({ repos, birthday: at(passed), hd: true });
                try {
                    expect(await storedBirthday(repos)).toBe(expected);
                    expect(internals(wallet)._storedBirthday).toEqual(at(expected));
                } finally {
                    await wallet.dispose();
                }
            }
        });

        it("a concurrent create's earlier birthday is never moved later", async () => {
            const repos = freshRepos();
            const atomic = repos.walletRepository.atomicWalletState!;
            const update = atomic.update.bind(atomic);
            let raced = false;
            vi.spyOn(atomic, "update").mockImplementation(async (updater) => {
                const before = (await repos.walletRepository.getWalletState()) ?? {};
                if (!raced && updater(structuredClone(before)).settings?.birthdays !== undefined) {
                    raced = true;
                    await seed(repos, await stored(PIN - 5));
                }
                return update(updater);
            });
            const { wallet } = await boot({ repos, birthday: at(PIN + 1), hd: true });
            try {
                expect(raced).toBe(true);
                expect(await storedBirthday(repos)).toBe(PIN - 5);
                expect(internals(wallet)._storedBirthday).toEqual(at(PIN - 5));
                expect(watched(wallet).signers).toEqual(PINNED);
            } finally {
                await wallet.dispose();
            }
        });

        it("a malformed stored value means the full set", async () => {
            const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
            for (const bad of [
                "soon",
                1.5,
                -1,
                null,
                Number.NaN,
                { s: 1 },
                PIN + 1,
                await stored("soon"),
                await stored(1.5),
            ]) {
                const repos = freshRepos();
                await seed(repos, bad);
                const { wallet } = await boot({ repos, hd: true });
                try {
                    expect(internals(wallet)._storedBirthday).toBeUndefined();
                    expect(watched(wallet).signers).toEqual(PINNED);
                } finally {
                    await wallet.dispose();
                }
            }
            expect(warn).toHaveBeenCalled();
        });

        it("a passed birthday replaces a malformed stored one", async () => {
            vi.spyOn(console, "warn").mockImplementation(() => {});
            const repos = freshRepos();
            await seed(repos, "soon");
            const { wallet } = await boot({ repos, birthday: at(PIN + 1), hd: true });
            try {
                expect(await storedValue(repos)).toEqual(await stored(PIN + 1));
            } finally {
                await wallet.dispose();
            }
        });

        it("wallets sharing a database each keep their own birthday", async () => {
            const repos = freshRepos();
            const mine = staticIdentity();
            const theirs = staticIdentity(OTHER_SINGLEKEY_HEX);
            const first = await boot({ repos, birthday: at(PIN - 5) });
            await first.wallet.dispose();

            const other = await boot({ repos, key: OTHER_SINGLEKEY_HEX });
            try {
                expect(internals(other.wallet)._storedBirthday).toBeUndefined();
                expect(watched(other.wallet).signers).toEqual(PINNED);
                expect(await storedBirthday(repos, mine)).toBe(PIN - 5);
            } finally {
                await other.wallet.dispose();
            }

            const own = await boot({ repos, key: OTHER_SINGLEKEY_HEX, birthday: at(PIN + 10) });
            await own.wallet.dispose();
            expect(await storedValue(repos)).toEqual({
                ...(await stored(PIN - 5, mine)),
                ...(await stored(PIN + 10, theirs)),
            });

            // The other wallet did not cost the first its earlier date.
            const again = await boot({ repos, birthday: at(PIN + 1) });
            try {
                expect(internals(again.wallet)._storedBirthday).toEqual(at(PIN - 5));
            } finally {
                await again.wallet.dispose();
            }
        });

        it("creating again with an earlier birthday watches the pruned keys", async () => {
            const first = await boot({ birthday: at(PIN + 1), hd: true });
            await first.wallet.dispose();
            const again = await boot({ repos: first.repos, birthday: new Date(0), hd: true });
            try {
                expect(watched(again.wallet).signers).toEqual(PINNED);
                expect(await receiveSigners(first.repos)).toEqual(new Set([ACTIVE, ...PINNED]));
            } finally {
                await again.wallet.dispose();
            }
        });

        it("a pre-1970 birthday is read back", async () => {
            const first = await boot({ birthday: at(-1), hd: true });
            await first.wallet.dispose();
            const second = await boot({ repos: first.repos, hd: true });
            try {
                expect(internals(second.wallet)._storedBirthday).toEqual(at(-1));
            } finally {
                await second.wallet.dispose();
            }
        });

        it("a failed write keeps an earlier birthday the updater saw", async () => {
            vi.spyOn(console, "warn").mockImplementation(() => {});
            const repos = freshRepos();
            const atomic = repos.walletRepository.atomicWalletState!;
            const update = atomic.update.bind(atomic);
            const earlier = await stored(PIN - 5);
            vi.spyOn(atomic, "update").mockImplementation(async (updater) => {
                const before = (await repos.walletRepository.getWalletState()) ?? {};
                if (updater(structuredClone(before)).settings?.birthdays === undefined) {
                    return update(updater);
                }
                // Another tab's date is read, then the commit fails.
                updater({ ...before, settings: { ...before.settings, birthdays: earlier } });
                throw new Error("storage unavailable");
            });
            const { wallet } = await boot({ repos, birthday: at(PIN + 1), hd: true });
            try {
                expect(internals(wallet)._storedBirthday).toEqual(at(PIN - 5));
                expect(watched(wallet).signers).toEqual(PINNED);
            } finally {
                await wallet.dispose();
            }
        });

        it("an invalid Date throws before any request", async () => {
            const getInfo = vi.spyOn(RestOperatorProvider.prototype, "getInfo");
            await expect(boot({ birthday: new Date(Number.NaN) })).rejects.toThrow(/birthday/);
            await expect(
                ReadonlyWallet.create({
                    identity: SingleKey.fromHex(SINGLEKEY_HEX),
                    arkProvider: new RestOperatorProvider("http://localhost:7070"),
                    indexerProvider: makeMockIndexer(new Set()),
                    onchainProvider: makeMockOnchain(),
                    storage: freshRepos(),
                    birthday: new Date(Number.NaN),
                }),
            ).rejects.toThrow(/birthday/);
            expect(getInfo).not.toHaveBeenCalled();
        });

        it("a failed write only warns, and the birthday still applies", async () => {
            const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
            const repos = freshRepos();
            const atomic = repos.walletRepository.atomicWalletState!;
            const update = atomic.update.bind(atomic);
            vi.spyOn(atomic, "update").mockImplementation(async (updater) => {
                const before = (await repos.walletRepository.getWalletState()) ?? {};
                if (updater(structuredClone(before)).settings?.birthdays !== undefined) {
                    throw new Error("storage unavailable");
                }
                return update(updater);
            });
            const { wallet } = await boot({ repos, birthday: at(PIN + 1), hd: true });
            try {
                expect(await storedBirthday(repos)).toBeUndefined();
                expect(watched(wallet).signers).toEqual([]);
                expect(warn).toHaveBeenCalledWith(
                    expect.stringContaining("wallet birthday"),
                    expect.anything(),
                );
            } finally {
                await wallet.dispose();
            }
        });

        it("a readonly wallet stores and applies it too", async () => {
            const repos = freshRepos();
            const wallet = await ReadonlyWallet.create({
                identity: SingleKey.fromHex(SINGLEKEY_HEX),
                arkProvider: new RestOperatorProvider("http://localhost:7070"),
                indexerProvider: makeMockIndexer(new Set()),
                onchainProvider: makeMockOnchain(),
                storage: repos,
                birthday: at(PIN + 1),
            });
            try {
                expect(await storedBirthday(repos, staticIdentity())).toBe(PIN + 1);
                expect(internals(wallet).discoverableDeprecatedSigners()).toEqual([]);
                expect(internals(wallet).watchedBoardingSigners()).toEqual(
                    new Set([ACTIVE, ...PINNED]),
                );
            } finally {
                await wallet.dispose();
            }
        });
    });

    describe("an aezeed identity and a configured birthday", () => {
        it("the aezeed birthday alone prunes", async () => {
            const { wallet } = await boot({ identity: aezeedBornAt(PIN + 10 * DAY) });
            try {
                expect(watched(wallet).signers).toEqual([]);
            } finally {
                await wallet.dispose();
            }
        });

        it("the earlier one applies", async () => {
            const born = aezeedBornAt(PIN + 10 * DAY);
            const earlierConfig = await boot({ identity: born, birthday: at(PIN - 5 * DAY) });
            const laterConfig = await boot({
                identity: aezeedBornAt(PIN - 10 * DAY),
                birthday: at(PIN + 10 * DAY),
            });
            try {
                expect(watched(earlierConfig.wallet).signers).toEqual(PINNED);
                expect(watched(laterConfig.wallet).signers).toEqual(PINNED);
            } finally {
                await earlierConfig.wallet.dispose();
                await laterConfig.wallet.dispose();
            }
        });
    });

    describe("restore()", () => {
        const scanDeps = async (wallet: Wallet, opts: { ignoreBirthday?: boolean }) => {
            const manager = await wallet.getContractManager();
            const scan = vi.spyOn(manager, "scanContracts");
            await wallet.restore({ gapLimit: 2, ...opts });
            return scan.mock.calls.at(-1)![0].deps;
        };

        it("ignores the stored birthday, which still prunes the look-ahead band", async () => {
            const { wallet } = await boot({ birthday: at(PIN + 1), hd: true });
            try {
                const scan = await scanDeps(wallet, {});
                expect(keys(scan.deprecatedSignerPubKeys)).toEqual(PINNED);
                expect(keys(scan.retiredDelegatePubKeys)).toEqual([RETIRED_DELEGATE]);
                expect(watched(wallet).signers).toEqual([]);
                expect(watched(wallet).delegates).toEqual([]);
            } finally {
                await wallet.dispose();
            }
        });

        it("prunes by an aezeed birthday, and ignoreBirthday lifts it", async () => {
            const { wallet } = await boot({ identity: aezeedBornAt(PIN + 10 * DAY) });
            try {
                const pruned = await scanDeps(wallet, {});
                expect(pruned.deprecatedSignerPubKeys).toEqual([]);
                expect(pruned.retiredDelegatePubKeys).toEqual([]);

                const full = await scanDeps(wallet, { ignoreBirthday: true });
                expect(keys(full.deprecatedSignerPubKeys)).toEqual(PINNED);
                expect(keys(full.retiredDelegatePubKeys)).toEqual([RETIRED_DELEGATE]);
            } finally {
                await wallet.dispose();
            }
        });
    });

    it("toReadonly() writes the same baseline as its source", async () => {
        const { wallet, repos } = await boot({ birthday: at(PIN + 1) });
        try {
            for (const row of await rows(repos)) {
                await repos.contractRepository.deleteContract(row.script);
            }
            const clone = await wallet.toReadonly();
            expect(internals(clone)._storedBirthday).toEqual(at(PIN + 1));

            await awaitWalletBooted(clone);
            expect((await rows(repos)).length).toBeGreaterThan(0);
            expect(await receiveSigners(repos)).toEqual(new Set([ACTIVE]));
            await clone.dispose();
        } finally {
            await wallet.dispose();
        }
    });

    it("an aezeed birthday does not prune boarding addresses, either side of the pin", async () => {
        const born = await boot({ identity: aezeedBornAt(PIN + 10 * DAY) });
        const older = await boot({ identity: aezeedBornAt(PIN - 10 * DAY) });
        try {
            expect(await born.wallet.getBoardingAddresses()).toHaveLength(3);
            expect(await older.wallet.getBoardingAddresses()).toHaveLength(3);
        } finally {
            await born.wallet.dispose();
            await older.wallet.dispose();
        }
    });

    it("a deposit at a retired signer's boarding address stays listed and sweepable", async () => {
        const fundedOnchain = new Set<string>();
        const { wallet } = await boot({ birthday: at(PIN + 1), fundedOnchain });
        try {
            const old = new DefaultVtxo.Script({
                pubKey: await wallet.identity.xOnlyPublicKey(),
                serverPubKey: hex.decode(PINNED[0]),
                csvTimelock: wallet.boardingTapscript.options.csvTimelock!,
            }).onchainAddress(wallet.network);
            fundedOnchain.add(old);

            expect(await wallet.getBoardingAddresses()).toContain(old);
            const groups = await wallet.getSelectableBoardingUtxoGroups();
            expect(groups.flatMap((g) => g.coins)).toHaveLength(1);
        } finally {
            await wallet.dispose();
        }
    });
});
