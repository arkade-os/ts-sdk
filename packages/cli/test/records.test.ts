import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OperatorInfo } from "@arkade-os/sdk";
import { describe, expect, it } from "vitest";
import type { Io } from "../src/cli";
import type { ArkadeContext } from "../src/context";
import { type DeploymentRecord, readRecord, writeRecord } from "../src/records";

const A = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const B = "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";

const ctx = (root: string, signer: string): ArkadeContext => ({
    project: { root, name: "t", kind: "app", config: {} },
    network: "regtest",
    netConfig: { operatorUrl: "http://operator.test" },
    flags: { network: "regtest", yes: false },
    io: { out() {}, err() {}, prompt: async () => "" } as Io,
    operator: { signerPubkey: signer, network: "regtest" } as OperatorInfo,
    keys: { server: Buffer.from(signer, "hex"), emulator: Buffer.from(signer, "hex") },
    singleOperatorKey: true,
    accounts: new Map(),
});

const record = (signer: string): DeploymentRecord => ({
    format: "arkade-deployment/v1",
    network: "regtest",
    contract: "Escrow",
    operator: { signerPubkey: signer, emulatorPubkey: signer },
    singleOperatorKey: true,
    artifact: { path: "artifacts/Escrow.json", codeHash: "sha256:00", id: "00" },
    variables: {},
    descriptors: {},
    address: "tark1x",
    pkScript: "5120",
    funding: { status: "pending", amount: "10000" },
    createdAt: "2026-12-11T00:00:00.000Z",
});

describe("records", () => {
    it("writes deployments/<network>/<Contract>.json and reads it back", async () => {
        const root = mkdtempSync(join(tmpdir(), "arkade-records-"));
        await writeRecord(ctx(root, A), record(A));
        expect(readdirSync(join(root, "deployments/regtest"))).toEqual(["Escrow.json"]);
        expect(await readRecord(ctx(root, A), "Escrow")).toEqual(record(A));
        await expect(readRecord(ctx(root, A), "Counter")).rejects.toThrow(
            /no deployment of Counter on regtest/,
        );
    });

    it("refuses a changed operator", async () => {
        const root = mkdtempSync(join(tmpdir(), "arkade-records-"));
        await writeRecord(ctx(root, A), record(A));
        await expect(readRecord(ctx(root, B), "Escrow")).rejects.toThrow(
            /deployed against operator .* network now has .*; redeploy/,
        );
        expect(existsSync(join(root, "deployments/regtest/Escrow.json"))).toBe(true);
    });
});
