import { resolve } from "node:path";
import { configDefaults, defineConfig } from "vitest/config";

const SDK_SRC = resolve(import.meta.dirname, "../packages/sdk/src");

export default defineConfig({
    resolve: {
        // Resolve the SDK to source in tests, so other packages see current
        // SDK source without a rebuild. See #986.
        alias: [
            { find: /^@arkade-os\/sdk$/, replacement: `${SDK_SRC}/index.ts` },
            { find: /^@arkade-os\/sdk\/(.+)$/, replacement: `${SDK_SRC}/$1` },
        ],
    },
    test: {
        globals: true,
        // each package symlinks the regtest submodule into its root; that tree
        // carries its own node:test suites, which vitest cannot run
        exclude: [...configDefaults.exclude, "regtest/**"],
        environment: "node",
        fileParallelism: false,
        reporters: ["verbose"],
        coverage: {
            provider: "v8",
            reporter: ["text", "html"],
            exclude: [
                "node_modules/**",
                "dist/**",
                "**/*.test.ts",
                "**/*.spec.ts",
                "**/__tests__/**",
            ],
        },
    },
});
