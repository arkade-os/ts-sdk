import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type OrderStatus =
    | "quoted"
    | "paying"
    | "invoice_paid"
    | "delivered"
    | "failed"
    | "refunded";

export interface StoredOrder {
    readonly id: string;
    routeId: string;
    bridgeId: string;
    orderId?: string;
    statusToken?: string;
    recipient: string;
    refundDestination: string;
    token: "USDC";
    chain: "base";
    paymentHash: string;
    invoice: string;
    inputSats: string;
    invoiceSats: string;
    expectedUsdc: string;
    minUsdc: string;
    feeAmount: string;
    feeAsset: string;
    priceExpiresAt: number;
    invoiceExpiresAt: number;
    maxSlippageBps: number;
    swapId?: string;
    swapFeeSats?: string;
    walletSpendSats?: string;
    preimage?: string;
    baseTxHash?: string;
    receivedUsdc?: string;
    status: OrderStatus;
    error?: string;
    payStartedAt?: number;
    createdAt: number;
    updatedAt: number;
}

interface StoreFile {
    orders: StoredOrder[];
}

export class OrderStore {
    constructor(private readonly path: string) {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    }

    load(): StoredOrder[] {
        try {
            const parsed = JSON.parse(readFileSync(this.path, "utf8")) as StoreFile;
            return Array.isArray(parsed.orders) ? parsed.orders : [];
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
            throw error;
        }
    }

    save(orders: StoredOrder[]): void {
        mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
        const tmp = `${this.path}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify({ orders }, null, 2), { mode: 0o600 });
        renameSync(tmp, this.path);
    }
}

export const dataDir = (root: string): string => join(root, ".data");
