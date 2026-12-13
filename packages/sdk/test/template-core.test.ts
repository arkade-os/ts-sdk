import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hex, utf8 } from "@scure/base";
import { TAP_LEAF_VERSION } from "@scure/btc-signer/payment.js";
import { concatBytes } from "@scure/btc-signer/utils.js";
import {
    type CompilerArtifact,
    programFromArtifact,
    withLegacyOperatorLeaves,
} from "../src/arkade/artifact";
import { ArkadeProgramScript, type ArkadeParamValue, type Program } from "../src/arkade/program";
import { canonicalJson, parseJson, toJson } from "../src/arkade/template/json";
import {
    type Definition,
    flatFields,
    parseDefinition,
    readArtifact,
} from "../src/arkade/template/definition";
import { decodeTemplate } from "../src/arkade/template/document";
import { compileTemplate } from "../src/arkade/template/compile";
import { bindTemplate, buildTemplate } from "../src/arkade/template/build";
import { deriveContract } from "../src/arkade/template/contract";
import {
    assemble,
    checkExpression,
    checkScript,
    encodeInt,
    isContextFree,
    parseByteTemplate,
    readInt,
    templateNames,
    type Value,
} from "../src/arkade/template/expression";
import { advertisement } from "../src/arkade/template/packets";
import { TemplateError } from "../src/arkade/template/types";
import { optionalPeerError } from "../src/utils/optionalPeer";
import { vmIt } from "./helpers/vm";
import { artifactId, templateId } from "../src/template";
import { arkadeScriptHash, computeArkadeScriptPublicKey } from "../src/arkade/tweak";
import { TapTreeCoder, VtxoScript } from "../src/script/base";
import { Extension, type ExtensionPacket, UnknownPacket } from "../src/extension";
import {
    AssetGroup,
    AssetId,
    AssetInput,
    AssetOutput,
    AssetRef,
    Metadata,
    Packet,
} from "../src/extension/asset";
import { EmulatorPacket } from "../src/extension/emulator";
import { exitDelaySequence } from "../src/utils/timelock";
import { Transaction } from "../src/utils/transaction";
import { getArkPsbtFields, OperatorKeyTweak } from "../src/utils/unknownFields";
import { UnifiedHTLC } from "../src/script/contracts/unifiedHtlc";
import unifiedHtlc from "../src/script/contracts/unified-htlc.json";
import {
    DEFAULT_TEMPLATE_IDS,
    UNIFIED_CLAIM_TEMPLATE_ID,
    UNIFIED_ONCHAIN_CLAIM_TEMPLATE_ID,
    defaultContract,
    defaultTemplateId,
    defaultVariables,
} from "../src/script/executor/executorTemplate";
import boardDocument from "../src/script/executor/board.json";
import delegatedBoarding from "../src/script/executor/delegated_boarding.json";
import delegatedVtxo from "../src/script/executor/delegated_vtxo.json";
import emulatorDelegatedVtxo from "../src/script/executor/emulator/delegated_vtxo.json";
import emulatorRenewDocument from "../src/script/executor/emulator/renew.json";
import renewDocument from "../src/script/executor/renew.json";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("json", () => {
    it.each([
        ["a duplicate key", '{"a":1,"a":2}'],
        ["trailing data", "{} x"],
        ["a fraction", "1.5"],
        ["an exponent", "1e2"],
        ["negative zero", "-0"],
        ["a number beyond 2^53-1", "9007199254740992"],
        ["a lone surrogate escape", '"\\ud800"'],
        ["65 nested arrays", `${"[".repeat(65)}${"]".repeat(65)}`],
    ])("parseJson refuses %s", (_, text) => {
        expect(() => parseJson(text)).toThrow(Error);
    });

    it("parseJson accepts 64 nested arrays and the safe-integer bounds", () => {
        expect(() => parseJson(`${"[".repeat(64)}${"]".repeat(64)}`)).not.toThrow();
        expect(parseJson("[9007199254740991,-9007199254740991]")).toEqual([
            9007199254740991, -9007199254740991,
        ]);
    });

    it("parseJson keeps __proto__ and constructor as own keys", () => {
        const value = parseJson('{"__proto__":1,"constructor":2}') as Record<string, number>;
        expect(Object.getPrototypeOf(value)).toBeNull();
        expect(Object.keys(value)).toEqual(["__proto__", "constructor"]);
        expect(value.__proto__).toBe(1);
        expect(({} as Record<string, unknown>).constructor).toBe(Object);
        expect(Object.getPrototypeOf({})).toBe(Object.prototype);
    });

    it.each([
        ["undefined", { a: undefined }],
        ["NaN", [Number.NaN]],
        ["a fraction", [1.5]],
        ["2 ** 53", [2 ** 53]],
        ["a bigint", [1n]],
        ["a Date", [new Date()]],
        ["a class instance", { a: new (class A {})() }],
    ])("toJson refuses %s", (_, value) => {
        expect(() => toJson(value)).toThrow(Error);
    });

    it("toJson allows the nesting parseJson allows", () => {
        const nest = (n: number) => Array.from({ length: n }).reduce<unknown>((v) => [v], []);
        expect(() => toJson(nest(63))).not.toThrow();
        expect(() => toJson(nest(64))).toThrow(/nesting/);
    });

    it("toJson refuses a cycle", () => {
        const cycle: unknown[] = [];
        cycle.push(cycle);
        expect(() => toJson(cycle)).toThrow(/cyclic/);
    });

    it("canonicalJson sorts keys by UTF-16 code units", () => {
        expect(canonicalJson({ b: [1, "é"], a: { d: null, c: true } })).toBe(
            '{"a":{"c":true,"d":null},"b":[1,"é"]}',
        );
        expect(canonicalJson({ "😀": 1, é: 2 })).toBe('{"é":2,"😀":1}');
    });
});

describe("definition", () => {
    const base = () => ({
        contractName: "C",
        constructorInputs: [{ name: "owner", type: "pubkey" }],
        functions: [
            {
                name: "f",
                arkade: { inputs: [], asm: ["1"] },
                leaves: [
                    {
                        name: "l",
                        asm: ["<owner>", "OP_CHECKSIG"],
                        witness: [{ name: "sig", type: "signature", encoding: "schnorr-64" }],
                    },
                ],
            },
        ],
    });
    const parse = (mutate: (def: ReturnType<typeof base>) => void) => {
        const def = base();
        mutate(def);
        return () => parseDefinition(toJson(def), "decode");
    };
    const leaf = (def: ReturnType<typeof base>) => def.functions[0].leaves[0];

    it("accepts the base definition", () => {
        expect(parse(() => {})).not.toThrow();
    });

    it.each<[string, (def: ReturnType<typeof base>) => void]>([
        ["an unknown field", (d) => Object.assign(d, { extra: 1 })],
        ["a duplicate function", (d) => d.functions.push(structuredClone(d.functions[0]))],
        ["a duplicate leaf", (d) => d.functions[0].leaves.push(structuredClone(leaf(d)))],
        ["an unknown encoding", (d) => (leaf(d).witness[0].encoding = "hex")],
        ["OP_PUSHDATA1", (d) => leaf(d).asm.push("OP_PUSHDATA1")],
        ["OP_DATA_5", (d) => leaf(d).asm.push("OP_DATA_5")],
        ["a decimal above 2^53-1", (d) => leaf(d).asm.push("9007199254740992")],
        [
            "OPERATOR_EXIT_DELAY in a covenant",
            (d) => d.functions[0].arkade!.asm.push("<OPERATOR_EXIT_DELAY>"),
        ],
        [
            "EMULATOR_KEY of a function without covenant",
            (d) => {
                d.functions.push({
                    name: "g",
                    leaves: structuredClone(d.functions[0].leaves),
                } as never);
                leaf(d).asm.push("<EMULATOR_KEY:g>");
            },
        ],
        [
            "a TWEAK whose owner is not a pubkey",
            (d) => {
                d.constructorInputs.push({ name: "n", type: "int" });
                leaf(d).asm.push("<TWEAK:n:f>");
            },
        ],
        ["an unknown placeholder", (d) => leaf(d).asm.push("<nope>")],
        [
            "a constructor field named OPERATOR_EXIT_DELAY",
            (d) => d.constructorInputs.push({ name: "OPERATOR_EXIT_DELAY", type: "int" }),
        ],
        ["a child program in a leaf", (d) => leaf(d).asm.push("<CONTRACT:Child(a)>")],
    ])("refuses %s as invalid_artifact", (_, mutate) => {
        const run = parse(mutate);
        expect(run).toThrow(TemplateError);
        expect(run).toThrow(expect.objectContaining({ stage: "decode", code: "invalid_artifact" }));
    });

    it("accepts a child program in a covenant and the TWEAK of a pubkey", () => {
        expect(parse((d) => d.functions[0].arkade!.asm.push("<CONTRACT:Child(a)>"))).not.toThrow();
        expect(parse((d) => leaf(d).asm.push("<TWEAK:owner:f>", "<EMULATOR_KEY:f>"))).not.toThrow();
    });

    it("accepts a bytes32 witness item with raw encoding", () => {
        expect(
            parse((d) => leaf(d).witness.push({ name: "p", type: "bytes32", encoding: "raw" })),
        ).not.toThrow();
    });
});

describe("artifactId", () => {
    const bundled: [string, string][] = [
        [
            "../src/script/executor/delegated_vtxo.json",
            "5b5dbca392888e75dd9de2b026afc0eaaac4af5bbc1c7261b700626f2a828f1a",
        ],
        [
            "../src/script/executor/delegated_boarding.json",
            "05625281cbcda523124a69245c7b484be207b8fb889c0d5ceda6eac007f15261",
        ],
        [
            "../src/script/executor/emulator/delegated_vtxo.json",
            "faa3249b8a28e999963994e4020e832285351eb7ce3b4821bcb3b4498f5b8ef3",
        ],
        [
            "../src/script/executor/emulator/delegated_boarding.json",
            "e3c0fa053fbb529a252a1025e3453a41f01949f4e49d50de7dfe5d3510470ed3",
        ],
        [
            "../src/script/contracts/unified-htlc.json",
            "f132858ec8e3307b3eee8adef29a18ad32f38aac24df32012187bc1308685762",
        ],
    ];

    it.each(bundled)("%s hashes to the SDK's id, as text or object", (path, id) => {
        const text = read(path);
        expect(artifactId(text)).toBe(id);
        expect(artifactId(JSON.parse(text))).toBe(id);
    });

    it("ignores non-JSON values in an object artifact's metadata", () => {
        const artifact = JSON.parse(read(bundled[0][0]));
        const noisy = { ...artifact, compiler: { options: { x: 0.5, y: undefined } } };
        expect(artifactId(noisy)).toBe(bundled[0][1]);
    });

    it("hashes every vector artifact to its key", () => {
        const dir = new URL("./fixtures/template-v1/vectors/", import.meta.url);
        let checked = 0;
        for (const file of readdirSync(dir)) {
            if (file === "reject-artifact-identity.json") continue;
            const vector = JSON.parse(readFileSync(new URL(file, dir), "utf8"));
            for (const [id, artifact] of Object.entries(vector.artifacts ?? {})) {
                expect(readArtifact(artifact as never, "decode").id, file).toBe(id);
                checked++;
            }
        }
        expect(checked).toBeGreaterThan(0);
    });
});

describe("document", () => {
    const emulatorPubkey = "02".repeat(33);
    const bundled: [string, string][] = [
        ["../src/script/executor/renew.json", DEFAULT_TEMPLATE_IDS.renewal],
        ["../src/script/executor/board.json", DEFAULT_TEMPLATE_IDS.boarding],
        [
            "../src/script/executor/emulator/renew.json",
            defaultTemplateId("renewal", { emulatorPubkey }),
        ],
        [
            "../src/script/executor/emulator/board.json",
            defaultTemplateId("boarding", { emulatorPubkey }),
        ],
        ["../src/script/executor/unified_claim.json", UNIFIED_CLAIM_TEMPLATE_ID],
        ["../src/script/executor/unified_onchain_claim.json", UNIFIED_ONCHAIN_CLAIM_TEMPLATE_ID],
    ];

    it.each(bundled)("%s hashes to the SDK's id, as text or object", (path, id) => {
        const text = read(path);
        expect(templateId(text)).toBe(id);
        expect(templateId(JSON.parse(text))).toBe(id);
    });

    const slot = (extra: object = {}) => ({
        name: "a",
        contract: { definition: { artifact: "0".repeat(64) } },
        spend: { function: "f", leaf: "l" },
        ...extra,
    });
    const doc = (extra: object = {}) => ({
        format: "template/v1",
        type: "virtual",
        inputs: [slot()],
        outputs: [{ name: "o", value: { from: "a" }, locking: { from: "a" } }],
        ...extra,
    });
    const canonical = (extra: object = {}) => decodeTemplate(doc(extra)).canonical;
    const refused = (value: string | object, code = "invalid_template") => {
        expect(() => decodeTemplate(value)).toThrow(TemplateError);
        expect(() => decodeTemplate(value)).toThrow(
            expect.objectContaining({ stage: "decode", code }),
        );
    };

    it.each([
        [{ packets: {} }, '"packets":{}'],
        [{ packets: { unmatched: "drop" } }, '"packets":{}'],
        [{ packets: { unmatched: "reject" } }, '"packets":{"unmatched":"reject"}'],
    ])("normalizes %j", (extra, expected) => {
        expect(canonical(extra)).toContain(expected);
    });

    it("drops what equals its default or is empty", () => {
        expect(canonical()).not.toContain("packets");
        const text = canonical({
            variables: {},
            issues: [],
            burns: [],
            inputs: [
                slot({
                    type: "offchain",
                    contract: { definition: { artifact: "0".repeat(64) }, arguments: {} },
                    spend: { function: "f", leaf: "l", arguments: [], witness: {} },
                }),
            ],
            outputs: [
                {
                    name: "o",
                    type: "offchain",
                    value: { from: "a" },
                    locking: { from: "a" },
                    assets: [],
                },
            ],
            packets: { rules: [], advertise: [] },
        });
        expect(text).toBe(canonical({ packets: {} }));
        expect(text).not.toMatch(
            /variables|issues|burns|"type":"offchain"|arguments|witness|assets/,
        );
    });

    it("keeps a type other than the template's default", () => {
        expect(canonical({ type: "onchain", inputs: [slot({ type: "offchain" })] })).toContain(
            '"type":"offchain"',
        );
        expect(canonical({ type: "onchain", inputs: [slot({ type: "onchain" })] })).not.toContain(
            '"type":"onchain","contract"',
        );
    });

    it("drops tlv decode and immediate schedules, then an empty delegation", () => {
        const decoded = decodeTemplate(
            doc({ delegation: { schedule: { a: { immediate: true } }, trigger: {} } }),
        );
        expect(decoded.canonical).not.toContain("delegation");
        expect(decoded.id).toBe(decoded.spendId);
        const trigger = {
            a: { packet: 4, decode: "tlv", capture: { x: "tlv:1" }, expires_after_seconds: 60 },
        };
        const text = canonical({ variables: { x: "bytes" }, delegation: { trigger } });
        expect(text).not.toContain("decode");
        expect(text).toContain('"packet":4');
    });

    it("hashes the spend without delegation", () => {
        const decoded = decodeTemplate(
            doc({ delegation: { sealed: ["x"] }, variables: { x: "int" } }),
        );
        expect(decoded.id).not.toBe(decoded.spendId);
        expect(decoded.spendId).toBe(decodeTemplate(doc({ variables: { x: "int" } })).id);
    });

    it("keeps a one-draw list a list", () => {
        const outputs = [{ name: "o", value: [{ from: "a" }], locking: { from: "a" } }];
        expect(canonical({ outputs })).toContain('"value":[{"from":"a"}]');
    });

    it("keeps empty structs, inputs and constructorInputs of an inline definition", () => {
        const definition = {
            contractName: "C",
            constructorInputs: [],
            functions: [
                {
                    name: "f",
                    arkade: { inputs: [], asm: ["1"] },
                    leaves: [{ name: "l", asm: ["1"], witness: [] }],
                },
            ],
        };
        const text = canonical({ inputs: [slot({ contract: { definition } })] });
        expect(text).toContain('"structs":[]');
        expect(text).toContain('"constructorInputs":[]');
        expect(text).toContain('"arkade":{"asm":["1"],"inputs":[]}');
    });

    it("lists referenced artifacts in input order, then output lockings, once", () => {
        const [a, b, c] = ["a", "b", "c"].map((x) => x.repeat(64));
        const ref = (id: string) => ({ contract: { definition: { artifact: id } } });
        const decoded = decodeTemplate(
            doc({
                inputs: [
                    slot({ name: "a", contract: ref(b).contract }),
                    slot({ name: "b", contract: ref(a).contract }),
                    slot({ name: "c", contract: ref(b).contract }),
                ],
                outputs: [{ name: "o", value: { from: "a" }, locking: ref(c) }],
            }),
        );
        expect(decoded.artifactIds).toEqual([b, a, c]);
    });

    it.each(["claim", "renew", "board"])("fixture %s.template.json decodes", (name) => {
        expect(() =>
            decodeTemplate(read(`./fixtures/template-v1/${name}.template.json`)),
        ).not.toThrow();
    });

    it("refuses the executor's trigger form", () => {
        const vector = JSON.parse(read("./fixtures/template-v1/vectors/supplied-taptree.json"));
        refused(vector.template);
    });

    it("decodes a variable named constructor", () => {
        const text = canonical({ variables: { constructor: "int" } });
        expect(text).toContain('"variables":{"constructor":"int"}');
        expect(Object.keys(Object.prototype)).toEqual([]);
        expect(Object.getPrototypeOf({})).toBe(Object.prototype);
    });

    it.each(["__proto__", "raw", "valueOf", "Upper"])("refuses a variable named %s", (name) => {
        const text = `{"variables":{"${name}":"int"},` + JSON.stringify(doc()).slice(1);
        expect(() => decodeTemplate(text)).toThrow(`bad variable name "${name}"`);
        expect(() => decodeTemplate(JSON.parse(text))).toThrow(`bad variable name "${name}"`);
    });

    it.each([
        ["undefined", { locktime: undefined }],
        ["NaN", { locktime: Number.NaN }],
        ["a fraction", { locktime: 1.5 }],
        ["2 ** 53", { locktime: 2 ** 53 }],
        ["a bigint", { locktime: 1n }],
        ["a Date", { locktime: new Date() }],
        ["a cycle", { locktime: 1, packets: { rules: [] as unknown[], self: null as unknown } }],
    ])("refuses an object document holding %s", (label, value) => {
        const extra = value as { packets?: { self: unknown } };
        if (label === "a cycle") extra.packets!.self = extra.packets;
        const run = () => decodeTemplate(doc(extra));
        expect(run).toThrow(TemplateError);
        expect(run).toThrow(expect.objectContaining({ stage: "decode", code: "invalid_template" }));
        expect(run).not.toThrow(/unknown field/);
    });

    it("refuses a string over 1 MiB", () => {
        expect(() => decodeTemplate(" ".repeat(1 << 20) + JSON.stringify(doc()))).toThrow(
            /^decode: document exceeds 1 MiB$/,
        );
    });

    it("tells a missing format from an unknown one", () => {
        refused({ ...doc(), format: "" });
        refused({ ...doc(), format: "template/v2" }, "unsupported_version");
    });
});

describe("compile", () => {
    const sig = (injected?: true) => ({
        name: "sig",
        type: "signature",
        encoding: "schnorr-64",
        ...(injected && { injected }),
    });
    const definition = () => ({
        contractName: "C",
        constructorInputs: [
            { name: "owner", type: "pubkey" },
            { name: "next", type: "bytes32" },
        ],
        functions: [
            {
                name: "spend",
                leaves: [{ name: "spend", asm: ["<owner>", "OP_CHECKSIG"], witness: [sig()] }],
            },
            {
                name: "lock",
                leaves: [
                    {
                        name: "lock",
                        asm: ["100", "OP_CHECKLOCKTIMEVERIFY", "OP_DROP", "<owner>", "OP_CHECKSIG"],
                        witness: [sig()],
                    },
                ],
            },
            {
                name: "cov",
                arkade: { inputs: [], asm: ["1"] },
                leaves: [
                    {
                        name: "cov",
                        asm: ["<OPERATOR_KEY:cov>", "OP_CHECKSIG"],
                        witness: [sig(true)],
                    },
                ],
            },
        ],
    });
    type Doc = Record<string, any>;
    const input = (name: string): Doc => ({
        name,
        contract: { definition: definition(), arguments: { owner: "<owner>", next: "<next>" } },
        spend: { function: "spend", leaf: "spend" },
    });
    const base = (): Doc => ({
        format: "template/v1",
        type: "proof",
        variables: { owner: "pubkey", next: "bytes32" },
        inputs: [input("a")],
        outputs: [{ name: "o", value: { from: "a" }, locking: { from: "a" } }],
    });
    const compile = (doc: object, singleOperatorKey = true, artifacts: string[] = []) =>
        compileTemplate(decodeTemplate(doc), artifacts, { singleOperatorKey });
    const refused = (run: () => unknown, reason: RegExp, code = "invalid_template") => {
        expect(run).toThrow(TemplateError);
        expect(run).toThrow(expect.objectContaining({ stage: "compile", code }));
        expect(run).toThrow(reason);
    };
    const mutated = (mutate: (d: Doc) => void) => {
        const doc = base();
        mutate(doc);
        return () => compile(doc);
    };
    const emit = { type: 2, action: "emit", from: "a", data: "01" };

    it("compiles the base document", () => {
        expect(mutated(() => {})).not.toThrow();
    });

    it.each<[string, (d: Doc) => void, RegExp]>([
        [
            "a locktime in a virtual template",
            (d) => Object.assign(d, { type: "virtual", locktime: 1 }),
            /locktime in a virtual template/,
        ],
        [
            "a sequence in a virtual template",
            (d) => {
                d.type = "virtual";
                d.inputs[0].sequence = 1;
            },
            /sequence in a virtual template/,
        ],
        ["a locktime in a proof", (d) => (d.locktime = 1), /locktime in a proof template/],
        [
            "a CLTV leaf on an onchain input of a proof",
            (d) => {
                d.inputs[0].type = "onchain";
                d.inputs[0].spend = { function: "lock", leaf: "lock" };
            },
            /leaf "lock" needs a locktime/,
        ],
        [
            "a CLTV leaf spelled OP_NOP2 on an onchain input of a proof",
            (d) => {
                d.inputs[0].type = "onchain";
                d.inputs[0].spend = { function: "lock", leaf: "lock" };
                d.inputs[0].contract.definition.functions[1].leaves[0].asm[1] = "OP_NOP2";
            },
            /leaf "lock" needs a locktime/,
        ],
        [
            "a child program in a covenant",
            (d) => d.inputs[0].contract.definition.functions[2].arkade.asm.push("<CONTRACT:K(a)>"),
            /builds a child contract/,
        ],
        [
            "17 covenants tweaking the operator key besides the spent function",
            (d) => {
                for (let i = 0; i < 16; i++) {
                    d.inputs[0].contract.definition.functions.push({
                        name: `c${i}`,
                        arkade: { inputs: [], asm: ["1"] },
                        leaves: [{ name: "l", asm: [`<OPERATOR_KEY:c${i}>`], witness: [] }],
                    });
                }
            },
            /17 covenants tweak arkd's key besides "spend"/,
        ],
    ])("refuses %s as unsupported", (_, mutate, reason) => {
        refused(mutated(mutate), reason, "unsupported");
    });

    it.each<[string, (d: Doc) => void, RegExp]>([
        [
            "an each output that also draws from another input",
            (d) => {
                d.inputs.push(input("b"));
                d.outputs[0] = {
                    name: "o",
                    each: "a",
                    value: [{ from: "a" }, { from: "b" }],
                    locking: { from: "a" },
                };
            },
            /repeats per coin of "a" and takes from it alone/,
        ],
        [
            "an input with two remainder draws",
            (d) => d.outputs.push({ name: "p", value: { from: "a" }, locking: { from: "a" } }),
            /input "a" needs exactly one remainder draw, has 2/,
        ],
        [
            "an input with no remainder draw",
            (d) => (d.outputs[0].value = { from: "a", amount: 1 }),
            /input "a" needs exactly one remainder draw, has 0/,
        ],
        [
            "two remainder routes of one asset",
            (d) => {
                d.outputs[0].assets = [{ from: "a" }];
                d.outputs.push({
                    name: "p",
                    value: { from: "a", amount: 1 },
                    locking: { from: "a" },
                    assets: [{ from: "a" }],
                });
            },
            /input "a" has two remainder routes for one asset/,
        ],
        [
            "an issue routed nowhere",
            (d) => (d.issues = [{ name: "x" }]),
            /issue "x" is routed to no output/,
        ],
        [
            "a control naming its own issue",
            (d) => (d.issues = [{ name: "x", control: { issue: "x" } }]),
            /control "x" names no other new asset/,
        ],
        [
            "a control naming an issue of an existing asset",
            (d) => {
                d.variables.token = "asset";
                d.issues = [
                    { name: "x", control: { issue: "y" } },
                    { name: "y", asset: "<token>" },
                ];
            },
            /control "y" names no other new asset/,
        ],
        [
            "assets on an onchain output",
            (d) => Object.assign(d.outputs[0], { type: "onchain", assets: [{ from: "a" }] }),
            /output "o" cannot carry assets/,
        ],
        [
            "indexed outputs that do not fill 0..n-1 with output_index",
            (d) => {
                d.outputs[0].index = 0;
                d.packets = { output_index: 2 };
            },
            /output indexes must fill 0..1 once/,
        ],
        [
            "a proof listing an onchain output before an offchain one",
            (d) =>
                d.outputs.unshift({
                    name: "p",
                    type: "onchain",
                    value: { from: "a", amount: 1 },
                    locking: `5120${"00".repeat(32)}`,
                }),
            /lists its offchain outputs before its onchain ones/,
        ],
        [
            "indexed outputs without output_index while an input runs a covenant",
            (d) => {
                d.inputs[0].spend = { function: "cov", leaf: "cov" };
                d.outputs[0].index = 0;
            },
            /indexed outputs place the extension with packets.output_index/,
        ],
        [
            "two emit rules for one type",
            (d) => (d.packets = { rules: [emit, emit] }),
            /two emit rules for packet type 2/,
        ],
        [
            "copy with emit of the same type",
            (d) => (d.packets = { rules: [{ type: 2, action: "copy", from: "a" }, emit] }),
            /copy conflicts with another rule for packet type 2/,
        ],
        [
            "an output advertised twice",
            (d) =>
                (d.packets = { advertise: [{ template: "ab".repeat(32), outputs: ["o", "o"] }] }),
            /output "o" is advertised twice/,
        ],
        [
            "advertise self in a template with variables",
            (d) => (d.packets = { advertise: [{ template: "self", outputs: ["o"] }] }),
            /a template with variables cannot advertise itself/,
        ],
        [
            "a program of an output not locked by a contract",
            (d) => (d.inputs[0].contract.arguments.next = { program: "o" }),
            /argument "next" names no output built from a contract/,
        ],
        [
            "a program filling a field that is not bytes32",
            (d) => (d.inputs[0].contract.arguments.owner = { program: "o" }),
            /output program "o" cannot fill a pubkey field/,
        ],
        [
            "a contract output whose own arguments name a program",
            (d) =>
                (d.outputs[0].locking = {
                    contract: {
                        definition: definition(),
                        arguments: { owner: "<owner>", next: { program: "o" } },
                    },
                }),
            /output "o" binds an output program/,
        ],
        [
            "a taptree variable used outside the taptree field",
            (d) => {
                d.variables.tree = "bytes";
                d.inputs[0].contract.taptree = "<tree>";
                d.outputs[0].locking = "<tree>";
            },
            /taptree variable "tree" is used outside the taptree field/,
        ],
    ])("refuses %s", (_, mutate, reason) => {
        refused(mutated(mutate), reason);
    });

    it("orders issue metadata by the UTF-8 bytes of its keys", () => {
        const run = mutated((d) => {
            d.issues = [{ name: "x", metadata: { "\u{1F600}": "01", "\uE000": "02" } }];
            d.outputs[0].assets = [{ issue: "x", amount: 1 }];
        });
        expect(run().issues[0].metadata.map((m) => m.key)).toEqual(["\uE000", "\u{1F600}"]);
    });

    it("reads delegated_vtxo.json beside an emulator when singleOperatorKey is false", () => {
        const artifact = read("../src/script/executor/delegated_vtxo.json");
        const doc = JSON.parse(read("../src/script/executor/renew.json"));
        delete doc.delegation;
        doc.inputs[0].spend = { function: "forfeit", leaf: "forfeit" };
        const single = compile(doc, true, [artifact]);
        expect(single.requires.emulator).toBe(false);
        expect(single.inputs[0].unspentCovenants).toEqual(["renew"]);
        const legacy = compile(doc, false, [artifact]);
        expect(legacy.requires.emulator).toBe(true);
        expect(legacy.inputs[0].unspentCovenants).toEqual([]);
    });

    it.each([
        ["<Bad>", /bad placeholder at 0/],
        ["<a", /bad placeholder at 0/],
        ["$(1", /unclosed expression at 0/],
        ["$( 1)", /bad expression at 0/],
        ["$(1  2)", /bad expression at 0/],
        ["$(<A>)", /bad placeholder "<A>"/],
        ["$($(1))", /bad expression at 0/],
        ["abc", /odd number of hex digits at 0/],
        ["AB", /unexpected "A" at 0/],
        ["x", /unexpected "x" at 0/],
    ])("parseByteTemplate refuses %j", (text, reason) => {
        refused(() => parseByteTemplate(text), reason);
    });

    it("parseByteTemplate reads hex, names and expressions; templateNames lists each once", () => {
        const b = parseByteTemplate("5120<p>$(<p> <!q> OP_CAT)");
        expect(b).toEqual([
            { hex: hex.decode("5120") },
            { name: "p" },
            { expr: ["<p>", "<!q>", "OP_CAT"] },
        ]);
        expect(templateNames(b)).toEqual(["p", "q"]);
    });

    it.each([
        ["OP_INSPECTOUTPUTVALUE", /forbidden opcode OP_INSPECTOUTPUTVALUE/],
        ["OP_CHECKSIG", /forbidden opcode OP_CHECKSIG/],
        ["OP_FOO", /unknown opcode "OP_FOO"/],
        ["OP_PUSHDATA1", /push opcode "OP_PUSHDATA1"/],
        ["DUP", /unknown opcode "DUP"/],
        ["<!n>", /spliced variable "n" is not bytes/],
    ])("checkExpression refuses %s", (token, reason) => {
        refused(() => checkExpression(["1", token], { n: "int" }), reason);
    });

    it("takes the assembler's opcode aliases in definitions and expressions", () => {
        const aliases = ["OP_TRUE", "OP_FALSE", "OP_NOP2", "OP_NOP3"];
        const def = definition();
        def.functions[0].leaves[0].asm.unshift(...aliases);
        expect(() => parseDefinition(toJson(def), "decode")).not.toThrow();
        expect(() => checkExpression(aliases, {})).not.toThrow();
        expect(isContextFree(["OP_NOP2"])).toBe(false);
    });

    it("isContextFree refuses what reads a coin, the transaction or the clock", () => {
        expect(isContextFree(["<x>", "1", "OP_ADD", "OP_SHA256"])).toBe(true);
        for (const op of ["OP_PUSHCURRENTINPUTINDEX", "OP_INSPECTINPUTVALUE", "OP_CHECKTIME"]) {
            expect(isContextFree([op]), op).toBe(false);
        }
    });
});

describe("delegation", () => {
    type Doc = Record<string, any>;
    const claim = (): Doc => JSON.parse(read("./fixtures/template-v1/claim.template.json"));
    const compile = (doc: Doc, artifacts: object[] = []) =>
        compileTemplate(decodeTemplate(doc), artifacts as never, { singleOperatorKey: true });
    const rule = (d: Doc) => d.delegation.trigger.htlc;
    const two = (d: Doc) => {
        d.inputs.push({ ...d.inputs[0], name: "second" });
        d.outputs.push({ ...d.outputs[0], name: "payout2", value: { from: "second" } });
        d.outputs[1].assets = [{ from: "second" }];
        rule(d).group = "$(OP_TXID)";
        d.delegation.trigger.second = {
            packet: 5,
            capture: { receiver_program: "tlv:1" },
            group: "$(OP_TXID)",
            expires_after_seconds: 60,
        };
    };
    const refused = (mutate: (d: Doc) => void, reason: RegExp) => {
        const doc = claim();
        mutate(doc);
        const run = () => compile(doc);
        expect(run).toThrow(TemplateError);
        expect(run).toThrow(
            expect.objectContaining({ stage: "compile", code: "invalid_template" }),
        );
        expect(run).toThrow(reason);
    };

    it("compiles the claim template", () => {
        expect(() => compile(claim())).not.toThrow();
    });

    it("compiles the renew and board examples", () => {
        const artifacts = ["delegated_vtxo", "delegated_boarding"].map((name) =>
            JSON.parse(read(`./fixtures/template-v1/artifacts/${name}.json`)),
        );
        for (const name of ["renew", "board"]) {
            const doc = JSON.parse(read(`./fixtures/template-v1/${name}.template.json`));
            expect(() => compile(doc, artifacts), name).not.toThrow();
        }
    });

    it.each<[string, (d: Doc) => void, RegExp]>([
        [
            "a tlv source with decode raw",
            (d) => {
                rule(d).decode = "raw";
                rule(d).capture.preimage = "tlv:3";
            },
            /source "tlv:3" does not fit decode raw/,
        ],
        [
            "raw with decode tlv",
            (d) => (rule(d).capture.preimage = "raw"),
            /source "raw" does not fit decode tlv/,
        ],
        [
            "a source without a packet",
            (d) => {
                delete rule(d).packet;
                delete rule(d).decode;
            },
            /needs a packet/,
        ],
        [
            "a non-canonical source",
            (d) => (rule(d).capture.preimage = "tlv:01"),
            /"tlv:01" is not a source/,
        ],
        [
            "a variable captured by two rules",
            (d) => {
                two(d);
                d.delegation.trigger.second.capture = { preimage: "tlv:1" };
            },
            /variable "preimage" is captured twice/,
        ],
        [
            "a capture into an undeclared variable",
            (d) => (rule(d).capture.nope = "tlv:1"),
            /capture "nope": undeclared variable/,
        ],
        [
            "output:taptree into a non-bytes variable",
            (d) => (rule(d).capture.receiver_program = "output:taptree"),
            /output:taptree fills a bytes variable/,
        ],
        [
            "a capture expression naming a variable",
            (d) => (rule(d).capture.receiver_program = "$(<preimage> OP_SHA256)"),
            /capture "receiver_program": variable <preimage> outside require/,
        ],
        [
            "a group expression naming a variable",
            (d) => {
                two(d);
                rule(d).group = "$(<preimage> OP_SHA256)";
            },
            /group: variable <preimage> outside require/,
        ],
        [
            "a service key outside require",
            (d) => (rule(d).capture.receiver_program = "$(<SERVER_KEY> OP_SHA256)"),
            /service key <SERVER_KEY> outside require/,
        ],
        [
            "output:index in a capture with all_outputs",
            (d) => {
                rule(d).all_outputs = true;
                rule(d).capture.receiver_program = "$(<output:index> OP_INSPECTOUTPUTSCRIPTPUBKEY)";
            },
            /<output:index> with all_outputs/,
        ],
        [
            "output:index in a group with all_outputs",
            (d) => {
                two(d);
                rule(d).all_outputs = true;
                rule(d).group = "$(<output:index>)";
            },
            /<output:index> with all_outputs/,
        ],
        [
            "an index on an input when a rule sets all_outputs",
            (d) => {
                rule(d).all_outputs = true;
                d.inputs[0].index = 0;
                d.outputs[0].index = 1;
                d.packets.output_index = 2;
            },
            /no entry has an index when a rule sets all_outputs/,
        ],
        [
            "an index on an output when a rule sets all_outputs",
            (d) => {
                rule(d).all_outputs = true;
                d.outputs[0].index = 0;
                d.packets.output_index = 1;
            },
            /no entry has an index when a rule sets all_outputs/,
        ],
        [
            "a rule on an onchain input",
            (d) => {
                d.type = "proof";
                d.inputs[0].type = "onchain";
                delete d.outputs[0].assets;
            },
            /a triggered input is offchain/,
        ],
        [
            "OP_INSPECTINPUTVALUE in require",
            (d) => rule(d).require.push("$(<output:index> OP_INSPECTINPUTVALUE)"),
            /OP_INSPECTINPUTVALUE reads outside the funding transaction/,
        ],
        [
            "OP_CHECKSIG in require",
            (d) => rule(d).require.push("$(OP_CHECKSIG)"),
            /OP_CHECKSIG reads outside the funding transaction/,
        ],
        [
            "a push opcode in require",
            (d) => rule(d).require.push("$(OP_PUSHDATA1)"),
            /push opcode "OP_PUSHDATA1"/,
        ],
        [
            "an undeclared variable in require",
            (d) => rule(d).require.push("$(<nope> OP_EQUAL)"),
            /undeclared name "nope"/,
        ],
        [
            "a splice of a non-bytes variable in require",
            (d) => {
                d.variables.n = "int";
                rule(d).require.push("$(<!n> OP_EQUAL)");
            },
            /spliced variable "n" is not bytes/,
        ],
        [
            "a contract argument reading the executing input",
            (d) =>
                (d.inputs[0].contract.arguments.receiverProgram =
                    "$(OP_PUSHCURRENTINPUTINDEX OP_INSPECTINPUTSCRIPTPUBKEY OP_DROP <receiver_program>)"),
            /contract arguments must be context-free/,
        ],
    ])("refuses %s", (_, mutate, reason) => {
        refused(mutate, reason);
    });

    it("checks the arguments of an output program for context", () => {
        const doc = claim();
        const { definition } = doc.inputs[0].contract;
        doc.inputs[0].contract.arguments.receiverProgram = { program: "payout" };
        doc.outputs[0].locking = {
            contract: {
                definition,
                arguments: {
                    preimageHash: "$(OP_PUSHCURRENTINPUTINDEX)",
                    receiverProgram: "<receiver_program>",
                },
            },
        };
        const run = () => compile(doc);
        expect(run).toThrow(/contract arguments must be context-free/);
        delete doc.delegation;
        expect(run).not.toThrow();
    });

    it("allows <output:index> in require with all_outputs", () => {
        const doc = claim();
        rule(doc).all_outputs = true;
        expect(() => compile(doc)).not.toThrow();
    });

    it("allows the opcodes a funding transaction answers", () => {
        const doc = claim();
        rule(doc).require.push(
            "$(OP_TXID OP_DROP 0 OP_INSPECTPACKET OP_DROP OP_DROP <receiver_program> <!taptree> OP_CAT 1)",
        );
        expect(() => compile(doc)).not.toThrow();
    });

    it("refuses a before_expiry_seconds variable that is not an int", () => {
        const artifacts = ["delegated_vtxo", "delegated_boarding"].map((name) =>
            JSON.parse(read(`./fixtures/template-v1/artifacts/${name}.json`)),
        );
        const doc = JSON.parse(read("./fixtures/template-v1/renew.template.json"));
        const [input] = Object.keys(doc.delegation.schedule);
        doc.variables.window = "bytes";
        doc.delegation.schedule[input] = { before_expiry_seconds: "<window>" };
        const run = () => compile(doc, artifacts);
        expect(run).toThrow(
            expect.objectContaining({ stage: "compile", code: "invalid_template" }),
        );
        expect(run).toThrow(/"<window>" is not an int variable/);
    });

    it("refuses before_expiry_seconds on an onchain input", () => {
        const doc = claim();
        doc.type = "proof";
        doc.inputs[0].type = "onchain";
        delete doc.outputs[0].assets;
        delete doc.delegation.trigger;
        doc.delegation.schedule = { htlc: { before_expiry_seconds: 60 } };
        const run = () => compile(doc);
        expect(run).toThrow(/the schedule of input "htlc" does not fit its slot/);
    });
});

describe("assemble", () => {
    const lookup = (name: string): Value =>
        ({
            n: { type: "int", raw: encodeInt(16) },
            long: { type: "bytes", raw: new Uint8Array(521) },
            big: { type: "bytes", raw: new Uint8Array(520) },
            loose: { type: "int", raw: hex.decode("0100") },
            s: { type: "bytes", raw: hex.decode("7693") },
        })[name] ?? { type: "bytes", raw: new Uint8Array() };

    it("pushes data minimally, an int as a number, and splices raw bytes", () => {
        expect(hex.encode(assemble(["0x00", "0x05", "<n>", "<!s>", "-1", "OP_TRUE"], lookup))).toBe(
            "0100" + "55" + "60" + "7693" + "4f" + "51",
        );
    });

    it.each([
        ["a push above 520 bytes", ["<long>"], /<long>: push of 521 bytes exceeds 520/],
        [
            "a script above 10,000 bytes",
            Array<string>(20).fill("<big>"),
            /<big>: adding 523 bytes would exceed the maximum allowed canonical script length of 10000/,
        ],
        ["a decimal beyond 2^53-1", ["9007199254740992"], /number "9007199254740992" out of range/],
        ["a non-minimal int", ["<loose>"], /<loose>: bad number of 2 bytes/],
        ["a push opcode", ["OP_PUSHDATA1"], /push opcode "OP_PUSHDATA1"/],
        ["an unknown token", ["nope"], /unsupported token "nope"/],
    ])("refuses %s", (_, tokens, reason) => {
        expect(() => assemble(tokens, lookup)).toThrow(reason);
    });
});

describe("expression", () => {
    it.each([
        ["a non-minimal push", "4c0101", /non-minimal push/],
        ["an unknown opcode", "c0", /Unknown opcode=c0/],
        ["OP_TXID", "f3", /forbidden opcode OP_TXID/],
        ["OP_INSPECTOUTPUTVALUE", "cf", /forbidden opcode OP_INSPECTOUTPUTVALUE/],
    ])("checkScript refuses %s", (_, script, reason) => {
        expect(() => checkScript(hex.decode(script))).toThrow(TemplateError);
        expect(() => checkScript(hex.decode(script))).toThrow(reason);
    });

    it("checkScript accepts a one-byte push of zero", () => {
        expect(() => checkScript(hex.decode("0100"))).not.toThrow();
    });

    it("names the missing peer", () => {
        const error = Object.assign(new Error("Cannot find package '@arkade-os/vm' imported"), {
            code: "ERR_MODULE_NOT_FOUND",
        });
        expect(optionalPeerError(error, "@arkade-os/vm", "template")).toMatchObject({
            message: expect.stringContaining("npm install --save-exact @arkade-os/vm"),
        });
    });
});

describe("contract", () => {
    const pub = (n: number) => secp256k1.getPublicKey(new Uint8Array(32).fill(n), true);
    const SERVER = pub(1);
    const EMULATOR = pub(2);
    const COSIGNER = pub(3);
    const owner = pub(4);
    const params = { exitDelay: 144, renewalWindow: 86_400, maxFee: 1000, boardingExitDelay: 288 };
    const executor = {
        operatorPubkey: hex.encode(SERVER),
        batchCosignerPubkey: hex.encode(COSIGNER),
    };
    const definitionOf = (artifact: object): Definition =>
        readArtifact(artifact as never, "build").definition;

    /** A bundled document's arguments: each `<variable>` hex-decoded, typed by its field. */
    const argsOf = (
        def: Definition,
        construction: { arguments: Record<string, unknown> },
        variables: Record<string, string>,
        programs: Record<string, Uint8Array> = {},
    ) =>
        new Map<string, Value>(
            flatFields(def, def.constructorInputs).map(({ name, type }) => {
                const binding = construction.arguments[name];
                const raw =
                    typeof binding === "string"
                        ? hex.decode(variables[binding.slice(1, -1)])
                        : programs[name];
                return [name, { type, raw }];
            }),
        );

    /** `args` as ArkadeProgramScript takes them: keys x-only, ints as bigints. */
    const programArgs = (program: Program, args: Map<string, Value>, exitDelay?: bigint) =>
        Object.fromEntries(
            (program.params ?? []).map(({ name, type }): [string, ArkadeParamValue] => {
                if (name === "operatorKey") return [name, SERVER.subarray(1)];
                if (name === "OPERATOR_EXIT_DELAY") return [name, exitDelaySequence(exitDelay)];
                const { raw } = args.get(name)!;
                if (type === "pubkey") return [name, raw.subarray(1)];
                return [name, type === "int" ? BigInt(readInt(raw)!) : raw];
            }),
        );

    const renewal = defaultVariables("renewal", owner, params);
    const renewalArgs = (def: Definition) => argsOf(def, renewDocument.inputs[0].contract, renewal);

    it("derives the default renewal contract", () => {
        const def = definitionOf(delegatedVtxo);
        expect(hex.encode(deriveContract(def, renewalArgs(def), { server: SERVER }).pkScript)).toBe(
            hex.encode(defaultContract("renewal", executor, owner, params).pkScript),
        );
    });

    it("derives the default boarding contract", () => {
        const def = definitionOf(delegatedBoarding);
        const renewalProgram = defaultContract("renewal", executor, owner, params).pkScript;
        const args = argsOf(
            def,
            boardDocument.inputs[0].contract,
            defaultVariables("boarding", owner, params),
            { renewalProgram: renewalProgram.subarray(2) },
        );
        expect(hex.encode(deriveContract(def, args, { server: SERVER }).pkScript)).toBe(
            hex.encode(defaultContract("boarding", executor, owner, params).pkScript),
        );
    });

    it("derives the emulator's default renewal contract", () => {
        const def = definitionOf(emulatorDelegatedVtxo);
        const args = argsOf(def, emulatorRenewDocument.inputs[0].contract, renewal);
        const keys = { server: SERVER, emulator: EMULATOR };
        const withEmulator = { ...executor, emulatorPubkey: hex.encode(EMULATOR) };
        expect(hex.encode(deriveContract(def, args, keys).pkScript)).toBe(
            hex.encode(defaultContract("renewal", withEmulator, owner, params).pkScript),
        );
    });

    it("derives the legacy operator leaves as programFromArtifact reads them", () => {
        const def = definitionOf(withLegacyOperatorLeaves(delegatedVtxo as CompilerArtifact));
        const args = renewalArgs(def);
        const program = programFromArtifact(delegatedVtxo, { singleOperatorKey: false });
        const expected = new ArkadeProgramScript(program, programArgs(program, args), {
            operatorKey: SERVER.subarray(1),
            emulatorKey: EMULATOR,
        });
        const derived = deriveContract(def, args, { server: SERVER, emulator: EMULATOR });
        expect(hex.encode(derived.pkScript)).toBe(hex.encode(expected.pkScript));
    });

    it("derives the unified HTLC with its struct fields", () => {
        const xonly = (n: number) => pub(n).subarray(1);
        const seconds = (value: bigint) => ({ type: "seconds" as const, value });
        const lockup = {
            rail: "arkade",
            sender: xonly(5),
            receiver: xonly(6),
            operatorKey: SERVER.subarray(1),
            preimageHash: new Uint8Array(20).fill(7),
            refundLocktime: 1_800_000_000n,
            claimDelay: seconds(1024n),
            jointRefundDelay: seconds(1024n),
            soloRefundDelay: seconds(2048n),
            senderScript: new Uint8Array(32).fill(8),
            receiverScript: new Uint8Array(32).fill(9),
            minClaimSat: 102_000n,
            claimFeeCapSat: 0n,
        } satisfies UnifiedHTLC.Options;
        const sdk = UnifiedHTLC.args(lockup);
        const def = definitionOf(unifiedHtlc);
        const args = new Map<string, Value>(
            flatFields(def, def.constructorInputs).map(({ name, type }) => {
                const v = sdk[name];
                const raw =
                    type === "pubkey"
                        ? concatBytes(Uint8Array.of(2), v as Uint8Array)
                        : type === "int"
                          ? encodeInt(Number(v))
                          : (v as Uint8Array);
                return [name, { type, raw }];
            }),
        );
        expect([...args.keys()]).toContain("asset.gidx");
        expect(hex.encode(deriveContract(def, args, { server: SERVER }).pkScript)).toBe(
            hex.encode(UnifiedHTLC.script(lockup).pkScript),
        );
    });

    const arkadec = new URL("./fixtures/arkadec/", import.meta.url);
    const fixtures = readdirSync(arkadec)
        .filter((file) => file.endsWith(".artifact.json"))
        .map((file) => [file, readFileSync(new URL(file, arkadec), "utf8")] as const)
        .filter(([, text]) => !text.includes("<CONTRACT:"));

    it.each(fixtures)("derives arkadec's %s as ArkadeProgramScript does", (_, text) => {
        const artifact: CompilerArtifact = JSON.parse(text);
        const def = definitionOf(artifact);
        const sample = (type: string, i: number) =>
            type === "pubkey"
                ? pub(10 + i)
                : type === "int"
                  ? encodeInt(100 + i)
                  : new Uint8Array(type === "bytes20" ? 20 : 32).fill(i + 1);
        const args = new Map<string, Value>(
            flatFields(def, def.constructorInputs).map(({ name, type }, i) => [
                name,
                { type, raw: sample(type, i) },
            ]),
        );
        const keys = { server: SERVER, emulator: EMULATOR, exitDelay: 1024n };
        const program = programFromArtifact(artifact, { singleOperatorKey: true });
        const expected = new ArkadeProgramScript(program, programArgs(program, args, 1024n), {
            operatorKey: SERVER.subarray(1),
            emulatorKey: EMULATOR,
        });
        expect(hex.encode(deriveContract(def, args, keys).pkScript)).toBe(
            hex.encode(expected.pkScript),
        );
    });

    const definition = (functions: object[]) =>
        parseDefinition(
            toJson({
                contractName: "T",
                constructorInputs: [{ name: "owner", type: "pubkey" }],
                functions,
            }),
            "build",
        );
    const leaf = (name: string, asm: string[]) => ({ name, leaves: [{ name, asm, witness: [] }] });
    const three = definition([
        {
            ...leaf("cov", ["<OPERATOR_KEY:cov>", "OP_CHECKSIG"]),
            arkade: { inputs: [], asm: ["<COSIGNER_KEY>", "OP_DROP", "OP_1"] },
        },
        leaf("spend", ["<owner>", "OP_CHECKSIGVERIFY", "<OPERATOR_KEY>", "OP_CHECKSIG"]),
        leaf("exit", ["144", "OP_CHECKSEQUENCEVERIFY", "OP_DROP", "<owner>", "OP_CHECKSIG"]),
    ]);
    const ownerArgs = new Map<string, Value>([["owner", { type: "pubkey", raw: owner }]]);
    const keys = { server: SERVER, cosigner: COSIGNER };
    const derived = deriveContract(three, ownerArgs, keys);
    const tree = (scripts: Uint8Array[]) =>
        TapTreeCoder.encode(
            scripts.map((script) => ({
                depth: 1,
                version: TAP_LEAF_VERSION,
                script: script as Uint8Array<ArrayBuffer>,
            })),
        );

    it("pushes the cosigner key in a covenant as the ASCII of its compressed hex", () => {
        const ascii = utf8.decode(hex.encode(COSIGNER));
        expect(ascii).toHaveLength(66);
        expect(derived.covenants.get("cov")!.subarray(0, 67)).toEqual(
            concatBytes(Uint8Array.of(66), ascii),
        );
    });

    it("encodes the tap tree with arkd's depths", () => {
        expect(TapTreeCoder.decode(derived.tapTree).map((l) => l.depth)).toEqual([1, 2, 2]);
        expect(TapTreeCoder.decode(derived.tapTree).map((l) => l.script)).toEqual(
            derived.tapscripts,
        );
    });

    it("tweaks a constructor key by a covenant", () => {
        const def = definition([
            {
                ...leaf("cov", ["<TWEAK:owner:cov>", "OP_CHECKSIG"]),
                arkade: { inputs: [], asm: ["OP_1"] },
            },
        ]);
        const contract = deriveContract(def, ownerArgs, keys);
        const tweaked = computeArkadeScriptPublicKey(owner, contract.covenants.get("cov")!);
        expect(contract.tapscripts[0]).toEqual(
            concatBytes(Uint8Array.of(0x20), tweaked, Uint8Array.of(0xac)),
        );
    });

    it("takes a given tree's leaves in its order", () => {
        const given = [...derived.tapscripts].reverse();
        const taken = deriveContract(three, ownerArgs, keys, tree(given));
        expect(taken.tapscripts).toEqual(given);
        expect(taken.pkScript).toEqual(new VtxoScript(given).pkScript);
        expect(taken.leaf("spend", "spend")[1].subarray(0, -1)).toEqual(derived.tapscripts[1]);
    });

    it.each([
        [
            "a given tree without a declared leaf",
            () => deriveContract(three, ownerArgs, keys, tree(derived.tapscripts.slice(1))),
            "ineligible",
            /leaf cov\/cov is not in the taptree/,
        ],
        [
            "a given tree with a leaf that is no ark closure",
            () =>
                deriveContract(
                    three,
                    ownerArgs,
                    keys,
                    tree([...derived.tapscripts, Uint8Array.of(0x51)]),
                ),
            "ineligible",
            /bad taptree: .*not a valid tapscript/,
        ],
        [
            "a given tree that repeats a leaf",
            () =>
                deriveContract(
                    three,
                    ownerArgs,
                    keys,
                    tree([...derived.tapscripts, derived.tapscripts[0]]),
                ),
            "ineligible",
            /bad taptree: leaf [0-9a-f]+ is repeated/,
        ],
        [
            "a given tree over 8 KiB",
            () => deriveContract(three, ownerArgs, keys, new Uint8Array(8193)),
            "ineligible",
            /bad taptree: taptree of 8193 bytes exceeds 8192/,
        ],
        [
            "a duplicate leaf",
            () =>
                deriveContract(
                    definition([
                        leaf("a", ["<owner>", "OP_CHECKSIG"]),
                        leaf("b", ["<owner>", "OP_CHECKSIG"]),
                    ]),
                    ownerArgs,
                    keys,
                ),
            "invalid_template",
            /duplicate leaf b\/b/,
        ],
    ])("refuses %s", (_, run, code, reason) => {
        expect(run).toThrow(TemplateError);
        expect(run).toThrow(expect.objectContaining({ stage: "build", code }));
        expect(run).toThrow(reason);
    });
});

describe("bind", () => {
    type Doc = Record<string, any>;
    const pub = (n: number) => secp256k1.getPublicKey(new Uint8Array(32).fill(n), true);
    const sig = { name: "sig", type: "signature", encoding: "schnorr-64", injected: true };
    const base = (
        spend: string[] = ["<owner>", "OP_CHECKSIGVERIFY", "<OPERATOR_KEY>", "OP_CHECKSIG"],
    ): Doc => ({
        format: "template/v1",
        type: "proof",
        variables: { owner: "pubkey" },
        inputs: [
            {
                name: "a",
                contract: {
                    definition: {
                        contractName: "C",
                        constructorInputs: [{ name: "owner", type: "pubkey" }],
                        functions: [
                            {
                                name: "spend",
                                leaves: [{ name: "spend", asm: spend, witness: [sig] }],
                            },
                            {
                                name: "cov",
                                arkade: { inputs: [], asm: ["OP_1"] },
                                leaves: [
                                    {
                                        name: "cov",
                                        asm: ["<OPERATOR_KEY:cov>", "OP_CHECKSIG"],
                                        witness: [sig],
                                    },
                                ],
                            },
                        ],
                    },
                    arguments: { owner: "<owner>" },
                },
                spend: { function: "spend", leaf: "spend" },
            },
        ],
        outputs: [{ name: "o", value: { from: "a" }, locking: { from: "a" } }],
    });
    const compile = (doc: Doc, singleOperatorKey = true) =>
        compileTemplate(decodeTemplate(doc), [], { singleOperatorKey });
    const server = { server: pub(1) };
    const owner = pub(4);
    const refused = (run: () => unknown, code: string, reason: RegExp) => {
        expect(run).toThrow(TemplateError);
        expect(run).toThrow(expect.objectContaining({ stage: "bind", code }));
        expect(run).toThrow(reason);
    };

    it("binds copies of the keys and values it checked", () => {
        const keys = { server: pub(1) };
        const value = pub(4);
        const bound = bindTemplate(compile(base()), keys, { owner: value });
        keys.server.fill(0);
        value.fill(0);
        expect(bound.keys.server).toEqual(pub(1));
        expect(bound.variables.owner).toEqual(pub(4));
        expect(Object.getPrototypeOf(bound.variables)).toBeNull();
    });

    const typed = (): Doc => {
        const doc = base();
        Object.assign(doc.variables, { n: "int", b: "bool", k: "pubkey", s: "signature" });
        return doc;
    };
    const valid = { owner, n: encodeInt(5), b: Uint8Array.of(1), k: pub(5), s: new Uint8Array(64) };

    it("binds canonical values of every type", () => {
        expect(() => bindTemplate(compile(typed()), server, valid)).not.toThrow();
    });

    it.each([
        ["an int as non-minimal bytes", "n", "0100", /bad number of 2 bytes/],
        ["an int beyond 2^53-1", "n", "00000000000020", /bad number of 7 bytes/],
        ["a bool of 2", "b", "02", /bool must be empty or 01/],
        ["a 32-byte pubkey", "k", "11".repeat(32), /pubkey must be a valid 33-byte key/],
        ["a 63-byte signature", "s", "00".repeat(63), /signature must be 64 bytes or empty/],
    ])("refuses %s", (_, name, value, reason) => {
        const run = () =>
            bindTemplate(compile(typed()), server, { ...valid, [name]: hex.decode(value) });
        refused(run, "invalid_variables", new RegExp(`variable "${name}": ${reason.source}`));
    });

    it("refuses a missing emulator key when the legacy operator leaves name it", () => {
        expect(() => bindTemplate(compile(base(), true), server, { owner })).not.toThrow();
        refused(
            () => bindTemplate(compile(base(), false), server, { owner }),
            "unsupported",
            /missing emulator key/,
        );
    });

    it("refuses a missing operator exit delay", () => {
        const exit = [
            "<OPERATOR_EXIT_DELAY>",
            "OP_CHECKSEQUENCEVERIFY",
            "OP_DROP",
            "<owner>",
            "OP_CHECKSIG",
        ];
        refused(
            () => bindTemplate(compile(base(exit)), server, { owner }),
            "unsupported",
            /missing operator exit delay/,
        );
    });

    it("refuses a given exit delay that is no BIP68 sequence", () => {
        refused(
            () => bindTemplate(compile(base()), { ...server, exitDelay: 600n }, { owner }),
            "unsupported",
            /operator exit delay: .*600s must be a multiple of 512 seconds/,
        );
    });

    it("refuses a service key that is not a compressed key", () => {
        refused(
            () => bindTemplate(compile(base()), { server: pub(1).subarray(1) }, { owner }),
            "unsupported",
            /operator key: pubkey must be a valid 33-byte key/,
        );
    });

    it.each([
        [
            "an expiry lead of 0",
            { lead: encodeInt(0), fee: encodeInt(1) },
            /"lead" must be in 1\.\.4294967295/,
        ],
        [
            "a negative fee cap",
            { lead: encodeInt(60), fee: encodeInt(-1) },
            /"fee" must be in 0\.\.9007199254740991/,
        ],
    ])("refuses %s", (_, values, reason) => {
        const doc = base();
        Object.assign(doc.variables, { lead: "int", fee: "int" });
        doc.fees = { from: "a", max: "<fee>" };
        doc.delegation = { schedule: { a: { before_expiry_seconds: "<lead>" } } };
        refused(
            () => bindTemplate(compile(doc), server, { owner, ...values }),
            "invalid_variables",
            reason,
        );
    });
});

describe("build", () => {
    type Doc = Record<string, any>;
    const pub = (n: number) => secp256k1.getPublicKey(new Uint8Array(32).fill(n), true);
    const server = pub(1);
    const owner = pub(4);
    const multisig = ["<owner>", "OP_CHECKSIGVERIFY", "<OPERATOR_KEY>", "OP_CHECKSIG"];
    const input = (name: string, asm: string[], extra: Doc = {}): Doc => ({
        name,
        contract: {
            definition: {
                contractName: "C",
                constructorInputs: [{ name: "owner", type: "pubkey" }],
                functions: [
                    {
                        name: "f",
                        leaves: [
                            {
                                name: "l",
                                asm,
                                witness: [
                                    { name: "sig", type: "signature", encoding: "schnorr-64" },
                                ],
                            },
                        ],
                    },
                ],
            },
            arguments: { owner: "<owner>" },
        },
        spend: { function: "f", leaf: "l" },
        ...extra,
    });
    /** Each input pays its own output back to its contract. */
    const doc = (type: string, inputs: Doc[], extra: Doc = {}): Doc => ({
        format: "template/v1",
        type,
        variables: { owner: "pubkey" },
        inputs,
        outputs: inputs.map((i) => ({
            name: `to_${i.name}`,
            value: { from: i.name },
            locking: { from: i.name },
        })),
        ...extra,
    });
    /** A source paying `amount` to the contract of input `slot`, its transaction carrying `packets`. */
    const fund = (d: Doc, slot: number, amount = 10_000n, packets: ExtensionPacket[] = []) => {
        const t = compileTemplate(decodeTemplate(d), [], { singleOperatorKey: true });
        const args = new Map([["owner", { type: "pubkey", raw: owner }]]);
        const { pkScript } = deriveContract(t.inputs[slot].contract.definition, args, { server });
        const tx = new Transaction();
        tx.addInput({ txid: new Uint8Array(32).fill(slot + 1), index: 0 });
        tx.addOutput({ script: pkScript, amount });
        if (packets.length > 0) tx.addOutput(Extension.create(packets).txOut());
        return { txid: tx.id, vout: 0, tx: hex.encode(tx.unsignedTx), amount };
    };
    const build = (
        d: Doc,
        fee: { dust?: bigint; onchainFeeRate?: number } = {},
        sources = d.inputs.map((_: Doc, slot: number) => fund(d, slot)),
        variables: Record<string, Uint8Array> = {},
    ) =>
        buildTemplate({
            document: d,
            artifacts: [],
            keys: { server },
            variables: { owner, ...variables },
            sources,
            fee: { dust: 0n, ...fee },
            singleOperatorKey: true,
        });
    const refused = (run: Promise<unknown>, code: string, reason: RegExp) =>
        expect(run).rejects.toMatchObject({
            name: "TemplateError",
            stage: "build",
            code,
            message: expect.stringMatching(reason),
        });

    it("sequences only the input a virtual spend takes through a CLTV multisig leaf", async () => {
        const cltv = ["800000", "OP_CHECKLOCKTIMEVERIFY", "OP_DROP", ...multisig];
        const { tx } = await build(doc("virtual", [input("a", cltv), input("b", multisig)]));
        expect(tx.lockTime).toBe(800_000);
        expect([0, 1].map((i) => tx.getInput(i).sequence)).toEqual([0xfffffffe, 0xffffffff]);
    });

    it("reveals the covenant that tweaks the operator key in a leaf the spend does not take", async () => {
        const d = doc("virtual", [input("a", multisig)]);
        d.inputs[0].contract.definition.functions.push({
            name: "cov",
            arkade: { inputs: [], asm: ["OP_1"] },
            leaves: [{ name: "cov", asm: ["<OPERATOR_KEY:cov>", "OP_CHECKSIG"], witness: [] }],
        });
        const { tx } = await build(d);
        expect(getArkPsbtFields(tx, 0, OperatorKeyTweak)).toEqual([
            [arkadeScriptHash(Uint8Array.of(0x51))],
        ]);
    });

    it("puts a covenant's first argument on top of its emulator stack", async () => {
        const d = doc("virtual", [input("a", multisig)]);
        d.inputs[0].contract.definition.functions.push({
            name: "cov",
            arkade: {
                inputs: [
                    { name: "x", type: "int" },
                    { name: "y", type: "int" },
                ],
                asm: ["OP_ADD", "OP_3", "OP_EQUAL"],
            },
            leaves: [{ name: "cov", asm: ["<OPERATOR_KEY:cov>", "OP_CHECKSIG"], witness: [] }],
        });
        d.inputs[0].spend = { function: "cov", leaf: "cov", arguments: [1, 2] };
        const { tx } = await build(d);
        const [entry] = Extension.fromTx(tx).getEmulatorPacket()?.entries ?? [];
        // The Executor reverses the arguments into a witness: count 2, then 02, then 01.
        expect(hex.encode(entry.witness as Uint8Array)).toBe("0201020101");
    });

    it("refuses a stated locktime below the spent leaf's", async () => {
        const cltv = ["100", "OP_CHECKLOCKTIMEVERIFY", "OP_DROP", "<owner>", "OP_CHECKSIG"];
        const d = doc("onchain", [input("a", cltv)], { locktime: 99 });
        await refused(build(d), "ineligible", /locktime 99 is not accepted by the spent leaves/);
    });

    it("refuses a stated sequence the spent leaf's CSV rejects", async () => {
        const csv = ["144", "OP_CHECKSEQUENCEVERIFY", "OP_DROP", "<owner>", "OP_CHECKSIG"];
        const d = doc("onchain", [input("a", csv, { sequence: 100 })]);
        await refused(
            build(d),
            "ineligible",
            /input "a": sequence 100 is not accepted by its leaf/,
        );
    });

    it("leaves nothing for the fee once an each output takes its input's remainder", async () => {
        const d = doc("onchain", [input("a", multisig)], { fees: { from: "a", max: 1000 } });
        d.outputs[0].each = "a";
        await refused(
            build(d, { onchainFeeRate: 1 }),
            "unaffordable",
            /input "a" cannot pay fee \d+/,
        );
    });

    const cap = { from: "a", max: 1000 };
    it.each([
        ["an output below dust", cap, 20_000n, 1, /"to_a" holds \d+, minimum 20000/],
        ["a fee above the cap", { from: "a", max: 1 }, 0n, 1, /fee \d+ exceeds the cap 1/],
        [
            "a fee the template does not pay",
            undefined,
            0n,
            1,
            /the template pays no fee, asked \d+/,
        ],
        [
            "a fee rate whose fee is no safe integer",
            cap,
            0n,
            1e300,
            /on-chain fee of \d+ vB at 1e\+300 sat\/vB is out of range/,
        ],
    ])("refuses %s", async (_, fees, dust, onchainFeeRate, reason) => {
        const d = doc("onchain", [input("a", multisig)], fees && { fees });
        await refused(build(d, { onchainFeeRate, dust }), "unaffordable", reason);
    });

    it.each([
        ["33 bytes", "00".repeat(33)],
        ["uppercase hex", "AB".repeat(34)],
        ["an odd number of digits", "0".repeat(67)],
    ])("refuses a source asset id of %s", async (_, id) => {
        const d = doc("virtual", [input("a", multisig)]);
        const source = { ...fund(d, 0), assets: [{ id, amount: 1n }] };
        await refused(
            build(d, {}, [source]),
            "ineligible",
            /input "a" holds an asset id that is not 34 bytes of lowercase hex/,
        );
    });

    it("refuses a contract argument that resolves to a non-canonical value", async () => {
        const d = doc("virtual", [input("a", multisig)]);
        d.variables.half = "bytes";
        d.inputs[0].contract.definition.constructorInputs.push({ name: "next", type: "bytes32" });
        d.inputs[0].contract.arguments.next = "<half>00";
        const run = buildTemplate({
            document: d,
            artifacts: [],
            keys: { server },
            variables: { owner, half: new Uint8Array(30) },
            sources: [fund(doc("virtual", [input("a", multisig)]), 0)],
            fee: { dust: 0n },
            singleOperatorKey: true,
        });
        await refused(run, "ineligible", /input "a": argument "next": bytes32 must be 32 bytes/);
    });

    it("refuses a source paying another script", async () => {
        const d = doc("virtual", [input("a", multisig)]);
        const other = fund(doc("virtual", [input("a", ["<owner>", "OP_CHECKSIG"])]), 0);
        await refused(
            build(d, {}, [other]),
            "ineligible",
            /input "a": source script differs from the contract/,
        );
    });

    describe("expressions", () => {
        const bytes = (d: Doc, locking: string) => {
            d.variables.k = "bytes";
            d.outputs[0].locking = locking;
            return d;
        };
        const withK = (d: Doc) => build(d, {}, undefined, { k: Uint8Array.of(0) });

        vmIt("runs in an output locking", async () => {
            const d = bytes(doc("virtual", [input("a", multisig)]), "5120$(<k> OP_SHA256)");
            const { tx } = await withK(d);
            expect(hex.encode(tx.getOutput(0).script!)).toBe(
                "5120" + hex.encode(sha256(Uint8Array.of(0))),
            );
        });

        vmIt("sees the coin it runs for", async () => {
            const d = doc("virtual", [input("a", multisig)]);
            d.outputs[0].value = [
                {
                    from: "a",
                    amount: "$(OP_PUSHCURRENTINPUTINDEX OP_INSPECTINPUTVALUE 1000 OP_SUB)",
                },
            ];
            d.outputs.push({ name: "rest", value: { from: "a" }, locking: { from: "a" } });
            const { tx } = await build(d);
            expect(tx.getOutput(0).amount).toBe(9_000n);
        });

        vmIt("reads the shifted input and the expiry of a proof's source", async () => {
            const d = doc("proof", [input("a", multisig)]);
            d.outputs[0].value = [
                { from: "a", amount: "$(OP_PUSHCURRENTINPUTINDEX OP_PUSHEXPIRY OP_ADD)" },
            ];
            d.outputs.push({ name: "rest", value: { from: "a" }, locking: { from: "a" } });
            const sources = [{ ...fund(d, 0), expiry: 5_000 }];
            const { tx } = await build(d, {}, sources);
            expect(tx.getOutput(0).amount).toBe(5_001n);
        });

        vmIt("refuses an expression that leaves two items", async () => {
            const d = doc("virtual", [input("a", multisig)]);
            d.outputs[0].value = [{ from: "a", amount: "$(1 2)" }];
            d.outputs.push({ name: "rest", value: { from: "a" }, locking: { from: "a" } });
            await refused(build(d), "ineligible", /expression: stack holds 2 elements/);
        });

        vmIt("refuses a malformed source asset id before an expression reads it", async () => {
            const d = bytes(doc("virtual", [input("a", multisig)]), "5120$(<k> OP_SHA256)");
            const source = { ...fund(d, 0), assets: [{ id: "zz", amount: 1n }] };
            await refused(
                build(d, {}, [source], { k: Uint8Array.of(0) }),
                "ineligible",
                /input "a" holds an asset id/,
            );
        });

        vmIt("carries the VM's error", async () => {
            const d = doc("virtual", [input("a", multisig)]);
            d.outputs[0].value = [{ from: "a", amount: "$(OP_0 OP_VERIFY 1)" }];
            d.outputs.push({ name: "rest", value: { from: "a" }, locking: { from: "a" } });
            await refused(build(d), "ineligible", /expression: OP_VERIFY failed/);
        });
    });

    describe("assets", () => {
        const [ctrl, token, debit, tokenCtrl] = ["11", "22", "33", "44"].map(
            (b) => `${b.repeat(32)}0000`,
        );
        const holding = (d: Doc, assets: { id: string; amount: bigint }[]) => ({
            ...fund(d, 0),
            assets,
        });
        const packetOf = (tx: Transaction) => Extension.fromTx(tx).getAssetPacket() as Packet;

        it("mints a new asset under the control asset its input keeps", async () => {
            const d = doc("virtual", [input("booth", multisig)], {
                issues: [{ name: "ticket", control: "<ctrl>", metadata: { name: "5469636b6574" } }],
            });
            Object.assign(d.variables, { ctrl: "asset", buyer: "bytes32" });
            d.outputs = [
                {
                    name: "booth_next",
                    value: { from: "booth" },
                    locking: { from: "booth" },
                    assets: [{ from: "booth" }],
                },
                {
                    name: "sold",
                    value: { from: "booth", amount: 330 },
                    locking: "5120<buyer>",
                    assets: [{ issue: "ticket", amount: 1 }],
                },
            ];
            const { tx } = await build(d, {}, [holding(d, [{ id: ctrl, amount: 1n }])], {
                ctrl: hex.decode(ctrl),
                buyer: pub(5).subarray(1),
            });
            expect([0, 1].map((i) => tx.getOutput(i).amount)).toEqual([9_670n, 330n]);
            const id = AssetId.fromString(ctrl);
            const name = Metadata.create(utf8.decode("name"), utf8.decode("Ticket"));
            const ticket = [AssetOutput.create(1, 1)];
            const kept = [AssetInput.create(0, 1)];
            const expected = Packet.create([
                AssetGroup.create(null, AssetRef.fromId(id), [], ticket, [name]),
                AssetGroup.create(id, null, kept, [AssetOutput.create(0, 1)], []),
            ]);
            expect(packetOf(tx).toString()).toBe(expected.toString());
        });

        it("mints more of an existing asset and burns another", async () => {
            const d = doc("virtual", [input("vault", multisig)], {
                issues: [{ name: "supply", asset: "<token>" }],
                burns: [{ from: "vault", asset: "<debit>", amount: "<amount>" }],
            });
            Object.assign(d.variables, { token: "asset", debit: "asset", amount: "int" });
            d.outputs[0].assets = [{ issue: "supply", amount: "<amount>" }, { from: "vault" }];
            const source = holding(d, [
                { id: debit, amount: 10n },
                { id: tokenCtrl, amount: 1n },
            ]);
            const { tx } = await build(d, {}, [source], {
                token: hex.decode(token),
                debit: hex.decode(debit),
                amount: Uint8Array.of(3),
            });
            const { groups } = packetOf(tx);
            expect(groups.map((g) => g.assetId?.toString())).toEqual([token, debit, tokenCtrl]);
            const moves = groups.map((g) => [
                g.inputs.map((i) => [i.vin, i.amount]),
                g.outputs.map((o) => [o.vout, o.amount]),
            ]);
            expect(moves).toEqual([
                [[], [[0, 3n]]],
                [[[0, 10n]], [[0, 7n]]],
                [[[0, 1n]], [[0, 1n]]],
            ]);
        });

        it("refers a new asset's control to another new asset by its group", async () => {
            const d = doc("virtual", [input("a", multisig)], {
                issues: [
                    { name: "ticket", control: { issue: "ctrl" } },
                    { name: "supply", asset: "<token>" },
                    { name: "ctrl" },
                ],
            });
            d.variables.token = "asset";
            d.outputs[0].assets = [
                { issue: "ticket", amount: 5 },
                { issue: "supply", amount: 4 },
                { issue: "ctrl", amount: 1 },
            ];
            const { tx } = await build(d, {}, undefined, { token: hex.decode(token) });
            const { groups } = packetOf(tx);
            expect(groups.map((g) => g.assetId?.toString())).toEqual([undefined, undefined, token]);
            expect(groups[0].controlAsset?.toString()).toBe(AssetRef.fromGroupIndex(1).toString());
        });

        it("refuses an asset left without a route", async () => {
            const d = doc("virtual", [input("a", multisig)]);
            await refused(
                build(d, {}, [holding(d, [{ id: ctrl, amount: 5n }])]),
                "ineligible",
                /input "a" has 5 of asset (11){32}0000 without a route/,
            );
        });

        it("refuses a fixed route above what the input holds", async () => {
            const d = doc("virtual", [input("a", multisig)]);
            d.variables.tok = "asset";
            d.outputs[0].assets = [{ from: "a", asset: "<tok>", amount: 6 }];
            await refused(
                build(d, {}, [holding(d, [{ id: ctrl, amount: 5n }])], { tok: hex.decode(ctrl) }),
                "ineligible",
                /output "to_a" draws 6 of asset (11){32}0000, input "a" holds 5/,
            );
        });

        const packet7 = new UnknownPacket(7, Uint8Array.of(1));
        const withRules = (packets: Doc) => doc("virtual", [input("a", multisig)], { packets });

        it("copies a source packet into the extension", async () => {
            const d = withRules({ rules: [{ type: 7, action: "copy", from: "a" }] });
            const { tx } = await build(d, {}, [fund(d, 0, 10_000n, [packet7])]);
            const copied = Extension.fromTx(tx).getPacketByType(7)?.serialize();
            expect(copied).toEqual(Uint8Array.of(1));
        });

        it("writes the emitted packets by type, then the advertisement", async () => {
            const target = "ab".repeat(32);
            const d = withRules({
                rules: [
                    { type: 9, action: "emit", from: "a", data: "03" },
                    { type: 7, action: "emit", from: "a", data: "0102" },
                ],
                advertise: [{ template: target, outputs: ["to_a"] }],
            });
            const { tx } = await build(d);
            const packets = Extension.fromTx(tx)
                .getPackets()
                .map((p) => [p.type(), hex.encode(p.serialize())]);
            const advert = advertisement([{ template: hex.decode(target), outputs: [0] }]);
            expect(packets).toEqual([
                [7, "0102"],
                [9, "03"],
                [5, hex.encode(advert)],
            ]);
        });

        it("advertises self as the template id", async () => {
            const d = doc("virtual", [input("a", multisig)], {
                packets: { advertise: [{ template: "self", outputs: ["to_a"] }] },
                delegation: { schedule: { a: { before_expiry_seconds: 1024 } } },
            });
            d.variables = {};
            d.inputs[0].contract.arguments.owner = hex.encode(owner);
            d.inputs[0].contract.definition.functions[0].leaves[0].witness[0].injected = true;
            const { tx } = await buildTemplate({
                document: d,
                artifacts: [],
                keys: { server },
                variables: {},
                sources: [fund(d, 0)],
                fee: { dust: 0n },
                singleOperatorKey: true,
            });
            const body = Extension.fromTx(tx).getPacketByType(5)?.serialize() as Uint8Array;
            expect(templateId(d)).not.toBe(decodeTemplate(d).spendId);
            expect(hex.encode(body.subarray(3, 35))).toBe(templateId(d));
        });

        it("refuses to copy a packet the source lacks", async () => {
            const d = withRules({ rules: [{ type: 7, action: "copy", from: "a" }] });
            await refused(build(d), "ineligible", /input "a" has no packet 7 to copy/);
        });

        it("refuses to emit an empty packet", async () => {
            const d = withRules({ rules: [{ type: 7, action: "emit", from: "a", data: "" }] });
            await refused(build(d), "ineligible", /packet 7 is empty/);
        });

        it("refuses a source packet no rule handles when told to reject it", async () => {
            const d = withRules({ unmatched: "reject" });
            await refused(
                build(d, {}, [fund(d, 0, 10_000n, [packet7])]),
                "ineligible",
                /source [0-9a-f]{64}:0 carries packet 7 that no rule handles/,
            );
        });

        it("drops a source packet no rule handles by default", async () => {
            const d = doc("virtual", [input("a", multisig)]);
            const { extension } = await build(d, {}, [fund(d, 0, 10_000n, [packet7])]);
            expect(extension).toBe(-1);
        });

        it("never counts a source's asset, emulator or advertisement packet", async () => {
            const d = withRules({ unmatched: "reject" });
            const generated = [
                Packet.create([AssetGroup.create(null, null, [], [AssetOutput.create(0, 1)], [])]),
                EmulatorPacket.create([{ vin: 0, script: Uint8Array.of(0x51) }]),
                new UnknownPacket(
                    5,
                    advertisement([{ template: new Uint8Array(32), outputs: [0] }]),
                ),
            ];
            const { extension } = await build(d, {}, [fund(d, 0, 10_000n, generated)]);
            expect(extension).toBe(-1);
        });

        it("encodes an advertisement, its records ordered by their lowest output", () => {
            const [a, b] = [0xaa, 0xbb].map((n) => new Uint8Array(32).fill(n));
            expect(hex.encode(advertisement([{ template: a, outputs: [1, 0] }]))).toBe(
                `012400${hex.encode(a)}01000000`,
            );
            const records = [
                { template: a, outputs: [3] },
                { template: b, outputs: [4, 2] },
            ];
            expect(hex.encode(advertisement(records))).toBe(
                `012400${hex.encode(b)}04000200` + `2200${hex.encode(a)}0300`,
            );
        });
    });
});
