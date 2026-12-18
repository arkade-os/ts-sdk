import { verifyCardSig } from "./canonical.ts";
import { indexMarketFromCard } from "./project.ts";
import {
    NETWORKS,
    marketPairKey,
    type Card,
    type IndexMarket,
    type IndexSolver,
    type Network,
    type NetworkIndex,
} from "./types.ts";
import { cardErrors, validateCard, validateIndex } from "./validate.ts";

/** One file from a registry's `solvers/<network>/` directory. */
export interface CardFile {
    file: string;
    raw: string;
}

export interface CardError {
    file: string;
    messages: string[];
}

export interface NetworkResult {
    network: Network;
    ok: boolean;
    errors: CardError[];
    index?: NetworkIndex;
    excluded?: string[];
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// ajv-formats 3.0.1 `uri` (MIT), for the card schema's two `format: "uri"` fields, which
// validateCard checks more loosely. Copied so the client package stays dependency-free.
const NOT_URI_FRAGMENT = /\/|:/;
const URI =
    /^(?:[a-z][a-z0-9+\-.]*:)(?:\/?\/(?:(?:[a-z0-9\-._~!$&'()*+,;=:]|%[0-9a-f]{2})*@)?(?:\[(?:(?:(?:(?:[0-9a-f]{1,4}:){6}|::(?:[0-9a-f]{1,4}:){5}|(?:[0-9a-f]{1,4})?::(?:[0-9a-f]{1,4}:){4}|(?:(?:[0-9a-f]{1,4}:){0,1}[0-9a-f]{1,4})?::(?:[0-9a-f]{1,4}:){3}|(?:(?:[0-9a-f]{1,4}:){0,2}[0-9a-f]{1,4})?::(?:[0-9a-f]{1,4}:){2}|(?:(?:[0-9a-f]{1,4}:){0,3}[0-9a-f]{1,4})?::[0-9a-f]{1,4}:|(?:(?:[0-9a-f]{1,4}:){0,4}[0-9a-f]{1,4})?::)(?:[0-9a-f]{1,4}:[0-9a-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?))|(?:(?:[0-9a-f]{1,4}:){0,5}[0-9a-f]{1,4})?::[0-9a-f]{1,4}|(?:(?:[0-9a-f]{1,4}:){0,6}[0-9a-f]{1,4})?::)|[Vv][0-9a-f]+\.[a-z0-9\-._~!$&'()*+,;=:]+)\]|(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)|(?:[a-z0-9\-._~!$&'()*+,;=]|%[0-9a-f]{2})*)(?::\d*)?(?:\/(?:[a-z0-9\-._~!$&'()*+,;=:@]|%[0-9a-f]{2})*)*|\/(?:(?:[a-z0-9\-._~!$&'()*+,;=:@]|%[0-9a-f]{2})+(?:\/(?:[a-z0-9\-._~!$&'()*+,;=:@]|%[0-9a-f]{2})*)*)?|(?:[a-z0-9\-._~!$&'()*+,;=:@]|%[0-9a-f]{2})+(?:\/(?:[a-z0-9\-._~!$&'()*+,;=:@]|%[0-9a-f]{2})*)*)(?:\?(?:[a-z0-9\-._~!$&'()*+,;=:@/?]|%[0-9a-f]{2})*)?(?:#(?:[a-z0-9\-._~!$&'()*+,;=:@/?]|%[0-9a-f]{2})*)?$/i;
const isUri = (s: string) => NOT_URI_FRAGMENT.test(s) && URI.test(s);
// The schema's price_feed pattern is case-sensitive; validateCard's URL parse lowercases first.
const HTTP_SCHEME = /^https?:\/\//;
// index.schema.json's `pair` pattern. The pair derives from free-form tickers, and one bad
// pair makes a 0.2.3 reader drop the whole index.
const V0_PAIR =
    /^((lightning|onchain|eip155):)?[A-Za-z0-9._-]{1,16}\/((lightning|onchain|eip155):)?[A-Za-z0-9._-]{1,16}$/;

function urlErrors(card: Card): string[] {
    const errors: string[] = [];
    card.transports?.nostr?.relays?.forEach((relay, i) => {
        if (!isUri(relay)) errors.push(`/transports/nostr/relays/${i} must match format "uri"`);
    });
    card.markets?.forEach((market, i) => {
        const feeds: Array<[string, string | undefined]> = [
            [`/markets/${i}/price_feed`, market.price_feed],
            [`/markets/${i}/price_feeds/base/price_feed`, market.price_feeds?.base?.price_feed],
            [`/markets/${i}/price_feeds/quote/price_feed`, market.price_feeds?.quote?.price_feed],
        ];
        for (const [path, feed] of feeds) {
            if (feed === undefined) continue;
            if (!HTTP_SCHEME.test(feed)) {
                errors.push(`${path} must match pattern "^https?://"`);
            }
            if (!isUri(feed)) errors.push(`${path} must match format "uri"`);
        }
    });
    return errors;
}

/** Validate one network's cards and flatten them into that network's sorted index. */
export function reduceNetwork(
    files: CardFile[],
    network: Network,
    meta: { generatedAt: number; commit: string },
): NetworkResult {
    const errors: CardError[] = [];
    const cards: Card[] = [];
    const seenNames = new Map<string, string>();

    for (const { file, raw } of [...files].sort((a, b) => compare(a.file, b.file))) {
        let parsed: unknown;
        try {
            parsed = JSON.parse(raw);
        } catch (e) {
            errors.push({ file, messages: [`invalid JSON: ${(e as Error).message}`] });
            continue;
        }
        const wellFormed = validateCard(parsed).ok;
        const card = parsed as Card;
        const messages = [...cardErrors(parsed, network), ...(wellFormed ? urlErrors(card) : [])];
        if (typeof card?.name === "string") {
            if (card.name !== file.replace(/\.json$/, "")) {
                messages.push(`name "${card.name}" does not match filename "${file}"`);
            }
            if (seenNames.has(card.name)) {
                messages.push(
                    `duplicate name "${card.name}" (also used by ${seenNames.get(card.name)})`,
                );
            } else if (wellFormed) {
                // A malformed card must not make a later valid card report a duplicate.
                seenNames.set(card.name, file);
            }
        }
        if (wellFormed && card.sig && !verifyCardSig(card)) {
            messages.push("sig does not verify against discovery_pubkey");
        }
        if (messages.length > 0) errors.push({ file, messages });
        else cards.push(card);
    }

    if (errors.length > 0) return { network, ok: false, errors };

    const markets: IndexMarket[] = [];
    const solvers: IndexSolver[] = [];
    const excluded: string[] = [];
    for (const card of cards) {
        if (card.discovery_pubkey) {
            solvers.push({
                name: card.name,
                discovery_pubkey: card.discovery_pubkey,
                ...(card.transports && { transports: card.transports }),
            });
        }
        card.markets?.forEach((market, i) => {
            const projected = indexMarketFromCard(card, market);
            if (!projected.ok) excluded.push(projected.excluded);
            else if (projected.market.pair !== undefined && !V0_PAIR.test(projected.market.pair)) {
                const message = `/markets/${i} derives the v0 pair "${projected.market.pair}", which index.schema.json rejects`;
                errors.push({ file: `${card.name}.json`, messages: [message] });
            } else markets.push(projected.market);
        });
    }
    if (errors.length > 0) return { network, ok: false, errors };
    // Not the read order: "a-b.json" sorts before "a.json".
    solvers.sort((a, b) => compare(a.name, b.name));
    // A stable presentation order, not a ranking: with fee_flat, the cheapest market
    // depends on the traded size, which the index does not have.
    markets.sort((a, b) => {
        const [keyA, keyB] = [marketPairKey(a), marketPairKey(b)];
        if (keyA !== keyB) return keyA < keyB ? -1 : 1;
        if (a.fee_bps !== b.fee_bps) return a.fee_bps - b.fee_bps;
        return compare(a.solver, b.solver);
    });

    const index: NetworkIndex = {
        version: 0,
        network,
        generated_at: meta.generatedAt,
        commit: meta.commit,
        markets,
        solvers,
    };
    // Publish nothing the client's validateIndex refuses, such as malformed metadata.
    const check = validateIndex(index, network);
    if (!check.ok) {
        return {
            network,
            ok: false,
            errors: [{ file: "generated index", messages: check.errors }],
        };
    }
    return { network, ok: true, errors: [], excluded, index };
}

/** Directories under `solvers/` that name no known network: typos or misplaced cards. */
export function unknownNetworks(dirs: string[]): string[] {
    return dirs.filter((dir) => !(NETWORKS as readonly string[]).includes(dir)).sort();
}
