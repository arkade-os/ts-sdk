/**
 * Driving a set of funded swaps to their end.
 *
 * The tests that matter most are the ones about WHEN and about PROOF. The
 * manager holds no keys, so everything it can get wrong is a matter of timing
 * — claiming the L1 fill inside a window that two different functions describe
 * differently, refusing to claim once that window shuts, and still taking the
 * lockup back in every case where the swap died instead of settling — or a
 * matter of what it is willing to call an answer. Nothing here asks a solver
 * anything: a swap ends `settled` only on a witness that HASHES to the quote's
 * payment hash, and everything the chain cannot answer leaves it running.
 */
import { describe, expect, it, vi } from "vitest";
import { base64, hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import {
    ArkError,
    ArkErrorName,
    CSVMultisigTapscript,
    ConditionWitness,
    OnchainCosignNotSubmittedError,
    SendDeadlineExceededError,
    VHTLCV2ContractHandler,
    buildOffchainTx,
    setArkPsbtField,
    pageResult,
    type Contract,
    type ContractEvent,
    type CreateContractParams,
} from "@arkade-os/sdk";

import { lightningSendContract, lightningReceiveContract } from "../src/rfq";
import {
    ONCHAIN_CLAIM_BUMP_SECONDS,
    ONCHAIN_CLAIM_MARGIN_SECONDS,
    ONCHAIN_ORDER_MARGIN_SECONDS,
    buildHtlcClaim,
    buildHtlcRefund,
    nextClaimFeeRate,
    onchainHtlcScript,
    paymentHashOf,
    type ChainSource,
    type ChainUtxo,
    type TxStatus,
} from "../src/onchainHtlc";
import { REFUND_MTP_LAG_SECONDS } from "@arkade-os/swap/protocol";
import { InMemoryAssetSwapRepository } from "../src/repository";
import { LockupNeedsRecoveryError, type LockupSpendIndexer, type LockupVtxo } from "../src/refund";
import { SWAP_LOCKUP_CONTRACT_TYPE } from "../src/lockupContract";
import { RefundNotLocallyPossibleError } from "../src/refundBlocked";
import { onchainSendProfile } from "../src/rfqCorridors";
import {
    RFQ_SWAP_RETENTION_SECONDS,
    createRfqSwapRecord,
    type RfqSwapOrigin,
    type RfqSwapRecord,
} from "../src/rfqRecord";
import {
    RfqSwapManager,
    RfqSwapOriginRequired,
    isRfqSwapTerminal,
    RFQ_SWAP_ACTIVE_STATES,
    nextOnchainAction,
    type ArkadeRefundResult,
    type LightningReceiveSwap,
    type LightningSendSwap,
    type OnchainSendSwap,
    type RfqSwap,
    type RfqSwapActionName,
    type AvailableRfqSwapManagerCallbacks,
    type RfqSwapManagerCallbacks,
    type RfqSwapRecordStore,
    type RfqSwapState,
    type SwapContractRegistry,
} from "../src/swapManager";

const priv = (fill: number): Uint8Array => new Uint8Array(32).fill(fill);
const key = (fill: number): Uint8Array => schnorr.getPublicKey(priv(fill));
const p2tr = (program: Uint8Array): Uint8Array => Uint8Array.from([0x51, 0x20, ...program]);

const RFQ_ID = "a1".repeat(32);
const PREIMAGE = new Uint8Array(32).fill(7);
const PAYMENT_HASH = paymentHashOf(PREIMAGE);
const PAYOUT = p2tr(key(5));

const HTLC_LOCKTIME = 1_800_000_000;
/** The order `assertFundable` enforces: the Arkade refund opens LAST. */
const REFUND_LOCKTIME = HTLC_LOCKTIME + ONCHAIN_ORDER_MARGIN_SECONDS + 3600;
/** Comfortably inside the claim window, and well before the Arkade refund. */
const SAFE_NOW = HTLC_LOCKTIME - ONCHAIN_CLAIM_MARGIN_SECONDS - 3600;

const htlcOf = () =>
    onchainHtlcScript(
        {
            paymentHash: PAYMENT_HASH,
            claimKey: key(1),
            refundKey: key(3),
            refundLocktime: HTLC_LOCKTIME,
        },
        "regtest",
    );

/** The Arkade lockup, derived exactly the way both legs derive it — ONE `P`
 * unlocks the covenant's claim leaf and (for an onchain send) the L1 leaf. */
const LOCKUP = lightningSendContract({
    solverPubkey: key(1),
    operatorPubkey: key(3),
    paymentHash: PAYMENT_HASH,
    refundLocktime: REFUND_LOCKTIME,
    claimDelay: 4096,
    emulatorPubkey: key(9),
    refundPkScript: PAYOUT,
    senderPubkey: key(13),
    receiverPkScript: p2tr(key(1)),
});

/**
 * The receive corridor's lockup: the SAME covenant with the roles inverted —
 * the solver is `sender` and funds it, the trader is `receiver` and claims it.
 * Built through the production builder, so what the receive tests below drive
 * is the real tree and not the send tree wearing a different label. In
 * particular `refundWithoutReceiver` on THIS script is the solver's leaf, which
 * is what makes a spend through it a loss rather than a return.
 */
const RECEIVE_LOCKUP = lightningReceiveContract({
    solverPubkey: key(1),
    refundLocktime: REFUND_LOCKTIME,
    operatorPubkey: key(3),
    paymentHash: PAYMENT_HASH,
    claimDelay: 4096,
    emulatorPubkey: key(9),
    solverRefundPkScript: p2tr(key(1)),
    payoutPubkey: key(13),
    payoutPkScript: PAYOUT,
});

/** The lockup's funding outpoint — what a spend of it has to reference. */
const LOCKUP_OUTPOINT = { txid: "99".repeat(32), vout: 0 };
const LOCKUP_VALUE = 100_000;
/** The txid our own receive claim comes back with. */
const CLAIM_TXID = "ac".repeat(32);
/** The ark transaction a lockup spend is carried by — the counterparty's, on
 * every leg but a settled receive. */
const ARK_TXID = "ab".repeat(32);

const UNROLL = CSVMultisigTapscript.encode({
    timelock: { type: "blocks", value: BigInt(144) },
    pubkeys: [key(3)],
});

const FILL: ChainUtxo = {
    txid: "11".repeat(32),
    vout: 0,
    amount: BigInt(100_000),
    confirmations: 3,
};

/**
 * A real spend of the lockup, built the way the SDK builds every offchain
 * spend: `buildOffchainTx` emits ONE checkpoint per input, and that
 * checkpoint's single input is the one that actually spends the lockup and
 * carries its leaf's witness. That is the transaction the indexer names in
 * `spentBy`, so it is the one these fixtures hand back.
 */
const spendOfLockup = (
    over: {
        leaf?: "claim" | "refundWithoutReceiver" | "nonInteractiveRefund";
        conditionWitness?: Uint8Array[];
        finalWitness?: Uint8Array[];
        /** Which covenant was spent — the send lockup unless a receive test
         * says otherwise. */
        script?: typeof LOCKUP;
    } = {},
): { txid: string; psbt: string } => {
    const script = over.script ?? LOCKUP;
    const leaf =
        over.leaf === "refundWithoutReceiver"
            ? script.refundWithoutReceiver()
            : over.leaf === "nonInteractiveRefund"
              ? script.nonInteractiveRefund()[0]
              : script.claim();
    const { checkpoints } = buildOffchainTx(
        [
            {
                txid: LOCKUP_OUTPOINT.txid,
                vout: LOCKUP_OUTPOINT.vout,
                value: LOCKUP_VALUE,
                tapLeafScript: leaf,
                tapTree: script.encode(),
            },
        ],
        [{ script: PAYOUT, amount: BigInt(LOCKUP_VALUE) }],
        UNROLL,
    );
    const checkpoint = checkpoints[0];
    if (over.conditionWitness) {
        setArkPsbtField(checkpoint, 0, ConditionWitness, over.conditionWitness);
    }
    if (over.finalWitness) checkpoint.updateInput(0, { finalScriptWitness: over.finalWitness });
    return { txid: checkpoint.id, psbt: base64.encode(checkpoint.toPSBT()) };
};

/** The solver's claim: the preimage attached the way a condition closure is
 * finalized, in Ark's proprietary `ConditionWitness` PSBT field. */
const CLAIM_SPEND = spendOfLockup({ conditionWitness: [PREIMAGE] });

interface FakeVtxo {
    txid: string;
    vout: number;
    /** `""` — NOT absent — is what the indexer reports when there is nothing
     * to name. On its own it does NOT mean unspent: the wire contract permits
     * `isSpent: true` alongside it. */
    spentBy: string;
    /** The ark transaction that spent the checkpoint `spentBy` names — what
     * history correlates on, and what the manager stamps onto a terminal
     * record. Optional on the wire, so its absence is a case of its own. */
    arkTxId?: string;
    isSpent?: boolean;
    settledBy?: string;
    isSwept?: boolean;
    /** Broadcast onchain by a unilateral exit. A LOCATION, not a spend: the
     * wire pairs it with `isSpent: false`, so the money is still at the lockup
     * — it is just money no offchain spend can reach. */
    isUnrolled?: boolean;
}

/** An unspent lockup output, exactly as the indexer shapes one. */
const unspent = (): FakeVtxo[] => [{ ...LOCKUP_OUTPOINT, spentBy: "" }];
const spentBy = (txid: string): FakeVtxo[] => [{ ...LOCKUP_OUTPOINT, spentBy: txid }];
/** Unilaterally exited, and still unspent — the shape `readLockupFate` reads
 * as `exited` ahead of everything else. */
const exited = (count = 1): FakeVtxo[] =>
    Array.from({ length: count }, (_, vout) => ({
        ...LOCKUP_OUTPOINT,
        vout,
        spentBy: "",
        isSpent: false,
        isUnrolled: true,
    }));
/** Spent, but by nothing the indexer names — the shape `isVtxoSpent`
 * exists to catch. There is no witness to go and verify. */
const spentUnnamed = (over: Partial<FakeVtxo> = {}): FakeVtxo => ({
    ...LOCKUP_OUTPOINT,
    vout: 1,
    spentBy: "",
    isSpent: true,
    ...over,
});

/** A scripted indexer. Typed against the production seam so a change to
 * LockupSpendIndexer breaks this at compile time. Records the lookups made, so
 * tests can assert on what was asked, not only on what was concluded. */
type FakeIndexer = LockupSpendIndexer & { vtxoCalls: number; txLookups: string[][] };

/**
 * A funded output as `findLockupVtxos` reads one — the contract manager's
 * normalized row, which is the receive leg's only view of its funding now.
 * Separate from {@link FakeVtxo} because the two reads are genuinely different
 * queries: the fate read goes to the indexer and cares about `spentBy`, while
 * this one goes to the registered contract row and is the only read whose
 * `value` is summed.
 */
interface FakeFunded {
    txid: string;
    vout: number;
    value: number;
    recoverable?: boolean;
    isUnrolled?: boolean;
}

const fakeIndexer = (
    state: {
        vtxos?: FakeVtxo[];
        /** Only the txids present here are resolvable — a `spentBy` with no
         * entry models the indexer returning fewer txs than were asked for. */
        txs?: { txid: string; psbt: string }[];
        fail?: boolean;
    } = {},
): FakeIndexer => {
    const indexer = {
        vtxoCalls: 0,
        txLookups: [] as string[][],
        async getVtxos() {
            indexer.vtxoCalls += 1;
            if (state.fail) throw new Error("indexer unreachable");
            // The fate read is unfiltered: `findLockupVtxos` has since moved to
            // the contract manager's read, so this fake only ever answers it.
            return { vtxos: state.vtxos ?? [] };
        },
        async getVirtualTxs(txids: string[]) {
            indexer.txLookups.push(txids);
            const known = new Map((state.txs ?? []).map((tx) => [tx.txid, tx.psbt]));
            return { txs: txids.map((id) => known.get(id)).filter((psbt) => psbt !== undefined) };
        },
    };
    return indexer as unknown as FakeIndexer;
};

/** A scripted ChainSource, mutable between passes. Records the lookups the
 * manager makes so the tests can assert on what it asked, not just on what it
 * concluded. Typed against the production contract so a change to ChainSource
 * breaks this at compile time. */
type FakeChain = ChainSource & { spendLookups: { txid: string; vout: number }[] };

const fakeChain = (state: {
    utxos?: ChainUtxo[];
    spend?: { txHex: string } | null;
    mtp?: number;
    failUtxos?: boolean;
    /** Confirmation by txid, as the OPTIONAL `getTxStatus` answers it; a txid absent
     * from the map is one the chain does not know. No field, no method. */
    status?: Record<string, boolean>;
    failStatus?: boolean;
    feeRate?: number;
    /** The address history, as the OPTIONAL `getScriptFundings` reads it. No field, no method. */
    fundings?: ChainUtxo[];
}): FakeChain => {
    const spendLookups: { txid: string; vout: number }[] = [];
    return {
        spendLookups,
        ...(state.status === undefined
            ? {}
            : {
                  async getTxStatus(txid: string): Promise<TxStatus> {
                      if (state.failStatus) throw new Error("esplora unreachable");
                      const confirmed = state.status?.[txid];
                      if (confirmed === undefined) return "missing";
                      return confirmed ? "confirmed" : "unconfirmed";
                  },
              }),
        ...(state.fundings === undefined
            ? {}
            : {
                  async getScriptFundings() {
                      return state.fundings ?? [];
                  },
              }),
        ...(state.feeRate === undefined
            ? {}
            : {
                  async getFeeRate() {
                      return state.feeRate;
                  },
              }),
        async getScriptUtxos() {
            if (state.failUtxos) throw new Error("esplora unreachable");
            return state.utxos ?? [];
        },
        async getSpendingTx(txid: string, vout: number) {
            spendLookups.push({ txid, vout });
            return state.spend ?? null;
        },
        async broadcast() {
            return "cc".repeat(32);
        },
        async getMtp() {
            return state.mtp ?? 0;
        },
    } as unknown as FakeChain;
};

const lightningSwap = (over: Partial<LightningSendSwap> = {}): LightningSendSwap => ({
    kind: "lightning_send",
    rfqId: RFQ_ID,
    state: "pending",
    lockupPkScript: LOCKUP.pkScript,
    paymentHash: PAYMENT_HASH,
    refundLocktime: REFUND_LOCKTIME,
    createdAt: 1,
    updatedAt: 1,
    ...over,
});

const onchainSwap = (over: Partial<OnchainSendSwap> = {}): OnchainSendSwap => ({
    kind: "onchain_send",
    rfqId: RFQ_ID,
    state: "pending",
    lockupPkScript: LOCKUP.pkScript,
    paymentHash: PAYMENT_HASH,
    refundLocktime: REFUND_LOCKTIME,
    createdAt: 1,
    updatedAt: 1,
    htlc: htlcOf(),
    minConfirmations: 2,
    expectedAmount: LOCKUP_VALUE,
    ...over,
});

/** The receive leg's record. `expectedAmount` is what the lockup must carry;
 * every value test below moves it or the funding against each other. */
const receiveSwap = (over: Partial<LightningReceiveSwap> = {}): LightningReceiveSwap => ({
    kind: "lightning_receive",
    rfqId: RFQ_ID,
    state: "pending",
    lockupPkScript: RECEIVE_LOCKUP.pkScript,
    paymentHash: PAYMENT_HASH,
    refundLocktime: REFUND_LOCKTIME,
    expectedAmount: LOCKUP_VALUE,
    createdAt: 1,
    updatedAt: 1,
    ...over,
});

interface Spies {
    callbacks: RfqSwapManagerCallbacks;
    claims: { rfqId: string; utxo: ChainUtxo; options?: { bump?: boolean } }[];
    lockupClaims: { vtxos: readonly LockupVtxo[]; partiallyClaimed: boolean }[];
    refunds: string[];
    saved: RfqSwapState[];
    actions: RfqSwapActionName[];
}

const spies = (
    over: {
        claim?: () => Promise<{ txid: string }>;
        claimLockup?: () => Promise<{ txid: string; amount: number; spent?: LockupVtxo[] }>;
        refund?: () => Promise<ArkadeRefundResult>;
        probe?: () => Promise<{ ok: true } | { ok: false; reason: string }>;
    } = {},
): Spies => {
    const claims: { rfqId: string; utxo: ChainUtxo; options?: { bump?: boolean } }[] = [];
    const lockupClaims: { vtxos: readonly LockupVtxo[]; partiallyClaimed: boolean }[] = [];
    const refunds: string[] = [];
    const saved: RfqSwapState[] = [];
    return {
        claims,
        lockupClaims,
        refunds,
        saved,
        actions: [],
        callbacks: {
            async claimOnchain(swap, utxo, options) {
                claims.push({ rfqId: swap.rfqId, utxo, options });
                return over.claim ? over.claim() : { txid: "dd".repeat(32) };
            },
            async claimLockup(_swap, vtxos, options) {
                lockupClaims.push({ vtxos, partiallyClaimed: options.partiallyClaimed });
                return over.claimLockup
                    ? over.claimLockup()
                    : { txid: CLAIM_TXID, amount: LOCKUP_VALUE };
            },
            async refundArkade(swap) {
                refunds.push(swap.rfqId);
                return over.refund ? over.refund() : { txid: "ee".repeat(32), amount: 100_000 };
            },
            async saveSwap(swap) {
                saved.push(swap.state);
            },
            // optional on the interface: only wired when a test asks for it,
            // so the unprobed configuration stays the default here too
            ...(over.probe ? { canRefundArkade: over.probe } : {}),
        },
    };
};

/** A scripted contract manager. Typed against the production seam so a change
 * to `SwapContractRegistry` breaks this at compile time, and it records both
 * what was registered and how many listeners are attached — the subscription's
 * lifecycle is as much of the contract as the events themselves. */
type FakeContracts = SwapContractRegistry & {
    created: CreateContractParams[];
    retired: { script: string; watch: string }[];
    /**
     * The scripts a real manager would still subscribe and poll — every
     * written row minus the `retained` ones. Retirement is only worth
     * anything if it moves this set.
     */
    watched: () => string[];
    /** Push an event to every live listener, the way the watcher would. */
    emit: (event: ContractEvent) => void;
    listenerCount: () => number;
};

type FakeContractVtxo = {
    txid: string;
    vout: number;
    value: number;
    recoverable?: boolean;
    isUnrolled?: boolean;
    isSpent?: boolean;
    spentBy?: string;
};

const fakeContracts = (
    over: {
        failCreate?: () => boolean;
        failRead?: () => boolean;
        /** Fails the VTXO read only — `getContractsWithVtxos` — while registry
         * reads (getContracts) stay answerable, so a test can pin one failure
         * event on the lockup read itself. */
        failVtxosRead?: () => boolean;
        /** Fails `setContractWatchState`, as a real manager does when the indexer is down
         * for the lockup's last sync. */
        failRetire?: () => boolean;
        /** Rows written by something other than this manager — what the request
         * entrypoints leave behind before the caller funds. */
        preexisting?: CreateContractParams[];
        /**
         * The lockup's normalized VTXO rows `getContractsWithVtxos` serves,
         * keyed by the row's script. Under contract-manager sourcing this is
         * `findLockupVtxos`'s ONLY view of the funding, so a receive test that
         * wants its lockup seen must put its `funded` rows here.
         */
        vtxos?: (script: string) => FakeContractVtxo[];
    } = {},
): FakeContracts => {
    const listeners = new Set<(event: ContractEvent) => void>();
    const created: CreateContractParams[] = [...(over.preexisting ?? [])];
    const retired: { script: string; watch: string }[] = [];
    const rows = new Map<string, string>(created.map((c) => [c.script, c.watch ?? "watched"]));
    return {
        created,
        retired,
        watched: () =>
            [...rows.entries()]
                .filter(([, watch]) => watch !== "retained")
                .map(([script]) => script),
        emit(event: ContractEvent) {
            for (const listener of [...listeners]) listener(event);
        },
        listenerCount: () => listeners.size,
        async createContract(params: CreateContractParams) {
            if (over.failCreate?.()) throw new Error("contract repository unavailable");
            created.push(params);
            rows.set(params.script, params.watch ?? "watched");
            return { ...params, state: "active", createdAt: 1 } as Contract;
        },
        async getContracts(filter?: { script?: string }) {
            if (over.failRead?.()) throw new Error("contract repository unavailable");
            return created
                .filter((row) => filter?.script === undefined || row.script === filter.script)
                .map((row) => ({ ...row, state: "active", createdAt: 1 }) as Contract);
        },
        async getContractsWithVtxos(filter?: { script?: string }) {
            if (over.failVtxosRead?.() || over.failRead?.())
                throw new Error("contract repository unavailable");
            const matched = created
                .filter((row) => filter?.script === undefined || row.script === filter.script)
                .map((row) => ({ ...row, state: "active", createdAt: 1 }) as Contract);
            return matched.map((contract) => ({
                contract,
                vtxos: (over.vtxos?.(contract.script) ?? []).map(contractRow),
            }));
        },
        onContractEvent(callback: (event: ContractEvent) => void) {
            listeners.add(callback);
            return () => listeners.delete(callback);
        },
        async setContractWatchState(script: string, watch: string) {
            // A real ContractManager resolves the row first and throws
            // `Contract ${script} not found` when there is none — modelled
            // here, so a test cannot pass by retiring something never written.
            if (!rows.has(script)) {
                throw new Error(`Contract ${script} not found`);
            }
            if (over.failRetire?.())
                throw new Error(`Cannot retire ${script}: its last sync failed`);
            rows.set(script, watch);
            retired.push({ script, watch });
        },
    } as unknown as FakeContracts;
};

/** One VTXO as the manager's normalized `ExtendedContractVtxo` row carries
 * it. `recoverable` maps to `isSwept`, the canonical fact the manager holds;
 * `findLockupVtxos` maps it back. */
const contractRow = (v: FakeContractVtxo) => ({
    txid: v.txid,
    vout: v.vout,
    value: v.value,
    isSwept: !!v.recoverable,
    isSpent: !!v.isSpent,
    isPreconfirmed: false,
    isUnrolled: !!v.isUnrolled,
    spentBy: v.spentBy ?? "",
});

/** The lockup as a caller would hand it over for registration: the very
 * covenant object `pushRefundWithoutReceiver` takes, plus the address that was
 * actually funded. */
const LOCKUP_HANDLE = { script: LOCKUP, address: "ark1lockup" };
const LOCKUP_SCRIPT_HEX = hex.encode(LOCKUP.pkScript);

/** A `vtxo_spent` for the lockup, shaped the way the watcher emits one. The
 * `contract` and `vtxos` fields are deliberately junk — nothing in the manager
 * may read them, and a test that filled them in plausibly would hide it. */
const lockupEvent = (
    type: "vtxo_received" | "vtxo_spent",
    contractScript = LOCKUP_SCRIPT_HEX,
): ContractEvent =>
    ({ type, contractScript, vtxos: [], contract: {}, timestamp: 1 }) as unknown as ContractEvent;

const watchedScriptEvent = (
    type: "vtxo_received" | "vtxo_spent",
    contractScript = LOCKUP_SCRIPT_HEX,
): ContractEvent => ({ type, contractScript, vtxos: [], timestamp: 1 }) as unknown as ContractEvent;

/**
 * The row the request entrypoints leave behind before the caller funds —
 * the shape a monitored swap resumes from when the manager never wrote one
 * itself. The DEFAULT contract fake carries one per corridor script, because
 * under contract-manager sourcing the row is `findLockupVtxos`'s only book
 * and a fixture without it would model "the swap was never registered", which
 * is what `ensureRegistered` loudly reports.
 */
const lockupRowParams = (scriptHex: string, address = "ark1lockup"): CreateContractParams => ({
    type: SWAP_LOCKUP_CONTRACT_TYPE,
    params: {},
    script: scriptHex,
    address,
});

/** The preconditioned rows the manager() default serves a fixture without a
 * `lockup` handle: both the send and the receive script are already written. */
const REGISTERED_LOCKUP_ROWS = (): CreateContractParams[] => [
    lockupRowParams(LOCKUP_SCRIPT_HEX),
    lockupRowParams(hex.encode(RECEIVE_LOCKUP.pkScript)),
];

/** A manager wired to the given seams, never started — the tests drive `poll()`
 * so nothing depends on a timer. */
const manager = (input: {
    indexer?: LockupSpendIndexer;
    chain?: ChainSource;
    contracts?: SwapContractRegistry;
    repository?: RfqSwapRecordStore;
    now: number | (() => number);
    spies: Spies;
    enableAutoActions?: boolean;
    /** What to install instead of the full spy set — a half-wired
     * installation, which only the relaxed type makes expressible. */
    install?: AvailableRfqSwapManagerCallbacks;
}): RfqSwapManager => {
    const m = new RfqSwapManager(
        {
            indexer: input.indexer ?? fakeIndexer({ vtxos: unspent() }),
            chain: input.chain,
            contracts: input.contracts ?? fakeContracts({ preexisting: REGISTERED_LOCKUP_ROWS() }),
            repository: input.repository,
        },
        {
            now: typeof input.now === "function" ? input.now : () => input.now as number,
            enableAutoActions: input.enableAutoActions,
            events: { onActionExecuted: (_s, a) => input.spies.actions.push(a) },
        },
    );
    m.setCallbacks(input.install ?? input.spies.callbacks);
    return m;
};

/** The spy set minus one claim. */
const without = (
    s: Spies,
    key: "claimOnchain" | "claimLockup",
): AvailableRfqSwapManagerCallbacks => {
    const relaxed: AvailableRfqSwapManagerCallbacks = { ...s.callbacks };
    delete relaxed[key];
    return relaxed;
};

describe("nextOnchainAction", () => {
    const at = (phase: Parameters<typeof nextOnchainAction>[0]["phase"], now: number) =>
        nextOnchainAction({ phase, htlcLocktime: HTLC_LOCKTIME, now });

    it("waits while the fill is missing or shallow", () => {
        expect(at({ phase: "unfunded" }, SAFE_NOW)).toBe("wait");
        expect(at({ phase: "awaiting_confirmations", utxo: FILL }, SAFE_NOW)).toBe("wait");
    });

    it("claims a confirmed fill while the window is open", () => {
        expect(at({ phase: "claimable", utxo: FILL }, SAFE_NOW)).toBe("claim");
    });

    it("refuses to claim inside the margin, though the phase still says claimable", () => {
        // THE trap. classifyOnchainHtlc reports `claimable` right up until
        // median-time-past reaches refundLocktime, but claimOnchainFill refuses
        // from ONCHAIN_CLAIM_MARGIN_SECONDS before it — so driving straight off
        // the phase would spend that whole margin throwing claim_window_closed
        // at every poll and never fall back to the Arkade refund.
        const inside = HTLC_LOCKTIME - ONCHAIN_CLAIM_MARGIN_SECONDS + 1;
        expect(at({ phase: "claimable", utxo: FILL }, inside)).toBe("claim_window_closed");
        // and the boundary itself is still claimable
        expect(
            at({ phase: "claimable", utxo: FILL }, HTLC_LOCKTIME - ONCHAIN_CLAIM_MARGIN_SECONDS),
        ).toBe("claim");
    });

    it("never claims once the solver's refund leaf has matured", () => {
        expect(at({ phase: "refundable", utxo: FILL }, SAFE_NOW)).toBe("claim_window_closed");
    });

    it("reports a settled L1 half as claimed or swept", () => {
        expect(at({ phase: "claimed", txid: "ab".repeat(32), preimage: PREIMAGE }, SAFE_NOW)).toBe(
            "claimed",
        );
        expect(at({ phase: "swept", txid: "ab".repeat(32) }, SAFE_NOW)).toBe("swept");
    });
});

describe("RfqSwapManager — resolution is read off chain, and only proof counts", () => {
    /** One pass over a lightning-send swap against the given lockup state. */
    const resolve = async (indexer: LockupSpendIndexer, now = SAFE_NOW) => {
        const s = spies();
        const swap = lightningSwap();
        const m = manager({ indexer, now, spies: s });
        await m.addSwap(swap);
        await m.poll();
        return { swap, s };
    };

    it("settles on a preimage that hashes to the payment hash", async () => {
        const { swap, s } = await resolve(
            fakeIndexer({ vtxos: spentBy(CLAIM_SPEND.txid), txs: [CLAIM_SPEND] }),
        );
        expect(swap.state).toBe("settled");
        expect(s.refunds).toHaveLength(0);
    });

    it("reads the preimage out of the raw witness stack too, not only the Ark field", async () => {
        // A claim may carry P in `finalScriptWitness` rather than in Ark's
        // proprietary ConditionWitness field; both are searched, because
        // reading only one would miss a real settlement.
        const spend = spendOfLockup({ finalWitness: [PREIMAGE, new Uint8Array([1])] });
        const { swap } = await resolve(fakeIndexer({ vtxos: spentBy(spend.txid), txs: [spend] }));
        expect(swap.state).toBe("settled");
    });

    it("does NOT settle on a preimage-shaped item that hashes to something else", async () => {
        // THE security property. A matching witness SHAPE is not proof — a
        // 32-byte item is just bytes until it hashes to the payment hash. Read
        // permissively, this would tell a trader their Lightning payment landed
        // when the money actually came back.
        const impostor = new Uint8Array(32).fill(8);
        expect(paymentHashOf(impostor)).not.toBe(PAYMENT_HASH);
        const spend = spendOfLockup({
            conditionWitness: [impostor],
            finalWitness: [impostor, new Uint8Array(32).fill(9)],
        });
        const { swap } = await resolve(fakeIndexer({ vtxos: spentBy(spend.txid), txs: [spend] }));
        expect(swap.state).toBe("pending");
    });

    it("reads a refund leaf carrying no preimage as a refund", async () => {
        const spend = spendOfLockup({ leaf: "refundWithoutReceiver" });
        const { swap } = await resolve(
            fakeIndexer({ vtxos: spentBy(spend.txid), txs: [spend] }),
            REFUND_LOCKTIME + 1,
        );
        expect(swap.state).toBe("refunded");
    });

    it("does not finalize a refund leaf observed before the locktime", async () => {
        const spend = spendOfLockup({ leaf: "refundWithoutReceiver" });
        const { swap, s } = await resolve(
            fakeIndexer({ vtxos: spentBy(spend.txid), txs: [spend] }),
        );
        expect(swap.state).toBe("pending");
        expect(swap.lockupSpendTxids).toBeUndefined();
        expect(s.refunds).toHaveLength(0);
    });

    it("finalizes a nonInteractiveRefund observed before the locktime", async () => {
        // The one leaf the solver can push alone before the locktime.
        const spend = spendOfLockup({ leaf: "nonInteractiveRefund" });
        const swap = lightningSwap({
            lockup: { script: LOCKUP, address: LOCKUP.address("tark", key(3)).encode() },
        });
        const m = manager({
            indexer: fakeIndexer({ vtxos: spentBy(spend.txid), txs: [spend] }),
            now: SAFE_NOW,
            spies: spies(),
        });
        await m.addSwap(swap);
        await m.poll();
        expect(swap.state).toBe("refunded");
    });

    it("keeps driving an onchain send's L1 claim past a pre-locktime refund read", async () => {
        const spend = spendOfLockup({ leaf: "refundWithoutReceiver" });
        const s = spies();
        const swap = onchainSwap();
        const m = manager({
            indexer: fakeIndexer({ vtxos: spentBy(spend.txid), txs: [spend] }),
            chain: fakeChain({ utxos: [FILL], mtp: SAFE_NOW }),
            now: SAFE_NOW,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();

        expect(swap.state).toBe("claimed");
        expect(swap.lockupSpendTxids).toBeUndefined();
        expect(s.claims).toHaveLength(1);
        expect(s.refunds).toHaveLength(0);
        expect(await m.hasSwap(RFQ_ID)).toBe(true);
    });

    it("finalizes an onchain send's nonInteractiveRefund before the locktime", async () => {
        const spend = spendOfLockup({ leaf: "nonInteractiveRefund" });
        const swap = onchainSwap({
            lockup: { script: LOCKUP, address: LOCKUP.address("tark", key(3)).encode() },
        });
        const m = manager({
            indexer: fakeIndexer({ vtxos: spentBy(spend.txid), txs: [spend] }),
            chain: fakeChain({ utxos: [], mtp: SAFE_NOW }),
            now: SAFE_NOW,
            spies: spies(),
        });
        await m.addSwap(swap);
        await m.poll();

        expect(swap.state).toBe("refunded");
    });

    it("ignores a preimage attached to a spend of somebody else's outpoint", async () => {
        // The witness only counts when it is on the input that spends OUR
        // lockup output; a tx that reveals P against a different outpoint says
        // nothing about this swap's lockup.
        const spend = spendOfLockup({ conditionWitness: [PREIMAGE] });
        const vtxos = [{ txid: "77".repeat(32), vout: 3, spentBy: spend.txid }];
        const { swap } = await resolve(fakeIndexer({ vtxos, txs: [spend] }));
        expect(swap.state).toBe("pending");
    });

    it("keeps an incomplete claim pending and settles after its witness arrives", async () => {
        const pending = spendOfLockup();
        expect(pending.txid).toBe(CLAIM_SPEND.txid);
        const state = { vtxos: spentBy(pending.txid), txs: [pending] };
        const s = spies();
        const swap = lightningSwap();
        const m = manager({ indexer: fakeIndexer(state), now: SAFE_NOW, spies: s });
        await m.addSwap(swap);
        await m.poll();
        expect(swap.state).toBe("pending");

        state.txs = [CLAIM_SPEND];
        await m.poll();
        expect(swap.state).toBe("settled");
        expect(s.refunds).toHaveLength(0);
    });

    it("leaves an unspent lockup pending, and asks nobody", async () => {
        const indexer = fakeIndexer({ vtxos: unspent() });
        const { swap } = await resolve(indexer);
        expect(swap.state).toBe("pending");
        // nothing spent, so no spend to look up
        expect(indexer.txLookups).toHaveLength(0);
    });

    it("treats an indexer that cannot answer as nothing learned, never as resolved", async () => {
        const { swap } = await resolve(fakeIndexer({ fail: true }));
        expect(swap.state).toBe("pending");
    });

    it("does not read an output spent by nothing it can name as still funded", async () => {
        // The wire contract permits `isSpent: true` with an EMPTY `spentBy`, so
        // testing `spentBy` alone would call a lockup that is gone "still
        // there" — the exact misclassification the SDK's own `isVtxoSpent`
        // unions three facts to avoid. There is no witness to verify here, so
        // the honest answer is `unknown`, never `returned`.
        const indexer = fakeIndexer({ vtxos: [spentUnnamed()] });
        const { swap } = await resolve(indexer);
        expect(swap.state).toBe("pending");
        // nothing named, so there was nothing to go and fetch
        expect(indexer.txLookups).toEqual([[]]);
    });

    it("still finds the claim when a sibling output was spent by nothing it can name", async () => {
        // Two funded outputs: one claimed, one spent with no `spentBy` to
        // follow. Reading the unnamed one as "still funded" would abandon the
        // search and miss a settlement that is sitting right there, proven.
        const indexer = fakeIndexer({
            vtxos: [...spentBy(CLAIM_SPEND.txid), spentUnnamed()],
            txs: [CLAIM_SPEND],
        });
        const { swap } = await resolve(indexer);
        expect(swap.state).toBe("settled");
    });

    it("does not read a lockup that is not visible yet as one that came back", async () => {
        // No outputs at the script at all — a swap added a moment before its
        // funding vtxo is indexed, or an indexer still catching up. Nothing was
        // spent, so nothing came back; calling this `refunded` would drop a
        // freshly funded swap out of monitoring and tell the trader their money
        // is home when it is sitting at the lockup.
        const indexer = fakeIndexer({ vtxos: [] });
        const { swap } = await resolve(indexer);
        expect(swap.state).toBe("pending");
        expect(indexer.txLookups).toHaveLength(0);
    });

    it("does not call a lockup refunded when the spend itself is not observable", async () => {
        // `getVirtualTxs` may legitimately return fewer transactions than were
        // asked for. An unobservable spend is `unknown`, not proof of anything
        // — reading it as a refund would report the wrong outcome for a swap
        // that in fact settled.
        const indexer = fakeIndexer({ vtxos: spentBy(CLAIM_SPEND.txid), txs: [] });
        const { swap } = await resolve(indexer);
        expect(swap.state).toBe("pending");
        expect(indexer.txLookups).toEqual([[CLAIM_SPEND.txid]]);
    });

    it("still refunds a lockup that is funded past the deadline, whatever the negotiation did", async () => {
        // There is no negotiation state to consult any more, and that is the
        // point: `refused`, `expired` and `stuck` never ended a swap that still
        // had sats at the lockup, and now nothing but the lockup can.
        const { swap, s } = await resolve(fakeIndexer({ vtxos: unspent() }), REFUND_LOCKTIME + 1);
        expect(swap.state).toBe("refunded");
        expect(s.refunds).toEqual([RFQ_ID]);
    });

    it("keeps a swap whose refund left outputs behind until a later pass takes them", async () => {
        let left = 3;
        const s = spies({
            refund: async () => ({ txid: "ee".repeat(32), amount: 100_000, left }),
        });
        const swap = lightningSwap();
        const m = manager({
            indexer: fakeIndexer({ vtxos: unspent() }),
            now: REFUND_LOCKTIME + 1,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();
        expect(swap.state).not.toBe("refunded");

        left = 0;
        await m.poll();
        expect(swap.state).toBe("refunded");
        expect(s.refunds).toEqual([RFQ_ID, RFQ_ID]);
    });

    it("does not let an unreachable indexer block the refund gate", async () => {
        // The gate depends on `refundLocktime` alone, and that timelock is not
        // something an outage can move — so an indexer that cannot answer must
        // not be able to strand the lockup.
        const { swap, s } = await resolve(fakeIndexer({ fail: true }), REFUND_LOCKTIME + 1);
        expect(swap.state).toBe("refunded");
        expect(s.refunds).toEqual([RFQ_ID]);
    });

    it("watches the lockup by its own script", async () => {
        const indexer = fakeIndexer({ vtxos: unspent() });
        const seen: (string[] | undefined)[] = [];
        const original = indexer.getVtxos.bind(indexer);
        indexer.getVtxos = async (opts?: { scripts?: string[] }) => {
            seen.push(opts?.scripts);
            return original(opts as never);
        };
        await resolve(indexer);
        expect(seen).toEqual([[hex.encode(LOCKUP.pkScript)]]);
    });
});

describe("RfqSwapManager — the onchain-send L1 half", () => {
    it("claims a confirmed fill and records the txid", async () => {
        const s = spies();
        const swap = onchainSwap();
        const m = manager({
            chain: fakeChain({ utxos: [FILL], mtp: SAFE_NOW }),
            now: SAFE_NOW,
            spies: s,
        });
        await m.start([swap]);
        await m.stop();

        expect(s.claims).toHaveLength(1);
        expect(s.claims[0].utxo.txid).toBe(FILL.txid);
        expect(swap.state).toBe("claimed");
        expect(swap.claimTxid).toBe("dd".repeat(32));
        expect(s.actions).toEqual(["claimOnchain"]);
    });

    it("refuses to publish the preimage for a dust-funded fill", async () => {
        const s = spies();
        const swap = onchainSwap();
        const m = manager({
            chain: fakeChain({ utxos: [{ ...FILL, amount: 330n }], mtp: SAFE_NOW }),
            now: SAFE_NOW,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();

        expect(s.claims).toHaveLength(0);
        expect(swap.state).toBe("needs_counterparty");
        expect(swap.blockedReason).toMatch(/330 sats, below the agreed 100000/);
        // not terminal: the solver can still top the fill up
        expect(await m.hasSwap(RFQ_ID)).toBe(true);
    });

    it("refuses a record whose expectedAmount cannot be compared against", async () => {
        for (const expectedAmount of [Number.NaN, undefined as unknown as number, 0, -1]) {
            const s = spies();
            const swap = onchainSwap({ expectedAmount });
            const m = manager({
                chain: fakeChain({ utxos: [{ ...FILL, amount: 1n }], mtp: SAFE_NOW }),
                now: SAFE_NOW,
                spies: s,
            });
            await m.addSwap(swap);
            await m.poll();

            expect(s.claims).toHaveLength(0);
            expect(swap.state).toBe("needs_counterparty");
            expect(swap.blockedReason).toMatch(/not a positive number of sats/);
        }
    });

    it("does not claim inside the margin, and does not refund early either", async () => {
        const s = spies();
        const inside = HTLC_LOCKTIME - ONCHAIN_CLAIM_MARGIN_SECONDS + 60;
        const swap = onchainSwap();
        const m = manager({
            // still `claimable` as far as the phase is concerned
            chain: fakeChain({ utxos: [FILL], mtp: inside }),
            now: inside,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();

        expect(s.claims).toHaveLength(0);
        expect(s.refunds).toHaveLength(0); // the Arkade window has not opened
        expect(swap.state).toBe("pending");
    });

    it("never claims from `refundable`, and takes the lockup back instead", async () => {
        const s = spies();
        const past = REFUND_LOCKTIME + 60;
        const swap = onchainSwap();
        const m = manager({
            chain: fakeChain({ utxos: [FILL], mtp: HTLC_LOCKTIME + 1 }),
            now: past,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();

        expect(s.claims).toHaveLength(0);
        expect(s.refunds).toEqual([RFQ_ID]);
        expect(swap.state).toBe("refunded");
        expect(swap.refundTxid).toBe("ee".repeat(32));
    });

    it("remembers the fill's outpoint and value, so a spent HTLC is still claimable", async () => {
        const s = spies();
        const chain = fakeChain({ utxos: [FILL], mtp: SAFE_NOW });
        const swap = onchainSwap();
        const m = manager({
            chain,
            now: SAFE_NOW,
            spies: s,
            enableAutoActions: false,
        });
        await m.addSwap(swap);
        await m.poll();
        expect(swap.funding).toEqual({
            txid: FILL.txid,
            vout: FILL.vout,
            amount: Number(FILL.amount),
        });

        // The fill is gone; only the remembered outpoint can tell "spent" from
        // "never funded" — classifyOnchainHtlc looks up the spend only when it
        // is given one.
        const refundSpend = await buildHtlcRefund({
            htlc: htlcOf(),
            utxo: FILL,
            payoutPkScript: PAYOUT,
            feeRateSatVb: 2,
            sign: async (sighash) => schnorr.sign(sighash, priv(3)),
        });
        const swept = fakeChain({ utxos: [], spend: { txHex: refundSpend.txHex } });
        const m2 = manager({
            chain: swept,
            now: SAFE_NOW,
            spies: s,
        });
        await m2.addSwap(swap);
        await m2.poll();
        expect(swept.spendLookups).toEqual([{ txid: FILL.txid, vout: FILL.vout }]);
    });

    it("recovers a claim made before a restart, reading the txid off chain", async () => {
        const s = spies();
        const claimSpend = await buildHtlcClaim({
            htlc: htlcOf(),
            utxo: FILL,
            preimage: PREIMAGE,
            payoutPkScript: PAYOUT,
            feeRateSatVb: 2,
            sign: async (sighash) => schnorr.sign(sighash, priv(1)),
        });
        const swap = onchainSwap({ funding: { txid: FILL.txid, vout: FILL.vout } });
        const m = manager({
            chain: fakeChain({ utxos: [], spend: { txHex: claimSpend.txHex } }),
            now: SAFE_NOW,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();

        expect(swap.state).toBe("claimed");
        expect(swap.claimTxid).toBe(claimSpend.txid);
        expect(s.claims).toHaveLength(0); // nothing to re-broadcast
    });

    it("keeps watching the lockup after a claim, and takes it back if nobody comes", async () => {
        // The trader has its onchain coins, but the Arkade lockup is still
        // funded and still the trader's to recover if the solver never claims.
        const s = spies();
        const swap = onchainSwap({ state: "claimed", claimTxid: "dd".repeat(32) });
        const m = manager({
            chain: fakeChain({ utxos: [] }),
            now: REFUND_LOCKTIME + 60,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();

        expect(s.refunds).toEqual([RFQ_ID]);
        expect(swap.state).toBe("refunded");
    });

    it("reports the solver's own claim of the lockup as settled, not as a refund", async () => {
        // The happy end of an onchain send: the trader took the L1 fill, and
        // the solver then claimed the Arkade lockup with the P that claim
        // published. "The lockup is empty" alone cannot tell that apart from
        // the money coming back — the hash-verified witness can, and calling it
        // a refund would tell the trader the exact opposite of what happened.
        const s = spies();
        const swap = onchainSwap({ state: "claimed", claimTxid: "dd".repeat(32) });
        const m = manager({
            indexer: fakeIndexer({ vtxos: spentBy(CLAIM_SPEND.txid), txs: [CLAIM_SPEND] }),
            chain: fakeChain({ utxos: [] }),
            now: REFUND_LOCKTIME + 60,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();

        expect(swap.state).toBe("settled");
        expect(s.refunds).toHaveLength(0);
    });

    it("still refunds a swap the solver never filled at all", async () => {
        // `unfunded` at refundLocktime means the solver never came — the one
        // case a manager that treats "keep waiting for the fill" as the end of
        // the pass would sit on forever with the lockup stranded.
        const s = spies();
        const swap = onchainSwap();
        const m = manager({
            chain: fakeChain({ utxos: [] }),
            now: REFUND_LOCKTIME + 60,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();

        expect(swap.state).toBe("refunded");
        expect(s.refunds).toEqual([RFQ_ID]);
    });

    it("claims even while the Arkade indexer is down", async () => {
        // The L1 claim is on a consensus deadline; no other service's uptime
        // has any bearing on it, so a failing indexer must not stall the pass.
        const s = spies();
        const swap = onchainSwap();
        const m = manager({
            indexer: fakeIndexer({ fail: true }),
            chain: fakeChain({ utxos: [FILL], mtp: SAFE_NOW }),
            now: SAFE_NOW,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();

        expect(s.claims).toHaveLength(1);
        expect(swap.state).toBe("claimed");
    });

    it("fails loudly when asked to watch an onchain swap with no ChainSource", async () => {
        const s = spies();
        const swap = onchainSwap();
        const failures: string[] = [];
        const completed: RfqSwap[] = [];
        const m = new RfqSwapManager(
            {
                indexer: fakeIndexer({ vtxos: unspent() }),
                // A covenant-less fixture models "the request path wrote the
                // row before funding", so the registration attempt finds it.
                contracts: fakeContracts({
                    preexisting: [lockupRowParams(hex.encode(LOCKUP.pkScript))],
                }),
            },
            {
                now: () => SAFE_NOW,
                events: {
                    onSwapFailed: (_s, e) => failures.push(e.message),
                    onSwapCompleted: (s2) => completed.push(s2),
                },
            },
        );
        m.setCallbacks(s.callbacks);
        await m.start([swap]);
        await m.stop();

        expect(swap.state).toBe("failed");
        expect(failures[0]).toMatch(/ChainSource/);
        expect(await m.hasSwap(RFQ_ID)).toBe(false);
        // and NOT through onSwapCompleted: a listener by that name firing on a
        // failure is a trap this manager avoids
        expect(completed).toHaveLength(0);
    });

    it("treats a chain read that failed as nothing learned, not as an answer", async () => {
        const s = spies();
        const swap = onchainSwap();
        const m = manager({
            chain: fakeChain({ failUtxos: true }),
            now: SAFE_NOW,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();

        expect(swap.state).toBe("pending");
        expect(s.claims).toHaveLength(0);
    });

    it("still takes the lockup back while the chain is unreachable", async () => {
        // The refund gate depends on `refundLocktime` alone, and the timelock
        // order puts that well after the L1 window shuts — so an esplora
        // outage must not be able to strand the lockup.
        const s = spies();
        const swap = onchainSwap();
        const m = manager({
            chain: fakeChain({ failUtxos: true }),
            now: REFUND_LOCKTIME + 60,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();

        expect(swap.state).toBe("refunded");
        expect(s.refunds).toEqual([RFQ_ID]);
    });
});

/** An `arkade -> onchain` send pays out on L1, and a transaction in the mempool is not
 * a payout: the solver reads P off that claim, takes the lockup with it, and can replace
 * the claim with its own refund once median-time-past opens its leaf — taking both sides
 * from a trader whose wallet already said "settled". */
describe("RfqSwapManager — an onchain-send payout that has not confirmed", () => {
    const lockupTaken = () => fakeIndexer({ vtxos: spentBy(CLAIM_SPEND.txid), txs: [CLAIM_SPEND] });

    const ourClaim = () =>
        buildHtlcClaim({
            htlc: htlcOf(),
            utxo: FILL,
            preimage: PREIMAGE,
            payoutPkScript: PAYOUT,
            feeRateSatVb: 1,
            sign: async (sighash) => schnorr.sign(sighash, priv(1)),
        });

    const solversRefund = () =>
        buildHtlcRefund({
            htlc: htlcOf(),
            utxo: FILL,
            payoutPkScript: PAYOUT,
            feeRateSatVb: 20,
            sign: async (sighash) => schnorr.sign(sighash, priv(3)),
        });

    const claimedSwap = (over: Partial<OnchainSendSwap> = {}): OnchainSendSwap =>
        onchainSwap({
            state: "claimed",
            funding: { txid: FILL.txid, vout: FILL.vout, amount: Number(FILL.amount) },
            claimFeeRateSatVb: 1,
            claimBroadcastAt: SAFE_NOW,
            ...over,
        });

    it("does not settle while the trader's own claim is still in the mempool", async () => {
        const claim = await ourClaim();
        const s = spies();
        const swap = claimedSwap({ claimTxid: claim.txid });
        const m = manager({
            indexer: lockupTaken(),
            chain: fakeChain({
                utxos: [],
                spend: { txHex: claim.txHex },
                status: { [claim.txid]: false },
            }),
            now: SAFE_NOW,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();

        expect(swap.state).toBe("claimed");
        expect(isRfqSwapTerminal(swap.state)).toBe(false);
        expect(await m.hasSwap(RFQ_ID)).toBe(true);
    });

    it("settles once that claim confirms", async () => {
        const claim = await ourClaim();
        const s = spies();
        const swap = claimedSwap({ claimTxid: claim.txid });
        const m = manager({
            indexer: lockupTaken(),
            chain: fakeChain({
                utxos: [],
                spend: { txHex: claim.txHex },
                status: { [claim.txid]: true },
            }),
            now: SAFE_NOW,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();

        expect(swap.state).toBe("settled");
        expect(await m.hasSwap(RFQ_ID)).toBe(false);
    });

    it("does not settle on a claim the record lost to a crash before its save", async () => {
        // Fill seen, claim broadcast and spent it, process gone before the write: the record
        // names neither, so the HTLC reads back unfunded and no txid can be asked about.
        const swap = onchainSwap({ state: "claimable" });
        const m = manager({
            indexer: lockupTaken(),
            chain: fakeChain({ utxos: [], mtp: SAFE_NOW, status: {} }),
            now: SAFE_NOW,
            spies: spies(),
        });
        await m.addSwap(swap);
        await m.poll();

        expect(isRfqSwapTerminal(swap.state)).toBe(false);
        expect(await m.hasSwap(RFQ_ID)).toBe(true);
    });

    it("settles on a confirmed claim of a fill it never saw, found in the history", async () => {
        const claim = await ourClaim();
        const swap = onchainSwap();
        const m = manager({
            indexer: lockupTaken(),
            chain: fakeChain({
                utxos: [],
                fundings: [FILL],
                spend: { txHex: claim.txHex },
                status: { [claim.txid]: true },
            }),
            now: SAFE_NOW,
            spies: spies(),
        });
        await m.addSwap(swap);
        await m.poll();

        expect(swap.state).toBe("settled");
        expect(swap.claimTxid).toBe(claim.txid);
    });

    it("holds a claim found in the history as claimed until it confirms", async () => {
        const claim = await ourClaim();
        const state: Parameters<typeof fakeChain>[0] = {
            utxos: [],
            fundings: [FILL],
            spend: { txHex: claim.txHex },
            status: { [claim.txid]: false },
        };
        const swap = onchainSwap();
        const m = manager({
            indexer: lockupTaken(),
            chain: fakeChain(state),
            now: SAFE_NOW,
            spies: spies(),
        });
        await m.addSwap(swap);
        await m.poll();

        expect(swap.state).toBe("claimed");
        expect(await m.hasSwap(RFQ_ID)).toBe(true);

        state.status = { [claim.txid]: true };
        await m.poll();

        expect(swap.state).toBe("settled");
    });

    const REPLACED = { ...FILL, txid: "44".repeat(32) };
    const DECOY = { ...FILL, txid: "22".repeat(32), amount: BigInt(400) };

    it.each<[string, ChainUtxo, ChainUtxo[]]>([
        ["a fill the solver has since replaced", REPLACED, []],
        ["a decoy still at the script", DECOY, [DECOY]],
    ])("finds the claimed fill past %s on record", async (_name, stored, utxos) => {
        const claim = await ourClaim();
        const chain = fakeChain({
            utxos,
            fundings: [...utxos, FILL],
            mtp: SAFE_NOW,
            status: { [claim.txid]: true },
        });
        chain.getSpendingTx = async (txid) => (txid === FILL.txid ? { txHex: claim.txHex } : null);
        const swap = onchainSwap({
            funding: { txid: stored.txid, vout: stored.vout, amount: Number(stored.amount) },
        });
        const m = manager({ indexer: lockupTaken(), chain, now: SAFE_NOW, spies: spies() });
        await m.addSwap(swap);
        await m.poll();

        expect(swap.state).toBe("settled");
        expect(swap.claimTxid).toBe(claim.txid);
    });

    const onReplaced = {
        funding: { txid: REPLACED.txid, vout: REPLACED.vout, amount: Number(REPLACED.amount) },
        claimAttempts: [
            {
                txid: REPLACED.txid,
                vout: REPLACED.vout,
                amount: Number(REPLACED.amount),
                broadcastAt: SAFE_NOW,
            },
        ],
    };

    it.each<[string, Partial<OnchainSendSwap>]>([
        ["an attempt that never went out", onReplaced],
        [
            "a claim that went with it",
            {
                ...onReplaced,
                state: "claimed",
                claimTxid: "55".repeat(32),
                claimSubmittedAt: SAFE_NOW,
            },
        ],
    ])("finds the claimed fill past a replaced one with %s", async (_name, over) => {
        const claim = await ourClaim();
        const chain = fakeChain({
            utxos: [],
            fundings: [FILL],
            mtp: SAFE_NOW,
            status: { [claim.txid]: true },
        });
        chain.getSpendingTx = async (txid) => (txid === FILL.txid ? { txHex: claim.txHex } : null);
        const swap = onchainSwap(over);
        const m = manager({ indexer: lockupTaken(), chain, now: SAFE_NOW, spies: spies() });
        await m.addSwap(swap);
        await m.poll();

        expect(swap.state).toBe("settled");
        expect(swap.claimTxid).toBe(claim.txid);
    });

    it("waits the bump interval before replacing a claim it found in the history", async () => {
        const claim = await ourClaim();
        let now = SAFE_NOW;
        const s = spies();
        const swap = onchainSwap();
        const m = manager({
            indexer: lockupTaken(),
            chain: fakeChain({
                utxos: [],
                fundings: [FILL],
                spend: { txHex: claim.txHex },
                status: { [claim.txid]: false },
            }),
            now: () => now,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();

        expect(s.claims).toHaveLength(0);
        // The rate a replacement has to outbid.
        expect(swap.claimFeeRateSatVb).toBe(1);

        now += ONCHAIN_CLAIM_BUMP_SECONDS;
        await m.poll();

        expect(s.claims.map(({ options }) => options)).toEqual([{ bump: true }]);
    });

    it("never replaces a covenant claim it found in the history", async () => {
        const claim = await ourClaim();
        const s = spies();
        const swap = onchainSwap({
            htlc: { ...htlcOf(), covenant: {} } as unknown as OnchainSendSwap["htlc"],
        });
        const m = manager({
            indexer: lockupTaken(),
            chain: fakeChain({
                utxos: [],
                fundings: [FILL],
                spend: { txHex: claim.txHex },
                status: { [claim.txid]: false },
            }),
            now: SAFE_NOW,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();

        expect(swap.claimTxid).toBe(claim.txid);
        expect(s.claims).toHaveLength(0);
    });

    it("settles on the solver's claim alone when the chain source cannot answer", async () => {
        const claim = await ourClaim();
        const swap = claimedSwap({ claimTxid: claim.txid });
        const m = manager({
            indexer: lockupTaken(),
            chain: fakeChain({ utxos: [], spend: { txHex: claim.txHex } }),
            now: SAFE_NOW,
            spies: spies(),
        });
        await m.addSwap(swap);
        await m.poll();

        expect(swap.state).toBe("settled");
    });

    it("does not report the payout decided while the claim is unconfirmed", async () => {
        const claim = await ourClaim();
        const swap = claimedSwap({ claimTxid: claim.txid });
        const m = manager({
            indexer: lockupTaken(),
            chain: fakeChain({
                utxos: [],
                spend: { txHex: claim.txHex },
                status: { [claim.txid]: false },
            }),
            now: SAFE_NOW,
            spies: spies(),
        });
        m["monitored"].set(swap.rfqId, swap);
        let decided: unknown = null;
        const waiting = m.waitForSwapCompletion(RFQ_ID).then((outcome) => (decided = outcome));
        await m.poll();
        await Promise.resolve();

        expect(decided).toBeNull();
        void waiting;
    });

    it("re-broadcasts a claim the chain has forgotten, while the fill is unspent again", async () => {
        const s = spies();
        const swap = claimedSwap({ claimTxid: "ef".repeat(32) });
        const m = manager({
            chain: fakeChain({ utxos: [FILL], mtp: SAFE_NOW, status: {} }),
            now: SAFE_NOW,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();

        expect(s.claims).toHaveLength(1);
        expect(s.claims[0].utxo.txid).toBe(FILL.txid);
        expect(s.claims[0].options).toBeUndefined();
        expect(swap.claimTxid).toBe("dd".repeat(32));
        expect(swap.state).toBe("claimed");
    });

    it("re-broadcasts a claim whose status the chain cannot read", async () => {
        const s = spies();
        const swap = claimedSwap({ claimTxid: "ef".repeat(32) });
        const m = manager({
            chain: fakeChain({ utxos: [FILL], mtp: SAFE_NOW, status: {}, failStatus: true }),
            now: SAFE_NOW,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();

        expect(s.claims).toHaveLength(1);
        expect(swap.claimTxid).toBe("dd".repeat(32));
    });

    it("does not settle on a claim whose status the chain cannot read", async () => {
        const claim = await ourClaim();
        const swap = claimedSwap({ claimTxid: claim.txid });
        const m = manager({
            indexer: lockupTaken(),
            chain: fakeChain({
                utxos: [],
                spend: { txHex: claim.txHex },
                status: { [claim.txid]: true },
                failStatus: true,
            }),
            now: SAFE_NOW,
            spies: spies(),
        });
        await m.addSwap(swap);
        await m.poll();

        expect(swap.state).toBe("claimed");
    });

    it("re-broadcasts a forgotten claim at a higher fee when a bump is due too", async () => {
        const s = spies();
        const swap = claimedSwap({
            claimTxid: "ef".repeat(32),
            claimBroadcastAt: SAFE_NOW - ONCHAIN_CLAIM_BUMP_SECONDS,
        });
        const m = manager({
            chain: fakeChain({ utxos: [FILL], mtp: SAFE_NOW, status: {} }),
            now: SAFE_NOW,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();

        expect(s.claims).toHaveLength(1);
        expect(s.claims[0].options).toEqual({ bump: true });
    });

    it("re-publishes a forgotten claim past the refund leaf, racing the solver", async () => {
        const s = spies();
        const swap = claimedSwap({ claimTxid: "ef".repeat(32) });
        const m = manager({
            // `claim_window_closed` for a FIRST claim; this one already published P.
            chain: fakeChain({ utxos: [FILL], mtp: HTLC_LOCKTIME + 1, status: {} }),
            now: SAFE_NOW,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();

        expect(s.claims).toHaveLength(1);
        expect(swap.claimTxid).toBe("dd".repeat(32));
    });

    it("replaces a claim the backend still lists, once the bump interval passes", async () => {
        let now = SAFE_NOW;
        const s = spies();
        const swap = claimedSwap({ claimTxid: "ef".repeat(32) });
        const m = manager({
            chain: fakeChain({
                utxos: [FILL],
                mtp: SAFE_NOW,
                status: { ["ef".repeat(32)]: false },
            }),
            now: () => now,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();
        expect(s.claims).toHaveLength(0);

        now = SAFE_NOW + ONCHAIN_CLAIM_BUMP_SECONDS;
        await m.poll();

        expect(s.claims).toHaveLength(1);
        expect(s.claims[0].options).toEqual({ bump: true });
        expect(swap.claimBroadcastAt).toBe(now);
    });

    it("settles on whichever version of the claim confirmed, not the last broadcast", async () => {
        const claim = await ourClaim();
        const s = spies();
        const swap = claimedSwap({
            claimTxid: "dd".repeat(32),
            claimBroadcastAt: SAFE_NOW - ONCHAIN_CLAIM_BUMP_SECONDS,
        });
        const m = manager({
            indexer: lockupTaken(),
            chain: fakeChain({
                utxos: [],
                spend: { txHex: claim.txHex },
                status: { [claim.txid]: true },
            }),
            now: SAFE_NOW,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();

        expect(swap.claimTxid).toBe(claim.txid);
        expect(swap.state).toBe("settled");
        expect(s.claims).toHaveLength(0);
    });

    it("leaves a claim the chain still knows alone inside the interval", async () => {
        const s = spies();
        const swap = claimedSwap({ claimTxid: "ef".repeat(32) });
        const m = manager({
            chain: fakeChain({
                utxos: [FILL],
                mtp: SAFE_NOW,
                status: { ["ef".repeat(32)]: false },
            }),
            now: SAFE_NOW,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();

        expect(s.claims).toHaveLength(0);
    });

    it("replaces an unconfirmed claim at a higher fee once the bump interval passes", async () => {
        const claim = await ourClaim();
        const s = spies();
        const swap = claimedSwap({
            claimTxid: claim.txid,
            claimBroadcastAt: SAFE_NOW - ONCHAIN_CLAIM_BUMP_SECONDS,
        });
        const m = manager({
            chain: fakeChain({
                utxos: [],
                spend: { txHex: claim.txHex },
                status: { [claim.txid]: false },
            }),
            now: SAFE_NOW,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();

        expect(s.claims).toHaveLength(1);
        expect(s.claims[0].options).toEqual({ bump: true });
        expect(s.claims[0].utxo).toMatchObject({
            txid: FILL.txid,
            vout: FILL.vout,
            amount: FILL.amount,
        });
        expect(swap.claimTxid).toBe("dd".repeat(32));
        expect(swap.claimBroadcastAt).toBe(SAFE_NOW);
    });

    it("leaves an unconfirmed claim alone inside the bump interval", async () => {
        const claim = await ourClaim();
        const s = spies();
        const swap = claimedSwap({
            claimTxid: claim.txid,
            claimBroadcastAt: SAFE_NOW - ONCHAIN_CLAIM_BUMP_SECONDS + 60,
        });
        const m = manager({
            chain: fakeChain({
                utxos: [],
                spend: { txHex: claim.txHex },
                status: { [claim.txid]: false },
            }),
            now: SAFE_NOW,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();

        expect(s.claims).toHaveLength(0);
    });

    it.each([
        ["an unconfirmed decoy", { amount: BigInt(200_000), confirmations: 0 }],
        ["a confirmed dust decoy", { amount: BigInt(400), confirmations: 3 }],
    ])("bumps its claim on the fill it spent, past %s paid to the HTLC", async (_case, decoy) => {
        const claim = await ourClaim();
        const s = spies();
        const swap = claimedSwap({
            claimTxid: claim.txid,
            claimBroadcastAt: SAFE_NOW - ONCHAIN_CLAIM_BUMP_SECONDS,
        });
        const chain = fakeChain({
            utxos: [{ txid: "22".repeat(32), vout: 0, ...decoy }],
            status: { [claim.txid]: false },
        });
        chain.getSpendingTx = async (txid: string) =>
            txid === FILL.txid ? { txHex: claim.txHex } : null;
        const m = manager({ chain, now: SAFE_NOW, spies: s });
        await m.addSwap(swap);
        await m.poll();

        expect(s.claims).toHaveLength(1);
        expect(s.claims[0].options).toEqual({ bump: true });
        expect(s.claims[0].utxo).toMatchObject({ txid: FILL.txid, vout: FILL.vout });
    });

    it.each([
        ["re-claims a full replacement", BigInt(100_000), 1],
        ["never moves its claim onto a smaller output", BigInt(400), 0],
    ])("with its pinned fill gone and unspent, %s", async (_case, amount, claims) => {
        const s = spies();
        const replacement = { txid: "55".repeat(32), vout: 0, amount, confirmations: 3 };
        const m = manager({
            chain: fakeChain({ utxos: [replacement], status: {} }),
            now: SAFE_NOW,
            spies: s,
        });
        await m.addSwap(claimedSwap({ claimTxid: "ee".repeat(32) }));
        await m.poll();

        expect(s.claims).toHaveLength(claims);
        if (claims) expect(s.claims[0].utxo).toMatchObject({ txid: replacement.txid });
    });

    it.each([
        { case: "a pin without an amount", funding: { txid: FILL.txid, vout: FILL.vout } },
        { case: "no pin", funding: undefined },
        {
            case: "an underfunded pin",
            funding: { txid: "55".repeat(32), vout: FILL.vout, amount: 50_000 },
        },
    ])("does not republish an underfunded claim when restored with $case", async ({ funding }) => {
        const s = spies();
        const short = { ...FILL, txid: "55".repeat(32), amount: 50_000n };
        const state = { utxos: [short], status: {} };
        const m = manager({ chain: fakeChain(state), now: SAFE_NOW, spies: s });
        await m.addSwap(claimedSwap({ claimTxid: "ee".repeat(32), funding }));
        await m.poll();

        expect(s.claims).toHaveLength(0);

        state.utxos.push(FILL);
        await m.poll();

        expect(s.claims.map(({ utxo }) => utxo)).toEqual([FILL]);
    });

    it("claims the solver's fill, not dust paid to the HTLC before it", async () => {
        const s = spies();
        const dust = { txid: "44".repeat(32), vout: 0, amount: BigInt(400), confirmations: 3 };
        const chain = fakeChain({ utxos: [dust], mtp: SAFE_NOW });
        const m = manager({ chain, now: SAFE_NOW, spies: s });
        await m.addSwap(onchainSwap());
        await m.poll();

        chain.getScriptUtxos = async () => [dust, FILL];
        await m.poll();

        expect(s.claims).toHaveLength(1);
        expect(s.claims[0].utxo).toMatchObject({ txid: FILL.txid, vout: FILL.vout });
    });

    it("bumps the fill it claimed, after the solver replaced the one it first saw", async () => {
        const claim = await ourClaim();
        let now = SAFE_NOW;
        const s = spies();
        const swap = onchainSwap();
        const chain = fakeChain({
            utxos: [{ ...FILL, txid: "33".repeat(32), confirmations: 0 }],
            mtp: SAFE_NOW,
            status: { [claim.txid]: false, ["dd".repeat(32)]: false },
        });
        const m = manager({ chain, now: () => now, spies: s });
        await m.addSwap(swap);
        await m.poll();

        chain.getScriptUtxos = async () => [FILL];
        await m.poll();
        expect(s.claims).toHaveLength(1);
        expect(s.claims[0].utxo.txid).toBe(FILL.txid);

        chain.getScriptUtxos = async () => [];
        chain.getSpendingTx = async (txid: string) =>
            txid === FILL.txid ? { txHex: claim.txHex } : null;
        now = SAFE_NOW + ONCHAIN_CLAIM_BUMP_SECONDS;
        await m.poll();

        expect(s.claims).toHaveLength(2);
        expect(s.claims[1].options).toEqual({ bump: true });
        expect(s.claims[1].utxo).toMatchObject({ txid: FILL.txid, vout: FILL.vout });
    });

    it("restores and fee-bumps an earlier fill after an acknowledged replacement vanishes", async () => {
        const claim = await ourClaim();
        let now = SAFE_NOW;
        const old = { ...FILL, txid: "33".repeat(32), confirmations: 0 };
        const state = {
            utxos: [old],
            mtp: SAFE_NOW,
            status: { [claim.txid]: false },
        };
        const chain = fakeChain(state);
        const repository = new InMemoryAssetSwapRepository();
        const write = repository.saveRfqSwap.bind(repository);
        let failWrite = false;
        vi.spyOn(repository, "saveRfqSwap").mockImplementation(async (record) => {
            if (failWrite) throw new Error("record store unavailable");
            await write(record);
        });
        let recordAtBroadcast: RfqSwapRecord | undefined;
        const newerClaimTxid = "ab".repeat(32);
        const s = spies({
            async claim() {
                recordAtBroadcast = await repository.getRfqSwap(RFQ_ID);
                state.utxos = [];
                if (s.claims.length > 1) return { txid: newerClaimTxid };
                throw new Error("broadcast response lost");
            },
        });
        const swap = onchainSwap();
        const m = manager({ chain, now: () => now, spies: s, repository });
        await m.addSwap(swap, {
            kind: "onchain_send",
            lockupAddress: LOCKUP.address("tark", key(3)).encode(),
            profile: {
                signer: { signingDescriptor: `tr(${hex.encode(key(13))})` },
                hashlock: { paymentHash: PAYMENT_HASH },
                ...onchainSendProfile({
                    htlc: swap.htlc,
                    htlcParams: {
                        paymentHash: PAYMENT_HASH,
                        claimKey: key(1),
                        refundKey: key(3),
                        refundLocktime: HTLC_LOCKTIME,
                    },
                    l1Network: "regtest",
                    minConfirmations: swap.minConfirmations,
                    expectedAmount: swap.expectedAmount,
                    payoutPkScript: PAYOUT,
                }),
            },
        });
        await m.poll();

        state.utxos = [FILL];
        failWrite = true;
        await m.poll();
        expect(s.claims).toHaveLength(0);

        failWrite = false;
        await m.poll();
        expect(s.claims.map(({ utxo }) => utxo)).toEqual([FILL]);
        expect(swap.claimTxid).toBeUndefined();
        expect(recordAtBroadcast?.profile).toMatchObject({
            funding: { txid: old.txid },
            claimAttempts: [
                {
                    txid: FILL.txid,
                    vout: FILL.vout,
                    amount: Number(FILL.amount),
                    broadcastAt: SAFE_NOW,
                },
            ],
        });
        expect(recordAtBroadcast?.profile.claimTxid).toBeUndefined();

        const newer = { ...FILL, txid: "44".repeat(32) };
        state.utxos = [newer];
        await m.poll();
        expect(s.claims.map(({ utxo }) => utxo)).toEqual([FILL, newer]);
        expect(swap.claimTxid).toBe(newerClaimTxid);
        expect(recordAtBroadcast?.profile.claimAttempts).toMatchObject([
            { txid: newer.txid },
            { txid: FILL.txid },
        ]);

        chain.getSpendingTx = async (txid, vout) => {
            if (txid === newer.txid) throw new Error("newer outpoint lookup unavailable");
            return txid === FILL.txid && vout === FILL.vout ? { txHex: claim.txHex } : null;
        };
        now += ONCHAIN_CLAIM_BUMP_SECONDS;
        const resumedSpies = spies();
        let bumped: Awaited<ReturnType<typeof buildHtlcClaim>> | undefined;
        const resumed = manager({
            chain,
            now,
            spies: resumedSpies,
            repository,
            install: {
                ...resumedSpies.callbacks,
                async claimOnchain(swap, utxo, options) {
                    await resumedSpies.callbacks.claimOnchain(swap, utxo, options);
                    const rate = nextClaimFeeRate({
                        configuredSatVb: 1,
                        utxoAmount: utxo.amount,
                        lastSatVb: swap.claimFeeRateSatVb,
                        bump: options?.bump,
                    });
                    if ("covenant" in swap.htlc) throw new Error("expected the baseline L1 HTLC");
                    bumped = await buildHtlcClaim({
                        htlc: swap.htlc,
                        utxo,
                        preimage: PREIMAGE,
                        payoutPkScript: PAYOUT,
                        feeRateSatVb: rate,
                        sign: async (sighash) => schnorr.sign(sighash, priv(1)),
                    });
                    expect(bumped.payoutAmount).toBeLessThan(claim.payoutAmount);
                    return { txid: bumped.txid, feeRateSatVb: rate };
                },
            },
        });
        const result = await resumed.restoreFromRepository({
            params: async () => VHTLCV2ContractHandler.serializeParams(LOCKUP.options),
        });
        expect(result.failed).toHaveLength(0);
        await resumed.poll();

        expect(resumedSpies.claims).toHaveLength(1);
        expect(resumedSpies.claims[0]).toMatchObject({
            utxo: { txid: FILL.txid, vout: FILL.vout },
            options: { bump: true },
        });
        const stored = await repository.getRfqSwap(RFQ_ID);
        expect(bumped?.txid).toEqual(expect.any(String));
        expect(stored?.profile.claimTxid).toBe(bumped?.txid);
        expect(stored?.profile.claimTxid).not.toBe(claim.txid);
        expect(stored?.profile.claimAttempts).toMatchObject([
            { txid: newer.txid },
            { txid: FILL.txid },
        ]);

        if (!bumped) throw new Error("missing bumped claim");
        const confirmed = bumped;
        state.status[confirmed.txid] = true;
        chain.getSpendingTx = async (txid, vout) =>
            txid === FILL.txid && vout === FILL.vout ? { txHex: confirmed.txHex } : null;
        await resumed.poll();
        expect((await repository.getRfqSwap(RFQ_ID))?.profile.claimAttempts).toBeUndefined();
    });

    it("never bumps a confirmed claim", async () => {
        const claim = await ourClaim();
        const s = spies();
        const swap = claimedSwap({
            claimTxid: claim.txid,
            claimBroadcastAt: SAFE_NOW - ONCHAIN_CLAIM_BUMP_SECONDS,
        });
        const m = manager({
            chain: fakeChain({
                utxos: [],
                spend: { txHex: claim.txHex },
                status: { [claim.txid]: true },
            }),
            now: SAFE_NOW,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();

        expect(s.claims).toHaveLength(0);
    });

    it("ends failed when the solver's refund replaced the claim and took the lockup too", async () => {
        const refund = await solversRefund();
        const s = spies();
        const swap = claimedSwap({ claimTxid: "dd".repeat(32) });
        const m = manager({
            indexer: lockupTaken(),
            chain: fakeChain({ utxos: [], spend: { txHex: refund.txHex }, status: {} }),
            now: SAFE_NOW,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();

        expect(swap.state).toBe("failed");
        expect(swap.failure).toMatch(/refund/);
    });

    it("ends failed on a replaced claim while another output sits at the script", async () => {
        const refund = await solversRefund();
        const s = spies();
        const other = { ...FILL, txid: "22".repeat(32), amount: BigInt(1_000) };
        const swap = onchainSwap({ funding: { txid: other.txid, vout: 0, amount: 1_000 } });
        const chain: Parameters<typeof fakeChain>[0] = { utxos: [other, FILL], status: {} };
        const m = manager({
            indexer: lockupTaken(),
            chain: fakeChain(chain),
            now: SAFE_NOW,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();
        expect(s.claims[0]?.utxo.txid).toBe(FILL.txid);

        chain.utxos = [other];
        chain.spend = { txHex: refund.txHex };
        await m.poll();

        expect(swap.state).toBe("failed");
    });

    it("follows a re-claim of an RBF-replaced fill to its spend", async () => {
        const claim = await ourClaim();
        const s = spies();
        const replacement = { ...FILL, txid: "33".repeat(32) };
        const swap = claimedSwap({ claimTxid: "ef".repeat(32) });
        const state: Parameters<typeof fakeChain>[0] = { utxos: [replacement], status: {} };
        const chain = fakeChain(state);
        const m = manager({ indexer: lockupTaken(), chain, now: SAFE_NOW, spies: s });
        await m.addSwap(swap);
        await m.poll();
        expect(s.claims[0]?.utxo.txid).toBe(replacement.txid);
        expect(swap.funding).toEqual({ txid: replacement.txid, vout: 0, amount: 100_000 });

        state.utxos = [];
        state.spend = { txHex: claim.txHex };
        state.status = { [claim.txid]: true };
        await m.poll();

        expect(chain.spendLookups.at(-1)?.txid).toBe(replacement.txid);
        expect(swap.state).toBe("settled");
    });
});

describe("RfqSwapManager — the lightning-send leg", () => {
    it("ends on the lockup's own resolution, without pushing a refund", async () => {
        const cases = [
            { spend: CLAIM_SPEND, expected: "settled" },
            { spend: spendOfLockup({ leaf: "refundWithoutReceiver" }), expected: "refunded" },
        ] as const;
        for (const { spend, expected } of cases) {
            const s = spies();
            const swap = lightningSwap();
            const m = manager({
                indexer: fakeIndexer({ vtxos: spentBy(spend.txid), txs: [spend] }),
                // past the refund deadline, so only the lockup's fate can be
                // what stopped the push
                now: REFUND_LOCKTIME + REFUND_MTP_LAG_SECONDS,
                spies: s,
            });
            await m.addSwap(swap);
            await m.poll();

            expect(swap.state).toBe(expected);
            expect(s.refunds).toHaveLength(0);
            expect(await m.hasSwap(RFQ_ID)).toBe(false);
        }
    });

    it("does nothing while the refund window is shut", async () => {
        const s = spies();
        const swap = lightningSwap();
        const m = manager({ now: REFUND_LOCKTIME - 1, spies: s });
        await m.addSwap(swap);
        await m.poll();

        expect(s.refunds).toHaveLength(0);
        expect(swap.state).toBe("pending");
    });

    it("retries a push refused while median-time-past lags, at the poll cadence", async () => {
        let attempts = 0;
        const s = spies({
            refund: async () => {
                if (++attempts <= 2) throw new Error("FORFEIT_CLOSURE_LOCKED");
                return { txid: "ee".repeat(32), amount: 100_000 };
            },
        });
        const swap = lightningSwap();
        const m = manager({ now: REFUND_LOCKTIME + 1, spies: s });
        await m.addSwap(swap);
        await m.poll();
        expect(attempts).toBe(1);
        expect(swap.state).toBe("pending"); // a refusal is not a failure yet
        await m.poll();
        await m.poll();

        expect(attempts).toBe(3);
        expect(swap.state).toBe("refunded");
    });

    it("gives up once the attempt window closes, keeping the server's reason", async () => {
        const s = spies({
            refund: async () => {
                throw new Error("FORFEIT_CLOSURE_LOCKED");
            },
        });
        const swap = lightningSwap();
        const m = manager({
            now: REFUND_LOCKTIME + REFUND_MTP_LAG_SECONDS,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();

        expect(swap.state).toBe("failed");
        expect(swap.failure).toMatch(/FORFEIT_CLOSURE_LOCKED/);
    });

    it("retries a refund that re-spends an already-spent output, even past the window", async () => {
        // A stale read after a restart still lists what an earlier partial refund spent.
        let attempts = 0;
        const failures: string[] = [];
        const s = spies({
            refund: async () => {
                if (attempts++ === 0) {
                    throw new ArkError(6, "vtxo already spent", ArkErrorName.VTXO_ALREADY_SPENT);
                }
                return { txid: "ee".repeat(32), amount: 100_000 };
            },
        });
        const swap = lightningSwap();
        const m = manager({
            now: REFUND_LOCKTIME + REFUND_MTP_LAG_SECONDS,
            spies: s,
        });
        m.onSwapFailed((_swap, error) => failures.push(error.message));
        await m.addSwap(swap);
        await m.poll();

        expect(swap.state).not.toBe("failed");
        expect(swap.failure).toBeUndefined();
        expect(failures).toEqual([]);

        await m.poll();
        expect(attempts).toBe(2);
        expect(swap.state).toBe("refunded");
    });

    it("does not end an unreadable lockup as a refund before the lag window closes", async () => {
        // Nothing to return does not mean the money came back. The indexer may
        // just not be able to show the spend yet, so ending here would record a
        // late settlement as a refund. Keep watching for the same window the
        // failed push and the receive leg already use.
        const s = spies({ refund: async () => null });
        const swap = lightningSwap();
        const m = manager({
            indexer: fakeIndexer({ vtxos: [] }),
            now: REFUND_LOCKTIME + 1,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();

        expect(swap.state).toBe("pending");
        expect(swap.refundTxid).toBeUndefined();
    });

    it("holds the wait open through the lag window and ends it at the deadline", async () => {
        // The wait has to end. Every pass inside the window re-asks and decides
        // nothing, and the deadline is what closes it, so a lockup that never
        // becomes readable cannot keep a swap monitored forever.
        let now = REFUND_LOCKTIME + 1;
        const s = spies({ refund: async () => null });
        const swap = lightningSwap();
        const m = manager({
            indexer: fakeIndexer({ vtxos: [] }),
            now: () => now,
            spies: s,
        });
        await m.addSwap(swap);

        while (now < REFUND_LOCKTIME + REFUND_MTP_LAG_SECONDS) {
            await m.poll();
            expect(swap.state).toBe("pending");
            now += 600;
        }

        await m.poll();

        expect(swap.state).toBe("refunded");
        expect(swap.refundTxid).toBeUndefined();
    });

    it("let the settlement show late instead of recording it as a refund", async () => {
        // The reported bug: the solver claimed the lockup, so the Lightning send
        // succeeded, but the indexer could not return the spend transaction, so
        // the refund finds nothing to return. Called `refunded`, the swap stops
        // being monitored and the claim is never seen.
        const state = {
            vtxos: spentBy(CLAIM_SPEND.txid),
            txs: [] as { txid: string; psbt: string }[],
        };
        const indexer = fakeIndexer(state);
        const s = spies({ refund: async () => null });
        const swap = lightningSwap();
        const m = manager({ indexer, now: REFUND_LOCKTIME + 1, spies: s });
        await m.addSwap(swap);
        await m.poll();

        expect(swap.state).toBe("pending");
        expect(s.refunds).toEqual([RFQ_ID]);

        // The indexer catches up, so the next pass finds the claim and settles.
        state.txs = [CLAIM_SPEND];
        await m.poll();

        expect(swap.state).toBe("settled");
        expect(swap.refundTxid).toBeUndefined();
    });
});

/**
 * The receive leg, where both halves of every other corridor are inverted: the
 * SOLVER funds the lockup and the TRADER claims it.
 *
 * So the tests here are about the two things that inversion changes. First,
 * what the manager is willing to publish `P` for — deriving the script proves
 * nothing on this leg, because the script was never the lie, and a claim of a
 * dust-funded lockup hands the solver a full Lightning settlement for nothing.
 * Second, what the states mean: `refunded` is a LOSS here, `claimed` is our own
 * belief rather than a chain fact, and there is no trader-side refund to fall
 * back on when the window shuts.
 */
describe("RfqSwapManager — the lightning-receive leg", () => {
    /** One pass over a receive swap. The manager is never started here, so
     * `addSwap` does not poll on its own — same as every other block. */
    const pass = async (m: RfqSwapManager, swap: LightningReceiveSwap): Promise<void> => {
        await m.addSwap(swap);
        await m.poll();
    };

    /** A lockup funded with one output, unspent in the fate read — so that
     * read says `open` and the pass carries on to the claim. */
    const fundedIndexer = () => fakeIndexer({ vtxos: unspent() });

    /** The same funding as the contract manager serves it — under
     * contract-manager sourcing this is `findLockupVtxos`'s only read. */
    const fundedContracts = (value = LOCKUP_VALUE, over: Partial<FakeFunded> = {}) =>
        fakeContracts({
            preexisting: [lockupRowParams(hex.encode(RECEIVE_LOCKUP.pkScript))],
            vtxos: () => [{ ...LOCKUP_OUTPOINT, value, ...over }],
        });

    /** Comfortably inside the claim window. */
    const BEFORE_DEADLINE = REFUND_LOCKTIME - 3600;

    it("claims a lockup funded for the agreed amount", async () => {
        const s = spies();
        const swap = receiveSwap();
        const m = manager({
            indexer: fundedIndexer(),
            contracts: fundedContracts(),
            now: BEFORE_DEADLINE,
            spies: s,
        });
        await pass(m, swap);

        expect(s.lockupClaims).toHaveLength(1);
        expect(s.lockupClaims[0].partiallyClaimed).toBe(false);
        expect(s.lockupClaims[0].vtxos).toEqual([
            { ...LOCKUP_OUTPOINT, value: LOCKUP_VALUE, recoverable: false },
        ]);
        expect(swap.state).toBe("claimed");
        expect(swap.claimTxid).toBe(CLAIM_TXID);
        expect(s.actions).toEqual(["claimLockup"]);
        // and it is not over: `claimed` is what we did, not what the chain says
        expect(await m.hasSwap(RFQ_ID)).toBe(true);
    });

    it("overfunding is fine; the gate is a floor", async () => {
        const s = spies();
        const swap = receiveSwap();
        const m = manager({
            indexer: fundedIndexer(),
            contracts: fundedContracts(LOCKUP_VALUE + 1),
            now: BEFORE_DEADLINE,
            spies: s,
        });
        await pass(m, swap);

        expect(swap.state).toBe("claimed");
    });

    it("sums funding split across outputs rather than reading the first", async () => {
        const s = spies();
        const swap = receiveSwap();
        const m = manager({
            indexer: fakeIndexer({ vtxos: unspent() }),
            contracts: fakeContracts({
                preexisting: [lockupRowParams(hex.encode(RECEIVE_LOCKUP.pkScript))],
                vtxos: () => [
                    { ...LOCKUP_OUTPOINT, value: LOCKUP_VALUE - 1 },
                    { ...LOCKUP_OUTPOINT, vout: 1, value: 1 },
                ],
            }),
            now: BEFORE_DEADLINE,
            spies: s,
        });
        await pass(m, swap);

        expect(swap.state).toBe("claimed");
        expect(s.lockupClaims[0].vtxos).toHaveLength(2);
    });

    it("counts a swept output toward the funded value", async () => {
        // A recoverable output is the agreed money still sitting at the script,
        // so it makes the difference between the gate reading this lockup as
        // fully funded and reading it as one satoshi short. What cannot be done
        // with it is spend it offchain, and `pushClaim` refuses that by name —
        // which is why it is handed to the callback rather than dropped here.
        const s = spies();
        const swap = receiveSwap();
        const m = manager({
            indexer: fakeIndexer({ vtxos: unspent() }),
            contracts: fakeContracts({
                preexisting: [lockupRowParams(hex.encode(RECEIVE_LOCKUP.pkScript))],
                vtxos: () => [
                    { ...LOCKUP_OUTPOINT, value: LOCKUP_VALUE - 1 },
                    { ...LOCKUP_OUTPOINT, vout: 1, value: 1, recoverable: true },
                ],
            }),
            now: BEFORE_DEADLINE,
            spies: s,
        });
        await pass(m, swap);

        expect(swap.state).toBe("claimed");
        expect(s.lockupClaims[0].vtxos).toEqual([
            { ...LOCKUP_OUTPOINT, value: LOCKUP_VALUE - 1, recoverable: false },
            { ...LOCKUP_OUTPOINT, vout: 1, value: 1, recoverable: true },
        ]);
    });

    it("refuses to publish the preimage for a dust-funded lockup", async () => {
        // Claiming makes `P` public, which settles the payer's held HTLC in full.
        const s = spies();
        const swap = receiveSwap();
        const m = manager({
            indexer: fundedIndexer(),
            contracts: fundedContracts(330),
            now: BEFORE_DEADLINE,
            spies: s,
        });
        await pass(m, swap);

        expect(s.lockupClaims).toHaveLength(0);
        expect(swap.state).toBe("needs_counterparty");
        expect(swap.blockedReason).toMatch(/330 sats, below the agreed 100000/);
        // not terminal: the solver can still make this right
        expect(await m.hasSwap(RFQ_ID)).toBe(true);
    });

    it("refuses a record whose expectedAmount cannot be compared against", async () => {
        // The same class as the invoice gate's non-finite guards: `locked <
        // undefined` and `locked < NaN` are both false, so an unusable
        // comparand does not FAIL the value gate, it deletes it — and the claim
        // proceeds for whatever was funded.
        for (const expectedAmount of [Number.NaN, undefined as unknown as number, 0, -1]) {
            const s = spies();
            const swap = receiveSwap({ expectedAmount });
            const m = manager({
                indexer: fundedIndexer(),
                contracts: fundedContracts(1),
                now: BEFORE_DEADLINE,
                spies: s,
            });
            await pass(m, swap);

            expect(s.lockupClaims).toHaveLength(0);
            expect(swap.state).toBe("needs_counterparty");
            expect(swap.blockedReason).toMatch(/not a positive number of sats/);
        }
    });

    it("claims as soon as the solver tops a short lockup up", async () => {
        const s = spies();
        const swap = receiveSwap();
        let value = LOCKUP_VALUE - 1;
        const m = manager({
            indexer: fakeIndexer({ vtxos: unspent() }),
            contracts: fakeContracts({
                preexisting: [lockupRowParams(hex.encode(RECEIVE_LOCKUP.pkScript))],
                // read fresh every pass, so the top-up is visible
                get vtxos() {
                    return () => [{ ...LOCKUP_OUTPOINT, value }];
                },
            }),
            now: BEFORE_DEADLINE,
            spies: s,
        });
        await pass(m, swap);
        expect(swap.state).toBe("needs_counterparty");

        value = LOCKUP_VALUE;
        await m.poll();

        expect(swap.state).toBe("claimed");
        expect(s.lockupClaims).toHaveLength(1);
        // the refusal's reason does not outlive the refusal
        expect(swap.blockedReason).toBeUndefined();
    });

    it("never pushes an Arkade refund, before or after the deadline", async () => {
        // Every non-claim leaf of this covenant is the SOLVER's. A generic
        // caller that wired `refundArkade` for its send swaps must not see it
        // called with a receive one.
        for (const now of [BEFORE_DEADLINE, REFUND_LOCKTIME + 1, REFUND_LOCKTIME + 100_000]) {
            let probes = 0;
            const s = spies({
                probe: async () => {
                    probes += 1;
                    return { ok: true };
                },
            });
            const swap = receiveSwap();
            const m = manager({
                indexer: fundedIndexer(),
                contracts: fundedContracts(),
                now,
                spies: s,
            });
            await pass(m, swap);

            expect(s.refunds).toHaveLength(0);
            // not even asked whether one is possible — there is nothing to ask
            expect(probes).toBe(0);
        }
    });

    it("stops claiming at refundLocktime, and claims right up to it", async () => {
        // No margin, deliberately: the claim is an offchain spend that lands in
        // seconds, and the solver's CLTV matures against median-time-past, so
        // the real window runs PAST this deadline rather than ending before it.
        const claimed = spies();
        const open = receiveSwap();
        const before = manager({
            indexer: fundedIndexer(),
            contracts: fundedContracts(),
            now: REFUND_LOCKTIME - 1,
            spies: claimed,
        });
        await pass(before, open);
        expect(open.state).toBe("claimed");

        const s = spies();
        const shut = receiveSwap();
        const after = manager({ indexer: fundedIndexer(), now: REFUND_LOCKTIME, spies: s });
        await pass(after, shut);

        expect(s.lockupClaims).toHaveLength(0);
        expect(shut.state).toBe("needs_counterparty");
        expect(shut.blockedReason).toMatch(/claim window closed/);
    });

    it("keeps a submitted claim's label once the window shuts", async () => {
        // `claimed` is still the truest thing the record knows; replacing it
        // with a refusal would un-say it.
        const s = spies();
        const swap = receiveSwap({ state: "claimed", claimTxid: CLAIM_TXID });
        const m = manager({ indexer: fundedIndexer(), now: REFUND_LOCKTIME + 1, spies: s });
        await pass(m, swap);

        expect(swap.state).toBe("claimed");
        expect(swap.blockedReason).toBeUndefined();
    });

    it("settles on a hash-verified spend made by a txid that is not ours", async () => {
        // `nonInteractiveClaim` is pinned to the trader's own payout script, so
        // a claim that lands without us still pays us. Matching on the txid we
        // submitted would turn that success into an anomaly the day covclaimd
        // starts working.
        const spend = spendOfLockup({ script: RECEIVE_LOCKUP, conditionWitness: [PREIMAGE] });
        expect(spend.txid).not.toBe(CLAIM_TXID);

        const s = spies();
        const swap = receiveSwap({ state: "claimed", claimTxid: CLAIM_TXID });
        const m = manager({
            indexer: fakeIndexer({ vtxos: spentBy(spend.txid), txs: [spend] }),
            now: BEFORE_DEADLINE,
            spies: s,
        });
        await pass(m, swap);

        // and the name collision one layer apart: fate `claimed` is state
        // `settled`, never state `claimed`
        expect(swap.state).toBe("settled");
        expect(await m.hasSwap(RFQ_ID)).toBe(false);
    });

    describe("a claim of ours that revealed P but was never finalized", () => {
        const revealed = () => {
            const spend = spendOfLockup({ script: RECEIVE_LOCKUP, conditionWitness: [PREIMAGE] });
            return fakeIndexer({ vtxos: spentBy(spend.txid), txs: [spend] });
        };
        const withFinalize = (
            s: Spies,
            finalizeClaim: () => Promise<void>,
            pendingClaims: () => Promise<readonly string[]> = async () => [CLAIM_TXID],
        ) => ({ ...s.callbacks, pendingClaims, finalizeClaim });
        /** Lockup outputs the first contract read fails on, so a pass leaves them unclaimed. */
        const remainderAfterAFailedRead = () => {
            let reads = 0;
            return fakeContracts({
                preexisting: [lockupRowParams(hex.encode(RECEIVE_LOCKUP.pkScript))],
                vtxos: () => {
                    if (reads++ === 0) throw new Error("contract read failed");
                    return [{ ...LOCKUP_OUTPOINT, value: 1_000 }];
                },
            });
        };

        it("is finalized, and the swap settles on the next read", async () => {
            const s = spies();
            let finalized = false;
            const swap = receiveSwap({ state: "claimed", claimTxid: CLAIM_TXID });
            const m = manager({
                indexer: revealed(),
                now: BEFORE_DEADLINE,
                spies: s,
                install: withFinalize(
                    s,
                    async () => {
                        finalized = true;
                    },
                    async () => (finalized ? [] : [CLAIM_TXID]),
                ),
            });
            await pass(m, swap);
            expect(finalized).toBe(true);
            expect(swap.state).toBe("claimed");

            await m.poll();
            expect(swap.state).toBe("settled");
        });

        it("keeps a pending claim monitored while the fate read fails past the deadline", async () => {
            const s = spies();
            let attempts = 0;
            const swap = receiveSwap();
            const indexer = fakeIndexer();
            indexer.getVtxos = async () => {
                throw new Error("indexer unreachable");
            };
            const m = manager({
                indexer,
                now: REFUND_LOCKTIME + REFUND_MTP_LAG_SECONDS + 1,
                spies: s,
                install: withFinalize(s, async () => {
                    attempts += 1;
                    throw new Error("finalize refused");
                }),
            });
            await pass(m, swap);
            await m.poll();

            expect(attempts).toBe(2);
            expect(isRfqSwapTerminal(swap.state)).toBe(false);
        });

        it("does not end a claim on a read that learned nothing past the deadline", async () => {
            // Finalized, or finalized with the answer lost: either way the claim is recorded.
            for (const answerLost of [false, true]) {
                const s = spies();
                let finalized = false;
                const swap = receiveSwap();
                const indexer = fakeIndexer();
                indexer.getVtxos = async () => {
                    throw new Error("indexer unreachable");
                };
                const m = manager({
                    indexer,
                    now: REFUND_LOCKTIME + REFUND_MTP_LAG_SECONDS + 1,
                    spies: s,
                    install: withFinalize(
                        s,
                        async () => {
                            finalized = true;
                            if (answerLost) throw new Error("response lost");
                        },
                        async () => (finalized ? [] : [CLAIM_TXID]),
                    ),
                });
                await pass(m, swap);
                await m.poll();

                expect(swap.claimTxid).toBe(CLAIM_TXID);
                expect(isRfqSwapTerminal(swap.state)).toBe(false);
            }
        });

        it("still treats P as public once the pending claim it saw is gone", async () => {
            const s = spies();
            let finalizedRemotely = false;
            const swap = receiveSwap();
            const m = manager({
                indexer: fundedIndexer(),
                contracts: remainderAfterAFailedRead(),
                now: BEFORE_DEADLINE,
                spies: s,
                // It landed, but the answer was lost.
                install: withFinalize(
                    s,
                    async () => {
                        finalizedRemotely = true;
                        throw new Error("response lost");
                    },
                    async () => (finalizedRemotely ? [] : [CLAIM_TXID]),
                ),
            });
            await pass(m, swap);
            expect(swap.claimTxid).toBe(CLAIM_TXID);
            expect(s.lockupClaims).toEqual([]);

            await m.poll();
            expect(s.lockupClaims.map((c) => c.partiallyClaimed)).toEqual([true]);
        });

        it("still treats P as public after a restart that followed a lost finalize answer", async () => {
            const s = spies();
            let finalizedRemotely = false;
            let saved: LightningReceiveSwap | undefined;
            const install: AvailableRfqSwapManagerCallbacks = {
                ...withFinalize(
                    s,
                    async () => {
                        finalizedRemotely = true;
                        throw new Error("response lost");
                    },
                    async () => (finalizedRemotely ? [] : [CLAIM_TXID]),
                ),
                saveSwap: async (swap) => {
                    saved = { ...swap } as LightningReceiveSwap;
                },
            };
            const contracts = remainderAfterAFailedRead();
            await pass(
                manager({
                    indexer: fundedIndexer(),
                    contracts,
                    now: BEFORE_DEADLINE,
                    spies: s,
                    install,
                }),
                receiveSwap(),
            );
            expect(saved?.claimTxid).toBe(CLAIM_TXID);

            // A fresh process, from the saved record alone.
            const restarted = manager({
                indexer: fundedIndexer(),
                contracts,
                now: BEFORE_DEADLINE,
                spies: s,
                install,
            });
            await pass(restarted, saved!);
            expect(s.lockupClaims.map((c) => c.partiallyClaimed)).toEqual([true]);
        });

        it("does not read a pending spend that is not ours as P being public", async () => {
            const s = spies();
            let called = false;
            const swap = receiveSwap();
            const indexer = fundedIndexer();
            const read = indexer.getVtxos.bind(indexer);
            // The indexer names a pending spend, but no claim of ours rebuilds from it.
            indexer.getVtxos = async (opts?: { pendingOnly?: boolean }) =>
                opts?.pendingOnly
                    ? fakeIndexer({ vtxos: spentBy("ee".repeat(32)) }).getVtxos()
                    : read();
            const m = manager({
                indexer,
                contracts: fundedContracts(1_000),
                now: BEFORE_DEADLINE,
                spies: s,
                install: withFinalize(
                    s,
                    async () => {
                        called = true;
                    },
                    async () => [],
                ),
            });
            await pass(m, swap);

            expect(called).toBe(false);
            expect(s.lockupClaims).toEqual([]);
            expect(swap.blockedReason).toMatch(/below the agreed/);
        });

        describe("P read off a spend of the lockup, with no recorded claimTxid", () => {
            /** A claim that revealed `P` on output 0, beside a live output 1: the chain state after
             * a crash (or a lost finalize response) before `claimTxid` reached storage. */
            const partlyClaimed = () => {
                const claim = spendOfLockup({
                    script: RECEIVE_LOCKUP,
                    conditionWitness: [PREIMAGE],
                });
                return fakeIndexer({
                    vtxos: [...spentBy(claim.txid), { ...LOCKUP_OUTPOINT, vout: 1, spentBy: "" }],
                    txs: [claim],
                });
            };
            const nothingPending = (s: Spies) =>
                withFinalize(
                    s,
                    async () => {},
                    async () => [],
                );

            it("claims the rest with the value gate off", async () => {
                const s = spies();
                const swap = receiveSwap();
                const m = manager({
                    indexer: partlyClaimed(),
                    contracts: fundedContracts(1_000, { vout: 1 }),
                    now: BEFORE_DEADLINE,
                    spies: s,
                    install: nothingPending(s),
                });
                await pass(m, swap);

                expect(swap.blockedReason).toBeUndefined();
                expect(s.lockupClaims.map((c) => c.partiallyClaimed)).toEqual([true]);
                expect(swap.claimTxid).toBe(CLAIM_TXID);
            });

            it("keeps the claimed label within the lag", async () => {
                const s = spies();
                const swap = receiveSwap({ state: "claimable" });
                const m = manager({
                    indexer: partlyClaimed(),
                    contracts: fundedContracts(1_000, { vout: 1 }),
                    now: REFUND_LOCKTIME,
                    spies: s,
                    install: nothingPending(s),
                });
                await pass(m, swap);

                expect(swap.blockedReason).toBeUndefined();
                expect(swap.state).toBe("claimable");
                expect(s.lockupClaims).toEqual([]);
            });

            it("ends refunded, not failed, past the lag", async () => {
                const s = spies();
                const swap = receiveSwap({ state: "claimable", claimFailure: "response lost" });
                const m = manager({
                    indexer: partlyClaimed(),
                    contracts: fundedContracts(1_000, { vout: 1 }),
                    now: REFUND_LOCKTIME + REFUND_MTP_LAG_SECONDS,
                    spies: s,
                    install: nothingPending(s),
                });
                await pass(m, swap);

                expect(swap.state).toBe("refunded");
                expect(swap.failure).toBeUndefined();
            });
        });

        it("keeps the swap unsettled while the finalize fails", async () => {
            const s = spies();
            const failures: string[] = [];
            const swap = receiveSwap({ state: "claimed", claimTxid: CLAIM_TXID });
            const m = manager({
                indexer: revealed(),
                now: BEFORE_DEADLINE,
                spies: s,
                install: withFinalize(s, async () => {
                    throw new Error("finalize refused");
                }),
            });
            m.onSwapFailed((_swap, error) => failures.push(error.message));
            await pass(m, swap);

            expect(failures).toEqual(["finalize refused"]);
            expect(swap.state).toBe("claimed");
            expect(await m.hasSwap(RFQ_ID)).toBe(true);
        });

        it("finalizes a pending batch while the rest of the lockup is still open", async () => {
            const s = spies();
            const swap = receiveSwap();
            const m = manager({
                indexer: fundedIndexer(),
                contracts: fundedContracts(1_000),
                now: BEFORE_DEADLINE,
                spies: s,
                install: withFinalize(s, async () => {}),
            });
            await pass(m, swap);

            expect(swap.claimTxid).toBe(CLAIM_TXID);
            // `P` is public, so the 1,000-sat remainder is claimed past the value gate.
            expect(s.lockupClaims.map((c) => c.partiallyClaimed)).toEqual([true]);
        });

        it("still claims the rest of an open lockup while a finalize fails before the deadline", async () => {
            const s = spies();
            const failures: string[] = [];
            const swap = receiveSwap();
            const m = manager({
                indexer: fundedIndexer(),
                contracts: fundedContracts(1_000),
                now: BEFORE_DEADLINE,
                spies: s,
                install: withFinalize(s, async () => {
                    throw new Error("finalize refused");
                }),
            });
            m.onSwapFailed((_swap, error) => failures.push(error.message));
            await pass(m, swap);

            expect(failures).toContain("finalize refused");
            expect(s.lockupClaims.map((c) => c.partiallyClaimed)).toEqual([true]);
        });

        it("keeps retrying a failing finalize on an open lockup past the deadline", async () => {
            const s = spies();
            let attempts = 0;
            const swap = receiveSwap({ claimFailure: "connection reset" });
            const m = manager({
                indexer: fundedIndexer(),
                contracts: fundedContracts(1_000),
                now: REFUND_LOCKTIME + REFUND_MTP_LAG_SECONDS + 1,
                spies: s,
                install: withFinalize(s, async () => {
                    attempts += 1;
                    throw new Error("finalize refused");
                }),
            });
            await pass(m, swap);
            await m.poll();

            expect(attempts).toBe(2);
            expect(isRfqSwapTerminal(swap.state)).toBe(false);
            expect(await m.hasSwap(RFQ_ID)).toBe(true);
        });

        it("settles without calling it when nothing is pending", async () => {
            const s = spies();
            let called = false;
            const swap = receiveSwap({ state: "claimed", claimTxid: CLAIM_TXID });
            const m = manager({
                indexer: revealed(),
                now: BEFORE_DEADLINE,
                spies: s,
                install: withFinalize(
                    s,
                    async () => {
                        called = true;
                    },
                    async () => [],
                ),
            });
            await pass(m, swap);

            expect(called).toBe(false);
            expect(swap.state).toBe("settled");
        });
    });

    it("a claim that never lands ends refunded when the solver takes the lockup back", async () => {
        // The transition the state doc has to make legal: `claimed` is not
        // terminal, so it must not retire the swap.
        const s = spies();
        const swap = receiveSwap({ state: "claimed", claimTxid: CLAIM_TXID });
        const solverRefund = spendOfLockup({
            script: RECEIVE_LOCKUP,
            leaf: "refundWithoutReceiver",
        });
        const m = manager({
            indexer: fakeIndexer({ vtxos: spentBy(solverRefund.txid), txs: [solverRefund] }),
            now: BEFORE_DEADLINE,
            spies: s,
        });
        await pass(m, swap);

        expect(swap.state).toBe("refunded");
        expect(isRfqSwapTerminal(swap.state)).toBe(true);
    });

    it("reports a lost receive without the txid of the claim that lost it", async () => {
        // The one combination where a `txid` on the outcome would name an
        // action that did not happen: the claim was submitted, the chain never
        // took it, and the solver reclaimed the lockup. The record keeps
        // `claimTxid` for diagnosis; the outcome does not carry it.
        const s = spies();
        const swap = receiveSwap({ state: "claimed", claimTxid: CLAIM_TXID });
        const solverRefund = spendOfLockup({
            script: RECEIVE_LOCKUP,
            leaf: "refundWithoutReceiver",
        });
        const m = manager({
            indexer: fakeIndexer({ vtxos: spentBy(solverRefund.txid), txs: [solverRefund] }),
            now: BEFORE_DEADLINE,
            spies: s,
        });
        await m.addSwap(swap);
        const waiting = m.waitForSwapCompletion(RFQ_ID);
        await m.poll();

        expect(swap.claimTxid).toBe(CLAIM_TXID);
        await expect(waiting).resolves.toEqual({ state: "refunded", txid: undefined });
    });

    it("reports nothing wired to claim, instead of a lockup nobody here can take", async () => {
        // `claimable` would name an action this wallet cannot perform by hand
        // either, and the swap would sit at it until the window shut.
        const swap = receiveSwap();
        const m = new RfqSwapManager(
            { indexer: fundedIndexer(), contracts: fundedContracts() },
            { now: () => BEFORE_DEADLINE },
        );
        await m.addSwap(swap);
        await m.poll();

        expect(swap.state).toBe("needs_counterparty");
        expect(swap.blockedReason).toMatch(/no callbacks are wired/);
    });

    it("ends refunded, not failed, when only a re-claim was the thing that threw", async () => {
        // Both `claimTxid` and a claim error are set when the window shuts.
        // A claim went out, so this is an ordinary loss rather than a wallet
        // that could not act — `failed` is reserved for the latter.
        let now = BEFORE_DEADLINE;
        let fail = false;
        const s = spies({
            claimLockup: async () => {
                if (fail) throw new Error("Arkade operator unreachable");
                return { txid: CLAIM_TXID, amount: LOCKUP_VALUE };
            },
        });
        const swap = receiveSwap();
        const funded = [{ ...LOCKUP_OUTPOINT, value: LOCKUP_VALUE }];
        const m = manager({
            indexer: fakeIndexer({ vtxos: unspent() }),
            contracts: fakeContracts({
                preexisting: [lockupRowParams(hex.encode(RECEIVE_LOCKUP.pkScript))],
                get vtxos() {
                    return () => funded;
                },
            }),
            now: () => now,
            spies: s,
        });
        await pass(m, swap);
        expect(swap.claimTxid).toBe(CLAIM_TXID);

        fail = true;
        funded.push({ ...LOCKUP_OUTPOINT, vout: 1, value: 500 });
        await m.poll();
        expect(s.lockupClaims).toHaveLength(2);

        now = REFUND_LOCKTIME + REFUND_MTP_LAG_SECONDS;
        await m.poll();

        expect(swap.state).toBe("refunded");
        expect(swap.failure).toBeUndefined();
    });

    it("sweeps a lockup topped up after a claim, skipping the value gate", async () => {
        // Once `P` is public the value gate protects nothing, and holding the
        // remainder back over it would strand the trader's own money — note the
        // funding here is far below `expectedAmount` and is claimed anyway.
        const s = spies();
        const swap = receiveSwap({ state: "claimed", claimTxid: CLAIM_TXID });
        const m = manager({
            indexer: fundedIndexer(),
            contracts: fundedContracts(1),
            now: BEFORE_DEADLINE,
            spies: s,
        });
        await pass(m, swap);

        expect(s.lockupClaims).toHaveLength(1);
        expect(s.lockupClaims[0].partiallyClaimed).toBe(true);
        expect(swap.state).toBe("claimed");
    });

    it("does not re-claim the same outputs while the indexer catches up", async () => {
        // The spend is submitted and finalized, but the outputs keep reading as
        // unspent for a few passes. Re-submitting them would fail against the
        // server every time and report a swap that worked as one that is
        // failing — so the second pass claims nothing, and the third claims
        // only because a NEW output showed up.
        const s = spies();
        const swap = receiveSwap();
        const funded = [{ ...LOCKUP_OUTPOINT, value: LOCKUP_VALUE }];
        const m = manager({
            indexer: fakeIndexer({ vtxos: unspent() }),
            contracts: fakeContracts({
                preexisting: [lockupRowParams(hex.encode(RECEIVE_LOCKUP.pkScript))],
                get vtxos() {
                    return () => funded;
                },
            }),
            now: BEFORE_DEADLINE,
            spies: s,
        });
        await pass(m, swap);
        expect(s.lockupClaims).toHaveLength(1);

        await m.poll();
        expect(s.lockupClaims).toHaveLength(1);
        expect(swap.state).toBe("claimed");

        funded.push({ ...LOCKUP_OUTPOINT, vout: 1, value: 500 });
        await m.poll();

        expect(s.lockupClaims).toHaveLength(2);
        expect(s.lockupClaims[1].partiallyClaimed).toBe(true);
        expect(s.lockupClaims[1].vtxos.map((vtxo) => vtxo.vout)).toEqual([1]);
    });

    it("re-claims the outputs a capped claim left behind", async () => {
        const first = { ...LOCKUP_OUTPOINT, value: LOCKUP_VALUE, recoverable: false };
        const rest = { ...LOCKUP_OUTPOINT, vout: 1, value: 330, recoverable: false };
        let funded = [first, rest];
        const s = spies({
            claimLockup: async () => ({ txid: CLAIM_TXID, amount: LOCKUP_VALUE, spent: [first] }),
        });
        const swap = receiveSwap();
        const m = manager({
            indexer: fakeIndexer({ vtxos: unspent() }),
            contracts: fakeContracts({
                preexisting: [lockupRowParams(hex.encode(RECEIVE_LOCKUP.pkScript))],
                get vtxos() {
                    return () => funded;
                },
            }),
            now: BEFORE_DEADLINE,
            spies: s,
        });
        await pass(m, swap);
        funded = [rest];
        await m.poll();

        expect(s.lockupClaims).toHaveLength(2);
        expect(s.lockupClaims[1].partiallyClaimed).toBe(true);
        expect(s.lockupClaims[1].vtxos).toEqual([rest]);
    });

    it("settles a claim that left only a swept output behind", async () => {
        const s = spies();
        const swap = receiveSwap({ state: "claimed", claimTxid: CLAIM_TXID });
        const m = manager({
            indexer: fakeIndexer({
                vtxos: [
                    ...spentBy(CLAIM_SPEND.txid),
                    { ...LOCKUP_OUTPOINT, vout: 1, spentBy: "", isSwept: true },
                ],
                txs: [CLAIM_SPEND],
            }),
            contracts: fundedContracts(330, { vout: 1, recoverable: true }),
            now: BEFORE_DEADLINE,
            spies: s,
        });
        await pass(m, swap);

        expect(swap.state).toBe("settled");
        expect(s.lockupClaims).toHaveLength(0);
    });

    it("ends refunded once the solver's reclaim window has passed unobserved", async () => {
        const s = spies();
        const swap = receiveSwap();
        const m = manager({
            // The fate read must observe the lockup as open so the receive
            // deadline path gets a chance to classify the unresolved swap.
            indexer: fakeIndexer({ vtxos: unspent() }),
            now: REFUND_LOCKTIME + REFUND_MTP_LAG_SECONDS,
            spies: s,
        });
        await pass(m, swap);

        expect(swap.state).toBe("refunded");
        expect(await m.hasSwap(RFQ_ID)).toBe(false);
        // resolution, not rejection — but the caller has to read the state
        await expect(m.waitForSwapCompletion(RFQ_ID)).resolves.toEqual({
            state: "refunded",
            txid: undefined,
        });
    });

    it("ends failed, with the reason, when the claim kept throwing until the window shut", async () => {
        // The one shape that is not an ordinary unwind: a claimable lockup this
        // wallet could not take. Reported as `refunded` it would read to an
        // awaiting caller as a swap that simply did not happen.
        let now = BEFORE_DEADLINE;
        const s = spies({
            claimLockup: async () => {
                throw new Error("Arkade operator unreachable");
            },
        });
        const swap = receiveSwap();
        const m = manager({
            indexer: fundedIndexer(),
            contracts: fundedContracts(),
            now: () => now,
            spies: s,
        });
        await pass(m, swap);
        expect(swap.state).toBe("claimable"); // retried, not given up on
        expect(s.lockupClaims).toHaveLength(1);

        await m.poll();
        expect(s.lockupClaims).toHaveLength(2);

        now = REFUND_LOCKTIME + REFUND_MTP_LAG_SECONDS;
        await m.poll();

        expect(swap.state).toBe("failed");
        expect(swap.failure).toMatch(/Arkade operator unreachable/);
        await expect(m.waitForSwapCompletion(RFQ_ID)).rejects.toThrow(
            /Arkade operator unreachable/,
        );
    });

    it("keeps watching a lockup whose swap FAILED — terminal is not spent", async () => {
        // Still funded here, so retiring drops a live lockup off the watcher.
        const receiveScript = hex.encode(RECEIVE_LOCKUP.pkScript);
        const contracts = fakeContracts({
            preexisting: [{ script: receiveScript } as CreateContractParams],
            vtxos: () => [{ ...LOCKUP_OUTPOINT, value: LOCKUP_VALUE }],
        });
        let now = BEFORE_DEADLINE;
        const s = spies({
            claimLockup: async () => {
                throw new Error("Arkade operator unreachable");
            },
        });
        const swap = receiveSwap();
        const m = manager({ indexer: fundedIndexer(), contracts, now: () => now, spies: s });
        await pass(m, swap);

        now = REFUND_LOCKTIME + REFUND_MTP_LAG_SECONDS;
        await m.poll();
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(swap.state).toBe("failed");
        expect(contracts.watched()).toEqual([receiveScript]);
        expect(contracts.retired).toEqual([]);
    });

    // The Executor claims with the same `P` while this client's own claim fails.
    it.each([
        ["inside the window", BEFORE_DEADLINE],
        ["after the window shut", REFUND_LOCKTIME + REFUND_MTP_LAG_SECONDS],
    ])("settles on a claim it did not submit, read %s", async (_, later) => {
        let now = BEFORE_DEADLINE;
        const state = { vtxos: unspent(), txs: [CLAIM_SPEND] };
        const s = spies({
            claimLockup: async () => {
                throw new Error("input already claimed");
            },
        });
        const swap = receiveSwap();
        const m = manager({
            indexer: fakeIndexer(state),
            contracts: fundedContracts(),
            now: () => now,
            spies: s,
        });
        await pass(m, swap);
        expect(swap.claimFailure).toBe("input already claimed");

        state.vtxos = spentBy(CLAIM_SPEND.txid);
        now = later;
        await m.poll();

        expect(s.lockupClaims).toHaveLength(1);
        expect(swap.state).toBe("settled");
        expect(swap.failure).toBeUndefined();
    });

    it("does not report a claim that lost the race to another claimer as a failure", async () => {
        const failures: string[] = [];
        const s = spies({
            claimLockup: async () => {
                throw new ArkError(6, "vtxo already spent", ArkErrorName.VTXO_ALREADY_SPENT);
            },
        });
        const swap = receiveSwap();
        const m = manager({
            indexer: fundedIndexer(),
            contracts: fundedContracts(),
            now: BEFORE_DEADLINE,
            spies: s,
        });
        m.onSwapFailed((_swap, error) => failures.push(error.message));
        await pass(m, swap);

        expect(failures).toEqual([]);
        expect(swap.state).toBe("claimable");
    });

    it("clears an earlier claim error when a wire error says another claimer won", async () => {
        let now = BEFORE_DEADLINE;
        let attempts = 0;
        const failures: string[] = [];
        const s = spies({
            claimLockup: async () => {
                if (attempts++ === 0) throw new Error("Arkade operator unreachable");
                throw new Error(
                    JSON.stringify({
                        code: 6,
                        message: "vtxo already spent",
                        details: [
                            {
                                "@type": "type.googleapis.com/ark.v1.ErrorDetails",
                                code: 6,
                                message: "vtxo already spent",
                                name: ArkErrorName.VTXO_ALREADY_SPENT,
                            },
                        ],
                    }),
                );
            },
        });
        const swap = receiveSwap();
        const m = manager({
            indexer: fundedIndexer(),
            contracts: fundedContracts(),
            now: () => now,
            spies: s,
        });
        m.onSwapFailed((_swap, error) => failures.push(error.message));
        await pass(m, swap);
        await m.poll();

        expect(attempts).toBe(2);
        expect(failures).toEqual(["Arkade operator unreachable"]);
        expect(swap.state).toBe("claimable");
        expect(swap.claimFailure).toBeUndefined();

        now = REFUND_LOCKTIME + REFUND_MTP_LAG_SECONDS;
        await m.poll();
        expect(swap.state).toBe("refunded");
        expect(swap.failure).toBeUndefined();
    });

    it("reports without acting when auto-actions are off", async () => {
        const s = spies();
        const swap = receiveSwap();
        const m = manager({
            indexer: fundedIndexer(),
            contracts: fundedContracts(),
            now: BEFORE_DEADLINE,
            spies: s,
            enableAutoActions: false,
        });
        await pass(m, swap);

        expect(s.lockupClaims).toHaveLength(0);
        expect(swap.state).toBe("claimable");
    });

    it("leaves the swap running when the lockup read fails", async () => {
        const s = spies();
        const swap = receiveSwap();
        const failures: string[] = [];
        const m = manager({
            // Keep the fate read open; this test isolates the contract-row
            // read failure that supplies the receive leg's funding.
            indexer: fakeIndexer({ vtxos: unspent() }),
            // The receive leg's lockup read now goes through the contract
            // manager, so its outage is what gets reported.
            contracts: fakeContracts({
                preexisting: [lockupRowParams(hex.encode(RECEIVE_LOCKUP.pkScript))],
                failVtxosRead: () => true,
            }),
            now: BEFORE_DEADLINE,
            spies: s,
        });
        m.onSwapFailed((_s, error) => failures.push(error.message));
        await pass(m, swap);

        expect(swap.state).toBe("pending");
        expect(failures).toEqual(["contract repository unavailable"]);
        expect(await m.hasSwap(RFQ_ID)).toBe(true);
    });

    it("does not resolve a waiter on the local claim, only on the chain's answer", async () => {
        // An L1 broadcast is a chain fact the trader holds coins from; an
        // Arkade submission is a submission, and `claimed -> refunded` is
        // reachable from it.
        const s = spies();
        const swap = receiveSwap();
        const spend = spendOfLockup({ script: RECEIVE_LOCKUP, conditionWitness: [PREIMAGE] });
        const state = { vtxos: unspent(), funded: [{ ...LOCKUP_OUTPOINT, value: LOCKUP_VALUE }] };
        const indexer = fakeIndexer({
            get vtxos() {
                return state.vtxos;
            },
            txs: [spend],
        });
        const contracts = fakeContracts({
            preexisting: [lockupRowParams(hex.encode(RECEIVE_LOCKUP.pkScript))],
            vtxos: () => state.funded,
        });
        const m = manager({ indexer, contracts, now: BEFORE_DEADLINE, spies: s });
        await pass(m, swap);
        expect(swap.state).toBe("claimed");

        let settled: unknown = null;
        const waiting = m.waitForSwapCompletion(RFQ_ID).then((outcome) => (settled = outcome));
        await Promise.resolve();
        expect(settled).toBeNull();

        state.vtxos = spentBy(spend.txid);
        await m.poll();
        await waiting;

        expect(settled).toEqual({ state: "settled", txid: CLAIM_TXID });
    });
});

/**
 * A refund nobody here can push is not a failure and not an ending: the lockup
 * is still funded, and the solver claiming it is still what resolves the swap.
 * So the state has to be reported without retrying, without `onSwapFailed`,
 * and — the item-5 interaction — without unwatching the contract.
 */
describe("RfqSwapManager — a kind whose claim was never wired", () => {
    const BEFORE_DEADLINE = REFUND_LOCKTIME - 3600;
    const fundedIndexer = () => fakeIndexer({ vtxos: unspent() });
    const fundedContracts = () =>
        fakeContracts({
            preexisting: [lockupRowParams(hex.encode(RECEIVE_LOCKUP.pkScript))],
            vtxos: () => [{ ...LOCKUP_OUTPOINT, value: LOCKUP_VALUE }],
        });

    it("drives a lightning send with neither claim wired, which used not to compile", async () => {
        const s = spies();
        const swap = lightningSwap();
        const m = manager({
            now: REFUND_LOCKTIME + 60,
            spies: s,
            install: { refundArkade: s.callbacks.refundArkade, saveSwap: s.callbacks.saveSwap },
        });
        await m.addSwap(swap);
        await m.poll();

        expect(swap.state).toBe("refunded");
        expect(s.refunds).toEqual([RFQ_ID]);
    });

    it("blocks a receive swap on the missing claimLockup, naming the wiring", async () => {
        const s = spies();
        const swap = receiveSwap();
        const m = manager({
            indexer: fundedIndexer(),
            contracts: fundedContracts(),
            now: BEFORE_DEADLINE,
            spies: s,
            install: without(s, "claimLockup"),
        });
        await m.addSwap(swap);
        await m.poll();

        expect(swap.state).toBe("needs_counterparty");
        expect(swap.blockedReason).toMatch(/no claimLockup callback is wired/);
        expect(s.lockupClaims).toHaveLength(0);
    });

    it("blocks a claimable fill on the missing claimOnchain, and lifts once it is wired", async () => {
        // Non-terminal is the whole point: `setCallbacks` is installable late
        // by design, so a terminal state here would foreclose the wiring this
        // relaxation exists for.
        const s = spies();
        const swap = onchainSwap();
        const m = manager({
            chain: fakeChain({ utxos: [FILL], mtp: SAFE_NOW }),
            now: SAFE_NOW,
            spies: s,
            install: without(s, "claimOnchain"),
        });
        await m.addSwap(swap);
        await m.poll();

        expect(swap.state).toBe("needs_counterparty");
        expect(swap.blockedReason).toMatch(/no claimOnchain callback is wired/);
        expect(isRfqSwapTerminal(swap.state)).toBe(false);
        expect(s.claims).toHaveLength(0);

        m.setCallbacks(s.callbacks);
        await m.poll();

        expect(s.claims).toHaveLength(1);
        expect(swap.state).toBe("claimed");
        expect(swap.claimTxid).toBe("dd".repeat(32));
    });

    it("keeps reporting a claimable fill when nothing at all is wired", async () => {
        // The check targets the half-wired case only. Fully unwired is the
        // documented manual mode: report `claimable`, act by hand.
        const swap = onchainSwap();
        const m = new RfqSwapManager(
            {
                indexer: fakeIndexer({ vtxos: unspent() }),
                chain: fakeChain({ utxos: [FILL], mtp: SAFE_NOW }),
                contracts: fakeContracts(),
            },
            { now: () => SAFE_NOW },
        );
        await m.addSwap(swap);
        await m.poll();

        expect(swap.state).toBe("claimable");
    });
});

describe("RfqSwapManager — a refund this wallet cannot make", () => {
    const cannotSign = () =>
        new RefundNotLocallyPossibleError(
            "foreign-descriptor",
            "this wallet cannot derive tr(xpub…/0/7); the swap was created on another wallet",
        );

    it("reports it on the first pass, with a reason and no failure event", async () => {
        const s = spies({
            refund: async () => {
                throw cannotSign();
            },
        });
        const failures: string[] = [];
        const swap = lightningSwap();
        const m = manager({ now: REFUND_LOCKTIME + 1, spies: s });
        m.onSwapFailed((_swap, error) => failures.push(error.message));
        await m.addSwap(swap);
        await m.poll();

        expect(swap.state).toBe("needs_counterparty");
        expect(swap.blockedReason).toMatch(/created on another wallet/);
        // `failure` is for an action that was attempted and did not work
        expect(swap.failure).toBeUndefined();
        expect(failures).toEqual([]);
    });

    it("is not retried, and never becomes `failed`", async () => {
        // The behaviour this whole state exists for: at the default cadence the
        // retry branch would burn ~1440 passes against a push that cannot work,
        // and end on a label claiming an action failed.
        let now = REFUND_LOCKTIME + 1;
        const s = spies({
            refund: async () => {
                throw cannotSign();
            },
        });
        const swap = lightningSwap();
        const m = manager({ now: () => now, spies: s });
        await m.addSwap(swap);
        await m.poll();
        now = REFUND_LOCKTIME + REFUND_MTP_LAG_SECONDS + 1;
        await m.poll();
        await m.poll();

        expect(s.refunds).toEqual([RFQ_ID]);
        expect(swap.state).toBe("needs_counterparty");
        // and it is still monitored: the swap has not ended
        expect(await m.hasSwap(RFQ_ID)).toBe(true);
    });

    it("leaves an ordinary refusal on the retry path", async () => {
        // The narrowness of the new branch. `LockupNeedsRecoveryError` is the
        // case that must keep retrying: the caller can recover the lockup while
        // the window is open, after which the next pass simply succeeds.
        const s = spies({
            refund: async () => {
                throw new LockupNeedsRecoveryError(["aa".repeat(32) + ":0"], BigInt(0));
            },
        });
        const swap = lightningSwap();
        const m = manager({ now: REFUND_LOCKTIME + 1, spies: s });
        await m.addSwap(swap);
        await m.poll();
        await m.poll();

        expect(s.refunds).toEqual([RFQ_ID, RFQ_ID]);
        expect(swap.state).toBe("pending");
    });

    it("reports a wallet with nothing wired to act, instead of sitting `pending`", async () => {
        // The loudest gap, and the one that needs no key material to see: with
        // `enableAutoActions` off the swap would otherwise stay `pending` past
        // its window forever — monitored, never acted on, never reported.
        const s = spies();
        const swap = lightningSwap();
        const m = manager({ now: REFUND_LOCKTIME + 1, spies: s, enableAutoActions: false });
        await m.addSwap(swap);
        await m.poll();

        expect(s.refunds).toEqual([]);
        expect(swap.state).toBe("needs_counterparty");
        expect(swap.blockedReason).toMatch(/automatic actions are disabled/);
    });

    it("keeps the lockup watched", async () => {
        // The item-5 interaction from the other side: the money is still at the
        // lockup, so retiring its contract here would unwatch live funds and
        // lose the solver claim that still ends this swap.
        const s = spies({
            refund: async () => {
                throw cannotSign();
            },
        });
        const contracts = fakeContracts();
        const swap = lightningSwap({ lockup: LOCKUP_HANDLE });
        const m = manager({ contracts, now: REFUND_LOCKTIME + 1, spies: s });
        await m.addSwap(swap);
        await m.poll();

        expect(swap.state).toBe("needs_counterparty");
        expect(contracts.retired).toEqual([]);
        expect(contracts.watched()).toEqual([LOCKUP_SCRIPT_HEX]);
    });

    it("still ends `settled` when the counterparty claims the lockup", async () => {
        const s = spies({
            refund: async () => {
                throw cannotSign();
            },
        });
        const swap = lightningSwap();
        let claimed = false;
        const m = manager({
            indexer: {
                getVtxos: async () =>
                    claimed
                        ? fakeIndexer({ vtxos: spentBy(CLAIM_SPEND.txid) }).getVtxos()
                        : fakeIndexer({ vtxos: unspent() }).getVtxos(),
                getVirtualTxs: fakeIndexer({ txs: [CLAIM_SPEND] }).getVirtualTxs,
            } as unknown as LockupSpendIndexer,
            now: REFUND_LOCKTIME + 1,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();
        expect(swap.state).toBe("needs_counterparty");

        claimed = true;
        await m.poll();

        expect(swap.state).toBe("settled");
        // and the refusal's reason goes with it: a settled swap carrying one
        // reads as still blocked
        expect(swap.blockedReason).toBeUndefined();
        expect(await m.hasSwap(RFQ_ID)).toBe(false);
    });

    it("says so before the window opens, when a probe is wired", async () => {
        // Reportable while the solver can still act, rather than at the
        // deadline — which is the whole reason the probe exists.
        const s = spies({
            probe: async () => ({ ok: false, reason: "the signing wallet is not this one" }),
        });
        const swap = lightningSwap();
        const m = manager({ now: REFUND_LOCKTIME - 3600, spies: s });
        await m.addSwap(swap);
        await m.poll();

        expect(swap.state).toBe("needs_counterparty");
        expect(swap.blockedReason).toBe("the signing wallet is not this one");
        expect(s.refunds).toEqual([]);
    });

    it("keeps a claimed L1 fill across the refusal, and claims it only once", async () => {
        // The two halves have different keys: being unable to take the Arkade
        // lockup back says nothing about the fill the trader already has. The
        // label defers while blocked — `claimed` is re-read from chain every
        // pass and would otherwise flip — but `claimTxid` is what carries the
        // fact, and it is what stops a second broadcast of P.
        let ok = false;
        let now = SAFE_NOW;
        const s = spies({
            probe: async () => (ok ? { ok: true } : { ok: false, reason: "not this wallet" }),
        });
        const swap = onchainSwap();
        const states: RfqSwapState[] = [];
        const m = manager({
            chain: fakeChain({ utxos: [FILL], mtp: SAFE_NOW }),
            now: () => now,
            spies: s,
        });
        m.onSwapUpdate((updated) => states.push(updated.state));
        await m.addSwap(swap);
        await m.poll();
        // pre-window, the live claim keeps the label
        expect(swap.state).toBe("claimed");

        now = REFUND_LOCKTIME + 1;
        await m.poll();
        await m.poll();
        expect(swap.state).toBe("needs_counterparty");

        ok = true;
        await m.poll();

        // back to `claimed`, not `pending` — and the resumed push then refunds
        expect(states).toEqual([
            "claimable",
            "claimed",
            "needs_counterparty",
            "claimed",
            "refunded",
        ]);
        expect(swap.claimTxid).toBe("dd".repeat(32));
        expect(s.claims).toHaveLength(1);
        expect(swap.blockedReason).toBeUndefined();
    });

    it("re-attempts a push-reported refusal only when the probe retracts it", async () => {
        // Without a probe the push is not re-issued; with one, its `ok` is the
        // single thing that clears the refusal and lets the push run again.
        let ok = false;
        const s = spies({
            probe: async () => (ok ? { ok: true } : { ok: false, reason: "not this wallet" }),
            refund: async () => {
                if (!ok) throw cannotSign();
                return { txid: "ee".repeat(32), amount: 100_000 };
            },
        });
        const swap = lightningSwap();
        const m = manager({ now: REFUND_LOCKTIME + 1, spies: s });
        await m.addSwap(swap);
        // a refusing probe reports before the push is ever tried
        await m.poll();
        expect(s.refunds).toEqual([]);
        expect(swap.state).toBe("needs_counterparty");

        ok = true;
        await m.poll();

        expect(s.refunds).toEqual([RFQ_ID]);
        expect(swap.state).toBe("refunded");
    });

    it("goes back to `pending` and refunds once the probe says yes", async () => {
        // Not a dead end: restoring the wallet that can sign resumes the normal
        // drive, which is why the probe re-runs on every pass.
        let ok = false;
        const s = spies({
            probe: async () =>
                ok ? { ok: true } : { ok: false, reason: "the signing wallet is not this one" },
        });
        const swap = lightningSwap();
        const states: RfqSwapState[] = [];
        const m = manager({ now: REFUND_LOCKTIME + 1, spies: s });
        m.onSwapUpdate((updated) => states.push(updated.state));
        await m.addSwap(swap);
        await m.poll();
        expect(swap.state).toBe("needs_counterparty");

        ok = true;
        await m.poll();

        expect(states).toEqual(["needs_counterparty", "pending", "refunded"]);
        expect(swap.blockedReason).toBeUndefined();
        expect(s.refunds).toEqual([RFQ_ID]);
    });
});

describe("RfqSwapManager — a lockup that was unilaterally exited", () => {
    /** The lockup, exited and still unspent — for however many passes run. */
    const exitedIndexer = (count = 1) => fakeIndexer({ vtxos: exited(count) });

    it("does not push the refund the exit has put out of reach", async () => {
        // THE assertion, and it is on the DRIVE rather than the label: a state
        // check alone passes while the doomed push still goes out. `refundArkade`
        // builds an offchain spend of a leaf that is no longer in the live tree,
        // so a pass that reached it would hand the caller a transaction the
        // server must reject.
        const s = spies();
        const swap = lightningSwap();
        const m = manager({ indexer: exitedIndexer(2), now: REFUND_LOCKTIME + 1, spies: s });
        await m.addSwap(swap);
        await m.poll();

        expect(s.refunds).toEqual([]);
        expect(s.actions).toEqual([]);
        expect(swap.state).toBe("needs_counterparty");
        expect(swap.blockedReason).toMatch(/unilaterally exited \(2 output\(s\) onchain\)/);
    });

    it("is not terminal, and the swap stays monitored past the refund deadline", async () => {
        // The money is still there and the onchain spend has no window, so this
        // has no deadline of its own — unlike the push, which ends `failed` once
        // median-time-past can no longer be the excuse.
        let now = REFUND_LOCKTIME + 1;
        const s = spies();
        const failures: string[] = [];
        const swap = lightningSwap();
        const m = manager({ indexer: exitedIndexer(), now: () => now, spies: s });
        m.onSwapFailed((_swap, error) => failures.push(error.message));
        await m.addSwap(swap);
        await m.poll();
        now = REFUND_LOCKTIME + REFUND_MTP_LAG_SECONDS + 1;
        await m.poll();
        await m.poll();

        expect(s.refunds).toEqual([]);
        expect(isRfqSwapTerminal(swap.state)).toBe(false);
        expect(swap.failure).toBeUndefined();
        expect(failures).toEqual([]);
        expect(await m.hasSwap(RFQ_ID)).toBe(true);
    });

    it("still ends `settled` when the counterparty resolves the lockup", async () => {
        // What the non-terminal state is FOR: the swap is still watched, so the
        // pass that reads a resolution still ends it — and the refusal's reason
        // goes with the state, since a settled swap carrying one reads as blocked.
        const s = spies();
        const swap = lightningSwap();
        let claimed = false;
        const m = manager({
            indexer: {
                getVtxos: async () =>
                    claimed
                        ? fakeIndexer({ vtxos: spentBy(CLAIM_SPEND.txid) }).getVtxos()
                        : fakeIndexer({ vtxos: exited() }).getVtxos(),
                getVirtualTxs: fakeIndexer({ txs: [CLAIM_SPEND] }).getVirtualTxs,
            } as unknown as LockupSpendIndexer,
            now: REFUND_LOCKTIME + 1,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();
        expect(swap.state).toBe("needs_counterparty");

        claimed = true;
        await m.poll();

        expect(swap.state).toBe("settled");
        expect(swap.blockedReason).toBeUndefined();
        expect(await m.hasSwap(RFQ_ID)).toBe(false);
    });

    it("reads an exit the counterparty has since spent as the spend", async () => {
        // `isUnrolled` is a LOCATION, not a spend fact, and a terminal spend
        // outranks it: once the output really is gone the swap ends on that
        // spend rather than sitting blocked behind a flag describing where the
        // money used to be.
        const s = spies();
        const swap = lightningSwap();
        const m = manager({
            indexer: fakeIndexer({
                vtxos: [{ ...LOCKUP_OUTPOINT, spentBy: CLAIM_SPEND.txid, isUnrolled: true }],
                txs: [CLAIM_SPEND],
            }),
            now: REFUND_LOCKTIME + 1,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();

        expect(swap.state).toBe("settled");
        expect(s.refunds).toEqual([]);
    });

    it("does not publish the preimage into a receive claim that cannot land", async () => {
        // The receive leg's version of the same hazard, and the worse one:
        // `claimLockup` spends the claim leaf offchain, so a spend that cannot
        // land still makes `P` public — and `P` is what lets the solver settle
        // the payer's held HTLC. The funded read is deliberately left claimable,
        // because the branch under test is the manager's and not
        // `findLockupVtxos`' own drop of exited outputs.
        const s = spies();
        const swap = receiveSwap();
        const m = manager({
            indexer: fakeIndexer({ vtxos: exited() }),
            now: REFUND_LOCKTIME - 3600,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();

        expect(s.lockupClaims).toEqual([]);
        expect(swap.state).toBe("needs_counterparty");
        expect(swap.blockedReason).toMatch(/unilaterally exited/);
    });

    it("claims the L1 fill anyway: the exit is one half's fact, not the swap's", async () => {
        // Why the check sits per-half instead of at step 1. The fill is a
        // different output, under a different key, on a different chain; a swap
        // blocked before step 2 would let its claim window pass in silence and
        // give up money the Arkade exit says nothing about.
        const s = spies();
        const swap = onchainSwap();
        const m = manager({
            indexer: exitedIndexer(),
            chain: fakeChain({ utxos: [FILL], mtp: SAFE_NOW }),
            now: SAFE_NOW,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();
        expect(s.claims).toHaveLength(1);
        expect(swap.claimTxid).toBe("dd".repeat(32));

        // The Arkade half is reached on the next pass — step 2 no longer ends
        // the pass once the claim is made — but before the refund window the
        // proven claim keeps the label: relabelling it would un-say something
        // the record can prove, and the exit is the other half's fact.
        await m.poll();

        expect(s.claims).toHaveLength(1);
        expect(swap.claimTxid).toBe("dd".repeat(32));
        expect(swap.state).toBe("claimed");
        expect(swap.blockedReason).toBeUndefined();
    });

    it("reports the exit once the refund window opens, without re-claiming", async () => {
        // The other side of the deferral above: past `refundLocktime` the Arkade
        // half is the live one, so the refusal wins the label — the same
        // hand-over `driveArkadeRefund` makes for a probe refusal.
        let now = SAFE_NOW;
        const s = spies();
        const swap = onchainSwap();
        const m = manager({
            indexer: exitedIndexer(),
            chain: fakeChain({ utxos: [FILL], mtp: SAFE_NOW }),
            now: () => now,
            spies: s,
        });
        await m.addSwap(swap);
        await m.poll();
        expect(swap.state).toBe("claimed");

        now = REFUND_LOCKTIME + 1;
        await m.poll();

        expect(s.claims).toHaveLength(1);
        expect(s.refunds).toEqual([]);
        expect(swap.claimTxid).toBe("dd".repeat(32));
        expect(swap.state).toBe("needs_counterparty");
        expect(swap.blockedReason).toMatch(/unilaterally exited/);
    });
});

describe("RfqSwapManager — bookkeeping", () => {
    it("validates poll intervals without rejecting zero", () => {
        const deps = { indexer: fakeIndexer({ vtxos: unspent() }), contracts: fakeContracts() };
        expect(() => new RfqSwapManager(deps, { pollIntervalMs: 0 })).not.toThrow();
        expect(() => new RfqSwapManager(deps, { pollIntervalMs: 2 ** 31 - 1 })).not.toThrow();
        for (const value of [-1, 0.5, NaN, Infinity, 2 ** 31]) {
            expect(() => new RfqSwapManager(deps, { pollIntervalMs: value })).toThrow(
                "pollIntervalMs",
            );
        }
    });

    const settledIndexer = () =>
        fakeIndexer({ vtxos: spentBy(CLAIM_SPEND.txid), txs: [CLAIM_SPEND] });

    it("persists every state change through saveSwap", async () => {
        const s = spies();
        const swap = lightningSwap();
        const m = manager({ indexer: settledIndexer(), now: SAFE_NOW, spies: s });
        await m.addSwap(swap);
        await m.poll();
        expect(s.saved).toEqual(["settled"]);
    });

    it("runs one action at a time per swap", async () => {
        let inFlight = 0;
        let overlapped = false;
        const s = spies({
            refund: async () => {
                inFlight += 1;
                overlapped ||= inFlight > 1;
                await Promise.resolve();
                inFlight -= 1;
                return { txid: "ee".repeat(32), amount: 1 };
            },
        });
        const swap = lightningSwap();
        const m = manager({ now: REFUND_LOCKTIME + 1, spies: s });
        m["monitored"].set(swap.rfqId, swap);

        await Promise.all([m.poll(), m.poll(), m.poll()]);
        expect(overlapped).toBe(false);
        expect(s.refunds).toHaveLength(1);
    });

    it("observes without acting when auto actions are off", async () => {
        const s = spies();
        const swap = onchainSwap();
        const m = manager({
            chain: fakeChain({ utxos: [FILL], mtp: SAFE_NOW }),
            now: SAFE_NOW,
            spies: s,
            enableAutoActions: false,
        });
        await m.addSwap(swap);
        await m.poll();

        expect(s.claims).toHaveLength(0);
        // but the caller is told the window is open, so it can act by hand
        expect(swap.state).toBe("claimable");
    });

    it("reports completion once, then drops the swap", async () => {
        const completed: RfqSwap[] = [];
        const s = spies();
        const m = new RfqSwapManager(
            { indexer: settledIndexer(), contracts: fakeContracts() },
            { now: () => SAFE_NOW, events: { onSwapCompleted: (swap) => completed.push(swap) } },
        );
        m.setCallbacks(s.callbacks);
        const swap = lightningSwap();
        await m.addSwap(swap);
        await m.poll();
        await m.poll();

        expect(completed).toHaveLength(1);
        expect(isRfqSwapTerminal(completed[0].state)).toBe(true);
        expect(await m.getPendingSwaps()).toHaveLength(0);
    });

    it("resolves waitForSwapCompletion when the trader's payout is decided", async () => {
        // For an onchain send that is the L1 claim, not the end of the record's
        // life — the manager goes on watching the lockup afterwards.
        const s = spies();
        const swap = onchainSwap();
        const m = manager({
            chain: fakeChain({ utxos: [FILL], mtp: SAFE_NOW }),
            now: SAFE_NOW,
            spies: s,
        });
        m["monitored"].set(swap.rfqId, swap);
        const waiting = m.waitForSwapCompletion(RFQ_ID);
        await m.poll();

        await expect(waiting).resolves.toEqual({ state: "claimed", txid: "dd".repeat(32) });
        expect(await m.hasSwap(RFQ_ID)).toBe(true); // still watching the lockup
    });

    it("resolves for a claimed onchain send the refund refusal has since relabelled", async () => {
        // The shape a restart loads when the Arkade half was refused after the
        // window: the L1 payout is done and the txid proves it, so the caller
        // must not hang waiting for a label that will never come back.
        const swap = onchainSwap({ state: "needs_counterparty", claimTxid: "dd".repeat(32) });
        const m = manager({ now: REFUND_LOCKTIME + 1, spies: spies() });
        await m.addSwap(swap);

        await expect(m.waitForSwapCompletion(RFQ_ID)).resolves.toEqual({
            state: "needs_counterparty",
            txid: "dd".repeat(32),
        });
    });

    it("settles a waiter only once the record has been persisted", async () => {
        // A caller that awaits completion and then reads its own storage must
        // not find the record still saying `pending`.
        const order: string[] = [];
        const s = spies();
        s.callbacks.saveSwap = async (swap) => {
            // A real repository write yields before it lands; settling a waiter
            // from the state change instead would slip in ahead of it.
            await Promise.resolve();
            order.push(`saved:${swap.state}`);
        };
        const swap = lightningSwap();
        const m = manager({ indexer: settledIndexer(), now: SAFE_NOW, spies: s });
        m["monitored"].set(swap.rfqId, swap);
        const waiting = m.waitForSwapCompletion(RFQ_ID).then(() => order.push("resolved"));
        await m.poll();
        await waiting;

        expect(order).toEqual(["saved:settled", "resolved"]);
    });

    it("does not settle a waiter or finalize when the record failed to persist", async () => {
        // The failure mirror of the test above. Reporting completion off a
        // write that threw tells the caller a swap is done that its own
        // storage never recorded — and on restart the manager re-drives the
        // stale record and replays action callbacks against it.
        const s = spies();
        s.callbacks.saveSwap = async () => {
            throw new Error("repository unavailable");
        };
        const swap = lightningSwap();
        const m = manager({ indexer: settledIndexer(), now: SAFE_NOW, spies: s });
        m["monitored"].set(swap.rfqId, swap);

        let settled = false;
        void m.waitForSwapCompletion(RFQ_ID).then(
            () => (settled = true),
            () => (settled = true),
        );
        await m.poll();
        await Promise.resolve();

        expect(settled).toBe(false);
        // Still monitored and still dirty, so the next pass retries the write
        // rather than the record being silently lost.
        expect(await m.hasSwap(RFQ_ID)).toBe(true);
        expect(m["dirty"].has(RFQ_ID)).toBe(true);
    });

    it("holds the per-swap lock across the save, so a direct poll cannot re-enter", async () => {
        // `arm()` serialises the timer path, but an explicit `poll()` — an
        // app-resume handler, say — is not. Releasing the lock before `save`
        // yields let a second pass through the in-progress guard and fire the
        // action callbacks again for the same swap.
        const s = spies();
        let releaseSave: (() => void) | undefined;
        let saveCalls = 0;
        s.callbacks.saveSwap = async () => {
            saveCalls += 1;
            await new Promise<void>((resolve) => {
                releaseSave = resolve;
            });
        };
        const swap = lightningSwap();
        const m = manager({ indexer: settledIndexer(), now: SAFE_NOW, spies: s });
        m["monitored"].set(swap.rfqId, swap);

        const first = m.poll();
        await vi.waitFor(() => expect(saveCalls).toBe(1));
        expect(await m.isProcessing(RFQ_ID)).toBe(true);
        await m.poll(); // re-entry attempt: must be a no-op while the save is in flight
        expect(saveCalls).toBe(1);

        releaseSave?.();
        await first;
    });

    it("rejects pending waiters when a swap is removed, rather than hanging them", async () => {
        const swap = lightningSwap();
        const m = manager({ now: SAFE_NOW, spies: spies() });
        m["monitored"].set(swap.rfqId, swap);
        const waiting = m.waitForSwapCompletion(RFQ_ID);
        await m.removeSwap(RFQ_ID);
        await expect(waiting).rejects.toThrow(/removed from monitoring/);
    });

    it("resolves a refund rather than rejecting it", async () => {
        const s = spies();
        const swap = lightningSwap();
        const m = manager({ now: REFUND_LOCKTIME + 1, spies: s });
        m["monitored"].set(swap.rfqId, swap);
        const waiting = m.waitForSwapCompletion(RFQ_ID);
        await m.poll();

        await expect(waiting).resolves.toEqual({ state: "refunded", txid: "ee".repeat(32) });
    });

    it("rejects waitForSwapCompletion only on a real failure", async () => {
        const s = spies({
            refund: async () => {
                throw new Error("FORFEIT_CLOSURE_LOCKED");
            },
        });
        const swap = lightningSwap();
        const m = manager({
            now: REFUND_LOCKTIME + REFUND_MTP_LAG_SECONDS,
            spies: s,
        });
        m["monitored"].set(swap.rfqId, swap);
        const waiting = m.waitForSwapCompletion(RFQ_ID);
        await m.poll();

        await expect(waiting).rejects.toThrow(/FORFEIT_CLOSURE_LOCKED/);
        // and a late asker still gets an answer instead of "not monitored"
        await expect(m.waitForSwapCompletion(RFQ_ID)).rejects.toThrow(/FORFEIT_CLOSURE_LOCKED/);
    });

    it("does not let a throwing listener derail the pass", async () => {
        const s = spies();
        const m = new RfqSwapManager(
            { indexer: settledIndexer(), contracts: fakeContracts() },
            {
                now: () => SAFE_NOW,
                events: {
                    onSwapUpdate: () => {
                        throw new Error("consumer blew up");
                    },
                },
            },
        );
        m.setCallbacks(s.callbacks);
        const swap = lightningSwap();
        await m.addSwap(swap);
        await m.poll();

        expect(swap.state).toBe("settled");
        expect(s.saved).toEqual(["settled"]);
    });

    it("polls on the configured interval once started, and stops on stop()", async () => {
        vi.useFakeTimers();
        try {
            const s = spies();
            const indexer = fakeIndexer({ vtxos: unspent() });
            const m = manager({ indexer, now: SAFE_NOW, spies: s });
            await m.start([lightningSwap()]);
            expect(indexer.vtxoCalls).toBe(1); // start polls immediately

            await vi.advanceTimersByTimeAsync(5_000);
            expect(indexer.vtxoCalls).toBe(2);

            await m.stop();
            await vi.advanceTimersByTimeAsync(20_000);
            expect(indexer.vtxoCalls).toBe(2);
        } finally {
            vi.useRealTimers();
        }
    });
});

/**
 * The lockup as a registered contract, and the indexer's push as a latency
 * optimization on top of a poll that still decides everything.
 *
 * The property under test throughout is the one from the module doc: an event
 * may only change WHEN a pass runs, never what that pass concludes. So the
 * tests that matter are the negative ones — a spend event over a lockup the
 * indexer still reports as open must leave the swap exactly where it was, and
 * an event naming a script this manager does not watch must do nothing at all.
 */
describe("RfqSwapManager — the lockup as a contract", () => {
    const swapWithLockup = (over: Partial<LightningSendSwap> = {}): LightningSendSwap =>
        lightningSwap({ lockup: LOCKUP_HANDLE, ...over });

    describe("registration", () => {
        it("registers the lockup under vhtlc-v2, at the script that was funded", async () => {
            const s = spies();
            const contracts = fakeContracts();
            const m = manager({ contracts, now: SAFE_NOW, spies: s });
            await m.addSwap(swapWithLockup());
            await m.poll();

            expect(contracts.created).toHaveLength(1);
            const row = contracts.created[0];
            expect(row.type).toBe(SWAP_LOCKUP_CONTRACT_TYPE);
            expect(row.script).toBe(LOCKUP_SCRIPT_HEX);
            expect(row.address).toBe("ark1lockup");
            expect(row.metadata).toMatchObject({ genericallySpendable: false });
            // The params must be the ones the SDK's own handler derives the
            // funded script back out of — a row that round-trips to anything
            // else is refused by `upsertContractRow`, so pin it here rather
            // than discover it against a live wallet.
            expect(hex.encode(VHTLCV2ContractHandler.createScript(row.params).pkScript)).toBe(
                LOCKUP_SCRIPT_HEX,
            );
        });

        it("registers once, however many passes run", async () => {
            const s = spies();
            const contracts = fakeContracts();
            const m = manager({ contracts, now: SAFE_NOW, spies: s });
            await m.addSwap(swapWithLockup());
            await m.poll();
            await m.poll();
            await m.poll();

            expect(contracts.created).toHaveLength(1);
        });

        it("refuses to register a covenant that is not the funded script", async () => {
            // The record disagrees with itself: its `lockupPkScript` names one
            // script and its covenant derives another. Rows are keyed by
            // script, so registering the covenant's would leave the FUNDED
            // lockup unwatched while reporting success.
            const s = spies();
            const contracts = fakeContracts();
            const failures: string[] = [];
            const m = manager({ contracts, now: SAFE_NOW, spies: s });
            m.onSwapFailed((_swap, error) => failures.push(error.message));

            await m.addSwap(swapWithLockup({ lockupPkScript: new Uint8Array(34).fill(9) }));
            await m.poll();

            expect(contracts.created).toEqual([]);
            expect(failures.some((f) => /does not match its lockupPkScript/.test(f))).toBe(true);
        });

        it("still drives the swap when registration fails, and retries it next pass", async () => {
            // Registration buys latency; it decides nothing. The refund below
            // it is gated on a timelock a missing contract row cannot move, so
            // failing the pass over bookkeeping would trade a real deadline for
            // an imaginary one.
            const s = spies();
            let broken = true;
            const contracts = fakeContracts({ failCreate: () => broken });
            const m = manager({
                contracts,
                now: REFUND_LOCKTIME,
                spies: s,
            });
            await m.addSwap(swapWithLockup());
            await m.poll();

            expect(contracts.created).toEqual([]);
            expect(s.refunds).toEqual([RFQ_ID]); // the money path ran anyway

            broken = false;
            const again = manager({ contracts, now: SAFE_NOW, spies: s });
            await again.addSwap(swapWithLockup());
            await again.poll();
            expect(contracts.created).toHaveLength(1);
        });

        it("says so once — not every pass — when there is no covenant to register", async () => {
            const s = spies();
            const contracts = fakeContracts();
            const failures: string[] = [];
            const m = manager({ contracts, now: SAFE_NOW, spies: s });
            m.onSwapFailed((_swap, error) => failures.push(error.message));

            await m.addSwap(lightningSwap()); // no `lockup`
            await m.poll();
            await m.poll();

            expect(failures.filter((f) => /carries no lockup script/.test(f))).toHaveLength(1);
            expect(contracts.created).toEqual([]);
        });

        it("counts a row the request path already wrote, instead of reporting it missing", async () => {
            // `requestLightningSend` registers before the caller can fund, and
            // returns no covenant object a polling caller has to carry — so a
            // record without `lockup` is the normal case, not a broken one.
            // Complaining here would report a problem that was already solved,
            // and would leave the row un-retired for good.
            const s = spies();
            const contracts = fakeContracts({
                preexisting: [{ script: LOCKUP_SCRIPT_HEX } as CreateContractParams],
            });
            const failures: string[] = [];
            const m = manager({
                indexer: fakeIndexer({ vtxos: spentBy(CLAIM_SPEND.txid), txs: [CLAIM_SPEND] }),
                contracts,
                now: SAFE_NOW,
                spies: s,
            });
            m.onSwapFailed((_swap, error) => failures.push(error.message));

            const swap = lightningSwap(); // no `lockup`
            await m.addSwap(swap);
            await m.poll();
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(failures).toEqual([]);
            expect(swap.state).toBe("settled");
            expect(contracts.retired).toEqual([{ script: LOCKUP_SCRIPT_HEX, watch: "retained" }]);
        });

        it("decides nothing about a covenant it could not look up", async () => {
            // An unreadable store means the row's existence is UNKNOWN. Calling
            // it absent would be a guess, and a permanent one — the answer is
            // settled once and never revisited.
            const s = spies();
            let broken = true;
            const contracts = fakeContracts({
                failRead: () => broken,
                preexisting: [{ script: LOCKUP_SCRIPT_HEX } as CreateContractParams],
            });
            const failures: string[] = [];
            const m = manager({ contracts, now: SAFE_NOW, spies: s });
            m.onSwapFailed((_swap, error) => failures.push(error.message));

            await m.addSwap(lightningSwap()); // no `lockup`
            await m.poll();
            expect(failures.some((f) => /carries no lockup script/.test(f))).toBe(false);

            broken = false;
            await m.poll();
            expect(failures.filter((f) => /carries no lockup script/.test(f))).toEqual([]);
        });

        it("needs no contract manager at all", async () => {
            const s = spies();
            const m = manager({
                indexer: fakeIndexer({ vtxos: spentBy(CLAIM_SPEND.txid), txs: [CLAIM_SPEND] }),
                now: SAFE_NOW,
                spies: s,
            });
            const swap = swapWithLockup();
            await m.addSwap(swap);
            await m.poll();

            expect(swap.state).toBe("settled");
        });
    });

    describe("the subscription", () => {
        it("runs a pass for the named swap the moment an event arrives", async () => {
            const s = spies();
            const contracts = fakeContracts();
            const indexer = fakeIndexer({
                vtxos: spentBy(CLAIM_SPEND.txid),
                txs: [CLAIM_SPEND],
            });
            const m = manager({ indexer, contracts, now: SAFE_NOW, spies: s });
            // `start` subscribes; its immediate pass would settle the swap on
            // its own, so the swap is added AFTER, with the timer far away.
            await m.start([]);
            const swap = swapWithLockup();
            m.onSwapUpdate(() => {});

            const before = indexer.vtxoCalls;
            await m.addSwap(swap);
            expect(swap.state).toBe("settled");
            expect(indexer.vtxoCalls).toBeGreaterThan(before);
            await m.stop();
        });

        it("re-reads the chain rather than believing the event", async () => {
            // THE property. The lockup still reads OPEN, and a `vtxo_spent`
            // says otherwise. The event must not be able to end the swap: it
            // only causes a pass, and that pass asks the indexer, which says
            // the money is still there.
            const s = spies();
            const contracts = fakeContracts();
            const indexer = fakeIndexer({ vtxos: unspent() });
            const m = manager({ indexer, contracts, now: SAFE_NOW, spies: s });
            const swap = swapWithLockup();
            await m.start([swap]);

            const before = indexer.vtxoCalls;
            contracts.emit(lockupEvent("vtxo_spent"));
            await Promise.resolve();
            await Promise.resolve();
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(indexer.vtxoCalls).toBeGreaterThan(before); // it looked
            expect(swap.state).toBe("pending"); // and believed what it saw
            expect(s.refunds).toEqual([]);
            await m.stop();
        });

        it("ignores an event on the same script that carries no contract", async () => {
            const s = spies();
            const contracts = fakeContracts();
            const indexer = fakeIndexer({ vtxos: unspent() });
            const m = manager({ indexer, contracts, now: SAFE_NOW, spies: s });
            const swap = swapWithLockup();
            await m.start([swap]);

            const before = indexer.vtxoCalls;
            contracts.emit(watchedScriptEvent("vtxo_spent"));
            await Promise.resolve();
            await Promise.resolve();
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(indexer.vtxoCalls).toBe(before);
            expect(swap.state).toBe("pending");
            await m.stop();
        });

        it("ignores an event for a script it does not watch", async () => {
            const s = spies();
            const contracts = fakeContracts();
            const indexer = fakeIndexer({ vtxos: unspent() });
            const m = manager({ indexer, contracts, now: SAFE_NOW, spies: s });
            await m.start([swapWithLockup()]);

            const before = indexer.vtxoCalls;
            contracts.emit(lockupEvent("vtxo_spent", "ff".repeat(34)));
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(indexer.vtxoCalls).toBe(before);
            await m.stop();
        });

        it("re-polls everything after the stream resets", async () => {
            // A dropped stream may have swallowed events while it was down, so
            // the whole set is re-read rather than trusted.
            const s = spies();
            const contracts = fakeContracts();
            const indexer = fakeIndexer({ vtxos: unspent() });
            const m = manager({ indexer, contracts, now: SAFE_NOW, spies: s });
            await m.start([swapWithLockup()]);

            const before = indexer.vtxoCalls;
            contracts.emit({ type: "connection_reset", timestamp: 1 });
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(indexer.vtxoCalls).toBeGreaterThan(before);
            await m.stop();
        });

        it("drops the subscription on stop() and takes it back on start()", async () => {
            const s = spies();
            const contracts = fakeContracts();
            const m = manager({ contracts, now: SAFE_NOW, spies: s });
            expect(contracts.listenerCount()).toBe(0);

            await m.start([swapWithLockup()]);
            expect(contracts.listenerCount()).toBe(1);

            await m.stop();
            expect(contracts.listenerCount()).toBe(0);

            await m.start([]);
            expect(contracts.listenerCount()).toBe(1);
            await m.stop();
        });
    });

    it("stops watching the contract once the swap is over, and never deletes it", async () => {
        const s = spies();
        const contracts = fakeContracts();
        const m = manager({
            indexer: fakeIndexer({ vtxos: spentBy(CLAIM_SPEND.txid), txs: [CLAIM_SPEND] }),
            contracts,
            now: SAFE_NOW,
            spies: s,
        });
        const swap = swapWithLockup();
        await m.addSwap(swap);
        await m.poll();
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(swap.state).toBe("settled");
        expect(contracts.retired).toEqual([{ script: LOCKUP_SCRIPT_HEX, watch: "retained" }]);
        // The row survives — it is what keeps the lockup's VTXOs annotatable —
        // but it is out of every background channel.
        expect(contracts.created.map((row) => row.script)).toEqual([LOCKUP_SCRIPT_HEX]);
        expect(contracts.watched()).toEqual([]);
    });

    it("reports a settled swap as completed only, when retiring its lockup fails", async () => {
        // Retiring syncs the lockup first, so it fails whenever the indexer is down. By then
        // `finalize` has told listeners the swap completed; a failure event on top would
        // report one swap as both.
        const s = spies();
        const contracts = fakeContracts({ failRetire: () => true });
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const completed: string[] = [];
        const failures: string[] = [];
        const m = manager({
            indexer: fakeIndexer({ vtxos: spentBy(CLAIM_SPEND.txid), txs: [CLAIM_SPEND] }),
            contracts,
            now: SAFE_NOW,
            spies: s,
        });
        m.onSwapCompleted((swap) => completed.push(swap.rfqId));
        m.onSwapFailed((_swap, error) => failures.push(error.message));

        const swap = swapWithLockup();
        await m.addSwap(swap);
        await m.poll();
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(swap.state).toBe("settled");
        expect(completed).toEqual([RFQ_ID]);
        expect(failures).toEqual([]);
        expect(contracts.watched()).toEqual([LOCKUP_SCRIPT_HEX]);
        expect(warn).toHaveBeenCalledWith(
            expect.stringContaining(RFQ_ID),
            expect.objectContaining({ message: expect.stringContaining("Cannot retire") }),
        );
        warn.mockRestore();
    });

    it("does not try to retire a row it never managed to write", async () => {
        // A swap whose registration was REFUSED — here because its covenant
        // disagreed with its funded script — still reaches a terminal state.
        // Retiring a script with no row throws "not found", which would surface
        // as a second, misleading FAILURE on a swap that in fact settled. The
        // registration refusal is worth reporting; a phantom one is not.
        const s = spies();
        const contracts = fakeContracts();
        const failures: string[] = [];
        const m = manager({
            indexer: fakeIndexer({ vtxos: spentBy(CLAIM_SPEND.txid), txs: [CLAIM_SPEND] }),
            contracts,
            now: SAFE_NOW,
            spies: s,
        });
        m.onSwapFailed((_swap, error) => failures.push(error.message));

        const swap = swapWithLockup({ lockupPkScript: new Uint8Array(34).fill(9) });
        await m.addSwap(swap);
        await m.poll();
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(swap.state).toBe("settled");
        expect(contracts.retired).toEqual([]);
        expect(failures).toHaveLength(1);
        expect(failures[0]).toMatch(/does not match its lockupPkScript/);
    });

    it("leaves the contract alone when a swap is merely removed", async () => {
        // Removal says this manager stops driving the swap, not that the
        // lockup is done — the row may still be watching real money.
        const s = spies();
        const contracts = fakeContracts();
        const m = manager({ contracts, now: SAFE_NOW, spies: s });
        await m.addSwap(swapWithLockup());
        await m.poll();
        await m.removeSwap(RFQ_ID);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(contracts.created).toHaveLength(1);
        expect(contracts.retired).toEqual([]);
        expect(contracts.watched()).toEqual([LOCKUP_SCRIPT_HEX]);
    });

    it("hands a needs-recovery refusal to the caller intact, and keeps retrying", async () => {
        // A swept lockup cannot be refunded by any offchain spend until it is
        // recovered into a fresh batch. The manager cannot recover it — but the
        // caller can, while the window is still open — so it keeps retrying AND
        // reports which failure this is, unflattened, so the caller can act.
        const swept = [{ txid: "55".repeat(32), vout: 3, value: 8_000, recoverable: true }];
        const s = spies({
            refund: () =>
                Promise.reject(
                    new LockupNeedsRecoveryError(["55".repeat(32) + ":3"], BigInt(REFUND_LOCKTIME)),
                ),
        });
        const seen: unknown[] = [];
        const m = manager({ now: REFUND_LOCKTIME, spies: s });
        m.onSwapFailed((_swap, error) => seen.push(error));

        const swap = swapWithLockup();
        await m.addSwap(swap);
        await m.poll();
        await m.poll();

        expect(seen).toHaveLength(2); // retried, not given up on
        expect(seen[0]).toBeInstanceOf(LockupNeedsRecoveryError);
        expect((seen[0] as LockupNeedsRecoveryError).outpoints).toEqual([swept[0].txid + ":3"]);
        expect(swap.state).toBe("pending"); // still inside the MTP window
    });

    it("stops reacting to events for a removed swap", async () => {
        const s = spies();
        const contracts = fakeContracts();
        const indexer = fakeIndexer({ vtxos: unspent() });
        const m = manager({ indexer, contracts, now: SAFE_NOW, spies: s });
        await m.start([swapWithLockup()]);
        await m.removeSwap(RFQ_ID);

        const before = indexer.vtxoCalls;
        contracts.emit(lockupEvent("vtxo_spent"));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(indexer.vtxoCalls).toBe(before);
        await m.stop();
    });
});

/**
 * The manager as the owner of its own persistence.
 *
 * What a consumer used to write by hand — the restore loop, the retention
 * pass, and a `saveSwap` that could not compose the FIRST write of a swap at
 * all, because `createRfqSwapRecord` wants request-time facts the live record
 * does not carry and `updateRfqSwapRecord` wants a record that does not exist
 * yet. That origin trap is what these tests are mostly about: where the origin
 * comes from, what happens when it cannot, and that the write it produces is
 * the one waiters and finalization are gated on.
 *
 * The other half is the sink matrix. A repository and a `saveSwap` are
 * independent options, so there are four configurations and each has a rule:
 * both gate, either alone gates, and neither means process-local. Wiring the
 * repository does NOT weaken `saveSwap` — a rejection from it still holds the
 * pass back, exactly as it does today.
 */
describe("RfqSwapManager — manager-owned persistence", () => {
    const LOCKUP_ADDRESS = LOCKUP.address("tark", key(3)).encode();
    const RECEIVE_ADDRESS = RECEIVE_LOCKUP.address("tark", key(3)).encode();

    const sendOrigin = (over: Partial<RfqSwapOrigin> = {}): RfqSwapOrigin => ({
        kind: "lightning_send",
        lockupAddress: LOCKUP_ADDRESS,
        profile: {
            signer: { signingDescriptor: `tr(${hex.encode(key(13))})` },
            hashlock: { paymentHash: PAYMENT_HASH },
        },
        amount: LOCKUP_VALUE,
        fundingTxid: "fa".repeat(32),
        ...over,
    });

    const receiveOrigin = (): RfqSwapOrigin => ({
        kind: "lightning_receive",
        lockupAddress: RECEIVE_ADDRESS,
        profile: {
            signer: { signingDescriptor: `tr(${hex.encode(key(13))})` },
            hashlock: { paymentHash: PAYMENT_HASH },
            expectedAmount: LOCKUP_VALUE,
            payoutAddress: "tark1payout",
        },
    });

    /**
     * A record store that can be made to fail. Typed against the production
     * seam, so a change to `RfqSwapRecordStore` breaks this at compile time,
     * and it counts writes — several tests turn on a write NOT having happened.
     */
    type FakeStore = RfqSwapRecordStore & {
        records: Map<string, RfqSwapRecord>;
        writes: RfqSwapRecord[];
        removed: string[];
        failWrite?: boolean;
        failRead?: boolean;
    };

    const fakeStore = (seed: RfqSwapRecord[] = []): FakeStore => {
        const store: FakeStore = {
            records: new Map(seed.map((record) => [record.rfqId, record])),
            writes: [],
            removed: [],
            async saveRfqSwap(record) {
                if (store.failWrite) throw new Error("record store unavailable");
                store.writes.push(record);
                store.records.set(record.rfqId, record);
            },
            async getRfqSwap(rfqId) {
                if (store.failRead) throw new Error("record store unavailable");
                return store.records.get(rfqId);
            },
            async getRfqSwapsPage(filter, page) {
                if (store.failRead) throw new Error("record store unavailable");
                const rows = [...store.records.values()]
                    .filter(
                        (row) =>
                            (filter.state === undefined || row.state === filter.state) &&
                            (filter.since === undefined || row.updatedAt >= filter.since) &&
                            (!page.after ||
                                row.updatedAt > page.after.updatedAt ||
                                (row.updatedAt === page.after.updatedAt &&
                                    row.rfqId > page.after.rfqId)),
                    )
                    .sort((a, b) => a.updatedAt - b.updatedAt || a.rfqId.localeCompare(b.rfqId))
                    .slice(0, page.limit + 1);
                return pageResult(rows, page.limit, (row) => ({
                    updatedAt: row.updatedAt,
                    rfqId: row.rfqId,
                }));
            },
            async removeRfqSwap(rfqId) {
                store.removed.push(rfqId);
                store.records.delete(rfqId);
            },
        };
        return store;
    };

    /** The contract row registration writes before an address can be funded —
     * which is where `restoreFromRepository` gets each covenant back from. */
    const rowFor = (script: typeof LOCKUP, address: string): CreateContractParams => ({
        type: SWAP_LOCKUP_CONTRACT_TYPE,
        params: VHTLCV2ContractHandler.serializeParams(script.options),
        script: hex.encode(script.pkScript),
        address,
    });

    const storedSend = (over: Partial<RfqSwapRecord> = {}): RfqSwapRecord => ({
        ...createRfqSwapRecord(sendOrigin(), lightningSwap()),
        ...over,
    });

    /** An indexer that ends the swap `settled`, so a pass has something to
     * write. Most tests here are about the WRITE, and a swap that stays
     * `pending` past its first record makes none. */
    const settlingIndexer = () =>
        fakeIndexer({ vtxos: spentBy(CLAIM_SPEND.txid), txs: [CLAIM_SPEND] });

    describe("where the first record's origin comes from", () => {
        it("writes a swap's first record from the origin handed to addSwap", async () => {
            const store = fakeStore();
            const s = spies();
            const m = manager({
                repository: store,
                // An empty contract store is exactly the missing-row shape:
                // one per-record covenant miss, not a refused restore.
                contracts: fakeContracts(),
                now: SAFE_NOW,
                spies: s,
            });

            await m.addSwap(lightningSwap(), sendOrigin());
            await m.poll();

            const record = store.records.get(RFQ_ID);
            expect(record?.kind).toBe("lightning_send");
            expect(record?.state).toBe("pending");
            // The origin half is what no live swap carries and no later pass
            // can reconstruct — the whole reason the parameter exists.
            expect(record?.lockupAddress).toBe(LOCKUP_ADDRESS);
            expect(record?.fundingTxid).toBe("fa".repeat(32));
            expect(record?.amount).toBe(LOCKUP_VALUE);
        });

        it("resolves the origin from the store for a swap it already holds", async () => {
            // The restart case: the consumer rebuilt the swap itself and hands
            // it over with no origin, because the store is already the origin.
            const store = fakeStore([storedSend()]);
            const s = spies();
            const m = manager({
                indexer: settlingIndexer(),
                repository: store,
                now: SAFE_NOW,
                spies: s,
            });

            await m.addSwap(lightningSwap({ state: "pending" }));
            await m.poll();

            expect(store.writes.at(-1)?.state).toBe("settled");
            expect(store.writes.at(-1)?.lockupAddress).toBe(LOCKUP_ADDRESS);
            expect(store.writes.at(-1)?.fundingTxid).toBe("fa".repeat(32));
        });

        it("refuses a swap the store has never seen and that carries no origin", async () => {
            // At the DOOR, not at the first write: by then the funding is
            // broadcast and the record would exist only in memory.
            const store = fakeStore();
            const s = spies();
            const m = manager({ repository: store, now: SAFE_NOW, spies: s });

            await expect(m.addSwap(lightningSwap())).rejects.toBeInstanceOf(RfqSwapOriginRequired);
            expect(await m.hasSwap(RFQ_ID)).toBe(false);
            expect(store.writes).toHaveLength(0);
        });

        it("refuses an origin belonging to a different corridor, at the same door", async () => {
            // Left to the first write this surfaces a pass later, with the swap
            // monitored and the funding broadcast — and then keeps surfacing,
            // since the write path retries a dirty record every poll and the
            // mismatch throws deterministically. A receive origin projected off
            // a send swap also writes `expectedAmount: undefined` over the
            // caller's own value, so the record would be wrong, not just late.
            const store = fakeStore();
            const s = spies();
            const m = manager({ repository: store, now: SAFE_NOW, spies: s });

            await expect(m.addSwap(lightningSwap(), receiveOrigin())).rejects.toThrow(
                /lightning_receive origin paired with a lightning_send swap/,
            );
            expect(await m.hasSwap(RFQ_ID)).toBe(false);
            expect(store.writes).toHaveLength(0);
        });

        it("refuses an origin naming a lockup this swap does not watch", async () => {
            // The quieter half of the same check: the record stores no
            // `lockupPkScript`, so a restore would derive one from this address
            // and watch a covenant the swap never had.
            const store = fakeStore();
            const s = spies();
            const m = manager({ repository: store, now: SAFE_NOW, spies: s });

            await expect(
                m.addSwap(lightningSwap(), sendOrigin({ lockupAddress: RECEIVE_ADDRESS })),
            ).rejects.toThrow(/not the same swap/);
            expect(await m.hasSwap(RFQ_ID)).toBe(false);
            expect(store.writes).toHaveLength(0);
        });

        it("applies the same rule to start(), and tracks nothing when it fails", async () => {
            const store = fakeStore();
            const s = spies();
            const m = manager({ repository: store, now: SAFE_NOW, spies: s });

            await expect(
                m.start([lightningSwap(), lightningSwap({ rfqId: "b2".repeat(32) })]),
            ).rejects.toBeInstanceOf(RfqSwapOriginRequired);
            expect(await m.getPendingSwaps()).toHaveLength(0);
            await m.stop();
        });

        it("leaves the parameter inert with no repository wired", async () => {
            const s = spies();
            const m = manager({ now: SAFE_NOW, spies: s });

            await m.addSwap(lightningSwap());

            expect(await m.hasSwap(RFQ_ID)).toBe(true);
        });
    });

    describe("the write, and what it gates", () => {
        it("persists the new state on any pass that changed one", async () => {
            const store = fakeStore();
            const s = spies();
            const m = manager({
                indexer: settlingIndexer(),
                repository: store,
                now: SAFE_NOW,
                spies: s,
            });

            await m.addSwap(lightningSwap(), sendOrigin());
            await m.poll();

            expect(store.records.get(RFQ_ID)?.state).toBe("settled");
        });

        it("holds waiters and finalization back when the canonical write fails", async () => {
            const store = fakeStore();
            store.failWrite = true;
            const failures: string[] = [];
            const s = spies();
            const m = manager({
                indexer: settlingIndexer(),
                repository: store,
                now: SAFE_NOW,
                spies: s,
            });
            m.onSwapFailed((_swap, error) => failures.push(error.message));
            const completed: string[] = [];
            m.onSwapCompleted((swap) => completed.push(swap.rfqId));

            await m.addSwap(lightningSwap(), sendOrigin());
            await m.poll();

            expect(failures.some((message) => message.includes("record store"))).toBe(true);
            expect(completed).toHaveLength(0);
            // Still monitored, so the next pass retries the write.
            expect(await m.hasSwap(RFQ_ID)).toBe(true);
            // And the secondary sink never saw a state the record of record
            // refused: projecting it would put `saveSwap` ahead of the store.
            expect(s.saved).toHaveLength(0);

            store.failWrite = false;
            await m.poll();

            expect(store.records.get(RFQ_ID)?.state).toBe("settled");
            expect(completed).toEqual([RFQ_ID]);
            expect(s.saved).toContain("settled");
        });

        it("still lets a rejected saveSwap hold the pass back, repository or not", async () => {
            // The regression guard for the one thing this item could plausibly
            // have weakened. `saveSwap` is a second sink now, not a demoted
            // one: both writes gate.
            const store = fakeStore();
            const s = spies();
            s.callbacks.saveSwap = async () => {
                throw new Error("secondary sink unavailable");
            };
            const completed: string[] = [];
            const m = manager({
                indexer: settlingIndexer(),
                repository: store,
                now: SAFE_NOW,
                spies: s,
            });
            m.onSwapCompleted((swap) => completed.push(swap.rfqId));

            await m.addSwap(lightningSwap(), sendOrigin());
            await m.poll();

            // The canonical write DID land — it runs first and succeeded.
            expect(store.records.get(RFQ_ID)?.state).toBe("settled");
            expect(completed).toHaveLength(0);
            expect(await m.hasSwap(RFQ_ID)).toBe(true);
        });

        it("keeps state process-local when neither sink is wired", async () => {
            const swap = lightningSwap();
            const completed: string[] = [];
            const m = new RfqSwapManager(
                {
                    indexer: fakeIndexer({ vtxos: spentBy(CLAIM_SPEND.txid), txs: [CLAIM_SPEND] }),
                    contracts: fakeContracts(),
                },
                { now: () => SAFE_NOW },
            );
            m.setCallbacks({ refundArkade: async () => null });
            m.onSwapCompleted((s) => completed.push(s.rfqId));

            await m.addSwap(swap);
            await m.poll();

            expect(swap.state).toBe("settled");
            expect(completed).toEqual([RFQ_ID]);
        });
    });

    describe("restoreFromRepository", () => {
        const contractsFor = (...rows: CreateContractParams[]) =>
            fakeContracts({ preexisting: rows });

        it("rebuilds every stored record and drives it", async () => {
            const store = fakeStore([storedSend()]);
            const s = spies();
            const m = manager({
                indexer: settlingIndexer(),
                contracts: contractsFor(rowFor(LOCKUP, LOCKUP_ADDRESS)),
                repository: store,
                now: SAFE_NOW,
                spies: s,
            });

            const result = await m.restoreFromRepository();

            expect(result.restored.map((swap) => swap.rfqId)).toEqual([RFQ_ID]);
            expect(result.failed).toHaveLength(0);
            expect(await m.hasSwap(RFQ_ID)).toBe(true);

            await m.poll();

            expect(store.records.get(RFQ_ID)?.state).toBe("settled");
        });

        it("restores the last receive-claim failure before closing the window", async () => {
            let now = REFUND_LOCKTIME - 3600;
            const store = fakeStore();
            const failures: string[] = [];
            const firstSpies = spies({
                claimLockup: async () => {
                    throw new Error("Arkade operator unreachable");
                },
            });
            const first = manager({
                indexer: fakeIndexer({ vtxos: unspent() }),
                contracts: fakeContracts({
                    preexisting: REGISTERED_LOCKUP_ROWS(),
                    vtxos: () => [{ ...LOCKUP_OUTPOINT, value: LOCKUP_VALUE }],
                }),
                repository: store,
                now: () => now,
                spies: firstSpies,
            });
            first.onSwapFailed((_swap, error) => failures.push(error.message));

            await first.addSwap(receiveSwap(), receiveOrigin());
            await first.poll();

            expect(store.records.get(RFQ_ID)?.state).toBe("claimable");
            expect(store.records.get(RFQ_ID)?.claimFailure).toBe("Arkade operator unreachable");
            expect(store.records.get(RFQ_ID)?.failure).toBeUndefined();
            expect(failures).toEqual(["Arkade operator unreachable"]);

            now = REFUND_LOCKTIME + REFUND_MTP_LAG_SECONDS;
            const resumedSpies = spies();
            const resumed = manager({
                indexer: fakeIndexer({ vtxos: [] }),
                contracts: contractsFor(rowFor(RECEIVE_LOCKUP, RECEIVE_ADDRESS)),
                repository: store,
                now: () => now,
                spies: resumedSpies,
            });

            const result = await resumed.restoreFromRepository();
            expect(result.failed).toHaveLength(0);
            expect(result.restored).toHaveLength(1);
            const [swap] = result.restored;
            expect(swap?.claimFailure).toBe("Arkade operator unreachable");

            await resumed.poll();

            expect(swap?.state).toBe("failed");
            expect(swap?.failure).toBe("Arkade operator unreachable");
            expect(store.records.get(RFQ_ID)?.failure).toBe("Arkade operator unreachable");
            expect(store.records.get(RFQ_ID)?.claimFailure).toBeUndefined();
            await expect(resumed.waitForSwapCompletion(RFQ_ID)).rejects.toThrow(
                /Arkade operator unreachable/,
            );
        });

        it("pages only active swaps and resolves terminal history on demand", async () => {
            const terminalId = "b2".repeat(32);
            const store = fakeStore([
                storedSend(),
                storedSend({ rfqId: terminalId, state: "settled", updatedAt: SAFE_NOW - 1 }),
            ]);
            const pages = vi.spyOn(store, "getRfqSwapsPage");
            const m = manager({
                contracts: contractsFor(rowFor(LOCKUP, LOCKUP_ADDRESS)),
                repository: store,
                now: SAFE_NOW,
                spies: spies(),
            });

            const result = await m.restoreFromRepository();

            expect(result.restored.map((swap) => swap.rfqId)).toEqual([RFQ_ID]);
            expect(result.failed).toEqual([]);
            expect(pages.mock.calls.map(([filter]) => filter.state)).toEqual([
                ...RFQ_SWAP_ACTIVE_STATES,
            ]);
            expect((await m.getStats()).finishedSwaps).toBe(0);
            await expect(m.waitForSwapCompletion(terminalId)).resolves.toEqual({
                state: "settled",
                txid: undefined,
            });
            await m.removeSwap(terminalId);
            await expect(m.waitForSwapCompletion(terminalId)).rejects.toThrow(/not monitored/);
        });

        it.each([
            [
                "the secondary sink",
                (_: FakeStore, s: ReturnType<typeof spies>) => {
                    const saveSwap = s.callbacks.saveSwap;
                    s.callbacks.saveSwap = async () => {
                        throw new Error("sink unavailable");
                    };
                    return () => {
                        s.callbacks.saveSwap = saveSwap;
                    };
                },
            ],
            [
                "the repository",
                (store: FakeStore) => {
                    store.failWrite = true;
                    return () => {
                        store.failWrite = false;
                    };
                },
            ],
        ])("retries a corrected send %s refused, without re-reading", async (_, refuse) => {
            const store = fakeStore([storedSend({ state: "refunded", updatedAt: 1 })]);
            const s = spies();
            const recover = refuse(store, s);
            const indexer = settlingIndexer();
            const m = manager({
                indexer,
                contracts: contractsFor(rowFor(LOCKUP, LOCKUP_ADDRESS)),
                repository: store,
                now: SAFE_NOW,
                spies: s,
            });

            await expect(m.recheckRefundedSends()).resolves.toEqual([]);
            expect(await m.hasSwap(RFQ_ID)).toBe(true);

            await m.poll();
            expect(await m.hasSwap(RFQ_ID)).toBe(true);

            recover();
            const reads = vi.spyOn(indexer, "getVtxos");
            await m.poll();

            expect(reads).not.toHaveBeenCalled();
            expect(store.records.get(RFQ_ID)?.state).toBe("settled");
            expect(s.saved).toContain("settled");
            expect(await m.hasSwap(RFQ_ID)).toBe(false);
        });

        it("corrects a refunded send without a refund txid that reads claimed", async () => {
            const store = fakeStore([
                storedSend({
                    state: "refunded",
                    lockupSpendTxids: ["cc".repeat(32)],
                    updatedAt: 1,
                }),
            ]);
            const m = manager({
                indexer: settlingIndexer(),
                contracts: contractsFor(rowFor(LOCKUP, LOCKUP_ADDRESS)),
                repository: store,
                now: SAFE_NOW,
                spies: spies(),
            });
            const states: RfqSwapState[] = [];
            m.onSwapUpdate((updated) => states.push(updated.state));

            const settled = await m.recheckRefundedSends();

            expect(settled.map((swap) => swap.rfqId)).toEqual([RFQ_ID]);
            expect(states).toEqual(["settled"]);
            expect(store.records.get(RFQ_ID)?.state).toBe("settled");
            expect(store.records.get(RFQ_ID)?.settlementPreimageHex).toBe(hex.encode(PREIMAGE));
            // The claim read names no ark tx, and the stored refund spend is not what ended it.
            expect(store.records.get(RFQ_ID)?.lockupSpendTxids).toBeUndefined();
            expect(await m.hasSwap(RFQ_ID)).toBe(false);
        });

        it.each([
            [
                "a refund",
                () => {
                    const refund = spendOfLockup({ leaf: "refundWithoutReceiver" });
                    return fakeIndexer({ vtxos: spentBy(refund.txid), txs: [refund] });
                },
            ],
            ["nothing", () => fakeIndexer({ vtxos: [] })],
        ])("leaves a refunded send alone when the lockup reads %s", async (_, indexer) => {
            const stored = storedSend({
                state: "refunded",
                lockupSpendTxids: ["cc".repeat(32)],
                updatedAt: 1,
            });
            const store = fakeStore([stored]);
            const m = manager({
                indexer: indexer(),
                contracts: contractsFor(rowFor(LOCKUP, LOCKUP_ADDRESS)),
                repository: store,
                now: SAFE_NOW,
                spies: spies(),
            });
            const states: RfqSwapState[] = [];
            m.onSwapUpdate((updated) => states.push(updated.state));

            await expect(m.recheckRefundedSends()).resolves.toEqual([]);
            await expect(m.recheckRefundedSends()).resolves.toEqual([]);

            expect(states).toEqual([]);
            expect(store.records.get(RFQ_ID)).toEqual(stored);
            expect(await m.hasSwap(RFQ_ID)).toBe(false);
        });

        it("never replaces a live swap when paging returns it again", async () => {
            const store = fakeStore([storedSend()]);
            const m = manager({ repository: store, now: SAFE_NOW, spies: spies() });
            const params = async () => VHTLCV2ContractHandler.serializeParams(LOCKUP.options);

            const result = await m.restoreFromRepository({
                params: async (record) => {
                    // As if a poll persisted a transition mid-restore.
                    store.records.set(record.rfqId, { ...record, state: "claimable" });
                    return params();
                },
            });
            expect(result.restored.map((swap) => swap.rfqId)).toEqual([RFQ_ID]);

            let inner: Awaited<ReturnType<typeof m.restoreFromRepository>> | undefined;
            const m2 = manager({
                repository: fakeStore([storedSend()]),
                now: SAFE_NOW,
                spies: spies(),
            });
            const outer = await m2.restoreFromRepository({
                params: async () => {
                    inner ??= await m2.restoreFromRepository({ params });
                    return params();
                },
            });
            expect(inner?.restored.map((swap) => swap.rfqId)).toEqual([RFQ_ID]);
            expect(outer.restored).toEqual([]);
        });

        it("keeps a swap removed while its restore is pending removed", async () => {
            const params = async () => VHTLCV2ContractHandler.serializeParams(LOCKUP.options);
            for (const removedEarlier of [false, true]) {
                const m = manager({
                    repository: fakeStore([storedSend()]),
                    now: SAFE_NOW,
                    spies: spies(),
                });
                if (removedEarlier) await m.removeSwap(RFQ_ID);
                const result = await m.restoreFromRepository({
                    params: async (record) => {
                        await m.removeSwap(record.rfqId);
                        return params();
                    },
                });
                expect(result.restored).toEqual([]);
                expect(await m.hasSwap(RFQ_ID)).toBe(false);
            }

            // Without a removal mid-rebuild, restore still overrides an earlier one.
            const m = manager({
                repository: fakeStore([storedSend()]),
                now: SAFE_NOW,
                spies: spies(),
            });
            await m.removeSwap(RFQ_ID);
            const result = await m.restoreFromRepository({ params });
            expect(result.restored.map((swap) => swap.rfqId)).toEqual([RFQ_ID]);
            expect(await m.hasSwap(RFQ_ID)).toBe(true);
        });

        it("keeps the legacy terminal restore available explicitly", async () => {
            const store = fakeStore([storedSend({ state: "settled", updatedAt: SAFE_NOW - 1 })]);
            const m = manager({
                contracts: contractsFor(rowFor(LOCKUP, LOCKUP_ADDRESS)),
                repository: store,
                now: SAFE_NOW,
                spies: spies(),
            });

            const result = await m.restoreFromRepository({ includeTerminal: true });

            expect(result.restored.map((swap) => swap.rfqId)).toEqual([RFQ_ID]);
            await expect(m.waitForSwapCompletion(RFQ_ID)).resolves.toMatchObject({
                state: "settled",
            });
        });

        it("answers persisted terminal outcomes without a covenant lookup", async () => {
            const receiveId = "b2".repeat(32);
            const onchainId = "c3".repeat(32);
            const failedId = "d4".repeat(32);
            const settledReceiveId = "e5".repeat(32);
            const store = fakeStore([
                storedSend({
                    state: "refunded",
                    updatedAt: SAFE_NOW,
                    refundTxid: "aa".repeat(32),
                }),
                storedSend({
                    rfqId: receiveId,
                    kind: "lightning_receive",
                    state: "refunded",
                    updatedAt: SAFE_NOW,
                    profile: { claimTxid: "bb".repeat(32) },
                }),
                storedSend({
                    rfqId: settledReceiveId,
                    kind: "lightning_receive",
                    state: "settled",
                    updatedAt: SAFE_NOW,
                    profile: { claimTxid: "ee".repeat(32) },
                }),
                storedSend({
                    rfqId: onchainId,
                    kind: "onchain_send",
                    state: "settled",
                    updatedAt: SAFE_NOW,
                    profile: { claimTxid: "cc".repeat(32) },
                }),
                storedSend({
                    rfqId: failedId,
                    state: "failed",
                    updatedAt: SAFE_NOW,
                    failure: "claim window closed",
                }),
            ]);
            const m = manager({ repository: store, now: SAFE_NOW, spies: spies() });

            await expect(m.waitForSwapCompletion(RFQ_ID)).resolves.toEqual({
                state: "refunded",
                txid: "aa".repeat(32),
            });
            await expect(m.waitForSwapCompletion(receiveId)).resolves.toEqual({
                state: "refunded",
                txid: undefined,
            });
            await expect(m.waitForSwapCompletion(settledReceiveId)).resolves.toEqual({
                state: "settled",
                txid: "ee".repeat(32),
            });
            await expect(m.waitForSwapCompletion(onchainId)).resolves.toEqual({
                state: "settled",
                txid: "cc".repeat(32),
            });
            await expect(m.waitForSwapCompletion(failedId)).rejects.toThrow("claim window closed");
        });

        it("carries a restored swap's origin, so its record can be rewritten", async () => {
            // The store losing a record mid-life is the case the in-memory
            // origin map exists for: without it the next write would have
            // nothing to build a create from.
            const store = fakeStore([storedSend()]);
            const s = spies();
            const m = manager({
                indexer: settlingIndexer(),
                contracts: contractsFor(rowFor(LOCKUP, LOCKUP_ADDRESS)),
                repository: store,
                now: SAFE_NOW,
                spies: s,
            });

            await m.restoreFromRepository();
            store.records.clear();
            await m.poll();

            expect(store.records.get(RFQ_ID)?.lockupAddress).toBe(LOCKUP_ADDRESS);
            // And it is a CLEAN origin, not the old record spread whole: a
            // stale `blockedReason` carried through would read as a live
            // refusal on a swap that is running.
            expect(store.records.get(RFQ_ID)?.blockedReason).toBeUndefined();
        });

        it("reports a record it cannot rebuild without stranding the others", async () => {
            const orphan = {
                ...createRfqSwapRecord(receiveOrigin(), receiveSwap()),
                rfqId: "b2".repeat(32),
            };
            const store = fakeStore([storedSend(), orphan]);
            const s = spies();
            const m = manager({
                // Only the send lockup has a row; the receive one has none.
                contracts: contractsFor(rowFor(LOCKUP, LOCKUP_ADDRESS)),
                repository: store,
                now: SAFE_NOW,
                spies: s,
            });

            const result = await m.restoreFromRepository();

            expect(result.restored.map((swap) => swap.rfqId)).toEqual([RFQ_ID]);
            expect(result.failed.map((failure) => failure.rfqId)).toEqual(["b2".repeat(32)]);
            expect(result.failed[0].error.name).toBe("LockupContractMissing");
            // Kept in the store: the record is fine, the wallet's copy of the
            // covenant is what is missing.
            expect(store.removed).toHaveLength(0);
        });

        it("takes the covenant from an override instead of the contract store", async () => {
            const store = fakeStore([storedSend()]);
            const s = spies();
            const m = manager({ repository: store, now: SAFE_NOW, spies: s });

            const result = await m.restoreFromRepository({
                params: async () => VHTLCV2ContractHandler.serializeParams(LOCKUP.options),
            });

            expect(result.restored).toHaveLength(1);
        });

        it("reports per-record when the covenant store is gone, without falling back", async () => {
            const store = fakeStore([storedSend()]);
            const s = spies();
            const m = manager({
                repository: store,
                // An empty contract store: the contract manager is the
                // required seam, but nothing ever registered this lockup.
                contracts: fakeContracts(),
                now: SAFE_NOW,
                spies: s,
            });

            // The contract manager is now a required seam, so "no source at
            // all" is gone; what remains is a store that never held the row,
            // which is one record's missing covenant, not a refused restore.
            const result = await m.restoreFromRepository();
            expect(result.restored).toEqual([]);
            expect(result.failed).toHaveLength(1);
            expect(result.failed[0]!.error).toMatchObject({ name: "LockupContractMissing" });
        });

        it("refuses when no repository is wired", async () => {
            const s = spies();
            const m = manager({ now: SAFE_NOW, spies: s });

            await expect(m.restoreFromRepository()).rejects.toThrow(/repository/);
        });
    });

    describe("retention", () => {
        const LONG_AGO = SAFE_NOW - RFQ_SWAP_RETENTION_SECONDS - 1;

        it("drops a terminal record past the window and keeps a fresh one", async () => {
            const store = fakeStore([
                storedSend({ state: "settled", updatedAt: LONG_AGO }),
                storedSend({ rfqId: "b2".repeat(32), state: "settled", updatedAt: SAFE_NOW - 10 }),
            ]);
            const s = spies();
            const m = manager({ repository: store, now: SAFE_NOW, spies: s });

            expect(await m.pruneRetiredSwaps()).toEqual([RFQ_ID]);
            expect([...store.records.keys()]).toEqual(["b2".repeat(32)]);
        });

        it("never drops needs_counterparty, however old", async () => {
            // The money is still at the lockup and the counterparty's move is
            // still what ends the swap — `shouldRetainRfqSwap` encodes this and
            // the manager defers to it rather than restating the rule.
            const store = fakeStore([
                storedSend({ state: "needs_counterparty", updatedAt: LONG_AGO }),
            ]);
            const s = spies();
            const m = manager({ repository: store, now: SAFE_NOW, spies: s });

            expect(await m.pruneRetiredSwaps()).toEqual([]);
            expect(store.records.has(RFQ_ID)).toBe(true);
        });

        it("restores old terminal history without deleting its record", async () => {
            const contracts = fakeContracts({ preexisting: [rowFor(LOCKUP, LOCKUP_ADDRESS)] });
            const store = fakeStore([storedSend({ state: "settled", updatedAt: LONG_AGO })]);
            const s = spies();
            const m = manager({
                contracts,
                repository: store,
                now: SAFE_NOW,
                spies: s,
            });

            const result = await m.restoreFromRepository();

            expect(result.pruned).toEqual([]);
            expect(result.restored).toEqual([]);
            expect(result.failed).toHaveLength(0);
            expect(store.records.has(RFQ_ID)).toBe(true);
            await expect(m.waitForSwapCompletion(RFQ_ID)).resolves.toMatchObject({
                state: "settled",
            });
        });

        it("keeps a still-monitored swap's origin, so the next pass can rewrite its record", async () => {
            // The reachable orphan: `save` counts a pass as persisted only when
            // BOTH sinks took it, so a canonical write that landed beside a
            // `saveSwap` that keeps rejecting leaves the swap monitored and
            // dirty with a TERMINAL record ageing behind it. Retention judges
            // the stored record, so it retires one the manager is still
            // driving — and dropping the origin with it would leave every
            // later pass throwing `RfqSwapOriginRequired` for a swap that was
            // otherwise fine.
            const store = fakeStore();
            const s = spies();
            s.callbacks.saveSwap = async () => {
                throw new Error("secondary sink unavailable");
            };
            const failures: string[] = [];
            const m = manager({
                indexer: settlingIndexer(),
                repository: store,
                now: SAFE_NOW,
                spies: s,
            });
            m.onSwapFailed((_swap, error) => failures.push(error.message));

            await m.addSwap(lightningSwap(), sendOrigin());
            await m.poll();
            expect(store.records.get(RFQ_ID)?.state).toBe("settled");
            expect(await m.hasSwap(RFQ_ID)).toBe(true);

            // The stored record ages past the window while its swap is still
            // monitored, and retention takes it.
            store.records.get(RFQ_ID)!.updatedAt = LONG_AGO;
            expect(await m.pruneRetiredSwaps()).toEqual([RFQ_ID]);

            s.callbacks.saveSwap = async () => {};
            await m.poll();

            // Recreated from the origin the manager kept, rather than spinning
            // on a swap whose record could never be written again.
            expect(store.records.get(RFQ_ID)?.state).toBe("settled");
            expect(store.records.get(RFQ_ID)?.lockupAddress).toBe(LOCKUP_ADDRESS);
            expect(failures.some((message) => message.includes("origin"))).toBe(false);
        });

        it("is a no-op with no repository wired", async () => {
            const s = spies();
            const m = manager({ now: SAFE_NOW, spies: s });
            expect(await m.pruneRetiredSwaps()).toEqual([]);
        });
    });

    describe("stamping the spend that ended the swap", () => {
        it("records the ark transactions the chain read named", async () => {
            const store = fakeStore();
            const s = spies();
            const swap = lightningSwap();
            const m = manager({
                indexer: fakeIndexer({
                    vtxos: [{ ...LOCKUP_OUTPOINT, spentBy: CLAIM_SPEND.txid, arkTxId: ARK_TXID }],
                    txs: [CLAIM_SPEND],
                }),
                repository: store,
                now: SAFE_NOW,
                spies: s,
            });

            await m.addSwap(swap, sendOrigin());
            await m.poll();

            expect(swap.state).toBe("settled");
            // The counterparty's transaction — nothing local produced it, so no
            // other field on the record can name it.
            expect(swap.lockupSpendTxids).toEqual([ARK_TXID]);
            expect(store.records.get(RFQ_ID)?.lockupSpendTxids).toEqual([ARK_TXID]);
        });

        it("stamps nothing when the indexer named the checkpoint but not the ark tx", async () => {
            // `LockupSpend.txid` is optional, and a checkpoint txid is not
            // what history correlates on. Fewer txids beats a wrong one.
            const store = fakeStore();
            const s = spies();
            const swap = lightningSwap();
            const m = manager({
                indexer: settlingIndexer(),
                repository: store,
                now: SAFE_NOW,
                spies: s,
            });

            await m.addSwap(swap, sendOrigin());
            await m.poll();

            expect(swap.state).toBe("settled");
            expect(swap.lockupSpendTxids).toBeUndefined();
        });

        it("survives the record round trip", async () => {
            const store = fakeStore([
                storedSend({
                    state: "settled",
                    updatedAt: SAFE_NOW - 10,
                    lockupSpendTxids: [ARK_TXID],
                }),
            ]);
            const s = spies();
            const m = manager({
                contracts: fakeContracts({ preexisting: [rowFor(LOCKUP, LOCKUP_ADDRESS)] }),
                repository: store,
                now: SAFE_NOW,
                spies: s,
            });

            const result = await m.restoreFromRepository({ includeTerminal: true });

            expect(result.restored[0].lockupSpendTxids).toEqual([ARK_TXID]);
        });
    });

    describe("stamping the preimage that settled the swap", () => {
        it("keeps the preimage the solver revealed to claim a lightning send", async () => {
            const store = fakeStore();
            const s = spies();
            const swap = lightningSwap();
            const m = manager({
                indexer: settlingIndexer(),
                repository: store,
                now: SAFE_NOW,
                spies: s,
            });

            await m.addSwap(swap, sendOrigin());
            await m.poll();

            expect(swap.state).toBe("settled");
            // The one leg whose `P` the wallet never had: the payee minted it,
            // so the quote carries only the hash and nothing else on the record
            // can give it back.
            expect(swap.settlementPreimageHex).toBe(hex.encode(PREIMAGE));
            expect(store.records.get(RFQ_ID)?.settlementPreimageHex).toBe(hex.encode(PREIMAGE));
        });

        it("stamps nothing on a receive whose own claim is what the chain read", async () => {
            // `P` here is the wallet's claim secret, already recoverable from
            // `profile` — stamping it would be a second home for it.
            const store = fakeStore();
            const s = spies();
            const swap = receiveSwap({ state: "claimed", claimTxid: CLAIM_TXID });
            const spend = spendOfLockup({ script: RECEIVE_LOCKUP, conditionWitness: [PREIMAGE] });
            const m = manager({
                indexer: fakeIndexer({ vtxos: spentBy(spend.txid), txs: [spend] }),
                repository: store,
                now: SAFE_NOW,
                spies: s,
            });

            await m.addSwap(swap, receiveOrigin());
            await m.poll();

            expect(swap.state).toBe("settled");
            expect(swap.settlementPreimageHex).toBeUndefined();
            // the stored record reached the end too, so the absence below is
            // the stamp declining rather than a row that was never written
            expect(store.records.get(RFQ_ID)?.state).toBe("settled");
            expect(store.records.get(RFQ_ID)?.settlementPreimageHex).toBeUndefined();
        });

        it("stamps nothing on an onchain send, whose P the wallet minted", async () => {
            const store = fakeStore();
            const s = spies();
            const swap = onchainSwap();
            const m = manager({
                indexer: settlingIndexer(),
                repository: store,
                now: SAFE_NOW,
                spies: s,
            });

            await m.addSwap(swap, sendOrigin({ kind: "onchain_send" }));
            await m.poll();

            expect(swap.state).toBe("settled");
            expect(swap.settlementPreimageHex).toBeUndefined();
            expect(store.records.get(RFQ_ID)?.state).toBe("settled");
            expect(store.records.get(RFQ_ID)?.settlementPreimageHex).toBeUndefined();
        });

        it("stamps nothing on a send that came back instead of settling", async () => {
            const store = fakeStore();
            const s = spies();
            const swap = lightningSwap();
            const refund = spendOfLockup({ leaf: "refundWithoutReceiver" });
            const m = manager({
                indexer: fakeIndexer({ vtxos: spentBy(refund.txid), txs: [refund] }),
                repository: store,
                now: REFUND_LOCKTIME + 1,
                spies: s,
            });

            await m.addSwap(swap, sendOrigin());
            await m.poll();

            expect(swap.state).toBe("refunded");
            expect(swap.settlementPreimageHex).toBeUndefined();
            expect(store.records.get(RFQ_ID)?.state).toBe("refunded");
            expect(store.records.get(RFQ_ID)?.settlementPreimageHex).toBeUndefined();
        });
    });

    it("records a covenant claim before it leaves, and re-publishes it after a lost response", async () => {
        const store = fakeStore();
        const s = spies();
        const calls: { beforeSubmit?: unknown }[] = [];
        let responseLost = true;
        s.callbacks.claimOnchain = async (_swap, _utxo, options) => {
            calls.push({ ...options });
            await options?.beforeSubmit?.();
            if (responseLost) {
                responseLost = false;
                throw new Error("co-sign response lost after the broadcast");
            }
            return { txid: "dd".repeat(32) };
        };
        const swap = onchainSwap({
            htlc: { ...htlcOf(), covenant: {} } as unknown as OnchainSendSwap["htlc"],
        });
        const chain = { utxos: [FILL], mtp: SAFE_NOW };
        const m = manager({ chain: fakeChain(chain), repository: store, now: SAFE_NOW, spies: s });
        await m.addSwap(swap, sendOrigin({ kind: "onchain_send" }));
        await m.poll();

        expect(calls[0].beforeSubmit).toEqual(expect.any(Function));
        expect(swap.claimTxid).toBeUndefined();
        expect(swap.claimSubmittedAt).toBe(SAFE_NOW);
        expect(store.records.get(RFQ_ID)?.profile).toMatchObject({
            claimSubmittedAt: SAFE_NOW,
            funding: { txid: FILL.txid, vout: FILL.vout },
        });

        // Past the refund leaf a first claim stops; this one may have published P.
        chain.mtp = HTLC_LOCKTIME + 1;
        await m.poll();

        expect(calls).toHaveLength(2);
        expect(swap.claimTxid).toBe("dd".repeat(32));
    });

    it("rolls back a claim marker whose save failed, over the copy the store already took", async () => {
        const store = fakeStore();
        const s = spies();
        let failMarkedSave = true;
        s.callbacks.saveSwap = async (saved) => {
            // The repository has already written this record when the callback fails.
            if ((saved as OnchainSendSwap).claimSubmittedAt !== undefined && failMarkedSave) {
                failMarkedSave = false;
                throw new Error("saveSwap unavailable");
            }
        };
        const atEntry: { live?: number; stored?: unknown }[] = [];
        s.callbacks.claimOnchain = async (swap, _utxo, options) => {
            atEntry.push({
                live: swap.claimSubmittedAt,
                stored: store.records.get(RFQ_ID)?.profile.claimSubmittedAt,
            });
            await options?.beforeSubmit?.();
            return { txid: "dd".repeat(32) };
        };
        const swap = onchainSwap({
            htlc: { ...htlcOf(), covenant: {} } as unknown as OnchainSendSwap["htlc"],
        });
        const m = manager({
            chain: fakeChain({ utxos: [FILL], mtp: SAFE_NOW }),
            repository: store,
            now: SAFE_NOW,
            spies: s,
        });
        await m.addSwap(swap, sendOrigin({ kind: "onchain_send" }));
        await m.poll();

        expect(swap.claimTxid).toBeUndefined();
        expect(swap.claimSubmittedAt).toBeUndefined();

        await m.poll();

        // The retry is a fresh claim: no marker in memory or in the store.
        expect(atEntry).toEqual([
            { live: undefined, stored: undefined },
            { live: undefined, stored: undefined },
        ]);
        expect(swap.claimTxid).toBe("dd".repeat(32));
    });

    it.each(["expired", "preflight"] as const)(
        "removes a first-claim rebroadcast marker after a local %s refusal",
        async (reason) => {
            const store = fakeStore();
            const s = spies();
            const deadline = HTLC_LOCKTIME - ONCHAIN_CLAIM_MARGIN_SECONDS + 1;
            let now = deadline - 1;
            const claim = vi.fn<RfqSwapManagerCallbacks["claimOnchain"]>(
                async (_swap, _utxo, options) => {
                    await options?.beforeSubmit?.();
                    expect(store.records.get(RFQ_ID)?.profile.claimSubmittedAt).toBe(deadline - 1);
                    now = deadline;
                    if (reason === "preflight") {
                        throw new OnchainCosignNotSubmittedError("wallet preflight failed");
                    }
                    throw new SendDeadlineExceededError(deadline);
                },
            );
            s.callbacks.claimOnchain = claim;
            const swap = onchainSwap({
                htlc: { ...htlcOf(), covenant: {} } as unknown as OnchainSendSwap["htlc"],
            });
            const m = manager({
                chain: fakeChain({ utxos: [FILL], mtp: now }),
                repository: store,
                now: () => now,
                spies: s,
            });
            await m.addSwap(swap, sendOrigin({ kind: "onchain_send" }));

            await m.poll();

            expect(claim).toHaveBeenCalledOnce();
            expect(swap.claimSubmittedAt).toBeUndefined();
            expect((await store.getRfqSwap(RFQ_ID))?.profile.claimSubmittedAt).toBeUndefined();

            await m.poll();
            expect(claim).toHaveBeenCalledOnce();
        },
    );
});
