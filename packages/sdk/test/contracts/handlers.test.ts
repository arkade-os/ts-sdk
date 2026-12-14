import { describe, it, expect } from "vitest";
import { hex } from "@scure/base";
import { DefaultContractHandler } from "../../src/contracts/handlers/default";
import { DelegateContractHandler } from "../../src/contracts/handlers/delegate";
import { Contract, contractHandlers, DefaultVtxo, type PathContext } from "../../src";
import {
    createDefaultContractParams,
    createDelegateContractParams,
    createMockVtxo,
    TEST_PUB_KEY,
    TEST_PUB_KEY_HEX,
    TEST_SERVER_PUB_KEY,
    TEST_SERVER_PUB_KEY_HEX,
    TEST_DELEGATE_PUB_KEY,
} from "./helpers";
import { cltvMaturity, isCltvSatisfied } from "../../src/contracts/handlers/helpers";
import { timelockToSequence } from "../../src/utils/timelock";

describe("Contract Registry", () => {
    it("should have default handler registered", () => {
        expect(contractHandlers.has("default")).toBe(true);
        const handler = contractHandlers.get("default");
        expect(handler).toBeDefined();
        expect(handler?.type).toBe("default");
    });

    it("should have delegate handler registered", () => {
        expect(contractHandlers.has("delegate")).toBe(true);
        const handler = contractHandlers.get("delegate");
        expect(handler).toBeDefined();
        expect(handler?.type).toBe("delegate");
    });

    it("should return undefined for unregistered handler", () => {
        expect(contractHandlers.get("custom")).toBeUndefined();
    });
});

describe("cltvMaturity", () => {
    const at = (over: Partial<PathContext> = {}): PathContext => ({
        collaborative: true,
        currentTime: Date.now(),
        ...over,
    });

    it("reads a height-typed locktime with no tip as unknown, which isCltvSatisfied folds to false", () => {
        expect(cltvMaturity(at(), 800_000n)).toBe("unknown");
        expect(isCltvSatisfied(at(), 800_000n)).toBe(false);
    });

    it("is pending below the height and satisfied at it", () => {
        expect(cltvMaturity(at({ blockHeight: 799_999 }), 800_000n)).toBe("pending");
        expect(cltvMaturity(at({ blockHeight: 800_000 }), 800_000n)).toBe("satisfied");
    });

    it("judges a seconds-typed locktime by chain time over the host clock", () => {
        const locktime = Math.floor(Date.now() / 1000) + 3600;
        expect(cltvMaturity(at(), BigInt(locktime))).toBe("pending");
        expect(cltvMaturity(at({ chainTime: locktime + 1 }), BigInt(locktime))).toBe("satisfied");
        const hostAhead = at({ currentTime: (locktime + 3600) * 1000, chainTime: locktime - 1 });
        expect(cltvMaturity(hostAhead, BigInt(locktime))).toBe("pending");
    });
});

describe("DefaultContractHandler", () => {
    it("creates a script matching the expected pkScript", () => {
        const params = {
            type: "default",
            params: {
                pubKey: "304f9960ebb31cd5f49bd18673042be1ae286019225e08e861233e06ea95fffe",
                serverPubKey: "56f810de93e500e745b7dabfcb2b798b216a70a99de7edee79bf1791379bf62d",
                csvTimelock: timelockToSequence({
                    type: "seconds",
                    value: 86016n,
                }).toString(),
            },
            script: "5120985a208e36f3263160cf47605dfd9c10e358b08dd4a7b75b1eb37725f64797d9",
            address:
                "tark1qpt0syx7j0jspe69kldtljet0x9jz6ns4xw70m0w0xl30yfhn0mzmxz6yz8rduexx9sv73mqth7ecy8rtzcgm498kad3avmhyhmy097ew6h83g",
            state: "active",
        };

        const script = DefaultContractHandler.createScript(params.params);

        expect(hex.encode(script.pkScript)).toEqual(params.script);
    });

    it("should serialize and deserialize params", () => {
        const original = {
            pubKey: TEST_PUB_KEY,
            serverPubKey: TEST_SERVER_PUB_KEY,
            csvTimelock: DefaultVtxo.Script.DEFAULT_TIMELOCK,
        };

        const serialized = DefaultContractHandler.serializeParams(original);
        const deserialized = DefaultContractHandler.deserializeParams(serialized);

        expect(deserialized.pubKey).toEqual(TEST_PUB_KEY);
        expect(deserialized.serverPubKey).toEqual(TEST_SERVER_PUB_KEY);
    });

    it("should return multiple spendable paths", () => {
        const params = createDefaultContractParams();
        const script = DefaultContractHandler.createScript(params);
        const contract: Contract = {
            type: "default",
            params,
            script: hex.encode(script.pkScript),
            address: "address",
            state: "active",
            createdAt: Date.now(),
        };

        const paths = DefaultContractHandler.getSpendablePaths(script, contract, {
            collaborative: true,
            currentTime: Date.now(),
            blockHeight: 300,
            vtxo: createMockVtxo({
                status: {
                    confirmed: true,
                    block_height: 100,
                    block_time: 1000,
                },
            }),
        });

        // Should have both forfeit and exit paths when collaborative
        expect(paths.length).toBeGreaterThanOrEqual(2);
    });

    it("should include sequence on exit path when csvTimelock is set", () => {
        const params = createDefaultContractParams();
        const script = DefaultContractHandler.createScript(params);
        const contract: Contract = {
            type: "default",
            params,
            script: hex.encode(script.pkScript),
            address: "address",
            state: "active",
            createdAt: Date.now(),
        };

        const paths = DefaultContractHandler.getSpendablePaths(script, contract, {
            collaborative: false,
            currentTime: Date.now(),
            blockHeight: 300,
            vtxo: createMockVtxo({
                status: {
                    confirmed: true,
                    block_height: 100,
                    block_time: 1000,
                },
            }),
        });

        expect(paths).toHaveLength(1);
        expect(paths[0].sequence).toBe(Number(params.csvTimelock));
    });

    it("should omit sequence on exit path when csvTimelock is missing", () => {
        const params = {
            pubKey: TEST_PUB_KEY_HEX,
            serverPubKey: TEST_SERVER_PUB_KEY_HEX,
        };
        const script = DefaultContractHandler.createScript(params);
        const contract: Contract = {
            type: "default",
            params,
            script: hex.encode(script.pkScript),
            address: "address",
            state: "active",
            createdAt: Date.now(),
        };

        const paths = DefaultContractHandler.getSpendablePaths(script, contract, {
            collaborative: false,
            currentTime: Date.now(),
            vtxo: createMockVtxo({
                status: {
                    confirmed: true,
                    block_height: 100,
                    block_time: 1000,
                },
            }),
        });

        expect(paths).toHaveLength(1);
        expect(paths[0].sequence).toBeUndefined();
    });

    it("should enforce CSV for spendable paths", () => {
        const params = createDefaultContractParams();
        const script = DefaultContractHandler.createScript(params);
        const contract: Contract = {
            type: "default",
            params,
            script: hex.encode(script.pkScript),
            address: "address",
            state: "active",
            createdAt: Date.now(),
        };

        const vtxo = createMockVtxo({
            status: { confirmed: true, block_height: 100, block_time: 1000 },
        });

        const notMature = DefaultContractHandler.getSpendablePaths(script, contract, {
            collaborative: false,
            currentTime: Date.now(),
            blockHeight: 150,
            vtxo,
        });
        expect(notMature).toHaveLength(0);

        const mature = DefaultContractHandler.getSpendablePaths(script, contract, {
            collaborative: false,
            currentTime: Date.now(),
            blockHeight: 300,
            vtxo,
        });
        expect(mature).toHaveLength(1);
        expect(mature[0].sequence).toBe(Number(params.csvTimelock));
    });
});

describe("DelegateContractHandler", () => {
    it("should produce a different pkScript than default with same keys", () => {
        const defaultParams = createDefaultContractParams();
        const delegateParams = createDelegateContractParams();

        const defaultScript = DefaultContractHandler.createScript(defaultParams);
        const delegateScript = DelegateContractHandler.createScript(delegateParams);

        // Same keys but delegate adds a third leaf, so pkScript must differ
        expect(hex.encode(delegateScript.pkScript)).not.toEqual(hex.encode(defaultScript.pkScript));
    });

    it("should serialize and deserialize params", () => {
        const original = {
            pubKey: TEST_PUB_KEY,
            serverPubKey: TEST_SERVER_PUB_KEY,
            delegatePubKey: TEST_DELEGATE_PUB_KEY,
            csvTimelock: DefaultVtxo.Script.DEFAULT_TIMELOCK,
        };

        const serialized = DelegateContractHandler.serializeParams(original);
        const deserialized = DelegateContractHandler.deserializeParams(serialized);

        expect(deserialized.pubKey).toBeInstanceOf(Uint8Array);
        expect(deserialized.serverPubKey).toBeInstanceOf(Uint8Array);
        expect(deserialized.delegatePubKey).toBeInstanceOf(Uint8Array);
        expect(Array.from(deserialized.pubKey)).toEqual(Array.from(TEST_PUB_KEY));
        expect(Array.from(deserialized.delegatePubKey)).toEqual(Array.from(TEST_DELEGATE_PUB_KEY));
    });

    it("should produce identical pkScript after serialize roundtrip", () => {
        const original = {
            pubKey: TEST_PUB_KEY,
            serverPubKey: TEST_SERVER_PUB_KEY,
            delegatePubKey: TEST_DELEGATE_PUB_KEY,
            csvTimelock: DefaultVtxo.Script.DEFAULT_TIMELOCK,
        };

        const serialized = DelegateContractHandler.serializeParams(original);
        const script1 = DelegateContractHandler.createScript(serialized);

        const deserialized = DelegateContractHandler.deserializeParams(serialized);
        const reserialized = DelegateContractHandler.serializeParams(deserialized);
        const script2 = DelegateContractHandler.createScript(reserialized);

        expect(hex.encode(script2.pkScript)).toEqual(hex.encode(script1.pkScript));
    });

    it("should return null when not collaborative and CSV not satisfied", () => {
        const params = createDelegateContractParams();
        const script = DelegateContractHandler.createScript(params);
        const contract: Contract = {
            type: "delegate",
            params,
            script: hex.encode(script.pkScript),
            address: "address",
            state: "active",
            createdAt: Date.now(),
        };

        const path = DelegateContractHandler.selectPath(script, contract, {
            collaborative: false,
            currentTime: Date.now(),
            vtxo: createMockVtxo({
                status: {
                    confirmed: true,
                    block_height: 100,
                    block_time: 1000,
                },
            }),
            blockHeight: 150, // not mature enough
        });

        expect(path).toBeNull();
    });

    it("should return 3 paths when collaborative (forfeit + exit + delegate)", () => {
        const params = createDelegateContractParams();
        const script = DelegateContractHandler.createScript(params);
        const contract: Contract = {
            type: "delegate",
            params,
            script: hex.encode(script.pkScript),
            address: "address",
            state: "active",
            createdAt: Date.now(),
        };

        const paths = DelegateContractHandler.getAllSpendingPaths(script, contract, {
            collaborative: true,
            currentTime: Date.now(),
        });

        // forfeit + exit + delegate = 3
        expect(paths).toHaveLength(3);
    });

    it("should return only exit when not collaborative in getAllSpendingPaths", () => {
        const params = createDelegateContractParams();
        const script = DelegateContractHandler.createScript(params);
        const contract: Contract = {
            type: "delegate",
            params,
            script: hex.encode(script.pkScript),
            address: "address",
            state: "active",
            createdAt: Date.now(),
        };

        const paths = DelegateContractHandler.getAllSpendingPaths(script, contract, {
            collaborative: false,
            currentTime: Date.now(),
        });

        // only exit
        expect(paths).toHaveLength(1);
    });

    it("should return 2 spendable paths when collaborative and CSV satisfied", () => {
        const params = createDelegateContractParams();
        const script = DelegateContractHandler.createScript(params);
        const contract: Contract = {
            type: "delegate",
            params,
            script: hex.encode(script.pkScript),
            address: "address",
            state: "active",
            createdAt: Date.now(),
        };

        const paths = DelegateContractHandler.getSpendablePaths(script, contract, {
            collaborative: true,
            currentTime: Date.now(),
            blockHeight: 300,
            vtxo: createMockVtxo({
                status: {
                    confirmed: true,
                    block_height: 100,
                    block_time: 1000,
                },
            }),
        });

        // forfeit + exit = 2 (delegate path requires manual intervention)
        expect(paths).toHaveLength(2);
    });

    it("should enforce CSV for spendable paths", () => {
        const params = createDelegateContractParams();
        const script = DelegateContractHandler.createScript(params);
        const contract: Contract = {
            type: "delegate",
            params,
            script: hex.encode(script.pkScript),
            address: "address",
            state: "active",
            createdAt: Date.now(),
        };

        const vtxo = createMockVtxo({
            status: { confirmed: true, block_height: 100, block_time: 1000 },
        });

        // Not mature: only forfeit + delegate (no exit)
        const notMature = DelegateContractHandler.getSpendablePaths(script, contract, {
            collaborative: true,
            currentTime: Date.now(),
            blockHeight: 150,
            vtxo,
        });
        // forfeit only (exit not spendable yet, delegate requires manual intervention)
        expect(notMature).toHaveLength(1);

        // Non-collaborative not mature: no paths at all
        const nonCollabNotMature = DelegateContractHandler.getSpendablePaths(script, contract, {
            collaborative: false,
            currentTime: Date.now(),
            blockHeight: 150,
            vtxo,
        });
        expect(nonCollabNotMature).toHaveLength(0);

        // Mature: forfeit + exit
        const mature = DelegateContractHandler.getSpendablePaths(script, contract, {
            collaborative: true,
            currentTime: Date.now(),
            blockHeight: 300,
            vtxo,
        });
        expect(mature).toHaveLength(2);
    });

    it("should include sequence on exit path when csvTimelock is set", () => {
        const params = createDelegateContractParams();
        const script = DelegateContractHandler.createScript(params);
        const contract: Contract = {
            type: "delegate",
            params,
            script: hex.encode(script.pkScript),
            address: "address",
            state: "active",
            createdAt: Date.now(),
        };

        const paths = DelegateContractHandler.getSpendablePaths(script, contract, {
            collaborative: false,
            currentTime: Date.now(),
            blockHeight: 300,
            vtxo: createMockVtxo({
                status: {
                    confirmed: true,
                    block_height: 100,
                    block_time: 1000,
                },
            }),
        });

        expect(paths).toHaveLength(1);
        expect(paths[0].sequence).toBe(Number(params.csvTimelock));
    });
});
