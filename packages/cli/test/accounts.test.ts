import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HDDescriptorProvider, resolveDescriptorSigner, Wallet } from "@arkade-os/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Io } from "../src/cli";
import { writeKeystore } from "../src/accounts/keystore";
import { type AccountContext, openAccount, sources } from "../src/accounts/source";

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

    it("rejects an unknown source", async () => {
        await expect(openAccount("ledger:x", ctx())).rejects.toThrow(/unknown account source/);
    });
});
