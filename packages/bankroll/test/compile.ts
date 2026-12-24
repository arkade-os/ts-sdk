import { readdirSync, readFileSync } from "node:fs";
import { compile } from "@arkade-os/compiler";

const read = (name: string, path: string) =>
    readFileSync(new URL(`../../${name}/${path}`, import.meta.url), "utf8");

const files = Object.fromEntries(
    ["bankroll", "spellbook"].flatMap((name) =>
        ["lib", "contracts"].flatMap((dir) =>
            readdirSync(new URL(`../../${name}/${dir}/`, import.meta.url), { recursive: true })
                .map((file) => `${dir}/${file.toString().replaceAll("\\", "/")}`)
                .filter((path) => path.endsWith(".ark"))
                .map((path) => [`@arkade-os/${name}/${path}`, read(name, path)]),
        ),
    ),
);

/** Compile a contract of this package, given its path in the package. */
export async function compileContract(path: string) {
    const entry = `@arkade-os/bankroll/${path}`;
    const { artifact, diagnostics } = await compile({
        entry,
        files: { ...files, [entry]: read("bankroll", path) },
    });
    if (!artifact || diagnostics.length > 0) throw new Error(JSON.stringify(diagnostics));
    return artifact;
}
