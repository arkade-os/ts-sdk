import { it } from "vitest";

/** Whether @arkade-os/vm is missing: unpublished, so CI has none. Delete with vmIt once it is a devDependency. */
export const VM_MISSING = await import(/* @vite-ignore */ "@arkade-os/vm" as string).then(
    () => false,
    () => true,
);

/** An `it` that skips, saying why in its name, without @arkade-os/vm. */
export function vmIt(name: string, fn: () => Promise<void>, timeout?: number): void {
    it.skipIf(VM_MISSING)(
        VM_MISSING ? `${name} (skipped: @arkade-os/vm is not installed)` : name,
        fn,
        timeout,
    );
}
