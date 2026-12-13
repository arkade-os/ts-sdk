import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { hex } from "@scure/base";
import type { CompilerArtifact } from "../src/compiler";
import { bindTemplate, buildTemplate } from "../src/arkade/template/build";
import { type CompiledTemplate, compileTemplate } from "../src/arkade/template/compile";
import { decodeTemplate } from "../src/arkade/template/document";
import {
    type TemplateKeys,
    TemplateError,
    type TemplateSource,
} from "../src/arkade/template/types";
import { readPsbtMaps } from "../src/utils/transaction";
import { vmIt } from "./helpers/vm";

interface Vector {
    name: string;
    template?: object;
    template_text?: string;
    artifacts: Record<string, object>;
    bindings: {
        keys: { server: string; emulator?: string; cosigner?: string };
        variables: Record<string, string>;
    };
    request: {
        decryption: Record<string, string> | null;
        sources: {
            tx_hex: string;
            txid: string;
            vout: number;
            amount: string;
            assets: { id: string; amount: string }[];
            expiry: string;
            created_at: string;
            confirmations: number;
            swept: boolean;
        }[];
        fee: {
            dust: string;
            onchain_sat_per_vbyte?: string;
            intent: Record<
                "offchain_input" | "onchain_input" | "offchain_output" | "onchain_output",
                string
            >;
        };
    };
    expected: {
        error?: { stage: string; code: string };
        template_id?: string;
        spend_id?: string;
        canonical_hex?: string;
        unsigned_tx_hex?: string;
        psbt_hex?: string;
        fee?: string;
        extension?: number;
    };
}

const dir = new URL("./fixtures/template-v1/vectors/", import.meta.url);
const files = readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .sort();
const vectors: Vector[] = files.map((file) => JSON.parse(readFileSync(new URL(file, dir), "utf8")));
const document = (v: Vector) => (v.template_text ?? v.template) as string | object;

/**
 * Each SDK outcome that differs from the vector's own: the SDK reads a trigger in the spec's form
 * only, builds a leaf a party signs when there is no delegation, and takes sealed values as
 * plaintext. Later tiers reuse it.
 */
export const OUTCOME: Record<string, string> = {
    "supplied-taptree": "decode/invalid_template",
    "reject-trigger-capture-variable": "decode/invalid_template",
    "reject-trigger-context": "decode/invalid_template",
    "reject-trigger-source": "decode/invalid_template",
    "reject-trigger-unfixed": "decode/invalid_template",
    "reject-example-boarding-forfeit": "ok",
    "reject-plain-uninjected-signature": "ok",
    "reject-example-burnable-burn": "bind/invalid_variables",
    "reject-example-vhtlc-non-interactive-refund": "bind/invalid_variables",
    "reject-example-vhtlc-refund-without-receiver": "bind/invalid_variables",
    "reject-example-vhtlc-refund": "bind/invalid_variables",
    "reject-example-vhtlc-unilateral-refund-without-receiver": "bind/invalid_variables",
    "reject-example-vhtlc-unilateral-refund": "bind/invalid_variables",
    "reject-example-vtxo-exit": "bind/invalid_variables",
    "reject-example-vtxo-forfeit": "bind/invalid_variables",
    "reject-sealed-plaintext": "bind/invalid_variables",
};

/** The SDK's reason for each vector refused at compile or bind. */
const REASON: Record<string, RegExp> = {
    "reject-artifact-identity": /artifact e3c0fa05[0-9a-f]+ not provided/,
    "reject-example-boarding-exit":
        /argument "renewalProgram" names no output built from a contract/,
    "reject-example-burnable-exit": /argument "tokenProgram" names no output built from a contract/,
    "reject-example-burnable-forfeit":
        /argument "tokenProgram" names no output built from a contract/,
    "reject-example-vhtlc-claim": /needs signature "receiverSig", which nobody injects/,
    "reject-example-vhtlc-unilateral-claim": /needs signature "receiverSig", which nobody injects/,
    "reject-fees-virtual": /an offchain template has no fees/,
    "reject-missing-artifact": /artifact e3c0fa05[0-9a-f]+ not provided/,
    "reject-schedule-slot": /the schedule of input "funds" does not fit its slot/,
    "reject-sealed-undeclared": /sealed "nope" is not a declared variable/,
    "reject-sealed-unhashed": /sealed "receiver_program" must be hashed in a contract argument/,
    "reject-splice-int": /spliced variable "refund_locktime" is not bytes/,
    "reject-unknown-function": /unknown function "missing"/,
    "reject-example-burnable-burn": /missing "holder"/,
    "reject-example-vhtlc-non-interactive-refund": /missing "preimage_hash"/,
    "reject-example-vhtlc-refund-without-receiver": /missing "preimage_hash"/,
    "reject-example-vhtlc-refund": /missing "preimage_hash"/,
    "reject-example-vhtlc-unilateral-refund-without-receiver": /9 values for 10 variables/,
    "reject-example-vhtlc-unilateral-refund": /9 values for 10 variables/,
    "reject-example-vtxo-exit": /4 values for 5 variables/,
    "reject-example-vtxo-forfeit": /4 values for 5 variables/,
    "reject-missing-service-key": /missing batch cosigner key/,
    "reject-missing-variable": /3 values for 4 variables/,
    "reject-sealed-plaintext": /variable "preimage": bytes32 must be 32 bytes/,
};

const outcome = (v: Vector) =>
    OUTCOME[v.name] ??
    (v.expected.error ? `${v.expected.error.stage}/${v.expected.error.code}` : "ok");

/** The ids the pinned Executor computes where the spec's `unmatched` default differs. */
const EXECUTOR_IDS: Record<string, { template_id: string; spend_id: string }> = {
    "splice-locking": {
        template_id: "640f8d73f89c908eba7caac2f37dcf12d6ca77c1c6c8516b5192ea0e43f2f473",
        spend_id: "d19d6e9b91cfb20c152c92208c58536fa44f99a59a4c658cb5197205842a86d2",
    },
    "supplied-taptree-undelegated": {
        template_id: "49b5c6bedb5ef98a3318a81f3b780cfce3d56ef508aedf3590fbdc164d8fabb8",
        spend_id: "49b5c6bedb5ef98a3318a81f3b780cfce3d56ef508aedf3590fbdc164d8fabb8",
    },
    "vhtlc-claim": {
        template_id: "ab2e111737c4437618e5f22883dee3128262d0047caaba54f02205892a7e2db0",
        spend_id: "88c4b814ac46bd3256b57c042b0d7ed04e3f51cd0f8042e2bf30a2c0dab6217b",
    },
    "vhtlc-claim-plaintext": {
        template_id: "ab2e111737c4437618e5f22883dee3128262d0047caaba54f02205892a7e2db0",
        spend_id: "88c4b814ac46bd3256b57c042b0d7ed04e3f51cd0f8042e2bf30a2c0dab6217b",
    },
};

// Vectors whose tier no task has wired yet: those that run an expression or route assets. A vector
// may also be in the ids tier, its id checked now and its outcome later.
// Each later task removes the vectors it wires; the last one deletes the set.
const LATER = new Set([
    "counter",
    "reject-example-vtxo-renew-unrouted-asset",
    "renew-assets",
    "renew-fee",
    "renew-immediate",
    "renew-undelegated",
]);

const decodeTier = vectors.filter((v) => outcome(v).startsWith("decode/"));
const compileTier = vectors.filter((v) => outcome(v).startsWith("compile/"));
const bindTier = vectors.filter((v) => outcome(v).startsWith("bind/"));
const idsTier = vectors.filter((v) => v.expected.template_id && v.name !== "supplied-taptree");
const buildable = vectors.filter((v) => /^build\/|^ok$/.test(outcome(v)) && !LATER.has(v.name));
/** Vectors that run an expression in the VM; a static check refuses reject-splice-non-minimal first. */
const VM_VECTORS = new Set([
    "example-vhtlc-non-interactive-claim",
    "reject-splice-terms",
    "splice-locking",
    "supplied-taptree-undelegated",
    "vhtlc-claim-plaintext",
    "vhtlc-claim",
]);
const buildTier = buildable.filter((v) => !VM_VECTORS.has(v.name));
const vmTier = buildable.filter((v) => VM_VECTORS.has(v.name));

describe("decode", () => {
    it.each(decodeTier.map((v) => [v.name, v] as const))("%s", (_, v) => {
        const [stage, code] = outcome(v).split("/");
        const run = () => decodeTemplate(document(v));
        expect(run).toThrow(TemplateError);
        expect(run).toThrow(expect.objectContaining({ stage, code }));
    });
});

describe("ids", () => {
    it.each(idsTier.map((v) => [v.name, v] as const))("%s", (_, v) => {
        const decoded = decodeTemplate(document(v));
        const ids = EXECUTOR_IDS[v.name];
        if (!ids) {
            expect(decoded.canonical).toBe(
                new TextDecoder().decode(hex.decode(v.expected.canonical_hex!)),
            );
        }
        expect(decoded.id).toBe(ids?.template_id ?? v.expected.template_id);
        expect(decoded.spendId).toBe(ids?.spend_id ?? v.expected.spend_id);
    });
});

const compile = (v: Vector) =>
    compileTemplate(decodeTemplate(document(v)), Object.values(v.artifacts) as CompilerArtifact[], {
        singleOperatorKey: true,
    });

describe("compile", () => {
    it.each(compileTier.map((v) => [v.name, v] as const))("%s", (_, v) => {
        const [stage, code] = outcome(v).split("/");
        expect(() => compile(v)).toThrow(TemplateError);
        expect(() => compile(v)).toThrow(expect.objectContaining({ stage, code }));
        expect(REASON[v.name]).toBeDefined();
        expect(() => compile(v)).toThrow(REASON[v.name]);
    });

    const later = vectors.filter((v) => /^(bind|build)\/|^ok$/.test(outcome(v)));
    it.each(later.map((v) => [v.name, v] as const))("%s compiles", (_, v) => {
        expect(() => compile(v)).not.toThrow();
    });
});

const keysOf = (v: Vector): TemplateKeys => {
    const { server, emulator, cosigner } = v.bindings.keys;
    return {
        server: hex.decode(server),
        ...(emulator && { emulator: hex.decode(emulator) }),
        ...(cosigner && { cosigner: hex.decode(cosigner) }),
    };
};

/** Each value hex-decoded, a sealed one through the vector's decryption stub. */
const variablesOf = (v: Vector, t: CompiledTemplate): Record<string, Uint8Array> =>
    Object.fromEntries(
        Object.entries(v.bindings.variables).map(([name, value]) => [
            name,
            hex.decode(t.sealed.has(name) ? (v.request.decryption?.[value] ?? value) : value),
        ]),
    );

const bind = (v: Vector) => {
    const compiled = compile(v);
    return bindTemplate(compiled, keysOf(v), variablesOf(v, compiled));
};

describe("bind", () => {
    it.each(bindTier.map((v) => [v.name, v] as const))("%s", (_, v) => {
        const [stage, code] = outcome(v).split("/");
        expect(() => bind(v)).toThrow(TemplateError);
        expect(() => bind(v)).toThrow(expect.objectContaining({ stage, code }));
        expect(REASON[v.name]).toBeDefined();
        expect(() => bind(v)).toThrow(REASON[v.name]);
    });

    const later = vectors.filter((v) => /^build\/|^ok$/.test(outcome(v)));
    it.each(later.map((v) => [v.name, v] as const))("%s binds", (_, v) => {
        expect(() => bind(v)).not.toThrow();
    });
});

const ZERO_TIME = "0001-01-01T00:00:00Z";
const unix = (time: string) => (time === ZERO_TIME ? undefined : Date.parse(time) / 1000);

const sourcesOf = (v: Vector): TemplateSource[] =>
    v.request.sources.map((s) => ({
        txid: s.txid,
        vout: s.vout,
        tx: s.tx_hex,
        amount: BigInt(s.amount),
        assets: s.assets.map((a) => ({ id: a.id, amount: BigInt(a.amount) })),
        expiry: unix(s.expiry),
        createdAt: unix(s.created_at),
        confirms: s.confirmations,
        swept: s.swept,
    }));

const feeOf = ({ request: { fee } }: Vector) => ({
    dust: BigInt(fee.dust),
    intent: Object.fromEntries(
        [
            ["offchainInput", fee.intent.offchain_input],
            ["onchainInput", fee.intent.onchain_input],
            ["offchainOutput", fee.intent.offchain_output],
            ["onchainOutput", fee.intent.onchain_output],
        ].filter(([, program]) => program !== ""),
    ),
    ...(fee.onchain_sat_per_vbyte && { onchainFeeRate: Number(fee.onchain_sat_per_vbyte) }),
});

const build = (v: Vector) =>
    buildTemplate({
        document: document(v),
        artifacts: Object.values(v.artifacts) as CompilerArtifact[],
        keys: keysOf(v),
        variables: variablesOf(v, compile(v)),
        sources: sourcesOf(v),
        fee: feeOf(v),
        singleOperatorKey: true,
    });

/** Each PSBT map, key to value in hex. */
const psbtMaps = (psbt: Uint8Array) =>
    readPsbtMaps(psbt).map((map) =>
        Object.fromEntries(map.map(({ key, value }) => [hex.encode(key), hex.encode(value)])),
    );

/** Vectors that refuse a leaf a party signs, which the SDK builds: they hold no transaction. */
const BUILD_ONLY = new Set([
    "reject-example-boarding-forfeit",
    "reject-plain-uninjected-signature",
]);

/** The SDK's reason for each vector refused at build; a plain Error counts as build/internal. */
const BUILD_REASON: Record<string, RegExp> = {
    "reject-duplicate-source": /source 1 repeats an outpoint/,
    "reject-fee-cap": /fee 12900 exceeds the cap 1000/,
    "reject-fee-program": /Unexpected token/,
    "reject-missing-fee": /no on-chain fee estimate/,
    "reject-source-index": /source 0 is not the output of its transaction/,
    "reject-source-txid": /source 0 is not the output of its transaction/,
    "reject-source-value": /source 0 is not the output of its transaction/,
    "reject-splice-non-minimal": /expression: non-minimal push/,
    "reject-splice-terms": /expression: OP_VERIFY failed/,
};

async function checkBuild(v: Vector) {
    if (outcome(v) !== "ok") {
        const error = await build(v).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(Error);
        const got =
            error instanceof TemplateError ? `${error.stage}/${error.code}` : "build/internal";
        expect(got).toBe(outcome(v));
        expect(BUILD_REASON[v.name]).toBeDefined();
        expect((error as Error).message).toMatch(BUILD_REASON[v.name]);
        return;
    }
    const built = await build(v);
    if (BUILD_ONLY.has(v.name)) return;
    expect(hex.encode(built.tx.unsignedTx)).toBe(v.expected.unsigned_tx_hex);
    expect(psbtMaps(built.tx.toPSBT())).toEqual(
        psbtMaps(hex.decode(v.expected.psbt_hex as string)),
    );
    expect(built.fee).toBe(BigInt(v.expected.fee as string));
    expect(built.extension).toBe(v.expected.extension);
}

describe("build", () => {
    it.each(buildTier.map((v) => [v.name, v] as const))("%s", (_, v) => checkBuild(v));
});

describe("build with the VM", () => {
    for (const v of vmTier) vmIt(v.name, () => checkBuild(v));
});

describe("classification", () => {
    it("classifies every vector", () => {
        expect(vectors).toHaveLength(80);
        const names = new Set(vectors.map((v) => v.name));
        for (const name of LATER) expect(names.has(name), name).toBe(true);
        const ids = new Set(idsTier.map((v) => v.name));
        for (const v of vectors) {
            const failed = [decodeTier, compileTier, bindTier].some((tier) => tier.includes(v));
            const later = LATER.has(v.name);
            expect(failed && (later || ids.has(v.name)), v.name).toBe(false);
            expect(failed || later || buildable.includes(v), v.name).toBe(true);
        }
    });
});
