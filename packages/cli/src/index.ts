import type { ArkadeConfig } from "./project";

export type { ArkadeConfig, NetworkConfig } from "./project";

/** Types an `arkade.config.ts`. */
export function defineConfig(c: ArkadeConfig): ArkadeConfig {
    return c;
}
