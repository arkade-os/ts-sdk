import { ArkAddress, asset, networks, type NetworkName } from "@arkade-os/sdk";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";

export interface Request {
    method: string;
    params: unknown;
    grantId?: string;
}
export interface Response {
    result_type: string;
    result?: unknown;
    error?: { code: string; message: string; reasons?: string[] } | null;
}
export type Handler = (request: Request, expiresAtMs: number) => Promise<Response>;
export interface Transport {
    /** Behind a relay the app can wait longer than `deadline`. */
    request(request: Request, waitUntil?: number): Promise<Response>;
    close(): void;
}

/** A strfry relay keeps an ephemeral event for this time. */
export const MAX_REQUEST_MS = 300_000;

/** One minute, or five if the user has to answer, for example to unlock the wallet and find a card. */
export const deadline = (method: string) =>
    Date.now() + (["get_info", "get_balance", "logout"].includes(method) ? 60_000 : MAX_REQUEST_MS);

export interface Metadata {
    network: string;
    operatorPubkey: string;
    prefix?: string;
    url?: string;
    keyMode?: "wallet" | "app" | "any";
    /** Relay only: 16 random bytes in lowercase hex, which `pairingLink` adds. */
    nonce?: string;
}
export interface ConnectParams {
    /** 1 to 80 printable ASCII characters. */
    name: string;
    /** Always with `get_info`. The wallet grants all of them or none. */
    request_methods: string[];
    metadata: { arkade: Metadata };
    /** Unix time in seconds. */
    expires_at?: number;
}
export interface Info {
    alias: string;
    methods: string[];
    network: string;
    arkade: {
        network: string;
        operatorPubkey: string;
        key: string;
        keyMode: "wallet";
        prefix?: string;
        payoutAddress: string;
        payoutProgram: string;
        capabilities: string[];
        /** A new frame grant supersedes older clients on that origin. */
        grantId?: string;
    };
}
/** Arkade balances in integer sats and unsigned decimal asset units. The outer
 * NIP-47 `balance` is available sats converted to millisatoshis. */
export interface Balance {
    available: number;
    settled: number;
    preconfirmed: number;
    recoverable: number;
    assets: { assetId: string; amount: string }[];
}
export interface Payment {
    /** Chosen by the app: 16 random bytes in lowercase hex. The same id is always the same payment,
     * but only on one connection. After a new pairing the wallet would pay for it again. */
    id: string;
    address: string;
    amount: number;
    /** What the payment is for, in the app's words. Printable ASCII, at most 120 characters. */
    label?: string;
}
/** Nothing left the wallet, and nothing will for this id. An older request with the same id can still
 * arrive, for example from another relay. So store the refusal before you answer, also one that
 * `approve` gives, and repeat it to this peer as long as the connection lives. */
export interface NotSent {
    sent: false;
    code: "USER_REJECTED" | "INSUFFICIENT_BALANCE" | "PAYMENT_FAILED";
    message: string;
}

export class ConnectError extends Error {
    constructor(
        readonly code: string,
        message: string,
    ) {
        super(message);
        this.name = "ConnectError";
    }
}

/** True for an error that ends a payment: nothing was sent, and nothing will be for its id. */
export const isSettled = (error: unknown) =>
    error instanceof ConnectError &&
    ["USER_REJECTED", "INSUFFICIENT_BALANCE", "PAYMENT_FAILED"].includes(error.code);

export const refusal = (method: string, code: string, message: string): Response => ({
    result_type: method,
    result: null,
    error: { code, message, ...(code === "UNEXPLAINED" ? { reasons: [message] } : {}) },
});

export const ended = () => new ConnectError("UNAUTHORIZED", "Connection ended");
export const endOf = (grant: ConnectParams) => (grant.expires_at ?? Infinity) * 1000;

export function requireThat(condition: unknown, message: string): asserts condition {
    if (!condition) throw new ConnectError("UNEXPLAINED", message);
}

export function record(value: unknown, allowed?: string[]): Record<string, unknown> {
    requireThat(
        value &&
            typeof value === "object" &&
            Object.getPrototypeOf(value) === Object.prototype &&
            (!allowed || Object.keys(value).every((key) => allowed.includes(key))),
        "Unexpected parameters",
    );
    return value as Record<string, unknown>;
}

export function labelOf(value: unknown): { label?: string } {
    if (value === undefined) return {};
    requireThat(typeof value === "string" && /^[ -~]{1,120}$/.test(value), "Invalid label");
    return { label: value };
}

export function checkOrigin(value: string): void {
    const url = new URL(value);
    requireThat(
        url.origin === value &&
            (url.protocol === "https:" ||
                (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))),
        "Invalid origin",
    );
}

export function point(value: unknown): asserts value is string {
    requireThat(
        typeof value === "string" && /^[0-9a-f]{64}$/.test(value),
        "Expected an x-only key",
    );
    secp256k1.Point.fromHex("02" + value);
}

// Texts that a wallet key signs elsewhere start with these: Nostr events and delegations, the
// SDK's swap secrets, LNURL sessions and exchange logins. No name can start like a Taproot sighash,
// whose tag hash begins with a byte outside of ASCII.
const reservedNames = [
    "[0,",
    "Arkade-",
    "nostr:delegation:",
    "lnurl-session:",
    "By_signing_this_message",
];

/** An app with one of the names can reproduce the signed bytes of an app with the other. */
export const overlaps = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);

export function checkPrefix(prefix: unknown): asserts prefix is string {
    requireThat(
        typeof prefix === "string" && /^[ -~]{4,64}$/.test(prefix),
        "Expected a signing name of 4–64 printable ASCII characters",
    );
    requireThat(
        !reservedNames.some((name) => overlaps(name, prefix)),
        "This signing name is reserved",
    );
}

/** Drops fields that it does not know, so that a later app can add a hint. */
export function parseConnect(value: unknown): ConnectParams {
    const { name, request_methods: methods, metadata, expires_at } = record(value);
    const { network, operatorPubkey, prefix, keyMode, url, nonce } = record(
        record(metadata).arkade,
    );
    requireThat(
        typeof name === "string" && /^[ -~]{1,80}$/.test(name) && name.trim(),
        "Invalid app name",
    );
    requireThat(typeof network === "string" && Object.hasOwn(networks, network), "Unknown network");
    point(operatorPubkey);
    requireThat(
        Array.isArray(methods) &&
            methods.length <= 5 &&
            methods.includes("get_info") &&
            new Set(methods).size === methods.length &&
            methods.every((method) =>
                ["get_info", "get_balance", "ark_pay", "ark_sign_tx", "ark_sign_message"].includes(
                    method,
                ),
            ),
        "Unsupported method list",
    );
    requireThat(
        keyMode === undefined || keyMode === "wallet" || keyMode === "app" || keyMode === "any",
        "Invalid key mode",
    );
    if (prefix !== undefined || methods.includes("ark_sign_message")) checkPrefix(prefix);
    if (url !== undefined) {
        requireThat(typeof url === "string", "Expected an origin");
        checkOrigin(url);
    }
    requireThat(
        expires_at === undefined ||
            (typeof expires_at === "number" &&
                Number.isSafeInteger(expires_at) &&
                expires_at > Date.now() / 1000 &&
                expires_at <= 253402300799),
        "Invalid or expired connection",
    );
    requireThat(
        nonce === undefined || (typeof nonce === "string" && /^[0-9a-f]{32}$/.test(nonce)),
        "Invalid nonce",
    );
    const arkade = { network, operatorPubkey, prefix, keyMode, url, nonce };
    return {
        name,
        request_methods: methods.slice(),
        metadata: { arkade },
        expires_at,
    } as ConnectParams;
}

export function programOf(address: unknown, meta: Metadata): string {
    requireThat(
        typeof address === "string" &&
            address.length <= 128 &&
            Object.hasOwn(networks, meta.network),
        "Expected an Arkade address",
    );
    const decoded = ArkAddress.decode(address);
    const program = hex.encode(decoded.vtxoTaprootKey);
    point(program);
    requireThat(
        decoded.version === 0 &&
            decoded.encode() === address &&
            decoded.hrp === networks[meta.network as NetworkName].hrp &&
            hex.encode(decoded.serverPubKey) === meta.operatorPubkey,
        "Mismatched Arkade address",
    );
    return program;
}

export function checkInfo(result: unknown, params: ConnectParams): Info {
    const expected = params.metadata.arkade;
    const { network, alias, methods, arkade } = record(result);
    const info = record(arkade);
    // A wallet grants `logout` without a request.
    const granted = Array.isArray(methods) ? methods.filter((method) => method !== "logout") : [];
    requireThat(
        network === expected.network &&
            info.network === network &&
            info.operatorPubkey === expected.operatorPubkey &&
            info.prefix === expected.prefix &&
            info.keyMode === "wallet" &&
            typeof alias === "string" &&
            granted.length === params.request_methods.length &&
            params.request_methods.every((m) => granted.includes(m)) &&
            Array.isArray(info.capabilities) &&
            (!granted.includes("ark_sign_tx") ||
                info.capabilities.includes("contract_return_v1")) &&
            info.capabilities.every((c) => typeof c === "string"),
        "Wallet grant differs from request",
    );
    point(info.key);
    requireThat(
        programOf(info.payoutAddress, expected) === info.payoutProgram,
        "Unexpected payout program",
    );
    return structuredClone(result) as Info;
}

export function checkPayment(value: unknown, meta: Metadata): Payment {
    const { id, recipients, label } = record(value, ["id", "recipients", "label"]);
    requireThat(typeof id === "string" && /^[0-9a-f]{32}$/.test(id), "Expected a payment id");
    requireThat(Array.isArray(recipients) && recipients.length === 1, "Expected one recipient");
    const { amount, address } = record(recipients[0], ["amount", "address"]);
    requireThat(
        typeof address === "string" &&
            typeof amount === "number" &&
            Number.isSafeInteger(amount) &&
            amount > 0 &&
            amount <= 2100000000000000,
        "Invalid payment",
    );
    programOf(address, meta);
    return { id, address, amount, ...labelOf(label) };
}

export function checkBalance(value: unknown): Balance {
    const balance = record(value, [
        "available",
        "settled",
        "preconfirmed",
        "recoverable",
        "assets",
    ]);
    for (const field of ["available", "settled", "preconfirmed", "recoverable"]) {
        const n = balance[field];
        requireThat(typeof n === "number" && Number.isSafeInteger(n) && n >= 0, "Invalid balance");
    }
    requireThat(
        Array.isArray(balance.assets) &&
            balance.assets.every((item) => {
                const { assetId, amount } = record(item, ["assetId", "amount"]);
                return (
                    typeof assetId === "string" &&
                    /^[0-9a-f]{68}$/.test(assetId) &&
                    asset.AssetId.fromString(assetId).toString() === assetId &&
                    typeof amount === "string" &&
                    /^(0|[1-9]\d{0,19})$/.test(amount) &&
                    BigInt(amount) < 1n << 64n
                );
            }),
        "Invalid asset balance",
    );
    return structuredClone(value) as Balance;
}

function object(value: unknown): value is Record<string, unknown> {
    return (
        !!value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype
    );
}

export function isRequest(value: unknown): value is Request {
    return (
        object(value) &&
        typeof value.method === "string" &&
        value.method.length > 0 &&
        value.method.length <= 64 &&
        Object.keys(value).every(
            (key) => key === "method" || key === "params" || key === "grantId",
        ) &&
        (value.grantId === undefined ||
            (typeof value.grantId === "string" && value.grantId.length <= 64)) &&
        object(value.params)
    );
}

export function isResponse(value: unknown, method: string): value is Response {
    if (!object(value) || value.result_type !== method) return false;
    const { error, result } = value;
    if (error == null) return object(result);
    return (
        result == null &&
        object(error) &&
        typeof error.code === "string" &&
        typeof error.message === "string" &&
        (error.reasons === undefined ||
            (Array.isArray(error.reasons) && error.reasons.every((r) => typeof r === "string")))
    );
}
