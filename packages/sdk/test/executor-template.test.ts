import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";
import { hash160, sha256 } from "@scure/btc-signer/utils.js";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
    arkade,
    asset as assetExt,
    assertClaimDelegation,
    DELEGATED_BOARDING_ARTIFACT,
    DELEGATED_BOARDING_PROGRAM,
    networks,
    Transaction,
    UNIFIED_CLAIM_LEGACY_TEMPLATE_ID,
    UNIFIED_CLAIM_TEMPLATE_ID,
    UNIFIED_ONCHAIN_CLAIM_LEGACY_TEMPLATE_ID,
    UNIFIED_ONCHAIN_CLAIM_TEMPLATE_ID,
    UnifiedClaimDelegationError,
    unifiedClaimDelegation,
    unifiedClaimLegacyDelegation,
    UnifiedHTLC,
    UnifiedHTLCLegacy,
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
const p2tr = (byte: number) => Uint8Array.of(0x51, 0x20, ...xOnly(byte));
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
    senderScript: p2tr(4),
    receiverScript: p2tr(5),
    minClaimSat: 102_000n,
    claimFeeCapSat: 0n,
} satisfies UnifiedHTLC.Options;

const legacyLockup = {
    ...lockup,
    senderScript: xOnly(4),
    receiverScript: xOnly(5),
} satisfies UnifiedHTLCLegacy.Options;

const args = UnifiedHTLC.args(lockup);
const variables = {
    sender: compressed(1),
    receiver: compressed(2),
    preimage,
    refund_locktime: args.refundLocktime,
    claim_delay: args.claimDelay,
    joint_refund_delay: args.jointRefundDelay,
    solo_refund_delay: args.soloRefundDelay,
    receiver_version: args["receiverScript.version"],
    receiver_program: args["receiverScript.program"],
    sender_version: args["senderScript.version"],
    sender_program: args["senderScript.program"],
    min_claim_sat: args.minClaimSat,
    claim_fee_cap_sat: args.claimFeeCapSat,
    asset_txid: new Uint8Array(32),
    asset_gidx: 0,
    min_asset_amount: 0n,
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
            receiver_script: onchainLockup.receiverScript,
            claim_delay: onchainArgs.claimDelay,
            solo_refund_delay: onchainArgs.soloRefundDelay,
            min_claim_sat: onchainArgs.minClaimSat,
            claim_fee_cap_sat: onchainArgs.claimFeeCapSat,
        };
        expect(instantiate(onchain, onchain.inputs[0].contract, values, keys).pkScript).toEqual(
            UnifiedHTLC.script(onchainLockup).pkScript,
        );
    });

    it("is not a template every wallet requires", () => {
        expect(Object.values(DEFAULT_TEMPLATE_IDS)).not.toContain(UNIFIED_CLAIM_TEMPLATE_ID);
    });

    describe("locking guard execution (@arkade-os/vm)", () => {
        let executeVm: (req: {
            script: string;
            tx: string;
            inputIndex: number;
            prevouts: { amount: bigint; script: string }[];
            assetPacket?: string;
        }) => Promise<{ stack: string[]; error?: string; valid: boolean }>;

        beforeAll(async () => {
            const vmUrl = new URL("../../vm/dist/index.js", import.meta.url).href;
            executeVm = ((await import(vmUrl)) as { execute: typeof executeVm }).execute;
        });

        const compileExpr = (locking: string, bind: Record<string, arkade.ArkadeParamValue>) => {
            const expr = /\$\((.+)\)/.exec(locking)![1];
            const tokens = expr.split(/\s+/).map((tok) => {
                const v = /^<(\w+)>$/.exec(tok);
                if (v) return `$${v[1]}`;
                const num = /^OP_(\d+)$/.exec(tok);
                if (num) return Number(num[1]);
                return tok.replace(/^OP_/, "");
            });
            return hex.encode(arkade.resolveAsm(tokens, bind));
        };

        it("accepts single-asset carrier VTXOs and rejects 2-asset tagalong griefing or short amounts", async () => {
            const assetA = assetExt.AssetId.create("11".repeat(32), 0);
            const assetB = assetExt.AssetId.create("22".repeat(32), 0);
            const largeAmt = 1_000_000_000_000_000_123n;
            const bind = {
                ...variables,
                min_claim_sat: 0n,
                asset_txid: Uint8Array.from(assetA.txid).reverse(),
                asset_gidx: 0,
                min_asset_amount: largeAmt,
            };
            const script = compileExpr(doc.outputs[0].locking as string, bind);
            const tx = new Transaction({ version: 2 });
            tx.addInput({ txid: secret(1), index: 0 });
            const rawTx = hex.encode(tx.toBytes(true, false));
            const prevouts = [{ amount: 330n, script: hex.encode(p2tr(9)) }];

            const okPacket = hex.encode(
                assetExt.Packet.create([
                    assetExt.AssetGroup.create(
                        assetA,
                        null,
                        [assetExt.AssetInput.create(0, largeAmt)],
                        [assetExt.AssetOutput.create(0, largeAmt)],
                        [],
                    ),
                ]).serialize(),
            );
            const ok = await executeVm({
                script,
                tx: rawTx,
                inputIndex: 0,
                prevouts,
                assetPacket: okPacket,
            });
            expect(ok.error).toBeUndefined();
            expect(ok.stack).toEqual([hex.encode(variables.receiver_program as Uint8Array)]);

            // Tagalong 2nd asset rejected locally by Executor guard (OP_INSPECTINASSETCOUNT < 2).
            const tagalongPacket = hex.encode(
                assetExt.Packet.create([
                    assetExt.AssetGroup.create(
                        assetA,
                        null,
                        [assetExt.AssetInput.create(0, largeAmt)],
                        [assetExt.AssetOutput.create(0, largeAmt)],
                        [],
                    ),
                    assetExt.AssetGroup.create(
                        assetB,
                        null,
                        [assetExt.AssetInput.create(0, 1n)],
                        [assetExt.AssetOutput.create(0, 1n)],
                        [],
                    ),
                ]).serialize(),
            );
            const griefed = await executeVm({
                script,
                tx: rawTx,
                inputIndex: 0,
                prevouts,
                assetPacket: tagalongPacket,
            });
            expect(griefed.error).toBeDefined();

            // 1 unit short on asset rejected.
            const shortPacket = hex.encode(
                assetExt.Packet.create([
                    assetExt.AssetGroup.create(
                        assetA,
                        null,
                        [assetExt.AssetInput.create(0, largeAmt - 1n)],
                        [assetExt.AssetOutput.create(0, largeAmt - 1n)],
                        [],
                    ),
                ]).serialize(),
            );
            const short = await executeVm({
                script,
                tx: rawTx,
                inputIndex: 0,
                prevouts,
                assetPacket: shortPacket,
            });
            expect(short.error).toBeDefined();
        });

        it("evaluates the onchain template locking script for non-Taproot destinations", async () => {
            const onchain = unifiedOnchainClaim as Template;
            const receiverScript = hex.decode("76a914" + "ab".repeat(20) + "88ac");
            const bind = {
                ...variables,
                receiver_script: receiverScript,
                min_claim_sat: 99_000n,
                claim_fee_cap_sat: 1_000n,
                min_asset_amount: 0n,
            };
            const script = compileExpr(onchain.outputs[0].locking as string, bind);
            const tx = new Transaction({ version: 2 });
            tx.addInput({ txid: secret(2), index: 0 });
            const rawTx = hex.encode(tx.toBytes(true, false));

            const ok = await executeVm({
                script,
                tx: rawTx,
                inputIndex: 0,
                prevouts: [{ amount: 100_000n, script: hex.encode(p2tr(9)) }],
            });
            expect(ok.error).toBeUndefined();
            expect(ok.stack).toEqual([hex.encode(receiverScript)]);

            const under = await executeVm({
                script,
                tx: rawTx,
                inputIndex: 0,
                prevouts: [{ amount: 99_999n, script: hex.encode(p2tr(9)) }],
            });
            expect(under.error).toBeDefined();
        });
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

    it("preserves the golden legacy delegation for a fixed seal", () => {
        vi.spyOn(crypto, "getRandomValues").mockImplementation((array) => {
            const bytes = array as Uint8Array;
            bytes.fill(bytes.length === 32 ? 0x33 : 0x44);
            return array;
        });
        expect(unifiedClaimLegacyDelegation(legacyLockup, preimage, executor)).toEqual({
            templateId: UNIFIED_CLAIM_LEGACY_TEMPLATE_ID,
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
        const onchainLegacy = unifiedClaimLegacyDelegation(
            {
                ...legacyLockup,
                rail: "bitcoin",
                claimDelay: seconds(2048n),
                soloRefundDelay: seconds(1024n),
                minExitDelay: seconds(1024n),
                minClaimSat: 99_000n,
                claimFeeCapSat: 1_000n,
            },
            preimage,
            executor,
        );
        expect(onchainLegacy.templateId).toBe(UNIFIED_ONCHAIN_CLAIM_LEGACY_TEMPLATE_ID);
    });

    it("seals canonical Arkade BTC and high-precision uint64 asset lockups", () => {
        const btcClaim = unifiedClaimDelegation(lockup, preimage, executor);
        expect(btcClaim.templateId).toBe(UNIFIED_CLAIM_TEMPLATE_ID);
        expect(btcClaim.script).toBe(hex.encode(UnifiedHTLC.script(lockup).pkScript));
        expect(
            open(secret(8), hex.decode(btcClaim.variables.preimage), UNIFIED_CLAIM_TEMPLATE_ID),
        ).toEqual(preimage);
        expect(() =>
            open(secret(8), hex.decode(btcClaim.variables.preimage), DEFAULT_TEMPLATE_IDS.renewal),
        ).toThrow(/^ecies: decrypt:/);

        // 18-decimal asset amount above Number.MAX_SAFE_INTEGER with minClaimSat = 0n.
        const largeAssetAmount = 1_000_000_000_000_000_123n;
        const assetTerms = {
            ...lockup,
            minClaimSat: 0n,
            asset: { txid: secret(11), groupIndex: 3, amount: largeAssetAmount },
        } satisfies UnifiedHTLC.Options;
        const assetClaim = unifiedClaimDelegation(assetTerms, preimage, executor);
        expect(assetClaim.script).toBe(hex.encode(UnifiedHTLC.script(assetTerms).pkScript));
        expect(assetClaim.variables.min_claim_sat).toBe("");
        expect(assetClaim.variables.min_asset_amount).toBe("7b0064a7b3b6e00d");
    });

    it.each([
        ["P2TR", "5120" + hex.encode(xOnly(5)), "01"],
        ["P2WPKH", "0014" + "12".repeat(20), ""],
        ["P2WSH", "0020" + "ab".repeat(32), ""],
        ["P2SH", "a914" + "12".repeat(20) + "87", "81"],
        ["P2PKH", "76a914" + "12".repeat(20) + "88ac", "81"],
    ])("seals a Bitcoin-rail claim to %s with a non-Taproot sender refund", (_, scriptHex, ver) => {
        const receiverScript = hex.decode(scriptHex);
        const senderScript = hex.decode("0014" + "cd".repeat(20));
        const terms = { ...onchainLockup, receiverScript, senderScript };
        const delegation = unifiedClaimDelegation(terms, preimage, executor);
        expect(delegation.templateId).toBe(UNIFIED_ONCHAIN_CLAIM_TEMPLATE_ID);
        expect(delegation.script).toBe(hex.encode(UnifiedHTLC.script(terms).pkScript));
        const expectedProgram = ver === "81" ? sha256(receiverScript) : receiverScript.slice(2);
        expect(delegation.variables).toMatchObject({
            receiver_version: ver,
            receiver_program: hex.encode(expectedProgram),
            receiver_script: scriptHex,
            sender_version: "",
            sender_program: "cd".repeat(20),
        });
        const sealed = hex.decode(delegation.variables.preimage);
        expect(open(secret(8), sealed, UNIFIED_ONCHAIN_CLAIM_TEMPLATE_ID)).toEqual(preimage);
        expect(() => open(secret(8), sealed, UNIFIED_CLAIM_TEMPLATE_ID)).toThrow(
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
            name: "a zero-amount asset lockup",
            lockup: { ...lockup, asset: { txid: secret(11), groupIndex: 0, amount: 0n } },
            error: "positive uint64",
        },
        {
            name: "a Bitcoin asset lockup",
            lockup: { ...onchainLockup, asset: { txid: secret(11), groupIndex: 0, amount: 1n } },
            error: "no asset on the Bitcoin rail",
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
        expect(() => assertClaimDelegation(watching(script, "ended"), script)).toThrow("is ended");
        expect(() =>
            assertClaimDelegation(watching(script, "active", DEFAULT_TEMPLATE_IDS.renewal), script),
        ).toThrow("not the claim");
        expect(() => assertClaimDelegation(watching("5120"), script)).toThrow("watches 5120");
        const onchain = watching(script, "active", UNIFIED_ONCHAIN_CLAIM_TEMPLATE_ID);
        expect(() =>
            assertClaimDelegation(onchain, script, UNIFIED_ONCHAIN_CLAIM_TEMPLATE_ID),
        ).not.toThrow();
    });
});
