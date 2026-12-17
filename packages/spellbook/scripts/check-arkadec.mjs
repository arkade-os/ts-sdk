import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    copyFileSync,
    mkdirSync,
    mkdtempDisposableSync,
    readFileSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as spells from "@arkade-os/spellbook";
import elasticHashes from "../test/fixtures/elastic-hashes.json" with { type: "json" };

const dir = mkdtempDisposableSync(join(tmpdir(), "spellbook-"));

function check(entry, expected) {
    execFileSync(
        "arkadec",
        ["--include-path", ".", entry, "--deny", "warnings", "-o", "out.json"],
        {
            cwd: dir.path,
            stdio: "inherit",
        },
    );
    const artifact = JSON.parse(readFileSync(join(dir.path, "out.json"), "utf8"));
    assert.equal(artifact.compiler.version, "0.3.0");
    assert.equal(artifact.codeHash, expected, entry);
    if (entry === "evmnet.ark" && process.argv.includes("--write-fixture")) {
        const cache = new URL("../node_modules/.cache/", import.meta.url);
        mkdirSync(cache, { recursive: true });
        writeFileSync(new URL("evmnet.json", cache), JSON.stringify(artifact));
    }
}

try {
    for (const [file, source] of Object.entries(spells.Evmnet.files)) {
        const path = join(dir.path, file);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, source);
    }
    for (const [name, hash] of Object.entries(elasticHashes)) check(spells[name].path, hash);
    for (const [fixture, hash] of Object.entries({
        "evmnet.ark": "sha256:6c33a66af1b6ba85fb6aa15eef4b412cdfc0a993899845dd7a72fcec69b5e6ea",
        "batch-vault.ark":
            "sha256:6fe38c9803feb83d30283123ecc66415326def0f39a0345a1927c53541f6ca06",
    })) {
        copyFileSync(
            new URL("../test/fixtures/" + fixture, import.meta.url),
            join(dir.path, fixture),
        );
        check(fixture, hash);
    }
} finally {
    dir.remove();
}
