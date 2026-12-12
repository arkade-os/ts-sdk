import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { hex } from "@scure/base";
import { canonicalJson, parseJson, toJson } from "../src/arkade/template/json";
import { parseDefinition, readArtifact } from "../src/arkade/template/definition";
import { decodeTemplate } from "../src/arkade/template/document";
import { compileTemplate } from "../src/arkade/template/compile";
import {
    checkExpression,
    isContextFree,
    parseByteTemplate,
    templateNames,
} from "../src/arkade/template/expression";
import { TemplateError } from "../src/arkade/template/types";
import { artifactId, templateId } from "../src/template";
import {
    DEFAULT_TEMPLATE_IDS,
    UNIFIED_CLAIM_TEMPLATE_ID,
    UNIFIED_ONCHAIN_CLAIM_TEMPLATE_ID,
    defaultTemplateId,
} from "../src/script/executor/executorTemplate";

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
