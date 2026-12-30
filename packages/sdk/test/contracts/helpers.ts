import { vi } from "vitest";

import {
    ContractVtxo,
    DefaultContractHandler,
    DelegateContractHandler,
    DefaultVtxo,
    DelegateVtxo,
    ExtendedVirtualCoin,
    IndexerProvider,
    VirtualCoin,
} from "../../src";
import { hex } from "@scure/base";

// Mock IndexerProvider
export const createMockIndexerProvider = (): IndexerProvider => ({
    getVtxoTree: vi.fn(),
    getVtxoTreeLeaves: vi.fn(),
    getBatchSweepTransactions: vi.fn(),
    getCommitmentTx: vi.fn(),
    getCommitmentTxConnectors: vi.fn(),
    getCommitmentTxForfeitTxs: vi.fn(),
    getSubscription: vi.fn(
        () =>
            ({
                [Symbol.asyncIterator]: () => ({
                    next: () => new Promise(() => {}),
                }),
            }) as never,
    ),
    getFilteredSubscription: vi.fn(),
    getVirtualTxs: vi.fn(),
    getAssetDetails: vi.fn(),
    getVtxoChain: vi.fn(),
    getVtxos: vi.fn().mockResolvedValue({ vtxos: [] }),
    subscribeForScripts: vi.fn().mockResolvedValue("mock-subscription-id"),
    unsubscribeForScripts: vi.fn().mockResolvedValue(undefined),
});

// Test keys for creating valid contracts (valid secp256k1 x-only public keys)
export const TEST_PUB_KEY_HEX = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
export const TEST_SERVER_PUB_KEY_HEX =
    "c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
export const TEST_PUB_KEY = hex.decode(TEST_PUB_KEY_HEX);
export const TEST_SERVER_PUB_KEY = hex.decode(TEST_SERVER_PUB_KEY_HEX);
// Real-looking x-only pubkey (needed for 3-key multisig in DelegateVtxo)
export const TEST_DELEGATE_PUB_KEY = hex.decode(
    "f8352deebdf5658d95875d89656112b1dd150f176c702eea4f91a91527e48e26",
);

// Helper to create valid default contract params
export const createDefaultContractParams = () =>
    DefaultContractHandler.serializeParams({
        pubKey: TEST_PUB_KEY,
        serverPubKey: TEST_SERVER_PUB_KEY,
        csvTimelock: DefaultVtxo.Script.DEFAULT_TIMELOCK,
    });

// Helper to create valid delegate contract params
export const createDelegateContractParams = () =>
    DelegateContractHandler.serializeParams({
        pubKey: TEST_PUB_KEY,
        serverPubKey: TEST_SERVER_PUB_KEY,
        delegatePubKey: TEST_DELEGATE_PUB_KEY,
        csvTimelock: DefaultVtxo.Script.DEFAULT_TIMELOCK,
    });

// Create a valid default contract script
export const testDefaultScript = new DefaultVtxo.Script({
    pubKey: TEST_PUB_KEY,
    serverPubKey: TEST_SERVER_PUB_KEY,
    csvTimelock: DefaultVtxo.Script.DEFAULT_TIMELOCK,
});
export const TEST_DEFAULT_SCRIPT = hex.encode(testDefaultScript.pkScript);
// Real Arkade address whose pkScript decodes to TEST_DEFAULT_SCRIPT. Use this
// as the wallet's primary address in tests so script-aware code paths can
// derive a script via scriptFromArkAddress and match VTXOs by default script.
export const TEST_DEFAULT_ARK_ADDRESS = testDefaultScript
    .address("ark", TEST_SERVER_PUB_KEY)
    .encode();

// Create a valid delegate contract script
export const testDelegateScript = new DelegateVtxo.Script({
    pubKey: TEST_PUB_KEY,
    serverPubKey: TEST_SERVER_PUB_KEY,
    delegatePubKey: TEST_DELEGATE_PUB_KEY,
    csvTimelock: DefaultVtxo.Script.DEFAULT_TIMELOCK,
});
export const TEST_DELEGATE_SCRIPT = hex.encode(testDelegateScript.pkScript);

// Helper to create a mock VTXO
export const createMockVtxo = (overrides: Partial<VirtualCoin> = {}): VirtualCoin => ({
    txid: hex.encode(new Uint8Array(32).fill(1)),
    vout: 0,
    value: 100000,
    status: { confirmed: true },
    createdAt: new Date(),
    isUnrolled: false,
    isSpent: false,
    isSwept: false,
    isPreconfirmed: false,
    commitmentTxIds: [],
    spentBy: "",
    script: TEST_DEFAULT_SCRIPT,
    ...overrides,
});

// Helper to create a mock ExtendedVirtualCoin
export const createMockExtendedVtxo = (
    overrides: Partial<ExtendedVirtualCoin> = {},
): ExtendedVirtualCoin =>
    ({
        ...createMockVtxo(),
        forfeitTapLeafScript: [new Uint8Array(32), new Uint8Array(33)],
        proofTapLeafScript: [new Uint8Array(32), new Uint8Array(34)],
        tapTree: new Uint8Array(64),
        ...overrides,
    }) as ExtendedVirtualCoin;

// Helper to create a mock ContractVtxo
export const createMockContractVtxo = (
    contractScript: string,
    overrides: Partial<ContractVtxo> = {},
): ContractVtxo => ({
    ...createMockExtendedVtxo(),
    contractScript,
    // The bulk fetch path in fetchContractVtxosBulk routes VTXOs back to
    // their contract via vtxo.script, mirroring what convertVtxo() sets from
    // the real indexer response. Mocks must include this field so the bulk
    // path doesn't silently drop VTXOs.
    script: contractScript,
    ...overrides,
});

/** Test-only: the default script, whose exit opens only to the wallet key `params.pubKey`
 * while `params.preimage` is set, as a role-gated contract with a condition witness would. */
export const KEY_GATED = "test-key-gated";
export const keyGatedHandler: typeof DefaultContractHandler = {
    ...DefaultContractHandler,
    type: KEY_GATED,
    getAllSpendingPaths(script, contract, context) {
        const key = context.walletDescriptor?.replace(/^tr\((.*)\)$/, "$1").toLowerCase();
        const { preimage } = contract.params;
        if (key !== contract.params.pubKey || !preimage) return [];
        return DefaultContractHandler.getAllSpendingPaths(script, contract, context).map((path) =>
            path.sequence === undefined ? path : { ...path, extraWitness: [hex.decode(preimage)] },
        );
    },
};
