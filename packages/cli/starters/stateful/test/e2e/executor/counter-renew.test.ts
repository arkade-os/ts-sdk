import { expect, vi } from "vitest";
import { vmIt } from "../../vm.ts";
import { cli, deploy, freshCoin, live } from "../counter.ts";

// A coin of this stack lives 1,024 seconds and the executor renews it within renewal_window, 512
// seconds, of its expiry: about nine minutes after it is made.
vmIt(
    "is renewed by the executor with its count, and counts on",
    { timeout: 1_200_000 },
    async () => {
        await freshCoin("dev:dev1", 20_000n);
        const r = await deploy("dev:dev1");
        expect(r.delegation).toBeDefined();
        expect(Object.keys(r.templates ?? {})).toEqual(["renew"]);
        await cli("call", "Counter", "increment", "--account", "dev:dev1");
        const incremented = await live();
        expect(incremented.count).toBe(1n);

        // The renewed coin is a new outpoint at the same address, which `arkade` follows to; the batch
        // that made it carries the count on.
        const renewed = await vi.waitFor(
            async () => {
                const now = await live();
                expect(now.outpoint).not.toBe(incremented.outpoint);
                return now;
            },
            { timeout: 1_100_000, interval: 10_000 },
        );
        expect(renewed.count).toBe(1n);

        await cli("call", "Counter", "increment", "--account", "dev:dev1");
        expect((await live()).count).toBe(2n);
    },
);
