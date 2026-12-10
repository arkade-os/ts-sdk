/**
 * The RFQ backend: one addressed request per route, verified before it is returned and persisted by
 * nobody. Four routes cross a corridor and lock a VHTLC; the fifth (arkade->arkade) derives an
 * offer covenant instead. No contract registration, record or funding here — `accept()` does that,
 * reusing the covenant derived here via {@link RfqPreparation}.
 *
 * The responder check runs BEFORE the request: what it prevents is disclosing an invoice and an
 * amount to a transport that cannot say who is listening.
 */
import { hex } from "@scure/base";
import {
    ArkAddress,
    asset,
    networkFromOperatorInfo,
    provisionClaimSecret,
    provisionRefundKey,
    toXOnly,
    type UnifiedHTLC,
    type OperatorInfo,
    type IWallet,
    type ProvisionedClaimSecret,
    type ProvisionedKey,
} from "@arkade-os/sdk";
import { type DiscoveredMarket } from "@arkade-os/solver-discovery";
import { deepFreeze } from "../jointGraph";
import type { SwapLockupScript } from "../lockupContract";
import { QUOTE_OPTIONS } from "../markets";
import {
    ASSET_CARRIER_SATS,
    deriveOffer,
    emulatorPubkeyFor,
    resolveReceivePkScript,
    type DerivedOffer,
} from "../offer";
import { assetRfqNonce, assetSwapContractVersionsFor, bindsNonce } from "../program";
import { BTC_ASSET_ID } from "../store";
import { l1ScriptForAddress, taprootProgram } from "../onchainHtlc";
import {
    ONCHAIN_DUST_SATS,
    type ChainSource,
    type OnchainHtlc,
    type OnchainHtlcParams,
    type OnchainNetwork,
} from "../onchainHtlc";
import {
    deriveCovenantOnchainSend,
    UNIFIED_ONCHAIN_CLAIM_VSIZE,
    verifyCovenantClaimFee,
    verifyCovenantOnchainWindow,
    type CovenantOnchainHtlc,
    type OnchainHtlcTerms,
} from "../unifiedOnchainHtlc";
import { claimFeeSats } from "../payment/onchainSwap";
import { ASSET_SWAP_DIRECTED } from "../rfq-contract";
import {
    AddressMismatch,
    arkadeSwapRequest,
    deriveLightningReceive,
    deriveLightningSend,
    l1NetworkFromArk,
    lightningReceiveRequest,
    lightningSendRequest,
    newRfqId,
    offerTermsFromQuote,
    onchainSendRequest,
    requestVersionedQuote,
    requestUnifiedHtlcQuote,
    unilateralClaimDelay,
    verifyOfferAddress,
    type LightningReceiveContractParams,
    type LightningSendContractParams,
} from "../rfq";
import {
    encodeCarrierRequest,
    parseCarrierEcho,
    parseTopLevelCarrierSats,
    assertReceiverPaidEchoMatchesExpected,
    type AssetPaymentInput,
    type AssetPaymentTerms,
} from "./assetPayment";
import type { DiscoveryLeg } from "./aliases";
import type { OnchainCorridorDeps } from "./corridors/deps";
import type { CorridorSet } from "./corridors/registry";
import { AmountEncodingUnsupported, QuoteVerificationFailed, UnsupportedRoute } from "./errors";
import { SolverResponseInvalid } from "../transportErrors";
import {
    chargesCarrier,
    feedSpread,
    quoteAdvertisedPlan,
    verifyPlanLegs,
    type FeedFetch,
} from "./quoteOffer";
import type { CardMarketRef, PinnedAmount, Quote, QuoteId, ResolvedEndpoint } from "./quote";
import type { MarketCandidate } from "./market";
import type { SwapPolicy } from "./policy";
import {
    parseRfqQuote as parseWireQuote,
    rfqPairFor,
    withCanonicalAmount,
    type ParsedRfqQuote,
} from "./rfqWire";
import { toRfqAmountSide } from "./rfqAmount";
import { assembleRoute } from "./resolve";
import type { AttestingRfqTransport } from "./transport";
import {
    verifiedCarrierSats,
    verifyCrossAssetAmount,
    verifyPair,
    verifyQuotedAmount,
    verifyQuoteTtl,
    verifyReceiveInvoiceFacts,
    verifyReceiveWindow,
    verifyResponder,
    verifySendInvoice,
    verifyRefundWindow,
    verifySendWindow,
    verifyTaker,
    verifyingDerivation,
} from "./verify";

/** What every negotiated quote carries, whatever it settles through. */
interface NegotiatedPreparation {
    readonly backend: "rfq";
    readonly card: DiscoveredMarket;
    readonly rfqId: string;
    /** The solver's reply, decoded once. */
    readonly wire: ParsedRfqQuote;
}

/** The covenant and the keys behind one quoted corridor swap. */
interface CommonPreparation extends NegotiatedPreparation {
    /** The trader's OWN derivation of the Arkade lockup. */
    readonly contractVersion?: string;
    readonly lockup: {
        readonly address: string;
        readonly script: SwapLockupScript;
        readonly pkScript: Uint8Array;
    };
}

/**
 * What `accept()` inherits from a quote, held in memory by quote id and written nowhere. It makes
 * the covenant the quote was verified against the one that gets funded; re-deriving at accept
 * would be a second derivation that could disagree.
 */
export type RfqPreparation = CorridorRfqPreparation | AssetRfqPreparation;

/**
 * What `accept()` inherits from a negotiated asset quote.
 *
 * No `lockup`: this route settles through an offer covenant rather than a
 * VHTLC, so what travels is the whole derivation — the encoded offer, the
 * address the deposit goes to, and the covenant parameters the registration
 * needs. Derived at quote time because that is what the solver's
 * `offer_address` was compared against, and registered at accept from THIS
 * value: rebuilding the tree there would be a second derivation of the same
 * terms, which is the failure the hand-off exists to delete.
 */
export interface AssetRfqPreparation extends NegotiatedPreparation {
    readonly assetPayment?: AssetPaymentTerms;
    readonly assetPaymentRecipient?: import("./route").Instrument;
    readonly route: "arkade->arkade";
    /** The trader's OWN derivation of the offer covenant, registered by nobody. */
    readonly offer: DerivedOffer;
    /** The solver's carrier for an asset deposit; the deposit must carry exactly this many sats. */
    readonly carrierSats?: bigint;
}

export type CorridorRfqPreparation =
    | (CommonPreparation & {
          readonly route: "arkade->lightning";
          readonly contractParams: LightningSendContractParams;
          /** The refund key, and the address the quote named. */
          readonly secrets: ProvisionedKey;
          readonly refundAddress: string;
          /** What the lockup must carry: the quote's give amount. */
          readonly fundAmount: bigint;
      })
    | (CommonPreparation & {
          readonly route: "lightning->arkade";
          readonly contractParams: LightningReceiveContractParams;
          /** Present on a unified lockup. */
          readonly unifiedLockup?: UnifiedHTLC.Options & { rail: "arkade" };
          readonly secrets: ProvisionedClaimSecret;
          readonly payoutAddress: string;
          /** What the solver's lockup must carry — the claim refuses less. */
          readonly expectedAmount: bigint;
          /** Last moment the hold invoice can be paid, unix seconds. */
          readonly payDeadline: number;
      })
    | (CommonPreparation & {
          readonly route: "arkade->onchain";
          readonly secrets: ProvisionedClaimSecret;
          readonly refundAddress: string;
          readonly fundAmount: bigint;
          /** What the solver's HTLC must carry — the claim refuses less. */
          readonly expectedAmount: bigint;
          /** The L1 claim key, provisioned by the wallet like every other key. */
          readonly payoutKey: ProvisionedKey;
          /** Where the claim PAYS — the take endpoint's address, encoded. Distinct from
           * {@link payoutKey}, which only AUTHORISES the claim. */
          readonly payoutPkScript: Uint8Array;
          readonly htlc: OnchainHtlc | CovenantOnchainHtlc;
          readonly htlcParams: OnchainHtlcParams;
          readonly onchainHtlc?: OnchainHtlcTerms;
          readonly l1Network: OnchainNetwork;
          readonly minConfirmations: number;
      });

export interface RfqQuoteInput {
    readonly assetPayment?: AssetPaymentInput;
    readonly quoteId: QuoteId;
    readonly route:
        | "arkade->arkade"
        | "arkade->lightning"
        | "lightning->arkade"
        | "arkade->onchain";
    readonly candidate: MarketCandidate;
    readonly market: CardMarketRef;
    readonly legs: { readonly give: DiscoveryLeg; readonly take: DiscoveryLeg };
    readonly endpoints: { readonly give: ResolvedEndpoint; readonly take: ResolvedEndpoint };
    readonly amount?: PinnedAmount;
    readonly wallet: IWallet;
    /** Live, per section 6: a snapshot binds a covenant to a key that may have rotated. */
    readonly info: OperatorInfo;
    /**
     * The corridor modules, unresolved: resolution refuses a dep overridden to nothing, so each
     * route resolves only the corridors it uses.
     */
    readonly corridors: CorridorSet;
    readonly transport: AttestingRfqTransport;
    /**
     * The card's price feed, read by the asset route and by nobody else.
     *
     * A cross-asset quote's fee is a concession measured against a price, not a
     * subtraction of two legs — see {@link feedSpread} — and the card's own
     * advertised feed is the only price either asset backend has.
     */
    readonly feed: FeedFetch;
    readonly policy?: SwapPolicy;
    /** Unix seconds. */
    readonly now: number;
    /** An open auction's claim budget: bids were priced against it, so it is not re-priced. */
    readonly onchainClaimFee?: bigint;
}

/** Everything the covenant derivations read off the trader's own connection. */
interface CovenantInputs {
    readonly operatorPubkey: Uint8Array;
    readonly emulatorPubkey: Uint8Array;
    readonly claimDelay: number;
    readonly hrp: string;
}

const lockupOf = (derived: {
    readonly address: string;
    readonly script: CommonPreparation["lockup"]["script"];
    readonly swapPkScript: Uint8Array;
}): CommonPreparation["lockup"] => ({
    address: derived.address,
    script: derived.script,
    pkScript: derived.swapPkScript,
});

const covenantInputs = (input: RfqQuoteInput): CovenantInputs => {
    const network = networkFromOperatorInfo(input.info);
    const arkade = input.corridors.get("arkade").deps;
    return {
        operatorPubkey: toXOnly(hex.decode(input.info.signerPubkey), "operator signer key"),
        emulatorPubkey: emulatorPubkeyFor(input.info, arkade.emulatorPubkey),
        claimDelay: unilateralClaimDelay(Number(input.info.unilateralExitDelay)),
        hrp: network.hrp,
    };
};

const parseRfqQuote = (
    wire: Parameters<typeof parseWireQuote>[0],
    policy?: SwapPolicy,
): ParsedRfqQuote => {
    try {
        return parseWireQuote(wire);
    } catch (cause) {
        if (policy?.solverRouting !== undefined && cause instanceof AmountEncodingUnsupported) {
            throw new SolverResponseInvalid(cause.message, { cause });
        }
        throw cause;
    }
};

/** The pinned amount, or a refusal for a route that needs one. */
const pinnedFor = (input: RfqQuoteInput): PinnedAmount => {
    if (input.amount === undefined) {
        throw new Error(`a ${input.route} quote needs an amount and the side it pins`);
    }
    return input.amount;
};

export const quoteViaRfq = async (
    input: RfqQuoteInput,
): Promise<{ quote: Quote; preparation: RfqPreparation }> => {
    // Before anything is disclosed. The expected key must come from a registry-served card, not
    // the local cache, which authenticates nothing it stores.
    verifyResponder({
        attested: input.transport.attestedResponder,
        expected: input.market.discoveryPubkey,
        pinnable: input.market.snapshot.live,
    });

    if (input.assetPayment !== undefined && input.route !== "arkade->arkade")
        throw new Error("assetPayment requires an Arkade-to-Arkade RFQ");
    switch (input.route) {
        case "arkade->arkade":
            return quoteArkadeAsset(input);
        case "arkade->lightning":
            return quoteLightningSend(input);
        case "lightning->arkade":
            return quoteLightningReceive(input);
        case "arkade->onchain":
            return quoteOnchainSend(input);
        default:
            // Reachable from untyped callers of `/advanced`, e.g. with the removed `onchain->arkade`.
            throw new UnsupportedRoute(
                `${String(input.route satisfies never)} is not an implemented route`,
            );
    }
};

/**
 * Both endpoints on arkade: one addressed request, and an offer covenant the
 * trader derives and the solver's reply is checked against.
 *
 * The two differences from a corridor arm are settlement details. There is no
 * hashlock and no refund clock — the offer covenant carries neither, so
 * `valid_until` is the only deadline and recovery is the cancel the trader can
 * sign without the solver — and the two legs carry **different assets**, which
 * is what takes `from_amount >= to_amount` off the table as a check: 10_000 sats
 * for 1_000 cents and its reverse are both correct quotes.
 *
 */
const quoteArkadeAsset = async (
    input: RfqQuoteInput,
): Promise<{ quote: Quote; preparation: RfqPreparation }> => {
    const pinned = pinnedFor(input);
    const sides = assetSidesOf(input.legs);
    const payment = input.assetPayment;
    const choice = payment?.carrier;
    if (choice !== undefined && sides.offerAsset !== undefined)
        throw new Error("assetPayment.carrier requires a BTC-to-asset quote");
    if (payment !== undefined && sides.wantAsset === undefined)
        throw new Error("assetPayment requires an Arkade asset payout");
    const twoAssetSwap = sides.offerAsset !== undefined && sides.wantAsset !== undefined;
    const emulatorPubkey = emulatorPubkeyFor(
        input.info,
        input.corridors.get("arkade").deps.emulatorPubkey,
    );
    const contractVersions = assetSwapContractVersionsFor(
        twoAssetSwap,
        emulatorPubkey,
        toXOnly(hex.decode(input.info.signerPubkey), "ark signer key"),
    );
    // The fee is measured against the card's own feed, so a card without one is refused before the
    // request discloses anything, not after the solver has already answered.
    if (input.candidate.card.price_feed === undefined) {
        throw new UnsupportedRoute(
            `card ${input.candidate.card.solver} advertises no price feed to measure an asset swap's fee against`,
            { give: "arkade", take: "arkade" },
        );
    }
    const pair = rfqPairFor(input.legs.give, input.legs.take);
    // One read, shared by the request and the derivation below: the profile
    // commits to this script and this key, and a second read across a rotation
    // would derive a covenant the solver never quoted.
    const maker = await makerPosition(input.wallet);
    const receiveAddress = payment?.receiveAddress;
    const receivePkScript = resolveReceivePkScript(
        receiveAddress,
        maker.pkScript,
        networkFromOperatorInfo(input.info).hrp,
        toXOnly(hex.decode(input.info.signerPubkey), "operator signer key"),
    );
    const carrierRequest =
        choice === undefined
            ? undefined
            : choice.mode === "purchase"
              ? { mode: "purchase" as const }
              : {
                    mode: "recycle_receiver" as const,
                    quoteId: choice.quote.quoteId,
                    taxiUrl: choice.taxi.url,
                    taxiKey: choice.taxi.operatorKey,
                };
    if (choice?.mode === "recycleReceiver") {
        if (choice.quote.assetId !== sides.wantAsset?.toString())
            throw new Error("carrier quote assetId differs from requested asset");
        if (choice.quote.senderKey !== hex.encode(maker.publicKey))
            throw new Error("carrier quote senderKey differs from wallet identity");
        if (input.now >= choice.quote.expiresAt - 30)
            throw new Error("carrier quote expired before RFQ");
    }
    const request = arkadeSwapRequest({
        rfqId: newRfqId(),
        ...sides,
        amount: pinned.value,
        amountSide: toRfqAmountSide(pinned.on),
        makerPkScript: receivePkScript,
        makerPublicKey: maker.publicKey,
        contractVersions,
        emulatorPubkey,
    });
    const {
        quote: wire,
        rfqId,
        contractVersion,
    } = await requestVersionedQuote(
        input.transport,
        {
            ...request,
            profile: {
                ...(request.profile as Record<string, unknown>),
                ...(carrierRequest === undefined
                    ? {}
                    : { carrier: encodeCarrierRequest(carrierRequest) }),
            },
        },
        contractVersions,
    );
    verifyPair(wire.pair, pair);
    const parsed = parseRfqQuote(wire, input.policy);
    const taker =
        contractVersion === ASSET_SWAP_DIRECTED || bindsNonce(contractVersion)
            ? verifyTaker({
                  attested: input.transport.attestedResponder,
                  solverPubkey: parsed.solver,
              })
            : undefined;
    verifyCrossAssetAmount({ pair, pinned, give: parsed.give, take: parsed.take });
    verifyQuoteTtl({
        quoteId: input.quoteId,
        expiresAt: parsed.validUntil,
        now: input.now,
        floorSeconds: input.policy?.quoteTtlFloorSeconds,
    });
    let assetPayment: AssetPaymentTerms | undefined;
    if (payment !== undefined) {
        let carrier;
        if (carrierRequest !== undefined) {
            carrier = parseCarrierEcho(wire.profile?.carrier, carrierRequest);
            if (carrier.physicalSats !== input.info.dust)
                throw new Error("carrier physical differs from server dust");
            if (carrier.expiresAt > parsed.validUntil)
                throw new Error("carrier echo extends solver expiry");
            if (choice?.mode === "recycleReceiver") {
                if (wire.carrier_sats !== undefined)
                    throw new Error("receiver-paid quote must publish no carrier_sats");
                assertReceiverPaidEchoMatchesExpected(carrier, choice.quote);
            } else if (parseTopLevelCarrierSats(wire.carrier_sats) !== carrier.physicalSats)
                throw new Error("carrier echo differs from carrier_sats");
        }
        const validUntil =
            carrier === undefined
                ? parsed.validUntil
                : Math.min(
                      parsed.validUntil,
                      carrier.expiresAt,
                      choice?.mode === "recycleReceiver"
                          ? choice.quote.expiresAt
                          : parsed.validUntil,
                  ) - 30;
        if (input.now >= validUntil) throw new Error("asset payment terms lapsed before funding");
        assetPayment = {
            receiveAddress:
                receiveAddress ??
                new ArkAddress(
                    toXOnly(hex.decode(input.info.signerPubkey), "operator signer key"),
                    maker.pkScript.slice(2),
                    networkFromOperatorInfo(input.info).hrp,
                ).encode(),
            validUntil,
            ...(carrier === undefined ? {} : { carrier }),
            ...(choice?.mode !== "recycleReceiver" || choice.inputExpiryFloor === undefined
                ? {}
                : { inputExpiryFloor: choice.inputExpiryFloor }),
        };
    }
    if (assetPayment !== undefined) deepFreeze(assetPayment);
    // The solver's carrier for an asset deposit, parsed before anything is derived.
    const carrierSats =
        sides.offerAsset === undefined
            ? undefined
            : verifiedCarrierSats(
                  wire,
                  input.info.dust,
                  twoAssetSwap ? (input.info.vtxoMinAmount ?? 0n) : undefined,
              );
    // A BTC deposit funds no carrier; the solver may charge it for the one delivered with the asset.
    // Absent or zero means none, so the zero stays out of `verifiedCarrierSats`' dust fallback.
    let publishedCharge = 0n;
    if (sides.offerAsset === undefined && wire.carrier_sats !== undefined) {
        verifiedCarrierSats(wire, input.info.dust);
        publishedCharge = BigInt(wire.carrier_sats);
    }
    // The RFQ already disclosed amount, pair and maker script/key; feed failure may try another
    // solver before any covenant is derived or accepted. This asset path sends no invoice.
    const reference = await quoteAdvertisedPlan(
        input.candidate.card,
        {
            give: input.candidate.give,
            giveAmount: parsed.give,
            // Unconditional: a card charging for the delivered carrier refuses to price without
            // it whichever leg gives, and a BTC deposit funds none of its own to publish.
            carrierSats: carrierSats ?? ASSET_CARRIER_SATS,
            ...QUOTE_OPTIONS,
            fetchImpl: input.feed.fetch,
        },
        input.policy,
    );
    verifyPlanLegs(reference, input.legs, input.candidate.give);

    // The covenant binds what the fill must DELIVER, so the wanted amount is the
    // quote's own `to_amount` and the deposited asset rides the funding VTXO.
    const terms = offerTermsFromQuote(wire, sides);
    const offer = await deriveOffer(input.wallet, {
        wantAmount: terms.wantAmount,
        ...(terms.wantAsset === undefined ? {} : { wantAsset: terms.wantAsset }),
        ...(terms.offerAsset === undefined ? {} : { offerAsset: terms.offerAsset }),
        emulatorPubkey: input.corridors.get("arkade").deps.emulatorPubkey,
        maker,
        ...(receiveAddress === undefined ? {} : { receiveAddress }),
        info: input.info,
        contractVersion,
        ...(taker === undefined ? {} : { taker }),
        ...(bindsNonce(contractVersion) ? { nonce: assetRfqNonce(rfqId) } : {}),
    });
    // Compare-only, and never the other way round: the address the trader funds
    // is the one the trader derived, and a solver naming another one is refused
    // rather than followed.
    verifyingDerivation(() => verifyOfferAddress(wire, offer));

    return {
        quote: {
            id: input.quoteId,
            ...(assetPayment === undefined ? {} : { assetPayment }),
            route: assembleRoute(
                { ...input.endpoints.give, instrument: { kind: "wallet" } },
                {
                    ...input.endpoints.take,
                    instrument:
                        receiveAddress === undefined
                            ? { kind: "wallet" }
                            : { kind: "address", address: receiveAddress },
                },
            ),
            give: { asset: input.endpoints.give.asset, amount: parsed.give },
            ...(carrierSats === undefined ? {} : { depositCarrierSats: carrierSats }),
            take: { asset: input.endpoints.take.asset, amount: parsed.take },
            market: input.market,
            solver: parsed.solver,
            expiresAt: parsed.validUntil,
            fee: {
                amount: feedSpread(
                    reference,
                    parsed.take,
                    sides.wantAsset === undefined ? carrierSats : undefined,
                    chargesCarrier(reference) ? publishedCharge : 0n,
                ),
                asset: input.endpoints.take.asset,
            },
        },
        preparation: {
            backend: "rfq",
            route: "arkade->arkade",
            card: input.candidate.card,
            rfqId,
            wire: parsed,
            offer,
            ...(assetPayment === undefined
                ? {}
                : {
                      assetPayment,
                      assetPaymentRecipient:
                          receiveAddress === undefined
                              ? { kind: "wallet" as const }
                              : { kind: "address" as const, address: receiveAddress },
                  }),
            ...(carrierSats === undefined ? {} : { carrierSats }),
        },
    };
};

const assetSidesOf = (legs: {
    readonly give: DiscoveryLeg;
    readonly take: DiscoveryLeg;
}): { wantAsset?: asset.AssetId; offerAsset?: asset.AssetId } => {
    const { give, take } = legs;
    if (give.assetId === take.assetId) {
        throw new UnsupportedRoute("give and take name the same asset", {
            give: "arkade",
            take: "arkade",
        });
    }
    return {
        ...(give.assetId === BTC_ASSET_ID
            ? {}
            : { offerAsset: asset.AssetId.fromString(give.assetId) }),
        ...(take.assetId === BTC_ASSET_ID
            ? {}
            : { wantAsset: asset.AssetId.fromString(take.assetId) }),
    };
};

/** The trader's own covenant position: the script a fill pays, and the key that
 * signs the cancel. */
const makerPosition = async (
    wallet: IWallet,
): Promise<{ pkScript: Uint8Array; publicKey: Uint8Array }> => {
    const [address, publicKey] = await Promise.all([
        wallet.getAddress(),
        wallet.identity.xOnlyPublicKey(),
    ]);
    return { pkScript: ArkAddress.decode(address).pkScript, publicKey };
};

const quoteLightningSend = async (
    input: RfqQuoteInput,
): Promise<{ quote: Quote; preparation: RfqPreparation }> => {
    const invoice = input.endpoints.take.instrument;
    if (invoice?.kind !== "invoice" || invoice.amount === undefined) {
        // The corridor's parse refuses amountless send invoices, so this one bypassed it.
        throw new Error("a lightning send is quoted against the amountful invoice it pays");
    }
    const pair = rfqPairFor(input.legs.give, input.legs.take);

    // A leg we fund needs only the refund key (P belongs to the payee). One address read, so
    // the refund address and refund script cannot come from two different rotations.
    const secrets = await provisionRefundKey(input.wallet);
    const covenant = covenantInputs(input);

    const {
        quote: wire,
        rfqId,
        contractVersion,
    } = await requestUnifiedHtlcQuote(input.transport, (rfqId) =>
        lightningSendRequest({
            rfqId,
            invoice: invoice.bolt11,
            refundAddress: secrets.address,
            senderPubkey: secrets.pubkey,
        }),
    );
    verifyPair(wire.pair, pair);
    const parsed = parseRfqQuote(wire, input.policy);
    // Exact-out: `to_amount` is the invoice verbatim and `from_amount` adds the fee.
    verifySendInvoice({ invoiced: invoice.amount, give: parsed.give, take: parsed.take });

    const derived = verifyingDerivation(() =>
        deriveLightningSend(
            {
                quote: wire,
                paymentHash: invoice.paymentHash,
                senderPubkey: secrets.pubkey,
                refundPkScript: secrets.pkScript,
                now: input.now,
                ...covenant,
            },
            contractVersion,
        ),
    );
    verifySendWindow({
        quote: wire,
        quoteId: input.quoteId,
        now: input.now,
        invoiceExpiresAt: invoice.expiresAt,
    });
    verifyRefundWindow({
        refundLocktime: derived.refundLocktime,
        refundWithoutReceiverDelay: derived.contractParams.refundWithoutReceiverDelay,
        now: input.now,
        maxSeconds: input.policy?.maxRefundWindowSeconds,
    });
    verifyQuoteTtl({
        quoteId: input.quoteId,
        expiresAt: parsed.validUntil,
        now: input.now,
        floorSeconds: input.policy?.quoteTtlFloorSeconds,
    });

    return {
        quote: {
            id: input.quoteId,
            route: assembleRoute(
                { ...input.endpoints.give, instrument: { kind: "wallet" } },
                { ...input.endpoints.take, instrument: invoice },
            ),
            give: { asset: input.endpoints.give.asset, amount: parsed.give },
            take: { asset: input.endpoints.take.asset, amount: parsed.take },
            lock: { hash: invoice.paymentHash },
            market: input.market,
            solver: parsed.solver,
            expiresAt: parsed.validUntil,
            refundLocktime: derived.refundLocktime,
            fee: { amount: parsed.give - parsed.take, asset: input.endpoints.give.asset },
        },
        preparation: {
            backend: "rfq",
            route: "arkade->lightning",
            card: input.candidate.card,
            rfqId,
            wire: parsed,
            lockup: lockupOf(derived),
            contractVersion,
            contractParams: derived.contractParams,
            secrets,
            refundAddress: secrets.address,
            fundAmount: parsed.give,
        },
    };
};

const quoteLightningReceive = async (
    input: RfqQuoteInput,
): Promise<{ quote: Quote; preparation: RfqPreparation }> => {
    const pinned = pinnedFor(input);
    const pair = rfqPairFor(input.legs.give, input.legs.take);

    // A leg we claim: the key that receives it, and the P that unlocks it.
    const [secrets, payoutAddress] = await Promise.all([
        provisionClaimSecret(input.wallet),
        input.wallet.getAddress(),
    ]);
    const paymentHash = hex.encode(secrets.paymentHash);
    const lightning = input.corridors.get("lightning").deps;
    const covenant = covenantInputs(input);

    const {
        quote: wire,
        rfqId,
        contractVersion,
    } = await requestUnifiedHtlcQuote(input.transport, (rfqId) =>
        withCanonicalAmount(
            lightningReceiveRequest({
                rfqId,
                paymentHash,
                payoutAddress,
                payoutPubkey: secrets.pubkey,
                amount: 0,
                amountSide: toRfqAmountSide(pinned.on),
            }),
            pinned.value,
        ),
    );
    verifyPair(wire.pair, pair);
    const parsed = parseRfqQuote(wire, input.policy);
    verifyQuotedAmount({ pair, pinned, give: parsed.give, take: parsed.take });

    const derived = verifyingDerivation(() =>
        deriveLightningReceive(
            {
                quote: wire,
                paymentHash,
                payoutPubkey: secrets.pubkey,
                payoutAddress,
                ...covenant,
                now: input.now,
            },
            contractVersion,
        ),
    );
    // The invoice is handed to a third party: the only attack here with no on-chain trace.
    const { payDeadline } = verifyReceiveInvoiceFacts({
        invoice: derived.invoice,
        decode: lightning.decode,
        paymentHash,
        payAmount: parsed.give,
        validUntil: parsed.validUntil,
    });
    verifyReceiveWindow({
        quote: wire,
        quoteId: input.quoteId,
        payDeadline,
        now: input.now,
    });
    verifyQuoteTtl({
        quoteId: input.quoteId,
        // The hold invoice's window (minutes) binds, not the quote's (an hour).
        expiresAt: payDeadline,
        now: input.now,
        floorSeconds: input.policy?.quoteTtlFloorSeconds,
    });

    // The give leg's instrument IS the artifact: the solver's hold invoice.
    const artifact = { kind: "invoice", bolt11: derived.invoice } as const;
    return {
        quote: {
            id: input.quoteId,
            route: assembleRoute(
                {
                    ...input.endpoints.give,
                    instrument: {
                        kind: "invoice",
                        bolt11: derived.invoice,
                        paymentHash,
                        amount: parsed.give,
                        expiresAt: payDeadline,
                    },
                },
                { ...input.endpoints.take, instrument: { kind: "wallet" } },
            ),
            give: { asset: input.endpoints.give.asset, amount: parsed.give },
            take: { asset: input.endpoints.take.asset, amount: parsed.take },
            lock: { hash: paymentHash },
            market: input.market,
            solver: parsed.solver,
            expiresAt: payDeadline,
            refundLocktime: derived.refundLocktime,
            artifact,
            fee: { amount: parsed.give - parsed.take, asset: input.endpoints.give.asset },
        },
        preparation: {
            backend: "rfq",
            route: "lightning->arkade",
            card: input.candidate.card,
            rfqId,
            wire: parsed,
            lockup: lockupOf(derived),
            contractVersion,
            contractParams: derived.contractParams,
            unifiedLockup: derived.unifiedLockup,
            secrets,
            payoutAddress,
            expectedAmount: parsed.take,
            payDeadline,
        },
    };
};

/**
 * The pin a solver is shown, and the claim fee folded into it. Open RFQ broadcasts the same
 * figure, so a bid and its directed quote price one amount.
 *
 * **An onchain send's take pin is recipient-EXACT.** The claim's miner fee comes out of the HTLC
 * output (`payout = utxo.amount - fee`). The solver is asked for `pinned.value + claimFee`.
 * A give pin is unchanged and the recipient
 * gets the quoted Bitcoin amount less the claim budget.
 */
export const solverFacingAmount = async (
    route: RfqQuoteInput["route"],
    pinned: PinnedAmount,
    corridors: CorridorSet,
    policy?: SwapPolicy,
): Promise<{ quoted: PinnedAmount; claimFee?: bigint }> => {
    if (route !== "arkade->onchain") return { quoted: pinned };
    return onchainQuoteAmounts(pinned, corridors.get("onchain").deps, policy);
};

/** Priced over the live estimate: the covenant fixes the budget at quote time, and the claim, at
 * least one confirmation later, refuses a budget under the rate it then reads. */
const CLAIM_BUDGET_HEADROOM = 1.5;

/** Sat/vB, or 0 where the chain gives no estimate, so the configured rate stands. */
async function liveClaimRate(chain: ChainSource): Promise<number> {
    try {
        const live = await chain.getFeeRate?.();
        return Number.isFinite(live) ? live! : 0;
    } catch {
        return 0;
    }
}

async function onchainQuoteAmounts(
    pinned: PinnedAmount,
    deps: OnchainCorridorDeps,
    policy?: SwapPolicy,
    auctionClaimFee?: bigint,
): Promise<{ quoted: PinnedAmount; claimFee: bigint }> {
    let claimFee = auctionClaimFee ?? policy?.rfq?.onchainHtlcMaxNetworkFeeSat;
    if (claimFee === undefined) {
        if (deps.claimFeeRateSatVb === undefined) {
            throw new RangeError(
                "a Bitcoin claim fee rate or onchainHtlcMaxNetworkFeeSat is required",
            );
        }
        const padded = (await liveClaimRate(deps.chain)) * CLAIM_BUDGET_HEADROOM;
        claimFee = claimFeeSats({
            claimFeeRateSatVb: Math.max(deps.claimFeeRateSatVb, padded),
            claimVsize: Math.max(deps.claimVsize ?? 0, UNIFIED_ONCHAIN_CLAIM_VSIZE),
        });
    }
    if (
        typeof claimFee !== "bigint" ||
        claimFee <= 0n ||
        claimFee > BigInt(Number.MAX_SAFE_INTEGER)
    ) {
        throw new RangeError("the Bitcoin claim fee budget must be a positive safe satoshi amount");
    }
    return {
        quoted: pinned.on === "take" ? { ...pinned, value: pinned.value + claimFee } : pinned,
        claimFee,
    };
}

const quoteOnchainSend = async (
    input: RfqQuoteInput,
): Promise<{ quote: Quote; preparation: RfqPreparation }> => {
    const pinned = pinnedFor(input);
    const destination = input.endpoints.take.instrument;
    if (destination?.kind !== "address") {
        throw new Error("an onchain send is quoted against the L1 address it pays");
    }
    const l1Network = l1NetworkFromArk(input.info.network);
    // Refuse an unpayable destination before negotiating, not at claim time with funds locked.
    const payoutPkScript = l1ScriptForAddress(destination.address, l1Network);
    const pair = rfqPairFor(input.legs.give, input.legs.take);

    taprootProgram(payoutPkScript, "payout_pk_script (payout_not_taproot)");
    const onchain = input.corridors.get("onchain").deps;
    const { quoted, claimFee } = await onchainQuoteAmounts(
        pinned,
        onchain,
        input.policy,
        input.onchainClaimFee,
    );

    // Two wallet keys: the claim secret (P, covenant sender role) and the L1 HTLC claim key.
    // Asking twice keeps them distinct; minting one here is what key provisioning forbids.
    // Claim secret allocates an HD index; the refund key reuses the identity. Different
    // keys, so the two provisions do not have to take turns.
    const [secrets, payoutKey] = await Promise.all([
        provisionClaimSecret(input.wallet),
        provisionRefundKey(input.wallet),
    ]);
    const paymentHash = hex.encode(secrets.paymentHash);
    const covenant = covenantInputs(input);

    const {
        quote: wire,
        rfqId,
        contractVersion,
    } = await requestUnifiedHtlcQuote(input.transport, (rfqId) =>
        withCanonicalAmount(
            onchainSendRequest({
                rfqId,
                paymentHash,
                payoutPubkey: payoutKey.pubkey,
                refundAddress: payoutKey.address,
                senderPubkey: secrets.pubkey,
                amount: 0,
                amountSide: toRfqAmountSide(pinned.on),
                l1Covenant: { payoutPkScript, maxNetworkFee: claimFee },
            }),
            quoted.value,
        ),
    );
    verifyPair(wire.pair, pair);
    const parsed = parseRfqQuote(wire, input.policy);
    // Against the pin the solver was SHOWN (grossed when a claim fee is active).
    verifyQuotedAmount({ pair, pinned: quoted, give: parsed.give, take: parsed.take });

    const payout = parsed.take - claimFee;
    if (payout < ONCHAIN_DUST_SATS) {
        throw new Error(
            `arkade -> onchain: the take leg of ${parsed.take} sat leaves ${payout} sat ` +
                `after the ${claimFee} sat claim fee, under the ${ONCHAIN_DUST_SATS} sat ` +
                "dust limit the claim is built against — refusing before anything is funded",
        );
    }

    const bind = {
        quote: wire,
        paymentHash,
        payoutPubkey: payoutKey.pubkey,
        ...covenant,
        l1Network,
        refundAddress: payoutKey.address,
        senderPubkey: secrets.pubkey,
        now: input.now,
    };
    const derived = verifyingDerivation(() => {
        const lockup = deriveLightningSend(
            {
                ...bind,
                refundPkScript: ArkAddress.decode(payoutKey.address).pkScript,
            },
            contractVersion,
        );
        const l1 = deriveCovenantOnchainSend({
            ...bind,
            profile: parsed.profile,
            payoutPkScript,
            maxNetworkFee: claimFee,
            serverKey: covenant.operatorPubkey,
            boardingExitDelay: input.info.boardingExitDelay,
            takeAmount: parsed.take,
        });
        const quotedAddress = parsed.profile.htlc_address;
        if (l1.htlc.address !== quotedAddress) {
            throw new AddressMismatch(
                l1.htlc.address,
                typeof quotedAddress === "string" ? quotedAddress : undefined,
            );
        }
        return {
            ...lockup,
            ...l1,
            refundWithoutReceiverDelay: lockup.contractParams.refundWithoutReceiverDelay,
        };
    });
    verifySendWindow({
        quote: wire,
        quoteId: input.quoteId,
        now: input.now,
        onchain: {
            htlcLocktime: derived.htlcLocktime,
            minConfirmations: derived.minConfirmations,
        },
    });
    if (!onchain.claim && onchain.claimFeeRateSatVb !== undefined) {
        // Read again: an auction's or the policy's budget was not priced at today's rate.
        await verifyCovenantClaimFee(
            input.info,
            derived.htlc,
            parsed.take,
            Math.max(onchain.claimFeeRateSatVb, await liveClaimRate(onchain.chain)),
        );
    }
    try {
        verifyCovenantOnchainWindow({
            now: input.now,
            validUntil: parsed.validUntil,
            arkadeRefundLocktime: derived.refundLocktime,
            arkadeRefundDelay: derived.refundWithoutReceiverDelay,
            minConfirmations: derived.minConfirmations,
            htlc: derived.htlc,
        });
    } catch (cause) {
        if (!(cause instanceof Error)) throw cause;
        throw new QuoteVerificationFailed("refund_window", undefined, cause.message, { cause });
    }
    verifyRefundWindow({
        refundLocktime: derived.refundLocktime,
        refundWithoutReceiverDelay: derived.refundWithoutReceiverDelay,
        now: input.now,
        maxSeconds: input.policy?.maxRefundWindowSeconds,
    });
    verifyQuoteTtl({
        quoteId: input.quoteId,
        expiresAt: parsed.validUntil,
        now: input.now,
        floorSeconds: input.policy?.quoteTtlFloorSeconds,
    });

    // Recipient-exact restatement (as the rail's `receiverExact`): take is what the recipient
    // nets and `fee` is spread + claim fee, so `give = take + fee` holds either way.
    const reportedTake = payout;
    const reportedFee = parsed.give - payout;

    return {
        quote: {
            id: input.quoteId,
            route: assembleRoute(
                { ...input.endpoints.give, instrument: { kind: "wallet" } },
                { ...input.endpoints.take, instrument: destination },
            ),
            give: { asset: input.endpoints.give.asset, amount: parsed.give },
            take: { asset: input.endpoints.take.asset, amount: reportedTake },
            lock: { hash: paymentHash },
            market: input.market,
            solver: parsed.solver,
            expiresAt: parsed.validUntil,
            // Off the derivation, not the wire: it settles which locktime this covenant used.
            refundLocktime: derived.refundLocktime,
            fee: { amount: reportedFee, asset: input.endpoints.give.asset },
        },
        preparation: {
            backend: "rfq",
            route: "arkade->onchain",
            card: input.candidate.card,
            rfqId,
            wire: parsed,
            lockup: lockupOf(derived),
            contractVersion,
            secrets,
            refundAddress: payoutKey.address,
            fundAmount: parsed.give,
            // Gross, not `reportedTake`: netting would accept an HTLC short by the fee.
            expectedAmount: parsed.take,
            payoutKey,
            payoutPkScript,
            htlc: derived.htlc,
            htlcParams: derived.htlcParams,
            onchainHtlc: derived.onchainHtlc,
            l1Network: derived.l1Network,
            minConfirmations: derived.minConfirmations,
        },
    };
};
