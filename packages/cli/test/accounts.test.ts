import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    HDDescriptorProvider,
    OnchainWallet,
    resolveDescriptorSigner,
    Wallet,
} from "@arkade-os/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Io, run } from "../src/cli";
import { writeKeystore } from "../src/accounts/keystore";
import { type AccountContext, openAccount, sources } from "../src/accounts/source";

// Cheap scrypt for the keystores the command writes.
vi.mock("../src/accounts/keystore", async (orig) => {
    const m = await orig<typeof import("../src/accounts/keystore")>();
    return {
        ...m,
        writeKeystore: (n: string, s: string, k: "key" | "mnemonic", p: string) =>
            m.writeKeystore(n, s, k, p, { N: 2 ** 10 }),
    };
});

const MNEMONIC = "test test test test test test test test test test test junk";
let home: string;
let created: any[];

const ctx = (network: AccountContext["network"] = "regtest"): AccountContext => ({
    network,
    netConfig: { operatorUrl: "http://operator.invalid" },
    io: { out() {}, err() {}, prompt: async () => "" } as Io,
});

beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "arkade-home-"));
    process.env.ARKADE_HOME = home;
    process.env.ARKADE_PASSWORD = "pw";
    delete process.env.ARKADE_PRIVATE_KEY;
    created = [];
    // The real Wallet.create dials the operator; the stub keeps the SDK's own HD allocation over
    // the real SQLite storage the CLI hands it.
    vi.spyOn(Wallet, "create").mockImplementation(async (config: any) => {
        created.push(config);
        const provider = await HDDescriptorProvider.create(
            config.identity,
            config.storage.walletRepository,
        );
        return {
            getNextSigningDescriptor: () =>
                config.mode === "hd" ? provider.getNextSigningDescriptor() : undefined,
            signerForDescriptor: (d: string) =>
                resolveDescriptorSigner(d, config.identity, provider),
            dispose: async () => {},
        } as unknown as Wallet;
    });
});

afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.ARKADE_PASSWORD;
    delete process.env.ARKADE_PRIVATE_KEY;
});

describe("accounts", () => {
    it("refuses dev accounts off regtest and env keys on bitcoin", async () => {
        await expect(openAccount("dev:dev1", ctx("bitcoin"))).rejects.toThrow(/regtest only/);
        await expect(openAccount("dev:dev1", ctx("signet"))).rejects.toThrow(/regtest only/);
        process.env.ARKADE_PRIVATE_KEY = "11".repeat(32);
        await expect(openAccount("env:", ctx("bitcoin"))).rejects.toThrow(/not accepted/);
        expect(created).toEqual([]);
    });

    it("derives distinct dev accounts as HD wallets", async () => {
        const a = await openAccount("dev:dev1", ctx());
        const b = await openAccount("dev:dev2", ctx());
        expect(await a.identity.xOnlyPublicKey()).not.toEqual(await b.identity.xOnlyPublicKey());
        expect(created[0].mode).toBe("hd");
        expect(existsSync(join(home, "accounts/dev/dev1/regtest.sqlite"))).toBe(true);
        await expect(openAccount("dev:dev10", ctx())).rejects.toThrow(/unknown dev account/);
        expect(await sources.dev.list()).toHaveLength(10);
    });

    it("accepts the short batches of a regtest stack, and only there", async () => {
        await openAccount("dev:dev1", ctx());
        process.env.ARKADE_PRIVATE_KEY = "11".repeat(32);
        await openAccount("env:", ctx("signet"));
        expect(created.map((c) => c.minBatchExpirySeconds)).toEqual([1n, undefined]);
    });

    it("opens ARKADE_PRIVATE_KEY as a static wallet", async () => {
        process.env.ARKADE_PRIVATE_KEY = "11".repeat(32);
        const a = await openAccount("env:", ctx());
        expect(a.id).toBe("env:");
        expect(created[0].mode).toBe("static");
    });

    it("opens a bare name from the keystore by kind", async () => {
        await writeKeystore("alice", MNEMONIC, "mnemonic", "pw", { N: 2 ** 10 });
        await writeKeystore("bob", "22".repeat(32), "key", "pw", { N: 2 ** 10 });
        expect((await openAccount("alice", ctx())).id).toBe("keystore:alice");
        await openAccount("keystore:bob", ctx());
        expect(created.map((c) => c.mode)).toEqual(["hd", "static"]);
        expect(await sources.keystore.list()).toEqual(["alice", "bob"]);
    });

    it("closes the account's database with its wallet", async () => {
        const a = await openAccount("dev:dev1", ctx());
        const repository = created[0].storage.walletRepository;
        await a.wallet.dispose();
        await expect(repository.getWalletState()).rejects.toThrow(/not open/);
    });

    it("rejects an unknown source", async () => {
        await expect(openAccount("ledger:x", ctx())).rejects.toThrow(/unknown account source/);
    });
});

describe("account command", () => {
    const cli = async (args: string[], secret = "") => {
        const out: string[] = [];
        const err: string[] = [];
        const io: Io = {
            out: (s) => void out.push(s),
            err: (s) => void err.push(s),
            prompt: async () => secret,
        };
        const code = await run(["account", ...args], io);
        return { code, out, err };
    };

    it("creates a keystore, prints the mnemonic once and never overwrites it", async () => {
        const first = await cli(["new", "alice"]);
        expect(first.code).toBe(0);
        const mnemonic = first.out[1].split("\n")[1];
        expect(mnemonic.split(" ")).toHaveLength(12);
        const file = join(home, "keystore/alice.json");
        const before = readFileSync(file);
        const second = await cli(["new", "alice"]);
        expect(second.code).toBe(1);
        expect(second.err.join()).toMatch(/already exists/);
        expect(readFileSync(file)).toEqual(before);
        expect(readFileSync(file, "utf8")).not.toContain(mnemonic);
    });

    it("imports a private key or a mnemonic and rejects junk", async () => {
        expect((await cli(["import", "k"], "ab".repeat(32))).code).toBe(0);
        expect((await cli(["import", "m"], MNEMONIC)).code).toBe(0);
        const bad = await cli(["import", "x"], "not a key");
        expect(bad.code).toBe(1);
        expect(existsSync(join(home, "keystore/x.json"))).toBe(false);
        expect((await cli(["list"])).out).toContain("keystore:k");
    });

    it("allocates a fresh descriptor per call and recognizes it after reopening", async () => {
        await cli(["new", "alice"]);
        const a = (await cli(["key", "alice"])).out[0];
        const b = (await cli(["key", "alice"])).out[0];
        expect(a).toMatch(/^tr\(/);
        expect(a).not.toBe(b);
        const reopened = await openAccount("alice", ctx());
        await expect(reopened.wallet.signerForDescriptor(a)).resolves.toBeDefined();
        await expect(reopened.wallet.signerForDescriptor(b)).resolves.toBeDefined();
    });

    it("prints the balance", async () => {
        await cli(["new", "alice"]);
        vi.mocked(Wallet.create).mockImplementationOnce(
            async () =>
                ({
                    getBalance: async () => ({
                        available: 5,
                        settled: 3,
                        preconfirmed: 2,
                        total: 6,
                        boarding: { total: 1 },
                    }),
                    dispose: async () => {},
                }) as unknown as Wallet,
        );
        // The account key's own on-chain address, which pays unroll fees.
        vi.spyOn(OnchainWallet, "create").mockResolvedValue({
            address: "bcrt1pown",
            getBalance: async () => 7,
        } as never);
        const r = await cli(["balance", "alice"]);
        expect(r.out.join("\n")).toMatch(
            /available\s+5[\s\S]*total\s+6\nboarding\s+1\non-chain\s+7 bcrt1pown$/,
        );
    });
});

describe("operator network guard", () => {
    it("refuses an operator on another network than the flag", async () => {
        await openAccount("dev:dev1", ctx());
        const factory = created[0].onchainProvider;
        expect(() => factory("bitcoin")).toThrow(/operator is on bitcoin, not regtest/);
        expect(() => factory("regtest")).not.toThrow();
    });
});
