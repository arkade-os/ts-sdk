import { hex } from "@scure/base";
import { reviewMessage, verifySignature } from "./messages.js";
import {
    type Balance,
    type ConnectParams,
    type Handler,
    type Info,
    type NotSent,
    type Payment,
    ConnectError,
    checkBalance,
    checkInfo,
    checkPayment,
    ended,
    endOf,
    isSettled,
    overlaps,
    parseConnect,
    programOf,
    record,
    refusal,
    requireThat,
} from "./protocol.js";
import {
    type ContractReturnPolicy,
    type ContractReturnReview,
    reviewContractReturn,
} from "./transaction.js";

export type Peer = { origin: string } | { pubkey: string };

export type Approval = {
    peer: Peer;
    grant: ConnectParams;
    wallet: Info["arkade"];
    /** The prompt ends here, a little before the request. Infinity if nothing ends it. */
    expiresAtMs: number;
} & (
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

export interface RequestContext {
    peer: Peer;
    /** Ends with the request, the grant or a revoke. The wallet decides if it can still stop. */
    signal: AbortSignal;
    expiresAtMs: number;
}

export interface WalletOptions {
    alias: string;
    network: string;
    operatorPubkey: string;
    payoutAddress: string;
    signer: {
        xOnlyPublicKey(): Promise<Uint8Array>;
        /** MUST use fresh BIP340 auxiliary randomness. Leave it out if the signer cannot sign a
         * raw digest. The signal ends with the request, the grant or a revoke. If the user cancels
         * on the device, throw a `ConnectError` with `USER_REJECTED`. The app gets an error of any
         * other class as `INTERNAL`. */
        signMessage?(
            digest: Uint8Array,
            type: "schnorr",
            options?: { signal: AbortSignal; expiresAtMs: number },
        ): Promise<Uint8Array>;
    };
    /** The owners of each signing name under this key: app origins and pubkeys. Share one map
     * between all peers and store it before the app gets a signature. Keep it after a revoke,
     * because signatures stay valid. */
    prefixes: Map<string, string[]>;
    /** Ask the user, and close the prompt when the signal aborts, which is not a refusal. Throw a
     * `ConnectError` to refuse with another code than `USER_REJECTED`, for example
     * `INSUFFICIENT_BALANCE`. The app takes a refused payment as final. So look for the id in the
     * journal of this peer first: return `true` without asking if it was paid or may have been,
     * repeat a refusal, and throw if the address or the amount differs. Warn the user if another
     * peer has used the id, because an app gets a new key when it pairs again. */
    approve: (request: Approval, signal: AbortSignal) => Promise<boolean>;
    balance?: (signal: AbortSignal) => Promise<Balance>;
    /** Pay once per peer and id, and return the transaction id, also when it was paid before. Look
     * in the journal again before you send, because another tab can have answered while the prompt
     * was open. Never return the transaction of another peer. Any exception means that the outcome
     * is unknown. Until this settles, any other request of this connection for the user gets
     * `RATE_LIMITED`. A wallet queues the prompts of several connections itself. */
    pay?: (payment: Payment, context: RequestContext) => Promise<string | NotSent>;
    /** The wallet supplies its own independently registered coin, never the app's policy. */
    contract?: ContractReturnPolicy;
}

const late = () => new ConnectError("EXPIRED", "Timed out");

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

/** Internal. Each session belongs to one verified frame origin or Nostr peer. With `saved`, the
 * user has approved the grant before. */
export function session(
    options: WalletOptions,
    peer: Peer,
    saved?: { key: string; payoutAddress: string },
) {
    const { network, operatorPubkey, alias, signer, prefixes } = options;
    const { payoutAddress } = saved ?? options;
    const owner = "origin" in peer ? peer.origin : peer.pubkey;
    const meta = { network, operatorPubkey };
    const payoutProgram = programOf(payoutAddress, meta);
    let active: { grant: ConnectParams; info: Info } | undefined;
    const running = new Map<string, { request: string; answer: Promise<unknown> }>();
    const life = new AbortController();

    function live(grant: ConnectParams, expiresAtMs: number) {
        life.signal.throwIfAborted();
        if (endOf(grant) <= Date.now()) throw ended();
        if (expiresAtMs <= Date.now()) throw late();
    }

    /** The signal ends with the request, the grant or a revoke. */
    async function scoped<T>(
        grant: ConnectParams,
        expiresAtMs: number,
        run: (signal: AbortSignal) => Promise<T>,
    ) {
        live(grant, expiresAtMs);
        const controller = new AbortController();
        const revoked = () => controller.abort(life.signal.reason);
        life.signal.addEventListener("abort", revoked, { once: true });
        const reason = endOf(grant) <= expiresAtMs ? ended() : late();
        const wait = Math.min(expiresAtMs, endOf(grant)) - Date.now();
        // A browser fires a longer timer at once.
        const timer = wait < 2 ** 31 ? setTimeout(() => controller.abort(reason), wait) : undefined;
        try {
            return await run(controller.signal);
        } finally {
            clearTimeout(timer);
            life.signal.removeEventListener("abort", revoked);
        }
    }

    /** Does not wait for a wallet that ignores the signal. */
    function bounded<T>(
        grant: ConnectParams,
        expiresAtMs: number,
        run: (signal: AbortSignal) => Promise<T>,
    ) {
        return scoped(grant, expiresAtMs, (signal) => {
            const stopped = new Promise<never>((_, reject) =>
                signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
            );
            // In this order a revoke inside `run` wins over its result.
            return Promise.race([stopped, run(signal)]);
        });
    }

    /** An app that asks again meanwhile, for example after a reload, gets the same answer. */
    function exclusive(lane: "prompt" | "balance", request: string, run: () => Promise<unknown>) {
        const open = running.get(lane);
        if (open?.request === request) return open.answer;
        if (open) throw new ConnectError("RATE_LIMITED", "Wallet busy");
        const answer = run().finally(() => running.delete(lane));
        running.set(lane, { request, answer });
        return answer;
    }

    // The answer still has to reach the app.
    const promptEnd = (grant: ConnectParams, expiresAtMs: number) =>
        Math.min(expiresAtMs - 5_000, endOf(grant));

    async function prompt(request: Approval) {
        const { grant, expiresAtMs } = request;
        const accepted = await bounded(grant, expiresAtMs, async (signal) =>
            options.approve(structuredClone(request), signal),
        );
        if (accepted !== true) throw new ConnectError("USER_REJECTED", "Request declined");
        live(grant, expiresAtMs);
    }

    async function grantAccess(params: unknown, expiresAtMs = Infinity) {
        const grant = checked(() => parseConnect(params));
        live(grant, expiresAtMs);
        const { arkade } = grant.metadata;
        const { prefix } = arkade;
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
            (methods.some((method) => method.startsWith("ark_sign")) && !signer.signMessage) ||
            (methods.includes("get_balance") && !options.balance)
        )
            restricted("Requested method unavailable");
        if (active && JSON.stringify(grant) === JSON.stringify(active.grant)) return active.info;
        const key = hex.encode(
            await bounded(grant, expiresAtMs, async () => signer.xOnlyPublicKey()),
        );
        requireThat(!saved || saved.key === key, "Signing key changed");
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
                methods: "pubkey" in peer ? [...methods, "logout"] : methods,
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
        if (!saved) {
            const prefixOwners = others();
            await prompt({
                method: "connect",
                peer,
                wallet: info.arkade,
                grant,
                prefixOwners,
                expiresAtMs: promptEnd(grant, expiresAtMs),
            });
            // An approval in another frame may have claimed this name while the prompt was open.
            requireThat(
                others().every((id) => prefixOwners.includes(id)),
                "Another app took this signing name. Connect again.",
            );
        }
        if (prefix) prefixes.set(prefix, [...new Set([...(prefixes.get(prefix) ?? []), owner])]);
        active = { grant, info };
        return info;
    }

    async function dispatch(
        method: string,
        params: unknown,
        grantId: string | undefined,
        expiresAtMs: number,
    ): Promise<unknown> {
        life.signal.throwIfAborted();
        const request = JSON.stringify([method, params]);
        if (method === "connect" && "origin" in peer)
            return exclusive("prompt", request, () => grantAccess(params, expiresAtMs));
        if (method === "get_info" || method === "get_balance") record(params, []);
        if (!active && method === "get_info" && "origin" in peer)
            return { alias, network, methods: ["connect"], arkade: meta };
        if (!active || !active.grant.request_methods.includes(method))
            restricted("Method not granted");
        const { info, grant } = active;
        if (grantId !== info.arkade.grantId)
            throw new ConnectError("UNAUTHORIZED", "Grant replaced. Connect again.");
        live(grant, expiresAtMs);
        if (method === "get_info") return info;
        if (method === "get_balance")
            return exclusive("balance", request, () => read(grant, expiresAtMs));
        return exclusive("prompt", request, () =>
            act(method, params, { info, grant }, expiresAtMs),
        );
    }

    async function read(grant: ConnectParams, expiresAtMs: number) {
        const arkade = checkBalance(
            await bounded(grant, expiresAtMs, async (signal) => options.balance!(signal)),
        );
        live(grant, expiresAtMs);
        const balance = arkade.available * 1000;
        requireThat(Number.isSafeInteger(balance), "Balance exceeds safe millisatoshi range");
        return { balance, arkade };
    }

    async function act(
        method: string,
        params: unknown,
        { info, grant }: NonNullable<typeof active>,
        expiresAtMs: number,
    ) {
        const end = promptEnd(grant, expiresAtMs);
        const common = { peer, grant, wallet: info.arkade, expiresAtMs: end };
        if (method === "ark_pay") {
            const payment = checked(() => checkPayment(params, meta));
            await prompt({ ...common, method, payment });
            let outcome: string | NotSent | undefined;
            try {
                outcome = await scoped(grant, expiresAtMs, async (signal) =>
                    options.pay!(payment, { peer, signal, expiresAtMs }),
                );
            } catch {
                // Even a provider's ConnectError cannot establish that nothing was sent.
            }
            if (typeof outcome === "string" && /^[a-f0-9]{64}$/.test(outcome))
                return { txid: outcome };
            if (typeof outcome === "object" && outcome.sent === false) {
                const refusal = new ConnectError(outcome.code, outcome.message);
                if (isSettled(refusal)) throw refusal;
            }
            throw new Error("Payment outcome unknown");
        }
        async function sign(digest: string) {
            const signature = hex.encode(
                await bounded(grant, expiresAtMs, async (signal) =>
                    signer.signMessage!(hex.decode(digest), "schnorr", { signal, expiresAtMs }),
                ),
            );
            // The user has touched the card for it, so it counts even if it is late.
            live(grant, Infinity);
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
    const handle: Handler = async ({ method, params, grantId }, expiresAtMs) => {
        try {
            const result = await dispatch(method, structuredClone(params), grantId, expiresAtMs);
            return { result_type: method, result: structuredClone(result), error: null };
        } catch (e) {
            return e instanceof ConnectError
                ? refusal(method, e.code, e.message)
                : refusal(method, "INTERNAL", "Wallet request failed");
        }
    };
    return {
        handle,
        grantAccess,
        /** Leaves time to answer the app, whose minute for `get_info` may have begun. */
        async announce(publish: () => Promise<void>) {
            const { grant } = active!;
            const end = Date.now() + 55_000;
            await bounded(grant, end, publish);
            live(grant, end);
        },
        revoke() {
            life.abort(ended());
        },
    };
}
