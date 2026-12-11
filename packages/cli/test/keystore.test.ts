import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { UserError } from "../src/cli";
import { readKeystore, writeKeystore } from "../src/accounts/keystore";

const N = 2 ** 10;
let file: string;

beforeEach(() => {
    const home = mkdtempSync(join(tmpdir(), "arkade-home-"));
    process.env.ARKADE_HOME = home;
    file = join(home, "keystore", "alice.json");
});

describe("keystore", () => {
    it("round trips a secret with mode 0600", async () => {
        await writeKeystore("alice", "secret words", "mnemonic", "pw", { N });
        expect(await readKeystore("alice", "pw")).toEqual({
            kind: "mnemonic",
            secret: "secret words",
        });
        expect(statSync(file).mode & 0o777).toBe(0o600);
        expect(statSync(join(file, "..")).mode & 0o777).toBe(0o700);
    });

    it("rejects a wrong password and leaves the file alone", async () => {
        await writeKeystore("alice", "s", "key", "pw", { N });
        const before = readFileSync(file);
        await expect(readKeystore("alice", "nope")).rejects.toEqual(
            new UserError("wrong password for keystore alice"),
        );
        expect(readFileSync(file)).toEqual(before);
    });

    it("rejects a truncated file as corrupted", async () => {
        await writeKeystore("alice", "s", "key", "pw", { N });
        writeFileSync(file, readFileSync(file).subarray(0, 40));
        await expect(readKeystore("alice", "pw")).rejects.toThrow(/keystore alice is corrupted/);
    });

    it("never overwrites an existing keystore", async () => {
        await writeKeystore("alice", "first", "key", "pw", { N });
        const before = readFileSync(file);
        await expect(writeKeystore("alice", "second", "key", "pw", { N })).rejects.toThrow(
            /already exists/,
        );
        expect(readFileSync(file)).toEqual(before);
    });

    it("rejects a name that escapes the keystore directory", async () => {
        await expect(writeKeystore("../x", "s", "key", "pw", { N })).rejects.toThrow(UserError);
    });

    it("reports a missing keystore", async () => {
        await expect(readKeystore("ghost", "pw")).rejects.toThrow(/no keystore named ghost/);
    });
});
