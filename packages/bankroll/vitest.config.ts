import { resolve } from "node:path";
import { defineConfig, mergeConfig } from "vitest/config";
import base from "../../config/vitest.base";

export default mergeConfig(
    base,
    defineConfig({
        resolve: {
            // CI builds only the SDK before the integration tests.
            alias: { "@arkade-os/vault": resolve(import.meta.dirname, "../vault/src/index.ts") },
        },
    }),
);
