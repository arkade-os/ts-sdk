import { describe, it, expect, vi } from "vitest";
import { base64, hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import {
    arkade,
    asset,
    CSVMultisigTapscript,
    MultisigTapscript,
    SingleKey,
    VtxoScript,
    Extension,
    UnknownPacket,
    Transaction,
    networks,
    getArkPsbtFields,
    PrevArkTxField,
    ConditionWitness,
    PrevTxUnavailableError,
    ServerResponseMismatchError,
    type EmulatorInfo,
    type EmulatorProvider,
} from "../src";
import { getVirtualTxs, mintCoin } from "./helpers/prevArkTx";

function xOnly(): Uint8Array {
    return schnorr.getPublicKey(schnorr.utils.randomSecretKey());
}
function p2tr(prog = xOnly()): Uint8Array {
    return new Uint8Array([0x51, 0x20, ...prog]);
}

const AMOUNT = 10_000n;
const payTo = [
    "DUP",
    "INSPECTOUTPUTSCRIPTPUBKEY",
    1,
    "EQUALVERIFY",
    "$receiver",
    "EQUALVERIFY",
    "INSPECTOUTPUTVALUE",
    "$amount",
    "EQUAL",
] as arkade.AsmToken[];

function claimProgram(): arkade.Program {
    return {
        version: 1,
        params: [
            { name: "receiver", type: "pubkey" },
            { name: "amount", type: "int" },
            { name: "server", type: "pubkey" },
            { name: "h", type: "bytes20" },
        ],
        functions: {
            claim: {
                tapscript: {
                    signers: ["$server"],
                    asm: ["HASH160", "$h", "EQUALVERIFY"],
                    inputs: [{ name: "preimage", type: "bytes" }],
                    witness: ["preimage"],
                },
                arkadeScript: { asm: payTo, witness: [0] },
            },
        },
    };
}

/** A funding coin from a throwaway multisig leaf (taker's own input). */
function fundingCoin(value: number) {
    const vs = new VtxoScript([MultisigTapscript.encode({ pubkeys: [xOnly(), xOnly()] }).script]);
    return {
        ...mintCoin(value),
        tapLeafScript: vs.leaves[0],
        tapTree: vs.encode(),
    };
}

function withSig(tx: Transaction, key: Uint8Array): Transaction {
    tx.updateInput(0, {
        tapScriptSig: [[{ pubKey: key, leafHash: new Uint8Array(32) }, new Uint8Array(64).fill(1)]],
    });
    return tx;
}

/** An arkd without one-shot support: rebuilds each checkpoint and signs only its own share. */
const preOneShotArkd =
    (server: Uint8Array) =>
    (cps: string[]): string[] =>
        cps.map((c) => {
            const tx = Transaction.fromPSBT(base64.decode(c));
            tx.updateInput(0, { tapScriptSig: undefined }, true);
            return base64.encode(withSig(tx, server).toPSBT());
        });

function mockIdentity(key = xOnly()) {
    const sign = vi.fn(async (tx: Transaction, _idx?: number[]) => withSig(tx, key));
    const identity = {
        xOnlyPublicKey: async () => key,
        sign,
    } as any;
    return { identity, sign, key };
}

/** A valid PSBT that is not any of the submitted checkpoints. */
function foreignCheckpoint(): string {
    const tx = new Transaction();
    tx.addInput({
        txid: new Uint8Array(32).fill(0x11),
        index: 0,
        witnessUtxo: { script: p2tr(), amount: 1000n },
    });
    tx.addOutput({ script: p2tr(), amount: 900n });
    return base64.encode(tx.toPSBT());
}

function providers(
    server: Uint8Array,
    emulatorKey: Uint8Array,
    coins: { txid: string; vout: number; value: number }[],
    /** Rewrites what arkd answers `submitTx` with (default: echo). */
    checkpointResponse: (cps: string[]) => string[] = (cps) => cps,
) {
    const checkpointTapscript = hex.encode(
        CSVMultisigTapscript.encode({ timelock: { type: "blocks", value: 10n }, pubkeys: [server] })
            .script,
    );
    const captured: { arkTx?: string; cps?: string[]; via?: "emulator" | "ark" } = {};
    const arkProvider = {
        async getInfo() {
            return { signerPubkey: "02" + hex.encode(server), checkpointTapscript } as any;
        },
        submitTx: vi.fn(async (arkTx: string, cps: string[]) => {
            captured.arkTx = arkTx;
            captured.cps = cps;
            captured.via = "ark";
            return {
                arkTxid: Transaction.fromPSBT(base64.decode(arkTx)).id,
                finalArkTx: arkTx,
                signedCheckpointTxs: checkpointResponse(cps),
            };
        }),
        finalizeTx: vi.fn(async () => {}),
    };
    const indexer = {
        async getVtxos() {
            return { vtxos: coins.map((c) => ({ ...c }) as any) };
        },
        getVirtualTxs: vi.fn(getVirtualTxs),
    };
    const emulator: EmulatorProvider = {
        async getInfo(): Promise<EmulatorInfo> {
            return { signerPubkey: hex.encode(emulatorKey) };
        },
        submitTx: vi.fn(async (arkTx: string, cps: string[]) => {
            captured.arkTx = arkTx;
            captured.cps = cps;
            captured.via = "emulator";
            return { signedArkTx: arkTx, signedCheckpointTxs: cps };
        }),
        async submitIntent() {
            throw new Error("x");
        },
        async submitFinalization() {
            throw new Error("x");
        },
        async submitOnchainTx() {
            throw new Error("x");
        },
    } as any;
    return { arkProvider, indexer, emulator, captured };
}

describe("ArkadeContract — extended features", () => {
    const server = xOnly();
    const emulatorKey = xOnly();
    // Not one of the operator's keys, so contracts built on it go through the emulator.
    const emulatorPubkey = "02" + hex.encode(emulatorKey);
    const receiver = xOnly();
    const COIN = mintCoin(10_000);

    it("resolves the 'user' signer from the client identity", async () => {
        const { identity, key } = mockIdentity();
        const { arkProvider, indexer, emulator } = providers(server, emulatorKey, [COIN]);
        const ark = await arkade.Arkade.connect({
            arkade: arkProvider,
            emulator,
            emulatorPubkey,
            indexer,
            identity,
            network: networks.regtest,
        });
        // A pure-tapscript path that requires the user's key.
        const c = ark.contract({
            version: 1,
            params: [
                { name: "server", type: "pubkey" },
                { name: "user", type: "pubkey" },
            ],
            functions: {
                move: {
                    tapscript: {
                        signers: ["$user", "$server"],
                        csv: { type: "blocks", value: 20n },
                    },
                },
            },
        });
        const raw = new VtxoScript([
            CSVMultisigTapscript.encode({
                timelock: { type: "blocks", value: 20n },
                pubkeys: [key, server],
            }).script,
        ]);
        expect(c.address).toBe(raw.address(networks.regtest.hrp, server).encode());
    });

    it("`.fund()` adds taker inputs and signs them (emulator path)", async () => {
        const { identity, sign } = mockIdentity();
        const { arkProvider, indexer, emulator, captured } = providers(server, emulatorKey, [COIN]);
        const ark = await arkade.Arkade.connect({
            arkade: arkProvider,
            emulator,
            emulatorPubkey,
            indexer,
            identity,
            network: networks.regtest,
        });
        const c = ark.contract(claimProgram(), {
            receiver,
            amount: AMOUNT,
            h: new Uint8Array(20),
        });

        await c.functions
            .claim({ tapscript: [new Uint8Array(32).fill(0x42)] })
            .from(COIN)
            .fund([fundingCoin(60_000)])
            .to(p2tr(receiver), AMOUNT)
            .change(p2tr()) // surplus from the funded input
            .send();

        const tx = Transaction.fromPSBT(base64.decode(captured.arkTx!));
        expect(tx.inputsLength).toBe(2); // contract coin + 1 funding input
        // funding input (index 1) signed by the identity
        expect(
            sign.mock.calls.some((c2) => Array.isArray(c2[1]) && (c2[1] as number[]).includes(1)),
        ).toBe(true);
    });

    it("`.from([...])` spends several coins, each with its own fields and emulator entry", async () => {
        const COIN2 = mintCoin(10_000);
        const { arkProvider, indexer, emulator } = providers(server, emulatorKey, [COIN, COIN2]);
        const ark = await arkade.Arkade.connect({
            arkade: arkProvider,
            emulator,
            emulatorPubkey,
            indexer,
            network: networks.regtest,
        });
        const c = ark.contract(claimProgram(), {
            receiver,
            amount: AMOUNT,
            h: new Uint8Array(20),
        });

        const preimage = new Uint8Array(32).fill(0x42);
        const sourceTx = new Uint8Array(64).fill(7);

        const { arkTx, checkpoints } = await c.functions
            .claim({ tapscript: [preimage] })
            .from([COIN, { ...COIN2, sourceTx }])
            .to(p2tr(receiver), AMOUNT)
            .change(p2tr())
            .build();

        expect(arkTx.inputsLength).toBe(2);
        expect(checkpoints).toHaveLength(2);
        for (const i of [0, 1]) {
            expect(getArkPsbtFields(arkTx, i, ConditionWitness)).toEqual([[preimage]]);
            expect(getArkPsbtFields(checkpoints[i], 0, ConditionWitness)).toEqual([[preimage]]);
            expect(getArkPsbtFields(arkTx, i, PrevArkTxField)).toHaveLength(1);
        }
        // Coin 1's own sourceTx wins; coin 0's is resolved from the indexer.
        expect(getArkPsbtFields(arkTx, 1, PrevArkTxField)[0]).toEqual(sourceTx);
        const ext = Array.from({ length: arkTx.outputsLength }, (_, i) => arkTx.getOutput(i))
            .filter((o) => o.script && Extension.isExtension(o.script))
            .map((o) => Extension.fromBytes(o.script!))[0];
        expect(ext.getEmulatorPacket()!.entries.map((e) => e.vin)).toEqual([0, 1]);
    });

    it("`.from(coin, other.unlock.fn())` spends each coin through its own function", async () => {
        const { identity, sign } = mockIdentity();
        const COIN2 = mintCoin(5_000);
        const { arkProvider, indexer, emulator, captured } = providers(server, emulatorKey, [
            COIN,
            COIN2,
        ]);
        const ark = await arkade.Arkade.connect({
            arkade: arkProvider,
            emulator,
            emulatorPubkey,
            indexer,
            identity,
            network: networks.regtest,
        });
        const htlc = ark.contract(claimProgram(), {
            receiver,
            amount: AMOUNT,
            h: new Uint8Array(20),
        });
        // A second contract whose covenant leaf also needs the user's signature.
        const vault = ark.contract(
            {
                version: 1,
                params: [
                    { name: "receiver", type: "pubkey" },
                    { name: "amount", type: "int" },
                    { name: "server", type: "pubkey" },
                    { name: "user", type: "pubkey" },
                ],
                functions: {
                    spend: {
                        tapscript: { signers: ["$user", "$server"] },
                        arkadeScript: { asm: payTo, witness: [1] },
                    },
                },
            },
            { receiver, amount: 5_000n },
        );

        await htlc.functions
            .claim({ tapscript: [new Uint8Array(32).fill(0x42)] })
            .from(COIN)
            .from(COIN2, vault.unlock.spend())
            .to([
                { script: p2tr(receiver), amount: AMOUNT },
                { script: p2tr(receiver), amount: 5_000n },
            ])
            .send();

        const tx = Transaction.fromPSBT(base64.decode(captured.arkTx!));
        const leaf = (i: number) => hex.encode(tx.getInput(i).tapLeafScript![0][1]);
        expect(leaf(0)).toBe(hex.encode(htlc.vtxoScript.functionByName("claim")!.tapLeafScript[1]));
        expect(leaf(1)).toBe(
            hex.encode(vault.vtxoScript.functionByName("spend")!.tapLeafScript[1]),
        );
        const ext = Extension.fromBytes(tx.getOutput(2).script!);
        expect(ext.getEmulatorPacket()!.entries.map((e) => [e.vin, hex.encode(e.script)])).toEqual([
            [0, hex.encode(htlc.vtxoScript.functionByName("claim")!.arkadeScript!)],
            [1, hex.encode(vault.vtxoScript.functionByName("spend")!.arkadeScript!)],
        ]);
        // Only the htlc leaf carries a condition witness; only the vault leaf needs the user.
        expect(getArkPsbtFields(tx, 0, ConditionWitness)).toHaveLength(1);
        expect(getArkPsbtFields(tx, 1, ConditionWitness)).toHaveLength(0);
        expect(sign.mock.calls[0][1]).toEqual([1]);
    });

    it("`ark.transaction()` takes every input's function from `.from()`", async () => {
        const COIN2 = mintCoin(5_000);
        const { arkProvider, indexer, emulator, captured } = providers(server, emulatorKey, [
            COIN,
            COIN2,
        ]);
        const ark = await arkade.Arkade.connect({
            arkade: arkProvider,
            emulator,
            emulatorPubkey,
            indexer,
            network: networks.regtest,
        });
        const args = { receiver, amount: AMOUNT, h: new Uint8Array(20) };
        const a = ark.contract(claimProgram(), args);
        const b = ark.contract(claimProgram(), { ...args, amount: 5_000n });
        const preimage = new Uint8Array(32).fill(0x42);

        // With no function of its own, every `.from()` names one, and there is nothing to select.
        expect(() => ark.transaction().from(COIN)).toThrow(/name the function to spend through/);
        await expect(ark.transaction().to(p2tr(receiver), AMOUNT).build()).rejects.toThrow(
            /add coins with \.from/,
        );

        await ark
            .transaction()
            .from(COIN, a.unlock.claim({ tapscript: [preimage] }))
            .from(COIN2, b.unlock.claim({ tapscript: [preimage] }))
            .to([
                { script: p2tr(receiver), amount: AMOUNT },
                { script: p2tr(receiver), amount: 5_000n },
            ])
            .send();

        const tx = Transaction.fromPSBT(base64.decode(captured.arkTx!));
        const ext = Extension.fromBytes(tx.getOutput(2).script!);
        const covenant = (c: arkade.ArkadeContract) =>
            hex.encode(c.vtxoScript.functionByName("claim")!.arkadeScript!);
        expect(ext.getEmulatorPacket()!.entries.map((e) => [e.vin, hex.encode(e.script)])).toEqual([
            [0, covenant(a)],
            [1, covenant(b)],
        ]);
    });

    it("`.from()` refuses no coins, a repeated, swept or expired coin, a coin of another contract, and another client's contract", async () => {
        const { arkProvider, indexer, emulator } = providers(server, emulatorKey, [COIN]);
        const connect = () =>
            arkade.Arkade.connect({
                arkade: arkProvider,
                emulator,
                emulatorPubkey,
                indexer,
                network: networks.regtest,
            });
        const args = { receiver, amount: AMOUNT, h: new Uint8Array(20) };
        const ark = await connect();
        const c = ark.contract(claimProgram(), args);
        const other = (await connect()).contract(claimProgram(), args);
        const claim = () => c.functions.claim({ tapscript: [new Uint8Array(32).fill(0x42)] });

        expect(() => claim().from([])).toThrow(/no coins/);
        expect(() => claim().from(COIN).from([COIN])).toThrow(/already an input/);
        expect(() => claim().from({ ...COIN, isSwept: true })).toThrow(/was swept/);
        expect(() => claim().from({ ...COIN, expiresAt: new Date(Date.now() - 1_000) })).toThrow(
            /has expired/,
        );
        // A coin restored from JSON carries its expiry as a string.
        const stored = { ...COIN, expiresAt: new Date(Date.now() - 1_000).toISOString() };
        expect(() => claim().from(stored as unknown as arkade.Utxo)).toThrow(/has expired/);
        // A coin is expired from the exact moment of its expiresAt.
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
            vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
            expect(() => claim().from({ ...COIN, expiresAt: new Date() })).toThrow(/has expired/);
            expect(() =>
                claim().from({ ...COIN, expiresAt: new Date(Date.now() + 1) }),
            ).not.toThrow();
        } finally {
            vi.useRealTimers();
        }
        // Not expired yet, or no expiry at all (an onchain coin): both are accepted.
        expect(() =>
            claim().from({ ...COIN, expiresAt: new Date(Date.now() + 60_000) }),
        ).not.toThrow();
        expect(() => claim().from(COIN)).not.toThrow();
        expect(() => claim().from({ ...COIN, script: hex.encode(p2tr()) })).toThrow(
            /not locked by the contract of claim/,
        );
        expect(() =>
            claim().from(COIN, other.unlock.claim({ tapscript: [new Uint8Array(32).fill(0x42)] })),
        ).toThrow(/another Arkade client/);
    });

    it("rejects an emulator reply carrying another ark tx", async () => {
        const { arkProvider, indexer, emulator } = providers(server, emulatorKey, [COIN]);
        vi.mocked(emulator.submitTx).mockResolvedValueOnce({
            signedArkTx: foreignCheckpoint(),
            signedCheckpointTxs: [],
        });
        const ark = await arkade.Arkade.connect({
            arkade: arkProvider,
            emulator,
            emulatorPubkey,
            indexer,
            network: networks.regtest,
        });
        const c = ark.contract(claimProgram(), {
            receiver,
            amount: AMOUNT,
            h: new Uint8Array(20),
        });

        await expect(
            c.functions
                .claim({ tapscript: [new Uint8Array(32).fill(0x42)] })
                .from(COIN)
                .to(p2tr(receiver), AMOUNT)
                .send(),
        ).rejects.toBeInstanceOf(ServerResponseMismatchError);
    });

    it("resolves a PrevArkTx field for every input of a covenant spend", async () => {
        const { arkProvider, indexer, emulator } = providers(server, emulatorKey, [COIN]);
        const ark = await arkade.Arkade.connect({
            arkade: arkProvider,
            emulator,
            emulatorPubkey,
            indexer,
            network: networks.regtest,
        });
        const c = ark.contract(claimProgram(), {
            receiver,
            amount: AMOUNT,
            h: new Uint8Array(20),
        });
        const funding = fundingCoin(60_000);

        const { arkTx, checkpoints } = await c.functions
            .claim({ tapscript: [new Uint8Array(32).fill(0x42)] })
            .from(COIN)
            .fund([funding])
            .to(p2tr(receiver), AMOUNT)
            .change(p2tr())
            .build();

        // Ark tx input i spends checkpoint i, which spends the coin — so the tx
        // carried by input i must hash to that coin's txid, not the checkpoint's.
        for (const [i, coin] of [COIN, funding].entries()) {
            const fields = getArkPsbtFields(arkTx, i, PrevArkTxField);
            expect(fields).toHaveLength(1);
            expect(Transaction.fromRaw(fields[0]).id).toBe(coin.txid);
        }

        // The indirection above only holds while checkpoint i spends coin i and
        // ark input i spends that checkpoint's vout 0. Guard the shape.
        for (const [i, coin] of [COIN, funding].entries()) {
            expect(checkpoints[i].inputsLength).toBe(1);
            expect(hex.encode(checkpoints[i].getInput(0).txid!)).toBe(coin.txid);
            expect(checkpoints[i].outputsLength).toBe(2); // vtxo + P2A anchor
            expect(hex.encode(arkTx.getInput(i).txid!)).toBe(checkpoints[i].id);
            expect(arkTx.getInput(i).index).toBe(0);
        }
    });

    it("coin.sourceTx overrides the resolved PrevArkTx on the contract input", async () => {
        const { arkProvider, indexer, emulator, captured } = providers(server, emulatorKey, [COIN]);
        const ark = await arkade.Arkade.connect({
            arkade: arkProvider,
            emulator,
            emulatorPubkey,
            indexer,
            network: networks.regtest,
        });
        const c = ark.contract(claimProgram(), {
            receiver,
            amount: AMOUNT,
            h: new Uint8Array(20),
        });
        const sourceTx = new Uint8Array(64).fill(7);

        await c.functions
            .claim({ tapscript: [new Uint8Array(32).fill(0x42)] })
            .from({ ...COIN, sourceTx })
            .to(p2tr(receiver), AMOUNT)
            .send();

        // Exactly one field, the caller's — the emulator rejects an input
        // carrying two.
        const fields = getArkPsbtFields(
            Transaction.fromPSBT(base64.decode(captured.arkTx!)),
            0,
            PrevArkTxField,
        );
        expect(fields).toHaveLength(1);
        expect(hex.encode(fields[0])).toBe(hex.encode(sourceTx));
    });

    it("refuses a covenant spend with no indexer to resolve prevout txs", async () => {
        const { arkProvider, emulator } = providers(server, emulatorKey, [COIN]);
        const ark = await arkade.Arkade.connect({
            arkade: arkProvider,
            emulator,
            emulatorPubkey,
            network: networks.regtest,
        });
        const c = ark.contract(claimProgram(), {
            receiver,
            amount: AMOUNT,
            h: new Uint8Array(20),
        });

        await expect(
            c.functions
                .claim({ tapscript: [new Uint8Array(32).fill(0x42)] })
                .from(COIN)
                .to(p2tr(receiver), AMOUNT)
                .send(),
        ).rejects.toBeInstanceOf(PrevTxUnavailableError);
    });

    it("selects the smallest spendable contract coin covering the outputs", async () => {
        const small = mintCoin(5_000);
        const swept = { ...mintCoin(12_000), isSwept: true };
        const expired = { ...mintCoin(11_000), expiresAt: new Date(Date.now() - 1_000) };
        const big = mintCoin(20_000); // no expiry fields: never skipped for expiry
        const assetId = asset.AssetId.create(hex.encode(new Uint8Array(32).fill(3)), 0);
        const withAsset = {
            ...mintCoin(15_000),
            assets: [{ assetId: assetId.toString(), amount: 330n }],
        };
        const { arkProvider, indexer, emulator, captured } = providers(server, emulatorKey, [
            small,
            swept,
            expired,
            withAsset,
            big,
        ]);
        const ark = await arkade.Arkade.connect({
            arkade: arkProvider,
            emulator,
            emulatorPubkey,
            indexer,
            network: networks.regtest,
        });
        const c = ark.contract(claimProgram(), {
            receiver,
            amount: AMOUNT,
            h: new Uint8Array(20),
        });

        // outputs require 10_000 → must pick `big` (5_000 can't cover, 11_000 expired, 12_000 swept,
        // 15_000 carries assets the spend doesn't route)
        await c.functions
            .claim({ tapscript: [new Uint8Array(32).fill(0x42)] })
            .to(p2tr(receiver), AMOUNT)
            .change(p2tr()) // surplus from the 20_000 coin
            .send();
        // the checkpoint spends the selected VTXO directly → its input is the coin
        const cp0 = Transaction.fromPSBT(base64.decode(captured.cps![0]));
        expect(hex.encode(cp0.getInput(0).txid!)).toBe(big.txid);
    });

    it("routes pure-tapscript paths to arkd (not the emulator)", async () => {
        const { identity } = mockIdentity();
        const { arkProvider, indexer, emulator, captured } = providers(server, emulatorKey, [COIN]);
        const ark = await arkade.Arkade.connect({
            arkade: arkProvider,
            emulator,
            emulatorPubkey,
            indexer,
            identity,
            network: networks.regtest,
        });
        const c = ark.contract({
            version: 1,
            params: [
                { name: "server", type: "pubkey" },
                { name: "user", type: "pubkey" },
            ],
            functions: {
                cooperative: {
                    tapscript: {
                        signers: ["$user", "$server"],
                    },
                },
            },
        });
        await c.functions.cooperative().from(COIN).to(p2tr(receiver), AMOUNT).send();
        expect(captured.via).toBe("ark");
        expect(arkProvider.submitTx).toHaveBeenCalled();
        expect(arkProvider.finalizeTx).not.toHaveBeenCalled();
        expect(emulator.submitTx).not.toHaveBeenCalled();
        // Prevout resolution is emulator-only: arkd-direct spends must keep the
        // bytes they had before v0.0.7 support landed.
        const arkd = Transaction.fromPSBT(base64.decode(captured.arkTx!));
        expect(getArkPsbtFields(arkd, 0, PrevArkTxField)).toHaveLength(0);
        expect(indexer.getVirtualTxs).not.toHaveBeenCalled();
    });

    it("keeps the arkd path two-step with oneShotSubmit: false", async () => {
        const { identity } = mockIdentity();
        const { arkProvider, indexer, captured } = providers(server, emulatorKey, [COIN]);
        const ark = await arkade.Arkade.connect({
            arkade: arkProvider,
            indexer,
            identity,
            network: networks.regtest,
            oneShotSubmit: false,
        });
        const c = ark.contract({
            version: 1,
            params: [
                { name: "server", type: "pubkey" },
                { name: "user", type: "pubkey" },
            ],
            functions: {
                cooperative: {
                    tapscript: {
                        signers: ["$user", "$server"],
                    },
                },
            },
        });
        await c.functions.cooperative().from(COIN).to(p2tr(receiver), AMOUNT).send();

        const submitted = Transaction.fromPSBT(base64.decode(captured.cps![0]));
        expect(submitted.getInput(0).tapScriptSig ?? []).toHaveLength(0);
        expect(arkProvider.finalizeTx).toHaveBeenCalledTimes(1);
    });

    // A pure-tapscript spend with one funded input: two checkpoints, so the
    // server's response order can differ from the submission order.
    async function sendTwoCheckpointSpend(
        checkpointResponse?: (cps: string[]) => string[],
    ): Promise<{ arkProvider: ReturnType<typeof providers>["arkProvider"]; send: Promise<void> }> {
        const { identity } = mockIdentity();
        const { arkProvider, indexer, emulator } = providers(
            server,
            emulatorKey,
            [COIN],
            checkpointResponse,
        );
        const ark = await arkade.Arkade.connect({
            arkade: arkProvider,
            emulator,
            emulatorPubkey,
            indexer,
            identity,
            network: networks.regtest,
        });
        const c = ark.contract({
            version: 1,
            params: [
                { name: "server", type: "pubkey" },
                { name: "user", type: "pubkey" },
            ],
            functions: {
                cooperative: {
                    tapscript: {
                        signers: ["$user", "$server"],
                    },
                },
            },
        });
        const send = c.functions
            .cooperative()
            .from(COIN)
            .fund([fundingCoin(60_000)])
            .to(p2tr(receiver), AMOUNT)
            .change(p2tr())
            .send()
            .then(() => undefined);
        return { arkProvider, send };
    }

    it("arkd path finalizes reordered server checkpoints in the server's order", async () => {
        const { arkProvider, send } = await sendTwoCheckpointSpend((cps) =>
            preOneShotArkd(server)(cps).reverse(),
        );
        await send;

        const txids = (cps: string[]) => cps.map((c) => Transaction.fromPSBT(base64.decode(c)).id);
        const submitted = txids((arkProvider.submitTx.mock.calls[0] as unknown[])[1] as string[]);
        expect(txids((arkProvider.finalizeTx.mock.calls[0] as unknown[])[1] as string[])).toEqual(
            [...submitted].reverse(),
        );
    });

    it("arkd path rejects a checkpoint it did not submit", async () => {
        const unsubmitted = foreignCheckpoint();
        const { arkProvider, send } = await sendTwoCheckpointSpend((cps) => [unsubmitted, cps[1]]);

        await expect(send).rejects.toThrow(/does not match any submitted checkpoint/);
        expect(arkProvider.finalizeTx).not.toHaveBeenCalled();
    });

    it("rejects Arkade opcodes inside a tapscript segment", async () => {
        const { arkProvider, indexer, emulator } = providers(server, emulatorKey, [COIN]);
        const ark = await arkade.Arkade.connect({
            arkade: arkProvider,
            emulator,
            emulatorPubkey,
            indexer,
            network: networks.regtest,
        });
        expect(() =>
            ark.contract(
                {
                    version: 1,
                    params: [
                        { name: "server", type: "pubkey" },
                        { name: "amount", type: "int" },
                    ],
                    functions: {
                        bad: {
                            tapscript: {
                                signers: ["$server"],
                                asm: ["INSPECTOUTPUTVALUE", "$amount", "EQUAL"],
                            },
                        },
                    },
                },
                { amount: AMOUNT },
            ),
        ).toThrow(/arkade opcode/i);
    });

    it("rejects conflicting timelocks (csv + cltv)", async () => {
        const { arkProvider, indexer, emulator } = providers(server, emulatorKey, [COIN]);
        const ark = await arkade.Arkade.connect({
            arkade: arkProvider,
            emulator,
            emulatorPubkey,
            indexer,
            network: networks.regtest,
        });
        expect(() =>
            ark.contract(
                {
                    version: 1,
                    params: [{ name: "server", type: "pubkey" }],
                    functions: {
                        bad: {
                            tapscript: {
                                signers: ["$server"],
                                csv: { type: "blocks", value: 1n },
                                cltv: 5n,
                            },
                        },
                    },
                },
                {},
            ),
        ).toThrow(/csv.*cltv|cltv.*csv|conflict/i);
    });

    it("parseProgram converts Program JSON (0x bytes) into a Program", async () => {
        const { arkProvider, indexer, emulator } = providers(server, emulatorKey, [COIN]);
        const ark = await arkade.Arkade.connect({
            arkade: arkProvider,
            emulator,
            emulatorPubkey,
            indexer,
            network: networks.regtest,
        });
        const artifact = {
            params: [
                { name: "receiver", type: "pubkey" },
                { name: "amount", type: "int" },
                { name: "server", type: "pubkey" },
                { name: "h", type: "bytes20" },
            ],
            functions: {
                claim: {
                    tapscript: {
                        signers: ["$server"],
                        asm: ["HASH160", "$h", "EQUALVERIFY"],
                        inputs: [{ name: "preimage", type: "bytes" }],
                        witness: ["preimage"],
                    },
                    arkadeScript: {
                        asm: [
                            "DUP",
                            "INSPECTOUTPUTSCRIPTPUBKEY",
                            1,
                            "EQUALVERIFY",
                            "$receiver",
                            "EQUALVERIFY",
                            "INSPECTOUTPUTVALUE",
                            "$amount",
                            "EQUAL",
                        ],
                        witness: [0],
                    },
                },
            },
        } as const;
        const program = arkade.parseProgram(artifact);
        const fromArtifact = ark.contract(program, {
            receiver,
            amount: AMOUNT,
            h: new Uint8Array(20),
        });
        const fromObject = ark.contract(claimProgram(), {
            receiver,
            amount: AMOUNT,
            h: new Uint8Array(20),
        });
        expect(fromArtifact.address).toBe(fromObject.address);
    });

    it("covenant path: real user signature lands on BOTH the ark-tx input and its checkpoint (fix #1)", async () => {
        // Use a real signer (not a no-op mock) so we verify the actual surface:
        // the collaborative closure governs both the ark-tx input and the
        // checkpoint input, so the user must sign both.
        const identity = SingleKey.fromHex(hex.encode(new Uint8Array(32).fill(0x11)));
        const userKey = await identity.xOnlyPublicKey();
        const { arkProvider, indexer, emulator, captured } = providers(server, emulatorKey, [COIN]);
        const ark = await arkade.Arkade.connect({
            arkade: arkProvider,
            emulator,
            emulatorPubkey,
            indexer,
            identity,
            network: networks.regtest,
        });
        const prog: arkade.Program = {
            version: 1,
            params: [
                { name: "receiver", type: "pubkey" },
                { name: "amount", type: "int" },
                { name: "server", type: "pubkey" },
                { name: "user", type: "pubkey" },
            ],
            functions: {
                spend: {
                    tapscript: { signers: ["$user", "$server"] },
                    arkadeScript: { asm: payTo, witness: [0] },
                },
            },
        };
        const c = ark.contract(prog, { receiver, amount: AMOUNT });
        await c.functions.spend().from(COIN).to(p2tr(receiver), AMOUNT).send();

        const hasUserSig = (tx: Transaction) =>
            (tx.getInput(0).tapScriptSig ?? []).some(
                ([d]) => hex.encode(d.pubKey) === hex.encode(userKey),
            );

        const arkTx = Transaction.fromPSBT(base64.decode(captured.arkTx!));
        const cp0 = Transaction.fromPSBT(base64.decode(captured.cps![0]));
        expect(hasUserSig(arkTx)).toBe(true); // ark-tx input 0
        expect(hasUserSig(cp0)).toBe(true); // checkpoint 0 input 0
    });

    it("sends contracts on the operator's own key to the operator, bypassing a configured emulator", async () => {
        const identity = SingleKey.fromHex(hex.encode(new Uint8Array(32).fill(0x11)));
        const { arkProvider, indexer, emulator, captured } = providers(server, emulatorKey, [COIN]);
        const ark = await arkade.Arkade.connect({
            arkade: arkProvider,
            emulator,
            indexer,
            identity,
            network: networks.regtest,
        });

        const c = ark.contract(claimProgram(), {
            receiver,
            amount: AMOUNT,
            h: new Uint8Array(20),
        });
        await c.functions
            .claim({ tapscript: [new Uint8Array(32).fill(0x42)] })
            .from(COIN)
            .to(p2tr(receiver), AMOUNT)
            .send();
        expect(captured.via).toBe("ark");
        expect(emulator.submitTx).not.toHaveBeenCalled();
    });

    it("refuses one transaction mixing inputs that need the emulator with inputs the operator cosigns", async () => {
        const COIN2 = mintCoin(10_000);
        const { arkProvider, indexer, emulator } = providers(server, emulatorKey, [COIN, COIN2]);
        const ark = await arkade.Arkade.connect({
            arkade: arkProvider,
            emulator,
            emulatorPubkey,
            indexer,
            network: networks.regtest,
        });
        const viaEmulator = ark.contract(claimProgram(), {
            receiver,
            amount: AMOUNT,
            h: new Uint8Array(20),
        });
        const viaOperator = new arkade.ArkadeContract(ark, claimProgram(), viaEmulator.args, {
            operatorKey: server,
            emulatorKey: server,
        });
        const preimage = new Uint8Array(32).fill(0x42);

        await expect(
            ark
                .transaction()
                .from(COIN, viaEmulator.unlock.claim({ tapscript: [preimage] }))
                .from(COIN2, viaOperator.unlock.claim({ tapscript: [preimage] }))
                .to(p2tr(receiver), AMOUNT)
                .change(p2tr())
                .send(),
        ).rejects.toThrow(
            "inputs that need the emulator and inputs the operator cosigns itself cannot share a transaction",
        );
        expect(emulator.submitTx).not.toHaveBeenCalled();
    });

    it("arkd path signs once per tx, no checkpoint double-signing (fix #2/#3)", async () => {
        const { identity, sign } = mockIdentity();
        const { arkProvider, indexer, emulator } = providers(
            server,
            emulatorKey,
            [COIN],
            preOneShotArkd(server),
        );
        const ark = await arkade.Arkade.connect({
            arkade: arkProvider,
            emulator,
            emulatorPubkey,
            indexer,
            identity,
            network: networks.regtest,
        });
        const c = ark.contract({
            version: 1,
            params: [
                { name: "server", type: "pubkey" },
                { name: "user", type: "pubkey" },
            ],
            functions: {
                cooperative: {
                    tapscript: {
                        signers: ["$user", "$server"],
                    },
                },
            },
        });
        await c.functions.cooperative().from(COIN).to(p2tr(receiver), AMOUNT).send();
        // sign(arkTx) + sign(own checkpoint) before submit; the fallback merges, never re-signs.
        expect(sign.mock.calls.length).toBe(2);
        expect(arkProvider.finalizeTx).toHaveBeenCalled();
    });

    it("refuses an operator-only function with no Arkade Script, before signing", async () => {
        const { identity, sign } = mockIdentity();
        const COIN2 = mintCoin(5_000);
        const { arkProvider, indexer, emulator } = providers(server, emulatorKey, [COIN, COIN2]);
        const ark = await arkade.Arkade.connect({
            arkade: arkProvider,
            emulator,
            emulatorPubkey,
            indexer,
            identity,
            network: networks.regtest,
        });
        const c = ark.contract(
            {
                version: 1,
                params: [
                    { name: "server", type: "pubkey" },
                    { name: "user", type: "pubkey" },
                ],
                functions: {
                    cooperative: { tapscript: { signers: ["$user", "$server"] } },
                    serverOnly: { tapscript: { signers: ["$server"] } },
                },
            },
            {},
        );
        const htlc = ark.contract(claimProgram(), {
            receiver,
            amount: AMOUNT,
            h: new Uint8Array(20),
        });
        const refused = /serverOnly: a function with no Arkade Script needs the user's signature/;

        // Next to a user-signed leaf (arkd path) and next to a covenant (emulator path).
        await expect(
            c.functions
                .cooperative()
                .from(COIN)
                .from(COIN2, c.unlock.serverOnly())
                .to(p2tr(receiver), 15_000n)
                .send(),
        ).rejects.toThrow(refused);
        await expect(
            htlc.functions
                .claim({ tapscript: [new Uint8Array(32).fill(0x42)] })
                .from(COIN)
                .from(COIN2, c.unlock.serverOnly())
                .to(p2tr(receiver), 15_000n)
                .send(),
        ).rejects.toThrow(refused);
        expect(sign).not.toHaveBeenCalled();
        expect(arkProvider.submitTx).not.toHaveBeenCalled();
        expect(emulator.submitTx).not.toHaveBeenCalled();
    });

    it("requires a change output for surplus, and appends it when set (fix #4)", async () => {
        const { arkProvider, indexer, emulator, captured } = providers(server, emulatorKey, [COIN]);
        const ark = await arkade.Arkade.connect({
            arkade: arkProvider,
            emulator,
            emulatorPubkey,
            indexer,
            network: networks.regtest,
        });
        const c = ark.contract(claimProgram(), {
            receiver,
            amount: AMOUNT,
            h: new Uint8Array(20),
        });
        const bigCoin = mintCoin(25_000);
        const preimage = new Uint8Array(32).fill(0x42);

        // surplus (25_000 in, 10_000 out) with no change → throws
        await expect(
            c.functions
                .claim({ tapscript: [preimage] })
                .from(bigCoin)
                .to(p2tr(receiver), AMOUNT)
                .send(),
        ).rejects.toThrow(/surplus/i);

        // with change → succeeds, surplus routed to the change script
        const changeScript = p2tr();
        await c.functions
            .claim({ tapscript: [preimage] })
            .from(bigCoin)
            .change(changeScript)
            .to(p2tr(receiver), AMOUNT)
            .send();
        const tx = Transaction.fromPSBT(base64.decode(captured.arkTx!));
        let found = false;
        for (let i = 0; i < tx.outputsLength; i++) {
            const o = tx.getOutput(i);
            if (
                o?.amount === 15_000n &&
                o.script &&
                hex.encode(o.script) === hex.encode(changeScript)
            ) {
                found = true;
            }
        }
        expect(found).toBe(true);
    });

    it("attaches an asset group alongside the emulator packet, and requires one for an asset coin", async () => {
        const { arkProvider, indexer, emulator, captured } = providers(server, emulatorKey, [COIN]);
        const ark = await arkade.Arkade.connect({
            arkade: arkProvider,
            emulator,
            emulatorPubkey,
            indexer,
            network: networks.regtest,
        });
        const c = ark.contract(claimProgram(), {
            receiver,
            amount: AMOUNT,
            h: new Uint8Array(20),
        });

        const assetId = asset.AssetId.create(hex.encode(new Uint8Array(32).fill(3)), 0);
        const assetCoin = { ...COIN, assets: [{ assetId: assetId.toString(), amount: 330n }] };

        // arkd refuses an input whose assets the spend does not route.
        await expect(
            c.functions
                .claim({ tapscript: [new Uint8Array(32).fill(0x42)] })
                .from(assetCoin)
                .to(p2tr(receiver), AMOUNT)
                .send(),
        ).rejects.toThrow(/carries assets; route them with .withAsset\(\) from input 0/);
        expect(emulator.submitTx).not.toHaveBeenCalled();

        // build() leaves routing to the caller, and the caller's own asset packet routes it.
        const claim = () =>
            c.functions
                .claim({ tapscript: [new Uint8Array(32).fill(0x42)] })
                .from(assetCoin)
                .to(p2tr(receiver), AMOUNT);
        await expect(claim().build()).resolves.toBeDefined();
        const callerPacket = asset.Packet.create([
            asset.AssetGroup.create(
                assetId,
                null,
                [asset.AssetInput.create(0, 330n)],
                [asset.AssetOutput.create(0, 330n)],
                [],
            ),
        ]);
        await claim()
            .withPacket(callerPacket as never)
            .send();
        expect(emulator.submitTx).toHaveBeenCalledTimes(1);

        await c.functions
            .claim({ tapscript: [new Uint8Array(32).fill(0x42)] })
            .from(assetCoin)
            .to(p2tr(receiver), AMOUNT)
            .withAsset({
                assetId: assetId.toString(),
                inputs: [{ vin: 0, amount: 330n }],
                outputs: [{ vout: 0, amount: 330n }],
            })
            .send();

        const tx = Transaction.fromPSBT(base64.decode(captured.arkTx!));
        let ext: Extension | undefined;
        for (let i = 0; i < tx.outputsLength; i++) {
            const o = tx.getOutput(i);
            if (o?.script && Extension.isExtension(o.script)) {
                ext = Extension.fromBytes(o.script);
                break;
            }
        }
        expect(ext).toBeDefined();
        const ap = ext!.getAssetPacket();
        expect(ap).not.toBeNull();
        expect(ap!.groups[0].outputs[0].vout).toBe(0);
        expect(ap!.groups[0].outputs[0].amount).toBe(330n);
        expect(ap!.groups[0].inputs[0].amount).toBe(330n);
        expect(ext!.getEmulatorPacket()).not.toBeNull(); // both packets in one extension
    });

    it("attaches a caller's packet alongside the emulator packet", async () => {
        const { arkProvider, indexer, emulator, captured } = providers(server, emulatorKey, [COIN]);
        const ark = await arkade.Arkade.connect({
            arkade: arkProvider,
            emulator,
            emulatorPubkey,
            indexer,
            network: networks.regtest,
        });
        const c = ark.contract(claimProgram(), {
            receiver,
            amount: AMOUNT,
            h: new Uint8Array(20),
        });
        const terms = new Uint8Array(40).fill(7);

        await c.functions
            .claim({ tapscript: [new Uint8Array(32).fill(0x42)] })
            .from(COIN)
            .to(p2tr(receiver), AMOUNT)
            .withPacket(new UnknownPacket(77, terms))
            .send();

        const ext = Extension.fromTx(Transaction.fromPSBT(base64.decode(captured.arkTx!)));
        const packet = ext.getPackets().find((p) => p.type() === 77);
        expect(packet?.serialize()).toEqual(terms);
        expect(ext.getEmulatorPacket()).not.toBeNull();
    });

    it("refuses a caller's packet that reuses the emulator packet's type", async () => {
        const { arkProvider, indexer, emulator } = providers(server, emulatorKey, [COIN]);
        const ark = await arkade.Arkade.connect({
            arkade: arkProvider,
            emulator,
            emulatorPubkey,
            indexer,
            network: networks.regtest,
        });
        const c = ark.contract(claimProgram(), {
            receiver,
            amount: AMOUNT,
            h: new Uint8Array(20),
        });

        await expect(
            c.functions
                .claim({ tapscript: [new Uint8Array(32).fill(0x42)] })
                .from(COIN)
                .to(p2tr(receiver), AMOUNT)
                .withPacket(new UnknownPacket(1, new Uint8Array(1)))
                .build(),
        ).rejects.toThrow("duplicate packet type 1");
    });

    it("builds a pure-tapscript contract without an emulator", async () => {
        const { arkProvider, indexer } = providers(server, emulatorKey, [COIN]);
        const ark = await arkade.Arkade.connect({
            arkade: arkProvider,
            indexer,
            network: networks.regtest, // no emulator
        });
        const c = ark.contract({
            version: 1,
            params: [{ name: "server", type: "pubkey" }],
            functions: {
                exit: {
                    tapscript: { signers: ["$server"], csv: { type: "blocks", value: 20n } },
                },
            },
        });
        const raw = new VtxoScript([
            CSVMultisigTapscript.encode({
                timelock: { type: "blocks", value: 20n },
                pubkeys: [server],
            }).script,
        ]);
        expect(c.address).toBe(raw.address(networks.regtest.hrp, server).encode());
    });
});
