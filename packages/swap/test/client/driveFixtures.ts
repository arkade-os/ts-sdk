/**
 * What a drive test needs standing behind it: real covenants, a real record
 * store, and doubles for the four seams a pass reads.
 *
 * The covenants are the production builders' own — a drive test that watched a
 * hand-made script would prove nothing about whether the restore rebuilds the
 * covenant that was actually funded, which is the check `rebuildRfqSwap` exists
 * to make. The repository is the shipped `InMemoryAssetSwapRepository`, so the
 * bridge is exercised against the same store `accept()` writes.
 */
import { base64, hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import { ripemd160 } from "@noble/hashes/legacy.js";
import { sha256 } from "@noble/hashes/sha2.js";
import {
    ArkAddress,
    ArkadeContractHandler,
    CSVMultisigTapscript,
    ConditionWitness,
    Extension,
    Transaction,
    UnifiedHTLC,
    UnknownPacket,
    arkade,
    asset,
    buildOffchainTx,
    setArkPsbtField,
    type ContractEvent,
    type CreateContractParams,
    type IWallet,
} from "@arkade-os/sdk";
import { unilateralRefundWithoutReceiverDelay } from "../../src/rfq";
import { UNIFIED_HTLC_V1 } from "../../src/rfq-contract";
import {
    bindingFromOffer,
    encodeOffer,
    offerContract,
    OFFER_PACKET_TYPE,
    recordOfferBinding,
    type Offer,
} from "../../src/offer";
import { ASSET_SWAP_DIRECTED_NONCE_V2, assetRfqNonce } from "../../src/program";
import type { LockupSpendIndexer } from "../../src/refund";
import { InMemoryAssetSwapRepository } from "../../src/repository";
import { SWAP_LOCKUP_CONTRACT_KIND, lockupSpendPath } from "../../src/lockupContract";
import type { SwapContractRegistry } from "../../src/swapManager";
import type { CorridorSet } from "../../src/client/corridors/registry";
import type { CorridorSwapRecord, OfferSwapRecord } from "../../src/client/record";
import type { CardMarketRef } from "../../src/client/quote";

export const priv = (fill: number): Uint8Array => new Uint8Array(32).fill(fill);
export const key = (fill: number): Uint8Array => schnorr.getPublicKey(priv(fill));
const p2tr = (program: Uint8Array): Uint8Array => Uint8Array.from([0x51, 0x20, ...program]);

export const HRP = "tark";
export const OPERATOR = key(3);
export const SOLVER = key(1);
export const PREIMAGE = new Uint8Array(32).fill(7);
export const PAYMENT_HASH = hex.encode(sha256(PREIMAGE));
export const PAYOUT = p2tr(key(5));

export const REFUND_LOCKTIME = 1_800_000_000;
/** Comfortably inside every window. */
export const BEFORE = REFUND_LOCKTIME - 3600;
/** Past the refund window, and past the MTP lag the manager gives up at. */
export const AFTER = REFUND_LOCKTIME + 60;

const seconds = (value: number) => ({ type: "seconds" as const, value: BigInt(value) });

export type UnifiedLockup = InstanceType<typeof arkade.ArkadeProgramScript>;

const unifiedLockup = (roles: {
    sender: Uint8Array;
    receiver: Uint8Array;
    senderScript: Uint8Array;
    receiverScript: Uint8Array;
    minClaimSat: bigint;
}): UnifiedLockup =>
    UnifiedHTLC.script({
        rail: "arkade",
        ...roles,
        operatorKey: OPERATOR,
        preimageHash: ripemd160(sha256(PREIMAGE)),
        refundLocktime: BigInt(REFUND_LOCKTIME),
        claimDelay: seconds(4096),
        jointRefundDelay: seconds(4096),
        soloRefundDelay: seconds(unilateralRefundWithoutReceiverDelay(4096)),
        claimFeeCapSat: 0n,
    });

/** `arkade -> lightning`: the trader funds it, so `refundLocktime` is theirs. */
export const SEND_LOCKUP: UnifiedLockup = unifiedLockup({
    sender: key(13),
    receiver: SOLVER,
    senderScript: PAYOUT.slice(2),
    receiverScript: key(1),
    minClaimSat: 100_000n,
});

/** `lightning -> arkade`: the SAME covenant with the roles inverted — the
 * solver funds and the trader claims, so every non-claim leaf is the solver's. */
export const RECEIVE_LOCKUP: UnifiedLockup = unifiedLockup({
    sender: SOLVER,
    receiver: key(13),
    senderScript: key(1),
    receiverScript: PAYOUT.slice(2),
    minClaimSat: 99_000n,
});

export const addressOf = (script: UnifiedLockup): string => script.address(HRP, OPERATOR).encode();

export const WALLET_ADDRESS = new ArkAddress(OPERATOR, key(21), HRP).encode();

const MARKET: CardMarketRef = {
    kind: "card",
    key: "arkade:btc/lightning:btc",
    backend: "rfq",
    source: "https://registry.example/regtest.json",
    sourceType: "registry",
    solver: "frenchman",
    pair: "BTC/lightning:BTC",
    snapshot: { fetchedAt: 1_700_000_000_000, live: true, source: "live" },
};

/** A v2 corridor record, as `accept()` writes one. */
export const corridorRecord = (over: Partial<CorridorSwapRecord> = {}): CorridorSwapRecord => {
    const receive = over.kind === "lightning_receive";
    const script = receive ? RECEIVE_LOCKUP : SEND_LOCKUP;
    return {
        id: "q1",
        family: "rfq",
        route: {
            give: receive
                ? {
                      corridor: "lightning",
                      asset: "lightning:btc",
                      instrument: {
                          kind: "invoice",
                          bolt11: "lnbcrt1",
                          paymentHash: PAYMENT_HASH,
                          expiresAt: REFUND_LOCKTIME,
                      },
                  }
                : { corridor: "arkade", asset: "arkade:btc", instrument: { kind: "wallet" } },
            take: receive
                ? { corridor: "arkade", asset: "arkade:btc", instrument: { kind: "wallet" } }
                : {
                      corridor: "lightning",
                      asset: "lightning:btc",
                      instrument: {
                          kind: "invoice",
                          bolt11: "lnbcrt1",
                          paymentHash: PAYMENT_HASH,
                          expiresAt: REFUND_LOCKTIME,
                      },
                  },
        },
        give: { asset: "arkade:btc", amount: "100000" },
        take: { asset: "lightning:btc", amount: "99000" },
        fee: { asset: "arkade:btc", amount: "1000" },
        market: MARKET,
        solver: hex.encode(SOLVER),
        expiresAt: REFUND_LOCKTIME,
        state: "pending",
        kind: "lightning_send",
        rfqId: "rfq-1",
        contractVersion: UNIFIED_HTLC_V1,
        lockupAddress: addressOf(script),
        lockupPkScript: hex.encode(script.pkScript),
        lock: { hash: PAYMENT_HASH },
        refundLocktime: REFUND_LOCKTIME,
        profile: {
            signer: { signingDescriptor: "tr(deadbeef)" },
            hashlock: { preimageHex: hex.encode(PREIMAGE), paymentHash: PAYMENT_HASH },
            ...(receive ? { expectedAmount: 99_000, payoutAddress: WALLET_ADDRESS } : {}),
        },
        createdAt: 1_000,
        updatedAt: 1_000,
        ...over,
    } as CorridorSwapRecord;
};

/**
 * A real offer covenant and the funding transaction that carries its packet.
 *
 * Real, not a stub, because the offer half of the construction restore runs the
 * production scan: it reads the packet off the funding transaction's extension
 * and binds it to the deposit at the covenant's own script. A fixture that
 * short-circuited either would prove the wiring exists and nothing about
 * whether it can answer.
 */
const OFFER_BINDING: Omit<Offer, "swapPkScript"> = {
    wantAmount: 5_000n,
    wantAsset: asset.AssetId.fromString("f1".repeat(34)),
    makerPkScript: PAYOUT,
    makerPublicKey: key(22),
    emulatorPubkey: key(9),
};

export const OFFER: Offer = {
    ...OFFER_BINDING,
    swapPkScript: offerContract(OFFER_BINDING, OPERATOR).pkScript,
};

export const OFFER_SCRIPT = hex.encode(OFFER.swapPkScript);
export const OFFER_ADDRESS = offerContract(OFFER_BINDING, OPERATOR).address(HRP, OPERATOR).encode();

/** OFFER's terms quoted to the solver, as a real RFQ record binds them. */
const QUOTED_TERMS = { ...OFFER_BINDING, taker: SOLVER, nonce: assetRfqNonce("ab".repeat(32)) };
const QUOTED = offerContract(QUOTED_TERMS, OPERATOR, ASSET_SWAP_DIRECTED_NONCE_V2);
const QUOTED_RECORD = {
    binding: recordOfferBinding(
        bindingFromOffer({ ...QUOTED_TERMS, swapPkScript: QUOTED.pkScript }, OPERATOR),
    ),
    swapAddress: QUOTED.address(HRP, OPERATOR).encode(),
    swapPkScript: hex.encode(QUOTED.pkScript),
};

/** The funding transaction: the covenant output plus the offer packet. */
export const offerFunding = (): { psbt: string; txid: string } => {
    const tx = new Transaction({ allowUnknownOutputs: true });
    tx.addInput({ txid: new Uint8Array(32), index: 0 });
    tx.addOutput({ script: OFFER.swapPkScript, amount: 100_000n });
    const ext = Extension.create([
        new UnknownPacket(OFFER_PACKET_TYPE, encodeOffer(OFFER)),
    ]).txOut();
    tx.addOutput({ script: ext.script, amount: ext.amount });
    return { psbt: base64.encode(tx.toPSBT()), txid: tx.id };
};

export const LOCKUP_OUTPOINT = { txid: "99".repeat(32), vout: 0 };

/** The solver's claim of the send lockup, with the preimage attached the way a
 * condition closure is finalized — Ark's `ConditionWitness` PSBT field.
 * `buildOffchainTx` emits one checkpoint per input, and that checkpoint is the
 * transaction the indexer names in `spentBy`, so it is the one handed back. */
export const claimSpend = (preimage = PREIMAGE): { txid: string; psbt: string } => {
    const { checkpoints } = buildOffchainTx(
        [
            {
                ...LOCKUP_OUTPOINT,
                value: 100_000,
                ...lockupSpendPath(SEND_LOCKUP, "claim"),
                tapTree: SEND_LOCKUP.encode(),
            },
        ],
        [{ script: PAYOUT, amount: BigInt(100_000) }],
        CSVMultisigTapscript.encode({
            timelock: { type: "blocks", value: BigInt(144) },
            pubkeys: [OPERATOR],
        }),
    );
    const checkpoint = checkpoints[0];
    setArkPsbtField(checkpoint, 0, ConditionWitness, [preimage]);
    return { txid: checkpoint.id, psbt: base64.encode(checkpoint.toPSBT()) };
};

/** The commitment txid `fakeWallet`'s `recoverVtxos()` reports by default. */
export const RECOVERY_ROUND = "ee".repeat(32);

/** The deposit at the offer's script, in whatever state the scan should read. */
export const offerDeposit = (
    txid: string,
    facts: Partial<
        Pick<FakeVtxo, "isSwept" | "isSpent" | "spentBy" | "arkTxId" | "settledBy">
    > = {},
): FakeVtxo => ({
    txid,
    vout: 0,
    spentBy: "",
    script: OFFER_SCRIPT,
    value: 100_000,
    createdAt: new Date(1_700_000_000_000),
    isSpent: false,
    isSwept: false,
    ...facts,
});

/** A spend of the offer deposit via the named covenant leaf, which is what `classifySpend` reads. */
export const offerSpend = (
    deposit: { txid: string; vout: number },
    via: "cancel" | "fulfill" | "exit" = "cancel",
): { psbt: string; txid: string } => {
    const tx = new Transaction({ allowUnknownOutputs: true, allowUnknownInputs: true });
    tx.addInput({
        txid: hex.decode(deposit.txid),
        index: deposit.vout,
        tapLeafScript: [offerContract(OFFER_BINDING, OPERATOR).functionByName(via)!.tapLeafScript],
    });
    tx.addOutput({ script: PAYOUT, amount: 90_000n });
    return { psbt: base64.encode(tx.toPSBT()), txid: tx.id };
};

/** A v2 offer record, bound like an accepted RFQ offer unless `over` names a covenant field.
 * The placeholder `offerHex` is never decoded by anything under test here —
 * only the watcher's spend classifier reads it, and these tests drive the
 * restore path instead. */
export const offerRecord = (over: Partial<OfferSwapRecord> = {}): OfferSwapRecord =>
    ({
        id: "o1",
        family: "offer",
        route: {
            give: { corridor: "arkade", asset: "arkade:btc", instrument: { kind: "wallet" } },
            take: { corridor: "arkade", asset: "arkade:usd", instrument: { kind: "wallet" } },
        },
        give: { asset: "arkade:btc", amount: "100000" },
        take: { asset: "arkade:usd", amount: "5000" },
        fee: { asset: "arkade:btc", amount: "1000" },
        market: { ...MARKET, backend: "feed" },
        expiresAt: REFUND_LOCKTIME,
        status: "pending",
        ...("offerHex" in over || "binding" in over || "swapPkScript" in over
            ? { offerHex: "00", swapAddress: WALLET_ADDRESS, swapPkScript: OFFER_SCRIPT }
            : QUOTED_RECORD),
        createdAt: 1_000,
        updatedAt: 1_000,
        ...over,
    }) as OfferSwapRecord;

/** A contract registry that already holds the rows `accept()` would have
 * written, so a restore can read each lockup's covenant parameters back. */
export interface FakeContracts extends SwapContractRegistry {
    readonly rows: CreateContractParams[];
    readonly watchStates: [script: string, state: string][];
    /** What `getContractsWithVtxos` serves at every lockup — `findLockupVtxos`'s only view of the funding. */
    readonly funded: FakeFunded[];
    emit(event: ContractEvent): void;
}

export const fakeContracts = (scripts: UnifiedLockup[] = [SEND_LOCKUP]): FakeContracts => {
    const rows: CreateContractParams[] = scripts.map((script) => ({
        type: ArkadeContractHandler.type,
        params: ArkadeContractHandler.serializeParams({
            program: script.program,
            args: script.args,
            ...script.keys,
        }),
        script: hex.encode(script.pkScript),
        address: addressOf(script),
        label: "Arkade RFQ swap lockup",
        metadata: {
            genericallySpendable: false,
            kind: SWAP_LOCKUP_CONTRACT_KIND,
            contractVersion: UNIFIED_HTLC_V1,
        },
    }));
    const watchStates: [string, string][] = [];
    const funded: FakeFunded[] = [];
    const handlers = new Set<(event: ContractEvent) => void>();
    const matching = (filter?: { script?: string }) =>
        rows.filter((r) => filter?.script === undefined || r.script === filter.script);
    return {
        rows,
        watchStates,
        funded,
        emit: (event: ContractEvent) => {
            for (const handler of handlers) handler(event);
        },
        createContract: async (row: CreateContractParams) => {
            if (!rows.some((r) => r.script === row.script)) rows.push(row);
            return { ...row, state: "active", createdAt: 0 } as never;
        },
        getContracts: async (filter?: { script?: string }) => matching(filter) as never,
        getContractsWithVtxos: async (filter?: { script?: string }) =>
            matching(filter).map((row) => ({
                contract: { ...row, state: "active", createdAt: 0 },
                vtxos: funded.map((v) => ({
                    txid: v.txid,
                    vout: v.vout,
                    value: v.value,
                    isSwept: !!v.recoverable,
                    isSpent: false,
                    isPreconfirmed: false,
                    isUnrolled: false,
                    spentBy: "",
                })),
            })) as never,
        setContractWatchState: async (script: string, state: string) => {
            watchStates.push([script, state]);
        },
        onContractEvent: (handler: (event: ContractEvent) => void) => {
            handlers.add(handler);
            return () => handlers.delete(handler);
        },
    } as unknown as FakeContracts;
};

/** An output at a lockup, as `findLockupVtxos` reads one. */
export interface FakeFunded {
    txid: string;
    vout: number;
    value: number;
    recoverable?: boolean;
}

/** An output as the fate read shapes one. */
export interface FakeVtxo {
    txid: string;
    vout: number;
    spentBy: string;
    arkTxId?: string;
    /** The round that settled it; for a swept output, with no `spentBy`. */
    settledBy?: string;
    isSpent?: boolean;
    isSwept?: boolean;
    isUnrolled?: boolean;
    script?: string;
    value?: number;
    assets?: { assetId: string; amount: bigint }[];
    createdAt?: Date;
}

export type FakeIndexer = LockupSpendIndexer & { vtxoCalls: number };

/**
 * A scripted indexer, typed against the production seam so a change to
 * `LockupSpendIndexer` breaks this at compile time. It answers the fate read
 * only; lockup funding is `fakeContracts`' `funded`.
 */
export const fakeIndexer = (
    state: {
        vtxos?: FakeVtxo[];
        txs?: { txid: string; psbt: string }[];
        fail?: boolean;
        /** Holds every `getVtxos` read open until it resolves. */
        gate?: Promise<void>;
    } = {},
): FakeIndexer => {
    const indexer = {
        vtxoCalls: 0,
        async getVtxos() {
            indexer.vtxoCalls += 1;
            await state.gate;
            if (state.fail) throw new Error("indexer unreachable");
            return { vtxos: state.vtxos ?? [] };
        },
        async getVirtualTxs(txids: string[]) {
            const known = new Map((state.txs ?? []).map((tx) => [tx.txid, tx.psbt]));
            return { txs: txids.map((id) => known.get(id)).filter((psbt) => psbt !== undefined) };
        },
    };
    return indexer as unknown as FakeIndexer;
};

export interface FakeWallet {
    readonly wallet: IWallet;
    readonly contracts: FakeContracts;
    /** Every `recoverVtxos()` call. */
    readonly recoveries: number[];
}

export const fakeWallet = (
    over: {
        contracts?: FakeContracts;
        /** The signer `contractSigner` resolves a `tr(pubkey)` descriptor to.
         * Absent leaves the wallet unable to sign, which is what the refusal
         * paths need. */
        identity?: unknown;
        history?: { type: string; arkTxid: string; createdAt: number; commitmentTxid?: string }[];
        recover?: () => Promise<string>;
        /** Omit the VTXO manager entirely, as a watch-only wallet would. */
        noVtxoManager?: boolean;
    } = {},
): FakeWallet => {
    const contracts = over.contracts ?? fakeContracts();
    const recoveries: number[] = [];
    const wallet = {
        ...(over.identity === undefined ? {} : { identity: over.identity }),
        getAddress: async () => WALLET_ADDRESS,
        getContractManager: async () => contracts,
        getOutputIndexer: async () => ({ getVtxos: async () => ({ vtxos: [] }) }),
        getTransactionHistory: async () =>
            (over.history ?? []).map((tx) => ({
                type: tx.type,
                key: {
                    arkTxid: tx.arkTxid,
                    boardingTxid: "",
                    commitmentTxid: tx.commitmentTxid ?? "",
                },
                createdAt: tx.createdAt,
                amount: 0,
                settled: true,
            })),
        ...(over.noVtxoManager
            ? {}
            : {
                  getVtxoManager: async () => ({
                      recoverVtxos: async () => {
                          recoveries.push(recoveries.length);
                          return over.recover ? over.recover() : RECOVERY_ROUND;
                      },
                  }),
              }),
    } as unknown as IWallet;
    return { wallet, contracts, recoveries };
};

/**
 * A corridor set that answers only for `onchain`, which is the only corridor a
 * drive pass resolves. `chain: null` models the deliberate refusal — the case
 * whose whole point is that it must not become a construction failure.
 *
 * `claimFeeRateSatVb` is the corridor's resolved fee rate as the real module
 * would carry it: present (the table's default, or the caller's override),
 * absent (an unknown network — manual mode's signal to the drive's default
 * claim, which synthesizes nothing without it).
 */
export const fakeCorridors = (
    over: {
        chain?: unknown | null;
        claim?: unknown;
        refund?: unknown;
        claimFeeRateSatVb?: number;
        /** The lightning corridor's Executor. */
        executor?: unknown;
        onchainExecutor?: unknown;
    } = {},
): (() => Promise<CorridorSet>) & { readonly resolved: string[] } => {
    const resolved: string[] = [];
    const set = {
        get: (corridor: string) => {
            resolved.push(corridor);
            if (corridor === "lightning") return { deps: { executor: over.executor } };
            if (corridor !== "onchain") return { deps: {} };
            if (over.chain === null) throw new Error("the onchain corridor has no chain source");
            return {
                deps: {
                    chain: over.chain ?? {},
                    ...(over.claim ? { claim: over.claim } : {}),
                    ...(over.refund ? { refund: over.refund } : {}),
                    ...(over.claimFeeRateSatVb === undefined
                        ? {}
                        : { claimFeeRateSatVb: over.claimFeeRateSatVb }),
                    ...(over.onchainExecutor ? { executor: over.onchainExecutor } : {}),
                },
            };
        },
        claim: () => undefined,
    } as unknown as CorridorSet;
    return Object.assign(async () => set, { resolved });
};

/** The shipped in-memory store, so the bridge is exercised against the same
 * object `accept()` writes. */
export const memoryRepository = (): InMemoryAssetSwapRepository =>
    new InMemoryAssetSwapRepository();

/**
 * A `SwapOperator` double. `gate` holds `getInfo` open, which is what a refund
 * push awaits first — the only way to observe a pass while its money action is
 * still in flight.
 */
export const fakeOperator = (gate?: Promise<void>) =>
    ({
        getInfo: async () => {
            if (gate) await gate;
            return {};
        },
        submitTx: async () => ({}),
        finalizeTx: async () => {},
    }) as never;
