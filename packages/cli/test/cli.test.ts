import { describe, expect, it } from "vitest";
import { commands, run, UserError, type Io } from "../src/cli";

const capture = () => {
    const out: string[] = [];
    const err: string[] = [];
    const io: Io = {
        out: (s) => void out.push(s),
        err: (s) => void err.push(s),
        prompt: async () => "",
    };
    return { io, out, err };
};

describe("cli", () => {
    it("prints usage and exits 2 for an unknown command", async () => {
        const { io, err } = capture();
        expect(await run(["nope"], io)).toBe(2);
        expect(err.join("\n")).toMatch(/usage: arkade/);
    });

    it("builtins prints the compiler reference as JSON", async () => {
        const { io, out } = capture();
        expect(await run(["builtins"], io)).toBe(0);
        expect(JSON.parse(out.join("")).functions).toBeDefined();
    });

    it("prints a UserError's message only and exits 1", async () => {
        const { io, err } = capture();
        commands.boom = {
            usage: "",
            run: async () => {
                throw new UserError("nothing to do");
            },
        };
        try {
            expect(await run(["boom"], io)).toBe(1);
        } finally {
            delete commands.boom;
        }
        expect(err).toEqual(["nothing to do"]);
    });

    it("strips global flags and hands the rest to the command", async () => {
        const { io } = capture();
        let seen: unknown;
        commands.spy = {
            usage: "",
            run: async (args, flags) => {
                seen = { args, flags };
            },
        };
        try {
            await run(
                ["spy", "--network", "mutinynet", "x", "--yes", "--check", "--", "--yes"],
                io,
            );
        } finally {
            delete commands.spy;
        }
        expect(seen).toEqual({
            args: ["x", "--check", "--", "--yes"],
            flags: { network: "mutinynet", yes: true },
        });
    });
});
