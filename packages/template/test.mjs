import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { TemplateError, build, templateId, version } from "./dist/index.js";

const data = (name) => readFileSync(new URL(`./go/testdata/${name}`, import.meta.url), "utf8");
const request = () => {
    const r = JSON.parse(data("onchain_request.json"));
    return {
        ...r,
        artifacts: [],
        variables: {},
        sources: r.sources.map((s) => ({ ...s, amount: BigInt(s.amount) })),
        fee: { onchainFeeRate: r.fee.onchainFeeRate, dust: BigInt(r.fee.dust) },
    };
};

test("templateId matches the vectors", async () => {
    const ids = JSON.parse(data("ids.json"));
    for (const [name, id] of Object.entries(ids)) {
        assert.equal(await templateId(data(name)), id, name);
    }
});

test("version names the format", async () => {
    assert.equal(await version(), "template/v1");
});

test("build of the minimal onchain case", async () => {
    const res = await build(request());
    assert.equal(res.fee, 645n);
    assert.equal(res.extension, -1);
    assert.deepEqual(res.onchain, []);
    assert.ok(res.psbt.length > 0);
});

test("a bad variable rejects with TemplateError", async () => {
    await assert.rejects(build({ ...request(), variables: { nope: "00" } }), TemplateError);
});

test("concurrent builds share one initialization", async () => {
    const [a, b] = await Promise.all([build(request()), build(request())]);
    assert.equal(a.fee, 645n);
    assert.equal(b.fee, 645n);
});

test("build binds the operator's exit delay", async () => {
    const r = JSON.parse(data("exit_delay_request.json"));
    const req = {
        ...r,
        keys: { ...r.keys, exitDelay: 144n },
        sources: r.sources.map((s) => ({ ...s, amount: BigInt(s.amount) })),
        fee: { onchainFeeRate: r.fee.onchainFeeRate, dust: BigInt(r.fee.dust) },
    };
    assert.ok((await build(req)).psbt.length > 0);
    const { exitDelay, ...keys } = req.keys;
    await assert.rejects(build({ ...req, keys }), /missing operator exit delay/);
});
