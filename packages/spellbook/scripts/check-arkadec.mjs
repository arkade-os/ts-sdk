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
import { Evmnet } from "@arkade-os/spellbook";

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
}

try {
    for (const [file, source] of Object.entries(Evmnet.files)) {
        const path = join(dir.path, file);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, source);
    }
    const fixture = "evmnet.ark";
    copyFileSync(new URL("../test/fixtures/" + fixture, import.meta.url), join(dir.path, fixture));
    check(fixture, "sha256:6c33a66af1b6ba85fb6aa15eef4b412cdfc0a993899845dd7a72fcec69b5e6ea");
} finally {
    dir.remove();
}
