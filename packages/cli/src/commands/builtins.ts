import { builtinDocs } from "@arkade-os/compiler";
import type { Command } from "../cli";

export const usage = "print the compiler's built-in function reference as JSON";

export const run: Command["run"] = async (_args, _flags, io) => {
    io.out(JSON.stringify(await builtinDocs(), null, 2));
};
