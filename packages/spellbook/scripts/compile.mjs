// Regenerates contracts/<name>.json. Run deliberately: a contract's address depends on its
// codeHash, so artifacts are committed and never rebuilt with the package.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { compile } from "@arkade-os/compiler";

const root = new URL("../", import.meta.url);
const files = {};
for (const dir of ["lib", "contracts"]) {
    for (const f of readdirSync(new URL(`${dir}/`, root)).filter((f) => f.endsWith(".ark"))) {
        files[`@arkade-os/spellbook/${dir}/${f}`] = readFileSync(
            new URL(`${dir}/${f}`, root),
            "utf8",
        ).replaceAll("\r\n", "\n");
    }
}

for (const f of readdirSync(new URL("contracts/", root)).filter((f) => f.endsWith(".ark"))) {
    const entry = `@arkade-os/spellbook/contracts/${f}`;
    const { artifact, diagnostics } = await compile({ entry, files }, { debug: false });
    // Compiler 0.2 reports permissionless spends. The VM enforces the payout or renewal constraints.
    const expected =
        {
            "beacon_member.ark": ["authorize", "refund", "renew"],
            "beacon_order.ark": ["fill", "refund", "renew"],
        }[f] ?? [];
    const unexpected = diagnostics.filter(
        (d) =>
            d.severity !== "warning" ||
            d.code !== "unsigned-spend-path" ||
            d.file !== entry ||
            !expected.some((name) => d.message.startsWith("function '" + name + "' ")),
    );
    if (!artifact || unexpected.length > 0) {
        console.error(JSON.stringify(diagnostics, null, 2));
        process.exit(1);
    }
    delete artifact.updatedAt;
    writeFileSync(
        new URL(`contracts/${f.replace(/\.ark$/, ".json")}`, root),
        JSON.stringify(artifact, null, 2) + "\n",
    );
}
