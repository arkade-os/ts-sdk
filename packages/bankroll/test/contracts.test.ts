import { expect, it } from "vitest";
import { compileContract } from "./compile";
import hashes from "./fixtures/hashes.json";

// TokenVault and BeaconBatch are abstract, so they compile through the batch-vault fixture.
it.each(Object.entries(hashes))("compiles %s to its pinned codeHash", async (path, codeHash) => {
    expect((await compileContract(path)).codeHash).toBe(codeHash);
});
