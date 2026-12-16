import { compile } from "@arkade-os/compiler";
import { expect, it } from "vitest";
import { DIA, OCR2 } from "../src";
import apple from "./fixtures/aapl-ocr2.json";
import rotation from "./fixtures/dia-rotation.ark";
import floor from "./fixtures/ocr2-floor.ark";

const hex = (s: string) => Buffer.from(s.slice(2), "hex");
const calldata = hex(apple.transmit);
const digest = hex(apple.configDigest);
const roster = hex(apple.roster);

const sources = Object.entries({ DIA: rotation, OCR2: floor });
it.each(sources)("compiles %s signature checks", async (_, source) => {
    const entry = "contracts/oracle.ark";
    const { artifact, diagnostics } = await compile({
        entry,
        files: { [entry]: source, ...OCR2.files },
    });
    expect(diagnostics).toEqual([]);
    const spend = artifact?.functions.find((fn) => fn.name === "spend");
    expect(spend?.arkade?.asm).toContain("OP_CHECKSIGFROMSTACK");
});

it("recovers the four AAPL signers and upper median from the forwarded transmit call", () => {
    const { price, timestamp, votes } = OCR2.median4Witness(calldata, digest, roster);
    expect(price).toBe(BigInt(apple.median));
    expect(timestamp).toBe(BigInt(apple.observedAt));
    expect([votes[0], votes[129], votes[258], votes[387]]).toEqual([0, 2, 3, 6]);
});

it("rejects a different configuration, signer roster, ABI offset or signature count", () => {
    const prepare = (data: Uint8Array) => OCR2.median4Witness(data, digest, roster);
    expect(() => OCR2.median4Witness(calldata, Buffer.alloc(32), roster)).toThrow(/context/);
    expect(() => OCR2.median4Witness(calldata, digest, Buffer.alloc(200))).toThrow(/signer/);
    for (const word of [3, 4, 5, 10, 12, 23, 28]) {
        const malformed = Buffer.from(calldata);
        malformed[4 + 32 * word + 31] ^= 1;
        expect(() => prepare(malformed)).toThrow(/layout/);
    }
    expect(() => prepare(calldata.subarray(0, -1))).toThrow();
    expect(() => prepare(Buffer.alloc(4 + 35 * 32))).toThrow();
});

it("rejects unusable key windows before committing a DIA keyring", () => {
    const key = hex("0x02b79a8537202478fb5285c4b580d32160471c2671ad8cc0711f9dd8c88f962277");
    const entry = { key, from: 1n, until: 2n };
    expect(() => DIA.keyring([])).toThrow();
    expect(() => DIA.keyring(Array(13).fill(entry))).toThrow();
    expect(() => DIA.keyring([{ ...entry, key: Buffer.alloc(33) }])).toThrow();
    for (const until of [1n, 0x100000000n]) {
        expect(() => DIA.keyring([{ ...entry, until }])).toThrow();
    }
});
