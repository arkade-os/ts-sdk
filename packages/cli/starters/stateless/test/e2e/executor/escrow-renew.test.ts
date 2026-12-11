import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { cli, deploy, freshCoin } from "../escrow.ts";

const outpoint = async () =>
    /live coin {2}([0-9a-f]{64}:\d+)/.exec(await cli("inspect", "Escrow"))?.[1];

// A coin of this stack lives 1,024 seconds and the executor renews it within renewal_window, 512
// seconds, of its expiry: about nine minutes after it is made.
it("is renewed by the executor before it expires, and still spends", {
    timeout: 1_200_000,
}, async () => {
    await freshCoin("dev:dev1", 20_000n);
    const r = await deploy("dev:dev1");
    expect(r.delegation).toBeDefined();
    expect(Object.keys(r.templates ?? {})).toEqual(["renew"]);
    const funded = `${r.funding.txid}:${r.funding.vout}`;
    expect(await outpoint()).toBe(funded);

    // The renewed coin is a new outpoint at the same address, which `arkade` follows to.
    await vi.waitFor(
        async () => {
            const now = await outpoint();
            expect(now).toBeDefined();
            expect(now).not.toBe(funded);
        },
        { timeout: 1_100_000, interval: 10_000 },
    );

    const spends = mkdtempSync(join(tmpdir(), "escrow-"));
    try {
        const spend = join(spends, "release.json");
        await cli("call", "Escrow", "release", "--sign-only", "-o", spend, "--account", "dev:dev1");
        await cli("sign", spend, "--account", "dev:dev2");
        await cli("submit", spend);
    } finally {
        rmSync(spends, { recursive: true, force: true });
    }
    expect(await cli("inspect", "Escrow")).toMatch(/live coin {2}none, spent by/);
});
