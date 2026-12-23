import { embeddedTransport, serveEmbedded } from "./embedded.js";
import { reviewMessage, verifySignature, type MessageParams } from "./messages.js";
import {
    type ConnectParams,
    type Info,
    type Payment,
    type Transport,
    checkInfo,
    parseConnect,
    requireThat,
    checkPayment,
    checkBalance,
    ConnectError,
    ended,
    endOf,
    record,
    checkOrigin,
} from "./protocol.js";
import type { SignTxParams, SignTxResult } from "./transaction.js";
import { session, type WalletOptions } from "./wallet.js";

export async function call(
    transport: Transport,
    method: string,
    params: unknown = {},
    grantId?: string,
    waitUntil?: number,
) {
    const request = { method, params, ...(grantId ? { grantId } : {}) };
    const reply = await transport.request(request, waitUntil);
    requireThat(reply.result_type === method, "Unexpected response");
    if (reply.error) throw new ConnectError(reply.error.code, reply.error.message);
    return record(reply.result);
}

/** Scope operations to the wallet and grant that the user approved. */
export function client(transport: Transport, params: ConnectParams, info: Info) {
    const { arkade } = info;
    function checkAccess(method: string) {
        if (endOf(params) <= Date.now()) throw ended();
        if (!info.methods.includes(method))
            throw new ConnectError("RESTRICTED", "Method not granted");
    }
    return {
        info: structuredClone(info),
        /** Ends local communication only. The grant stays valid, see `logout`. */
        close: () => transport.close(),
        /** Ends the grant in the wallet, then closes. If the wallet does not answer, this rejects and
         * stays open for another try. A wallet that is closed for the next five minutes never learns
         * of it, so tell the user to end the connection there too. Do not let the user wait for it.
         * In a frame the wallet alone ends the grant. */
        async logout() {
            try {
                checkAccess("logout");
                await call(transport, "logout");
            } catch (error) {
                const over = error instanceof ConnectError && error.code === "UNAUTHORIZED";
                if (!over) throw error;
            }
            transport.close();
        },
        async balance() {
            checkAccess("get_balance");
            const result = await call(transport, "get_balance", {}, arkade.grantId);
            const balance = checkBalance(result.arkade);
            requireThat(
                Number.isSafeInteger(result.balance) && result.balance === balance.available * 1000,
                "Inconsistent balance",
            );
            return balance;
        },
        /** Store the payment before this call. Only a transaction id or an error that `isSettled`
         * accepts is final, and on the first call for an id also `UNAUTHORIZED` and `RESTRICTED`.
         * After any other error, also a timeout, the wallet may have paid or may still pay: call
         * again with the same payment on the same connection, and it answers with the same
         * transaction. Once the connection has ended, only the user can tell. Ask them to check
         * the wallet. */
        async pay({ id, address, amount, label }: Payment) {
            const body = { id, recipients: [{ address, amount }], label };
            try {
                checkPayment(body, arkade);
            } catch (error) {
                // Final, because the wallet cannot have taken it on an earlier call either.
                throw new ConnectError("PAYMENT_FAILED", (error as Error).message);
            }
            checkAccess("ark_pay");
            const { txid } = await call(transport, "ark_pay", body, arkade.grantId);
            requireThat(
                typeof txid === "string" && /^[0-9a-f]{64}$/.test(txid),
                "Unknown payment outcome",
            );
            return txid;
        },
        async signMessage(message: MessageParams) {
            checkAccess("ark_sign_message");
            const { digest } = reviewMessage(arkade.prefix!, message);
            const result = await call(transport, "ark_sign_message", message, arkade.grantId);
            const { signature } = result;
            requireThat(
                result.digest === digest &&
                    typeof signature === "string" &&
                    verifySignature(arkade.key, digest, signature),
                "Invalid wallet signature",
            );
            return { digest, signature };
        },
        /** Verify and insert the signature with completeContractReturn before submission. */
        async signTransaction(tx: SignTxParams): Promise<SignTxResult> {
            checkAccess("ark_sign_tx");
            requireThat(
                arkade.capabilities.includes("contract_return_v1"),
                "Unsupported transaction profile",
            );
            const { signatures } = await call(transport, "ark_sign_tx", tx, arkade.grantId);
            requireThat(
                Array.isArray(signatures) &&
                    signatures.length === 1 &&
                    signatures[0]?.index === 0 &&
                    typeof signatures[0].signature === "string" &&
                    /^[a-f0-9]{128}$/.test(signatures[0].signature),
                "Invalid signature response",
            );
            return { signatures };
        },
    };
}

export type Connection = ReturnType<typeof client>;

export async function connectEmbedded(
    walletOrigin: string,
    request: ConnectParams,
): Promise<Connection> {
    const params = parseConnect(request);
    const transport = embeddedTransport(walletOrigin);
    try {
        const info = checkInfo(await call(transport, "connect", params), params);
        requireThat(
            typeof info.arkade.grantId === "string" && /^[0-9a-f-]{36}$/.test(info.arkade.grantId),
            "Missing frame grant",
        );
        return client(transport, params, info);
    } catch (error) {
        transport.close();
        throw error;
    }
}

/** Wallet side. Revoke before changing the app or the wallet's active signer/operator. */
export function hostEmbedded(frame: HTMLIFrameElement, origin: string, wallet: WalletOptions) {
    checkOrigin(origin);
    const connection = session(wallet, { origin });
    const close = serveEmbedded(frame, origin, connection.handle);
    return {
        revoke: connection.revoke,
        close() {
            connection.revoke();
            close();
        },
    };
}
