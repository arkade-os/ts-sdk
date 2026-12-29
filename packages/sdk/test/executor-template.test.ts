import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";
import { hash160, sha256 } from "@scure/btc-signer/utils.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    arkade,
    assertClaimDelegation,
    DELEGATED_BOARDING_ARTIFACT,
    DELEGATED_BOARDING_PROGRAM,
    networks,
    UNIFIED_CLAIM_TEMPLATE_ID,
    UNIFIED_ONCHAIN_CLAIM_TEMPLATE_ID,
    UNIFIED_ONCHAIN_CLAIM_V2_TEMPLATE_ID,
    UnifiedClaimDelegationError,
    unifiedClaimDelegation,
    UnifiedHTLC,
    type ExecutorDelegation,
    type ExecutorInfo,
} from "../src";
import { open } from "../src/arkade/template/ecies";
import {
    DEFAULT_TEMPLATE_IDS,
    instantiate,
    type Template,
} from "../src/script/executor/executorTemplate";
import delegatedBoarding from "../src/script/executor/delegated_boarding.json";
import unifiedClaim from "../src/script/executor/unified_claim.json";
import unifiedOnchainClaim from "../src/script/executor/unified_onchain_claim.json";

const secret = (byte: number) => new Uint8Array(32).fill(byte);
const compressed = (byte: number) => secp256k1.getPublicKey(secret(byte), true);
const xOnly = (byte: number) => schnorr.getPublicKey(secret(byte));
const seconds = (value: bigint) => ({ type: "seconds" as const, value });

it("derives the pinned operator-signed boarding address without an emulator key", () => {
    const operatorKey = xOnly(1);
    const boarding = new arkade.ArkadeProgramScript(
        DELEGATED_BOARDING_PROGRAM,
        {
            operatorKey,
            owner: xOnly(2),
            boardingExitDelay: 144,
            renewalProgram: secret(4),
            maxFee: 200,
        },
        { operatorKey },
    );
    expect(boarding.onchainAddress(networks.regtest)).toBe(
        "bcrt1pjp50293zrjke7kq4u8pwllg69rjtg9g0dggx9ezr3vaqnk0mnt2sy8k4gf",
    );
});

it("exports a copy of the boarding artifact, not the one the templates compile", () => {
    type Leaves = { functions: { leaves: { asm: string[] }[] }[] };
    const exported = (DELEGATED_BOARDING_ARTIFACT as unknown as Leaves).functions[0].leaves[0].asm;
    const bundled = (delegatedBoarding as unknown as Leaves).functions[0].leaves[0].asm;
    const [token] = exported;
    exported[0] = "OP_TRUE";
    try {
        expect(bundled[0]).toBe(token);
    } finally {
        exported[0] = token;
    }
});

const preimage = secret(9);
const lockup = {
    rail: "arkade",
    sender: xOnly(1),
    receiver: xOnly(2),
    operatorKey: xOnly(3),
    preimageHash: hash160(preimage),
    refundLocktime: 1_800_000_000n,
    claimDelay: seconds(1024n),
    jointRefundDelay: seconds(1024n),
    soloRefundDelay: seconds(2048n),
    senderScript: xOnly(4),
    receiverScript: xOnly(5),
    minClaimSat: 102_000n,
    claimFeeCapSat: 0n,
} satisfies UnifiedHTLC.Options;

const args = UnifiedHTLC.args(lockup);
const variables = {
    sender: compressed(1),
    receiver: compressed(2),
    preimage,
    refund_locktime: Number(args.refundLocktime),
    claim_delay: Number(args.claimDelay),
    joint_refund_delay: Number(args.jointRefundDelay),
    solo_refund_delay: Number(args.soloRefundDelay),
    receiver_program: lockup.receiverScript,
    sender_program: lockup.senderScript,
    min_claim_sat: Number(args.minClaimSat),
    claim_fee_cap_sat: Number(args.claimFeeCapSat),
    asset_txid: new Uint8Array(32),
    asset_gidx: 0,
    min_asset_amount: 0,
};
const keys = {
    operatorPubkey: hex.encode(compressed(3)),
    batchCosignerPubkey: hex.encode(compressed(6)),
};

const doc = unifiedClaim as Template;
const build = (
    preimageHash = "$(<preimage> OP_HASH160)",
    values: Parameters<typeof instantiate>[2] = variables,
) => {
    const { contract } = doc.inputs[0];
    return instantiate(
        doc,
        { ...contract, arguments: { ...contract.arguments, preimageHash } },
        values,
        keys,
    );
};

// the Bitcoin leg of an Arkade-to-Bitcoin swap, as `covenantOnchainHtlc` builds it
const onchainLockup = {
    ...lockup,
    rail: "bitcoin",
    claimDelay: seconds(2048n),
    soloRefundDelay: seconds(1024n),
    minExitDelay: seconds(1024n),
    minClaimSat: 99_000n,
    claimFeeCapSat: 1_000n,
} satisfies UnifiedHTLC.Options;

describe("unified claim template", () => {
    it("derives the UnifiedHTLC lockup, hashing the preimage", () => {
        expect(build().pkScript).toEqual(UnifiedHTLC.script(lockup).pkScript);
    });

    it("refuses any other expression, and a missing variable", () => {
        expect(() => build("$(<preimage> OP_SHA256)")).toThrow("unsupported expression");
        const { preimage: _, ...without } = variables;
        expect(() => build(undefined, without)).toThrow("missing constructor value preimageHash");
    });

    it("derives the Bitcoin-rail lockup with the onchain template", () => {
        const onchain = unifiedOnchainClaim as Template;
        const onchainArgs = UnifiedHTLC.args(onchainLockup);
        const values = {
            ...variables,
            claim_delay: Number(onchainArgs.claimDelay),
            solo_refund_delay: Number(onchainArgs.soloRefundDelay),
            min_claim_sat: Number(onchainArgs.minClaimSat),
            claim_fee_cap_sat: Number(onchainArgs.claimFeeCapSat),
        };
        expect(instantiate(onchain, onchain.inputs[0].contract, values, keys).pkScript).toEqual(
            UnifiedHTLC.script(onchainLockup).pkScript,
        );
    });

    it("is not a template every wallet requires, though an Executor default", () => {
        expect(Object.values(DEFAULT_TEMPLATE_IDS)).not.toContain(UNIFIED_CLAIM_TEMPLATE_ID);
    });
});

// an Executor that runs an emulator too, whose key the template leaves out
const executor: ExecutorInfo = {
    version: "v0.0.7",
    network: "regtest",
    ...keys,
    emulatorPubkey: hex.encode(compressed(7)),
    sealingPubkey: hex.encode(compressed(8)),
};

describe("unifiedClaimDelegation", () => {
    afterEach(() => vi.restoreAllMocks());

    it("builds the golden delegation for a fixed seal", () => {
        // the seal's entropy: a 32-byte ephemeral key, then the nonce
        vi.spyOn(crypto, "getRandomValues").mockImplementation((array) => {
            const bytes = array as Uint8Array;
            bytes.fill(bytes.length === 32 ? 0x33 : 0x44);
            return array;
        });
        expect(unifiedClaimDelegation(lockup, preimage, executor)).toEqual({
            templateId: UNIFIED_CLAIM_TEMPLATE_ID,
            variables: {
                sender: "021b84c5567b126440995d3ed5aaba0565d71e1834604819ff9c17f5e9d5dd078f",
                receiver: "024d4b6cd1361032ca9bd2aeb9d900aa4d45d9ead80ac9423374c451a7254d0766",
                preimage:
                    "023c72addb4fdf09af94f0c94d7fe92a386a7e70cf8a1d85916386bb2535c7b1b1" +
                    "444444444444444444444444" +
                    "61ed05d06aee88035cd5f32037ca69aad3b860224ac8bd5b1622ae98297f2e385fc71d8a97bc61bd80b9f210900157aa",
                refund_locktime: "00d2496b",
                claim_delay: "020040",
                joint_refund_delay: "020040",
                solo_refund_delay: "040040",
                receiver_program:
                    "62c0a046dacce86ddd0343c6d3c7c79c2208ba0d9c9cf24a6d046d21d21f90f7",
                sender_program: "462779ad4aad39514614751a71085f2f10e1c7a593e4e030efb5b8721ce55b0b",
                min_claim_sat: "708e01",
                claim_fee_cap_sat: "",
                asset_txid: "00".repeat(32),
                asset_gidx: "",
                min_asset_amount: "",
            },
            script: "5120da807bf409b41523332f4266a84684d31c9f1dbfa73c027e0f7f68b3321c445b",
        });
    });

    it("seals the preimage to the Executor, under the claim template alone", () => {
        const { variables } = unifiedClaimDelegation(lockup, preimage, executor);
        const sealed = hex.decode(variables.preimage);
        expect(open(secret(8), sealed, UNIFIED_CLAIM_TEMPLATE_ID)).toEqual(preimage);
        expect(() => open(secret(8), sealed, DEFAULT_TEMPLATE_IDS.renewal)).toThrow(
            /^ecies: decrypt:/,
        );
    });

    it.each([
        {
            name: "an Executor without a sealing key",
            info: { ...executor, sealingPubkey: undefined },
            error: "no sealing key",
        },
        { name: "another preimage", preimage: secret(10), error: "does not hash" },
        {
            name: "an Executor on another operator key",
            info: { ...executor, operatorPubkey: hex.encode(compressed(10)) },
            error: "another operator key",
        },
        {
            name: "an asset lockup",
            lockup: { ...lockup, asset: { txid: secret(11), groupIndex: 0, amount: 1n } },
            error: "v1 and v2 do not support asset lockups",
        },
    ])("refuses $name", (refused) => {
        const build = () =>
            unifiedClaimDelegation(
                refused.lockup ?? lockup,
                refused.preimage ?? preimage,
                refused.info ?? executor,
            );
        expect(build).toThrow(UnifiedClaimDelegationError);
        expect(build).toThrow(refused.error);
    });

    it("claims a Bitcoin-rail lockup with the onchain template, sealed to it alone", () => {
        const delegation = unifiedClaimDelegation(onchainLockup, preimage, executor);
        expect(delegation.templateId).toBe(UNIFIED_ONCHAIN_CLAIM_TEMPLATE_ID);
        expect(delegation.script).toBe(hex.encode(UnifiedHTLC.script(onchainLockup).pkScript));
        const sealed = hex.decode(delegation.variables.preimage);
        expect(open(secret(8), sealed, UNIFIED_ONCHAIN_CLAIM_TEMPLATE_ID)).toEqual(preimage);
        expect(() => open(secret(8), sealed, UNIFIED_CLAIM_TEMPLATE_ID)).toThrow(
            /^ecies: decrypt:/,
        );
        const asset = { txid: secret(11), groupIndex: 0, amount: 1n };
        expect(() =>
            unifiedClaimDelegation({ ...onchainLockup, asset }, preimage, executor),
        ).toThrow("no asset on the Bitcoin rail");
    });

    it.each([
        ["P2WPKH", "0014" + "12".repeat(20), ""],
        ["P2WSH", "0020" + "ab".repeat(32), ""],
        ["P2TR", "5120" + hex.encode(xOnly(5)), "01"],
        ["P2SH", "a914" + "12".repeat(20) + "87", "81"],
        ["P2PKH", "76a914" + "12".repeat(20) + "88ac", "81"],
    ])("seals a Bitcoin v2 claim to the exact %s output", (_, script, version) => {
        const payoutPkScript = hex.decode(script);
        const receiverScript = version === "81" ? sha256(payoutPkScript) : payoutPkScript.slice(2);
        const terms = { ...onchainLockup, payoutPkScript, receiverScript };
        const claim = unifiedClaimDelegation(terms, preimage, executor);
        expect(claim.templateId).toBe(UNIFIED_ONCHAIN_CLAIM_V2_TEMPLATE_ID);
        expect(claim.script).toBe(hex.encode(UnifiedHTLC.script(terms).pkScript));
        expect(claim.variables).toMatchObject({
            receiver_program: hex.encode(receiverScript),
            receiver_version: version,
            receiver_script: script,
        });
        const sealed = hex.decode(claim.variables.preimage);
        expect(open(secret(8), sealed, claim.templateId)).toEqual(preimage);
        expect(() => open(secret(8), sealed, UNIFIED_ONCHAIN_CLAIM_TEMPLATE_ID)).toThrow(
            /^ecies: decrypt:/,
        );
    });

    it.each([
        [{ receiverScript: secret(12) }, "receiver program"],
        [{ claimFeeCapSat: 0n }, "positive fee"],
        [{ asset: { txid: secret(11), groupIndex: 0, amount: 1n } }, "no asset"],
    ] as const)("refuses incompatible v2 terms %o", (overrides, reason) => {
        const payoutPkScript = hex.decode("0020" + hex.encode(onchainLockup.receiverScript));
        const terms = { ...onchainLockup, payoutPkScript, ...overrides };
        expect(() => unifiedClaimDelegation(terms, preimage, executor)).toThrow(reason);
    });

    it("reads the Executor's operator key in either case", () => {
        const info = { ...executor, operatorPubkey: executor.operatorPubkey.toUpperCase() };
        expect(() => unifiedClaimDelegation(lockup, preimage, info)).not.toThrow();
    });

    it("accepts only an active claim delegation watching the lockup", () => {
        const { script } = unifiedClaimDelegation(lockup, preimage, executor);
        const watching = (
            watched: string,
            status = "active",
            templateId = UNIFIED_CLAIM_TEMPLATE_ID,
        ) => ({ id: 1, status, templateId, inputs: [{ script: watched }] }) as ExecutorDelegation;
        expect(() => assertClaimDelegation(watching(script), script)).not.toThrow();
        expect(() => assertClaimDelegation(watching(`5120${"00".repeat(32)}`), script)).toThrow(
            UnifiedClaimDelegationError,
        );
        expect(() => assertClaimDelegation(watching(script, "expired"), script)).toThrow(
            "delegation 1 is expired",
        );
        expect(() =>
            assertClaimDelegation(watching(script, "active", DEFAULT_TEMPLATE_IDS.renewal), script),
        ).toThrow("not the claim");
        const onchain = watching(script, "active", UNIFIED_ONCHAIN_CLAIM_TEMPLATE_ID);
        expect(() => assertClaimDelegation(onchain, script)).toThrow("not the claim");
        expect(() =>
            assertClaimDelegation(onchain, script, UNIFIED_ONCHAIN_CLAIM_TEMPLATE_ID),
        ).not.toThrow();
    });
});
