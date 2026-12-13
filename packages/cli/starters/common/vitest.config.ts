import { readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";

export default defineConfig({
    plugins: [
        {
            // `import source from "./x.ark"` gives the file's text.
            name: "ark-text",
            enforce: "pre",
            load(id) {
                if (id.endsWith(".ark")) {
                    return `export default ${JSON.stringify(readFileSync(id, "utf8"))}`;
                }
            },
        },
    ],
});
