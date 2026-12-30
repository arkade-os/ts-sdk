import { Address, OutScript, Transaction } from "@scure/btc-signer";
import { sha256 } from "@scure/btc-signer/utils.js";
import { hex } from "@scure/base";
import { ElectrumWS } from "ws-electrumx-client";
import { getNetwork, type Network, type NetworkName } from "../networks";
import { READ_TIMEOUT_MS } from "../utils/fetch";
import type { Coin } from "../wallet";
import {
    ESPLORA_URL,
    EsploraProvider,
    type ExplorerTransaction,
    type OnchainProvider,
    reconnectDelayMs,
} from "./onchain";

/**
 * The Electrum client methods the providers call. `ElectrumWS` from
 * `ws-electrumx-client` satisfies it; naming the class would make the SDK's
 * declarations depend on its `ws` types, which pull in `@types/node`.
 */
export interface ElectrumSocket {
    request<T = unknown>(
        method: string,
        ...params: (boolean | string | number | (string | number)[])[]
    ): Promise<T>;
    subscribe(
        method: string,
        callback: (...payload: unknown[]) => unknown,
        ...params: (string | number)[]
    ): Promise<void>;
    unsubscribe(method: string, ...params: (string | number)[]): Promise<unknown>;
    close(reason: string): Promise<boolean>;
}

/**
 * Default WebSocket Electrum endpoints. Mainnet, mutinynet, and signet
 * point at Ark Labs–operated Fulcrum 2.1 deployments (which support
 * `blockchain.transaction.broadcast_package` for atomic 1P1C TRUC
 * relay; see `ElectrumOnchainProvider.broadcastTransaction`). Testnet
 * lists Blockstream's public Fulcrum, which takes no WebSocket
 * connections: `defaultOnchainProvider` reads Esplora there. Regtest
 * assumes the Fulcrum WebSocket endpoint exposed by the local
 * `arkade-regtest` stack.
 *
 * @example
 * ```typescript
 * import { ElectrumWS } from "ws-electrumx-client";
 * import { ELECTRUM_WS_URL, ElectrumOnchainProvider, networks } from "@arkade-os/sdk";
 *
 * const ws = new ElectrumWS(ELECTRUM_WS_URL.bitcoin);
 * const provider = new ElectrumOnchainProvider(ws, networks.bitcoin);
 * ```
 */
export const ELECTRUM_WS_URL: Record<NetworkName, string> = {
    bitcoin: "wss://electrum.arkade.sh",
    testnet: "wss://electrum.blockstream.info:60004",
    signet: "wss://electrum.signet.arkade.sh",
    mutinynet: "wss://electrum.mutinynet.arkade.sh",
    regtest: "ws://localhost:50003",
};

export interface ElectrumTcpEndpoint {
    host: string;
    port: number;
    tls: boolean;
}

/** Native Electrum settings by network. For TLS, use the hostname as SNI. */
export const ELECTRUM_TCP_ENDPOINT: Record<NetworkName, ElectrumTcpEndpoint | null> = {
    bitcoin: { host: "tcp.electrum.arkade.sh", port: 443, tls: true },
    testnet: null,
    signet: { host: "tcp.electrum.signet.arkade.sh", port: 443, tls: true },
    mutinynet: { host: "tcp.electrum.mutinynet.arkade.sh", port: 443, tls: true },
    regtest: { host: "localhost", port: 50001, tls: false },
};

/** @deprecated Use {@link ELECTRUM_TCP_ENDPOINT} for native client settings. */
export const ELECTRUM_TCP_HOST: Record<NetworkName, string | null> = {
    bitcoin: "electrum.arkade.sh",
    testnet: null,
    signet: "electrum.signet.arkade.sh",
    mutinynet: "electrum.mutinynet.arkade.sh",
    regtest: "localhost",
};

// Electrum protocol method names
const BroadcastTransaction = "blockchain.transaction.broadcast";
const BroadcastPackageMethod = "blockchain.transaction.broadcast_package";
const EstimateFee = "blockchain.estimatefee";
const GetBlockHeader = "blockchain.block.header";
const GetHistoryMethod = "blockchain.scripthash.get_history";
const GetTransactionMethod = "blockchain.transaction.get";
const GetTransactionMerkleMethod = "blockchain.transaction.get_merkle";
const SubscribeStatusMethod = "blockchain.scripthash";
const SubscribeHeadersMethod = "blockchain.headers";
const GetRelayFeeMethod = "blockchain.relayfee";
const ListUnspentMethod = "blockchain.scripthash.listunspent";

type ScriptStatusListener = (scripthash: string, status: string | null) => void;
type ScriptStatusSubscription = {
    listeners: Set<ScriptStatusListener>;
    dispatch: (scripthash: unknown, status: unknown) => void;
    status?: string | null;
    ready?: Promise<void>;
};

const MISSING_TRANSACTION = "missingtransaction";
const MAX_FETCH_TRANSACTIONS_ATTEMPTS = 5;

// Bitcoin block header is 80 bytes
const BLOCK_HEADER_SIZE = 80;

const MTP_WINDOW = 11;

export type TransactionHistory = {
    tx_hash: string;
    height: number;
    fee?: number;
};

export type BlockHeader = {
    height: number;
    hex: string;
};

export type Unspent = {
    txid: string;
    vout: number;
    witnessUtxo: {
        script: Uint8Array;
        value: bigint;
    };
};

type UnspentElectrum = {
    height: number;
    tx_pos: number;
    tx_hash: string;
    value: number;
};

type VerboseTransaction = {
    txid: string;
    confirmations: number;
    blockhash?: string;
    blocktime?: number;
    time?: number;
    /** Raw transaction hex. Bitcoin Core's getrawtransaction <tx> 1 always
     *  includes this; we use it to derive exact satoshi amounts instead of
     *  multiplying the floating-point `value` field by 1e8. */
    hex?: string;
    vout: {
        n: number;
        value: number;
        scriptPubKey: {
            addresses?: string[];
            address?: string;
            hex: string;
        };
    }[];
    vin: {
        txid: string;
        vout: number;
    }[];
};

type HeaderSubscribeResult = {
    height: number;
    hex: string;
};

/**
 * Server response for `blockchain.transaction.broadcast_package` (verbose=false).
 * `errors` is null/undefined on success and populated when at least one
 * transaction in the package was rejected by the mempool. The exact error
 * shape mirrors bitcoind's `submitpackage` RPC and varies across Core
 * versions.
 */
type BroadcastPackageResult = {
    success: boolean;
    errors?: Array<Record<string, unknown>> | null;
};

/**
 * Parse a raw block header (80 bytes hex = 160 chars) to extract fields.
 * Bitcoin block header layout:
 *   - version: 4 bytes (LE)
 *   - prevHash: 32 bytes
 *   - merkleRoot: 32 bytes
 *   - timestamp: 4 bytes (LE)
 *   - bits: 4 bytes
 *   - nonce: 4 bytes
 */
function parseBlockHeader(headerHex: string): {
    hash: string;
    timestamp: number;
} {
    const headerBytes = hex.decode(headerHex);
    if (headerBytes.length !== BLOCK_HEADER_SIZE) {
        throw new Error(
            `Invalid block header size: ${headerBytes.length}, expected ${BLOCK_HEADER_SIZE}`,
        );
    }

    // timestamp is at offset 68 (4+32+32), 4 bytes little-endian
    const view = new DataView(headerBytes.buffer, headerBytes.byteOffset);
    const timestamp = view.getUint32(68, true);

    // block hash = double SHA256 of header, reversed
    const hash1 = sha256(headerBytes);
    const hash2 = sha256(hash1);
    const hashStr = hex.encode(new Uint8Array(hash2).reverse());

    return { hash: hashStr, timestamp };
}

/**
 * WebSocket-based Electrum chain source using ws-electrumx-client.
 * Provides low-level methods for the Electrum protocol.
 *
 * @example
 * ```typescript
 * import { ElectrumWS } from "ws-electrumx-client";
 * import { WsElectrumChainSource } from "./providers/electrum";
 * import { networks } from "./networks";
 *
 * const ws = new ElectrumWS("wss://electrum.blockstream.info:50004");
 * const chain = new WsElectrumChainSource(ws, networks.bitcoin);
 *
 * const history = await chain.fetchHistories([script]);
 * await chain.close();
 * ```
 */
export class WsElectrumChainSource {
    // Cached chain tip kept fresh by the headers subscription. Initialized
    // lazily on first call to subscribeHeaders().
    private cachedTip: HeaderSubscribeResult | null = null;
    private headersSubscribePromise: Promise<HeaderSubscribeResult> | null = null;
    // `ElectrumWS` keeps one callback per scripthash, so every listener on a script shares it.
    private readonly scriptStatus = new Map<string, ScriptStatusSubscription>();

    constructor(
        private ws: ElectrumSocket,
        private network: Network,
    ) {}

    /**
     * Send N requests in parallel and aggregate the results, replacement
     * for `ws.batchRequest`. The library's batchRequest is implemented as
     * `Promise.all` over individual request promises — when one element
     * rejects, the others remain pending. When their (often error)
     * responses arrive later, the library rejects them too, and nobody is
     * awaiting them: the rejections become unhandled and crash the test
     * runner / pollute production logs.
     *
     * `safeBatchRequest` issues each request through `ws.request` (so each
     * has its own request-promise lifecycle), waits for all of them via
     * `Promise.allSettled` (every promise gets an explicit handler), and
     * then surfaces the first error if any failed. Same wall-clock cost
     * as the library's batch (parallel send), no orphan rejections.
     *
     * Use this in place of `ws.batchRequest` for any call where one or
     * more elements may legitimately error (e.g. electrs index lag
     * surfacing as `missingheight` for a subset of heights/txids).
     */
    async safeBatchRequest<T>(requests: { method: string; params: unknown[] }[]): Promise<T[]> {
        if (requests.length === 0) return [];
        const settled = await Promise.allSettled(
            requests.map((req) =>
                this.ws.request<T>(
                    req.method,
                    ...(req.params as Parameters<typeof this.ws.request>[1][]),
                ),
            ),
        );
        for (const r of settled) {
            if (r.status === "rejected") throw r.reason;
        }
        return settled.map((r) => (r as PromiseFulfilledResult<T>).value);
    }

    async fetchTransactions(txids: string[]): Promise<{ txID: string; hex: string }[]> {
        const requests = txids.map((txid) => ({
            method: GetTransactionMethod,
            params: [txid],
        }));
        for (let i = 0; i < MAX_FETCH_TRANSACTIONS_ATTEMPTS; i++) {
            try {
                const responses = await this.safeBatchRequest<string>(requests);
                return responses.map((hexStr, i) => {
                    if (childTxidFromHex(hexStr) !== txids[i].toLowerCase()) {
                        throw new Error(`Electrum returned another transaction for ${txids[i]}`);
                    }
                    return { txID: txids[i], hex: hexStr };
                });
            } catch (e) {
                const msg = e instanceof Error ? e.message : String(e);
                if (msg.toLowerCase().includes(MISSING_TRANSACTION)) {
                    console.warn("missing transaction error, retrying");
                    await new Promise((resolve) => setTimeout(resolve, 1000));
                    continue;
                }
                throw e;
            }
        }
        throw new Error("Unable to fetch transactions: " + txids);
    }

    async fetchVerboseTransaction(txid: string): Promise<VerboseTransaction> {
        return this.ws.request<VerboseTransaction>(GetTransactionMethod, txid, true);
    }

    async fetchVerboseTransactions(txids: string[]): Promise<VerboseTransaction[]> {
        if (txids.length === 0) return [];
        const requests = txids.map((txid) => ({
            method: GetTransactionMethod,
            params: [txid, true],
        }));
        return this.safeBatchRequest<VerboseTransaction>(requests);
    }

    /**
     * Look up the block height of a confirmed transaction without relying
     * on the verbose-tx endpoint. `blockchain.transaction.get_merkle` is
     * part of the standard SPV protocol and is supported by both Fulcrum
     * and electrs (whereas `blockchain.transaction.get` with verbose=true
     * is Fulcrum-only). Returns `null` when the tx is in the mempool —
     * electrs in that case rejects with a "not yet in a block" error.
     */
    async fetchTxMerkle(txid: string): Promise<{ blockHeight: number } | null> {
        let result: { block_height: number } | undefined;
        try {
            result = await this.ws.request<{ block_height: number }>(
                GetTransactionMerkleMethod,
                txid,
            );
        } catch (err) {
            // electrs/Fulcrum raise specific errors when the tx isn't yet in
            // a block — either "not in a block" wording, or "missingheight"
            // when get_merkle hits the same index-lag race that block.header
            // hits (the tx is reportedly confirmed but the height isn't
            // queryable yet). Map both to mempool/unknown; everything else
            // (auth failure, network outage, malformed response) must surface
            // so callers can fail rather than silently treat the tx as
            // unconfirmed forever.
            if (isTxNotInBlockError(err) || isMissingHeightError(err)) return null;
            throw err;
        }
        if (!result || typeof result.block_height !== "number" || result.block_height <= 0) {
            return null;
        }
        return { blockHeight: result.block_height };
    }

    /**
     * Removes `callback`, or every listener on the script when none is given. Does not wait for the
     * server: a disconnected `ElectrumWS` holds the unsubscribe until it reconnects, if ever.
     */
    async unsubscribeScriptStatus(
        script: Uint8Array,
        callback?: ScriptStatusListener,
    ): Promise<void> {
        const scriptHash = toScriptHash(script);
        const subscription = this.scriptStatus.get(scriptHash);
        if (callback && subscription) {
            subscription.listeners.delete(callback);
            if (subscription.listeners.size > 0) return;
        }
        this.scriptStatus.delete(scriptHash);
        // A caller's own `ElectrumWS` holds this while disconnected, and on reconnect sends it
        // after re-subscribing a newer watch.
        const resubscribe = () => {
            const live = this.scriptStatus.get(scriptHash);
            if (live)
                this.ws.subscribe(SubscribeStatusMethod, live.dispatch, scriptHash).catch(() => {});
        };
        this.ws.unsubscribe(SubscribeStatusMethod, scriptHash).then(resubscribe, resubscribe);
    }

    async subscribeScriptStatus(script: Uint8Array, callback: ScriptStatusListener): Promise<void> {
        const scriptHash = toScriptHash(script);
        const shared = this.scriptStatus.get(scriptHash);
        if (shared) {
            shared.listeners.add(callback);
            if (shared.status !== undefined) callback(scriptHash, shared.status);
            return shared.ready;
        }
        const subscription: ScriptStatusSubscription = {
            listeners: new Set([callback]),
            dispatch: (scripthash, status) => {
                if (scripthash !== scriptHash) return;
                subscription.status = status as string | null;
                for (const listener of [...subscription.listeners]) {
                    listener(scriptHash, subscription.status);
                }
            },
        };
        this.scriptStatus.set(scriptHash, subscription);
        subscription.ready = this.ws.subscribe(
            SubscribeStatusMethod,
            subscription.dispatch,
            scriptHash,
        );
        try {
            await subscription.ready;
        } catch (err) {
            // All listeners share the refused subscription: drop them so the next watch retries.
            if (this.scriptStatus.get(scriptHash) === subscription) {
                await this.unsubscribeScriptStatus(script);
            }
            throw err;
        }
    }

    async fetchHistories(scripts: Uint8Array[]): Promise<TransactionHistory[][]> {
        const scriptsHashes = scripts.map((s) => toScriptHash(s));
        return this.safeBatchRequest<TransactionHistory[]>(
            scriptsHashes.map((s) => ({
                method: GetHistoryMethod,
                params: [s],
            })),
        );
    }

    async fetchHistory(script: Uint8Array): Promise<TransactionHistory[]> {
        const scriptHash = toScriptHash(script);
        return this.ws.request<TransactionHistory[]>(GetHistoryMethod, scriptHash);
    }

    async fetchBlockHeaders(heights: number[]): Promise<BlockHeader[]> {
        const responses = await this.safeBatchRequest<string>(
            heights.map((h) => ({ method: GetBlockHeader, params: [h] })),
        );
        return responses.map((hexStr, i) => ({
            height: heights[i],
            hex: hexStr,
        }));
    }

    async fetchBlockHeader(height: number): Promise<BlockHeader> {
        const headerHex = await this.ws.request<string>(GetBlockHeader, height);
        return { height, hex: headerHex };
    }

    /**
     * Returns the current chain tip and keeps it fresh via a single
     * server-side subscription. Subsequent calls return the cached tip
     * (updated by background notifications) without round-tripping to the
     * server. Previously each call issued `blockchain.headers.subscribe` as
     * a regular request, leaving a stale subscription on the server every
     * time — under polling that adds up. ws-electrumx-client deduplicates
     * `subscribe()` by method+params, so registering once is enough.
     */
    async subscribeHeaders(): Promise<HeaderSubscribeResult> {
        if (this.cachedTip) return this.cachedTip;
        if (this.headersSubscribePromise) return this.headersSubscribePromise;

        this.headersSubscribePromise = new Promise<HeaderSubscribeResult>((resolve, reject) => {
            let resolved = false;
            // Disconnected, `subscribe` resolves before any header; a late one still fills the cache.
            const timer = setTimeout(() => {
                resolved = true;
                const seconds = READ_TIMEOUT_MS / 1000;
                reject(
                    new Error(
                        `Electrum did not answer ${SubscribeHeadersMethod}.subscribe within ${seconds}s`,
                    ),
                );
            }, READ_TIMEOUT_MS);
            this.ws
                .subscribe(SubscribeHeadersMethod, (header: unknown) => {
                    if (!isHeaderSubscribeResult(header)) return;
                    this.cachedTip = header;
                    if (!resolved) {
                        resolved = true;
                        clearTimeout(timer);
                        resolve(header);
                    }
                })
                .catch((err) => {
                    if (!resolved) {
                        resolved = true;
                        clearTimeout(timer);
                        reject(err);
                    }
                });
        });

        try {
            return await this.headersSubscribePromise;
        } catch (err) {
            // Allow the next call to retry from scratch.
            this.headersSubscribePromise = null;
            throw err;
        }
    }

    async estimateFees(targetNumberBlocks: number): Promise<number> {
        const feeRate = await this.ws.request<number>(EstimateFee, targetNumberBlocks);
        return feeRate;
    }

    async broadcastTransaction(txHex: string): Promise<string> {
        return this.ws.request<string>(BroadcastTransaction, txHex);
    }

    /**
     * Submit a package of raw transactions atomically via Fulcrum's
     * `blockchain.transaction.broadcast_package` method, the on-the-wire
     * equivalent of bitcoind's `submitpackage` RPC.
     *
     * Required for TRUC (BIP 431) 1P1C relay where the parent has zero
     * (or below-minfee) fee and depends on the child to pay for both via
     * CPFP — sequential broadcast cannot work in that case because the
     * parent would be rejected from the mempool on its own.
     *
     * @param txHexes - Topologically sorted raw transactions; child must
     *                  be the last element. Currently must be a 1P1C pair
     *                  (length 2). Parents may not depend on each other.
     * @returns The child transaction id (the last entry in the array),
     *          computed locally — `broadcast_package` itself returns
     *          `{success, errors}` rather than a txid.
     * @throws If the server does not implement `broadcast_package` (e.g.
     *         ElectrumX, or older Fulcrum, or Fulcrum backed by bitcoind
     *         < v28.0.0). Callers must surface this clearly to users —
     *         this method does NOT silently fall back to sequential
     *         broadcasts because doing so would let TRUC packages fail
     *         in subtle ways.
     * @throws If the server returns `success=false`, surfacing the
     *         underlying mempool rejection in the error message.
     */
    async broadcastPackage(txHexes: string[]): Promise<string> {
        const result = await this.ws.request<BroadcastPackageResult>(
            BroadcastPackageMethod,
            txHexes,
            false,
        );
        if (!result.success) {
            const detail = result.errors ? JSON.stringify(result.errors) : "unknown error";
            throw new Error(`Package broadcast rejected: ${detail}`);
        }
        // The child txid is not in the response — derive it from the raw
        // bytes (double-SHA256 of the serialized tx, reversed).
        return childTxidFromHex(txHexes[txHexes.length - 1]);
    }

    async getRelayFee(): Promise<number> {
        return this.ws.request<number>(GetRelayFeeMethod);
    }

    async close(): Promise<void> {
        try {
            await this.ws.close("close");
        } catch (e) {
            console.debug("error closing ws:", e);
        }
    }

    waitForAddressReceivesTx(addr: string): Promise<void> {
        return new Promise((resolve, reject) => {
            const script = OutScript.encode(Address(this.network).decode(addr));
            const onStatus: ScriptStatusListener = (_, status) => {
                if (status === null) return;
                this.unsubscribeScriptStatus(script, onStatus).catch(() => {});
                resolve();
            };
            this.subscribeScriptStatus(script, onStatus).catch(reject);
        });
    }

    async listUnspents(addr: string): Promise<Unspent[]> {
        const script = OutScript.encode(Address(this.network).decode(addr));
        const scriptHash = toScriptHash(script);
        const unspentsFromElectrum = await this.ws.request<UnspentElectrum[]>(
            ListUnspentMethod,
            scriptHash,
        );
        const txs = await this.fetchTransactions(unspentsFromElectrum.map((u) => u.tx_hash));

        return unspentsFromElectrum.map((u, index) => {
            const tx = Transaction.fromRaw(hex.decode(txs[index].hex), {
                allowUnknownOutputs: true,
            });
            const output = tx.getOutput(u.tx_pos);
            if (!output.script || output.amount === undefined) {
                throw new Error(`Missing output data for ${u.tx_hash}:${u.tx_pos}`);
            }
            return {
                txid: u.tx_hash,
                vout: u.tx_pos,
                witnessUtxo: {
                    script: output.script,
                    value: output.amount,
                },
            };
        });
    }

    /**
     * Get the address string for a script output, if decodable.
     */
    addressForScript(scriptHex: string): string | undefined {
        try {
            const script = hex.decode(scriptHex);
            return Address(this.network).encode(OutScript.decode(script));
        } catch {
            return undefined;
        }
    }
}

/**
 * Electrum-based implementation of the {@link OnchainProvider} interface.
 *
 * Built around the subset of the Electrum protocol that both **Fulcrum**
 * and **electrs** support — listunspent, get_history, transaction.get
 * (non-verbose), transaction.get_merkle, block.header,
 * headers.subscribe, scripthash.subscribe, estimatefee, relayfee, and
 * broadcast. The verbose form of `transaction.get` is **not** used (it's
 * Fulcrum-only and rejected by electrs); confirmation status is derived
 * from `transaction.get_merkle` plus parsed block headers.
 *
 * Output amounts are derived from parsed raw transaction bytes (exact
 * bigints), never the floating-point `value` fields some servers return.
 *
 * Atomic 1P1C package broadcast (TRUC / BIP 431) is supported via
 * Fulcrum's `blockchain.transaction.broadcast_package`. There is **no
 * fallback** to sequential parent-then-child broadcasts — TRUC packages
 * with a zero-fee parent would silently fail, so the call surfaces an
 * error against servers that don't support the method.
 *
 * @example Default URL via {@link ELECTRUM_WS_URL}
 * ```typescript
 * import { ElectrumWS } from "ws-electrumx-client";
 * import {
 *   ElectrumOnchainProvider,
 *   ELECTRUM_WS_URL,
 *   networks,
 * } from "@arkade-os/sdk";
 *
 * const ws = new ElectrumWS(ELECTRUM_WS_URL.bitcoin);
 * const provider = new ElectrumOnchainProvider(ws, networks.bitcoin);
 *
 * const coins = await provider.getCoins("bc1q...");
 * await provider.close();
 * ```
 *
 * @example Custom server
 * ```typescript
 * const ws = new ElectrumWS("wss://my-fulcrum.example:50004");
 * const provider = new ElectrumOnchainProvider(ws, networks.bitcoin);
 * ```
 */
export class ElectrumOnchainProvider implements OnchainProvider {
    private chain: WsElectrumChainSource;
    private mtpCache?: { hash: string; mtp: number };
    private mtpInflight?: { hash: string; mtp: Promise<number> };

    constructor(
        private ws: ElectrumSocket,
        private network: Network,
    ) {
        this.chain = new WsElectrumChainSource(ws, network);
    }

    async getCoins(address: string): Promise<Coin[]> {
        const script = this.encodeAddress(address);
        const scriptHash = toScriptHash(script);
        const unspents = await this.ws.request<UnspentElectrum[]>(ListUnspentMethod, scriptHash);
        const bad = unspents.find(
            (u) =>
                !(u.value >= 0 && u.value <= 2_100_000_000_000_000 && u.tx_pos >= 0) ||
                ![u.value, u.tx_pos, u.height].every(Number.isSafeInteger),
        );
        if (bad) throw new Error(`Invalid listunspent entry: ${JSON.stringify(bad)}`);

        return unspents.map((u) => ({
            txid: u.tx_hash,
            vout: u.tx_pos,
            value: u.value,
            status: {
                confirmed: u.height > 0,
                block_height: u.height > 0 ? u.height : undefined,
            },
        }));
    }

    async getFeeRate(): Promise<number | undefined> {
        // electrum returns BTC/kB, we need sat/vB
        // 1 BTC = 100_000_000 sat, 1 kB = 1000 bytes
        // sat/vB = (BTC/kB) * 100_000_000 / 1000 = (BTC/kB) * 100_000
        const feePerKb = await this.chain.estimateFees(1);
        if (feePerKb < 0) {
            // -1 means the daemon cannot estimate
            return undefined;
        }
        return Math.max(1, Math.ceil(feePerKb * 100_000));
    }

    /**
     * Broadcast a single transaction or a TRUC (BIP 431) 1P1C package
     * atomically.
     *
     * **Server requirements for 1P1C packages:** the backing Electrum
     * server must implement `blockchain.transaction.broadcast_package`
     * (Fulcrum ≥ 1.10) and be backed by bitcoind ≥ v28.0.0. ElectrumX
     * does not implement this method. There is **no fallback** to
     * sequential parent-then-child broadcast: TRUC packages typically
     * have a zero-fee parent and would be rejected from the mempool on
     * their own, so a fallback would silently fail in subtle ways.
     * Callers receiving a "method not found" error here should route
     * through a different provider for that submission.
     *
     * @param txs - One transaction (single broadcast) or two
     *              topologically-sorted transactions (parent first,
     *              child last) for 1P1C package relay.
     * @returns The broadcast txid (or the child txid for 1P1C packages).
     */
    async broadcastTransaction(...txs: string[]): Promise<string> {
        if (txs.length === 1) {
            return this.chain.broadcastTransaction(txs[0]);
        }
        if (txs.length === 2) {
            return this.chain.broadcastPackage(txs);
        }
        throw new Error("Only 1 or 1P1C package can be broadcast");
    }

    async getRawTransaction(txid: string): Promise<Uint8Array> {
        const [tx] = await this.chain.fetchTransactions([txid]);
        return hex.decode(tx.hex);
    }

    async getTxOutspends(txid: string): Promise<{ spent: boolean; txid: string }[]> {
        return this.resolveOutspends(txid);
    }

    /** Reads `vout`'s script alone: another output of a tx someone else built (their change, a
     *  service's fee address) can have a history Fulcrum answers empty and electrs refuses. */
    async getTxOutspend(txid: string, vout: number): Promise<{ spent: boolean; txid: string }> {
        return (await this.resolveOutspends(txid, vout))[vout] ?? { spent: false, txid: "" };
    }

    private async resolveOutspends(
        txid: string,
        only?: number,
    ): Promise<{ spent: boolean; txid: string }[]> {
        // Step 1: fetch the creating tx to get its output scripts (1 round trip)
        const [txResult] = await this.chain.fetchTransactions([txid]);
        const tx = Transaction.fromRaw(hex.decode(txResult.hex), {
            allowUnknownOutputs: true,
        });

        const outputCount = tx.outputsLength;
        const outputScriptHashes: (string | undefined)[] = [];
        for (let i = 0; i < outputCount; i++) {
            const output = tx.getOutput(i);
            const wanted = only === undefined || i === only;
            outputScriptHashes.push(
                wanted && output.script ? toScriptHash(output.script) : undefined,
            );
        }

        const validScriptHashes = outputScriptHashes.filter((h): h is string => h !== undefined);

        const results: { spent: boolean; txid: string }[] = Array.from(
            { length: outputCount },
            () => ({ spent: false, txid: "" }),
        );

        if (validScriptHashes.length === 0) return results;

        // Step 2: batch listunspent for all output scripthashes (1 round trip)
        // This tells us exactly which txid:vout pairs are still unspent.
        const unspentBatch = await this.chain.safeBatchRequest<UnspentElectrum[]>(
            validScriptHashes.map((sh) => ({
                method: ListUnspentMethod,
                params: [sh],
            })),
        );

        const unspentSet = new Set<string>();
        let validIdx = 0;
        for (let i = 0; i < outputCount; i++) {
            if (outputScriptHashes[i] !== undefined) {
                for (const u of unspentBatch[validIdx]) {
                    unspentSet.add(`${u.tx_hash}:${u.tx_pos}`);
                }
                validIdx++;
            }
        }

        // Step 3: batch get_history only for spent outputs (1 round trip)
        const spentIndices: number[] = [];
        const spentScriptHashes: string[] = [];
        for (let i = 0; i < outputCount; i++) {
            const sh = outputScriptHashes[i];
            if (sh && !unspentSet.has(`${txid}:${i}`)) {
                spentIndices.push(i);
                spentScriptHashes.push(sh);
            }
        }

        if (spentIndices.length === 0) return results;

        const histories = await this.chain.safeBatchRequest<TransactionHistory[]>(
            spentScriptHashes.map((sh) => ({
                method: GetHistoryMethod,
                params: [sh],
            })),
        );

        // For each spent output find the spender in its history.
        const ambiguousIndices: number[] = [];
        const ambiguousCandidates: string[][] = [];

        for (let j = 0; j < spentIndices.length; j++) {
            const i = spentIndices[j];
            const candidates = histories[j].map((h) => h.tx_hash).filter((hash) => hash !== txid);

            if (candidates.length > 0) {
                ambiguousIndices.push(i);
                ambiguousCandidates.push(candidates);
            }
            // candidates.length === 0 → mempool eviction, or Fulcrum answering [] past its
            // max_history: treated as unspent either way
        }

        // Step 4: batch-fetch all candidate txs at once
        if (ambiguousIndices.length > 0) {
            const allCandidateTxids = [...new Set(ambiguousCandidates.flat())];
            const fetched = await this.chain.fetchTransactions(allCandidateTxids);
            const txMap = new Map(fetched.map((t) => [t.txID, t.hex]));

            for (let j = 0; j < ambiguousIndices.length; j++) {
                const i = ambiguousIndices[j];
                for (const candidateTxid of ambiguousCandidates[j]) {
                    const rawHex = txMap.get(candidateTxid);
                    if (!rawHex) continue;
                    const candidateTx = Transaction.fromRaw(hex.decode(rawHex), {
                        allowUnknownOutputs: true,
                        allowUnknownInputs: true,
                        allowUnknownVersion: true,
                        disableScriptCheck: true,
                    });
                    let found = false;
                    for (let k = 0; k < candidateTx.inputsLength; k++) {
                        const input = candidateTx.getInput(k);
                        if (input.txid && hex.encode(input.txid) === txid && input.index === i) {
                            results[i] = { spent: true, txid: candidateTxid };
                            found = true;
                            break;
                        }
                    }
                    if (found) break;
                }
            }
        }

        return results;
    }

    async getTransactions(address: string): Promise<ExplorerTransaction[]> {
        const script = this.encodeAddress(address);
        const history = await this.chain.fetchHistory(script);
        if (history.length === 0) return [];
        return this.historyToExplorerTxs(history);
    }

    /**
     * Timestamps of the blocks at the given heights (unconfirmed, `<= 0`, are skipped), one header
     * fetch per distinct height. A height whose header cannot be fetched, typically an indexer
     * lagging a fresh block, is absent from the map: callers see no block time, not a failure.
     */
    private async fetchBlockTimes(heights: number[]): Promise<Map<number, number>> {
        const confirmedHeights = [...new Set(heights.filter((h) => h > 0))];
        const blockTimeByHeight = new Map<number, number>();
        if (confirmedHeights.length === 0) return blockTimeByHeight;
        try {
            const headers = await this.chain.fetchBlockHeaders(confirmedHeights);
            for (const header of headers) {
                blockTimeByHeight.set(header.height, parseBlockHeader(header.hex).timestamp);
            }
        } catch {
            // The batch throws on its first failure; retry per height so one missing header
            // doesn't discard the rest.
            const settled = await Promise.allSettled(
                confirmedHeights.map((h) => this.chain.fetchBlockHeader(h)),
            );
            settled.forEach((res) => {
                if (res.status === "fulfilled") {
                    blockTimeByHeight.set(
                        res.value.height,
                        parseBlockHeader(res.value.hex).timestamp,
                    );
                }
            });
        }
        return blockTimeByHeight;
    }

    /**
     * Resolve a list of `{tx_hash, height}` entries (as returned by the
     * scripthash history endpoint) into ExplorerTransaction shape **without
     * using the verbose-tx endpoint**, which only Fulcrum implements. We
     * reconstruct everything the verbose response would have given us:
     *   - vouts ← parse the raw tx (exact sat amounts, no float precision risk)
     *   - block_time ← batch-fetch the block headers for the heights present
     *   - addresses ← decode each output's scriptPubKey via @scure/btc-signer
     */
    private async historyToExplorerTxs(
        history: TransactionHistory[],
    ): Promise<ExplorerTransaction[]> {
        const txids = history.map((h) => h.tx_hash);
        const rawTxs = await this.chain.fetchTransactions(txids);
        const rawHexByTxid = new Map(rawTxs.map((t) => [t.txID, t.hex]));

        const blockTimeByHeight = await this.fetchBlockTimes(history.map((h) => h.height));

        return history.map((entry) =>
            this.buildExplorerTx(entry, rawHexByTxid.get(entry.tx_hash), blockTimeByHeight),
        );
    }

    /**
     * Build an ExplorerTransaction from a history entry plus the raw tx hex
     * (when known) and a height→block_time map. Parse errors propagate —
     * silently returning an empty vout would hide real outputs (e.g. a
     * deposit) and is far worse for protocol-level money handling than
     * failing the whole batch.
     */
    private buildExplorerTx(
        entry: TransactionHistory,
        rawHex: string | undefined,
        blockTimeByHeight: Map<number, number>,
    ): ExplorerTransaction {
        const vout: ExplorerTransaction["vout"] = [];
        // Unknown (`undefined`) without the raw tx; `[]` would claim it has no inputs.
        let vin: ExplorerTransaction["vin"];
        if (rawHex) {
            let tx: Transaction;
            try {
                tx = Transaction.fromRaw(hex.decode(rawHex), {
                    allowUnknownOutputs: true,
                    allowUnknownInputs: true,
                });
            } catch (err) {
                throw new Error(
                    `Failed to parse raw tx for ${entry.tx_hash}: ${err instanceof Error ? err.message : String(err)}`,
                );
            }
            for (let i = 0; i < tx.outputsLength; i++) {
                const output = tx.getOutput(i);
                const scriptHex = output.script ? hex.encode(output.script) : "";
                vout.push({
                    scriptpubkey_address: scriptHex
                        ? (this.chain.addressForScript(scriptHex) ?? "")
                        : "",
                    value: Number(output.amount ?? 0n),
                });
            }
            vin = Array.from({ length: tx.inputsLength }, (_, k) => tx.getInput(k))
                .filter((input) => input.txid !== undefined && input.index !== undefined)
                .map((input) => ({ txid: hex.encode(input.txid!), vout: input.index! }));
        }

        return {
            txid: entry.tx_hash,
            vin,
            vout,
            status: {
                confirmed: entry.height > 0,
                block_time: blockTimeByHeight.get(entry.height) ?? 0,
            },
        };
    }

    /**
     * Decode `address` into its scriptPubKey, throwing a clear error if the
     * input is malformed. @scure/btc-signer raises a generic decode error
     * which is hard to map back to user input — this wraps it.
     */
    private encodeAddress(address: string): Uint8Array {
        try {
            return OutScript.encode(Address(this.network).decode(address));
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            throw new Error(`Invalid address ${address}: ${reason}`);
        }
    }

    async getTxStatus(
        txid: string,
    ): Promise<{ confirmed: false } | { confirmed: true; blockTime: number; blockHeight: number }> {
        // Use `transaction.get_merkle` rather than the verbose `transaction.get`
        // because electrs (used by mempool.space and blockstream.info) doesn't
        // implement verbose. get_merkle is part of the
        // standard SPV protocol and supported by every Electrum server.
        const merkle = await this.chain.fetchTxMerkle(txid);
        if (!merkle) {
            // get_merkle fails alike for mempool and unknown txids; fetching tells them apart, and
            // its retry covers an index still catching up with a fresh broadcast.
            await this.chain.fetchTransactions([txid]);
            return { confirmed: false };
        }

        // Header lookup can transiently race with electrs's index right
        // after a fresh block — listunspent/get_merkle expose the new
        // height before block.header(N) is queryable; block time 0 would mature any seconds CSV.
        let blockTime = 0;
        try {
            const header = await this.chain.fetchBlockHeader(merkle.blockHeight);
            blockTime = parseBlockHeader(header.hex).timestamp;
        } catch (err) {
            if (!isMissingHeightError(err)) throw err;
            return { confirmed: false };
        }
        return {
            confirmed: true,
            blockHeight: merkle.blockHeight,
            blockTime,
        };
    }

    /** `time` is median-time-past, per {@link OnchainProvider.getChainTip};
     *  Electrum serves raw headers and no MTP, so it is computed here. */
    async getChainTip(): Promise<{
        height: number;
        time: number;
        hash: string;
    }> {
        const tip = await this.chain.subscribeHeaders();
        const { hash, timestamp } = parseBlockHeader(tip.hex);

        return {
            height: tip.height,
            time: await this.medianTimePast(tip.height, timestamp, hash),
            hash,
        };
    }

    async getMedianTimePast(height: number): Promise<number> {
        if (!Number.isInteger(height) || height < 0) {
            throw new Error(`Invalid block height for median-time-past: ${height}`);
        }
        const heights: number[] = [];
        for (let h = height; h >= 0 && heights.length < MTP_WINDOW; h--) heights.push(h);
        const headers = await this.chain.fetchBlockHeaders(heights);
        if (headers.length !== heights.length) {
            throw new Error(`Incomplete block header window at height ${height}`);
        }
        const timestamps = headers.map((header) => parseBlockHeader(header.hex).timestamp);
        timestamps.sort((a, b) => a - b);
        return timestamps[Math.floor(timestamps.length / 2)];
    }

    /**
     * Consensus's `GetMedianTimePast`, ending at and including `height`.
     *
     * Cached per tip HASH, not height: this runs on every balance read, and
     * hashing means a reorg at the same height recomputes rather than serving
     * the orphaned chain's median.
     */
    private async medianTimePast(height: number, tipTime: number, hash: string): Promise<number> {
        if (this.mtpCache?.hash === hash) return this.mtpCache.mtp;
        if (this.mtpInflight?.hash === hash) return this.mtpInflight.mtp;
        const mtp = this.readMedianTimePast(height, tipTime, hash).finally(() => {
            this.mtpInflight = undefined;
        });
        this.mtpInflight = { hash, mtp };
        return mtp;
    }

    private async readMedianTimePast(
        height: number,
        tipTime: number,
        hash: string,
    ): Promise<number> {
        // Stops at 0: near genesis, consensus takes the median of what exists.
        const heights: number[] = [];
        for (let h = height - 1; h >= 0 && heights.length < MTP_WINDOW - 1; h--) heights.push(h);
        if (heights.length === 0) return tipTime;

        const headers = await this.chain.fetchBlockHeaders(heights);
        const timestamps = [
            tipTime,
            ...headers.map((header) => parseBlockHeader(header.hex).timestamp),
        ];
        timestamps.sort((a, b) => a - b);
        const mtp = timestamps[Math.floor(timestamps.length / 2)];
        this.mtpCache = { hash, mtp };
        return mtp;
    }

    async watchAddresses(
        addresses: string[],
        eventCallback: (txs: ExplorerTransaction[]) => void,
    ): Promise<() => void> {
        const scripts = addresses.map((addr) => this.encodeAddress(addr));
        const scriptHashes = scripts.map(toScriptHash);
        // O(1) scripthash → script lookup, kept in sync with the
        // scripts/scriptHashes arrays. Server notifications hit this on
        // every push, so the previous indexOf was O(n) per event.
        const scriptByHash = new Map<string, Uint8Array>(
            scriptHashes.map((h, i) => [h, scripts[i]]),
        );

        // Known history per script, with heights, so a confirmation or reorg is reported too.
        const knownTxids = new Map<string, Map<string, number>>();

        // Initialize known-set in parallel — for a wallet watching many
        // addresses this avoids n sequential round trips on first call.
        const initialHistories = await Promise.all(scripts.map((s) => this.chain.fetchHistory(s)));
        initialHistories.forEach((history, i) => {
            knownTxids.set(scriptHashes[i], new Map(history.map((h) => [h.tx_hash, h.height])));
        });

        // Per-scripthash mutex serializing concurrent notifications so
        // two pushes for the same address can't fetch history in parallel
        // and emit duplicate events. Each call chains onto the previous
        // one's tail, or joins a read still queued (that read sees its change too);
        // failures are swallowed to keep the chain alive.
        const inFlight = new Map<string, Promise<void>>();
        const queued = new Set<string>();

        const processStatusChange = async (scripthash: string): Promise<void> => {
            queued.delete(scripthash);
            const script = scriptByHash.get(scripthash);
            if (!script) return;

            const history = await this.chain.fetchHistory(script);
            const known = knownTxids.get(scripthash) ?? new Map<string, number>();
            const newEntries = history.filter((entry) => known.get(entry.tx_hash) !== entry.height);

            if (newEntries.length === 0) return;

            // Map the new history entries through the same non-verbose
            // pipeline getTransactions uses, so subscribe-driven and
            // poll-driven callers see ExplorerTransactions of identical shape.
            // The dedupe set is updated ONLY after delivery succeeds —
            // otherwise a failed fetch or callback would permanently mark
            // these txids as seen and the next notification wouldn't
            // re-deliver them.
            const explorerTxs = await this.historyToExplorerTxs(newEntries);
            eventCallback(explorerTxs);
            for (const entry of newEntries) known.set(entry.tx_hash, entry.height);
            knownTxids.set(scripthash, known);
        };

        const handleStatusChange = (scripthash: string): Promise<void> => {
            if (queued.has(scripthash)) return inFlight.get(scripthash) as Promise<void>;
            queued.add(scripthash);
            const previous = inFlight.get(scripthash) ?? Promise.resolve();
            const next = previous.then(() => processStatusChange(scripthash));
            // Keep the chain alive even when one link rejects.
            inFlight.set(
                scripthash,
                next.catch(() => undefined),
            );
            return next;
        };

        // Register all subscriptions in parallel; if any one fails, tear
        // down the others so we don't leak server-side subscriptions on
        // a connection the caller never gets a stop() handle for.
        const onStatus: ScriptStatusListener = (scripthash, status) => {
            if (status !== null) {
                handleStatusChange(scripthash).catch(console.error);
            }
        };
        const subscribed: Uint8Array[] = [];
        try {
            await Promise.all(
                scripts.map(async (script) => {
                    await this.chain.subscribeScriptStatus(script, onStatus);
                    subscribed.push(script);
                }),
            );
        } catch (err) {
            await Promise.allSettled(
                subscribed.map((s) => this.chain.unsubscribeScriptStatus(s, onStatus)),
            );
            throw err;
        }

        return () => {
            for (const script of scripts) {
                this.chain.unsubscribeScriptStatus(script, onStatus).catch(() => {});
            }
        };
    }

    /** Close the underlying WebSocket connection. */
    async close(): Promise<void> {
        await this.chain.close();
    }
}

type Waiter = { resolve: (ws: ElectrumWS) => void; reject: (err: Error) => void };
type KeptSubscription = {
    method: string;
    params: (string | number)[];
    callback: (...payload: unknown[]) => unknown;
};

/**
 * An {@link ElectrumSocket} that owns reconnection: `ws-electrumx-client` never dials again after a
 * failed dial, so each attempt is a new `ElectrumWS`. Dials on first use. A request waits for a
 * connection and rejects if its socket drops; a subscription is kept and sent to every new socket,
 * and again while that socket refuses it.
 */
export class ReconnectingElectrumSocket implements ElectrumSocket {
    /** The socket being dialed or in use. */
    private ws?: ElectrumWS;
    private connected = false;
    private closed = false;
    private failures = 0;
    private redial?: ReturnType<typeof setTimeout>;
    private dialDeadline?: ReturnType<typeof setTimeout>;
    /** Re-sends of a refused subscription, all on the current socket. */
    private readonly retries = new Set<ReturnType<typeof setTimeout>>();
    private readonly waiting = new Set<Waiter>();
    private readonly subscriptions = new Map<string, KeptSubscription>();

    constructor(
        private readonly url: string,
        private readonly backoffBaseMs?: number,
        private readonly connectTimeoutMs = READ_TIMEOUT_MS,
    ) {}

    private dial(): void {
        if (this.closed || this.ws || this.redial !== undefined) return;
        let ws: ElectrumWS;
        try {
            ws = new ElectrumWS(this.url);
        } catch {
            this.scheduleRedial();
            return;
        }
        // Private in the library, whose instances all share one options object that `close()`
        // writes to. Its own copy, so that no other socket's `close()` reaches this one.
        Object.assign(ws, { options: { reconnect: false, verbose: false } });
        this.ws = ws;
        ws.on("connected", () => this.onConnected(ws));
        ws.on("close", () => this.drop(ws));
        // The library sets no handshake deadline, and `ws` on Node none either: one that never
        // completes would hold `this.ws` forever.
        this.dialDeadline = setTimeout(() => this.drop(ws), this.connectTimeoutMs);
    }

    private onConnected(ws: ElectrumWS): void {
        if (this.ws !== ws) return;
        clearTimeout(this.dialDeadline);
        this.connected = true;
        for (const waiter of this.waiting) waiter.resolve(ws);
        this.waiting.clear();
        const kept = [...this.subscriptions.values()];
        // After the library's own resubscribe loop, which would otherwise send these twice.
        queueMicrotask(() => {
            Promise.all(kept.map((s) => this.replay(ws, s, 0))).then(() => {
                // Not before: a server that drops every new socket would be re-dialed at the
                // base delay.
                if (this.ws === ws) this.failures = 0;
            });
        });
    }

    /** A refusal is retried alone: re-dialing would end every other subscription with it. */
    private replay(ws: ElectrumWS, kept: KeptSubscription, attempt: number): Promise<void> {
        const key = subscriptionKey(kept.method, kept.params);
        const current = () => this.ws === ws && this.subscriptions.get(key) === kept;
        return ws.subscribe(kept.method, kept.callback, ...kept.params).catch(() => {
            if (!current()) return;
            const retry = setTimeout(
                () => {
                    this.retries.delete(retry);
                    if (current()) this.replay(ws, kept, attempt + 1);
                },
                reconnectDelayMs(attempt, this.backoffBaseMs),
            );
            this.retries.add(retry);
        });
    }

    private drop(ws: ElectrumWS): void {
        if (this.ws !== ws) return;
        this.ws = undefined;
        this.connected = false;
        this.clearTimers();
        // Rejects the requests in flight, which the library leaves to their timeout.
        ws.close("disconnected").catch(() => {});
        this.scheduleRedial();
    }

    private clearTimers(): void {
        clearTimeout(this.dialDeadline);
        for (const retry of this.retries) clearTimeout(retry);
        this.retries.clear();
    }

    private scheduleRedial(): void {
        this.redial = setTimeout(
            () => {
                this.redial = undefined;
                this.dial();
            },
            reconnectDelayMs(this.failures++, this.backoffBaseMs),
        );
    }

    private closedError(): Error {
        return new Error(`Electrum ${this.url} socket is closed`);
    }

    // `ElectrumWS` waits for a connection with no deadline; Esplora reads give up at this one.
    private bounded<T>(what: string, answer: Promise<T>): Promise<T> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
                const seconds = READ_TIMEOUT_MS / 1000;
                reject(new Error(`Electrum ${this.url} did not answer ${what} within ${seconds}s`));
            }, READ_TIMEOUT_MS);
        });
        return Promise.race([answer, deadline]).finally(() => clearTimeout(timer));
    }

    request<T = unknown>(
        method: string,
        ...params: (boolean | string | number | (string | number)[])[]
    ): Promise<T> {
        let waiter: Waiter | undefined;
        const socket = new Promise<ElectrumWS>((resolve, reject) => {
            if (this.closed) return reject(this.closedError());
            if (this.ws && this.connected) return resolve(this.ws);
            waiter = { resolve, reject };
            this.waiting.add(waiter);
            this.dial();
        });
        const answer = socket.then((ws) => ws.request<T>(method, ...params));
        // A request given up on must not be sent later: it may be a broadcast.
        return this.bounded(method, answer).finally(() => waiter && this.waiting.delete(waiter));
    }

    async subscribe(
        method: string,
        callback: (...payload: unknown[]) => unknown,
        ...params: (string | number)[]
    ): Promise<void> {
        if (this.closed) throw this.closedError();
        this.subscriptions.set(subscriptionKey(method, params), { method, params, callback });
        const ws = this.ws;
        if (!ws || !this.connected) return this.dial();
        try {
            await ws.subscribe(method, callback, ...params);
        } catch (err) {
            // Dropped rather than refused: the next socket gets it.
            if (this.ws === ws || this.closed) throw err;
        }
    }

    // Unbounded: settling triggers a newer watch's re-subscribe, which must follow the send.
    async unsubscribe(method: string, ...params: (string | number)[]): Promise<unknown> {
        this.subscriptions.delete(subscriptionKey(method, params));
        // Disconnected, there is nothing to send: the next socket never learns of the entry.
        if (!this.ws || !this.connected) return;
        return this.ws.unsubscribe(method, ...params);
    }

    async close(): Promise<boolean> {
        this.closed = true;
        this.connected = false;
        clearTimeout(this.redial);
        this.clearTimers();
        for (const waiter of this.waiting) waiter.reject(this.closedError());
        this.waiting.clear();
        this.subscriptions.clear();
        const ws = this.ws;
        this.ws = undefined;
        return ws ? ws.close("close") : true;
    }
}

/** Every wallet in the realm reads through it: one caller must not end another's watches. */
class SharedElectrumSocket extends ReconnectingElectrumSocket {
    override async close(): Promise<boolean> {
        return true;
    }
}

/** As `ElectrumWS` keys its subscriptions. */
function subscriptionKey(method: string, params: (string | number)[]): string {
    return typeof params[0] === "string" ? `${method}-${params[0]}` : method;
}

const defaultProviders = new Map<NetworkName, OnchainProvider>();

/**
 * The onchain provider when the caller passes none, one per network per realm. Testnet reads Esplora
 * at `ESPLORA_URL.testnet`. Every other network reads Electrum over a connection opened on first use
 * and never closed, re-dialing with backoff after a failed dial or an outage: its `close()` does
 * nothing, since every wallet in the realm shares it, and a read the server leaves unanswered rejects
 * after `READ_TIMEOUT_MS`.
 */
export function defaultOnchainProvider(network: NetworkName): OnchainProvider {
    let provider = defaultProviders.get(network);
    if (!provider) {
        if (network === "testnet") {
            // Its `ELECTRUM_WS_URL` entry takes no WebSocket connections.
            provider = new EsploraProvider(ESPLORA_URL.testnet);
        } else {
            const url: string | undefined = ELECTRUM_WS_URL[network];
            if (!url) {
                throw new Error(
                    `No default onchain provider for network '${network}': pass one explicitly`,
                );
            }
            const socket = new SharedElectrumSocket(url);
            provider = new ElectrumOnchainProvider(socket, getNetwork(network));
        }
        defaultProviders.set(network, provider);
    }
    return provider;
}

function toScriptHash(script: Uint8Array): string {
    return hex.encode(sha256(script).reverse());
}

function isHeaderSubscribeResult(v: unknown): v is HeaderSubscribeResult {
    if (typeof v !== "object" || v === null) return false;
    const obj = v as Record<string, unknown>;
    return typeof obj.height === "number" && typeof obj.hex === "string";
}

/**
 * Best-effort text extraction from a thrown value. `ws-electrumx-client` wraps a
 * JSON-RPC error whose payload carries a numeric `code` as an `RPCError`: the
 * human-readable server text moves to a non-standard `.str` field while
 * `.message` becomes a generic "<code-name> (code: N)". A classifier that reads
 * only `.message` therefore misses the real reason, so pull from both (plus the
 * raw string form) — the matchers below must see the server wording regardless
 * of how the transport wrapped the error.
 */
function errorText(err: unknown): string {
    if (typeof err === "string") return err;
    if (err && typeof err === "object") {
        const e = err as { message?: unknown; str?: unknown };
        return [e.message, e.str].filter((v): v is string => typeof v === "string").join(" ");
    }
    return "";
}

/**
 * Lowercased, whitespace-stripped error text for substring matching.
 * `ws-electrumx-client`'s frame parser drops the spaces inside server error
 * messages, so we strip whitespace from both sides (matching against the
 * whitespace-free needles below) to classify regardless of the mangling.
 */
function normalizedErrorText(err: unknown): string {
    return errorText(err).toLowerCase().replace(/\s+/g, "");
}

/**
 * Recognise the "block header not yet indexable" failure shape returned by
 * electrum servers (electrs in particular) when `block.header(N)` runs
 * against a height that's already in `listunspent`/`get_merkle` but hasn't
 * been indexed yet. Surfaced as `missingheight`. Tolerated by callers so
 * the index-lag race doesn't poison confirmed-status reads; genuine
 * failures (auth/network) propagate.
 */
function isMissingHeightError(err: unknown): boolean {
    return normalizedErrorText(err).includes("missingheight");
}

/**
 * Recognise the "transaction not in a block yet" failure shape returned by
 * electrum servers when `blockchain.transaction.get_merkle` is asked about a
 * mempool tx. electrs surfaces this as the strings below; Fulcrum mirrors
 * the wording. We match conservatively so genuine errors (auth, network,
 * malformed response) still propagate.
 */
function isTxNotInBlockError(err: unknown): boolean {
    // Needles are whitespace-free because normalizedErrorText() strips spaces
    // from the haystack (see its doc); they still match servers that send the
    // wording with spaces intact.
    const normalized = normalizedErrorText(err);
    return (
        normalized.includes("notyetinablock") ||
        normalized.includes("notinablock") ||
        normalized.includes("notinblock") ||
        normalized.includes("noconfirmedtransaction")
    );
}

/**
 * Compute the txid of a serialized transaction. For segwit transactions
 * (every Ark transaction), the broadcast hex includes witness data, but
 * the txid is the double-SHA256 of the legacy (witness-stripped)
 * serialization. Hashing the raw broadcast bytes directly would yield
 * the wtxid instead — silently breaking any caller that tracks the tx
 * by id (round settlement, forfeit monitoring, exit paths).
 *
 * Delegating to `Transaction.fromRaw(...).id` lets @scure/btc-signer
 * handle the witness-stripping correctly.
 */
function childTxidFromHex(txHex: string): string {
    const tx = Transaction.fromRaw(hex.decode(txHex), {
        allowUnknownOutputs: true,
        allowUnknownInputs: true,
        allowUnknownVersion: true,
        disableScriptCheck: true,
    });
    return tx.id;
}
