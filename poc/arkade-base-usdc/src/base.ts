const BASE_RPCS = [
    "https://mainnet.base.org",
    "https://base-rpc.publicnode.com",
    "https://base.drpc.org",
    "https://1rpc.io/base",
] as const;
export const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

interface RpcReceipt {
    status?: string;
    logs?: readonly {
        address?: string;
        topics?: readonly string[];
        data?: string;
    }[];
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const rpcOnce = async (url: string, method: string, params: unknown[]): Promise<unknown> => {
    const response = await fetch(url, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            "user-agent": "arkade-base-usdc-poc",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (!response.ok) {
        throw new Error(`Base RPC ${method} failed (${response.status})`);
    }
    const body = (await response.json()) as { result?: unknown; error?: { message?: string } };
    if (body.error) throw new Error(body.error.message ?? `Base RPC ${method} error`);
    return body.result;
};

const rpc = async (method: string, params: unknown[]): Promise<unknown> => {
    let lastError: unknown;
    for (const url of BASE_RPCS) {
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                return await rpcOnce(url, method, params);
            } catch (error) {
                lastError = error;
                const message = error instanceof Error ? error.message : String(error);
                if (!message.includes("(429)") && !message.includes("(403)")) break;
                await sleep(400 * (attempt + 1));
            }
        }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
};

const topicAddress = (topic: string): string => `0x${topic.slice(-40)}`.toLowerCase();

export interface UsdcDelivery {
    readonly txHash: string;
    readonly amount: bigint;
    readonly recipient: string;
}

export const verifyUsdcDelivery = async (
    txHash: string,
    recipient: string,
    minAmount: bigint,
): Promise<UsdcDelivery> => {
    const receipt = (await rpc("eth_getTransactionReceipt", [txHash])) as RpcReceipt | null;
    if (!receipt) throw new Error("Base transaction is not mined yet");
    if (receipt.status !== "0x1") throw new Error("Base transaction failed");

    const want = recipient.toLowerCase();
    let received = 0n;
    for (const log of receipt.logs ?? []) {
        if ((log.address ?? "").toLowerCase() !== BASE_USDC.toLowerCase()) continue;
        if ((log.topics?.[0] ?? "").toLowerCase() !== TRANSFER_TOPIC) continue;
        if (!log.topics?.[2] || topicAddress(log.topics[2]) !== want) continue;
        received += BigInt(log.data ?? "0x0");
    }
    if (received < minAmount) {
        throw new Error(
            `Base USDC received ${received} is below the quoted minimum ${minAmount}`,
        );
    }
    return { txHash, amount: received, recipient: want };
};

export const findRecentUsdcDelivery = async (
    recipient: string,
    minAmount: bigint,
    fromBlockHex?: string,
): Promise<UsdcDelivery | undefined> => {
    const latest = (await rpc("eth_blockNumber", [])) as string;
    const latestNum = BigInt(latest);
    const fromBlock =
        fromBlockHex ?? `0x${(latestNum > 300n ? latestNum - 300n : 0n).toString(16)}`;
    const padded = `0x${recipient.toLowerCase().replace(/^0x/, "").padStart(64, "0")}`;
    const logs = (await rpc("eth_getLogs", [
        {
            fromBlock,
            toBlock: latest,
            address: BASE_USDC,
            topics: [TRANSFER_TOPIC, null, padded],
        },
    ])) as readonly { transactionHash?: string; data?: string }[];

    for (const log of [...logs].reverse()) {
        const amount = BigInt(log.data ?? "0x0");
        if (amount >= minAmount && log.transactionHash) {
            return verifyUsdcDelivery(log.transactionHash, recipient, minAmount);
        }
    }
    return undefined;
};
