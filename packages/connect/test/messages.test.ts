import { MnemonicIdentity } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import { expect, test } from "vitest";
import { appKeyPath, type Field, reviewMessage, verifySignature } from "../src/messages.js";
import { checkPrefix } from "../src/protocol.js";

const prefix = "arkade-heroes";
const kind: Field = { name: "kind", type: "uint", size: 1, value: "2" };
const fields: Field[] = [
    kind,
    { name: "world", type: "bytes", size: 32, value: "11".repeat(32) },
    {
        name: "program",
        type: "bytes",
        size: 32,
        value: "22".repeat(32),
        display: { format: "program" },
    },
];

test("the Heroes payout card still verifies with the SDK's testnet BIP86 wallet key", async () => {
    const identity = MnemonicIdentity.fromMnemonic("abandon ".repeat(11) + "about", {
        isMainnet: false,
    });
    const key = hex.encode(await identity.xOnlyPublicKey());
    expect(key).toBe("55355ca83c973f1d97ce0e3843c85d78905af16b4dc531bc488e57212d230116");
    const { digest } = reviewMessage(prefix, { fields });
    expect(digest).toBe("67cc2d3f3ce999126915a4b4203dcdd05cce9fa91c9a368ae2a102663dd67aac");
    const signature = hex.encode(await identity.signMessage(hex.decode(digest), "schnorr"));
    expect(verifySignature(key, digest, signature)).toBe(true);
    expect(verifySignature(key, reviewMessage("another-app", { fields }).digest, signature)).toBe(
        false,
    );
    expect(verifySignature(key, digest, "bad")).toBe(false);
});

test("the draft app path binds a canonical origin and network coin type", () => {
    const origin = "https://heroes.mutinynet.arkade.sh";
    expect(appKeyPath(origin, false)).toBe("m/8228'/1'/1632795907'");
    expect(appKeyPath(origin, true)).toBe("m/8228'/0'/1632795907'");
    expect(() => appKeyPath(origin + "/game", true)).toThrow();
});

test("prefix reservations exclude collisions in both directions", () => {
    for (const other of ["arkade", prefix, prefix + "-v2"]) {
        expect(() => checkPrefix(prefix, [other])).toThrow("reserved");
    }
    for (const invalid of ["abc", "x".repeat(65), "abcd\n", "café"]) {
        expect(() => checkPrefix(invalid)).toThrow("printable ASCII");
    }
    checkPrefix(prefix, ["arkade-wallet"]);
});

test("all-digit hex and fixed-width little-endian uint have explicit interpretations", () => {
    const digest = (type: Field["type"], value: string) =>
        reviewMessage(prefix, { fields: [{ ...kind, size: 2, type, value }] }).digest;
    expect(digest("uint", "4660")).toBe(digest("bytes", "3412"));
    expect(digest("uint", "4660")).not.toBe(digest("bytes", "4660"));
});

test("the review exposes exactly the hashed bytes, independent of app labels and grouping", () => {
    const review = reviewMessage("pass", {
        label: "Claim",
        fields: [{ ...kind, size: 2, value: "4660", display: { format: "sats" } }],
    });
    // ASCII "pass", then 0x1234 little-endian. No field metadata or trailing padding.
    expect(review.preimage).toBe("706173733412");
    const regrouped = reviewMessage("pass", {
        fields: [
            { ...kind, name: "first", type: "bytes", value: "34" },
            { ...kind, name: "second", value: "18" },
        ],
    });
    expect(regrouped.preimage).toBe(review.preimage);
    expect(regrouped.digest).toBe(review.digest);
});

test("the review keeps its own snapshot and treats labels as unsigned", () => {
    const display = { format: "int" as const, label: "Move" };
    const field = { ...kind, display };
    const review = reviewMessage(prefix, { fields: [field], label: "Payout" });
    display.label = "Changed";
    field.value = "3";
    expect(review.fields[0].display?.label).toBe("Move");
    expect(review.fields[0].value).toBe("2");
    expect(review.digest).toBe(reviewMessage(prefix, { fields: [kind] }).digest);
});

test("the script element limit includes the domain prefix", () => {
    const message = (size: number) => ({
        fields: [{ ...kind, type: "bytes", size, value: "aa".repeat(size) }],
    });
    reviewMessage(prefix, message(520 - prefix.length));
    expect(() => reviewMessage(prefix, message(521 - prefix.length))).toThrow();
});

test("malformed fields, ambiguous displays and digest overrides never reach approval", () => {
    for (const invalid of [
        { fields, digest: "00".repeat(32) },
        { fields, prefix: "different" },
        { fields: [] },
        { fields: [kind, kind] },
        { fields: [kind], label: "Claim\u202e" },
        ...[
            { type: undefined },
            { size: 0 },
            { size: 1.5 },
            { value: "256" },
            { value: "-1" },
            { value: "01" },
            { value: 1 },
            { name: "__proto__" },
            { type: "bytes", value: "AB" },
            { type: "bytes", value: "abc" },
            { display: { format: "key" } },
            { display: { format: "int", contract: {} } },
        ].map((patch) => ({ fields: [{ ...kind, ...patch }] })),
    ])
        expect(() => reviewMessage(prefix, invalid)).toThrow();
});
