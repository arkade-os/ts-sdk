import { describe, expect, it } from "vitest";
import { parseVariables } from "../src/args";
import { UserError } from "../src/cli";

const K1 = `02${"11".repeat(32)}`;
const K2 = `03${"22".repeat(32)}`;
const declared = {
    oracles_0: "pubkey",
    oracles_1: "pubkey",
    amount: "int",
    h: "bytes32",
} as const;
const base = { h: "aa".repeat(32) };

describe("parseVariables", () => {
    it("flattens arrays with _", () => {
        const out = parseVariables(declared, base, { oracles: [K1, K2], amount: 1 }, []);
        expect(out.oracles_0).toBe(K1);
        expect(out.oracles_1).toBe(K2);
    });

    it("encodes ints as minimal script numbers", () => {
        const d = { n: "int" } as const;
        expect(parseVariables(d, {}, { n: "5" }, []).n).toBe("05");
        expect(parseVariables(d, {}, { n: "12345678901234567890" }, []).n).toBe(
            "d20a1feb8ca954ab00",
        );
        expect(() => parseVariables(d, {}, { n: 2 ** 60 }, [])).toThrow(UserError);
    });

    it("lets --var override the JSON, and the JSON the base", () => {
        const d = { amount: "int", h: "bytes32" } as const;
        expect(parseVariables(d, base, { amount: 5 }, ["amount=7"]).amount).toBe("07");
        expect(parseVariables(d, base, { amount: 5, h: "bb".repeat(32) }, []).h).toBe(
            "bb".repeat(32),
        );
    });

    it("names the variable and type on a bad value", () => {
        expect(() => parseVariables({ h: "bytes32" }, {}, { h: "zz" }, [])).toThrow(
            /variable h: expected bytes32/,
        );
        expect(() => parseVariables({ h: "bytes32" }, {}, undefined, ["h=aabb"])).toThrow(
            /variable h: expected bytes32/,
        );
    });

    it("checks bool and signature", () => {
        const d = { b: "bool", s: "signature" } as const;
        const out = parseVariables(d, {}, { b: true }, [`s=${"00".repeat(64)}`]);
        expect(out).toEqual({ b: "01", s: "00".repeat(64) });
        expect(parseVariables({ b: "bool" }, {}, undefined, ["b=false"]).b).toBe("");
        expect(() => parseVariables({ b: "bool" }, {}, { b: "yes" }, [])).toThrow(/expected bool/);
    });

    it("rejects missing and unknown variables", () => {
        expect(() => parseVariables({ h: "bytes32" }, {}, undefined, [])).toThrow(
            /missing variable/,
        );
        expect(() => parseVariables({}, {}, { x: 1 }, [])).toThrow(/unknown variable x/);
    });

    it("checks asset ids are 34 bytes and lets a signature be empty", () => {
        expect(parseVariables({ a: "asset" }, {}, undefined, [`a=${"ab".repeat(34)}`]).a).toBe(
            "ab".repeat(34),
        );
        expect(() => parseVariables({ a: "asset" }, {}, undefined, ["a=abcd"])).toThrow(
            /variable a: expected asset/,
        );
        expect(parseVariables({ s: "signature" }, {}, undefined, ["s="]).s).toBe("");
        expect(() => parseVariables({ s: "bytes32" }, {}, undefined, ["s="])).toThrow(/expected/);
    });

    it("treats inherited names as unknown", () => {
        expect(() => parseVariables({}, {}, undefined, ["constructor=1"])).toThrow(
            /unknown variable/,
        );
    });
});
