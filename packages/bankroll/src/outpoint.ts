export type Outpoint = { readonly txid: string; readonly vout: number };

export const isTransactionId = (id: unknown): id is string =>
    typeof id === "string" && /^[0-9a-f]{64}$/.test(id);

export function validVout(index: number | undefined): index is number {
    return index !== undefined && Number.isInteger(index) && index >= 0 && index <= 0xffffffff;
}

export function sameOutpoint(a: Outpoint, b: Outpoint | undefined): boolean {
    return a.txid === b?.txid && a.vout === b.vout;
}
