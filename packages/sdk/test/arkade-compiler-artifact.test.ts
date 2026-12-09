import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";

import {
    instantiatedContracts,
    programFromArtifact,
    type CompilerArtifact,
    type ContractDebugInfo,
} from "../src/arkade/artifact";
import {
    ArkadeProgramScript,
    parseProgram,
    deserializeArkadeContractParams,
    serializeArkadeContractParams,
    rewriteToTweakedOperatorKey,
    stringifyProgram,
    type ArkadeParamValue,
    type Program,
} from "../src/arkade/program";
import { ArkadeScript } from "../src/arkade/script";
import { computeArkadeScriptPublicKey } from "../src/arkade/tweak";
import { VtxoScript } from "../src/script/base";
import { CSVMultisigTapscript, MultisigTapscript } from "../src/script/tapscript";
import { networks } from "../src/networks";

const artifact: CompilerArtifact = JSON.parse(
    readFileSync(new URL("./fixtures/arkadec/escrow.artifact.json", import.meta.url), "utf8"),
);

const key = (byte: number) => new Uint8Array(32).fill(byte);
const SERVER_KEY = key(0x01);
const EMULATOR_KEY = hex.decode(`02${"02".repeat(32)}`);
const ARGS: Record<string, ArkadeParamValue> = {
    partyAPk: key(0x04),
    partyBPk: key(0x05),
    oraclePk: key(0x06),
    oracleMessageHash: key(0x7a),
    partyAScript: key(0xa1),
    partyBScript: key(0xb2),
    settlementAmount: 500_000n,
    timeoutHeight: 900_000n,
    exit: 1_008n,
    server: SERVER_KEY,
};

const collab = (name: string, prefix: string[] = []) => ({
    name,
    asm: [...prefix, "<SERVER_KEY>", "OP_CHECKSIGVERIFY", `<EMULATOR_KEY:${name}>`, "OP_CHECKSIG"],
});

function assemble(tokens: string[], extra: Record<string, Uint8Array> = {}): Uint8Array {
    return ArkadeScript.encode(
        tokens.map((token) => {
            if (token.startsWith("OP_")) {
                const base = token.slice(3);
                return base === "0" || /^([1-9]|1[0-6])$/.test(base) ? token : base;
            }
            if (token.startsWith("<") && token.endsWith(">")) {
                const value = extra[token.slice(1, -1)] ?? ARGS[token.slice(1, -1)];
                if (value === undefined) throw new Error(`unbound ${token}`);
                return value instanceof Uint8Array ? value : BigInt(value);
            }
            return token.startsWith("0x") ? hex.decode(token.slice(2)) : BigInt(token);
        }) as never,
    );
}

const demo = (extra: Record<string, unknown> = {}): CompilerArtifact =>
    ({
        contractName: "T",
        constructorInputs: [],
        functions: [
            { name: "spend", leaves: [{ name: "spend", asm: ["<SERVER_KEY>", "OP_CHECKSIG"] }] },
        ],
        ...extra,
    }) as CompilerArtifact;

describe("reading an arkadec artifact", () => {
    it.each([
        ["pubkey", key(4)],
        ["signature", new Uint8Array(64)],
        ["bytes", new Uint8Array(3)],
        ["bytes20", new Uint8Array(20)],
        ["bytes32", key(5)],
        ["asset", key(6)],
        ["int", 42n],
        ["bool", 1n],
        ["AssetGroup", 2n],
    ] as const)(
        "preserves native %s declarations through import and persistence",
        (type, value) => {
            const program = programFromArtifact(
                demo({
                    formatVersion: 1,
                    constructorInputs: [{ name: "value", type }],
                    functions: [
                        {
                            name: "spend",
                            arkade: { inputs: [{ name: "input", type }], asm: ["OP_1"] },
                            leaves: [collab("spend")],
                        },
                    ],
                }),
                { singleOperatorKey: false },
            );
            expect(program.params![0]).toEqual({ name: "value", type });
            expect(program.functions.spend.arkadeScript?.inputs).toEqual([{ name: "input", type }]);
            const keys = { operatorKey: SERVER_KEY, emulatorKey: EMULATOR_KEY };
            const args = { value, operatorKey: SERVER_KEY };
            const script = new ArkadeProgramScript(program, args, keys);
            const restored = deserializeArkadeContractParams(
                serializeArkadeContractParams({ program, args, ...keys }),
            );
            expect(restored.program).toEqual(program);
            expect(restored.args).toEqual(args);
            expect(new ArkadeProgramScript(restored.program, restored.args, keys).pkScript).toEqual(
                script.pkScript,
            );
        },
    );

    it("parseProgram points at the reader for the array shape", () => {
        expect(() => parseProgram(artifact as never)).toThrow(/programFromArtifact/);
    });

    it("reads the escrow artifact into the same program and the same bytes", () => {
        expect(artifact.formatVersion).toBe(1);
        expect(
            artifact.functions.every((group) =>
                group.leaves.every((leaf) => Array.isArray(leaf.witness)),
            ),
        ).toBe(true);
        const program = programFromArtifact(artifact, { singleOperatorKey: false });
        expect(program.version).toBe(1);
        expect(Object.keys(program.functions)).toEqual(["complete", "cancel", "unilateral"]);
        expect(program.functions.unilateral.tapscript).toMatchObject({
            signers: ["$partyAPk", "$partyBPk"],
            csv: { type: "sequence", value: "$exit" },
        });
        const script = new ArkadeProgramScript(program, ARGS, {
            operatorKey: SERVER_KEY,
            emulatorKey: EMULATOR_KEY,
        });
        for (const compiled of script.compiled) {
            const found = artifact.functions.find((g) => g.name === compiled.def.group)!;
            const extra: Record<string, Uint8Array> = { SERVER_KEY };
            if (compiled.arkadeScript) {
                extra[`EMULATOR_KEY:${compiled.def.group}`] = computeArkadeScriptPublicKey(
                    EMULATOR_KEY,
                    compiled.arkadeScript,
                );
                expect(hex.encode(compiled.arkadeScript)).toBe(
                    hex.encode(assemble(found.arkade!.asm)),
                );
            }
            expect(hex.encode(compiled.leafScript)).toBe(
                hex.encode(assemble(found.leaves[0].asm, extra)),
            );
        }
        expect(script.address(networks.bitcoin.hrp, SERVER_KEY).encode()).toBe(
            "ark1qqqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqykuzqulnz07mglnukt7crj22pg7t8vey9lyqdxq2dr5w5y003ew4flny",
        );
    });

    it("reads 0.1.0 default leaves into the same escrow program", () => {
        const operator: CompilerArtifact = {
            ...artifact,
            functions: artifact.functions.map((group) =>
                group.arkade
                    ? {
                          ...group,
                          leaves: [
                              {
                                  name: group.name,
                                  witness: [
                                      {
                                          name: "operatorSig",
                                          type: "signature",
                                          encoding: "schnorr-64",
                                          injected: true,
                                      },
                                  ],
                                  asm: [`<OPERATOR_KEY:${group.name}>`, "OP_CHECKSIG"],
                              },
                          ],
                      }
                    : group,
            ),
        };
        expect(programFromArtifact(operator, { singleOperatorKey: false })).toEqual(
            programFromArtifact(artifact, { singleOperatorKey: false }),
        );
    });

    it.each([
        [
            "between other keys",
            ["<owner>", "<OPERATOR_KEY:claim>", "<taker>"],
            ["<owner>", "<SERVER_KEY>", "<EMULATOR_KEY:claim>", "<taker>"],
            [],
        ],
        [
            "beside the untweaked key",
            ["<OPERATOR_KEY>", "<OPERATOR_KEY:claim>"],
            ["<SERVER_KEY>", "<EMULATOR_KEY:claim>"],
            [],
        ],
        [
            "beside the rc.1 server key",
            ["<SERVER_KEY>", "<OPERATOR_KEY:claim>"],
            ["<SERVER_KEY>", "<EMULATOR_KEY:claim>"],
            [],
        ],
        [
            "in a CSV leaf",
            ["<owner>", "<OPERATOR_KEY:claim>"],
            ["<owner>", "<EMULATOR_KEY:claim>"],
            ["144", "OP_CHECKSEQUENCEVERIFY", "OP_DROP"],
        ],
    ])("reads an operator key %s like its rc.1 leaf", (_label, keys, legacy, timelock) => {
        const read = (operands: string[]) =>
            programFromArtifact(
                demo({
                    constructorInputs: [
                        { name: "owner", type: "pubkey" },
                        { name: "taker", type: "pubkey" },
                    ],
                    functions: [
                        {
                            name: "claim",
                            arkade: { inputs: [], asm: ["OP_1"] },
                            leaves: [
                                {
                                    name: "claim",
                                    asm: [
                                        ...timelock,
                                        ...operands.flatMap((operand, i) => [
                                            operand,
                                            i === operands.length - 1
                                                ? "OP_CHECKSIG"
                                                : "OP_CHECKSIGVERIFY",
                                        ]),
                                    ],
                                },
                            ],
                        },
                    ],
                }),
                { singleOperatorKey: false },
            );
        expect(read(keys)).toEqual(read(legacy));
    });

    it("reads a 0.1.0 constructor key named SERVER_KEY as that key, not the server", () => {
        const program = programFromArtifact(
            demo({
                constructorInputs: [{ name: "SERVER_KEY", type: "pubkey" }],
                functions: [
                    {
                        name: "claim",
                        arkade: { inputs: [], asm: ["<SERVER_KEY>", "OP_DROP", "OP_1"] },
                        leaves: [
                            {
                                name: "claim",
                                asm: [
                                    "<SERVER_KEY>",
                                    "OP_CHECKSIGVERIFY",
                                    "<OPERATOR_KEY:claim>",
                                    "OP_CHECKSIG",
                                ],
                            },
                        ],
                    },
                    {
                        name: "exit",
                        leaves: [
                            {
                                name: "exit",
                                asm: [
                                    "<SERVER_KEY>",
                                    "OP_CHECKSIGVERIFY",
                                    "<OPERATOR_KEY>",
                                    "OP_CHECKSIG",
                                ],
                            },
                        ],
                    },
                ],
            }),
            { singleOperatorKey: false },
        );
        expect(program.params?.map((param) => param.name)).toEqual(["SERVER_KEY", "operatorKey"]);
        expect(program.functions.claim.arkadeScript?.asm[0]).toBe("$SERVER_KEY");
        expect(program.functions.claim.tapscript).toMatchObject({
            signers: ["$SERVER_KEY", "$operatorKey"],
            emulator: "claim",
            emulatorIndex: 2,
        });
        expect(program.functions.exit.tapscript.signers).toEqual(["$SERVER_KEY", "$operatorKey"]);
    });

    it("keeps every leaf in a multi-leaf covenant group", () => {
        const program = programFromArtifact(
            demo({
                functions: [
                    {
                        name: "spend",
                        arkade: { inputs: [], asm: ["OP_1"] },
                        leaves: [
                            collab("spend"),
                            {
                                ...collab("spend", ["10", "OP_CHECKSEQUENCEVERIFY", "OP_DROP"]),
                                name: "late",
                            },
                        ],
                    },
                ],
            }),
            { singleOperatorKey: false },
        );
        expect(Object.keys(program.functions)).toEqual(["spend", "late"]);
        expect(program.functions.late.tapscript.csv).toEqual({
            type: "blocks",
            value: 10n,
        });
    });

    const csvLeaf = (literal: string) => [
        literal,
        "OP_CHECKSEQUENCEVERIFY",
        "OP_DROP",
        "<SERVER_KEY>",
        "OP_CHECKSIG",
    ];
    const csvDemo = (literal: string) =>
        demo({ functions: [{ name: "exit", leaves: [{ name: "exit", asm: csvLeaf(literal) }] }] });

    const csvParamDemo = demo({
        constructorInputs: [{ name: "exitDelay", type: "int" }],
        functions: [{ name: "exit", leaves: [{ name: "exit", asm: csvLeaf("<exitDelay>") }] }],
    });

    it.each([0n, 144n, 65_535n, 4_194_304n, 4_194_472n, 4_259_839n])(
        "binds canonical CSV sequence %s without changing the leaf or address",
        (exitDelay) => {
            const program = programFromArtifact(csvParamDemo, { singleOperatorKey: false });
            expect(program.functions.exit.tapscript.csv).toEqual({
                type: "sequence",
                value: "$exitDelay",
            });
            const script = new ArkadeProgramScript(
                program,
                { exitDelay, server: SERVER_KEY },
                { operatorKey: SERVER_KEY, emulatorKey: EMULATOR_KEY },
            );
            const expectedLeaf = assemble(csvLeaf(exitDelay.toString()), { SERVER_KEY });
            expect(hex.encode(script.compiled[0].leafScript)).toBe(hex.encode(expectedLeaf));
            expect(script.address(networks.bitcoin.hrp, SERVER_KEY).encode()).toBe(
                new VtxoScript([expectedLeaf]).address(networks.bitcoin.hrp, SERVER_KEY).encode(),
            );
        },
    );

    it.each([-1n, 65_536n, 86_016n, 0x800000n, 0x80000000n, 0x100000000n])(
        "refuses noncanonical bound CSV sequence %s with parameter context",
        (exitDelay) => {
            expect(
                () =>
                    new ArkadeProgramScript(
                        programFromArtifact(csvParamDemo, { singleOperatorKey: false }),
                        { exitDelay, server: SERVER_KEY },
                        { operatorKey: SERVER_KEY, emulatorKey: EMULATOR_KEY },
                    ),
            ).toThrow(/\$exitDelay.*canonical BIP68 sequence/);
        },
    );

    it("preserves the two-owner compiler exit leaf and its address for an encoded seconds delay", () => {
        const exitAsm = [
            "<exitDelay>",
            "OP_CHECKSEQUENCEVERIFY",
            "OP_DROP",
            "<senderKey>",
            "OP_CHECKSIGVERIFY",
            "<operatorSignerKey>",
            "OP_CHECKSIG",
        ];
        const program = programFromArtifact(
            demo({
                constructorInputs: [
                    { name: "exitDelay", type: "int" },
                    { name: "senderKey", type: "pubkey" },
                    { name: "operatorSignerKey", type: "pubkey" },
                ],
                functions: [{ name: "exit", leaves: [{ name: "exit", asm: exitAsm }] }],
            }),
            { singleOperatorKey: false },
        );
        const senderKey = key(0x04);
        const operatorSignerKey = key(0x05);
        const script = new ArkadeProgramScript(
            program,
            { exitDelay: 4_194_472n, senderKey, operatorSignerKey, server: SERVER_KEY },
            { operatorKey: SERVER_KEY, emulatorKey: EMULATOR_KEY },
        );
        const expectedLeaf = assemble(
            exitAsm.map((token) => (token === "<exitDelay>" ? "4194472" : token)),
            { senderKey, operatorSignerKey },
        );
        expect(hex.encode(script.compiled[0].leafScript)).toBe(hex.encode(expectedLeaf));
        expect(script.address(networks.bitcoin.hrp, SERVER_KEY).encode()).toBe(
            new VtxoScript([expectedLeaf]).address(networks.bitcoin.hrp, SERVER_KEY).encode(),
        );
    });

    it.each([
        ["a block count", "144"],
        ["512-second units (bit 22 set)", "4194314"],
    ])("builds the artifact's own bytes for a CSV literal in %s", (_, literal) => {
        const program = programFromArtifact(csvDemo(literal), { singleOperatorKey: false });
        const keys = { operatorKey: SERVER_KEY, emulatorKey: EMULATOR_KEY };
        const script = new ArkadeProgramScript(program, { server: SERVER_KEY }, keys);
        expect(hex.encode(script.compiled[0].leafScript)).toBe(
            hex.encode(assemble(csvLeaf(literal), { SERVER_KEY })),
        );
    });

    it("refuses a CSV literal that is not a canonical BIP68 sequence", () => {
        expect(() => programFromArtifact(csvDemo("70000"), { singleOperatorKey: false })).toThrow(
            /'exit'.*70000/,
        );
    });

    const OWNER = key(0x07);
    const csvOwnerParamDemo = demo({
        constructorInputs: [
            { name: "exitDelay", type: "int" },
            { name: "owner", type: "pubkey" },
        ],
        functions: [
            {
                name: "exit",
                leaves: [
                    {
                        name: "exit",
                        asm: [
                            "<exitDelay>",
                            "OP_CHECKSEQUENCEVERIFY",
                            "OP_DROP",
                            "<owner>",
                            "OP_CHECKSIG",
                        ],
                    },
                ],
            },
        ],
    });
    const csvParamLeaf = (exitDelay: bigint) =>
        new ArkadeProgramScript(
            programFromArtifact(csvOwnerParamDemo, { singleOperatorKey: false }),
            { exitDelay, owner: OWNER, server: SERVER_KEY },
            { operatorKey: SERVER_KEY, emulatorKey: EMULATOR_KEY },
        ).compiled[0].leafScript;

    it("binds a $param CSV as the BIP68 sequence the compiler pushes", () => {
        const leaf = hex.encode(csvParamLeaf(4_194_472n));
        expect(leaf).toBe(
            hex.encode(
                CSVMultisigTapscript.encode({
                    timelock: { type: "seconds", value: 86_016n },
                    pubkeys: [OWNER],
                }).script,
            ),
        );
        // A third party assembling the artifact's raw operand derives the same address.
        expect(leaf).toBe(
            hex.encode(
                assemble(
                    ["4194472", "OP_CHECKSEQUENCEVERIFY", "OP_DROP", "<owner>", "OP_CHECKSIG"],
                    { owner: OWNER },
                ),
            ),
        );
    });

    it.each([0n, 144n, 65_535n])(
        "keeps the bytes a blocks-domain CSV parameter of %s already built",
        (blocks) => {
            expect(hex.encode(csvParamLeaf(blocks))).toBe(
                hex.encode(
                    CSVMultisigTapscript.encode({
                        timelock: { type: "blocks", value: blocks },
                        pubkeys: [OWNER],
                    }).script,
                ),
            );
        },
    );

    it.each([
        ["bits outside the value field", 86_016n],
        ["the disable flag", 0x80000000n],
    ])("refuses a CSV parameter sequence carrying %s", (_, sequence) => {
        expect(() => csvParamLeaf(sequence)).toThrow(/exitDelay.*canonical BIP68 sequence/);
    });

    it("reads hash conditions and flattens structs, natives and arrays", () => {
        const hash = programFromArtifact(
            demo({
                constructorInputs: [
                    { name: "owner", type: "pubkey" },
                    { name: "hash", type: "bytes32" },
                ],
                functions: [
                    {
                        name: "claim",
                        leaves: [
                            {
                                name: "claim",
                                witness: [
                                    { name: "preimage", type: "bytes" },
                                    { name: "ownerSig", type: "signature" },
                                ],
                                asm: [
                                    "OP_SHA256",
                                    "<hash>",
                                    "OP_EQUAL",
                                    "OP_VERIFY",
                                    "<owner>",
                                    "OP_CHECKSIG",
                                ],
                            },
                        ],
                    },
                ],
            }),
            { singleOperatorKey: false },
        ).functions.claim;
        expect(hash.tapscript).toMatchObject({
            asm: ["SHA256", "$hash", "EQUAL"],
            inputs: [{ name: "preimage", type: "bytes" }],
            witness: ["preimage"],
        });

        const program = programFromArtifact(
            demo({
                constructorInputs: [
                    { name: "policy", type: "Policy" },
                    { name: "point", type: "ECPoint" },
                    { name: "votes", type: "bool[2]" },
                    { name: "exit", type: "int" },
                ],
                structs: [
                    {
                        name: "Policy",
                        fields: [
                            { name: "owner", type: "pubkey" },
                            { name: "threshold", type: "int" },
                        ],
                    },
                ],
                functions: [
                    {
                        name: "spend",
                        arkade: {
                            inputs: [{ name: "request", type: "Policy" }],
                            asm: ["<policy.owner>", "OP_DROP"],
                        },
                        leaves: [collab("spend")],
                    },
                ],
            }),
            { singleOperatorKey: false },
        );
        expect(program.params).toEqual([
            { name: "policy.owner", type: "pubkey" },
            { name: "policy.threshold", type: "int" },
            { name: "point.x", type: "int" },
            { name: "point.y", type: "int" },
            { name: "votes.0", type: "bool" },
            { name: "votes.1", type: "bool" },
            { name: "exit", type: "int" },
            { name: "operatorKey", type: "pubkey" },
        ]);
        expect(program.functions.spend.arkadeScript?.witness).toEqual([
            "request.threshold",
            "request.owner",
        ]);
    });

    it.each(
        ["OP_SHA256", "OP_HASH160", "OP_HASH256", "OP_RIPEMD160"].flatMap((hash) =>
            [20, 32].flatMap((width) => [false, true].map((csv) => [hash, width, csv] as const)),
        ),
    )("preserves %s fixed-width %i hashlocks (CSV: %s)", (hash, width, csv) => {
        const asm = [
            "OP_SIZE",
            `${width}`,
            "OP_EQUALVERIFY",
            hash,
            "<hash>",
            "OP_EQUAL",
            "OP_VERIFY",
            ...(csv ? ["144", "OP_CHECKSEQUENCEVERIFY", "OP_DROP"] : []),
            "<SERVER_KEY>",
            "OP_CHECKSIG",
        ];
        const program = programFromArtifact(
            demo({
                formatVersion: 1,
                constructorInputs: [{ name: "hash", type: "bytes32" }],
                functions: [
                    {
                        name: "claim",
                        leaves: [
                            {
                                name: "claim",
                                asm,
                                witness: [{ name: "preimage", type: `bytes${width}` }],
                            },
                        ],
                    },
                ],
            }),
            { singleOperatorKey: false },
        );
        const script = new ArkadeProgramScript(
            program,
            { hash: ARGS.oracleMessageHash, server: SERVER_KEY },
            { operatorKey: SERVER_KEY },
        );
        expect(script.compiled[0].leafScript).toEqual(
            assemble(asm, { hash: ARGS.oracleMessageHash as Uint8Array, SERVER_KEY }),
        );
    });

    it("recursively flattens master native layouts and arrays of structs", () => {
        const program = programFromArtifact(
            demo({
                constructorInputs: [
                    { name: "entries", type: "AssetEntry[2]" },
                    { name: "lookup", type: "AssetLookup" },
                    { name: "spk", type: "ScriptPubKey" },
                    { name: "g2", type: "G2Point" },
                    { name: "group", type: "AssetGroup" },
                    { name: "policies", type: "Policy[2]" },
                ],
                structs: [{ name: "Policy", fields: [{ name: "owners", type: "Outpoint[2]" }] }],
                functions: [
                    {
                        name: "spend",
                        arkade: {
                            inputs: [{ name: "entries", type: "AssetEntry[2]" }],
                            asm: ["OP_1"],
                        },
                        leaves: [collab("spend")],
                    },
                ],
            }),
            { singleOperatorKey: false },
        );
        const names = program.params!.map((p) => p.name);
        expect(names).toEqual([
            "entries.0.assetId.txid",
            "entries.0.assetId.gidx",
            "entries.0.amount",
            "entries.1.assetId.txid",
            "entries.1.assetId.gidx",
            "entries.1.amount",
            "lookup.amount",
            "lookup.found",
            "spk.program",
            "spk.version",
            "g2.xC1",
            "g2.xC0",
            "g2.yC1",
            "g2.yC0",
            "group",
            "policies.0.owners.0.txid",
            "policies.0.owners.0.vout",
            "policies.0.owners.1.txid",
            "policies.0.owners.1.vout",
            "policies.1.owners.0.txid",
            "policies.1.owners.0.vout",
            "policies.1.owners.1.txid",
            "policies.1.owners.1.vout",
            "operatorKey",
        ]);
        expect(program.functions.spend.arkadeScript!.witness).toEqual(names.slice(0, 6).reverse());
    });

    it.each([
        [demo({ formatVersion: 2 }), /unsupported artifact format version/],
        [
            demo({
                functions: [
                    {
                        name: "exit",
                        leaves: [
                            {
                                name: "exit",
                                witness: [{ name: "owner", type: "pubkey" }],
                                asm: ["<owner>", "OP_CHECKSIG"],
                            },
                        ],
                    },
                ],
            }),
            /call input 'owner' is a script operand/,
        ],
        [demo({ constructorInputs: [{ name: "x", type: "int[1e2]" }] }), /invalid array/],
        [
            demo({
                functions: [
                    {
                        name: "spend",
                        arkade: { inputs: [], asm: ["OP_1"] },
                        leaves: [collab("spend"), collab("spend")],
                    },
                ],
            }),
            /duplicate function/,
        ],
        [
            demo({
                functions: [
                    {
                        name: "spend",
                        leaves: [{ name: "spend", asm: ["<SERVER_KEY>", "OP_CHECKSIGVERIFY"] }],
                    },
                ],
            }),
            /final signer/,
        ],
        [
            demo({
                functions: [
                    {
                        name: "spend",
                        leaves: [
                            {
                                name: "spend",
                                witness: [{ name: "p", type: "bytes32", encoding: "raw-20" }],
                                asm: ["<SERVER_KEY>", "OP_CHECKSIG"],
                            },
                        ],
                    },
                ],
            }),
            /encoding/,
        ],
        [
            demo({
                functions: [
                    {
                        name: "spend",
                        arkade: { inputs: [], asm: ["OP_1"] },
                        leaves: [collab("other")],
                    },
                ],
            }),
            /must match group/,
        ],
        [demo({ structs: [{}] }), /struct needs/],
        [
            demo({
                structs: [
                    {
                        name: "S",
                        fields: [
                            { name: "x", type: "int" },
                            { name: "x", type: "int" },
                        ],
                    },
                ],
            }),
            /duplicate struct field/,
        ],
        [
            demo({ functions: [{ name: "f", leaves: [{ name: "f", asm: [1] }] }] }),
            /string assembly/,
        ],
        [demo({ functions: [{ name: "f", arkade: {}, leaves: [collab("f")] }] }), /covenant needs/],
        [
            demo({
                constructorInputs: [{ name: "s", type: "S[2]" }],
                structs: [{ name: "S", fields: [{ name: "s", type: "S[1]" }] }],
            }),
            /recursive struct/,
        ],
        [
            demo({
                constructorInputs: [{ name: "x", type: "S[64]" }],
                structs: [{ name: "S", fields: [{ name: "a", type: "int[512]" }] }],
            }),
            /name characters/,
        ],
        [
            demo({
                constructorInputs: [{ name: "x", type: "S0" }],
                structs: Array.from({ length: 13 }, (_, i) => ({
                    name: `S${i}`,
                    fields: ["a", "b"].map((name) => ({
                        name,
                        type: i < 12 ? `S${i + 1}` : "int",
                    })),
                })),
            }),
            /name characters/,
        ],
        [
            demo({ constructorInputs: [{ name: "x", type: `int${"[1]".repeat(4_000_000)}` }] }),
            /name characters/,
        ],
    ])("validates artifact boundaries %#", (artifact, error) => {
        expect(() =>
            programFromArtifact(artifact as CompilerArtifact, { singleOperatorKey: false }),
        ).toThrow(error as RegExp);
    });

    it("tweaks a constructor pubkey by the named covenant", () => {
        const insurer = schnorr.getPublicKey(new Uint8Array(32).fill(0x09));
        const program = programFromArtifact(
            demo({
                constructorInputs: [{ name: "insurer", type: "pubkey" }],
                functions: [
                    {
                        name: "claim",
                        arkade: { inputs: [], asm: ["OP_1"] },
                        leaves: [collab("claim")],
                    },
                    {
                        name: "race",
                        leaves: [
                            {
                                name: "race",
                                asm: [
                                    "<SERVER_KEY>",
                                    "OP_CHECKSIGVERIFY",
                                    "<TWEAK:insurer:claim>",
                                    "OP_CHECKSIG",
                                ],
                            },
                        ],
                    },
                ],
            }),
            { singleOperatorKey: false },
        );
        expect(program.functions.race.tapscript.signers).toEqual([
            "$operatorKey",
            { tweak: "$insurer", fn: "claim" },
        ]);
        const script = new ArkadeProgramScript(
            program,
            { insurer, server: SERVER_KEY },
            { operatorKey: SERVER_KEY, emulatorKey: EMULATOR_KEY },
        );
        const tweaked = computeArkadeScriptPublicKey(
            insurer,
            script.functionByName("claim")!.arkadeScript!,
        );
        expect(hex.encode(script.functionByName("race")!.leafScript)).toBe(
            hex.encode(MultisigTapscript.encode({ pubkeys: [SERVER_KEY, tweaked] }).script),
        );
    });

    it("refuses a tweak of a function that has no covenant", () => {
        const insurer = schnorr.getPublicKey(new Uint8Array(32).fill(0x09));
        const program = programFromArtifact(
            demo({
                constructorInputs: [{ name: "insurer", type: "pubkey" }],
                functions: [
                    {
                        name: "race",
                        leaves: [{ name: "race", asm: ["<TWEAK:insurer:claim>", "OP_CHECKSIG"] }],
                    },
                ],
            }),
            { singleOperatorKey: false },
        );
        expect(
            () =>
                new ArkadeProgramScript(
                    program,
                    { insurer, server: SERVER_KEY },
                    { operatorKey: SERVER_KEY, emulatorKey: EMULATOR_KEY },
                ),
        ).toThrow(/tweaks 'claim', which has no arkade script/);
    });

    it("keeps a constructor tweak beside the emulator leaf of the same covenant", () => {
        const insurer = schnorr.getPublicKey(new Uint8Array(32).fill(0x09));
        const program = programFromArtifact(
            demo({
                constructorInputs: [{ name: "insurer", type: "pubkey" }],
                functions: [
                    {
                        name: "claim",
                        arkade: { inputs: [], asm: ["OP_1"] },
                        leaves: [
                            collab("claim"),
                            {
                                name: "race",
                                asm: [
                                    "<SERVER_KEY>",
                                    "OP_CHECKSIGVERIFY",
                                    "<TWEAK:insurer:claim>",
                                    "OP_CHECKSIG",
                                ],
                            },
                        ],
                    },
                ],
            }),
            { singleOperatorKey: false },
        );
        expect(Object.keys(program.functions)).toEqual(["claim", "race"]);
        expect(program.functions.claim.tapscript.emulator).toBe("claim");
        expect(program.functions.race.tapscript).toMatchObject({
            signers: ["$operatorKey", { tweak: "$insurer", fn: "claim" }],
            emulator: null,
        });
        expect(program.functions.race.arkadeScript).toEqual(program.functions.claim.arkadeScript);

        const script = new ArkadeProgramScript(
            program,
            { insurer, server: SERVER_KEY },
            { operatorKey: SERVER_KEY, emulatorKey: EMULATOR_KEY },
        );
        const covenant = script.functionByName("claim")!.arkadeScript!;
        const tweaked = computeArkadeScriptPublicKey(insurer, covenant);
        const emulator = computeArkadeScriptPublicKey(EMULATOR_KEY, covenant);
        expect(hex.encode(script.functionByName("race")!.leafScript)).toBe(
            hex.encode(MultisigTapscript.encode({ pubkeys: [SERVER_KEY, tweaked] }).script),
        );
        expect(hex.encode(script.functionByName("claim")!.leafScript)).toBe(
            hex.encode(MultisigTapscript.encode({ pubkeys: [SERVER_KEY, emulator] }).script),
        );

        const roundTrip = parseProgram(JSON.parse(stringifyProgram(program)));
        expect(roundTrip.functions.race.tapscript.emulator).toBeNull();
        expect(
            hex.encode(
                new ArkadeProgramScript(
                    roundTrip,
                    { insurer, server: SERVER_KEY },
                    { operatorKey: SERVER_KEY, emulatorKey: EMULATOR_KEY },
                ).functionByName("race")!.leafScript,
            ),
        ).toBe(hex.encode(MultisigTapscript.encode({ pubkeys: [SERVER_KEY, tweaked] }).script));
    });

    it.each([0, 1, 2])("preserves the emulator signer at position %i", (position) => {
        const operands = ["<SERVER_KEY>", "<owner>"];
        operands.splice(position, 0, "<EMULATOR_KEY:claim>");
        const asm = operands.flatMap((operand, i) => [
            operand,
            i === 2 ? "OP_CHECKSIG" : "OP_CHECKSIGVERIFY",
        ]);
        const program = programFromArtifact(
            demo({
                constructorInputs: [{ name: "owner", type: "pubkey" }],
                functions: [
                    {
                        name: "claim",
                        arkade: { inputs: [], asm: ["OP_1"] },
                        leaves: [{ name: "claim", asm }],
                    },
                ],
            }),
            { singleOperatorKey: false },
        );
        const args = { server: SERVER_KEY, owner: key(0x04) };
        const keys = { operatorKey: SERVER_KEY, emulatorKey: EMULATOR_KEY };
        const script = new ArkadeProgramScript(program, args, keys);
        expect(program.functions.claim.tapscript.emulatorIndex).toBe(position);
        expect(program.functions.claim.tapscript.signers).toEqual(["$operatorKey", "$owner"]);
        expect(script.compiled[0].leafScript).toEqual(
            assemble(asm, {
                SERVER_KEY,
                owner: args.owner,
                "EMULATOR_KEY:claim": computeArkadeScriptPublicKey(
                    EMULATOR_KEY,
                    script.compiled[0].arkadeScript!,
                ),
            }),
        );
        const restored = new ArkadeProgramScript(
            parseProgram(JSON.parse(stringifyProgram(program))),
            args,
            keys,
        );
        expect(restored.pkScript).toEqual(script.pkScript);
    });

    it("selects leaves by source name while retaining author order and group tweaks", () => {
        const insurer = schnorr.getPublicKey(new Uint8Array(32).fill(0x09));
        const leaves = [
            { name: "late", asm: ["<TWEAK:insurer:claim>", "OP_CHECKSIG"] },
            collab("claim"),
        ];
        const convert = (leaves: CompilerArtifact["functions"][number]["leaves"]) =>
            programFromArtifact(
                demo({
                    constructorInputs: [{ name: "insurer", type: "pubkey" }],
                    functions: [{ name: "claim", arkade: { inputs: [], asm: ["OP_1"] }, leaves }],
                }),
                { singleOperatorKey: false },
            );
        const program = convert(leaves);
        expect(Object.keys(program.functions)).toEqual(["late", "claim"]);
        expect(Object.keys(convert([...leaves].reverse()).functions)).toEqual(["claim", "late"]);
        const args = { insurer, server: SERVER_KEY };
        const script = new ArkadeProgramScript(program, args, {
            operatorKey: SERVER_KEY,
            emulatorKey: EMULATOR_KEY,
        });
        const covenant = script.functionByName("claim")!.arkadeScript!;
        expect(script.functionByName("late")!.leafScript).toEqual(
            MultisigTapscript.encode({ pubkeys: [computeArkadeScriptPublicKey(insurer, covenant)] })
                .script,
        );
        const onlyTweak = new ArkadeProgramScript(convert([leaves[0]]), args, {
            operatorKey: SERVER_KEY,
        });
        expect(onlyTweak.compiled[0].leafScript).toEqual(script.compiled[0].leafScript);
    });

    it("constructs an emulator-only CSV leaf without changing SignerRef", () => {
        const asm = [
            "10",
            "OP_CHECKSEQUENCEVERIFY",
            "OP_DROP",
            "<EMULATOR_KEY:claim>",
            "OP_CHECKSIG",
        ];
        const program = programFromArtifact(
            demo({
                functions: [
                    {
                        name: "claim",
                        arkade: { inputs: [], asm: ["OP_1"] },
                        leaves: [{ name: "claim", asm }],
                    },
                ],
            }),
            { singleOperatorKey: false },
        );
        expect(program.functions.claim.tapscript.signers).toEqual([]);
        const script = new ArkadeProgramScript(
            program,
            { server: SERVER_KEY },
            { operatorKey: SERVER_KEY, emulatorKey: EMULATOR_KEY },
        );
        expect(script.compiled[0].leafScript).toEqual(
            assemble(asm, {
                "EMULATOR_KEY:claim": computeArkadeScriptPublicKey(
                    EMULATOR_KEY,
                    script.compiled[0].arkadeScript!,
                ),
            }),
        );
    });

    it("retains caller signature metadata without making signatures condition inputs", () => {
        const program = programFromArtifact(
            demo({
                functions: [
                    {
                        name: "spend",
                        leaves: [
                            {
                                name: "spend",
                                witness: [
                                    {
                                        name: "serverSig",
                                        type: "signature",
                                        encoding: "schnorr-64",
                                        injected: true,
                                    },
                                    { name: "userSig", type: "signature", encoding: "schnorr-64" },
                                ],
                                asm: ["<SERVER_KEY>", "OP_CHECKSIG"],
                            },
                        ],
                    },
                ],
            }),
            { singleOperatorKey: false },
        );
        expect(program.functions.spend.tapscript.inputs).toBeUndefined();
        expect(program.functions.spend.tapscript.signatures).toEqual([
            { name: "userSig", type: "signature" },
        ]);
        expect(parseProgram(JSON.parse(stringifyProgram(program)))).toEqual(program);
    });

    it.each([
        ["an incomplete artifact", { functions: [] }, /complete arkadec artifact/],
        [
            "a constructor input without a type",
            demo({ constructorInputs: [{ name: "amount" }] }),
            /parameter needs a name and a type/,
        ],
        [
            "a constructor `server`",
            {
                ...artifact,
                constructorInputs: [
                    ...artifact.constructorInputs,
                    { name: "server", type: "pubkey" },
                ],
            },
            /'server' is reserved by the SDK/,
        ],
        [
            "a struct named pubkey",
            demo({ structs: [{ name: "pubkey", fields: [{ name: "x", type: "int" }] }] }),
            /shadows a built-in type/,
        ],
        [
            "a struct named ECPoint",
            demo({ structs: [{ name: "ECPoint", fields: [{ name: "x", type: "int" }] }] }),
            /shadows a built-in type/,
        ],
        [
            "a tweak with no function",
            demo({
                constructorInputs: [{ name: "insurer", type: "pubkey" }],
                functions: [
                    {
                        name: "race",
                        leaves: [{ name: "race", asm: ["<TWEAK:insurer>", "OP_CHECKSIG"] }],
                    },
                ],
            }),
            /malformed tweak/,
        ],
        [
            "a covenant leaf with neither emulator nor tweak",
            demo({
                constructorInputs: [{ name: "user", type: "pubkey" }],
                functions: [
                    {
                        name: "spend",
                        arkade: { inputs: [], asm: ["OP_1"] },
                        leaves: [{ name: "spend", asm: ["<user>", "OP_CHECKSIG"] }],
                    },
                ],
            }),
            /emulator or a tweaked constructor key/,
        ],
        [
            "a constructor input named SERVER_EXIT_DELAY",
            demo({ constructorInputs: [{ name: "SERVER_EXIT_DELAY", type: "int" }] }),
            /'SERVER_EXIT_DELAY' is reserved by the SDK/,
        ],
        [
            "a constructor input named operatorKey",
            demo({ constructorInputs: [{ name: "operatorKey", type: "pubkey" }] }),
            /'operatorKey' is reserved by the SDK/,
        ],
        [
            "a constructor input named OPERATOR_EXIT_DELAY",
            demo({ constructorInputs: [{ name: "OPERATOR_EXIT_DELAY", type: "int" }] }),
            /'OPERATOR_EXIT_DELAY' is reserved by the SDK/,
        ],
        [
            "an operator key in a covenant",
            demo({
                functions: [
                    {
                        name: "spend",
                        arkade: { inputs: [], asm: ["<OPERATOR_KEY:spend>", "OP_DROP", "OP_1"] },
                        leaves: [collab("spend")],
                    },
                ],
            }),
            /signer role/,
        ],
        [
            "an untweaked operator key in a covenant",
            demo({
                functions: [
                    {
                        name: "spend",
                        arkade: { inputs: [], asm: ["<OPERATOR_KEY>", "OP_DROP", "OP_1"] },
                        leaves: [collab("spend")],
                    },
                ],
            }),
            /signer role/,
        ],
        [
            "an operator key tweaked by another group's covenant",
            demo({
                functions: [
                    {
                        name: "spend",
                        arkade: { inputs: [], asm: ["OP_1"] },
                        leaves: [{ name: "spend", asm: ["<OPERATOR_KEY:other>", "OP_CHECKSIG"] }],
                    },
                ],
            }),
            /must match group/,
        ],
        [
            "two child outputs that sanitize to one name",
            demo({
                functions: [
                    {
                        name: "spend",
                        arkade: { inputs: [], asm: ["<CONTRACT:A-B>", "<CONTRACT:A_B>"] },
                        leaves: [collab("spend")],
                    },
                ],
            }),
            /instantiations 'A-B' and 'A_B' both map to parameter 'contract_A_B'/,
        ],
        [
            "the old <VTXO:...> placeholder",
            demo({
                functions: [
                    {
                        name: "spend",
                        arkade: { inputs: [], asm: ["<VTXO:SingleSig(<owner>)>", "OP_DROP"] },
                        leaves: [collab("spend")],
                    },
                ],
            }),
            /compiler emits <CONTRACT:/,
        ],
        [
            "an unknown opcode",
            {
                ...artifact,
                functions: [
                    {
                        ...artifact.functions[0],
                        arkade: { inputs: [], asm: ["OP_NOT_A_REAL_OPCODE"] },
                    },
                ],
            },
            /not in this SDK's table/,
        ],
    ] as [string, unknown, RegExp][])("refuses %s", (_label, art, pattern) => {
        expect(() => programFromArtifact(art as never, { singleOperatorKey: false })).toThrow(
            pattern,
        );
    });
});

describe("reading a debug file", () => {
    const covenant = demo({
        fingerprint: "sha256:aa",
        functions: [
            {
                name: "spend",
                arkade: { inputs: [], asm: ["OP_1", "OP_VERIFY", "OP_1"] },
                leaves: [collab("spend")],
            },
        ],
    });
    const debugFile = (extra: Record<string, unknown> = {}): ContractDebugInfo =>
        ({
            formatVersion: 1,
            artifactFingerprint: "sha256:aa",
            functions: {
                spend: { sourceMap: [{ asm: [0, 2], start: [4, 5], end: [4, 30], message: "m" }] },
            },
            ...extra,
        }) as ContractDebugInfo;

    it("puts a copy of each covenant's source map on its arkade segment", () => {
        const debug = debugFile();
        const program = programFromArtifact(covenant, { debug: debug, singleOperatorKey: false });
        debug.functions.spend.sourceMap[0].asm[1] = 3;
        expect(program.functions.spend.arkadeScript?.sourceMap).toEqual(
            debugFile().functions.spend.sourceMap,
        );
    });

    it.each([
        [
            "another build's file",
            covenant,
            debugFile({ artifactFingerprint: "sha256:bb" }),
            /fingerprint/,
        ],
        [
            "a file without a fingerprint",
            covenant,
            debugFile({ artifactFingerprint: undefined }),
            /fingerprint/,
        ],
        [
            "an artifact without a fingerprint",
            { ...covenant, fingerprint: undefined },
            debugFile(),
            /fingerprint/,
        ],
        [
            "an unknown format version",
            covenant,
            debugFile({ formatVersion: 2 }),
            /debug format version 2/,
        ],
        [
            "a map for a group with no covenant",
            covenant,
            debugFile({ functions: { other: { sourceMap: [] } } }),
            /no covenant 'other'/,
        ],
        [
            "a range past the covenant's asm",
            covenant,
            debugFile({
                functions: { spend: { sourceMap: [{ asm: [2, 4], start: [1, 1], end: [1, 2] }] } },
            }),
            /range/,
        ],
    ] as [string, CompilerArtifact, ContractDebugInfo, RegExp][])(
        "refuses %s",
        (_label, art, debug, pattern) => {
            expect(() =>
                programFromArtifact(art, { debug: debug, singleOperatorKey: false }),
            ).toThrow(pattern);
        },
    );
});

describe("rewriteToTweakedOperatorKey", () => {
    const pub = (byte: number) => schnorr.getPublicKey(new Uint8Array(32).fill(byte));
    const server = pub(0x11);
    const asOperator = { operatorKey: server, emulatorKey: hex.decode(`03${hex.encode(server)}`) };
    const leafKeys = (script: ArkadeProgramScript, name: string) =>
        MultisigTapscript.decode(script.functionByName(name)!.leafScript).params.pubkeys.map(
            hex.encode,
        );
    const sig = (key: string, last = false) => [
        `<${key}>`,
        last ? "OP_CHECKSIG" : "OP_CHECKSIGVERIFY",
    ];

    it("names the operator key only tweaked by its Arkade Script, in the operator key's place", () => {
        const escrow = programFromArtifact(artifact, { singleOperatorKey: false });
        const rewritten = rewriteToTweakedOperatorKey(escrow, asOperator);
        const { emulatorIndex: _, ...complete } = escrow.functions.complete.tapscript;
        expect(rewritten.functions.complete.tapscript).toEqual({
            ...complete,
            signers: [{ tweak: "$operatorKey", fn: "complete" }],
            emulator: null,
        });
        expect(rewritten.functions.unilateral).toBe(escrow.functions.unilateral);
        expect(rewriteToTweakedOperatorKey(rewritten, asOperator)).toEqual(rewritten);

        const args = { ...ARGS, server };
        const before = new ArkadeProgramScript(escrow, args, asOperator);
        const after = new ArkadeProgramScript(rewritten, args, asOperator);
        for (const name of ["complete", "cancel"]) {
            const script = after.functionByName(name)!.arkadeScript!;
            const tweaked = hex.encode(computeArkadeScriptPublicKey(server, script));
            expect(leafKeys(before, name)).toEqual([hex.encode(server), tweaked]);
            expect(leafKeys(after, name)).toEqual([tweaked]);
        }
        expect(after.functionByName("unilateral")!.leafScript).toEqual(
            before.functionByName("unilateral")!.leafScript,
        );
    });

    it("keeps every other key in order, across the functions of one group", () => {
        const [user, owner] = [pub(0x12), pub(0x13)];
        const program = programFromArtifact(
            demo({
                constructorInputs: [
                    { name: "user", type: "pubkey" },
                    { name: "owner", type: "pubkey" },
                ],
                functions: [
                    {
                        name: "g",
                        arkade: { inputs: [], asm: ["OP_1"] },
                        leaves: [
                            {
                                name: "a",
                                asm: [
                                    ...sig("user"),
                                    ...sig("SERVER_KEY"),
                                    ...sig("EMULATOR_KEY:g"),
                                    ...sig("owner", true),
                                ],
                            },
                            {
                                name: "b",
                                asm: [...sig("EMULATOR_KEY:g"), ...sig("SERVER_KEY", true)],
                            },
                        ],
                    },
                ],
            }),
            { singleOperatorKey: false },
        );
        const rewritten = rewriteToTweakedOperatorKey(program, asOperator);
        expect(rewritten.functions.a.tapscript.signers).toEqual([
            "$user",
            { tweak: "$operatorKey", fn: "g" },
            "$owner",
        ]);

        const args = { user, owner, server };
        const before = new ArkadeProgramScript(program, args, asOperator);
        const after = new ArkadeProgramScript(rewritten, args, asOperator);
        const [u, x, o] = [user, server, owner].map(hex.encode);
        const t = leafKeys(before, "a")[2];
        expect(leafKeys(before, "a")).toEqual([u, x, t, o]);
        expect(leafKeys(after, "a")).toEqual([u, t, o]);
        expect(leafKeys(before, "b")).toEqual([t, x]);
        expect(leafKeys(after, "b")).toEqual([t]);
    });

    it("leaves the program alone when the emulator key is not the operator's", () => {
        const escrow = programFromArtifact(artifact, { singleOperatorKey: false });
        expect(
            rewriteToTweakedOperatorKey(escrow, { operatorKey: server, emulatorKey: EMULATOR_KEY }),
        ).toBe(escrow);
        expect(rewriteToTweakedOperatorKey(escrow, { operatorKey: server })).toBe(escrow);
    });

    it("keeps a splice that names another function's Arkade Script, which compiling still refuses", () => {
        const program = {
            version: 1,
            params: [{ name: "server", type: "pubkey" }],
            functions: {
                a: {
                    group: "g",
                    tapscript: { signers: ["$server"], emulator: "b" },
                    arkadeScript: { asm: [1] },
                },
                b: { tapscript: { signers: ["$server"] }, arkadeScript: { asm: [2] } },
            },
        } satisfies Program;
        const rewritten = rewriteToTweakedOperatorKey(program, asOperator);
        expect(rewritten.functions.a).toBe(program.functions.a);
        expect(rewritten.functions.b.tapscript.signers).toEqual([{ tweak: "$server", fn: "b" }]);
        expect(() => new ArkadeProgramScript(rewritten, { server }, asOperator)).toThrow(
            /invalid emulator covenant 'b'/,
        );
    });
});

describe("singleOperatorKey", () => {
    it.each([undefined, {}, { singleOperatorKey: "false" }])(
        "rejects an invalid signing mode from JavaScript (%j)",
        (options) => {
            expect(() => Reflect.apply(programFromArtifact, undefined, [demo(), options])).toThrow(
                new TypeError(
                    "programFromArtifact: pass singleOperatorKey: false for legacy derivation or true for operator signing",
                ),
            );
        },
    );

    const operatorKey = schnorr.getPublicKey(new Uint8Array(32).fill(0x11));
    const asOperator = { operatorKey, emulatorKey: hex.decode(`03${hex.encode(operatorKey)}`) };
    const claimLeaf = (operands: string[], timelock: string[] = []) =>
        demo({
            constructorInputs: [{ name: "owner", type: "pubkey" }],
            functions: [
                {
                    name: "claim",
                    arkade: { inputs: [], asm: ["OP_1"] },
                    leaves: [
                        {
                            name: "claim",
                            asm: [
                                ...timelock,
                                ...operands.flatMap((operand, i) => [
                                    operand,
                                    i === operands.length - 1 ? "OP_CHECKSIG" : "OP_CHECKSIGVERIFY",
                                ]),
                            ],
                        },
                    ],
                },
            ],
        });

    it.each([
        ["alone", ["<OPERATOR_KEY:claim>"]],
        ["beside a constructor key", ["<owner>", "<OPERATOR_KEY:claim>"]],
    ])("reads an operator key %s as the program the operator key rewrite gives", (_label, keys) => {
        const art = claimLeaf(keys);
        expect(programFromArtifact(art, { singleOperatorKey: true })).toEqual(
            rewriteToTweakedOperatorKey(
                programFromArtifact(art, { singleOperatorKey: false }),
                asOperator,
            ),
        );
    });

    it("keeps a plain operator key where it stands, which the operator key rewrite merges away", () => {
        const art = claimLeaf(["<OPERATOR_KEY>", "<owner>", "<OPERATOR_KEY:claim>"]);
        const tweak = { tweak: "$operatorKey", fn: "claim" };
        expect(
            programFromArtifact(art, { singleOperatorKey: true }).functions.claim.tapscript.signers,
        ).toEqual(["$operatorKey", "$owner", tweak]);
        expect(
            rewriteToTweakedOperatorKey(
                programFromArtifact(art, { singleOperatorKey: false }),
                asOperator,
            ).functions.claim.tapscript.signers,
        ).toEqual([tweak, "$owner"]);
    });

    it("reads an operator key in a CSV leaf as the operator key tweaked by its function", () => {
        const art = claimLeaf(
            ["<owner>", "<OPERATOR_KEY:claim>"],
            ["144", "OP_CHECKSEQUENCEVERIFY", "OP_DROP"],
        );
        const { tapscript } = programFromArtifact(art, { singleOperatorKey: true }).functions.claim;
        expect(tapscript.signers).toEqual(["$owner", { tweak: "$operatorKey", fn: "claim" }]);
        expect(tapscript.emulator).toBeNull();
    });

    it("refuses an operator key tweak in a leaf without a covenant, as the default read does", () => {
        const art = demo({
            functions: [
                {
                    name: "spend",
                    leaves: [{ name: "spend", asm: ["<OPERATOR_KEY:spend>", "OP_CHECKSIG"] }],
                },
            ],
        });
        expect(() => programFromArtifact(art, { singleOperatorKey: false })).toThrow(
            /needs a covenant/,
        );
        expect(() => programFromArtifact(art, { singleOperatorKey: true })).toThrow(
            /needs a covenant/,
        );
    });

    it.each([
        ["names another function's covenant", ["<OPERATOR_KEY:other>"], /must match group 'claim'/],
        ["names no function", ["<OPERATOR_KEY:nope>"], /must match group 'claim'/],
        [
            "repeats a covenant",
            ["<OPERATOR_KEY:claim>", "<OPERATOR_KEY:claim>"],
            /duplicate emulator signer/,
        ],
        [
            "precedes the emulator key",
            ["<OPERATOR_KEY:claim>", "<EMULATOR_KEY:claim>"],
            /duplicate emulator signer/,
        ],
        [
            "follows the emulator key",
            ["<EMULATOR_KEY:claim>", "<OPERATOR_KEY:claim>"],
            /duplicate emulator signer/,
        ],
    ])("refuses an operator key that %s, as the default read does", (_label, keys, error) => {
        const art = claimLeaf(keys);
        expect(() => programFromArtifact(art, { singleOperatorKey: false })).toThrow(error);
        expect(() => programFromArtifact(art, { singleOperatorKey: true })).toThrow(error);
    });

    it("reads a linked child contract's operator keys the same way", () => {
        const fixture = (name: string): CompilerArtifact =>
            JSON.parse(
                readFileSync(
                    new URL(`./fixtures/arkadec/${name}.artifact.json`, import.meta.url),
                    "utf8",
                ),
            );
        const parent = programFromArtifact(fixture("htlc"), {
            contracts: [fixture("single_sig")],
            singleOperatorKey: true,
        });
        const children = Object.values(instantiatedContracts(parent));
        expect(children).not.toHaveLength(0);
        for (const { program } of children) {
            expect(program).toEqual(
                programFromArtifact(fixture("single_sig"), { singleOperatorKey: true }),
            );
        }
    });

    it("signs a covenant leaf with the operator key tweaked by its function alone", () => {
        const program = programFromArtifact(claimLeaf(["<OPERATOR_KEY:claim>"]), {
            singleOperatorKey: true,
        });
        const owner = schnorr.getPublicKey(new Uint8Array(32).fill(0x22));
        const compiled = new ArkadeProgramScript(
            program,
            { operatorKey, owner },
            asOperator,
        ).functionByName("claim")!;
        expect(MultisigTapscript.decode(compiled.leafScript).params.pubkeys).toEqual([
            computeArkadeScriptPublicKey(operatorKey, compiled.arkadeScript!),
        ]);
    });
});
