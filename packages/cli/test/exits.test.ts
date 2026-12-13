import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { arkade, OnchainProvider } from "@arkade-os/sdk";
import { describe, expect, it } from "vitest";
import { scriptNumHex } from "../src/args";
import { describeExits, exitPaths, exitReadiness, resolveDelays } from "../src/exits";

const htlc: arkade.CompilerArtifact = JSON.parse(
    readFileSync(
        fileURLToPath(new URL("../../sdk/src/script/contracts/unified-htlc.json", import.meta.url)),
        "utf8",
    ),
);

describe("exitPaths", () => {
    it("finds the three unilateral exits of unified-htlc", () => {
        const paths = exitPaths(htlc);
        expect(paths.map((p) => p.function)).toEqual([
            "unilateralClaim",
            "unilateralRefund",
            "unilateralRefundWithoutReceiver",
        ]);
        expect(paths.map((p) => p.csv)).toEqual([
            "<claimDelay>",
            "<jointRefundDelay>",
            "<soloRefundDelay>",
        ]);
        expect(paths[1].signers).toEqual(["<sender>", "<receiver>"]);
    });

    it("has none when every leaf names the operator or the emulator", () => {
        const only: arkade.CompilerArtifact = {
            ...htlc,
            functions: htlc.functions.filter((f) => !f.name.startsWith("unilateral")),
        };
        expect(exitPaths(only)).toEqual([]);
    });
});

const path = exitPaths(htlc)[0];
const OUT = { txid: "aa".repeat(32), vout: 0 };

function chain(status: unknown, tip = { height: 100, time: 0, hash: "" }, mtp?: number) {
    return {
        getTxStatus: async () => {
            if (status instanceof Error) throw status;
            return status;
        },
        getChainTip: async () => tip,
        ...(mtp !== undefined && { getMedianTimePast: async () => mtp }),
    } as unknown as OnchainProvider;
}

describe("exitReadiness", () => {
    it("asks to unroll a coin that is not on chain", async () => {
        const expected = ["not on chain yet: run arkade unroll <Contract>"];
        expect(await exitReadiness(chain(new Error("404")), OUT, path, { csv: 20 })).toEqual(
            expected,
        );
        expect(await exitReadiness(chain({ confirmed: false }), OUT, path, { csv: 20 })).toEqual(
            expected,
        );
    });

    it("counts the blocks left", async () => {
        const status = { confirmed: true, blockHeight: 96, blockTime: 0 };
        const [reason, ...rest] = await exitReadiness(chain(status), OUT, path, { csv: 20 });
        expect(reason).toMatch(/15 more blocks/);
        expect(rest).toEqual([]);
        expect(
            await exitReadiness(chain({ ...status, blockHeight: 81 }), OUT, path, { csv: 20 }),
        ).toEqual([]);
    });

    it("checks a seconds delay against median time, or says it cannot", async () => {
        const status = { confirmed: true, blockHeight: 90, blockTime: 0 };
        const tip = { height: 100, time: 2000, hash: "" };
        const csv = (1 << 22) | 3; // 1536 seconds
        const [reason] = await exitReadiness(chain(status, tip, 1000), OUT, path, { csv });
        expect(reason).toMatch(/536 more seconds/);
        expect(await exitReadiness(chain(status, tip, 400), OUT, path, { csv })).toEqual([]);
        expect((await exitReadiness(chain(status, tip), OUT, path, { csv }))[0]).toMatch(
            /no median time/,
        );
    });

    it("needs the median time past strictly beyond an absolute time", async () => {
        const status = { confirmed: true, blockHeight: 90, blockTime: 0 };
        const tip = { height: 100, time: 1_700_000_000, hash: "" };
        const cltv = tip.time;
        expect((await exitReadiness(chain(status, tip), OUT, path, { cltv }))[0]).toMatch(
            /until time/,
        );
        expect(await exitReadiness(chain(status, tip), OUT, path, { cltv: cltv - 1 })).toEqual([]);
    });

    it("checks an absolute height", async () => {
        const status = { confirmed: true, blockHeight: 90, blockTime: 0 };
        expect((await exitReadiness(chain(status), OUT, path, { cltv: 130 }))[0]).toMatch(
            /30 more blocks/,
        );
        expect(await exitReadiness(chain(status), OUT, path, { cltv: 100 })).toEqual([]);
    });
});

describe("resolveDelays", () => {
    it("reads params from the record and the operator's delay from its info", () => {
        expect(resolveDelays(path, { claimDelay: scriptNumHex(20) }, 144n)).toEqual({ csv: 20 });
        const operator = { ...path, csv: "<OPERATOR_EXIT_DELAY>" };
        expect(resolveDelays(operator, {}, 144n)).toEqual({ csv: 144 });
        expect(resolveDelays(operator, {}, 1024n)).toEqual({ csv: (1 << 22) | 2 });
    });

    it("refuses a param the record lacks", () => {
        expect(() => resolveDelays(path, {}, 144n)).toThrow(/does not set/);
    });
});

describe("describeExits", () => {
    it("says plainly when there is no exit", () => {
        expect(describeExits([], {}, 144n)).toEqual(["no unilateral exit path"]);
    });

    it("states each delay as consensus reads it", () => {
        const exit = (csv: string) => [{ function: "f", leaf: "f", csv, signers: [] }];
        const line = (hex: string) => describeExits(exit("<d>"), { d: hex }, 144n)[0];
        expect(line("14")).toBe("exit f: older <d> (20 blocks); signed by nobody");
        expect(line("010040")).toContain("(512 seconds)");
        // BIP68's disable flag makes OP_CHECKSEQUENCEVERIFY a no-op: no delay at all.
        expect(line("1400008000")).toContain("(none: the disable flag is set)");
        expect(describeExits(exit("<OPERATOR_EXIT_DELAY>"), {}, 1024n)[0]).toContain(
            "(1024 seconds)",
        );
    });
});
