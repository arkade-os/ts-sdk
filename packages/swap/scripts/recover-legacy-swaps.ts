import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
    EsploraProvider,
    InMemoryContractRepository,
    InMemoryWalletRepository,
    RestOperatorProvider,
    Wallet,
    type Identity,
} from "@arkade-os/sdk";
import {
    createSwapClient,
    InMemoryAssetSwapRepository,
    quoteIdOfSwapId,
    type Swap,
    type SwapClient,
} from "@arkade-os/swap";
import {
    identityFromSecret,
    parseExport,
    planRecovery,
    recoveryOpensAt,
    type LegacyExport,
    type PlanLine,
} from "./recover-legacy-plan.ts";

export interface RecoverOptions {
    /** The identity that made the swaps; `recover` builds its own wallet around it. */
    readonly identity: Identity;
    readonly exported: LegacyExport;
    readonly arkUrl: string;
    readonly esploraUrl?: string;
    /** Open the client read-only: nothing is signed, cancelled or recovered. */
    readonly dryRun?: boolean;
    readonly timeoutMs?: number;
    readonly pollMs?: number;
}

export interface RecoveryLine extends PlanLine {
    /** The client's outcome; absent when the client does not surface the row. */
    readonly outcome?: string;
    readonly txid?: string;
    readonly reason?: string;
}

type Action = { readonly txid?: string; readonly reason: string };

const DONE = new Set(["claimed", "paid", "refunded", "lapsed", "cancelled", "filled", "failed"]);
const nowSeconds = () => Math.floor(Date.now() / 1000);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const text = (value: unknown) => (typeof value === "string" ? value : undefined);

async function seed(repository: InMemoryAssetSwapRepository, row: Record<string, unknown>) {
    if (row.family === "rfq" || row.family === "offer") {
        return repository.saveSwapRecord(row as never);
    }
    if (typeof row.rfqId === "string") return repository.saveRfqSwap(row as never);
    if (typeof row.id === "string" && typeof row.status === "string") {
        return repository.saveSwap(row as never);
    }
}

export async function recover(options: RecoverOptions): Promise<RecoveryLine[]> {
    const plan = planRecovery(options.exported);
    const contractRepository = new InMemoryContractRepository();
    for (const row of options.exported.contracts) await contractRepository.saveContract(row);
    const repository = new InMemoryAssetSwapRepository();
    for (const row of options.exported.swaps) await seed(repository, row);

    const esplora = options.esploraUrl;
    const wallet = await Wallet.create({
        identity: options.identity,
        arkProvider: new RestOperatorProvider(options.arkUrl),
        ...(esplora === undefined ? {} : { onchainProvider: new EsploraProvider(esplora) }),
        storage: { walletRepository: new InMemoryWalletRepository(), contractRepository },
        settlementConfig: false,
    });
    const client = createSwapClient({
        wallet,
        repository,
        policy: { drive: options.dryRun ? "readonly" : "auto" },
        ...(esplora === undefined
            ? {}
            : { corridors: { onchain: { chain: { esploraUrl: esplora } } } }),
    });
    const acted = new Map<string, Action>();
    try {
        await client.ready;
        if (!options.dryRun) await drive(client, plan, acted, options);
        return await report(client, repository, plan, acted);
    } finally {
        await client[Symbol.asyncDispose]();
        await wallet.dispose();
    }
}

async function drive(
    client: SwapClient,
    plan: readonly PlanLine[],
    acted: Map<string, Action>,
    options: RecoverOptions,
) {
    const swapIds = new Map(
        (await client.swaps()).map((swap) => [quoteIdOfSwapId(swap.id), swap.id]),
    );
    for (const line of plan) {
        const id = swapIds.get(line.id);
        if (line.action !== "cancel" || id === undefined) continue;
        try {
            acted.set(line.id, { reason: `cancel: ${(await client.cancel(id)).outcome}` });
        } catch (error) {
            acted.set(line.id, { reason: `cancel refused: ${errorText(error)}` });
        }
    }

    const opensAt = recoveryOpensAt(plan);
    const settled = new Set(plan.filter((line) => line.action === "none").map((line) => line.id));
    const finished = (swap: Swap) =>
        DONE.has(swap.outcome) ||
        settled.has(quoteIdOfSwapId(swap.id)) ||
        (swap.refundLocktime !== undefined && nowSeconds() < swap.refundLocktime) ||
        (swap.outcome === "needs_recovery" && nowSeconds() < opensAt) ||
        (acted.has(quoteIdOfSwapId(swap.id)) &&
            !["cancelling", "refunding"].includes(swap.outcome));
    const deadline = Date.now() + (options.timeoutMs ?? 10 * 60_000);
    while (Date.now() < deadline) {
        const swaps = await client.swaps();
        for (const swap of swaps) {
            const key = quoteIdOfSwapId(swap.id);
            const stuck = swap.outcome === "needs_recovery" || swap.outcome === "failed";
            if (!stuck || acted.has(key) || nowSeconds() < opensAt) continue;
            try {
                const result = await client.recover(swap.id);
                acted.set(key, {
                    ...(result.txid === undefined ? {} : { txid: result.txid }),
                    reason: result.recovered ? "recovered" : "recover found nothing to sweep",
                });
            } catch (error) {
                acted.set(key, { reason: `recover refused: ${errorText(error)}` });
            }
        }
        if (swaps.every(finished)) return;
        await sleep(options.pollMs ?? 5_000);
    }
}

async function report(
    client: SwapClient,
    repository: InMemoryAssetSwapRepository,
    plan: readonly PlanLine[],
    acted: Map<string, Action>,
): Promise<RecoveryLine[]> {
    const surfaced = new Map(
        (await client.swaps()).map((swap) => [quoteIdOfSwapId(swap.id), swap]),
    );
    const lines: RecoveryLine[] = [];
    const describe = async (line: PlanLine, swap: Swap | undefined): Promise<RecoveryLine> => {
        if (swap === undefined) {
            const driven = line.store === "record" || line.store === "rfq-v1";
            return driven ? { ...line, reason: "the client does not surface this row" } : line;
        }
        const record = (await repository.getSwapRecord(line.id)) as
            | Record<string, unknown>
            | undefined;
        const spends = record?.lockupSpendTxids;
        const txid =
            acted.get(line.id)?.txid ??
            text(record?.refundTxid) ??
            text(record?.spentTxid) ??
            (Array.isArray(spends) ? text(spends.at(-1)) : undefined);
        const reason = acted.get(line.id)?.reason ?? swap.blockedReason ?? swap.failure;
        return {
            ...line,
            outcome: swap.outcome,
            ...(swap.refundLocktime === undefined ? {} : { unlockAt: swap.refundLocktime }),
            ...(txid === undefined ? {} : { txid }),
            ...(reason === undefined ? {} : { reason }),
        };
    };
    for (const line of plan) {
        lines.push(await describe(line, surfaced.get(line.id)));
        surfaced.delete(line.id);
    }
    for (const [id, swap] of surfaced) {
        const line = {
            id,
            store: "record",
            kind: swap.family,
            action: "drive",
            note: "not in the export",
        } as const;
        lines.push(await describe(line, swap));
    }
    return lines;
}

export function formatLine(line: RecoveryLine): string {
    const open = line.unlockAt !== undefined && !DONE.has(line.outcome ?? "");
    const unlocks = open ? ` (unlocks ${new Date(line.unlockAt! * 1000).toISOString()})` : "";
    return [
        line.id,
        line.kind,
        line.outcome ?? line.action,
        line.txid ?? "-",
        (line.reason ?? line.note) + unlocks,
    ].join("  ");
}

const USAGE =
    "usage: node scripts/recover-legacy-swaps.ts --secret-file <path> --export <file> " +
    "--ark-url <url> [--esplora-url <url>] [--dry-run] [--timeout-minutes <n>]";

async function main() {
    const { values } = parseArgs({
        options: {
            "secret-file": { type: "string" },
            export: { type: "string" },
            "ark-url": { type: "string" },
            "esplora-url": { type: "string" },
            "dry-run": { type: "boolean", default: false },
            "timeout-minutes": { type: "string", default: "10" },
        },
    });
    const secretFile = values["secret-file"];
    const exportFile = values.export;
    const arkUrl = values["ark-url"];
    if (secretFile === undefined || exportFile === undefined || arkUrl === undefined) {
        throw new Error(USAGE);
    }
    const minutes = Number(values["timeout-minutes"]);
    if (!Number.isFinite(minutes) || minutes <= 0) {
        throw new Error(`--timeout-minutes must be a positive number
${USAGE}`);
    }
    const network = (await new RestOperatorProvider(arkUrl).getInfo()).network;
    const lines = await recover({
        identity: identityFromSecret(readFileSync(secretFile, "utf8"), network === "bitcoin"),
        exported: parseExport(readFileSync(exportFile, "utf8")),
        arkUrl,
        ...(values["esplora-url"] === undefined ? {} : { esploraUrl: values["esplora-url"] }),
        dryRun: values["dry-run"],
        timeoutMs: minutes * 60_000,
    });
    for (const line of lines) console.log(formatLine(line));
}

if (import.meta.main) {
    main().catch((error) => {
        console.error(errorText(error));
        process.exitCode = 1;
    });
}
