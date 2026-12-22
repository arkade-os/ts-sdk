import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect } from "node:util";
import { VmError, execute, version } from "./dist/index.js";

const OP = {
    0: "00",
    1: "51",
    2: "52",
    ADD: "93",
    DROP: "75",
    VERIFY: "69",
    NUMINPUTS: "d4",
    INPUTARKADESCRIPTHASH: "c8",
    INPUTVALUE: "c9",
    INPUTSCRIPTPUBKEY: "ca",
    PUSHEXPIRY: "db",
    NUMASSETGROUPS: "e5",
    INTENTMESSAGE: "f8",
};
const script = (...ops) => ops.map((o) => OP[o]).join("");

// Two inputs, no outputs: version, count, (txid, vout, empty script, sequence) x2, count, locktime.
const input = (n) => `${n.toString(16).padStart(2, "0").repeat(32)}00000000` + "00" + "ffffffff";
const tx = "02000000" + "02" + input(1) + input(2) + "00" + "00000000";
const prevouts = [
    { amount: 5000n, script: "5120" + "01".repeat(32) },
    { amount: 700n, script: "00" },
];
const run = (req) => execute({ tx, prevouts, inputIndex: 0, ...req });
const leaf = "2079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798ac";

test("concurrent first calls resolve, and version names the VM module's version", async () => {
    const [v, res] = await Promise.all([version(), run({ script: script(1) })]);
    assert.match(v, /^v\d/);
    assert.equal(res.valid, true);
});

test("arithmetic", async () => {
    const res = await run({ script: script(1, 2, "ADD") });
    assert.deepEqual(res, { stack: ["03"], valid: true });
});

test("the witness is the initial stack", async () => {
    const res = await run({ script: script("ADD"), stack: ["02", "03"] });
    assert.deepEqual(res.stack, ["05"]);
    assert.equal(res.valid, true);
});

test("a witness item over 520 bytes fails the run", async () => {
    const ok = await run({ script: script("DROP", 1), stack: ["00".repeat(520)] });
    assert.equal(ok.valid, true);
    const res = await run({ script: script("DROP", 1), stack: ["00".repeat(521)] });
    assert.ok(res.error);
    assert.equal(res.valid, false);
});

test("introspection reads the tx and prevouts", async () => {
    assert.deepEqual((await run({ script: script("NUMINPUTS"), inputIndex: 1 })).stack, ["02"]);
    const res = await run({ script: script(0, "INPUTVALUE", 1, "INPUTVALUE") });
    assert.deepEqual(res.stack, ["8813", "bc02"]);
    const spk = await run({ script: script(0, "INPUTSCRIPTPUBKEY") });
    assert.deepEqual(spk.stack, ["01".repeat(32), "01"]);
});

test("expiry", async () => {
    for (const mode of [{}, { leaf }]) {
        const req = { script: script("PUSHEXPIRY"), ...mode };
        assert.deepEqual((await run({ ...req, expiry: 1_700_000_000 })).stack, ["00f15365"]);
        const unset = await run(req);
        assert.ok(unset.error);
        assert.equal(unset.valid, false);
    }
});

test("asset packet", async () => {
    const assetPacket =
        "01010000000000000000000000000000000000000000000000000000000000000011000001010000f40301010000f403";
    assert.deepEqual((await run({ script: script("NUMASSETGROUPS"), assetPacket })).stack, ["01"]);
    assert.deepEqual((await run({ script: script("NUMASSETGROUPS") })).stack, [""]);
});

test("the emulator packet is read from the tx", async () => {
    const reads = (extension) =>
        run({
            tx: "02000000" + "01" + input(1) + "01" + "00".repeat(8) + extension + "00000000",
            prevouts: [prevouts[0]],
            script: script(0, "INPUTARKADESCRIPTHASH"),
        });
    // An extension output whose packet gives input 0 the script OP_1.
    const res = await reads("106a0e41524b0109010000015103010107");
    assert.deepEqual(res.stack, [
        "7b96efa0ce630de0802dd38e8c9c8510af4d65c4a782d6841d98fbea039d56d4",
    ]);
    const malformed = await reads("086a0641524b0101ff");
    assert.match(malformed.error, /failed to parse emulator packet/);
});

test("the intent message is read with and without leaf", async () => {
    const type = { script: "0474797065" + OP.INTENTMESSAGE };
    for (const mode of [{}, { leaf }]) {
        const read = await run({ ...type, ...mode, intentMessage: '{"type":"register"}' });
        assert.deepEqual(read.stack, ["7265676973746572", "01"]);
        assert.deepEqual((await run({ ...type, ...mode })).stack, ["", ""]);
    }
});

test("a failing script reports the error and the stack", async () => {
    const res = await run({ script: script(1, 0, "VERIFY") });
    assert.ok(res.error);
    assert.equal(res.valid, false);
    assert.deepEqual(res.stack, ["01"]);
});

test("a false final state is invalid without an error", async () => {
    const res = await run({ script: script(0) });
    assert.equal(res.error, undefined);
    assert.equal(res.valid, false);
});

test("trace records each step", async () => {
    const res = await run({ script: script(1, 2, "ADD"), trace: true });
    assert.deepEqual(res.steps, [
        { opcode: "01:0000: OP_1", stack: ["01"] },
        { opcode: "01:0001: OP_2", stack: ["01", "02"] },
        { opcode: "01:0002: OP_ADD", stack: ["03"] },
    ]);
});

test("malformed requests reject with VmError", async () => {
    for (const bad of [
        { script: "zz" },
        { stack: ["q"] },
        { inputIndex: 2 },
        { inputIndex: -1 },
        { inputIndex: undefined },
        { inputIndex: Number.NaN },
        { prevouts: [] },
        { prevouts: [{ amount: -1n, script: "" }, prevouts[1]] },
        { tx: "00" },
        { tx: "02000000" + "02" + input(1) + input(1) + "00" + "00000000" },
        { assetPacket: "00ff" },
        { leaf: "zz" },
        { leaf: "51" },
    ]) {
        await assert.rejects(run({ script: script(1), ...bad }), VmError, inspect(bad));
    }
    assert.equal((await run({ script: script(1) })).valid, true, "the runtime survives");
});
