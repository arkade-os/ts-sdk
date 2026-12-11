import payout from "../lib/payout.ark";

/**
 * Every `.ark` file of this library, keyed by the path a contract imports it from, so it drops
 * into a compile input with the contract's own source:
 *
 * ```ts
 * import { compile } from "@arkade-os/sdk/compiler";
 * import { files } from "{{name}}";
 *
 * // The contract writes `import { Payout } from "{{name}}/lib/payout.ark";`
 * await compile({ entry, files: { [entry]: source, ...files } }, { singleOperatorKey: true });
 * ```
 */
export const files: Record<string, string> = {
    "{{name}}/lib/payout.ark": payout,
};
