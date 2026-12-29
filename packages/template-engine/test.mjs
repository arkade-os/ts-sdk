import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { EngineError, TemplateError, build, compile, instantiate } from "./dist/index.js";

// The vectors ship inside the engine's Go module, so they are read from it at the pinned version.
const module = execFileSync(
    "go",
    ["list", "-m", "-f", "{{.Dir}}", "github.com/arkade-os/executor/pkg/template"],
    { cwd: fileURLToPath(new URL("./go", import.meta.url)), encoding: "utf8" },
).trim();
const dir = path.join(module, "testdata", "vectors", "v1");

// Go keeps `template` as json.RawMessage, so the document is that member's bytes as written.
function rawMember(file, key) {
    const marker = `\n  ${JSON.stringify(key)}: `;
    const start = file.indexOf(marker) + marker.length;
    let depth = 0;
    let quoted = false;
    for (let i = start; i < file.length; i++) {
        const c = file[i];
        if (quoted) {
            if (c === "\\") i++;
            else if (c === '"') quoted = false;
        } else if (c === '"') quoted = true;
        else if (c === "{" || c === "[") depth++;
        else if ((c === "}" || c === "]") && --depth === 0) return file.slice(start, i + 1);
    }
    throw new Error(`no ${key} member`);
}

function load(name) {
    const file = readFileSync(path.join(dir, name), "utf8");
    const v = JSON.parse(file);
    if (v.template_text !== undefined) return { ...v, text: v.template_text };
    const text = rawMember(file, "template");
    assert.deepEqual(JSON.parse(text), v.template, `${name}: template member misread`);
    return { ...v, text };
}

const vectors = readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map(load);
const byName = (name) => vectors.find((v) => v.name === name);
const builds = vectors.filter((v) => !v.expected.error);

// Go's zero time stands for "unset".
const seconds = (s) => (s.startsWith("0001-01-01T00:00:00") ? undefined : Date.parse(s) / 1000);

function bindRequest(v) {
    const { keys, variables = {} } = v.bindings;
    return {
        template: v.text,
        artifacts: Object.fromEntries(
            Object.entries(v.artifacts).map(([id, a]) => [id, JSON.stringify(a)]),
        ),
        keys: {
            operator: keys.operator,
            emulator: keys.emulator,
            batchCosigner: keys.batch_cosigner,
        },
        variables,
        // null is "already plaintext"; {} answers every ciphertext with an error
        decryption: v.request.decryption ?? undefined,
    };
}

function buildRequest(v) {
    const { sources, fee } = v.request;
    const rate = fee.onchain_sat_per_vbyte;
    return {
        ...bindRequest(v),
        sources: sources.map((s) => ({
            txid: s.txid,
            vout: s.vout,
            tx: s.tx_hex,
            amount: BigInt(s.amount),
            assets: (s.assets ?? []).map((a) => ({ id: a.id, amount: BigInt(a.amount) })),
            expiry: seconds(s.expiry),
            createdAt: seconds(s.created_at),
            swept: s.swept,
        })),
        fee: {
            dust: BigInt(fee.dust),
            onchainSatPerVbyte: rate === undefined ? undefined : BigInt(rate),
            intent: {
                offchainInput: fee.intent.offchain_input,
                onchainInput: fee.intent.onchain_input,
                offchainOutput: fee.intent.offchain_output,
                onchainOutput: fee.intent.onchain_output,
            },
        },
    };
}

const refused = (stage, code) => (e) => {
    assert.ok(e instanceof TemplateError, inspect(e));
    assert.deepEqual({ stage: e.stage, code: e.code }, { stage, code });
    return true;
};

test("there are 81 vectors: 24 builds, 57 rejects", () => {
    assert.deepEqual([vectors.length, builds.length], [81, 24]);
});

test("rejects", async (t) => {
    for (const v of vectors.filter((x) => x.expected.error)) {
        const { stage, code } = v.expected.error;
        await t.test(`${v.name}: ${stage}/${code}`, () =>
            assert.rejects(build(buildRequest(v)), refused(stage, code)),
        );
    }
});

test("builds", async (t) => {
    for (const v of builds) {
        await t.test(v.name, async () => {
            const want = v.expected;
            const c = await compile({ template: v.text, artifacts: bindRequest(v).artifacts });
            assert.deepEqual(
                [c.id, c.spendId, c.canonical],
                [want.template_id, want.spend_id, want.canonical_hex],
            );
            const a = await build(buildRequest(v));
            assert.deepEqual(
                [a.tx, a.psbt, a.fee, a.extension],
                [want.unsigned_tx_hex, want.psbt_hex, BigInt(want.fee), want.extension ?? 0],
            );
        });
    }
});

// The scriptPubKeys of a serialized transaction's outputs.
function outputScripts(hex) {
    const raw = Buffer.from(hex, "hex");
    let at = 4;
    const size = () => {
        const n = raw[at++];
        assert.ok(n < 0xfd, "long compact size");
        return n;
    };
    const skip = (n) => {
        at += n;
        return raw.subarray(at - n, at);
    };
    if (raw[at] === 0) at += 2; // segwit marker
    for (let n = size(); n > 0; n--) {
        skip(36);
        skip(size());
        skip(4);
    }
    return Array.from({ length: size() }, () => {
        skip(8);
        return skip(size()).toString("hex");
    });
}

test("instantiate derives the script of every output the vectors spend", async (t) => {
    const offline = ["onchain", "proof-plain-leaf", "virtual-plain-leaf"];
    for (const v of builds) {
        await t.test(v.name, async () => {
            const { inputs, offlineRefusal } = await instantiate(bindRequest(v));
            assert.deepEqual(
                inputs.map((i) => i.pkScript),
                v.request.sources.map((s) => outputScripts(s.tx_hex)[s.vout]),
            );
            if (offline.includes(v.name)) refused("spend", "unsupported")(offlineRefusal);
            else assert.equal(offlineRefusal, undefined);
        });
    }
});

test("directOnchain changes whether the services can spend offline", async () => {
    const request = bindRequest(byName("boarding"));
    assert.equal((await instantiate(request)).offlineRefusal, undefined);
    const { offlineRefusal } = await instantiate({ ...request, directOnchain: true });
    refused("spend", "unsupported")(offlineRefusal);
});

const xOnly = (key) => key.slice(2);

test("tapscripts are the contract's leaves", async () => {
    const v = byName("onchain");
    const { inputs } = await instantiate(bindRequest(v));
    // <BATCH_COSIGNER_KEY> OP_CHECKSIG
    assert.deepEqual(inputs[0].tapscripts, [`20${xOnly(v.bindings.keys.batch_cosigner)}ac`]);
});

const edited = (name, edit) => {
    const v = byName(name);
    const doc = JSON.parse(v.text);
    edit(doc);
    return { ...bindRequest(v), template: JSON.stringify(doc) };
};

test("<OPERATOR_EXIT_DELAY> is the operator's exit delay", async () => {
    const request = edited("onchain", (d) => {
        d.inputs[0].contract.definition.functions[0].leaves[0].asm = [
            ...["<OPERATOR_EXIT_DELAY>", "OP_CHECKSEQUENCEVERIFY", "OP_DROP"],
            ...["<BATCH_COSIGNER_KEY>", "OP_CHECKSIG"],
        ];
    });
    const leaf = async (exitDelay) =>
        (await instantiate({ ...request, keys: { ...request.keys, exitDelay } })).inputs[0]
            .tapscripts[0];
    const key = xOnly(byName("onchain").bindings.keys.batch_cosigner);
    assert.equal(await leaf({ value: 144n, type: "blocks" }), `029000b27520${key}ac`);
    assert.equal(await leaf({ value: 512n, type: "seconds" }), `03010040b27520${key}ac`);
    assert.equal(await leaf({ value: 65_535n, type: "blocks" }), `03ffff00b27520${key}ac`);
    for (const value of [65_536n, 70_000n]) {
        await assert.rejects(leaf({ value, type: "blocks" }), EngineError);
    }
    await assert.rejects(instantiate(request), refused("instantiate", "unsupported"));
});

test("compile names the sealed variables", async () => {
    const v = byName("vhtlc-claim");
    assert.deepEqual((await compile({ template: v.text })).sealed, ["preimage"]);
    assert.deepEqual((await compile({ template: byName("onchain").text })).sealed, []);
});

test("an artifact that does not parse is compile/invalid_artifact", async () => {
    const { template, artifacts } = bindRequest(byName("boarding"));
    const broken = Object.fromEntries(Object.keys(artifacts).map((id) => [id, "{}"]));
    await assert.rejects(
        compile({ template, artifacts: broken }),
        refused("compile", "invalid_artifact"),
    );
});

test("a refusal names the field at fault", async () => {
    const { template } = edited("onchain", (d) => {
        d.inputs[0].spend.leaf = false;
    });
    await assert.rejects(compile({ template }), (e) => {
        refused("decode", "invalid_template")(e);
        assert.equal(e.path, "/inputs/0/spend/leaf");
        assert.match(e.message, /^decode: /);
        return true;
    });
});

const u32 = (n) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n);
    return b.toString("hex");
};
const u64 = (n) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(n);
    return b.toString("hex");
};
const sha256 = (b) => createHash("sha256").update(b).digest();

/** One transaction paying `values` to `script`, and its outputs as sources. */
function funded(script, values, assets) {
    const tx = [
        u32(3),
        "01" + "07".repeat(32) + u32(0) + "00" + u32(0),
        `0${values.length}`,
        ...values.map((v) => u64(v) + (script.length / 2).toString(16) + script),
        u32(0),
    ].join("");
    const txid = sha256(sha256(Buffer.from(tx, "hex")))
        .reverse()
        .toString("hex");
    return values.map((amount, vout) => ({ txid, vout, tx, amount, assets }));
}

test("an each output repeats per coin and the rest are pooled", async () => {
    const asset = `${"01".repeat(32)}0000`;
    const payment = "5120f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9";
    const pool = (all) => {
        const request = edited("proof-plain-leaf", (d) => {
            d.variables = { note: "bytes" };
            d.outputs = [
                {
                    name: "keep",
                    each: "funds",
                    value: { from: "funds", amount: 1000 },
                    locking: { from: "funds" },
                    assets: [{ from: "funds", asset, amount: 1 }],
                },
                {
                    name: "pooled",
                    value: { from: "funds" },
                    locking: { from: "funds" },
                    assets: [{ from: "funds" }],
                },
                {
                    name: "payment",
                    type: "onchain",
                    value: { from: "funds", amount: 25000 },
                    locking: payment,
                },
            ];
            if (!all) return;
            d.delegation = {
                trigger: {
                    funds: {
                        packet: 7,
                        decode: "tlv",
                        require: { "tlv:0": "<OPERATOR_KEY>" },
                        capture: { note: "tlv:1" },
                        expires_after_seconds: 60,
                        all_outputs: true,
                    },
                },
            };
        });
        return { ...request, variables: { note: "01" }, decryption: undefined };
    };
    const { inputs } = await instantiate(pool(true));
    const sources = funded(
        inputs[0].pkScript,
        [10_000n, 20_000n, 30_000n],
        [{ id: asset, amount: 3n }],
    );
    const run = (all, coins) => build({ ...pool(all), sources, coins, fee: { dust: 330n } });

    const a = await run(true, [3]);
    const scripts = outputScripts(a.tx);
    assert.equal(scripts.length, 6);
    assert.deepEqual([a.extension, a.onchain], [4, [5]]);
    assert.equal(scripts[5], payment);
    for (const value of [1000n, 32_000n, 25_000n]) assert.ok(a.tx.includes(u64(value)));
    // The asset packet ends with its group's outputs, each a type, a vout and an amount: a unit to
    // each kept output and the other six to the pool.
    const outputs = "04" + "01000001" + "01010001" + "01020001" + "01030006";
    assert.ok(scripts[4].endsWith(outputs), scripts[4]);

    await assert.rejects(run(true), refused("build", "ineligible"));
    await assert.rejects(run(false, [3]), refused("build", "ineligible"));
});

test("fee programs read the source's fields", async () => {
    const renew = buildRequest(byName("renew-fee"));
    const fee = async (offchainInput, source) =>
        (
            await build({
                ...renew,
                sources: [{ ...renew.sources[0], ...source }],
                fee: { ...renew.fee, intent: { offchainInput } },
            })
        ).fee;
    assert.equal(await fee("expiry - 1800000000.0", { expiry: 1_800_000_011 }), 11n);
    assert.equal(await fee("birth - 1700000000.0", { createdAt: 1_700_000_013 }), 13n);
    const recoverable = "inputType == 'recoverable' ? 7.0 : 1.0";
    assert.equal(await fee(recoverable, { swept: true }), 7n);
    assert.equal(await fee(recoverable, { swept: false }), 1n);

    const board = buildRequest(byName("example-boarding-board"));
    const onchain = { ...board.fee, intent: { onchainInput: "5.0" } };
    assert.equal((await build({ ...board, fee: onchain })).fee, 5n);

    await assert.rejects(
        build({ ...renew, fee: { ...renew.fee, dust: 1_000_000n } }),
        refused("build", "unaffordable"),
    );
});

test("changing the request after the call does not change the result", async () => {
    const v = byName("vhtlc-claim");
    const request = structuredClone(buildRequest(v));
    const pending = build(request);
    request.sources[0].amount = 1n;
    request.sources.length = 0;
    request.variables = {};
    request.template = "";
    assert.equal((await pending).psbt, v.expected.psbt_hex);
});

test("malformed requests reject with EngineError", async () => {
    const v = byName("onchain");
    const good = buildRequest(v);
    const source = (edit) => ({ sources: [{ ...good.sources[0], ...edit }] });
    const keys = (edit) => ({ keys: { ...good.keys, ...edit } });
    const fee = (edit) => ({ fee: { ...good.fee, ...edit } });
    const bad = [
        { variables: { x: "zz" } },
        { decryption: { zz: "00" } },
        { decryption: { "00": "zz" } },
        { template: `${good.template}\ud800` },
        { artifacts: { x: "\udc00" } },
        keys({ operator: "00".repeat(33) }),
        keys({ emulator: good.keys.operator.slice(2) }),
        // the generator, uncompressed
        keys({
            batchCosigner:
                "0479be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798" +
                "483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8",
        }),
        keys({ exitDelay: { value: 144n, type: "weeks" } }),
        keys({ exitDelay: { value: -1n, type: "blocks" } }),
        source({ txid: good.sources[0].txid.slice(2) }),
        source({ vout: undefined }),
        source({ vout: Number.NaN }),
        source({ tx: "00" }),
        source({ tx: `${good.sources[0].tx}00` }),
        source({ amount: -1n }),
        source({ amount: 100_000 }),
        ...[1.5, -1, 2 ** 53, Number.NaN].flatMap((n) => [
            source({ expiry: n }),
            source({ createdAt: n }),
        ]),
        { coins: [1.5] },
        fee({ dust: undefined }),
        fee({ onchainSatPerVbyte: -600n }),
        fee({ onchainSatPerVbyte: 600 }),
    ];
    for (const edit of bad) {
        await assert.rejects(build({ ...good, ...edit }), EngineError, inspect(edit));
    }
    assert.equal((await build(good)).psbt, v.expected.psbt_hex, "the runtime survives");
    const variables = Object.create(null);
    assert.equal((await build({ ...good, variables })).psbt, v.expected.psbt_hex);
});

test("a missing key is a refusal, not a malformed request", async () => {
    const good = buildRequest(byName("onchain"));
    await assert.rejects(
        build({ ...good, keys: { ...good.keys, batchCosigner: undefined } }),
        refused("bind", "unsupported"),
    );
});
