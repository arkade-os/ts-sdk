/**
 * Coalesces concurrent `restore()` calls. A birthday bypass never joins a pruned scan: it runs
 * once that one settles.
 *
 * @internal
 */
export class RestoreQueue {
    private latest?: Promise<void>;
    private latestIgnoresBirthday = false;

    /** The last queued run, until it settles. */
    get pending(): Promise<void> | undefined {
        return this.latest;
    }

    /** `validate` runs only for a call that starts a scan, so a joiner's options are ignored. */
    run(ignoreBirthday: boolean, scan: () => Promise<void>, validate?: () => void): Promise<void> {
        const previous = this.latest;
        if (previous && (this.latestIgnoresBirthday || !ignoreBirthday)) return previous;
        validate?.();
        const run: Promise<void> = (async () => {
            await previous?.catch(() => undefined);
            await scan();
        })().finally(() => {
            if (this.latest === run) this.latest = undefined;
        });
        this.latest = run;
        this.latestIgnoresBirthday = ignoreBirthday;
        return run;
    }
}
