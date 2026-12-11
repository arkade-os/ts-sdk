import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type NetworkName, RestOperatorProvider, Wallet } from "@arkade-os/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Io } from "../src/cli";
import { createContext } from "../src/context";

const SIGNER = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const INFO = {
    signerPubkey: SIGNER,
    forfeitPubkey: SIGNER,
    network: "regtest",
    unilateralExitDelay: 144n,
    boardingExitDelay: 604672n,
    dust: 330n,
    forfeitAddress: "bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080",
    checkpointTapscript:
        "039d0440b2752079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798ac",
    deprecatedSigners: [],
    digest: "d",
    fees: { intentFee: {}, txFeeRate: "0" },
    serviceStatus: {},
    sessionDuration: 3600n,
    utxoMaxAmount: -1n,
    utxoMinAmount: 0n,
    vtxoMaxAmount: -1n,
    vtxoMinAmount: 330n,
    version: "1",
};
const CONFIG = `export default { networks: {
    regtest: { operatorUrl: "http://operator.test" },
    mutinynet: { operatorUrl: "http://operator.test" },
} };`;

const io: Io = { out() {}, err() {}, prompt: async () => "" };
const flags = (network: NetworkName = "regtest") => ({ network, yes: true });

function project(dirs: string[]): string {
    const root = mkdtempSync(join(tmpdir(), "arkade-deploy-"));
    writeFileSync(join(root, "arkade.config.ts"), CONFIG);
    for (const d of dirs) mkdirSync(join(root, d));
    return root;
}

let info: typeof INFO;
let walletCreate: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
    process.env.ARKADE_HOME = mkdtempSync(join(tmpdir(), "arkade-home-"));
    info = { ...INFO };
    vi.spyOn(RestOperatorProvider.prototype, "getInfo").mockImplementation(
        async () => info as never,
    );
    walletCreate = vi.spyOn(Wallet, "create");
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe("createContext", () => {
    it("refuses a network mismatch", async () => {
        await expect(createContext(flags("mutinynet"), io, project(["contracts"]))).rejects.toThrow(
            /operator at http:\/\/operator\.test is on regtest, not mutinynet/,
        );
        expect(walletCreate).not.toHaveBeenCalled();
    });

    it("refuses a library project", async () => {
        await expect(createContext(flags(), io, project(["lib"]))).rejects.toThrow(
            /a library project has no deployments/,
        );
    });

    it("takes the template keys from the operator when there is no emulator", async () => {
        const ctx = await createContext(flags(), io, project(["contracts"]));
        expect(ctx.singleOperatorKey).toBe(true);
        expect(Buffer.from(ctx.keys.server).toString("hex")).toBe(SIGNER);
        expect(ctx.keys.emulator).toEqual(ctx.keys.server);
    });
});
