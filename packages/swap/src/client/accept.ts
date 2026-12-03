/**
 * `accept()`: where value moves, and the one ordering it moves in.
 *
 * ```
 * the record by quote id: return | adopt its deposit | AcceptConflict
 *   -> QuoteExpired
 *   -> InsufficientFunds                     [funding routes]
 *   -> derive the covenant and REGISTER its row
 *   -> seal the Executor claim               [Lightning receives and withdrawals, if configured]
 *   -> create the record and its secrets     <- throwing and atomic; nothing past
 *                                               here happens without it
 *   -> register the claim                    [best effort; the drive's, if one just hung]
 *   -> fund                                  [funding routes]
 *   -> write the funding txid                [funding routes, best effort]
 * ```
 *
 * **Persist-first is structural**: records are keyed on the client-minted quote id (not the
 * funding txid), so the record precedes funding on every route; `fundingTxid` is a later
 * best-effort write.
 *
 * **Registration precedes the persist**: the contract row is the only place a lockup's tree
 * parameters live, so a record without one is unrebuildable. The row is local, idempotent and
 * inert until funded, so a crash between the two leaves nothing at stake.
 *
 * **A funding route is one whose give instrument is the wallet's** — the instrument, never the
 * asset: a `lightning -> arkade` receive gives BTC via a third party's invoice, and branching on
 * the asset would refuse an empty-wallet receive.
 *
 * **Arming** via {@link AcceptInput.drive} happens after the record is durable and runs BEHIND
 * the return, so this call waits on no pass and no network read.
 */
import { hex } from "@scure/base";
import { stableStringify } from "@arkade-os/solver-discovery";
import {
    asset,
    getAllNormalizedVtxos,
    SendDeadlineExceededError,
    type ExtendedVirtualCoin,
    type IWallet,
    type Recipient,
    type SendParams,
} from "@arkade-os/sdk";
import {
    createOffer,
    encodeOffer,
    OFFER_PACKET_TYPE,
    offerFromBinding,
    recordOfferBinding,
    registerDerivedOffer,
    storedOffer,
} from "../offer";
import { promoteOfferContract } from "../coverage";
import { registerLockupContract } from "../lockupContract";
import { onchainSendProfile } from "../rfqCorridors";
import { rfqSecretsProfile } from "../rfqProfileParts";
import { BTC_ASSET_ID } from "../store";
import { collectSwapRecords, type AssetSwapRepository } from "../repository";
import { isBtcAsset, isBtcAssetLenient } from "./assetId";
import { toDiscoveryLeg } from "./aliases";
import type { CorridorSet } from "./corridors/registry";
import type { SwapDrive } from "./drive";
import { assetPaymentFacts, recordAssetPayment, storedFundingBounds } from "./assetPayment";
import {
    fundingScriptOf,
    refusedBeforeSubmission,
    retireNeverSent,
    stopUnsentFunding,
} from "./fundingNotSubmitted";
import { recordOutcome } from "./outcome";
import { AcceptConflict, InsufficientFunds, MissingCorridorDep, QuoteExpired } from "./errors";
import { fromAtomicDecimal } from "./amount";
import { toSafeNumber } from "./rfqAmount";
import type { Quote, QuoteId } from "./quote";
import type { OfferPreparation } from "./quoteOffer";
import type { AssetRfqPreparation, CorridorRfqPreparation, RfqPreparation } from "./quoteRfq";
import {
    fundsFromWallet,
    fundingWasNotSubmitted,
    recordArtifact,
    recordEndpoint,
    recordLeg,
    swapOf,
    type CorridorSwapRecord,
    type OfferSwapRecord,
    type RecordedInstrument,
    type Swap,
    type SwapRecord,
} from "./record";
import {
    executorBudget,
    registerExecutorClaim,
    registrationStalled,
    sealExecutorClaim,
    type ExecutorClaim,
} from "./offlineClaim";

/** What a quote derived, kept in memory for the accept that may follow. */
export type QuotePreparation = RfqPreparation | OfferPreparation;

/**
 * The per-quote safety lock. `accept` is idempotent only *sequentially*: two concurrent calls
 * would both read "unfunded" and both send. So the whole read/reconcile/register/fund sequence
 * is serialized by quote id, like NArk's `LockKeyAsync($"swap::{swapId}")`.
 *
 * A keyed promise chain: later calls wait rather than refuse, and the entry deletes itself when
 * the chain drains. Process-local; across clients sharing a repository, never-fund-twice rests
 * on `createSwapRecordIfAbsent`.
 */
const acceptLocks = new Map<QuoteId, Promise<void>>();

const runSerialized = <T>(id: QuoteId, body: () => Promise<T>): Promise<T> => {
    const tail = acceptLocks.get(id) ?? Promise.resolve();
    const run = tail.then(body);
    // Settle-swallowed, so one accept's rejection never poisons the next one's tail.
    const marker: Promise<void> = run.then(
        () => undefined,
        () => undefined,
    );
    acceptLocks.set(id, marker);
    // Evict only when this run is still the tail: a later accept may already
    // have chained its own marker, and deleting that would reopen the gate.
    void marker.then(() => {
        if (acceptLocks.get(id) === marker) acceptLocks.delete(id);
    });
    return run;
};

export interface AcceptInput {
    readonly quote: Quote;
    readonly preparation?: QuotePreparation;
    readonly wallet: IWallet;
    readonly repository: AssetSwapRepository | undefined;
    readonly corridors: CorridorSet;
    /**
     * The drive, when the caller has one. It turns a record into the public {@link Swap} (only
     * the drive knows the live `outcome`) and ARMS the swap with the manager, behind the return.
     * Without one the answer is the record's projection and nothing is driven.
     */
    readonly drive?: SwapDrive;
    /** Unix seconds. */
    readonly now: number;
    readonly validUntil?: number;
    readonly funding?: Pick<SendParams, "selectedVtxos" | "maxChangeFee">;
    /** `false` funds an offer without its packet. Written on the record before any funding. */
    readonly attachOfferPacket?: boolean;
}

/**
 * The repository, or `MissingCorridorDep("arkade", "repository")`. Refused here rather than at
 * dep resolution: arkade is a leg of every route, and `quote()` needs no storage.
 */
const storageOf = (repository: AssetSwapRepository | undefined): AssetSwapRepository => {
    if (repository === undefined) {
        throw new MissingCorridorDep("arkade", "repository");
    }
    return repository;
};

/**
 * The fields on which a stored record and an incoming quote disagree (§3.2's list, as dotted
 * paths). Only **material** differences count: absent on both sides is agreement (a feed-priced
 * quote has no `solver`/`lock`). `fundingTxid` is never compared; its appearance is a benign
 * resume. Compared in the stored encoding, so amounts are one canonical decimal string.
 */
type RecordedFacts = {
    readonly "route.pair": string;
    readonly assetPayment: string | undefined;
    readonly "give.asset": string;
    readonly "take.asset": string;
    readonly "give.amount": string;
    readonly "take.amount": string;
    readonly "give.instrument": RecordedInstrument;
    readonly "take.instrument": RecordedInstrument;
    readonly "lock.hash": string | undefined;
    readonly refundLocktime: string | undefined;
    readonly solver: string | undefined;
    readonly "market.source": string | undefined;
};

const sameRecordedInstrument = (a: RecordedInstrument, b: RecordedInstrument): boolean => {
    switch (a.kind) {
        case "wallet":
            return b.kind === "wallet";
        case "address":
            return b.kind === "address" && a.address === b.address;
        case "invoice":
            return (
                b.kind === "invoice" &&
                a.bolt11 === b.bolt11 &&
                a.paymentHash === b.paymentHash &&
                a.amount === b.amount &&
                a.expiresAt === b.expiresAt
            );
    }
};

export const conflictingFields = (record: SwapRecord, quote: Quote): string[] => {
    const incoming = recordedFacts(quote);
    const stored: RecordedFacts = {
        "route.pair": `${record.route.give.corridor}->${record.route.take.corridor}`,
        assetPayment: assetPaymentFacts(record.assetPayment),
        "give.asset": record.route.give.asset,
        "take.asset": record.route.take.asset,
        "give.amount": record.give.amount,
        "take.amount": record.take.amount,
        "give.instrument": record.route.give.instrument,
        "take.instrument": record.route.take.instrument,
        "lock.hash": record.family === "rfq" ? record.lock.hash : undefined,
        refundLocktime: record.family === "rfq" ? String(record.refundLocktime) : undefined,
        solver: record.solver,
        "market.source": marketSourceOf(record.market),
    };
    const conflicts: string[] = (Object.keys(incoming) as (keyof RecordedFacts)[]).filter(
        (field) => {
            if (field === "give.instrument" || field === "take.instrument") {
                return !sameRecordedInstrument(stored[field], incoming[field]);
            }

            const a = stored[field];
            const b = incoming[field];
            if (a === undefined && b === undefined) return false;
            return a !== b;
        },
    );
    if (
        quote.depositCarrierSats !== undefined &&
        (record.family !== "offer" || record.carrierSats !== quote.depositCarrierSats.toString())
    ) {
        conflicts.push("depositCarrierSats");
    }
    return conflicts;
};

/** The same facts off a `Quote`, in the record's own encoding. */
const recordedFacts = (quote: Quote): RecordedFacts => ({
    "route.pair": `${quote.route.give.corridor}->${quote.route.take.corridor}`,
    assetPayment: assetPaymentFacts(
        quote.assetPayment === undefined ? undefined : recordAssetPayment(quote.assetPayment),
    ),
    "give.asset": quote.route.give.asset as string,
    "take.asset": quote.route.take.asset as string,
    "give.amount": recordLeg(quote.give).amount as string,
    "take.amount": recordLeg(quote.take).amount as string,
    "give.instrument": recordEndpoint(quote.route.give).instrument,
    "take.instrument": recordEndpoint(quote.route.take).instrument,
    "lock.hash": quote.lock?.hash,
    refundLocktime: quote.refundLocktime === undefined ? undefined : String(quote.refundLocktime),
    solver: quote.solver,
    "market.source": marketSourceOf(quote.market),
});

/**
 * The registry a market came from: `CardMarketRef.source` (what the allowlist matches), not
 * `snapshot.registry`, which is absent on an injected snapshot.
 */
const marketSourceOf = (market: Quote["market"]): string | undefined =>
    market.kind === "card" ? market.source : undefined;

/**
 * The wallet can fund the give leg, or it cannot and nothing is written. Deliberately coarse:
 * a shortfall reported off `balance.available` is real, while `send`'s dust carrier and asset
 * sat credits are not modelled, since a false refusal is the failure that matters. A missed
 * shortfall surfaces as `send`'s throw after the persist, which the record survives.
 */
const assertFundable = async (
    wallet: IWallet,
    quote: Quote,
    selectedVtxos?: ExtendedVirtualCoin[],
): Promise<void> => {
    const give = quote.give;
    // BTC on any rail is one coin. Strict: the quote was just minted with the network's own id.
    const btc = isBtcAsset(give.asset);
    const amountOf = (assets: { assetId: string; amount: bigint }[]) =>
        assets.find((asset) => give.asset.endsWith(asset.assetId))?.amount ?? 0n;
    let available: bigint;
    if (selectedVtxos === undefined) {
        const balance = await wallet.getBalance();
        available = btc ? BigInt(balance.available) : amountOf(balance.availableAssets);
    } else {
        available = selectedVtxos.reduce(
            (total, coin) => total + (btc ? BigInt(coin.value) : amountOf(coin.assets ?? [])),
            0n,
        );
    }
    if (available < give.amount) {
        throw new InsufficientFunds(give.asset, give.amount, available);
    }
};

const captureFundingConstraints = ({ quote, funding }: AcceptInput) => {
    if (funding === undefined) return undefined;
    if (!fundsFromWallet(quote.route)) throw new Error("funding options require an Arkade send");
    const { selectedVtxos, maxChangeFee } = funding;
    const outpoints = selectedVtxos?.map(({ txid, vout }) => `${txid}:${vout}`).sort();
    if (outpoints?.length === 0) throw new Error("selectedVtxos must name at least one input");
    if (outpoints !== undefined && new Set(outpoints).size !== outpoints.length)
        throw new Error("selectedVtxos must contain distinct inputs");
    if (maxChangeFee !== undefined && (!Number.isSafeInteger(maxChangeFee) || maxChangeFee < 0))
        throw new Error("maxChangeFee must be a non-negative safe integer");
    return {
        ...(outpoints === undefined ? {} : { outpoints }),
        ...(maxChangeFee === undefined ? {} : { maxChangeFee }),
    };
};

/**
 * The v2 record for an accepted quote, before anything is funded. One builder for both families,
 * so every field §3.2 compares is written in one place.
 */
const commonOf = (quote: Quote, now: number) => ({
    id: quote.id,
    ...(quote.assetPayment === undefined
        ? {}
        : { assetPayment: recordAssetPayment(quote.assetPayment) }),
    route: {
        give: recordEndpoint(quote.route.give),
        take: recordEndpoint(quote.route.take),
    },
    give: recordLeg(quote.give),
    take: recordLeg(quote.take),
    fee: recordLeg(quote.fee),
    market: quote.market,
    ...(quote.solver === undefined ? {} : { solver: quote.solver }),
    expiresAt: quote.expiresAt,
    ...(quote.auction === undefined ? {} : { fundingDeadline: quote.expiresAt }),
    ...(quote.artifact === undefined ? {} : { artifact: recordArtifact(quote.artifact) }),
    ...(fundsFromWallet(quote.route) ? { fundingSend: "unsent" as const } : {}),
    createdAt: now,
    updatedAt: now,
});

/** The corridor record: the lockup, its clocks, its secrets and its profile. */
const corridorRecord = (
    quote: Quote,
    preparation: CorridorRfqPreparation,
    now: number,
    executorClaim?: ExecutorClaim,
): CorridorSwapRecord => {
    if (quote.lock === undefined || quote.refundLocktime === undefined) {
        // Unreachable from `quote()` (verification refuses it); keeps the fields below uncast.
        throw new Error(`corridor quote ${quote.id} carries no lock hash or refund locktime`);
    }
    return {
        ...commonOf(quote, now),
        family: "rfq",
        state: "pending",
        kind: KIND_OF[preparation.route],
        rfqId: preparation.rfqId,
        lockupAddress: preparation.lockup.address,
        ...(preparation.contractVersion === undefined
            ? {}
            : { contractVersion: preparation.contractVersion }),
        lockupPkScript: hex.encode(preparation.lockup.pkScript),
        lock: { hash: quote.lock.hash },
        refundLocktime: quote.refundLocktime,
        profile: profileOf(preparation, quote.lock.hash, executorClaim),
    };
};

/** The manager's own vocabulary for this route — a route pair, not a corridor. */
const KIND_OF = {
    "arkade->lightning": "lightning_send",
    "lightning->arkade": "lightning_receive",
    "arkade->onchain": "onchain_send",
} as const satisfies Record<CorridorRfqPreparation["route"], CorridorSwapRecord["kind"]>;

/**
 * The corridor's opaque half, written through the corridor-owned builders. `rfqSecretsProfile`,
 * not hand-listed fields, so `preimageSaltHex` cannot be dropped from `hashlock`.
 */
const profileOf = (
    preparation: CorridorRfqPreparation,
    paymentHash: string,
    executorClaim?: ExecutorClaim,
): Record<string, unknown> => {
    const secrets = rfqSecretsProfile(preparation.secrets, paymentHash);
    switch (preparation.route) {
        case "arkade->lightning":
            return { ...secrets };
        case "lightning->arkade":
            return {
                ...secrets,
                expectedAmount: toSafeNumber(preparation.expectedAmount, "expectedAmount"),
                payoutAddress: preparation.payoutAddress,
                ...(executorClaim === undefined ? {} : { executorClaim }),
            };
        case "arkade->onchain":
            return {
                ...secrets,
                ...(executorClaim === undefined ? {} : { executorClaim }),
                ...onchainSendProfile({
                    htlc: preparation.htlc,
                    htlcParams: preparation.htlcParams,
                    ...(preparation.onchainHtlc ? { onchainHtlc: preparation.onchainHtlc } : {}),
                    l1Network: preparation.l1Network,
                    minConfirmations: preparation.minConfirmations,
                    expectedAmount: toSafeNumber(preparation.expectedAmount, "expectedAmount"),
                    payoutPkScript: preparation.payoutPkScript,
                }),
            };
    }
};

/**
 * Accept a quote: make it durable, then move the value.
 *
 * Idempotent by quote id and only by quote id. A second call with the same
 * quote returns the stored swap, adopting a deposit found for it, and funds it
 * again only while the record proves no send was started; it refuses as
 * `AcceptConflict` only when the durable evidence contradicts the quote on a
 * material field.
 */
export const acceptQuote = async (input: AcceptInput): Promise<Swap> =>
    runSerialized(input.quote.id, () => acceptQuoteBody(input));

const acceptQuoteBody = async (input: AcceptInput): Promise<Swap> => {
    const { quote, wallet, now } = input;
    const repository = storageOf(input.repository);
    const answer = (record: SwapRecord): Swap =>
        input.drive ? input.drive.adopt(record) : swapOf(record, recordOutcome(record));

    const expired = now > quote.expiresAt;
    const fundingConstraints = captureFundingConstraints(input);
    const fundingDeadline = Math.min(input.validUntil ?? quote.expiresAt, quote.expiresAt);

    const resume = async (stored: SwapRecord): Promise<Swap> => {
        const fields = conflictingFields(stored, quote);
        if (fields.length > 0) {
            throw new AcceptConflict(quote.id, stored.id, fields);
        }
        // Already funded (or nothing to fund): answer off the record, so a duplicate receive
        // returns the stored invoice, not the caller's quote object's.
        if (fundingWasNotSubmitted(stored)) return answer(stored);
        if (stored.fundingTxid !== undefined) return answer(stored);
        if (!fundsFromWallet(stored.route)) return answer(stored);
        // No send ever started: any deposit at its script belongs to another identical swap.
        if (stored.fundingSend === "unsent") {
            const expiresAt = Math.min(stored.expiresAt, quote.expiresAt);
            if (now > expiresAt) {
                return answer(
                    await retireNeverSent({ wallet, drive: input.drive }, repository, stored),
                );
            }
            if (
                stored.fundingConstraints !== undefined &&
                stableStringify(stored.fundingConstraints) !== stableStringify(fundingConstraints)
            ) {
                throw new AcceptConflict(quote.id, stored.id, ["fundingConstraints"]);
            }
            await assertFundable(wallet, quote, input.funding?.selectedVtxos);
            const deadline =
                fundingConstraints === undefined
                    ? stored.fundingDeadline
                    : Math.min(stored.fundingDeadline ?? expiresAt, fundingDeadline, expiresAt);
            const addsConstraints =
                fundingConstraints !== undefined && stored.fundingConstraints === undefined;
            const changed = addsConstraints || deadline !== stored.fundingDeadline;
            const constrained = changed
                ? {
                      ...stored,
                      ...(addsConstraints ? { fundingConstraints } : {}),
                      fundingDeadline: deadline,
                  }
                : stored;
            // Persisted after the claim, so it cannot overwrite another runtime's claim.
            return answer(
                await fundAndStamp(input, constrained as SwapRecord, repository, changed),
            );
        }
        // Its one funding attempt may have landed without its txid, so adopt a deposit found
        // for it and never send again: an empty read does not prove that attempt failed.
        const found = await reconcileFunding({ wallet }, stored, repository);
        return answer(
            found === undefined ? stored : await stampFunding(repository, stored, found, now),
        );
    };

    const stored = await repository.getSwapRecord(quote.id);
    if (stored !== undefined) return resume(stored);

    // Its own deadline only, not `policy.quoteTtlFloorSeconds`: that floor is the quote path's
    // question, and would refuse a quote §3.2 still accepts.
    if (expired) throw new QuoteExpired(quote.id, quote.expiresAt, now);

    const preparation = input.preparation;
    if (preparation === undefined) {
        // The verified derivation is gone and no record exists; re-deriving would give one
        // covenant two sources.
        throw new Error(
            `quote ${quote.id} was not derived by this client instance; re-quote before accepting`,
        );
    }

    const funds = fundsFromWallet(quote.route);
    if (funds) await assertFundable(wallet, quote, input.funding?.selectedVtxos);

    const offline = await sealForExecutor(input, preparation);
    const built =
        preparation.backend === "feed"
            ? await registeredOfferRecord(input, preparation)
            : preparation.route === "arkade->arkade"
              ? await registeredAssetRecord(input, preparation)
              : await registeredCorridorRecord(input, preparation, offline?.claim);
    const record: SwapRecord = {
        ...built,
        ...(built.family === "offer" && input.attachOfferPacket === false
            ? { attachOfferPacket: false as const }
            : {}),
        ...(fundingConstraints === undefined ? {} : { fundingConstraints, fundingDeadline }),
    };

    // Throwing, deliberately: nothing past this line may happen unless the record is durable.
    // Only the client whose insert created it funds; any other answers off the stored record.
    if (!(await repository.createSwapRecordIfAbsent(record))) {
        const winner = await repository.getSwapRecord(quote.id);
        if (winner === undefined) throw new Error(`swap record ${quote.id} was not created`);
        return resume(winner);
    }

    const settled = funds ? await fundAndStamp(input, record, repository) : record;
    if (!offline || settled.family !== "rfq" || registrationStalled(offline.executor)) {
        return answer(settled);
    }
    // Before `answer()` arms the drive, so no pass writes the record meanwhile. A funding may have
    // spent the seal's budget, so a withdrawal's registration gets its own.
    const registered = await registerExecutorClaim(
        offline.executor,
        repository,
        settled,
        funds ? executorBudget() : offline.signal,
    );
    return answer(registered ?? settled);
};

/** A unified Lightning receive's claim, sealed before the insert so a retry can resend it. */
const sealForExecutor = async (input: AcceptInput, preparation: QuotePreparation) => {
    const target = claimTarget(input, preparation);
    if (target === undefined) return;
    const { executor, lockup, preimage } = target;
    // One budget for the probe and the registration.
    const signal = executorBudget();
    const claim = await sealExecutorClaim(executor, lockup, preimage, signal);
    return claim && { executor, claim, signal };
};

/** The unified lockup this client claims, and the Executor configured for its rail. */
const claimTarget = (input: AcceptInput, preparation: QuotePreparation) => {
    if (preparation.backend !== "rfq") return;
    if (preparation.route === "lightning->arkade") {
        const { executor } = input.corridors.get("lightning").deps;
        const lockup = preparation.unifiedLockup;
        return executor && lockup && { executor, lockup, preimage: preparation.secrets.preimage };
    }
    if (preparation.route !== "arkade->onchain" || !("covenant" in preparation.htlc)) return;
    const { executor } = input.corridors.get("onchain").deps;
    if (!executor) return;
    if (preparation.minConfirmations !== 1) {
        executor.warn(
            new Error(
                `the quote asks for ${preparation.minConfirmations} confirmations, and the Executor claims after one`,
            ),
        );
        return;
    }
    const lockup = preparation.htlc.covenant;
    return { executor, lockup, preimage: preparation.secrets.preimage };
};

/** The offer covenant, derived and registered by `createOffer`, and the record keeping its TLV. */
const registeredOfferRecord = async (
    input: AcceptInput,
    preparation: OfferPreparation,
): Promise<OfferSwapRecord> => {
    const { quote, wallet, corridors, now } = input;
    const { plan } = preparation;
    const arkade = corridors.get("arkade").deps;
    // The quote's legs, not the card's ids: a current card spells its assets in CAIP-19.
    const depositAssetId = toDiscoveryLeg(quote.give.asset).assetId;
    const receiveAssetId = toDiscoveryLeg(quote.take.asset).assetId;
    const receiveIsBtc = receiveAssetId === BTC_ASSET_ID;
    const offer = await createOffer(
        wallet,
        {
            // Keyed on the receive side: the covenant binds what the fill delivers.
            wantAmount: plan.receive.atomic,
            ...(receiveIsBtc
                ? { offerAsset: asset.AssetId.fromString(depositAssetId) }
                : { wantAsset: asset.AssetId.fromString(receiveAssetId) }),
            emulatorPubkey: arkade.emulatorPubkey,
        },
        { coverageId: quote.id },
    );
    return {
        ...commonOf(quote, now),
        family: "offer",
        status: "pending",
        offerHex: offer.offerHex,
        swapAddress: offer.address,
        swapPkScript: hex.encode(offer.swapPkScript),
        ...(preparation.carrierSats === undefined
            ? {}
            : { carrierSats: preparation.carrierSats.toString() }),
    };
};

/**
 * A negotiated asset swap's covenant, registered, and the record that describes
 * it.
 *
 * The record is an `offer` record, identical in family to the feed-priced one:
 * what differed was how the terms were reached, and the terms are already on the
 * quote by the time this runs. Everything downstream — cancel, the restore scan,
 * the classifier, the drive — therefore needs no arm of its own for this route.
 *
 * What registers is the derivation the quote was verified against, not a second
 * one built from the same terms: `createOffer` would re-derive, and two
 * derivations that can disagree is the failure the preparation hand-off exists
 * to delete.
 */
const registeredAssetRecord = async (
    input: AcceptInput,
    preparation: AssetRfqPreparation,
): Promise<OfferSwapRecord> => {
    if (input.quote.depositCarrierSats !== preparation.carrierSats)
        throw new Error("deposit carrier differs from verified quote preparation");
    if (
        stableStringify(
            input.quote.assetPayment === undefined
                ? undefined
                : recordAssetPayment(input.quote.assetPayment),
        ) !==
        stableStringify(
            preparation.assetPayment === undefined
                ? undefined
                : recordAssetPayment(preparation.assetPayment),
        )
    )
        throw new Error("asset payment differs from verified quote preparation");
    if (
        preparation.assetPaymentRecipient !== undefined &&
        stableStringify(input.quote.route.take.instrument) !==
            stableStringify(preparation.assetPaymentRecipient)
    )
        throw new Error("asset payment recipient differs from verified quote preparation");
    await registerDerivedOffer(input.wallet, preparation.offer, { coverageId: input.quote.id });
    return {
        ...commonOf(input.quote, input.now),
        ...(preparation.assetPayment === undefined
            ? {}
            : { assetPayment: recordAssetPayment(preparation.assetPayment) }),
        family: "offer",
        status: "pending",
        // a directed covenant is kept as its binding alone, which an older reader drops whole
        // rather than half-reads
        ...(preparation.offer.offerBinding.taker === undefined
            ? { offerHex: preparation.offer.offerHex }
            : { binding: recordOfferBinding(preparation.offer.offerBinding) }),
        swapAddress: preparation.offer.address,
        swapPkScript: hex.encode(preparation.offer.swapPkScript),
        ...(preparation.carrierSats === undefined
            ? {}
            : { carrierSats: preparation.carrierSats.toString() }),
    };
};

/** The lockup's contract row, then the record that names it. */
const registeredCorridorRecord = async (
    input: AcceptInput,
    preparation: CorridorRfqPreparation,
    executorClaim?: ExecutorClaim,
): Promise<CorridorSwapRecord> => {
    const contracts = await input.wallet.getContractManager();
    await registerLockupContract(contracts, preparation.lockup.script, preparation.lockup.address, {
        coverageId: input.quote.id,
        scope: input.wallet,
    });
    await promoteOfferContract(
        contracts,
        hex.encode(preparation.lockup.script.pkScript),
        undefined,
        {
            coverageId: input.quote.id,
            scope: input.wallet,
        },
    );
    return corridorRecord(input.quote, preparation, input.now, executorClaim);
};

/**
 * Fund the give leg, then stamp the txid. The stamp is best effort: the money has moved, so
 * failing would misreport a broadcast swap. `reconcileFunding` recovers a lost stamp.
 */
type FundingInput = Pick<AcceptInput, "wallet" | "now" | "validUntil" | "drive" | "funding">;

const fundAndStamp = async (
    input: FundingInput,
    record: SwapRecord,
    repository: AssetSwapRepository,
    changed = false,
): Promise<SwapRecord> => {
    if (
        record.fundingDeadline !== undefined &&
        (!Number.isSafeInteger(record.fundingDeadline) ||
            record.fundingDeadline <= 0 ||
            record.fundingDeadline > record.expiresAt)
    )
        throw new Error("invalid stored funding deadline");
    const bounds = storedFundingBounds(record.assetPayment, record.expiresAt);
    const cap =
        input.validUntil === undefined
            ? record.fundingDeadline === undefined
                ? bounds.validUntil
                : Math.min(record.fundingDeadline, bounds.validUntil ?? record.expiresAt)
            : Math.min(
                  input.validUntil,
                  bounds.validUntil ?? record.expiresAt,
                  record.fundingDeadline ?? record.expiresAt,
              );
    const validUntil = cap === undefined ? undefined : Math.min(cap, record.expiresAt);
    // Everything able to fail comes before the claim; the send comes right after it.
    const recipient = fundingRecipient(record);
    if (!(await repository.claimSwapFunding(record.id))) {
        return (await repository.getSwapRecord(record.id)) ?? record;
    }
    record = { ...record, fundingSend: "claimed" };
    const released = { ...record, fundingSend: "unsent" as const };
    let started = false;
    try {
        if (
            record.assetPayment !== undefined &&
            validUntil !== undefined &&
            validUntil < record.assetPayment.validUntil
        ) {
            record = { ...record, assetPayment: { ...record.assetPayment, validUntil } };
            changed = true;
        }
        if (changed) await repository.saveSwapRecord(record);
        started = true;
        const txid = await input.wallet.send({
            recipients: [recipient],
            maxChangeFee: 0,
            ...(validUntil === undefined ? {} : { validUntil }),
            ...(bounds.inputExpiryFloor === undefined
                ? {}
                : { inputExpiryFloor: bounds.inputExpiryFloor }),
            ...input.funding,
        });
        return stampFunding(repository, record, txid, input.now);
    } catch (error) {
        if (!started) {
            try {
                await repository.saveSwapRecord(released);
            } catch (cause) {
                console.warn(`[swap] could not release the funding claim of ${record.id}`, cause);
            }
            throw error;
        }
        const proof =
            validUntil !== undefined && error instanceof SendDeadlineExceededError
                ? { reason: "send_deadline" as const, validUntil }
                : refusedBeforeSubmission(error)
                  ? { reason: "send_refused" as const }
                  : undefined;
        if (proof !== undefined) await stopUnsentFunding(input, repository, record, proof);
        throw error;
    }
};

const stampFunding = async (
    repository: AssetSwapRepository,
    record: SwapRecord,
    fundingTxid: string,
    now: number,
): Promise<SwapRecord> => {
    const stamped = { ...record, fundingTxid, updatedAt: now } as SwapRecord;
    try {
        await repository.saveSwapRecord(stamped);
    } catch (error) {
        console.warn(`[swap] funded ${record.id} but could not store its txid`, error);
    }
    return stamped;
};

/**
 * Funding keeps the recipient object intact, including its offer extension. Sent with
 * `maxChangeFee: 0`, which pays exactly the quote: change the wallet cannot return is refused
 * rather than donated.
 */
const fundingRecipient = (record: SwapRecord): Recipient => {
    if (record.family === "offer") {
        const amount = fromAtomicDecimal(record.give.amount);
        // Lenient: a record written before BTC's asset part depended on the network still names
        // `slip44:0` on a test network, and reading it as an asset would send the wrong thing.
        const depositIsBtc = isBtcAssetLenient(record.route.give.asset);
        return {
            address: record.swapAddress,
            // An asset deposit rides a dust-sat carrier: the quoted one when the record names it
            // (the fill is priced against it), else the SDK default.
            ...(depositIsBtc
                ? { amount: toSafeNumber(amount, "give.amount") }
                : {
                      ...(record.carrierSats === undefined
                          ? {}
                          : { amount: toSafeNumber(BigInt(record.carrierSats), "carrierSats") }),
                      assets: [
                          { assetId: toDiscoveryLeg(record.route.give.asset).assetId, amount },
                      ],
                  }),
            ...(record.attachOfferPacket === false
                ? {}
                : { extensions: [offerExtensionOf(record)] }),
        };
    }
    if (record.kind === "lightning_receive") {
        // Unreachable (callers gate on `fundsFromWallet`); keeps the union exhaustive.
        throw new Error(`receive swap ${record.id} funds nothing from this wallet`);
    }
    // The record's give amount: quote-time verification proved it equals the negotiated funding.
    return {
        address: record.lockupAddress,
        amount: toSafeNumber(fromAtomicDecimal(record.give.amount), "give.amount"),
    };
};

/**
 * The offer packet, rebuilt from the record's own TLV, or encoded from its binding when it keeps
 * none, so a resumed funding attaches exactly what the *stored* covenant commits to.
 */
const offerExtensionOf = (record: OfferSwapRecord): { type: number; payload: Uint8Array } => {
    const stored = storedOffer(record);
    return {
        type: OFFER_PACKET_TYPE,
        payload:
            record.offerHex !== undefined
                ? hex.decode(record.offerHex)
                : encodeOffer("version" in stored ? offerFromBinding(stored) : stored),
    };
};

/**
 * The deposit a crashed accept may already have made (sent, then died before stamping the txid);
 * a blind retry would fund the covenant twice.
 *
 * Matched by script, then amount: identical offers share one address, and only the record
 * carries the deposited amount. A VTXO matching no amount is left alone — adopting it would
 * attach a deposit to the wrong swap and double-fund the right one. So is one already stamped on
 * another record at this script (by txid, so one deposit output per txid is assumed).
 *
 * Two identical records that are both unstamped can still race for one deposit; the drive's
 * restore matching has the same shape.
 */
const reconcileFunding = async (
    input: Pick<AcceptInput, "wallet">,
    record: SwapRecord,
    repository: AssetSwapRepository,
): Promise<string | undefined> => {
    const script = fundingScriptOf(record);
    const expected = BigInt(record.give.amount);
    const reader = await input.wallet.getOutputIndexer();
    // Not the reader's paged `getVtxos`: a missed page would read as "no deposit" and double-fund.
    const vtxos = await getAllNormalizedVtxos(reader, [script]);
    const taken = new Set(
        (await collectSwapRecords(repository))
            .filter(
                (other) =>
                    other.id !== record.id &&
                    other.fundingTxid !== undefined &&
                    fundingScriptOf(other) === script,
            )
            .map((other) => other.fundingTxid),
    );
    const deposit = vtxos.find(
        (vtxo) => !taken.has(vtxo.txid) && depositMatches(vtxo, record, expected),
    );
    return deposit?.txid;
};

/**
 * Whether this VTXO is the deposit the record describes: BTC compares `value`; an asset compares
 * its asset entry, since `value` there is only the dust carrier.
 */
const depositMatches = (
    vtxo: { value: number; assets?: readonly { assetId: string; amount: bigint }[] },
    record: SwapRecord,
    expected: bigint,
): boolean => {
    const giveAsset = record.route.give.asset;
    // Lenient for the same reason as `fund`: the record may predate the per-network id.
    if (isBtcAssetLenient(giveAsset)) {
        return BigInt(vtxo.value) === expected;
    }
    return (vtxo.assets ?? []).some(
        (entry) => giveAsset.endsWith(entry.assetId) && entry.amount === expected,
    );
};

/** The stored record for a quote id, for a caller that holds only the id. */
export const swapRecordOf = async (
    repository: AssetSwapRepository | undefined,
    id: QuoteId,
): Promise<SwapRecord | undefined> => storageOf(repository).getSwapRecord(id);
