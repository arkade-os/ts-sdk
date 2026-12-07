/**
 * What a quote path needs standing behind it: a wallet, an operator, cards, and
 * a solver that answers.
 *
 * The solver doubles here derive the same covenants the trader will, from the
 * request the trader actually sent — which is the only way a verification test
 * means anything. A double that echoed a fixed address would pass the
 * `lockup_address` check by accident on a client that derived nothing.
 */
import { hex } from "@scure/base";
import { Address } from "@scure/btc-signer";
import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import { ripemd160 } from "@noble/hashes/legacy.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { vi } from "vitest";
import {
    ArkAddress,
    CSVMultisigTapscript,
    DescriptorIdentity,
    EsploraProvider,
    HDDescriptorProvider,
    InMemoryWalletRepository,
    MnemonicIdentity,
    UnifiedHTLC,
    asset,
    getNetwork,
    type IWallet,
} from "@arkade-os/sdk";
import {
    planOffer,
    type DiscoveredMarket,
    type IndexSolver,
    type NetworkIndex,
    type TransportCard,
} from "@arkade-os/solver-discovery";
import { offerContract } from "../../src/offer";
import { ASSET_SWAP_V2, ASSET_SWAP_DIRECTED } from "../../src/program";
import {
    ASSET_SWAP_DIRECTED_NONCE,
    ASSET_SWAP_DIRECTED_NONCE_V2,
    assetRfqNonce,
} from "../../src/protocol";
import {
    LIGHTNING_RECEIVE_PAIR,
    LIGHTNING_SEND_PAIR,
    ONCHAIN_SEND_PAIR,
    lightningReceiveContract,
    lightningSendContract,
    unilateralClaimDelay,
    unilateralRefundWithoutReceiverDelay,
    type RfqQuote,
    type RfqStatus,
} from "../../src/rfq";
import { UNIFIED_HTLC_V1 } from "../../src/rfq-contract";
import { onchainHtlcScript } from "../../src/onchainHtlc";
import type { AttestingRfqTransport } from "../../src/client/transport";
import { encodeInvoice } from "../helpers/bolt11";

export const key = (fill: number): Uint8Array =>
    schnorr.getPublicKey(new Uint8Array(32).fill(fill));
const p2tr = (program: Uint8Array): Uint8Array => Uint8Array.from([0x51, 0x20, ...program]);

export const OPERATOR_PUBKEY = key(3);
export const SOLVER_PUBKEY = key(1);
export const EMULATOR_PUBKEY = key(9);
/** The 33-byte compressed form the co-signer override takes. */
export const EMULATOR_PUBKEY_HEX = `02${hex.encode(EMULATOR_PUBKEY)}`;
export const SOLVER_DISCOVERY_KEY = hex.encode(key(4));
export const RECEIVER_PK_SCRIPT = p2tr(key(6));
export const SOLVER_REFUND_PK_SCRIPT = p2tr(key(8));
export const HTLC_REFUND_PUBKEY = key(7);
export const BOARDING_ADDRESS = "bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080";

export const NETWORK = getNetwork("regtest");
export const BITCOIN_PAYOUT_ADDRESS = Address(NETWORK).encode({
    type: "tr",
    pubkey: RECEIVER_PK_SCRIPT.slice(2),
});
export const CLAIM_DELAY = unilateralClaimDelay(4096);
export const BITCOIN_REFUND_DELAY = 360_448;
export const BITCOIN_CLAIM_DELAY = BITCOIN_REFUND_DELAY + 512;

/**
 * The checkpoint closure, derived from the signer key rather than pinned — the
 * way arkd advertises it, so a checkpoint committing to another key would
 * describe a different server.
 *
 * Needed by the offer route's registration, which builds an `Arkade` client to
 * derive the contract row; the quote path never reads it.
 */
export const CHECKPOINT_TAPSCRIPT = hex.encode(
    CSVMultisigTapscript.encode({
        timelock: { type: "blocks", value: 10n },
        pubkeys: [OPERATOR_PUBKEY],
    }).script,
);

/** What the wallet answers `getOperatorInfo()` with. */
export const ARK_INFO = {
    signerPubkey: hex.encode(OPERATOR_PUBKEY),
    dust: 330n,
    vtxoMinAmount: 0n,
    unilateralExitDelay: 4096n,
    boardingExitDelay: 8192n,
    network: "regtest",
    deprecatedSigners: [],
    checkpointTapscript: CHECKPOINT_TAPSCRIPT,
};

export const WALLET_ADDRESS = new ArkAddress(OPERATOR_PUBKEY, key(21), NETWORK.hrp).encode();

/** A wallet backed by the real allocator and the real deterministic signer. */
export const hdWallet = async (
    over: {
        getContractManager?: () => Promise<unknown>;
        info?: unknown;
        /** For the reads that must fail: `info` answers, this one decides. */
        getOperatorInfo?: () => Promise<unknown>;
    } = {},
): Promise<IWallet> => {
    const identity = MnemonicIdentity.fromMnemonic(
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        { isMainnet: false },
    );
    const provider = await HDDescriptorProvider.create(identity, new InMemoryWalletRepository());
    return {
        identity,
        getAddress: async () => WALLET_ADDRESS,
        getBoardingAddress: async () => BOARDING_ADDRESS,
        getOperatorInfo: over.getOperatorInfo ?? (async () => over.info ?? ARK_INFO),
        getContractManager:
            over.getContractManager ??
            (async () => {
                throw new Error("the quote path must not reach the contract manager");
            }),
        getCurrentSigningDescriptor: () => provider.getCurrentSigningDescriptor(),
        getNextSigningDescriptor: () => provider.getNextSigningDescriptor(),
        getUsedSigningDescriptors: async () => [],
        advanceSigningDescriptorWatermark: async () => {},
        signerForDescriptor: async (descriptor: string) =>
            new DescriptorIdentity({ descriptor, signer: provider, base: identity }),
    } as unknown as IWallet;
};

const CORRIDOR_CARD: Omit<DiscoveredMarket, "pair" | "quote_corridor"> = {
    base_asset: { id: "btc", name: "Bitcoin", ticker: "BTC", decimals: 8 },
    quote_asset: { id: "btc", name: "Bitcoin", ticker: "BTC", decimals: 8 },
    base_corridor: "arkade",
    fee_bps: 30,
    min_base_amount: "1000",
    max_base_amount: "50000000",
    min_quote_amount: "1000",
    max_quote_amount: "50000000",
    solver: "frenchman",
    source: "https://registry.example/regtest.json",
    sourceType: "registry",
    discovery_pubkey: SOLVER_DISCOVERY_KEY,
    transports: { nostr: { relays: ["wss://relay.example"] } },
};

/** `arkade:BTC <-> lightning:BTC`, both directions off one card. */
export const lightningCard: DiscoveredMarket = {
    ...CORRIDOR_CARD,
    pair: "BTC/lightning:BTC",
    quote_corridor: "lightning",
};

/** `arkade:BTC <-> onchain:BTC`, both directions off one card. */
export const onchainCard: DiscoveredMarket = {
    ...CORRIDOR_CARD,
    pair: "BTC/onchain:BTC",
    quote_corridor: "onchain",
};

/** A second lightning card, for the candidate-ranking and allowlist tests. */
export const rivalLightningCard: DiscoveredMarket = {
    ...lightningCard,
    fee_bps: 90,
    solver: "rival",
    source: "https://other-registry.example/regtest.json",
    discovery_pubkey: hex.encode(key(5)),
};

export const USD_ASSET_ID = "f121ac9b7656797cc68d1e8fecacfbaa2069ec1461edf0bf2f3c37404cb9791a0000";
/** A second Arkade asset. */
export const EUR_ASSET_ID = "3c6b5f1d8ea47b2099c0d4e5f6a7b8c9dae1f2031425364758697a8b9cadbe0f0000";

/** An arkade-to-arkade market: feed-priced, no rendezvous, no corridor. */
export const spotCard: DiscoveredMarket = {
    pair: "BTC/USD",
    base_asset: { id: "btc", name: "Bitcoin", ticker: "BTC", decimals: 8 },
    quote_asset: { id: USD_ASSET_ID, name: "US Dollar", ticker: "USD", decimals: 2 },
    price_feed: "https://feed.example/btc-usd",
    price_feed_schema: { type: "json", price_path: "/price" },
    price_decimals: 6,
    fee_bps: 30,
    min_base_amount: "1000",
    max_base_amount: "5000000",
    min_quote_amount: "50",
    max_quote_amount: "500000",
    solver: "frenchman",
    source: "https://registry.example/regtest.json",
    sourceType: "registry",
};

/**
 * The same asset market, negotiated: the spot card plus the rendezvous that
 * makes it one.
 *
 * The only difference from {@link spotCard} is the two fields a request can be
 * addressed to, which is the whole of the backend choice — a solver publishing
 * relays and a discovery key is asking to be asked.
 */
export const assetCard: DiscoveredMarket = {
    ...spotCard,
    discovery_pubkey: SOLVER_DISCOVERY_KEY,
    transports: { nostr: { relays: ["wss://relay.example"] } },
};

/**
 * The same two markets, spelled the way a current registry publishes them:
 * CAIP-19 ids on both sides, where the cards above carry the legacy `"btc"` and
 * bare-68-hex pair.
 *
 * Both forms are live — the reducer still emits legacy cards and a solver
 * emits canonical ones — so every step between the routing read and the plan's
 * own pair check has to accept them equally. These exist because one of those
 * steps did not.
 */
export const canonicalSpotCard: DiscoveredMarket = {
    ...spotCard,
    base_asset: { ...spotCard.base_asset, id: "arkade:regtest/slip44:1" },
    quote_asset: { ...spotCard.quote_asset, id: `arkade:regtest/asset:${USD_ASSET_ID}` },
};

export const canonicalAssetCard: DiscoveredMarket = {
    ...canonicalSpotCard,
    discovery_pubkey: SOLVER_DISCOVERY_KEY,
    transports: { nostr: { relays: ["wss://relay.example"] } },
};

export const assetPairCard: DiscoveredMarket = {
    ...assetCard,
    pair: "USD/EUR",
    price_decimals: 0,
    base_asset: {
        id: `arkade:regtest/asset:${USD_ASSET_ID}`,
        name: "US Dollar",
        ticker: "USD",
        decimals: 2,
    },
    quote_asset: {
        id: `arkade:regtest/asset:${EUR_ASSET_ID}`,
        name: "Euro",
        ticker: "EUR",
        decimals: 2,
    },
};

/** The wire pair for each direction of the negotiated asset market. */
export const ASSET_BUY_PAIR = `arkade:BTC->arkade:${USD_ASSET_ID}`;
export const ASSET_SELL_PAIR = `arkade:${USD_ASSET_ID}->arkade:BTC`;

/** What the registry publishes: the cards without discovery's own provenance. */
export const indexOf = (markets: DiscoveredMarket[]): NetworkIndex => ({
    version: 0,
    network: "regtest",
    generated_at: Math.floor(Date.now() / 1000),
    commit: "0".repeat(40),
    markets: markets.map(({ source, sourceType, ...market }) => market),
});

const canonical = (value: unknown): unknown =>
    Array.isArray(value)
        ? value.map(canonical)
        : value !== null && typeof value === "object"
          ? Object.fromEntries(
                Object.keys(value)
                    .sort()
                    .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
            )
          : value;

/**
 * A solver the registry lists by key alone, and the signed card it publishes on its own
 * transport: its {@link lightningCard} market is reachable only if that card arrives.
 */
export const pointedSolver = (
    name = "pointed",
): { solver: IndexSolver; card: () => TransportCard; index: NetworkIndex } => {
    const secretKey = schnorr.utils.randomSecretKey();
    const pubkey = hex.encode(schnorr.getPublicKey(secretKey));
    const transports = { nostr: { relays: ["wss://relay.example"] } };
    const {
        solver: _solver,
        source: _source,
        sourceType: _type,
        discovery_pubkey: _key,
        transports: _transports,
        ...market
    } = lightningCard;
    const unsigned = { version: 0, name, discovery_pubkey: pubkey, transports, markets: [market] };
    const digest = sha256(new TextEncoder().encode(JSON.stringify(canonical(unsigned))));
    const signed = { ...unsigned, sig: hex.encode(schnorr.sign(digest, secretKey)) };
    const solver = { name, discovery_pubkey: pubkey, transports };
    return {
        solver,
        // created now, so discovery's card-age check passes at every read
        card: () => ({ pubkey, createdAt: Math.floor(Date.now() / 1000), card: signed }),
        index: { ...indexOf([]), solvers: [solver] },
    };
};

/** Answers the default L1 chain's fee estimate without a network, as unavailable until a
 * test gives it a rate: a regtest stack on this host must not price a unit quote. */
export const stubFeeEstimate = () =>
    vi.spyOn(EsploraProvider.prototype, "getFeeRate").mockClear().mockResolvedValue(undefined);

/** A feed answering a fixed price, and a count of how often it was asked. */
export const feedServing = (price = 100_000): { fetch: typeof fetch; calls: () => number } => {
    let calls = 0;
    return {
        fetch: (async () => {
            calls += 1;
            return new Response(JSON.stringify({ price }));
        }) as unknown as typeof fetch,
        calls: () => calls,
    };
};

export interface SolverClock {
    readonly now: number;
    readonly validUntil: number;
    readonly refundLocktime: number;
    readonly htlcLocktime: number;
}

export const clockAt = (now: number): SolverClock => ({
    now,
    validUntil: now + 3600,
    // Past MIN_HEADROOM_SECONDS on the send legs, and past the receive leg's
    // claim window measured from the pay deadline.
    refundLocktime: now + 200 * 3600,
    htlcLocktime: now + 24 * 3600,
});

/** A BOLT11 the built-in decoder reads: 5_000 sats, an hour of validity. */
export const invoiceFor = (paymentHash: string, clock: SolverClock, amount = "50u"): string =>
    encodeInvoice({
        prefix: "lnbcrt",
        amount,
        timestamp: clock.now - 60,
        expiry: 3_600,
        paymentHash,
    });

export const PREIMAGE = new Uint8Array(32).fill(7);
export const PAYMENT_HASH = hex.encode(sha256(PREIMAGE));

type Payload = Record<string, unknown>;
type Profile = Record<string, unknown>;

const profileOf = (payload: Payload): Profile => payload.profile as Profile;

const emulatorKeyOf = (profile: Profile): Uint8Array =>
    hex.decode(profile.emulator_pubkey as string);

const requestsUnifiedHtlc = (payload: Payload): boolean =>
    Array.isArray(payload.contract_versions) && payload.contract_versions.includes(UNIFIED_HTLC_V1);

const seconds = (value: number) => ({ type: "seconds" as const, value: BigInt(value) });

const unifiedArkadeLockup = (
    params: Omit<Parameters<typeof lightningSendContract>[0], "emulatorPubkey">,
    amount: bigint,
) =>
    UnifiedHTLC.script({
        rail: "arkade",
        sender: params.senderPubkey,
        receiver: params.solverPubkey,
        operatorKey: params.operatorPubkey,
        preimageHash: ripemd160(hex.decode(params.paymentHash)),
        refundLocktime: BigInt(params.refundLocktime),
        claimDelay: seconds(params.claimDelay),
        jointRefundDelay: seconds(params.claimDelay),
        soloRefundDelay: seconds(
            params.refundWithoutReceiverDelay ??
                unilateralRefundWithoutReceiverDelay(params.claimDelay),
        ),
        receiverScript: params.receiverPkScript.slice(2),
        senderScript: params.refundPkScript.slice(2),
        minClaimSat: amount,
        claimFeeCapSat: 0n,
    });

const quoteAmount = (value: RfqQuote["from_amount"], fallback: number): bigint => {
    const amount = Number(value);
    return BigInt(Number.isSafeInteger(amount) && amount > 0 ? amount : fallback);
};

const baseQuote = (payload: Payload, clock: SolverClock): Omit<RfqQuote, "profile"> => ({
    v: 1,
    type: "rfq_quote",
    rfq_id: payload.rfq_id as string,
    pair: payload.pair as string,
    from_amount: 0,
    to_amount: 0,
    solver_pubkey: hex.encode(SOLVER_PUBKEY),
    valid_until: clock.validUntil,
    refund_locktime: clock.refundLocktime,
});

/** The solver's answer to `arkade:BTC->lightning:BTC`. */
export const lightningSendAnswer = (
    payload: Payload,
    clock: SolverClock,
    over: {
        quote?: Partial<RfqQuote>;
        profile?: Profile;
        invoiceAmount?: number;
        refundWithoutReceiverDelay?: number;
    } = {},
): RfqQuote => {
    const profile = profileOf(payload);
    const refundWithoutReceiverDelay =
        over.refundWithoutReceiverDelay ??
        Math.max(CLAIM_DELAY + 512, Math.ceil((clock.refundLocktime - clock.now) / 512) * 512);
    const terms = {
        solverPubkey: SOLVER_PUBKEY,
        refundLocktime: clock.refundLocktime,
        operatorPubkey: OPERATOR_PUBKEY,
        paymentHash: PAYMENT_HASH,
        claimDelay: CLAIM_DELAY,
        refundWithoutReceiverDelay,
        senderPubkey: hex.decode(profile.client_refund_pubkey as string),
        receiverPkScript: RECEIVER_PK_SCRIPT,
        refundPkScript: ArkAddress.decode(profile.refund_address as string).pkScript,
    };
    const take = over.invoiceAmount ?? 5_000;
    const unified = requestsUnifiedHtlc(payload);
    const amount = quoteAmount(over.quote?.from_amount ?? take + 50, take + 50);
    const script = unified
        ? unifiedArkadeLockup(terms, amount)
        : lightningSendContract({ ...terms, emulatorPubkey: emulatorKeyOf(profile) });
    return {
        ...baseQuote(payload, clock),
        ...(unified && { contract_version: UNIFIED_HTLC_V1 }),
        from_amount: take + 50,
        to_amount: take,
        profile: {
            lockup_address: script.address(NETWORK.hrp, OPERATOR_PUBKEY).encode(),
            receiver_pk_script: hex.encode(RECEIVER_PK_SCRIPT),
            refund_without_receiver_delay: refundWithoutReceiverDelay,
            ...(unified && { amount: amount.toString() }),
            ...over.profile,
        },
        ...over.quote,
    } as RfqQuote;
};

/** The solver's answer to `lightning:BTC->arkade:BTC`, hold invoice included. */
export const lightningReceiveAnswer = (
    payload: Payload,
    clock: SolverClock,
    over: {
        quote?: Partial<RfqQuote>;
        profile?: Profile;
        invoice?: string;
        refundWithoutReceiverDelay?: number;
    } = {},
): RfqQuote => {
    const profile = profileOf(payload);
    const paymentHash = profile.payment_hash as string;
    const refundWithoutReceiverDelay =
        over.refundWithoutReceiverDelay ??
        Math.max(
            unilateralRefundWithoutReceiverDelay(CLAIM_DELAY),
            Math.ceil((clock.refundLocktime - clock.now) / 512) * 512,
        );
    const terms = {
        solverPubkey: SOLVER_PUBKEY,
        refundLocktime: clock.refundLocktime,
        operatorPubkey: OPERATOR_PUBKEY,
        paymentHash,
        claimDelay: CLAIM_DELAY,
        solverRefundPkScript: SOLVER_REFUND_PK_SCRIPT,
        payoutPubkey: hex.decode(profile.payout_pubkey as string),
        payoutPkScript: ArkAddress.decode(profile.payout_address as string).pkScript,
    };
    const unified = requestsUnifiedHtlc(payload);
    const amount = quoteAmount(over.quote?.to_amount ?? 4_950, 4_950);
    const script = unified
        ? unifiedArkadeLockup(
              {
                  ...terms,
                  senderPubkey: SOLVER_PUBKEY,
                  solverPubkey: terms.payoutPubkey,
                  receiverPkScript: terms.payoutPkScript,
                  refundPkScript: terms.solverRefundPkScript,
                  refundWithoutReceiverDelay,
              },
              amount,
          )
        : lightningReceiveContract({ ...terms, emulatorPubkey: emulatorKeyOf(profile) });
    return {
        ...baseQuote(payload, clock),
        ...(unified && { contract_version: UNIFIED_HTLC_V1 }),
        from_amount: 5_000,
        to_amount: 4_950,
        profile: {
            payment_hash: paymentHash,
            invoice: over.invoice ?? invoiceFor(paymentHash, clock),
            lockup_address: script.address(NETWORK.hrp, OPERATOR_PUBKEY).encode(),
            solver_refund_pk_script: hex.encode(SOLVER_REFUND_PK_SCRIPT),
            ...(unified && {
                amount: amount.toString(),
                refund_without_receiver_delay: refundWithoutReceiverDelay,
            }),
            ...over.profile,
        },
        ...over.quote,
    } as RfqQuote;
};

/** The solver's answer to `arkade:BTC->onchain:BTC`, both contracts included. */
export const onchainSendAnswer = (
    payload: Payload,
    clock: SolverClock,
    over: {
        quote?: Partial<RfqQuote>;
        profile?: Profile;
        refundWithoutReceiverDelay?: number;
    } = {},
): RfqQuote => {
    const profile = profileOf(payload);
    const paymentHash = profile.payment_hash as string;
    const requested = Number(payload.amount);
    const toPinned = payload.amount_side === "to";
    const give = toPinned ? 100_000 : requested;
    const take = toPinned ? requested : 99_000;
    const unified = requestsUnifiedHtlc(payload);
    const soloDelay =
        over.refundWithoutReceiverDelay ??
        (unified
            ? Math.max(CLAIM_DELAY + 512, Math.ceil((clock.refundLocktime - clock.now) / 512) * 512)
            : undefined);
    const terms = {
        solverPubkey: SOLVER_PUBKEY,
        refundLocktime: clock.refundLocktime,
        operatorPubkey: OPERATOR_PUBKEY,
        paymentHash,
        claimDelay: CLAIM_DELAY,
        refundWithoutReceiverDelay: soloDelay,
        senderPubkey: hex.decode(profile.client_refund_pubkey as string),
        receiverPkScript: RECEIVER_PK_SCRIPT,
        refundPkScript: ArkAddress.decode(profile.refund_address as string).pkScript,
    };
    const amount = quoteAmount(over.quote?.from_amount ?? give, give);
    const script = unified
        ? unifiedArkadeLockup(terms, amount)
        : lightningSendContract({ ...terms, emulatorPubkey: emulatorKeyOf(profile) });
    const claimKey = hex.decode(profile.payout_pubkey as string);
    const fee = unified ? BigInt(profile.max_network_fee as string) : 0n;
    const netPayout = quoteAmount(over.quote?.to_amount ?? take, take) - fee;
    const htlcAddress = unified
        ? UnifiedHTLC.script({
              rail: "bitcoin",
              sender: HTLC_REFUND_PUBKEY,
              receiver: claimKey,
              operatorKey: OPERATOR_PUBKEY,
              preimageHash: ripemd160(hex.decode(paymentHash)),
              refundLocktime: BigInt(clock.htlcLocktime),
              claimDelay: seconds(BITCOIN_CLAIM_DELAY),
              jointRefundDelay: seconds(BITCOIN_REFUND_DELAY),
              soloRefundDelay: seconds(BITCOIN_REFUND_DELAY),
              minExitDelay: seconds(Number(ARK_INFO.boardingExitDelay)),
              senderScript: SOLVER_REFUND_PK_SCRIPT.slice(2),
              receiverScript: hex.decode(profile.payout_pk_script as string).slice(2),
              minClaimSat: netPayout > 0n ? netPayout : 1n,
              claimFeeCapSat: fee,
          }).onchainAddress(NETWORK)
        : onchainHtlcScript(
              {
                  paymentHash,
                  claimKey,
                  refundKey: HTLC_REFUND_PUBKEY,
                  refundLocktime: clock.htlcLocktime,
              },
              "regtest",
          ).address;
    // The pinned side echoes the request — a to-pinned request is the
    // recipient-exact one, and the take leg the client now asks for includes
    // the claim fee's gross-up, so a fixed `to_amount` here would read as the
    // solver repricing the pin rather than as this double honouring it.
    //
    // A FIXED budget, not a spread-preserving one: `from_amount` stays
    // 100_000 while the grossed take grows into it, so the double's spread
    // shrinks around the claim fee. A take pin too close to the given
    // budget therefore prices the double into a negative spread and the
    // client's pair check refuses it — correctly, the way it would refuse a
    // live solver mispricing the pin. Keep pins under that budget, or pass
    // `over.quote` with a `from_amount` that covers the gross-up.
    return {
        ...baseQuote(payload, clock),
        ...(unified && { contract_version: UNIFIED_HTLC_V1 }),
        from_amount: give,
        to_amount: take,
        profile: {
            lockup_address: script.address(NETWORK.hrp, OPERATOR_PUBKEY).encode(),
            receiver_pk_script: hex.encode(RECEIVER_PK_SCRIPT),
            htlc_pubkey: hex.encode(HTLC_REFUND_PUBKEY),
            htlc_locktime: clock.htlcLocktime,
            htlc_address: htlcAddress,
            min_confirmations: 2,
            ...(soloDelay !== undefined && {
                refund_without_receiver_delay: soloDelay,
            }),
            ...(unified && {
                amount: amount.toString(),
                htlc_refund_pk_script: hex.encode(SOLVER_REFUND_PK_SCRIPT),
                htlc_refund_delay: BITCOIN_REFUND_DELAY,
                htlc_claim_delay: BITCOIN_CLAIM_DELAY,
                max_network_fee: fee.toString(),
            }),
            ...over.profile,
        },
        ...over.quote,
    } as RfqQuote;
};

/**
 * The solver's answer on a negotiated asset market.
 *
 * Two things a fixed reply could not stand in for. It prices from the card's own
 * formula, through discovery's `planOffer` — so a test that changes the price or
 * the direction gets the number the card promises rather than one hard-coded
 * beside it. And it derives the offer covenant from the maker position the
 * request actually carried, so the client's `offer_address` check passing means
 * the two derivations agreed rather than that neither ran.
 */
export const arkadeAssetAnswer = (
    payload: Payload,
    clock: SolverClock,
    over: {
        quote?: Partial<RfqQuote>;
        profile?: Profile;
        price?: number;
        /** Override the payout, to price the double off its own card. */
        toAmount?: bigint;
        /** Quotes and derives `asset-swap-directed` under this key; default, the one the transport attests. */
        taker?: Uint8Array;
        supportsNonce?: boolean;
        /** Replaces the versions it serves: the directed one and v2, plus the nonce one on `supportsNonce`. */
        serves?: readonly string[];
    } = {},
): RfqQuote => {
    const profile = profileOf(payload);
    const from = BigInt(payload.amount as string);
    const buying = payload.pair === ASSET_BUY_PAIR;
    const [give, take] = (payload.pair as string)
        .split("->")
        .map((leg) => leg.slice("arkade:".length));
    const plan = planOffer({
        market: assetCard,
        give: buying ? "base" : "quote",
        giveAmount: from,
        feedValue: over.price ?? 100_000,
        safetyBps: 0,
    });
    const to = over.toAmount ?? plan.receive.atomic;
    // As the solver negotiates: first advertised contract version it serves, echoed only when asked.
    const serves = over.serves ?? [
        ASSET_SWAP_DIRECTED,
        ASSET_SWAP_V2,
        ...(over.supportsNonce ? [ASSET_SWAP_DIRECTED_NONCE] : []),
    ];
    const version = (payload.contract_versions as string[] | undefined)?.find((v) =>
        serves.includes(v),
    );
    const nonced =
        version === ASSET_SWAP_DIRECTED_NONCE || version === ASSET_SWAP_DIRECTED_NONCE_V2;
    const taker =
        version === ASSET_SWAP_DIRECTED || nonced
            ? (over.taker ?? hex.decode(SOLVER_DISCOVERY_KEY))
            : undefined;
    const script = offerContract(
        {
            // The covenant binds what the fill must DELIVER, so the wanted
            // amount is this quote's own payout.
            wantAmount: to,
            ...(take === "BTC"
                ? { offerAsset: asset.AssetId.fromString(give) }
                : { wantAsset: asset.AssetId.fromString(take) }),
            makerPkScript: hex.decode(profile.maker_pk_script as string),
            makerPublicKey: hex.decode(profile.maker_public_key as string),
            emulatorPubkey: emulatorKeyOf(profile),
            exitDelay: { type: "seconds", value: ARK_INFO.unilateralExitDelay },
            ...(taker && { taker }),
            ...(nonced && { nonce: assetRfqNonce(payload.rfq_id as string) }),
        },
        OPERATOR_PUBKEY,
        version === ASSET_SWAP_DIRECTED ||
            version === ASSET_SWAP_DIRECTED_NONCE ||
            version === ASSET_SWAP_DIRECTED_NONCE_V2
            ? version
            : ASSET_SWAP_V2,
    );
    return {
        v: 1,
        type: "rfq_quote",
        rfq_id: payload.rfq_id as string,
        pair: payload.pair as string,
        // Strings, as the solver emits them: an asset's precision is not
        // knowable client-side, so this wire carries no JSON numbers.
        from_amount: from.toString(),
        to_amount: to.toString(),
        solver_pubkey: hex.encode(taker ?? SOLVER_PUBKEY),
        valid_until: clock.validUntil,
        ...(version === undefined ? {} : { contract_version: version }),
        // No `refund_locktime`: an offer covenant carries no timelock, so
        // `valid_until` is this route's only clock.
        profile: {
            offer_address: script.address(NETWORK.hrp, OPERATOR_PUBKEY).encode(),
            offer_pk_script: hex.encode(script.pkScript),
            ...over.profile,
        },
        ...over.quote,
    } as RfqQuote;
};

export type SolverAnswer = (payload: Payload) => RfqQuote | Promise<RfqQuote>;

export interface SolverTransport extends AttestingRfqTransport {
    /** Every request the client sent, in order. */
    readonly sent: Payload[];
    readonly closed: () => boolean;
}

/** A transport that answers with `answer`, and records what it was asked. */
export const solverTransport = (
    answer: SolverAnswer,
    over: { attestedResponder?: string | undefined } = {},
): SolverTransport => {
    const sent: Payload[] = [];
    let closed = false;
    return {
        sent,
        closed: () => closed,
        ...("attestedResponder" in over
            ? { attestedResponder: over.attestedResponder }
            : { attestedResponder: SOLVER_DISCOVERY_KEY }),
        async requestQuote(payload) {
            sent.push(payload);
            return answer(payload);
        },
        async status(): Promise<RfqStatus | null> {
            return null;
        },
        async close() {
            closed = true;
        },
    };
};

/** The quote a payload asks for, routed to the right solver double. */
export const solverFor = (clock: SolverClock): SolverAnswer => {
    return (payload) => {
        switch (payload.pair) {
            case LIGHTNING_SEND_PAIR:
                return lightningSendAnswer(payload, clock);
            case LIGHTNING_RECEIVE_PAIR:
                return lightningReceiveAnswer(payload, clock);
            case ONCHAIN_SEND_PAIR:
                return onchainSendAnswer(payload, clock);
            case ASSET_BUY_PAIR:
            case ASSET_SELL_PAIR:
                return arkadeAssetAnswer(payload, clock);
            default:
                throw new Error(`no solver double for ${String(payload.pair)}`);
        }
    };
};

export const compressed = (fill: number): string =>
    hex.encode(secp256k1.getPublicKey(new Uint8Array(32).fill(fill), true));

// ── What `accept()` needs behind it, and nothing the quote path had ─────────

/** One recipient of a `wallet.send` call, exactly as the accept path issued it. */
export interface SentPayment {
    address: string;
    amount?: number;
    assets?: { assetId: string; amount: bigint }[];
    extensions?: { type: number; payload: Uint8Array }[];
}

/** A contract row, as `createContract` was asked to write it. */
export interface WrittenContract {
    type: string;
    script: string;
    address: string;
    params: Record<string, string>;
    metadata?: Record<string, unknown>;
}

/** One `setContractWatchState` call: the script, and the state asked for. */
export type WatchStateCall = [script: string, state: string];

export interface AcceptWallet {
    readonly wallet: IWallet;
    /** Every funding call, in order. */
    readonly sent: SentPayment[];
    /** Every funding call's whole request, send options included. */
    readonly requests: unknown[];
    /** Every contract row written, in order — first-writer-wins is modelled. */
    readonly contracts: WrittenContract[];
    /** Every watch-state change, in order. The offer route promotes its row. */
    readonly watched: WatchStateCall[];
    /** VTXOs the reader will answer with, keyed by script hex. */
    readonly deposits: Map<
        string,
        { txid: string; value: number; assets?: { assetId: string; amount: bigint }[] }[]
    >;
}

/**
 * The quote path's wallet, plus the four seams `accept()` reaches.
 *
 * `getContractManager` no longer throws — it records instead — because
 * registration is part of the accept ordering. The quote path's assertion that
 * *it* never reaches the manager is unaffected: that test builds its wallet
 * with {@link hdWallet}, whose thrower is untouched.
 *
 * `send` records and returns a txid rather than deriving one, and `failSend`
 * makes it throw, which is how the after-persist-before-funding window is
 * reached without killing a process.
 */
export const acceptWallet = async (
    over: {
        balance?: { available?: number; availableAssets?: { assetId: string; amount: bigint }[] };
        txid?: string;
        failSend?: () => Error;
        failRegistration?: () => Error;
    } = {},
): Promise<AcceptWallet> => {
    const base = await hdWallet();
    const sent: SentPayment[] = [];
    const requests: unknown[] = [];
    const contracts: WrittenContract[] = [];
    const watched: WatchStateCall[] = [];
    const deposits = new Map<
        string,
        { txid: string; value: number; assets?: { assetId: string; amount: bigint }[] }[]
    >();
    const wallet = {
        ...base,
        getBalance: async () => ({
            available: over.balance?.available ?? 100_000_000,
            availableAssets: over.balance?.availableAssets ?? [
                { assetId: USD_ASSET_ID, amount: 1_000_000n },
            ],
            assets: [],
        }),
        // The whole seam the accept path reaches, not just `createContract`:
        // the offer route registers through `Arkade.connect` and then promotes
        // the row, so `setContractWatchState` and `getContracts` are part of
        // registration rather than extras.
        getContractManager: async () => ({
            createContract: async (row: WrittenContract) => {
                const failure = over.failRegistration?.();
                if (failure) throw failure;
                // First-writer-wins, as the real one is: identical offers derive
                // one address, so a second write for a script already present is
                // a no-op rather than a conflict.
                if (!contracts.some((c) => c.script === row.script)) contracts.push(row);
                return { ...row, state: "active", createdAt: 0 };
            },
            getContracts: async (filter?: { script?: string }) =>
                contracts.filter((c) => filter?.script === undefined || c.script === filter.script),
            setContractWatchState: async (script: string, state: string) => {
                watched.push([script, state]);
            },
            onContractEvent: () => () => {},
        }),
        getOutputIndexer: async () => ({
            getVtxos: async ({ scripts }: { scripts?: string[] }) => ({
                vtxos: (scripts ?? []).flatMap((s) =>
                    (deposits.get(s) ?? []).map((d) => ({
                        txid: d.txid,
                        vout: 0,
                        value: d.value,
                        ...(d.assets ? { assets: d.assets } : {}),
                    })),
                ),
            }),
            // The drive's lockup read asks for both halves; nothing here has a
            // spend to show, which reads as "nothing learned" and leaves every
            // deadline to decide the swap.
            getVirtualTxs: async () => ({ txs: [] }),
        }),
        // The offer half of the drive's construction restore scans sent
        // transactions for offer packets. An empty history is the honest answer
        // for a wallet that has funded nothing outside this test.
        getTransactionHistory: async () => [],
        send: async (request: SentPayment | { recipients: SentPayment[] }) => {
            const failure = over.failSend?.();
            if (failure) throw failure;
            requests.push(request);
            sent.push(...("recipients" in request ? request.recipients : [request]));
            return over.txid ?? FUNDING_TXID;
        },
    } as unknown as IWallet;
    return { wallet, sent, requests, contracts, watched, deposits };
};

/** The txid `acceptWallet`'s `send` returns unless told otherwise. */
export const FUNDING_TXID = "b".repeat(64);
