import { bech32 } from "@scure/base";
import {
    collectContracts,
    collectPages,
    MnemonicIdentity,
    SingleKey,
    type Contract,
    type ContractRepository,
    type Identity,
    type PageRequest,
} from "@arkade-os/sdk";
import type { AssetSwapRepository, RfqSwapPageCursor } from "../src/repository.ts";

/** The wallet export: swap repository rows and contract rows, exactly as stored. */
export interface LegacyExport {
    readonly version: 1;
    readonly swaps: readonly Record<string, unknown>[];
    readonly contracts: readonly Contract[];
}

export type RowStore = "record" | "rfq-v1" | "offer-v1" | "contract" | "unrecognized";

export interface PlanLine {
    /** The row's own key: record id, v1 `rfqId`, v1 offer id, or contract script. */
    readonly id: string;
    readonly store: RowStore;
    readonly kind: string;
    /** `drive`: the client refunds or claims; `cancel`: an explicit offer cancel; `manual`: see
     * RECOVER-LEGACY.md. */
    readonly action: "drive" | "cancel" | "none" | "manual";
    /** Unix seconds before which no refund can land. */
    readonly unlockAt?: number;
    readonly note: string;
}

/** Dump a wallet's swap and contract stores into the format `recover-legacy-swaps.ts` reads. */
export async function exportLegacy(
    swaps: AssetSwapRepository,
    contracts: ContractRepository,
): Promise<LegacyExport> {
    const rows = [
        ...(await collectPages((page: PageRequest) => swaps.getSwapRecordsPage(page))),
        ...(await collectPages((page: PageRequest<RfqSwapPageCursor>) =>
            swaps.getRfqSwapsPage({}, page),
        )),
        ...(await collectPages((page: PageRequest) => swaps.getAssetSwapsPage(page))),
    ];
    return {
        version: 1,
        swaps: rows as unknown as Record<string, unknown>[],
        contracts: await collectContracts(contracts),
    };
}

const RFQ_DONE = new Set(["settled", "refunded", "failed"]);
// The client reports every other offer status as needs_recovery (client/outcome.ts OFFER_OUTCOME).
const OFFER_DONE = new Set(["fulfilled", "cancelled"]);
const OFFER_CANCEL = new Set(["pending", "cancelling"]);
const WALLET_OWNED = new Set(["default", "delegate", "boarding"]);

const text = (value: unknown): string | undefined =>
    typeof value === "string" ? value : undefined;

const offerAction = (state: string): PlanLine["action"] =>
    OFFER_DONE.has(state) ? "none" : OFFER_CANCEL.has(state) ? "cancel" : "drive";

export function parseExport(json: string): LegacyExport {
    const parsed = JSON.parse(json) as Partial<LegacyExport>;
    if (parsed.version !== 1 || !Array.isArray(parsed.swaps) || !Array.isArray(parsed.contracts)) {
        throw new Error(
            "expected a legacy swap export: { version: 1, swaps: [...], contracts: [...] }",
        );
    }
    return parsed as LegacyExport;
}

function planSwap(row: Record<string, unknown>): PlanLine {
    const state = text(row.state) ?? text(row.status) ?? "unknown";
    if (row.family === "rfq") {
        return {
            id: String(row.id),
            store: "record",
            kind: text(row.kind) ?? "rfq",
            action: RFQ_DONE.has(state) ? "none" : "drive",
            ...(typeof row.refundLocktime === "number" ? { unlockAt: row.refundLocktime } : {}),
            note: state,
        };
    }
    if (row.family === "offer") {
        const binding = row.binding as { version?: unknown } | undefined;
        return {
            id: String(row.id),
            store: "record",
            kind: text(binding?.version) ?? "offer",
            action: offerAction(state),
            note: state,
        };
    }
    if (typeof row.rfqId === "string") {
        return {
            id: row.rfqId,
            store: "rfq-v1",
            kind: text(row.kind) ?? "rfq",
            action: RFQ_DONE.has(state) ? "none" : "drive",
            note: state,
        };
    }
    if (typeof row.id === "string" && typeof row.status === "string") {
        // The rows the client adopts as offers on restore (client/legacyRecords.ts), keyed, like
        // `row.id`, by the funding txid.
        const adoptable = (!!row.offerHex || !!row.binding) && !!row.fundingTxid;
        const done = OFFER_DONE.has(state);
        return {
            id: row.id,
            store: "offer-v1",
            kind: row.htlcPkScriptHex === undefined ? "offer" : "onchain-htlc",
            action: adoptable ? offerAction(state) : done ? "none" : "manual",
            note: adoptable || done ? state : `${state}; the client cannot adopt this v1 row`,
        };
    }
    return {
        id: text(row.id) ?? text(row.rfqId) ?? "(no id)",
        store: "unrecognized",
        kind: "unknown",
        action: "manual",
        note: "unrecognized row shape",
    };
}

function planContract(row: Contract, lockedBy: Map<string, string>): PlanLine {
    const owner = lockedBy.get(row.script) ?? lockedBy.get(row.address);
    if (owner !== undefined) {
        return {
            id: row.script,
            store: "contract",
            kind: row.type,
            action: "none",
            note: `lockup of ${owner}`,
        };
    }
    const locktime = Number(row.params.refundLocktime);
    return {
        id: row.script,
        store: "contract",
        kind: row.type,
        action: "manual",
        ...(Number.isFinite(locktime) && locktime > 0 ? { unlockAt: locktime } : {}),
        note: "no swap row references this lockup",
    };
}

/** One line per swap row and per contract row the wallet does not own; nothing is dropped. */
export function planRecovery(exported: LegacyExport): PlanLine[] {
    const lockedBy = new Map<string, string>();
    for (const row of exported.swaps) {
        const owner = text(row.id) ?? text(row.rfqId);
        if (owner === undefined) continue;
        for (const key of [
            row.lockupPkScript,
            row.lockupAddress,
            row.swapPkScript,
            row.swapAddress,
        ]) {
            if (typeof key === "string") lockedBy.set(key, owner);
        }
    }
    return [
        ...exported.swaps.map(planSwap),
        ...exported.contracts
            .filter((row) => !WALLET_OWNED.has(row.type))
            .map((row) => planContract(row, lockedBy)),
    ];
}

/** When `client.recover` may run: it sweeps the whole wallet in one round, which an immature
 * lockup fails. Finished rows hold nothing back. */
export const recoveryOpensAt = (plan: readonly PlanLine[]): number =>
    Math.max(0, ...plan.filter((line) => line.action !== "none").map((line) => line.unlockAt ?? 0));

const nsecBytes = (value: string): Uint8Array | undefined => {
    try {
        const { prefix, bytes } = bech32.decodeToBytes(value as `${string}1${string}`);
        return prefix === "nsec" && bytes.length === 32 ? bytes : undefined;
    } catch {
        return undefined;
    }
};

/** A BIP39 mnemonic, or a private key as `nsec` or 64 hex: the forms the web wallet holds. */
export function identityFromSecret(secret: string, isMainnet: boolean): Identity {
    const value = secret.trim();
    if (value.startsWith("nsec1")) {
        const bytes = nsecBytes(value);
        if (bytes === undefined) throw new Error("expected an nsec of a 32-byte key");
        return SingleKey.fromPrivateKey(bytes);
    }
    if (/^[0-9a-f]{64}$/i.test(value)) return SingleKey.fromHex(value);
    return MnemonicIdentity.fromMnemonic(value, { isMainnet });
}
