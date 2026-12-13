import { it, type TestOptions } from "vitest";

// ponytail: @arkade-os/vm runs increment's binding expression and is not on npm yet, so a project
// `arkade init` makes has none. Once it is, the project depends on it and this file goes.
const missing = await import("@arkade-os/vm" as string).then(
    () => false,
    () => true,
);

type Body = () => Promise<void>;

/** An `it` that skips, saying why in its name, without @arkade-os/vm. */
export function vmIt(name: string, ...rest: [Body] | [TestOptions, Body]): void {
    const [options, fn] = rest.length === 1 ? [{}, rest[0]] : rest;
    it.skipIf(missing)(
        missing ? `${name} (skipped: @arkade-os/vm is not installed)` : name,
        options,
        fn,
    );
}
