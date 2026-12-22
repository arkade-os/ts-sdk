// Regenerates contracts/<name>.json. Run deliberately: a contract's address depends on its
// codeHash, so artifacts are committed and never rebuilt with the package.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { compile } from "@arkade-os/compiler";

const root = new URL("../", import.meta.url);
const arkFiles = (dir) =>
    readdirSync(new URL(`${dir}/`, root), { recursive: true })
        .map((f) => String(f).replaceAll("\\", "/"))
        .filter((f) => f.endsWith(".ark"));
const files = {};
for (const dir of ["lib", "contracts"]) {
    for (const f of arkFiles(dir)) {
        files[`@arkade-os/spellbook/${dir}/${f}`] = readFileSync(
            new URL(`${dir}/${f}`, root),
            "utf8",
        );
    }
}

for (const f of arkFiles("contracts")) {
    const entry = `@arkade-os/spellbook/contracts/${f}`;
    const { artifact, diagnostics } = await compile({ entry, files }, { debug: false });
    if (!artifact || diagnostics.length > 0) {
        console.error(JSON.stringify(diagnostics, null, 2));
        process.exit(1);
    }
    writeFileSync(
        new URL(`contracts/${f.replace(/\.ark$/, ".json")}`, root),
        JSON.stringify(artifact, null, 2) + "\n",
    );
}
