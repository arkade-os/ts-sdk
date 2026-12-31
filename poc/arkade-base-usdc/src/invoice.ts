import bolt11 from "light-bolt11-decoder";

const PAYMENT_HASH = /^[0-9a-f]{64}$/;
const DEFAULT_INVOICE_EXPIRY_SECONDS = 3600;

export interface InvoiceFacts {
    readonly paymentHash: string;
    readonly amountSats: number;
    readonly expiresAt: number;
}

const valueOf = (decoded: { sections: readonly unknown[] }, name: string): unknown =>
    (decoded.sections as readonly { name: string; value?: unknown }[]).find(
        (section) => section.name === name,
    )?.value;

export const decodeInvoice = (invoice: string): InvoiceFacts => {
    const decoded = bolt11.decode(invoice);
    const timestamp = valueOf(decoded, "timestamp");
    if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) {
        throw new Error("BOLT11 invoice carries no timestamp");
    }
    const expiry = valueOf(decoded, "expiry");
    const expiresAt =
        timestamp + (typeof expiry === "number" ? expiry : DEFAULT_INVOICE_EXPIRY_SECONDS);
    const paymentHash = valueOf(decoded, "payment_hash");
    if (typeof paymentHash !== "string" || !PAYMENT_HASH.test(paymentHash)) {
        throw new Error("BOLT11 invoice carries no payment hash");
    }
    const millisats = valueOf(decoded, "amount");
    const amountSats =
        typeof millisats === "string" ? Number(BigInt(millisats) / 1000n) : 0;
    return { paymentHash, amountSats, expiresAt };
};

export const isAmountlessBolt11 = (value: string): boolean => {
    try {
        return decodeInvoice(value).amountSats === 0;
    } catch {
        return false;
    }
};
