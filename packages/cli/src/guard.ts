import { UserError } from "./cli";
import type { ArkadeContext } from "./context";

/** On mainnet, shows what is about to be broadcast and waits for a "y"; `--yes` skips the question. */
export async function confirmBroadcast(
    ctx: ArkadeContext,
    lines: string[],
    action = "broadcast",
): Promise<void> {
    if (ctx.network !== "bitcoin" || ctx.flags.yes) return;
    for (const line of lines) ctx.io.err(line);
    const answer = await ctx.io.prompt(`${action} on bitcoin? [y/N] `);
    if (!/^y(es)?$/i.test(answer.trim())) throw new UserError("aborted");
}
