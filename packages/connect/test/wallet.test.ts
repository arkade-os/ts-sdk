import { DefaultVtxo, SingleKey } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import { afterEach, expect, it, vi } from "vitest";
import { call, client } from "../src/client.js";
import {
    checkInfo,
    ConnectError,
    type ConnectParams,
    deadline,
    isSettled,
    type NotSent,
    type Payment,
    type Request,
} from "../src/protocol.js";
import { type Approval, session, type WalletOptions } from "../src/wallet.js";

const origin = "https://game.example";
const signer = SingleKey.fromHex("01".repeat(32));
const pubKey = await signer.xOnlyPublicKey();
const serverPubKey = await SingleKey.fromHex("02".repeat(32)).xOnlyPublicKey();
const script = new DefaultVtxo.Script({
    pubKey,
    serverPubKey,
    csvTimelock: DefaultVtxo.Script.DEFAULT_TIMELOCK,
});
const address = script.address("tark", serverPubKey).encode();
const meta = { network: "regtest", operatorPubkey: hex.encode(serverPubKey) };
const grant: ConnectParams = {
    name: "Heroes",
    request_methods: ["get_info", "get_balance", "ark_pay", "ark_sign_message"],
    metadata: { arkade: { ...meta, prefix: "arkade-heroes" } },
};
const named = (prefix: string): ConnectParams => ({
    ...grant,
    metadata: { arkade: { ...grant.metadata.arkade, prefix } },
});
const payment = { id: "07".repeat(16), address, amount: 330, label: "Sky glider" };
const wire = ({ id, label, ...recipient }: Payment) => ({ id, label, recipients: [recipient] });
const move = { type: "uint" as const, size: 1, name: "move", value: "2" };
const txid = "ab".repeat(32);

function wallet(overrides: Partial<WalletOptions> = {}, appOrigin = origin) {
    const options: WalletOptions = {
        ...meta,
        signer,
        alias: "Home",
        payoutAddress: address,
        prefixes: new Map(),
        approve: async () => true,
        balance: async () => ({
            available: 550,
            settled: 500,
            preconfirmed: 50,
            recoverable: 0,
            assets: [],
        }),
        pay: async () => txid,
        ...overrides,
    };
    const { handle, revoke } = session(options, { origin: appOrigin });
    const transport = {
        request: (request: Request, end = deadline(request.method)) => handle(request, end),
        close: revoke,
    };
    let grantId: string | undefined;
    const send = (method: string, params: unknown = {}) =>
        call(transport, method, params, method === "connect" ? undefined : grantId);
    async function connect(params = grant) {
        const info = checkInfo(await send("connect", params), params);
        grantId = info.arkade.grantId;
        return client(transport, params, info);
    }
    return { send, connect, revoke, handle };
}

afterEach(() => {
    vi.useRealTimers();
});

it("discloses only discovery data until the user grants access", async () => {
    const approve = vi.fn(async () => true);
    const { send, connect } = wallet({ approve });
    expect(await send("get_info")).toEqual({
        alias: "Home",
        network: "regtest",
        methods: ["connect"],
        arkade: meta,
    });
    await expect(send("get_balance")).rejects.toMatchObject({ code: "RESTRICTED" });
    for (const mismatch of [
        { url: "https://other.example" },
        { network: "signet" },
        { operatorPubkey: hex.encode(pubKey) },
    ]) {
        await expect(
            connect({ ...grant, metadata: { arkade: { ...grant.metadata.arkade, ...mismatch } } }),
        ).rejects.toMatchObject({ code: "UNEXPLAINED" });
    }
    expect(approve).not.toHaveBeenCalled();
});

it("refuses a wallet that grants something else than the app asked for", async () => {
    const { info } = await wallet().connect();
    const { arkade, methods } = info;
    const outside = [
        { network: "signet", arkade: { ...arkade, network: "signet" } },
        { alias: undefined },
        { methods: methods.slice(1) },
        { methods: methods.map(() => "get_info") },
        { methods: [...methods, "another"] },
    ];
    const inside = [
        { network: "signet" },
        { operatorPubkey: hex.encode(pubKey) },
        { prefix: "another" },
        { keyMode: "app" },
        { capabilities: undefined },
        { capabilities: [1] },
    ].map((change) => ({ arkade: { ...arkade, ...change } }));
    for (const change of [...outside, ...inside])
        expect(() => checkInfo({ ...info, ...change }, grant)).toThrow("differs from request");
    const wider = { ...grant, request_methods: [...methods, "ark_sign_tx"] };
    expect(() => checkInfo({ ...info, methods: wider.request_methods }, wider)).toThrow("differs");
});

it("leaves the end of a frame connection to the wallet", async () => {
    const app = await wallet().connect();
    expect(app.info.methods).toEqual(grant.request_methods);
    await expect(app.logout()).rejects.toMatchObject({ code: "RESTRICTED" });
});

it("reuses identical grants and retains the narrower grant after a declined upgrade", async () => {
    const approve = vi.fn(async () => false).mockResolvedValueOnce(true);
    const { connect, send } = wallet({ approve });
    const readOnly = { ...grant, request_methods: ["get_info", "get_balance"] };
    await connect(readOnly);
    const app = await connect(readOnly);
    await expect(connect()).rejects.toMatchObject({ code: "USER_REJECTED" });
    expect(approve).toHaveBeenCalledTimes(2);
    await expect(app.pay(payment)).rejects.toMatchObject({ code: "RESTRICTED" });
    await expect(send("ark_pay", wire(payment))).rejects.toMatchObject({ code: "RESTRICTED" });
    expect(await app.balance()).toMatchObject({ available: 550 });
    expect(await send("get_balance")).toMatchObject({ balance: 550_000 });
});

it.each([
    '[0,"',
    "Arka",
    "Arkade-RFQ-Preimage-v1",
    "nostr:delegation:",
    "lnurl-session:1",
    "By_signing_this_message",
])("refuses the reserved signing name %s before prompting", async (prefix) => {
    const approve = vi.fn(async () => true);
    const { connect } = wallet({ approve });
    await expect(connect(named(prefix))).rejects.toMatchObject({
        code: "UNEXPLAINED",
        message: "This signing name is reserved",
    });
    expect(approve).not.toHaveBeenCalled();
});

it("shows every other owner of a signing name and lets the user share it", async () => {
    const other = "https://other.example";
    const prefixes = new Map([["arkade-heroes", [other]]]);
    const shown: string[][] = [];
    const approve = async (request: Approval) => {
        if (request.method === "connect") shown.push(request.prefixOwners);
        return true;
    };
    for (const prefix of ["arkade-heroes", "arkade-heroes", "arkade", "arkade-heroes-2", "pass"])
        await wallet({ prefixes, approve }).connect(named(prefix));
    expect(shown).toEqual([[other], [other], [other], [other], []]);
    expect(prefixes.get("arkade-heroes")).toEqual([other, origin]);
    expect(prefixes.get("arkade")).toEqual([origin]);
});

it("refuses a signing name that another origin took and revoked during approval", async () => {
    const prefixes = new Map<string, string[]>();
    const other = wallet({ prefixes }, "https://other.example");
    const first = wallet({
        prefixes,
        approve: async () => {
            await other.connect();
            other.revoke();
            return true;
        },
    });
    await expect(first.connect()).rejects.toThrow("Another app took this signing name");
    expect(prefixes.get("arkade-heroes")).toEqual(["https://other.example"]);
});

it("keeps identical frame grants but refuses the previous client before prompting for a different domain", async () => {
    const approve = vi.fn(async () => true);
    const { connect } = wallet({ approve });
    const first = await connect();
    expect((await connect()).info.arkade.grantId).toBe(first.info.arkade.grantId);
    const replacement = await connect(named("new-domain"));
    await expect(first.signMessage({ fields: [move] })).rejects.toMatchObject({
        code: "UNAUTHORIZED",
    });
    expect(approve).toHaveBeenCalledTimes(2);
    await expect(replacement.signMessage({ fields: [move] })).resolves.toHaveProperty("signature");
});

it("lets a balance method read its wallet's payout address", async () => {
    const app = await wallet({
        async balance(signal) {
            signal.throwIfAborted();
            const available = this.payoutAddress === address ? 700 : 0;
            return { available, settled: available, preconfirmed: 0, recoverable: 0, assets: [] };
        },
    }).connect();
    expect((await app.balance()).available).toBe(700);
});

it("releases a stalled balance read without waiting for the provider", async () => {
    vi.useFakeTimers();
    const app = await wallet({
        balance: vi
            .fn()
            .mockImplementationOnce(() => new Promise(() => {}))
            .mockResolvedValue({
                available: 1,
                settled: 1,
                preconfirmed: 0,
                recoverable: 0,
                assets: [],
            }),
    }).connect();
    const timeout = expect(app.balance()).rejects.toMatchObject({ code: "EXPIRED" });
    await vi.advanceTimersByTimeAsync(60_000);
    await timeout;
    expect((await app.balance()).available).toBe(1);
});

it("only signs locally reconstructed messages, with fresh Schnorr randomness", async () => {
    const approve = vi.fn(async () => true);
    const { connect, send } = wallet({ approve });
    const app = await connect();
    const fields = [move];
    await expect(send("ark_sign_message", { fields, digest: txid })).rejects.toMatchObject({
        code: "UNEXPLAINED",
    });
    await expect(send("ark_sign_message", { fields, preimage: "02" })).rejects.toMatchObject({
        code: "UNEXPLAINED",
    });
    expect(approve).toHaveBeenCalledOnce();
    const first = await send("ark_sign_message", { fields });
    expect(first).toEqual({ digest: expect.any(String), signature: expect.any(String) });
    expect(approve).toHaveBeenLastCalledWith(
        expect.objectContaining({
            message: expect.objectContaining({
                preimage: "61726b6164652d6865726f657302",
                digest: first.digest,
            }),
        }),
        expect.any(AbortSignal),
    );
    const second = await app.signMessage({ fields });
    expect(first.digest).toBe(second.digest);
    expect(first.signature).not.toBe(second.signature);
});

it.each(["revoke", "expire", "decline"])(
    "stops a payment during approval on %s",
    async (action) => {
        vi.useFakeTimers();
        const pay = vi.fn(async () => txid);
        const { connect, revoke } = wallet({
            pay,
            approve: async ({ method }) => {
                if (method === "connect") return true;
                if (action === "revoke") revoke();
                if (action === "expire") vi.advanceTimersByTime(10_000);
                return action !== "decline";
            },
        });
        const app = await connect({ ...grant, expires_at: Math.floor(Date.now() / 1000) + 10 });
        await expect(app.pay(payment)).rejects.toMatchObject({
            code: action === "decline" ? "USER_REJECTED" : "UNAUTHORIZED",
        });
        expect(pay).not.toHaveBeenCalled();
    },
);

it("honors the original relay deadline even when a payment arrived late", async () => {
    vi.useFakeTimers();
    const pay = vi.fn(async () => txid);
    const { connect, handle } = wallet({
        pay,
        approve: async ({ method }) => {
            if (method === "ark_pay") vi.advanceTimersByTime(1500);
            return true;
        },
    });
    const current = await connect();
    const response = await handle(
        {
            method: "ark_pay",
            params: wire(payment),
            grantId: current.info.arkade.grantId,
        },
        Date.now() + 6000,
    );
    expect(response.error?.code).toBe("EXPIRED");
    expect(pay).not.toHaveBeenCalled();
});

it("refuses an invalid genesis id in a balance", async () => {
    const app = await wallet({
        balance: async () => ({
            available: 1,
            settled: 1,
            preconfirmed: 0,
            recoverable: 0,
            assets: [{ assetId: "00".repeat(34), amount: "10" }],
        }),
    }).connect();
    await expect(app.balance()).rejects.toThrow();
});

it("dispatches the reviewed payment once and answers every request for it", async () => {
    vi.useFakeTimers();
    const pay = vi.fn(async () => txid);
    const app = await wallet({ pay }).connect();
    const mutable = { ...payment };
    const pending = app.pay(mutable);
    mutable.amount++;
    const repeated = app.pay(payment);
    await expect(app.pay(mutable)).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(await Promise.all([pending, repeated])).toEqual([txid, txid]);
    expect(pay).toHaveBeenCalledExactlyOnceWith(payment, {
        peer: { origin },
        signal: expect.any(AbortSignal),
        expiresAtMs: Date.now() + 300_000,
    });
});

it("tells a running payment that access ended, but waits for its outcome", async () => {
    let finish!: (outcome: string) => void;
    let signal: AbortSignal | undefined;
    const { connect, revoke } = wallet({
        pay(_, context) {
            signal = context.signal;
            return new Promise((resolve) => (finish = resolve));
        },
    });
    const paid = (await connect()).pay(payment);
    await vi.waitFor(() => expect(signal?.aborted).toBe(false));
    revoke();
    expect(signal?.aborted).toBe(true);
    finish(txid);
    await expect(paid).resolves.toBe(txid);
});

it.each(["USER_REJECTED", "INSUFFICIENT_BALANCE", "PAYMENT_FAILED", "RATE_LIMITED"] as const)(
    "tells the app when a payment was not sent (%s)",
    async (code) => {
        const outcome = { sent: false, code, message: "Stopped before the card" };
        const app = await wallet({ pay: async () => outcome as NotSent }).connect();
        const error = await app.pay(payment).catch((error: unknown) => error);
        const settled = code !== "RATE_LIMITED";
        expect(isSettled(error)).toBe(settled);
        expect(error).toMatchObject(
            settled ? { code, message: outcome.message } : { code: "INTERNAL" },
        );
    },
);

it("settles a payment that no wallet would take, also after the connection has ended", async () => {
    vi.useFakeTimers();
    const expires_at = Math.floor(Date.now() / 1000) + 10;
    const app = await wallet().connect({ ...grant, expires_at });
    const settled = (change: Partial<Payment>) =>
        app.pay({ ...payment, ...change }).then(() => undefined, isSettled);
    const wrong = [{ amount: 0 }, { label: "Glider\u202e" }, { address: "tark1" }, { id: "07" }];
    for (const change of wrong) expect(await settled(change)).toBe(true);
    vi.advanceTimersByTime(10_000);
    expect(await settled(wrong[0])).toBe(true);
    // An earlier request for this one may have been paid.
    expect(await settled({})).toBe(false);
});

it("closes a stalled approval before the request times out and releases the session", async () => {
    vi.useFakeTimers();
    const approve = vi.fn(
        async ({ method }: Approval) => method === "connect" || new Promise<boolean>(() => {}),
    );
    const app = await wallet({ approve }).connect();
    const refused = expect(app.pay(payment)).rejects.toMatchObject({ code: "EXPIRED" });
    const end = Date.now() + 295_000;
    await vi.advanceTimersByTimeAsync(294_999);
    expect(approve).toHaveBeenLastCalledWith(
        expect.objectContaining({ method: "ark_pay", expiresAtMs: end }),
        expect.objectContaining({ aborted: false }),
    );
    await vi.advanceTimersByTimeAsync(1);
    await refused;
    expect((await app.balance()).available).toBe(550);
});

it("answers reads while a prompt is open, but no second prompt", async () => {
    let decide!: (accepted: boolean) => void;
    const { connect, send } = wallet({
        approve: async ({ method }) =>
            method === "connect" || new Promise((resolve) => (decide = resolve)),
    });
    const app = await connect();
    const paid = app.pay(payment);
    await vi.waitFor(() => expect(decide).toBeDefined());
    const reads = await Promise.all([app.balance(), app.balance()]);
    expect(reads.map(({ available }) => available)).toEqual([550, 550]);
    await expect(app.signMessage({ fields: [] })).rejects.toThrow();
    const other = app.pay({ ...payment, id: "08".repeat(16) });
    await expect(other).rejects.toMatchObject({ code: "RATE_LIMITED" });
    await expect(send("connect", named("pass"))).rejects.toMatchObject({ code: "RATE_LIMITED" });
    decide(true);
    await expect(paid).resolves.toBe(txid);
});

it.each(["EXPIRED", "UNAUTHORIZED"])(
    "stops a signer that never answers and releases the session (%s)",
    async (code) => {
        vi.useFakeTimers();
        const signMessage = vi.fn(
            (_digest: Uint8Array, _type: "schnorr", _options?: { signal: AbortSignal }) =>
                new Promise<never>(() => {}),
        );
        const { connect, revoke } = wallet({
            signer: { xOnlyPublicKey: async () => pubKey, signMessage },
        });
        const app = await connect();
        const expiresAtMs = Date.now() + 300_000;
        const refused = expect(app.signMessage({ fields: [move] })).rejects.toMatchObject({ code });
        await vi.advanceTimersByTimeAsync(299_999);
        const context = signMessage.mock.calls[0][2];
        expect(context).toEqual({ signal: expect.any(AbortSignal), expiresAtMs });
        expect(context?.signal.aborted).toBe(false);
        if (code === "EXPIRED") await vi.advanceTimersByTimeAsync(1);
        else revoke();
        await refused;
        expect(context?.signal.aborted).toBe(true);
        if (code === "EXPIRED") await expect(app.pay(payment)).resolves.toBe(txid);
    },
);

it.each([
    [new ConnectError("USER_REJECTED", "Cancelled on the card"), "Cancelled on the card"],
    [new Error("private device details"), "Wallet request failed"],
])("tells the app if the user cancelled on the signer (%s)", async (failure, message) => {
    const signMessage = () => Promise.reject(failure);
    const app = await wallet({
        signer: { xOnlyPublicKey: async () => pubKey, signMessage },
    }).connect();
    await expect(app.signMessage({ fields: [move] })).rejects.toMatchObject({
        code: failure instanceof ConnectError ? failure.code : "INTERNAL",
        message,
    });
});

it("returns a finished signature even if it is late", async () => {
    vi.useFakeTimers();
    const app = await wallet({
        signer: {
            xOnlyPublicKey: async () => pubKey,
            async signMessage(digest, type) {
                // A phone that slept through the deadline runs this before the overdue timer.
                vi.setSystemTime(Date.now() + 301_000);
                return signer.signMessage(digest, type);
            },
        },
    }).connect();
    await expect(app.signMessage({ fields: [move] })).resolves.toHaveProperty("signature");
});

it("refuses message signing before prompting if the signer cannot sign a digest", async () => {
    const approve = vi.fn(async () => true);
    const { connect } = wallet({ approve, signer: { xOnlyPublicKey: async () => pubKey } });
    await expect(connect()).rejects.toThrow("Requested method unavailable");
    expect(approve).not.toHaveBeenCalled();
    await connect({ ...grant, request_methods: ["get_info", "ark_pay"] });
});

it("refuses an unavailable payment method or wrong-network recipient before prompting", async () => {
    const approve = vi.fn(async () => true);
    await expect(wallet({ pay: undefined, approve }).connect()).rejects.toMatchObject({
        code: "RESTRICTED",
    });
    const { connect, send } = wallet({ approve });
    await connect();
    for (const wrong of [
        { address: script.address("ark", serverPubKey).encode() },
        { id: "AB".repeat(16) },
        { id: "ab".repeat(15) },
        { label: "Glider\u202e" },
        { fee: 1 },
    ])
        await expect(send("ark_pay", wire({ ...payment, ...wrong }))).rejects.toMatchObject({
            code: "UNEXPLAINED",
        });
    expect(approve).toHaveBeenCalledOnce();
});

it("reports insufficient balance before dispatch without ending the grant", async () => {
    const pay = vi.fn(async () => txid);
    const app = await wallet({
        pay,
        approve: async (request) => {
            if (request.method === "ark_pay" && request.payment.amount > 550)
                throw new ConnectError("INSUFFICIENT_BALANCE", "Not enough sats");
            return true;
        },
    }).connect();
    await expect(app.pay({ ...payment, amount: 551 })).rejects.toMatchObject({
        code: "INSUFFICIENT_BALANCE",
    });
    expect(pay).not.toHaveBeenCalled();
    await expect(app.pay({ ...payment, amount: 550 })).resolves.toBe(txid);
    expect(pay).toHaveBeenCalledOnce();
});

it.each([
    "failed",
    "missing txid",
    "array txid",
    "USER_REJECTED",
    "RESTRICTED",
    "RATE_LIMITED",
    "INSUFFICIENT_BALANCE",
])(
    "reports an uncertain outcome without retries or leaking provider errors (%s)",
    async (outcome) => {
        const pay = vi.fn(() => {
            if (outcome === "failed") return Promise.reject(new Error("private provider details"));
            if (outcome === "missing txid") return Promise.resolve("");
            // A JS adapter can return a non-string that coerces to a valid-looking receipt.
            if (outcome === "array txid") return Promise.resolve([txid] as unknown as string);
            const error = new ConnectError(outcome, "private provider details");
            if (outcome === "USER_REJECTED") throw error;
            return Promise.reject(error);
        });
        const app = await wallet({ pay }).connect();
        const error = await app.pay(payment).catch((error: unknown) => error);
        expect(error).toMatchObject({ code: "INTERNAL", message: "Wallet request failed" });
        expect(isSettled(error)).toBe(false);
        expect((await app.balance()).available).toBe(550);
        expect(pay).toHaveBeenCalledOnce();
    },
);

it("keeps a confirmed receipt if access ends during execution", async () => {
    const pay = vi.fn(async () => {
        revoke();
        return txid;
    });
    const { connect, revoke } = wallet({ pay });
    const app = await connect();
    await expect(app.pay(payment)).resolves.toBe(txid);
    await expect(app.pay(payment)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(pay).toHaveBeenCalledOnce();
});
