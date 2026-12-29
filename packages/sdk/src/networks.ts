import { hex } from "@scure/base";
import { NETWORK, TEST_NETWORK } from "@scure/btc-signer/utils.js";
import { toXOnly } from "./utils/keys";
import { retiredBeforeBirth, toXOnlySignerHex } from "./wallet/signerRotation";

export type NetworkName = "bitcoin" | "testnet" | "signet" | "mutinynet" | "regtest";

export interface Network {
    hrp: string;
    bech32: string;
    pubKeyHash: number;
    scriptHash: number;
    wif: number;
    /**
     * Canonical name this network was resolved from, when known: the only way to tell the
     * tb-family apart (testnet, signet and mutinynet share every field above). Optional because a
     * hand-built `Network` has none — read a missing one as "unknown" and take the strictest branch.
     */
    name?: NetworkName;
}
export const getNetwork = (network: NetworkName): Network => {
    const found = networks[network];
    // Fail closed: an unknown network must never silently fall through to
    // mainnet params (e.g. via Address()'s default) when validating addresses.
    if (!found) throw new Error(`Unsupported network: ${network}`);
    return found;
};

/**
 * The {@link Network} the operator's info names. {@link getNetwork} fails closed, so an
 * unrecognized network throws here rather than resolving to mainnet parameters downstream.
 * Structurally typed so the network table doesn't depend on the provider layer.
 */
export const networkFromOperatorInfo = (info: { network: string }): Network =>
    getNetwork(info.network as NetworkName);

/** @deprecated Use {@link networkFromOperatorInfo}. */
export const networkFromArkadeInfo = networkFromOperatorInfo;

export const networks = {
    bitcoin: withArkPrefix(NETWORK, "ark", "bitcoin"),
    testnet: withArkPrefix(TEST_NETWORK, "tark", "testnet"),
    signet: withArkPrefix(TEST_NETWORK, "tark", "signet"),
    mutinynet: withArkPrefix(TEST_NETWORK, "tark", "mutinynet"),
    regtest: withArkPrefix(
        {
            ...TEST_NETWORK,
            bech32: "bcrt",
            pubKeyHash: 0x6f,
            scriptHash: 0xc4,
        },
        "tark",
        "regtest",
    ),
};

function withArkPrefix(
    network: Omit<Network, "hrp" | "name">,
    prefix: string,
    name: NetworkName,
): Network {
    return {
        ...network,
        hrp: prefix,
        name,
    };
}

export const DEFAULT_OPERATOR_URL = "https://arkade.computer" as const;
/**
 * The operator's cosigner that emulates Arkade Script on mainnet, resolved by the
 * `{ network: "bitcoin" }` service. No trailing slash: `RestEmulatorProvider` appends its paths
 * verbatim. The URL only selects where to ask for a signature; the key covenants commit to is
 * {@link BITCOIN_EMULATOR_PUBKEY}.
 */
export const DEFAULT_ARKADE_EMULATOR_URL = "https://emulator.arkade.computer" as const;
export const DEFAULT_NETWORK = networks.bitcoin;
export const DEFAULT_NETWORK_NAME = "bitcoin" as const satisfies NetworkName;

/** Arkade's hosted operator on each network that has one: what `{ network }` connects to. */
export const OPERATOR_URL = {
    bitcoin: DEFAULT_OPERATOR_URL,
    mutinynet: "https://mutinynet.arkade.sh",
    signet: "https://signet.arkade.sh",
} as const satisfies Partial<Record<NetworkName, string>>;

/** A network with a hosted operator in {@link OPERATOR_URL}. */
export type OperatorNetworkName = keyof typeof OPERATOR_URL;

/** The hosted cosigner that emulates Arkade Script; signet has none. */
export const ARKADE_EMULATOR_URL: Partial<Record<OperatorNetworkName, string>> = {
    bitcoin: DEFAULT_ARKADE_EMULATOR_URL,
    mutinynet: "https://emulator.mutinynet.arkade.sh",
};

/**
 * 33-byte compressed secp256k1 point, lowercase hex. The covenant leaf is indifferent
 * (`computeArkadeScriptPublicKey` truncates by length and `lift_x`es, so even an odd-Y `03` key
 * tweaks the same), but compressed is lossless and what's on the wire: the emulator's `/v1/info`
 * returns `signerPubkey` compressed and `Arkade.connect` keeps all 33 bytes, so a pinned value is
 * byte-identical to a live fetch. x-only loses the parity bit; consumers needing 32 bytes (e.g.
 * the Arkade Intents offer TLV) normalize at their own boundary.
 */
const COMPRESSED_PUBKEY = /^0[23][0-9a-f]{64}$/;

/** Key of the operator's cosigner that emulates Arkade Script on mainnet. */
export const BITCOIN_EMULATOR_PUBKEY =
    "0239c196415da47b26456a101daaa12ba9e445bfe153197f1e2b750bf40e52092e" as const;

/** Key of the operator's cosigner that emulates Arkade Script on mutinynet. */
export const MUTINYNET_EMULATOR_PUBKEY =
    "03f823b9b2febc81f4af967e77aed2f541cbd3397c6d8f5a72e32eb7b471af889a" as const;

/** Key of the operator's cosigner that emulates Arkade Script in the `arkade-regtest` stack. */
export const REGTEST_EMULATOR_PUBKEY =
    "02999413c46fa10ada5cbc4bcc79a1d09160c2ba3cfc812705d7a13e5e545fb2a9" as const;

/**
 * The operator's cosigner that emulates Arkade Script, by network: a property of the NETWORK, since
 * every participant on it co-signs with the same key; a per-deployment copy could only introduce
 * disagreement nothing downstream catches. `testnet`/`signet` have no emulator and throw rather
 * than resolve to a neighbour's key.
 */
const EMULATOR_PUBKEYS: Partial<Record<NetworkName, string>> = {
    bitcoin: BITCOIN_EMULATOR_PUBKEY,
    mutinynet: MUTINYNET_EMULATOR_PUBKEY,
    regtest: REGTEST_EMULATOR_PUBKEY,
};

/**
 * Pins a network has rotated away from, so a key stored under one is known to be stale. Each pin
 * rotation moves the old constant here.
 *
 * @internal
 */
export const RETIRED_EMULATOR_PUBKEYS: Partial<Record<NetworkName, readonly string[]>> = {};

/**
 * The emulator key a NEW registration may carry over from a stored one: `undefined` (name no
 * emulator) when `stored` is the pin or a retired one, `stored` otherwise, as it was then the
 * app's own override (private emulator, unpinned network, a rotation the app ran ahead of the SDK).
 * A same-contract revive keeps its key and never goes through this.
 *
 * @internal
 */
export function trustedEmulatorOverride(
    network: Network,
    stored: string,
    retired: Partial<Record<NetworkName, readonly string[]>> = RETIRED_EMULATOR_PUBKEYS,
): string | undefined {
    const name = network.name;
    if (!name || !EMULATOR_PUBKEYS[name]) return stored;
    const key = stored.toLowerCase();
    if (key === EMULATOR_PUBKEYS[name] || retired[name]?.includes(key)) return undefined;
    return stored;
}

/** @internal */
export function pinnedEmulatorPubkeys(network: Network): string[] {
    const name = network.name;
    const pinned = name ? EMULATOR_PUBKEYS[name] : undefined;
    return [...(pinned ? [pinned] : []), ...((name && RETIRED_EMULATOR_PUBKEYS[name]) || [])];
}

/**
 * The pinned co-signer key for `network`, as 33-byte compressed lowercase hex.
 *
 * @throws if the network carries no name, or names one with no deployed emulator. Fail closed:
 *   the key ends up in a covenant leaf deciding who can move the funds. Guessing a tb-family
 *   neighbour's key locks funds to a co-signer that never signs; an empty string only moves the
 *   failure. Deliberately NOT falling back to the emulator's self-reported key — that is the
 *   trust this pin removes, and a silent fallback on an unnamed `Network` (which may carry
 *   mainnet-equivalent parameters) would lapse it exactly where it matters most. Callers who mean
 *   it pass {@link resolveEmulatorPubkey}'s override, which the thrown message names.
 */
export function defaultEmulatorPubkey(network: Network): string {
    const pinned = network.name ? EMULATOR_PUBKEYS[network.name] : undefined;
    if (!pinned) {
        // Name the remedy: whoever hits this usually has a working emulator, so a bare refusal
        // reads as the SDK being broken.
        const cause = network.name
            ? `no emulator is deployed for ${network.name}`
            : `this Network carries no name, so it cannot be matched ` +
              `(build it with getNetwork(...) rather than by hand)`;
        throw new Error(
            `No emulator co-signer key is pinned for this network: ${cause}; ` +
                `pass emulatorPubkey: "<33-byte compressed hex>" to Arkade.connect to ` +
                `co-sign with your own emulator instead. Pinned networks: ` +
                `${Object.keys(EMULATOR_PUBKEYS).join(", ")}`,
        );
    }
    return pinned;
}

/**
 * Resolve the co-signer key for `network`, letting a caller substitute its own, for:
 *
 * 1. **A network rotated its emulator key before this SDK shipped the new constant.**
 *    `Arkade.connect` no longer asks the service, so covenants would keep building against the
 *    retired key and fail only at claim time; the override makes rotation a config change.
 * 2. A private or self-hosted emulator, including on unpinned networks.
 * 3. Tests and local stacks.
 *
 * Supplying it means trusting that operator in place of the network's: covenants built from the
 * key can be completed by its holder and no one else. A malformed override throws rather than
 * surfacing later as an unspendable contract.
 */
export function resolveEmulatorPubkey(network: Network, override?: string): string {
    if (override === undefined) return defaultEmulatorPubkey(network);
    if (!COMPRESSED_PUBKEY.test(override)) {
        throw new Error(
            `Emulator pubkey override must be 33-byte compressed secp256k1 hex ` +
                `(66 lowercase chars, 02/03 prefix), got ${JSON.stringify(override)}.`,
        );
    }
    return override;
}

/**
 * Unix seconds, 2026-12-21 10:00 CET: when the keys below stopped minting. Pinned without margin;
 * any slack belongs in the date.
 */
const ARKADE_KEYS_RETIRED_AT = 1797843600;

/**
 * Arkade's delegators, replaced by executors, with the operator signers each cosigned under.
 * Discovery still derives their `delegate` contracts so coins delegated before the switch are
 * found on restore; never used to mint. `retiredAt` (Unix seconds) is when the delegator stopped
 * minting. No regtest entry: each local stack has its own keys.
 */
const RETIRED_DELEGATES: Partial<
    Record<
        NetworkName,
        {
            operatorSigners: readonly string[];
            delegatePubkeys: readonly string[];
            retiredAt: number;
        }
    >
> = {
    bitcoin: {
        operatorSigners: [
            "038202bebddeb1f7442803897a85eaf3ce9254d07df0172fc3725ab5f0d097779c",
            "022b74c2011af089c849383ee527c72325de52df6a788428b68d49e9174053aaba",
        ],
        delegatePubkeys: ["026d7d45360014bce9a8ad30a10c28dd1571a22a2e90c9682268404d37b5b114a6"],
        retiredAt: ARKADE_KEYS_RETIRED_AT,
    },
    mutinynet: {
        operatorSigners: [
            "03301078808e4f7bc0dadfe29e34b1df8eaf0108ef06b1722274075ebc107a127a",
            "03fa73c6e4876ffb2dfc961d763cca9abc73d4b88efcb8f5e7ff92dc55e9aa553d",
        ],
        delegatePubkeys: ["032903b15efe236d9609da10e536fb32cdf1d144778797bbf32a9b94e86601be6a"],
        retiredAt: ARKADE_KEYS_RETIRED_AT,
    },
};

/**
 * Arkade's deprecated operator signers (x-only hex) → when each stopped minting (Unix seconds).
 * Pin a key only once it no longer mints; a later addition puts its slack in the date.
 */
const RETIRED_SIGNERS: Partial<Record<NetworkName, Record<string, number>>> = {
    bitcoin: {
        "2b74c2011af089c849383ee527c72325de52df6a788428b68d49e9174053aaba": ARKADE_KEYS_RETIRED_AT,
        "39c196415da47b26456a101daaa12ba9e445bfe153197f1e2b750bf40e52092e": ARKADE_KEYS_RETIRED_AT,
    },
    mutinynet: {
        fa73c6e4876ffb2dfc961d763cca9abc73d4b88efcb8f5e7ff92dc55e9aa553d: ARKADE_KEYS_RETIRED_AT,
        f823b9b2febc81f4af967e77aed2f541cbd3397c6d8f5a72e32eb7b471af889a: ARKADE_KEYS_RETIRED_AT,
    },
};

/**
 * When Arkade's operator retired this signer (hex, compressed or x-only; Unix seconds), if pinned.
 * A malformed key is not pinned, so the lookup never fails boot or restore.
 */
export function pinnedSignerRetiredAt(network: Network, signer: string): number | undefined {
    const pinned = network.name ? RETIRED_SIGNERS[network.name] : undefined;
    if (!pinned) return undefined;
    try {
        return pinned[toXOnlySignerHex(signer)];
    } catch {
        return undefined;
    }
}

/**
 * x-only keys of the retired delegators of the wallet's operator, or `[]` when it is not Arkade's
 * or `birthday` is after they stopped minting.
 *
 * @param operatorSigners - hex, compressed or x-only: current ∪ deprecated. Malformed entries are
 *   skipped, so the lookup never fails boot or restore.
 * @param birthday - the wallet's birthday; without one the delegators are returned.
 */
export function retiredDelegatePubKeys(
    network: Network,
    operatorSigners: Iterable<string>,
    birthday?: Date,
): Uint8Array[] {
    const pinned = network.name ? RETIRED_DELEGATES[network.name] : undefined;
    if (!pinned || retiredBeforeBirth(pinned.retiredAt, birthday)) return [];
    const pinnedSigners = new Set(pinned.operatorSigners.map(toXOnlySignerHex));
    for (const signer of operatorSigners) {
        let xOnly: string;
        try {
            xOnly = toXOnlySignerHex(signer);
        } catch {
            continue;
        }
        if (pinnedSigners.has(xOnly)) {
            return pinned.delegatePubkeys.map((k) => toXOnly(hex.decode(k), "delegate key"));
        }
    }
    return [];
}
