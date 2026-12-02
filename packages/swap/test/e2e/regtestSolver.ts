import { execFileSync } from "node:child_process";
import { vi } from "vitest";

/** Start a fresh solver process while keeping the regtest wallet and swaps on disk. */
export async function restartRegtestSolver<T>(
    solverUrl: string,
    whileDown?: () => Promise<T>,
): Promise<T | undefined> {
    execFileSync("docker", ["stop", "intent-solver"]);
    try {
        return await whileDown?.();
    } finally {
        execFileSync("docker", ["start", "intent-solver"]);
        await vi.waitFor(
            async () => {
                const response = await fetch(`${solverUrl}/healthz`, {
                    signal: AbortSignal.timeout(2_000),
                });
                if (!response.ok)
                    throw new Error(`solver health check returned ${response.status}`);
            },
            { timeout: 90_000, interval: 1_000 },
        );
    }
}
