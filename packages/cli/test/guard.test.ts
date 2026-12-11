import type { NetworkName } from "@arkade-os/sdk";
import { describe, expect, it, vi } from "vitest";
import type { ArkadeContext } from "../src/context";
import { confirmBroadcast } from "../src/guard";

const ctx = (network: NetworkName, yes: boolean, answer = "") => {
    const prompt = vi.fn(async () => answer);
    const c = { network, flags: { network, yes }, io: { out() {}, err() {}, prompt } };
    return { ctx: c as unknown as ArkadeContext, prompt };
};

describe("confirmBroadcast", () => {
    it("asks on bitcoin and aborts unless the answer is y", async () => {
        const no = ctx("bitcoin", false, "n");
        await expect(confirmBroadcast(no.ctx, ["amount 1 sats"])).rejects.toThrow("aborted");
        const yes = ctx("bitcoin", false, "y");
        await confirmBroadcast(yes.ctx, ["amount 1 sats"]);
        expect(yes.prompt).toHaveBeenCalledOnce();
    });

    it("never prompts with --yes or off bitcoin", async () => {
        for (const c of [ctx("bitcoin", true), ctx("regtest", false)]) {
            await confirmBroadcast(c.ctx, ["amount 1 sats"]);
            expect(c.prompt).not.toHaveBeenCalled();
        }
    });
});
