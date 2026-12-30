import { readFileSync } from "node:fs";
import { defineConfig, mergeConfig } from "vitest/config";
import base from "../../config/vitest.base";

export default mergeConfig(
    base,
    defineConfig({
        plugins: [
            {
                name: "ark-text",
                enforce: "pre",
                load(id) {
                    if (id.endsWith(".ark")) {
                        return `export default ${JSON.stringify(readFileSync(id, "utf8"))}`;
                    }
                },
            },
        ],
    }),
);
