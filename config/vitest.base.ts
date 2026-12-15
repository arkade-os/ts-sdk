import { resolve } from "node:path";
import { configDefaults, defineConfig } from "vitest/config";

const SDK_SRC = resolve(import.meta.dirname, "../packages/sdk/src");
const SWAP_SRC = resolve(import.meta.dirname, "../packages/swap/src");

export default defineConfig({
    resolve: {
        // Resolve the SDK's entry points to source in tests, so a swap test
        // sees current SDK source without a rebuild. smoke:dist still covers
        // the built artifact. Anchored regex so subpaths are matched exactly,
        // not by prefix. See issue #986.
        //
        // Only the subpaths that unit tests import by name are aliased. Every
        // other published subpath is left to resolve against its built dist on
        // purpose, so this list stays small and tracks what the tests reach.
        alias: [
            { find: /^@arkade-os\/sdk$/, replacement: `${SDK_SRC}/index.ts` },
            { find: /^@arkade-os\/sdk\/compiler$/, replacement: `${SDK_SRC}/compiler.ts` },
            {
                find: /^@arkade-os\/sdk\/repositories\/sqlite$/,
                replacement: `${SDK_SRC}/repositories/sqlite/index.ts`,
            },
            {
                find: /^@arkade-os\/sdk\/repositories\/realm$/,
                replacement: `${SDK_SRC}/repositories/realm/index.ts`,
            },
            // swap imports its own "protocol" subpath by name in unit tests.
            // Resolve it to source too, so the alias guard (unit tests run
            // before the build) passes with no swap dist present. See #986.
            {
                find: /^@arkade-os\/swap\/protocol$/,
                replacement: `${SWAP_SRC}/protocol.ts`,
            },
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
