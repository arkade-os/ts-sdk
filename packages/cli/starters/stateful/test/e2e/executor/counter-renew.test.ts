import type { DeploymentRecord } from "@arkade-os/cli";
import { beforeAll, expect, it, vi } from "vitest";
import { vmIt } from "../../vm.ts";
import { cli, deploy, freshCoin, live } from "../counter.ts";

let r: DeploymentRecord;
beforeAll(async () => {
    await freshCoin("dev:dev1", 20_000n);
    r = await deploy("dev:dev1");
}, 120_000);

vmIt("counts before its renewal", { timeout: 120_000 }, async () => {
    await cli("call", "Counter", "increment", "--account", "dev:dev1");
    expect((await live()).count).toBe(1n);
});

// A coin of this stack lives 1,024 seconds and the executor renews it within renewal_window, 512
// seconds, of its expiry: about nine minutes after it is made.
it("is renewed by the executor with its count", { timeout: 1_200_000 }, async () => {
    expect(r.delegation).toBeDefined();
    expect(Object.keys(r.templates ?? {})).toEqual(["renew"]);
    const before = await live();

    // The renewed coin is a new outpoint at the same address, which `arkade` follows to; the batch
    // that made it carries the count on.
    const renewed = await vi.waitFor(
        async () => {
            const now = await live();
            expect(now.outpoint).not.toBe(before.outpoint);
            return now;
        },
        { timeout: 1_100_000, interval: 10_000 },
    );
    expect(renewed.count).toBe(before.count);
});

vmIt("counts on from the renewed coin", { timeout: 120_000 }, async () => {
    const { count } = await live();
    await cli("call", "Counter", "increment", "--account", "dev:dev1");
    expect((await live()).count).toBe(count + 1n);
});
