import type { Identity } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import { reviewMessage, verifySignature } from "./messages.js";
import {
    type Balance,
    type ConnectParams,
    type Handler,
    type Info,
    type Payment,
    type Response,
    ConnectError,
    checkBalance,
    checkInfo,
    checkPayment,
    checkPrefix,
    overlaps,
    parseConnect,
    programOf,
    record,
    requireThat,
} from "./protocol.js";
import {
    type ContractReturnPolicy,
    type ContractReturnReview,
    reviewContractReturn,
} from "./transaction.js";

export type Peer = { origin: string } | { pubkey: string };
export type Approval = { peer: Peer; grant: ConnectParams; wallet: Info["arkade"] } & (
    | {
          method: "connect";
          /** Other apps that hold this signing name, or one that starts like it. Name them in the
           * prompt: each of these apps can use the messages that the user signs for the other. */
          prefixOwners: string[];
      }
    | { method: "ark_pay"; payment: Payment }
    | { method: "ark_sign_message"; message: ReturnType<typeof reviewMessage> }
    | { method: "ark_sign_tx"; transaction: ContractReturnReview }
);

export interface WalletOptions {
    alias: string;
    network: string;
    operatorPubkey: string;
    payoutAddress: string;
    /** Wallet-owned signer. signMessage MUST use fresh BIP340 auxiliary randomness. */
    signer: Pick<Identity, "xOnlyPublicKey" | "signMessage">;
    /** The owners of each signing name under this key: app origins and pubkeys. Share one map
     * between all peers. Keep it on disk, also after a revoke, because signatures stay valid. */
    prefixes: Map<string, string[]>;
    /** Texts that this wallet signs itself. No signing name can start like one of them. */
    reservedPrefixes?: readonly string[];
    approve: (request: Approval, signal: AbortSignal) => Promise<boolean>;
    balance?: (signal: AbortSignal) => Promise<Balance>;
    /** Execute once after fee review. Any failure here is uncertain. Reconcile before a retry. */
    pay?: (payment: Payment) => Promise<string>;
    /** The wallet supplies its own independently registered coin, never the app's policy. */
    contract?: ContractReturnPolicy;
}

function restricted(message: string): never {
    throw new ConnectError("RESTRICTED", message);
}

function checked<T>(read: () => T): T {
    try {
        return read();
    } catch (error) {
        if (error instanceof ConnectError) throw error;
        throw new ConnectError("UNEXPLAINED", "Wallet could not verify the request");
    }
}

/** Internal. Each session belongs to one verified frame origin or Nostr peer. */
export function session(options: WalletOptions, peer: Peer) {
    const { network, operatorPubkey, alias, payoutAddress, signer, prefixes } = options;
    const owner = "origin" in peer ? peer.origin : peer.pubkey;
    const meta = { network, operatorPubkey };
    const payoutProgram = programOf(payoutAddress, meta);
    let active: { grant: ConnectParams; info: Info } | undefined;
    let revoked = false;
    let busy = false;
    let requestDeadline = Infinity;
    let pending: AbortController | undefined;

    function live(grant: ConnectParams) {
        if (Date.now() >= requestDeadline) restricted("Request expired");
        if (revoked || (grant.expires_at !== undefined && grant.expires_at <= Date.now() / 1000))
            restricted("Connection closed or expired");
    }

    async function bounded<T>(
        grant: ConnectParams,
        read: (signal: AbortSignal) => Promise<T>,
        timedOut: ConnectError,
    ) {
        const deadline = Math.min(
            requestDeadline,
            Date.now() + 55_000,
            (grant.expires_at ?? Infinity) * 1000,
        );
        live(grant);
        const controller = new AbortController();
        pending = controller;
        const timer = setTimeout(() => controller.abort(), deadline - Date.now());
        try {
            const cancelled = new Promise<never>((_, reject) =>
                controller.signal.addEventListener("abort", () => reject(timedOut), { once: true }),
            );
            const result = await Promise.race([read(controller.signal), cancelled]);
            live(grant);
            if (Date.now() >= deadline) throw timedOut;
            return result;
        } catch (error) {
            live(grant);
            throw error;
        } finally {
            clearTimeout(timer);
            pending = undefined;
        }
    }

    async function prompt(request: Approval) {
        const declined = new ConnectError("USER_REJECTED", "Request declined or timed out");
        const accepted = await bounded(
            request.grant,
            (signal) => options.approve(structuredClone(request), signal),
            declined,
        );
        if (accepted !== true) throw declined;
    }

    async function grantAccess(params: unknown) {
        const grant = checked(() => parseConnect(params));
        live(grant);
        const { arkade } = grant.metadata;
        const { prefix } = arkade;
        if (prefix) checkPrefix(prefix, options.reservedPrefixes);
        requireThat(
            arkade.network === network && arkade.operatorPubkey === operatorPubkey,
            "Network or operator mismatch",
        );
        if ("origin" in peer && arkade.url !== undefined)
            requireThat(arkade.url === peer.origin, "Origin mismatch");
        const methods = grant.request_methods;
        if (
            (methods.includes("ark_pay") && !options.pay) ||
            (methods.includes("ark_sign_tx") && !options.contract) ||
            (methods.includes("get_balance") && !options.balance)
        )
            restricted("Requested method unavailable");
        if (active && JSON.stringify(grant) === JSON.stringify(active.grant)) return active.info;
        const key = hex.encode(await signer.xOnlyPublicKey());
        if (methods.includes("ark_sign_tx")) {
            const policy = options.contract!;
            requireThat(
                policy.payoutProgram === payoutProgram &&
                    policy.contract.keys.userKey &&
                    hex.encode(policy.contract.keys.userKey) === key &&
                    hex.encode(policy.contract.keys.operatorKey) === operatorPubkey,
                "Wrong contract registration",
            );
        }
        const info = checkInfo(
            {
                alias,
                network,
                methods,
                arkade: {
                    network,
                    operatorPubkey,
                    prefix,
                    key,
                    keyMode: "wallet",
                    payoutProgram,
                    payoutAddress,
                    ...("origin" in peer ? { grantId: crypto.randomUUID() } : {}),
                    capabilities: methods.includes("ark_sign_tx") ? ["contract_return_v1"] : [],
                },
            },
            grant,
        );
        const others = () => {
            const names = Array.from(prefixes).filter(([name]) => prefix && overlaps(name, prefix));
            return [...new Set(names.flatMap(([, ids]) => ids))].filter((id) => id !== owner);
        };
        const prefixOwners = others();
        await prompt({ method: "connect", peer, wallet: info.arkade, grant, prefixOwners });
        live(grant);
        // An approval in another frame may have claimed this name while the prompt was open.
        requireThat(
            others().every((id) => prefixOwners.includes(id)),
            "Another app took this signing name. Connect again.",
        );
        if (prefix) prefixes.set(prefix, [...new Set([...(prefixes.get(prefix) ?? []), owner])]);
        active = { grant, info };
        return info;
    }

    async function dispatch(method: string, params: unknown, grantId?: string): Promise<unknown> {
        if (revoked) restricted("Connection revoked");
        if (method === "connect" && "origin" in peer) return grantAccess(params);
        if (method === "get_info" || method === "get_balance") record(params, []);
        if (!active && method === "get_info" && "origin" in peer)
            return { alias, network, methods: ["connect"], arkade: meta };
        if (!active || !active.grant.request_methods.includes(method))
            restricted("Method not granted");
        const { info, grant } = active;
        if (grantId !== info.arkade.grantId) restricted("Grant replaced. Connect again.");
        live(grant);
        const common = { peer, grant, wallet: info.arkade };
        if (method === "get_info") return info;
        if (method === "get_balance") {
            const arkade = checkBalance(
                await bounded(
                    grant,
                    (signal) => options.balance!(signal),
                    new ConnectError("INTERNAL", "Balance read timed out"),
                ),
            );
            live(grant);
            const balance = arkade.available * 1000;
            requireThat(Number.isSafeInteger(balance), "Balance exceeds safe millisatoshi range");
            return { balance, arkade };
        }
        if (method === "ark_pay") {
            const payment = checked(() => checkPayment(params, meta));
            await prompt({ ...common, method, payment });
            live(grant);
            let txid: string;
            try {
                txid = await options.pay!(payment);
            } catch {
                // Even a provider's ConnectError cannot establish a refusal after dispatch.
                throw new Error("Payment outcome unknown");
            }
            if (typeof txid !== "string" || !/^[a-f0-9]{64}$/.test(txid))
                throw new Error("Unconfirmed result");
            return { txid };
        }
        async function sign(digest: string) {
            live(grant);
            const signature = hex.encode(await signer.signMessage(hex.decode(digest), "schnorr"));
            live(grant);
            requireThat(
                verifySignature(info.arkade.key, digest, signature),
                "Invalid signer response",
            );
            return signature;
        }
        if (method === "ark_sign_message") {
            const message = checked(() => reviewMessage(info.arkade.prefix!, params));
            await prompt({ ...common, method, message });
            return { digest: message.digest, signature: await sign(message.digest) };
        }
        if (method === "ark_sign_tx") {
            const transaction = checked(() => reviewContractReturn(params, options.contract!));
            await prompt({ ...common, method, transaction });
            return { signatures: [{ index: 0, signature: await sign(transaction.digest) }] };
        }
        restricted("Unsupported request");
    }
    const handle: Handler = async ({ method, params, grantId }, expiresAtMs = Infinity) => {
        const error = (code: string, message: string): Response => ({
            result_type: method,
            result: null,
            error: { code, message, ...(code === "UNEXPLAINED" ? { reasons: [message] } : {}) },
        });
        if (busy) return error("RATE_LIMITED", "Wallet busy");
        busy = true;
        requestDeadline = expiresAtMs;
        try {
            const result = await dispatch(method, structuredClone(params), grantId);
            return { result_type: method, result: structuredClone(result), error: null };
        } catch (e) {
            return e instanceof ConnectError
                ? error(e.code, e.message)
                : error("INTERNAL", "Wallet request failed");
        } finally {
            busy = false;
            requestDeadline = Infinity;
        }
    };
    return {
        handle,
        grantAccess,
        revoke() {
            revoked = true;
            active = undefined;
            pending?.abort();
        },
    };
}
