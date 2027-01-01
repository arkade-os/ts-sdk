/**
 * The Bitcoin-L1 side of the onchain corridor: shared HTLC helpers, fill and spend
 * classification, and the injected chain-access seam.
 *
 * The solver funds the HTLC (`arkade->onchain`): `claimKey` is the user's payout key, `refundKey`
 * the solver's htlc key.
 *
 * The hash-lock is `ripemd160(sha256(P))`, as in the lightning-send program, so ONE preimage
 * unlocks both the Arkade leaf and the L1 leaf. Solver-supplied addresses are compare-only; the
 * package holds no keys and no backend.
 */
import { hex } from "@scure/base";
import { sha256 } from "@noble/hashes/sha2.js";
import { ripemd160 } from "@noble/hashes/legacy.js";
import * as btc from "@scure/btc-signer";
import { UnifiedHTLC, assertTimerMs } from "@arkade-os/sdk";
import { UNIFIED_HTLC_V1, UNIFIED_HTLC_V2, type UnifiedHtlcVersion } from "./rfq-contract";

// ── Guardrail constants (rfq.ts re-exports these; defined here to keep the
//    claim path free of an rfq.ts import cycle) ───────────────────────────────

/** L1 confirmation-depth and reorg margin between dependent timelocks. */
export const ONCHAIN_ORDER_MARGIN_SECONDS = 2 * 60 * 60;
/** Don't broadcast a claim with less than this before the refund leaf opens:
 * MTP lag plus confirmation time. Past this point the safe move is to let the
 * swap die and take the covenant refund — claiming into the counterparty's
 * live refund window risks losing the race AND publishing P. */
export const ONCHAIN_CLAIM_MARGIN_SECONDS = 90 * 60;
/** How long an unconfirmed claim is left alone before it is replaced at a higher fee. */
export const ONCHAIN_CLAIM_BUMP_SECONDS = 20 * 60;
/** Bounds on the confirmation depth a quote may demand. */
export const MAX_MIN_CONFIRMATIONS = 6;
/**
 * BIP65's boundary between the two things an absolute locktime can mean: below it a block height,
 * at or above it a unix timestamp (so the comparison is strict).
 */
export const LOCKTIME_THRESHOLD = 500_000_000;
/** Conservative block interval for converting depths into wall-clock time. */
export const ONCHAIN_SECONDS_PER_BLOCK = 600;
/** The corridor floor. Non-witness payouts have a higher relay threshold. */
export const ONCHAIN_DUST_SATS = BigInt(330);

/**
 * Default vsize of the exported `claimFeeSats`. Sized for the retired two-leaf HTLC; covenant
 * quotes budget their own claim at `UNIFIED_ONCHAIN_CLAIM_VSIZE`.
 */
export const ONCHAIN_CLAIM_VSIZE = 152;

// ── Preimage utilities ───────────────────────────────────────────────────────

/** 32 random bytes. The user generates P. */
export const newPreimage = (): Uint8Array => crypto.getRandomValues(new Uint8Array(32));

/** `sha256(P)`, hex — the wire `payment_hash`, same convention as BOLT11. */
export const paymentHashOf = (preimage: Uint8Array): string => hex.encode(sha256(preimage));

/** Refuse a `P` whose `ripemd160(sha256(P))` is not the covenant's `preimageHash`. */
export const assertPreimageMatches = (preimage: Uint8Array, preimageHash: Uint8Array): void => {
    if (hex.encode(ripemd160(sha256(preimage))) !== hex.encode(preimageHash)) {
        throw new Error("preimage does not match the covenant's payment hash");
    }
};

/** A gate refusal carrying a stable `reason` for callers to switch on. */
export const gateError = (reason: string, message: string): Error & { reason: string } => {
    const error = new Error(message) as Error & { reason: string };
    error.reason = reason;
    return error;
};

export const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms));

/** Probe every `pollMs` (default 5s) until it yields a value; past the unix-seconds
 * `deadline`, throw `gateError(reason, message)`. */
export async function pollUntil<T>(
    probe: () => Promise<T | undefined>,
    options: { pollMs?: number; deadline?: number },
    reason: string,
    message: string,
): Promise<T> {
    const pollMs = options.pollMs ?? 5_000;
    assertTimerMs("pollMs", pollMs);
    for (;;) {
        const value = await probe();
        if (value !== undefined) return value;
        if (options.deadline !== undefined && Date.now() / 1000 >= options.deadline) {
            throw gateError(reason, message);
        }
        await sleep(pollMs);
    }
}

// ── The taproot HTLC ─────────────────────────────────────────────────────────

export type OnchainNetwork = "bitcoin" | "testnet" | "regtest";

/**
 * The `@scure/btc-signer` parameters each L1 network is addressed under.
 *
 * Three members, not five: `signet` and `mutinynet` are indistinguishable from `testnet` at the
 * address level, which is why {@link l1NetworkFromArk} folds them together.
 */
export const L1_NETWORKS: Record<OnchainNetwork, typeof btc.NETWORK> = {
    bitcoin: btc.NETWORK,
    testnet: btc.TEST_NETWORK,
    regtest: { ...btc.TEST_NETWORK, bech32: "bcrt" },
};

export const taprootProgram = (script: Uint8Array, field: string): Uint8Array => {
    if (script.length !== 34 || script[0] !== 0x51 || script[1] !== 0x20) {
        throw new Error(`${field} must be a v1 P2TR script`);
    }
    return script.slice(2);
};

export function bitcoinPayout(
    script: Uint8Array,
    required?: UnifiedHtlcVersion,
    hasExecutor = false,
) {
    const program = UnifiedHTLC.payoutProgram(script);
    const taproot = script[0] === 0x51;
    const contractVersion =
        required ?? (taproot && !hasExecutor ? UNIFIED_HTLC_V1 : UNIFIED_HTLC_V2);
    if (contractVersion !== UNIFIED_HTLC_V2 && !(taproot && contractVersion === UNIFIED_HTLC_V1)) {
        throw new Error("Bitcoin payout script does not match the HTLC version");
    }
    const contractVersions: UnifiedHtlcVersion[] = [contractVersion];
    if (required === undefined && taproot && hasExecutor) contractVersions.push(UNIFIED_HTLC_V1);
    const dust = script[0] === 0x76 ? 546n : script[0] === 0xa9 ? 540n : ONCHAIN_DUST_SATS;
    return { program, contractVersions, dust } as const;
}

export function payoutDustForAddress(
    address: string,
    required?: UnifiedHtlcVersion,
): bigint | undefined {
    for (const network of Object.keys(L1_NETWORKS) as OnchainNetwork[]) {
        try {
            return bitcoinPayout(l1ScriptForAddress(address, network), required).dust;
        } catch {
            continue;
        }
    }
    return undefined;
}

/**
 * The `payoutPkScript` the claim pays the fill to. Resolve it EARLY: nothing else
 * names the spender's destination, and one that cannot be encoded must be refused before the swap
 * is negotiated, not at claim time.
 */
export const l1ScriptForAddress = (address: string, network: OnchainNetwork): Uint8Array =>
    btc.OutScript.encode(btc.Address(L1_NETWORKS[network]).decode(address));

export interface OnchainHtlcParams {
    /** `sha256(P)`, hex; the HASH160 commitment is derived internally. */
    paymentHash: string;
    /** x-only key that claims with the preimage. */
    claimKey: Uint8Array;
    /** x-only key that refunds after the locktime. */
    refundKey: Uint8Array;
    /** Absolute unix seconds (consensus matures it against median-time-past). */
    refundLocktime: number;
}

export interface WatchedOnchainHtlc {
    address: string;
    /** `0x5120…` — the P2TR output script. */
    pkScript: Uint8Array;
    paymentHash: string;
    refundLocktime: number;
    covenant?: Pick<
        Extract<UnifiedHTLC.Options, { rail: "bitcoin" }>,
        "payoutPkScript" | "minClaimSat" | "claimFeeCapSat"
    >;
}

const matchesFunding = ({ covenant }: WatchedOnchainHtlc, amount: bigint): boolean =>
    covenant?.payoutPkScript === undefined ||
    covenant.minClaimSat + covenant.claimFeeCapSat === amount;

export interface HtlcUtxo {
    txid: string;
    vout: number;
    amount: bigint;
}

// ── ChainSource: the injected L1 backend ─────────────────────────────────────

export interface ChainUtxo extends HtlcUtxo {
    confirmations: number;
}

/** `missing`: the chain knows no such transaction. A source that cannot tell says `unconfirmed`. */
export type TxStatus = "confirmed" | "unconfirmed" | "missing";

/** The package's whole view of Bitcoin L1, injected so the package stays backend-free
 * (`CorridorOverrides.onchain.chain` takes it). */
export interface ChainSource {
    /** Confirmed+mempool outputs paying a script; used to detect the fill. */
    getScriptUtxos(pkScript: Uint8Array): Promise<ChainUtxo[]>;
    /**
     * The spend of an outpoint, if any — where P is extracted from. A provider
     * omitting the spender txid still lists it in `pkScript`'s history.
     *
     * **`txHex` MUST carry the witness**: a legacy serialization parses
     * cleanly without one, so a stripped claim classifies as `swept`. */
    getSpendingTx(
        txid: string,
        vout: number,
        pkScript: Uint8Array,
    ): Promise<{ txHex: string } | null>;
    broadcast(txHex: string): Promise<string>;
    /** Raw funding transaction for an operator-co-signed L1 covenant. */
    getRawTransaction?(txid: string): Promise<Uint8Array>;
    /** Every output that ever paid `pkScript`, spent or not, read off its address history.
     * Optional: without it, a claim this client never saw funded cannot be found. */
    getScriptFundings?(
        pkScript: Uint8Array,
    ): Promise<{ txid: string; vout: number; amount: bigint }[]>;
    /** Current median-time-past, unix seconds — gates refund broadcasting. */
    getMtp(): Promise<number>;
    /** Where `txid` stands; throws when the chain cannot answer.
     * Without this method, a replaceable mempool claim can count as paid.
     * V2 still requires a matching Bitcoin spend. V1 can settle on the Arkade claim alone. */
    getTxStatus?(txid: string): Promise<TxStatus>;
    /** Current fee estimate, sat/vB. Optional. */
    getFeeRate?(): Promise<number | undefined>;
}

/** Read P out of a claim spend's witness: the 32-byte item whose sha256 is the
 * payment hash. Null when the tx reveals no matching preimage (e.g. a refund
 * spend, or an unrelated tx). */
export function extractPreimage(txHex: string, paymentHash: string): Uint8Array | null {
    let raw;
    try {
        raw = btc.RawTx.decode(hex.decode(txHex));
    } catch {
        return null;
    }
    for (const stack of raw.witnesses ?? []) {
        for (const item of stack) {
            if (item.length === 32 && hex.encode(sha256(item)) === paymentHash) return item;
        }
    }
    return null;
}

// ── Fill watching, claiming, and crash-recovery classification ──────────────

/** Poll {@link ChainSource} until the HTLC is funded to the required depth.
 * Picks the largest qualifying output when several exist. Throws (reason
 * `fill_timeout`) once `deadline` (unix seconds) passes without one. */
export async function awaitOnchainFill(
    chain: ChainSource,
    htlc: WatchedOnchainHtlc,
    minConfirmations: number,
    options: { pollMs?: number; deadline?: number } = {},
): Promise<ChainUtxo> {
    return pollUntil(
        async () => {
            const utxos = await chain.getScriptUtxos(htlc.pkScript);
            return utxos
                .filter(
                    (u) => matchesFunding(htlc, u.amount) && u.confirmations >= minConfirmations,
                )
                .sort((a, b) => (b.amount > a.amount ? 1 : -1))[0];
        },
        options,
        "fill_timeout",
        "HTLC was not filled before the deadline",
    );
}

/** Where an onchain HTLC stands, for crash recovery. Persisting the record BEFORE funding is what
 * makes this classification (and the claim) possible after a restart. Each phase names which leaf
 * moved, never whose turn it is. */
export type OnchainHtlcPhase =
    | { phase: "unfunded" }
    | { phase: "awaiting_confirmations"; utxo: ChainUtxo }
    | { phase: "claimable"; utxo: ChainUtxo }
    /**
     * The SOLVER's refund leaf has matured: the CLAIM WINDOW IS CLOSED and the claim
     * throws, so do not claim; take the Arkade-side covenant refund instead (on a swap you expected
     * to claim, the claim was missed).
     */
    | { phase: "refundable"; utxo: ChainUtxo }
    | { phase: "claimed"; txid: string; preimage: Uint8Array }
    | { phase: "swept"; txid: string };

export async function readOnchainHtlcSpend(
    chain: ChainSource,
    htlc: WatchedOnchainHtlc,
    funding: { txid: string; vout: number; amount?: number },
): Promise<
    | (Extract<OnchainHtlcPhase, { phase: "claimed" }> & { feeRateSatVb?: number })
    | Extract<OnchainHtlcPhase, { phase: "swept" }>
    | null
> {
    const spend = await chain.getSpendingTx(funding.txid, funding.vout, htlc.pkScript);
    if (!spend) return null;
    let preimage: Uint8Array | null;
    const tx = btc.Transaction.fromRaw(hex.decode(spend.txHex), {
        allowUnknownInputs: true,
        allowUnknownOutputs: true,
    });
    const { covenant } = htlc;
    if (covenant?.payoutPkScript !== undefined) {
        if (funding.amount !== undefined && !matchesFunding(htlc, BigInt(funding.amount)))
            return null;
        let index = 0;
        for (; index < tx.inputsLength; index++) {
            const input = tx.getInput(index);
            if (
                input.index === funding.vout &&
                input.txid &&
                hex.encode(input.txid) === funding.txid
            )
                break;
        }
        if (index === tx.inputsLength) return null;
        const witness = tx.getInput(index).finalScriptWitness;
        if (!witness?.length) return null;
        preimage =
            witness.find(
                (item) => item.length === 32 && paymentHashOf(item) === htlc.paymentHash,
            ) ?? null;
        if (preimage) {
            // A manual claim can pay elsewhere. Reporting a sweep would falsely signal a refund.
            if (index >= tx.outputsLength) return null;
            // Only a registration proof offsets the index. This is a Bitcoin spend.
            const output = tx.getOutput(index);
            if (
                output.amount !== covenant.minClaimSat ||
                !output.script ||
                hex.encode(output.script) !== hex.encode(covenant.payoutPkScript)
            )
                return null;
        }
    } else {
        preimage = extractPreimage(spend.txHex, htlc.paymentHash);
    }
    if (!preimage) return { phase: "swept", txid: tx.id };
    // The stock claim has one input and one output. Its rate is recoverable from the spent value.
    if (funding.amount !== undefined && tx.inputsLength === 1 && tx.outputsLength === 1) {
        const fee = funding.amount - Number(tx.getOutput(0).amount);
        if (fee > 0)
            return { phase: "claimed", txid: tx.id, preimage, feeRateSatVb: fee / tx.vsize };
    }
    return { phase: "claimed", txid: tx.id, preimage };
}

/** Bounds the spend lookups one search costs, however often the address was paid. */
const MAX_FUNDING_LOOKUPS = 3;

/** The fill whose spend reveals `P`, from the address history, with that claim and its rate
 * where it can be read. Only a fill of at least `expectedAmount` counts. */
export async function findClaimedFunding(
    chain: ChainSource,
    htlc: WatchedOnchainHtlc,
    expectedAmount: number,
): Promise<
    | {
          funding: { txid: string; vout: number; amount: number };
          txid: string;
          feeRateSatVb?: number;
      }
    | undefined
> {
    if (!chain.getScriptFundings) return undefined;
    if (!Number.isSafeInteger(expectedAmount) || expectedAmount <= 0) return undefined;
    const candidates = (await chain.getScriptFundings(htlc.pkScript))
        .filter(
            (output) =>
                matchesFunding(htlc, output.amount) && output.amount >= BigInt(expectedAmount),
        )
        .sort((a, b) => (b.amount > a.amount ? 1 : -1))
        .slice(0, MAX_FUNDING_LOOKUPS);
    for (const { txid, vout, amount } of candidates) {
        const funding = { txid, vout, amount: Number(amount) };
        // Only a claim: a stored fill's spend is read before the utxos, so adopting a
        // refunded one would hide a live fill.
        const spend = await readOnchainHtlcSpend(chain, htlc, funding);
        if (spend?.phase === "claimed")
            return { funding, txid: spend.txid, feeRateSatVb: spend.feeRateSatVb };
    }
    return undefined;
}

/**
 * Classify an HTLC from chain state alone. `funding` (the known outpoint from
 * the stored record) is what distinguishes "never funded" from "funded and
 * already spent": without it a spent HTLC looks unfunded. Its spend is read
 * before anything else at the script, so an output paid there later cannot hide it.
 * After claim submission, prefer the recorded output. Otherwise, rank outputs
 * that meet the confirmation threshold first, then by amount.
 *
 * `claimed` carries the preimage read from the spend's witness — the receipt;
 * `swept` is a spend that reveals no matching preimage.
 */
export async function classifyOnchainHtlc(
    chain: ChainSource,
    input: {
        htlc: WatchedOnchainHtlc;
        minConfirmations: number;
        funding?: { txid: string; vout: number };
        claimSubmitted?: boolean;
        expectedAmount?: number;
    },
): Promise<OnchainHtlcPhase> {
    const utxos = (await chain.getScriptUtxos(input.htlc.pkScript)).filter((utxo) =>
        matchesFunding(input.htlc, utxo.amount),
    );
    const deep = (u: ChainUtxo) => u.confirmations >= input.minConfirmations;
    const { funding } = input;
    const recorded =
        funding && utxos.find((u) => u.txid === funding.txid && u.vout === funding.vout);
    if (funding && !recorded) {
        const spend = await readOnchainHtlcSpend(chain, input.htlc, {
            txid: funding.txid,
            vout: funding.vout,
        });
        if (spend) return spend;
    }
    const best =
        (input.claimSubmitted &&
            recorded &&
            (input.expectedAmount === undefined || recorded.amount >= input.expectedAmount) &&
            recorded) ||
        utxos.sort((a, b) =>
            deep(a) !== deep(b) ? (deep(a) ? -1 : 1) : b.amount > a.amount ? 1 : -1,
        )[0];
    if (!best) return { phase: "unfunded" };
    if (best.confirmations < input.minConfirmations)
        return { phase: "awaiting_confirmations", utxo: best };
    const mtp = await chain.getMtp();
    if (mtp >= input.htlc.refundLocktime) return { phase: "refundable", utxo: best };
    return { phase: "claimable", utxo: best };
}
