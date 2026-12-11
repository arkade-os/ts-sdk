/**
 * The install hint for `@arkade-os/sdk/<subpath>` when `error` is the import of its optional `peer`
 * failing because the peer is not installed. Any other error is returned as is.
 */
export function optionalPeerError(error: unknown, peer: string, subpath: string): unknown {
    const code = (error as { code?: unknown } | null)?.code;
    if (
        (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") &&
        String((error as Error).message).includes(`'${peer}'`)
    ) {
        return new Error(
            `@arkade-os/sdk/${subpath} needs the optional peer ${peer}: npm install --save-exact ${peer}`,
            { cause: error },
        );
    }
    return error;
}
