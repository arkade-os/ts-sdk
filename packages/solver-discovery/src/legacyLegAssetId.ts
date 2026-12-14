import type { Corridor } from "./types.ts";

export const LEGACY_ASSET_ID = /^(btc|[0-9a-f]{68})$/;

export function qualifyLegacyAssetId(
    id: string | undefined,
    corridor: Corridor,
    network: string,
): string | undefined {
    if (id === undefined || !LEGACY_ASSET_ID.test(id)) return undefined;
    const asset = id === "btc" ? `slip44:${network === "bitcoin" ? 0 : 1}` : `asset:${id}`;
    return `${corridor}:${network}/${asset}`;
}
